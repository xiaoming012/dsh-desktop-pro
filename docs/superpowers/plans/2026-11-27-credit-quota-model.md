# Credit-Based Model Metering Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace yuan-based model pricing and quota presentation with credits computed from global rates and per-model multipliers, without reinterpreting historical money values.

**Architecture:** Migration 8 is additive only: a tenant-scoped policy table, a nullable scaled multiplier on catalog models, and a new nullable `credits_micro` request column. Existing `cost_micros`, legacy prices and cost quotas remain operational. New credit accounting runs only for successful, catalogued requests and uses the final fallback-selected catalog entry. All policy reads, credit calculation and request writes share the gateway's existing fail-closed accounting path.

**Tech Stack:** Node.js 24 direct TypeScript type stripping, PostgreSQL, bigint arithmetic, plain-JS console modules, contract scripts in `scripts/`, Playwright for browser verification.

**Spec:** `docs/superpowers/specs/2026-11-27-credit-quota-model-design.md`
**Review:** `code-review-report-20261127-1109.md`; second-round findings are closed in the spec.

---

## File Structure

| File | Single responsibility |
|---|---|
| `apps/server/src/decimal.ts` | Parse non-negative decimal input into safe scaled integers |
| `apps/server/src/policy.ts` | Policy types, defaults and complete API patch validation |
| `apps/server/src/migrations.ts` | Additive migration 8 only |
| `apps/server/src/store.ts` | Tenant-scoped policy lazy creation, reads and partial updates |
| `apps/server/src/metering.ts` | Credit formula, model multiplier mapping, dual aggregates, quota units |
| `apps/server/src/proxy.ts` | Final-entry pricing, successful-only credits, legacy dual-write, shared failure counter |
| `apps/server/src/app.ts` | Policy endpoints and the versioned CSV schema |
| `apps/console/format.js` | Credit formatting and quota labels; yuan remains legacy-only |
| `apps/console/page-models.js` | Multiplier editor and the unpriced choice |
| `apps/console/page-settings.js` | Three-rate policy editor |
| `apps/console/page-quotas.js` | Credit quota creation and legacy cost-quota management |
| `apps/console/page-usage.js` | Credit KPI, trends, breakdowns and request details |
| `apps/console/page-overview.js` | Credit total on the overview |
| `apps/console/page-members.js` | Per-person credits and legacy quota display |
| `scripts/check-credits.mjs` | Unit and PostgreSQL contract coverage for the whole feature |
| `package.json` | `check:credits` script and packaging gate |
| `docs/enterprise.zh.md` | Operator rollout, compatibility and recovery instructions |

**Boundary decision:** `policy.ts` owns policy validation; `store.ts` owns SQL; `metering.ts` owns calculations and aggregates; `app.ts` contains no policy SQL. The console never calculates credits.

---

## Task 1: Safe scaled-decimal parsing

**Files:**
- Create: `apps/server/src/decimal.ts`
- Create: `scripts/check-credits.mjs`
- Modify: `package.json` (`scripts` block)

- [ ] **Step 1: Write the failing tests**

Create `scripts/check-credits.mjs`:

```js
/** Credit model contract. Integration sections require an empty PostgreSQL database named dsh_test_*. */
import assert from 'node:assert/strict'
import { parseScaledDecimal } from '../apps/server/src/decimal.ts'

assert.equal(parseScaledDecimal('100', 1_000_000_000_000), 100_000_000, '100 credits become 100000000 micro-credits')
assert.equal(parseScaledDecimal('0.000001', 1_000_000_000_000), 1, 'the smallest unit survives')
assert.equal(parseScaledDecimal('0.5', 1_000_000_000_000), 500_000, 'fractional values are exact')
assert.equal(parseScaledDecimal('001.250000', 1_000_000_000_000), 1_250_000, 'leading zeroes are harmless')
assert.equal(parseScaledDecimal(100, 1_000_000_000_000), 100_000_000, 'existing numeric clients still work')
for (const value of ['', 'abc', '-1', '0', '0.0000001', '1e-3', 'NaN', 'Infinity', null, undefined, {}, [], Number.NaN, Number.POSITIVE_INFINITY]) {
  assert.throws(() => parseScaledDecimal(value, 1_000_000_000_000), error => error.status === 400 && error.code === 'invalid_amount', JSON.stringify(value))
}
assert.throws(() => parseScaledDecimal(Number.MAX_SAFE_INTEGER, 1_000_000_000_000), error => error.code === 'invalid_amount', 'scaled values must remain safe integers')

console.log('✓ scaled decimal parsing is exact and bounded')
```

- [ ] **Step 2: Add the command and prove the test fails**

In `package.json`, add this entry after `check:console-auth`:

```json
    "check:credits": "node scripts/check-credits.mjs",
```

Run: `node scripts/check-credits.mjs`
Expected: FAIL with `The requested module '../apps/server/src/decimal.ts' does not provide an export named 'parseScaledDecimal'`.

- [ ] **Step 3: Implement the parser**

Create `apps/server/src/decimal.ts`:

```ts
import { HttpError } from './http.ts'

const DECIMAL = /^(\d+)(?:\.(\d{1,6}))?$/
const SCALE = 1_000_000n

/**
 * Parse a positive decimal with at most six fractional digits into a scaled
 * integer. No binary floating-point multiplication is used, so 0.000001 is
 * exactly one. Numbers are accepted only for compatibility with older clients;
 * new UI code sends decimal strings.
 */
export function parseScaledDecimal(value: unknown, maxScaled: number, code = 'invalid_amount'): number {
  if (!Number.isSafeInteger(maxScaled) || maxScaled <= 0) throw new RangeError('invalid_scaled_limit')
  if (typeof value === 'number' && !Number.isFinite(value)) throw new HttpError(400, code)
  const text = typeof value === 'string' ? value.trim() : typeof value === 'number' ? String(value) : ''
  const match = DECIMAL.exec(text)
  if (match === null) throw new HttpError(400, code)
  const scaled = BigInt(match[1] ?? '0') * SCALE + BigInt((match[2] ?? '').padEnd(6, '0') || '0')
  if (scaled <= 0n || scaled > BigInt(maxScaled) || scaled > BigInt(Number.MAX_SAFE_INTEGER)) throw new HttpError(400, code)
  return Number(scaled)
}
```

- [ ] **Step 4: Verify and commit**

Run: `node scripts/check-credits.mjs`
Expected: PASS with `✓ scaled decimal parsing is exact and bounded`.

Run: `npm run lint && npm run typecheck`
Expected: both exit 0.

```bash
git add apps/server/src/decimal.ts scripts/check-credits.mjs package.json
git commit -m "feat(server): add exact scaled-decimal parsing"
```

---

## Task 2: Credit formula using the existing Tokens contract

**Files:**
- Create: `apps/server/src/policy.ts`
- Modify: `apps/server/src/metering.ts` (after `costOf`)
- Test: `scripts/check-credits.mjs`

- [ ] **Step 1: Add failing formula tests**

Append before the final `console.log` in `scripts/check-credits.mjs`:

```js
import { creditOf } from '../apps/server/src/metering.ts'

const policy = {
  inputCreditsPerMillion: 100_000_000,
  cachedCreditsPerMillion: 20_000_000,
  outputCreditsPerMillion: 400_000_000,
  updatedAt: 0,
}

// Tokens.input is already the non-cached part; tokensFrom normalizes it.
assert.equal(creditOf({ input: 1000, cacheRead: 0, output: 500, reasoning: 0 }, policy, 1_000_000), 300_000, '1x costs 0.3 credits')
assert.equal(creditOf({ input: 1000, cacheRead: 0, output: 500, reasoning: 0 }, policy, 10_000_000), 3_000_000, '10x costs 3 credits')
assert.equal(creditOf({ input: 200, cacheRead: 800, output: 500, reasoning: 0 }, policy, 1_000_000), 236_000, 'cached input is not subtracted twice')
assert.equal(creditOf({ input: 1000, cacheRead: 0, output: 500, reasoning: 0 }, policy, 500_000), 150_000, '0.5x is exact')
assert.equal(creditOf({ input: 0, cacheRead: 0, output: 0, reasoning: 0 }, policy, 1_000_000), 0, 'zero usage is free')
assert.equal(creditOf({ input: 1, cacheRead: 0, output: 0, reasoning: 0 }, policy, null), null, 'null multiplier means deliberately unpriced')
assert.throws(() => creditOf({ input: -1, cacheRead: 0, output: 0, reasoning: 0 }, policy, 1_000_000), RangeError)
assert.throws(() => creditOf({ input: Number.MAX_SAFE_INTEGER + 1, cacheRead: 0, output: 0, reasoning: 0 }, policy, 1_000_000), RangeError)
```

- [ ] **Step 2: Prove failure**

Run: `node scripts/check-credits.mjs`
Expected: FAIL because `creditOf` is not exported.

- [ ] **Step 3: Add policy types and defaults**

Create `apps/server/src/policy.ts`:

```ts
export interface PolicyRates {
  inputCreditsPerMillion: number
  cachedCreditsPerMillion: number
  outputCreditsPerMillion: number
}

export interface Policy extends PolicyRates { updatedAt: number }

export const DEFAULT_POLICY_RATES: PolicyRates = {
  inputCreditsPerMillion: 100_000_000,
  cachedCreditsPerMillion: 20_000_000,
  outputCreditsPerMillion: 400_000_000,
}

export const POLICY_FIELDS = ['inputCreditsPerMillion', 'cachedCreditsPerMillion', 'outputCreditsPerMillion'] as const
```

- [ ] **Step 4: Implement the formula**

At the top of `apps/server/src/metering.ts`, add:

```ts
import type { Policy } from './policy.ts'
```

Append immediately after `costOf`:

```ts
/**
 * Credits in micro-credits. `multiplier` is scaled by 1e6 and NULL means
 * deliberately unpriced. Tokens.input is already non-cached input.
 * All intermediate arithmetic is bigint; rounding happens once at the end.
 */
export function creditOf(tokens: Tokens, policy: Policy, multiplier: number | null): number | null {
  if (multiplier === null) return null
  const counts = [tokens.input, tokens.cacheRead, tokens.output]
  const rates = [policy.inputCreditsPerMillion, policy.cachedCreditsPerMillion, policy.outputCreditsPerMillion]
  if (![...counts, ...rates, multiplier].every(Number.isSafeInteger)) throw new RangeError('credit_amount_out_of_range')
  if (counts.some(value => value < 0) || rates.some(value => value <= 0) || multiplier <= 0) throw new RangeError('invalid_credit_input')
  const numerator = BigInt(tokens.input) * BigInt(policy.inputCreditsPerMillion)
    + BigInt(tokens.cacheRead) * BigInt(policy.cachedCreditsPerMillion)
    + BigInt(tokens.output) * BigInt(policy.outputCreditsPerMillion)
  const scaled = numerator * BigInt(multiplier)
  const denominator = 1_000_000n * 1_000_000n
  let result = scaled / denominator
  if ((scaled % denominator) * 2n >= denominator) result += 1n
  if (result > BigInt(Number.MAX_SAFE_INTEGER)) throw new RangeError('credit_amount_out_of_range')
  return Number(result)
}
```

- [ ] **Step 5: Verify and commit**

Run: `node scripts/check-credits.mjs && npm run lint && npm run typecheck`
Expected: all exit 0.

```bash
git add apps/server/src/policy.ts apps/server/src/metering.ts scripts/check-credits.mjs
git commit -m "feat(server): calculate credits from rates and model multiplier"
```

---

## Task 3: Additive migration 8 and tenant-scoped policy persistence

**Files:**
- Modify: `apps/server/src/migrations.ts` (append migration 8)
- Modify: `apps/server/src/store.ts` (policy persistence and exports)
- Test: `scripts/check-credits.mjs`

- [ ] **Step 1: Add failing PostgreSQL integration tests**

Append to `scripts/check-credits.mjs`:

```js
import { openDb } from '../apps/server/src/db.ts'
import { migrate } from '../apps/server/src/migrations.ts'
import { createSealer } from '../apps/server/src/crypto.ts'
import { createStore } from '../apps/server/src/store.ts'

const databaseUrl = process.env.DSH_CHECK_DATABASE_URL
if (databaseUrl === undefined || databaseUrl === '') {
  throw new Error('Set DSH_CHECK_DATABASE_URL to an empty PostgreSQL database named dsh_test_*; never use a production database')
}
const parsedDatabase = new URL(databaseUrl)
if (!parsedDatabase.pathname.startsWith('/dsh_test_')) throw new Error('The contract database name must start with dsh_test_')

const db = await openDb(databaseUrl)
try {
  // The guard above proves this is a throwaway database; reset it so repeated
  // runs and leftover state never change the fixed expectations below.
  await db.run('DROP SCHEMA public CASCADE')
  await db.run('CREATE SCHEMA public')
  await migrate(db)
  await migrate(db)
  const columns = await db.all('SELECT column_name AS name FROM information_schema.columns WHERE table_name = $1', ['gateway_requests'])
  assert.ok(columns.some(column => column.name === 'credits_micro'), 'migration 8 adds credits_micro')
  assert.ok(columns.some(column => column.name === 'cost_micros'), 'historical cost_micros remains')
  const usageColumns = await db.all('SELECT column_name AS name FROM information_schema.columns WHERE table_name = $1', ['gateway_usage'])
  assert.ok(!usageColumns.some(column => column.name === 'credits_micro'), 'gateway_usage is untouched')
  assert.equal((await db.get('SELECT id FROM schema_migrations WHERE id = $1', [8])).id, 8, 'migration 8 is recorded once')

  const store = createStore(db, 'policy-test', createSealer('x'.repeat(40)))
  await store.ensureTenant('Policy test')
  const initial = await store.policy()
  assert.equal(initial.inputCreditsPerMillion, 100_000_000)
  assert.equal(initial.cachedCreditsPerMillion, 20_000_000)
  assert.equal(initial.outputCreditsPerMillion, 400_000_000)
  assert.deepEqual(await Promise.all([store.policy(), store.policy()]), [initial, initial], 'concurrent lazy creation is idempotent')

  const updated = await store.updatePolicy({ inputCreditsPerMillion: 120_000_000 })
  assert.equal(updated.inputCreditsPerMillion, 120_000_000)
  assert.equal(updated.outputCreditsPerMillion, 400_000_000, 'partial update preserves omitted fields')
  assert.ok(updated.updatedAt >= initial.updatedAt)

  const isolated = createStore(db, 'policy-other', createSealer('x'.repeat(40)))
  await isolated.ensureTenant('Other tenant')
  assert.equal((await isolated.policy()).inputCreditsPerMillion, 100_000_000, 'another tenant gets its own defaults')
} finally {
  await db.close()
}
console.log('✓ migration 8 and tenant-scoped policy persistence')
```

Run with a newly created empty database:

```bash
DSH_CHECK_DATABASE_URL='postgres://USER:PASSWORD@HOST:5432/dsh_test_credits' node scripts/check-credits.mjs
```

Expected: FAIL because `credits_micro`, migration 8 and `store.policy` do not exist. Do not point this at the production database.

- [ ] **Step 2: Add migration 8**

Append to `MIGRATIONS` in `apps/server/src/migrations.ts`:

```ts
  {
    id: 8,
    statements: [
      `CREATE TABLE billing_policy (
        tenant_id TEXT PRIMARY KEY,
        input_credits_per_million BIGINT NOT NULL DEFAULT 100000000,
        cached_credits_per_million BIGINT NOT NULL DEFAULT 20000000,
        output_credits_per_million BIGINT NOT NULL DEFAULT 400000000,
        updated_at BIGINT NOT NULL
      )`,
      `ALTER TABLE catalog_models ADD COLUMN multiplier BIGINT DEFAULT 1000000`,
      `ALTER TABLE catalog_models ADD CONSTRAINT catalog_models_multiplier_check CHECK (multiplier IS NULL OR multiplier > 0)`,
      `ALTER TABLE gateway_requests ADD COLUMN credits_micro BIGINT`,
    ],
  },
```

Do not rename or update `cost_micros`, `gateway_usage`, or existing quota rows.

- [ ] **Step 3: Implement policy persistence**

In `apps/server/src/store.ts`, add:

```ts
import { DEFAULT_POLICY_RATES, POLICY_FIELDS, type Policy, type PolicyRates } from './policy.ts'
```

Add these functions inside `createStore`, before the final return:

```ts
  async function policy(): Promise<Policy> {
    const now = Date.now()
    await db.run(
      'INSERT INTO billing_policy (tenant_id, input_credits_per_million, cached_credits_per_million, output_credits_per_million, updated_at) '
      + 'VALUES ($1, $2, $3, $4, $5) ON CONFLICT (tenant_id) DO NOTHING',
      [tenantId, DEFAULT_POLICY_RATES.inputCreditsPerMillion, DEFAULT_POLICY_RATES.cachedCreditsPerMillion, DEFAULT_POLICY_RATES.outputCreditsPerMillion, now])
    const row = await db.get<{
      input_credits_per_million: number; cached_credits_per_million: number; output_credits_per_million: number; updated_at: number
    }>('SELECT input_credits_per_million, cached_credits_per_million, output_credits_per_million, updated_at FROM billing_policy WHERE tenant_id = $1', [tenantId])
    if (row === undefined) throw new Error('billing policy missing')
    return {
      inputCreditsPerMillion: Number(row.input_credits_per_million),
      cachedCreditsPerMillion: Number(row.cached_credits_per_million),
      outputCreditsPerMillion: Number(row.output_credits_per_million),
      updatedAt: Number(row.updated_at),
    }
  }

  async function updatePolicy(patch: Partial<PolicyRates>): Promise<Policy> {
    await policy()
    const assignments: string[] = []
    const params: Array<string | number> = []
    for (const field of POLICY_FIELDS) {
      const value = patch[field]
      if (value === undefined) continue
      const column = { inputCreditsPerMillion: 'input_credits_per_million', cachedCreditsPerMillion: 'cached_credits_per_million', outputCreditsPerMillion: 'output_credits_per_million' }[field]
      params.push(value)
      assignments.push(column + ' = $' + String(params.length))
    }
    if (assignments.length > 0) {
      params.push(Date.now())
      assignments.push('updated_at = $' + String(params.length))
      params.push(tenantId)
      await db.run('UPDATE billing_policy SET ' + assignments.join(', ') + ' WHERE tenant_id = $' + String(params.length), params)
    }
    return policy()
  }
```

Add `policy, updatePolicy` to the object returned by `createStore`.

- [ ] **Step 4: Verify and commit**

Run the PostgreSQL command from Step 1, then `npm run lint && npm run typecheck`.
Expected: all pass.

```bash
git add apps/server/src/migrations.ts apps/server/src/store.ts scripts/check-credits.mjs
git commit -m "feat(server): add migration 8 and tenant policy persistence"
```

---

## Task 4: Policy HTTP API with complete validation

**Files:**
- Modify: `apps/server/src/policy.ts`
- Modify: `apps/server/src/app.ts` (imports and immediately before `/admin/api/usage/summary`)
- Test: `scripts/check-credits.mjs`

- [ ] **Step 1: Add failing API tests**

Extend the database fixture in `scripts/check-credits.mjs` with a real app and a bootstrap console cookie:

```js
import { createApp } from '../apps/server/src/app.ts'
import { loadConfig } from '../apps/server/src/config.ts'

const app = await createApp({ config: loadConfig({
  DSH_PUBLIC_URL: 'http://127.0.0.1', DSH_SERVER_SECRET: 'x'.repeat(40), PORT: '0', HOST: '127.0.0.1',
  DSH_TENANT_ID: 'policy-test', DSH_TENANT_NAME: 'Policy test', DSH_DEV_LOGIN: '1', DSH_BOOTSTRAP_TOKEN: 'bootstrap-secret', DSH_GATEWAY: 'none',
}), db: await openDb(databaseUrl) })
const base = await app.listen()
const login = await fetch(base + '/admin/api/session', { method: 'POST', body: JSON.stringify({ token: 'bootstrap-secret' }) })
const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0]
const api = async (method, path, body) => {
  const response = await fetch(base + path, { method, headers: { cookie, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) })
  return { status: response.status, body: await response.json() }
}
```

Inside the existing `try`, after the tenant-isolation assertion, add:

```js
  // Task 3 changed the input rate; start from a known baseline.
  await store.updatePolicy({ inputCreditsPerMillion: 100_000_000 })
  assert.equal((await api('GET', '/admin/api/policy')).body.inputCreditsPerMillion, 100_000_000)
  assert.deepEqual(await (async () => { const r = await api('PUT', '/admin/api/policy', { inputCreditsPerMillion: 110_000_000 }); return [r.status, r.body.inputCreditsPerMillion] })(), [200, 110_000_000])
  for (const patch of [{}, { unknown: 1 }, { inputCreditsPerMillion: 0 }, { inputCreditsPerMillion: -1 }, { inputCreditsPerMillion: 1.5 }, { inputCreditsPerMillion: Number.MAX_SAFE_INTEGER + 1 }, { cachedCreditsPerMillion: '20' }, { outputCreditsPerMillion: null }]) {
    assert.equal((await api('PUT', '/admin/api/policy', patch)).status, 400, JSON.stringify(patch))
  }
  assert.equal((await api('GET', '/admin/api/policy')).body.inputCreditsPerMillion, 110_000_000, 'invalid patches do not change the policy')
```

Keep this app open for the model, quota, gateway and CSV tasks. Each app owns its own pool because `app.close()` calls `db.close()` on the db it was given (`app.ts:1104-1112`); sharing one pool between two apps makes the second close reject with "Called end on pool more than once". In the outer `finally`, close each app and then the shared handle:

```js
} finally {
  await app?.close()
  await db.close()
}
```

- [ ] **Step 2: Prove failure**

Run the PostgreSQL command from Task 3.
Expected: `GET /admin/api/policy` returns 404.

- [ ] **Step 3: Implement full patch validation**

Append to `apps/server/src/policy.ts`:

```ts
import { HttpError } from './http.ts'

/** Validate a partial policy update. Unknown fields and an empty patch are errors. */
export function validatePolicyPatch(value: unknown): Partial<PolicyRates> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new HttpError(400, 'invalid_policy')
  const input = value as Record<string, unknown>
  const keys = Object.keys(input)
  if (keys.length === 0) throw new HttpError(400, 'empty_patch')
  for (const key of keys) if (!(POLICY_FIELDS as readonly string[]).includes(key)) throw new HttpError(400, 'invalid_policy')
  const out: Partial<PolicyRates> = {}
  for (const field of POLICY_FIELDS) {
    if (!Object.hasOwn(input, field)) continue
    const value = input[field]
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > 1_000_000_000_000) throw new HttpError(400, 'invalid_policy')
    out[field] = value
  }
  return out
}
```

- [ ] **Step 4: Add the endpoints**

In `apps/server/src/app.ts`, add:

```ts
import { validatePolicyPatch } from './policy.ts'
```

Immediately before `router.get('/admin/api/usage/summary', ...)`, add:

```ts
  router.get('/admin/api/policy', async (ctx) => {
    await admin(ctx, false)
    sendJson(ctx.res, 200, await store.policy())
  })
  router.put('/admin/api/policy', async (ctx) => {
    const me = await admin(ctx)
    const patch = validatePolicyPatch(await readJson(ctx.req))
    const saved = await store.updatePolicy(patch)
    await store.audit({ actorType: 'admin', actorId: me.id, action: 'policy.updated', detail: patch })
    sendJson(ctx.res, 200, saved)
  })
```

- [ ] **Step 5: Verify and commit**

Run the PostgreSQL contract, `npm run lint`, and `npm run typecheck`.
Expected: all pass.

```bash
git add apps/server/src/policy.ts apps/server/src/app.ts scripts/check-credits.mjs
git commit -m "feat(server): expose validated tenant policy API"
```

---

## Task 5: Catalog multiplier persistence and model API

**Files:**
- Modify: `apps/server/src/metering.ts` (`CatalogModel`, `ModelRow`, `modelFromRow`, `saveModel`)
- Modify: `apps/server/src/app.ts` (model audit detail)
- Test: `scripts/check-credits.mjs`

- [ ] **Step 1: Add failing model tests**

Inside the app fixture from Task 4, add exactly this block (there is no built-in upstream in this fixture, so create a real one first):

```js
  const upstream = await api('POST', '/admin/api/catalog/upstreams', { name: 'Local', baseUrl: 'http://127.0.0.1:9999' })
  assert.equal(upstream.status, 200)
  const saved = await api('PUT', '/admin/api/catalog/models/deepseek-chat', { name: 'DeepSeek', upstreamId: upstream.body.id, upstreamModel: 'deepseek-chat' })
  assert.equal(saved.status, 200)
  assert.equal(saved.body.multiplier, 1_000_000, 'new models default to 1x')
  assert.equal((await api('PUT', '/admin/api/catalog/models/deepseek-chat', { multiplier: '10' })).body.multiplier, 10_000_000)
  assert.equal((await api('PUT', '/admin/api/catalog/models/deepseek-chat', { multiplier: '0.5' })).body.multiplier, 500_000)
  assert.equal((await api('PUT', '/admin/api/catalog/models/deepseek-chat', { multiplier: null })).body.multiplier, null, 'null deliberately disables credit charging')
  assert.equal((await api('PUT', '/admin/api/catalog/models/deepseek-chat', { enabled: false })).body.multiplier, null, 'an unrelated update preserves multiplier')
  for (const multiplier of [0, -1, 'abc', '1.0000001', 1_000_000_001]) {
    assert.equal((await api('PUT', '/admin/api/catalog/models/deepseek-chat', { multiplier })).status, 400, JSON.stringify(multiplier))
  }
```

Run the PostgreSQL contract.
Expected: FAIL because `multiplier` is absent from saved models.

- [ ] **Step 2: Extend model mapping**

In `apps/server/src/metering.ts`:

Add to `CatalogModel`:

```ts
  /** Scaled by 1e6; null means deliberately unpriced. Legacy prices remain for rollback and legacy quotas. */
  multiplier: number | null
```

Add `multiplier: number | null` to `ModelRow`, and add this to the object returned by `modelFromRow`:

```ts
    multiplier: row.multiplier === null ? null : Number(row.multiplier),
```

- [ ] **Step 3: Update saveModel atomically**

Add the import at the top of `metering.ts`:

```ts
import { parseScaledDecimal } from './decimal.ts'
```

Inside `saveModel`, after the existing `priceOf` declaration, add:

```ts
    let multiplier = existing === undefined ? MILLION : existing.multiplier
    if (Object.hasOwn(input, 'multiplier')) {
      const value = input['multiplier']
      multiplier = value === null ? null : parseScaledDecimal(value, 1_000_000_000, 'invalid_multiplier')
    }
```

Extend the `values` array by appending `multiplier` after `priceOf('cacheRead')` and before `contextWindow`. Update the INSERT and UPDATE statements to include `multiplier` in the same position:

```ts
      await db.run('INSERT INTO catalog_models (name, upstream_id, upstream_model, input_price, output_price, cache_read_price, multiplier, context_window, tags, recommended, enabled, updated_at, tenant_id, id, created_at) '
        + 'VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $12)', values)
```

and:

```ts
      await db.run('UPDATE catalog_models SET name = $1, upstream_id = $2, upstream_model = $3, input_price = $4, output_price = $5, cache_read_price = $6, multiplier = $7, '
        + 'context_window = $8, tags = $9, recommended = $10, enabled = $11, updated_at = $12 WHERE tenant_id = $13 AND id = $14', values)
```

The resulting `values` order is exactly: name, upstreamId, upstreamModel, input price, output price, cache-read price, multiplier, contextWindow, tags, recommended, enabled, now, tenantId, id.

- [ ] **Step 4: Include multiplier in audit**

In `apps/server/src/app.ts`, change the model-save audit detail to:

```ts
    await store.audit({ actorType: 'admin', actorId: me.id, action: 'catalog.model.saved', target: saved.id, detail: { upstream: saved.upstreamId, upstreamModel: saved.upstreamModel, multiplier: saved.multiplier, enabled: saved.enabled } })
```

- [ ] **Step 5: Verify and commit**

Run the PostgreSQL contract, `npm run lint`, `npm run typecheck`, and `node scripts/check-server.mjs`.
Expected: all pass.

```bash
git add apps/server/src/metering.ts apps/server/src/app.ts scripts/check-credits.mjs
git commit -m "feat(server): persist per-model credit multipliers"
```

---

## Task 6: Credit quota scaling and immutable metrics

**Files:**
- Modify: `apps/server/src/metering.ts` (`Metric`, `metricSql`, `saveQuota`, `Quota` comment)
- Modify: `scripts/check-gateway.mjs` (the per-person limit moves to credits)
- Modify: `scripts/demo-enterprise.mjs` (demo quotas move to credits)
- Test: `scripts/check-credits.mjs`

- [ ] **Step 1: Add failing quota tests**

Inside the app fixture, add:

```js
  const creditQuota = await api('POST', '/admin/api/quotas', {
    scopeType: 'member_default', scopeId: null, period: 'day', metric: 'credits', amount: '100', action: 'block', fallbackModel: null,
  })
  assert.equal(creditQuota.status, 200)
  assert.equal(creditQuota.body.amount, 100_000_000, '100 credits are stored as micro-credits')
  assert.equal(creditQuota.body.metric, 'credits')
  assert.equal((await api('PATCH', '/admin/api/quotas/' + creditQuota.body.id, { metric: 'tokens' })).status, 400, 'metric is immutable')
  assert.equal((await api('PATCH', '/admin/api/quotas/' + creditQuota.body.id, { amount: '0.000001' })).body.amount, 1, 'one micro-credit survives editing')
  for (const amount of ['0', '-1', 'abc', '1.0000001', Number.MAX_SAFE_INTEGER]) {
    assert.equal((await api('PATCH', '/admin/api/quotas/' + creditQuota.body.id, { amount })).status, 400, JSON.stringify(amount))
  }
  const legacyQuota = await api('POST', '/admin/api/quotas', {
    scopeType: 'member_default', scopeId: null, period: 'day', metric: 'cost', amount: '1', action: 'block', fallbackModel: null,
  })
  assert.equal(legacyQuota.status, 400)
  assert.equal(legacyQuota.body.error, 'legacy_metric')
  assert.equal((await api('DELETE', '/admin/api/quotas/' + creditQuota.body.id)).status, 200, 'remove the test block before the gateway accounting fixture')
```

Existing scripts already create cost quotas through the API, so forbidding them breaks those scripts. Update them in the same task:

In `scripts/check-gateway.mjs`, the per-person blocking limit becomes a credit limit (one request costs 0.3 credits, so 0.001 is spent at once):

```js
  const own = (await admin('POST', '/admin/api/quotas', { scopeType: 'user', scopeId: person.id, period: 'day', metric: 'credits', amount: 0.001, action: 'block' })).body
```

and its expectation:

```js
  assert.deepEqual(status.map(item => [item.quota.metric, item.spent]).sort(), [['credits', true], ['tokens', true]])
```

Keep `check-gateway.mjs:175` asserting `costMicros === 3000` unchanged: legacy cost accounting must keep working.

In `scripts/demo-enterprise.mjs`, change the three demo quotas from `metric: 'cost'` to `metric: 'credits'` with the same amounts (2000, 30, 80), and give each demo request record a real credit value by importing `creditOf` and `DEFAULT_POLICY_RATES`:

```js
import { DEFAULT_POLICY_RATES } from '../apps/server/src/policy.ts'
```

```js
          creditsMicro: status === 'ok' ? creditOf(tokens, { ...DEFAULT_POLICY_RATES, updatedAt: 0 }, 1_000_000) : null,
```

Adjust that snippet to the script's actual record-building code and imports; do not change its behaviour beyond replacing the legacy quota metric and adding the credit field.

Run the PostgreSQL contract.
Expected: FAIL because credits currently use unscaled integer amounts and cost creation is still accepted.

- [ ] **Step 2: Extend metric support without reinterpreting legacy quotas**

At the top of `metering.ts`, change:

```ts
export const METRICS = ['tokens', 'credits', 'requests', 'cost'] as const
```

Change the `Quota.amount` comment to:

```ts
  /** Tokens/requests as integers; credits as micro-credits; legacy cost as micro-yuan. */
```

In `metricSql`, replace the cost branch with two separate branches:

```ts
  if (metric === 'cost') return "SUM(CASE WHEN status = 'ok' THEN COALESCE(cost_micros, 0) ELSE 0 END)"
  if (metric === 'credits') return "SUM(CASE WHEN status = 'ok' THEN COALESCE(credits_micro, 0) ELSE 0 END)"
```

- [ ] **Step 3: Make metric immutable and scale credit amounts**

In `saveQuota`, immediately after the existing `metric` selection, add:

```ts
    if (existing !== undefined && metric !== existing.metric) throw new HttpError(400, 'metric_immutable')
    if (existing === undefined && metric === 'cost') throw new HttpError(400, 'legacy_metric')
```

Replace the current amount assignment block with:

```ts
    let amount = existing?.amount
    if (input['amount'] !== undefined) {
      amount = metric === 'tokens' || metric === 'requests'
        ? (() => {
            const value = Number(input['amount'])
            if (!Number.isSafeInteger(value) || value <= 0) throw new HttpError(400, 'invalid_amount')
            return value
          })()
        : parseScaledDecimal(input['amount'], Number.MAX_SAFE_INTEGER)
    }
    if (amount === undefined) throw new HttpError(400, 'invalid_amount')
```

This leaves existing cost-quota amounts in micro-yuan, and never converts between units.

- [ ] **Step 4: Verify and commit**

Run the PostgreSQL contract, `npm run lint`, `npm run typecheck`, and `node scripts/check-server.mjs`.
Expected: all pass.

```bash
git add apps/server/src/metering.ts scripts/check-credits.mjs scripts/check-gateway.mjs scripts/demo-enterprise.mjs
git commit -m "feat(server): add scaled credit quotas with immutable metrics"
```

---

## Task 7: Gateway accounting, fallback pricing and fail-closed errors

**Files:**
- Modify: `apps/server/src/proxy.ts` (recording helper and final record path)
- Test: `scripts/check-credits.mjs`

- [ ] **Step 1: Add failing accounting tests**

Extend the PostgreSQL fixture with a fake upstream, a second app whose gateway is enabled, and a direct device/key/profile fixture. This intentionally avoids Electron while exercising the real proxy:

```js
import { createServer } from 'node:http'
import { sha256 } from '../apps/server/src/crypto.ts'

let failUpstream = false
const upstreamServer = createServer((req, res) => {
  let text = ''
  req.on('data', chunk => { text += chunk })
  req.on('end', () => {
    const body = JSON.parse(text)
    const usage = { prompt_tokens: 1000, prompt_tokens_details: { cached_tokens: 800 }, completion_tokens: 500 }
    res.writeHead(failUpstream ? 500 : 200, { 'content-type': 'application/json' })
    failUpstream = false
    res.end(JSON.stringify({ model: body.model, usage }))
  })
})
await new Promise(resolve => upstreamServer.listen(0, '127.0.0.1', resolve))
const upstreamAddress = upstreamServer.address()
if (typeof upstreamAddress !== 'object' || upstreamAddress === null) throw new Error('upstream has no port')

const gatewayApp = await createApp({ config: loadConfig({
  DSH_PUBLIC_URL: 'http://127.0.0.1', DSH_SERVER_SECRET: 'x'.repeat(40), PORT: '0', HOST: '127.0.0.1',
  DSH_TENANT_ID: 'policy-test', DSH_TENANT_NAME: 'Policy test', DSH_DEV_LOGIN: '1', DSH_GATEWAY: 'direct',
  DSH_UPSTREAM_URL: 'http://127.0.0.1:' + String(upstreamAddress.port), DSH_UPSTREAM_KEY: 'test-upstream-key',
}), db: await openDb(databaseUrl) })
const gatewayBase = await gatewayApp.listen()
// Task 4 changed the input rate to 110 credits; restore the documented default
// before using the fixed arithmetic expectations below.
await store.updatePolicy({ inputCreditsPerMillion: 100_000_000 })

const person = await store.createUser({ name: 'Credit User', email: 'credit@example.test' })
const now = Date.now()
await db.run('INSERT INTO devices (id, tenant_id, user_id, public_key, platform, arch, hostname, client_version, status, created_at, last_seen_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)',
  ['device-credit', 'policy-test', person.id, 'test-public-key', 'linux', 'x64', 'credit-host', '1.0.0', 'active', now, now])
const personalKey = 'sk-dsh-credit-test'
await db.run('INSERT INTO proxy_keys (key_hash, tenant_id, user_id, created_at, device_id) VALUES ($1, $2, $3, $4, $5)',
  [sha256(personalKey), 'policy-test', person.id, now, 'device-credit'])

await db.run('INSERT INTO catalog_models (tenant_id, id, name, upstream_id, upstream_model, input_price, output_price, cache_read_price, multiplier, context_window, tags, recommended, enabled, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, NULL, NULL, NULL, $6, NULL, $7, 0, 1, $8, $8)',
  ['policy-test', 'credited-chat', 'Credited chat', 'default', 'credited-chat', 1_000_000, '[]', now])
await db.run('INSERT INTO catalog_models (tenant_id, id, name, upstream_id, upstream_model, input_price, output_price, cache_read_price, multiplier, context_window, tags, recommended, enabled, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, NULL, NULL, NULL, $6, NULL, $7, 0, 1, $8, $8)',
  ['policy-test', 'fallback-chat', 'Fallback chat', 'default', 'fallback-chat', 10_000_000, '[]', now])

const spec = { models: { providers: { company: { api: 'openai-completions', baseURL: 'http://gateway.test/llm/v1', credential: 'DSH_ORG_GATEWAY_KEY', models: [{ id: 'credited-chat' }, { id: 'fallback-chat' }] } } } }
await db.run('INSERT INTO profiles (id, tenant_id, name, description, current_version, created_at, updated_at) VALUES ($1, $2, $3, NULL, 1, $4, $4)', ['profile-credit', 'policy-test', 'Credit profile', now])
await db.run('INSERT INTO profile_versions (tenant_id, profile_id, version, spec, note, created_by, created_at) VALUES ($1, $2, 1, $3, NULL, NULL, $4)', ['policy-test', 'profile-credit', JSON.stringify(spec), now])
await db.run('INSERT INTO profile_bindings (id, tenant_id, profile_id, target_type, target_id, priority, created_at) VALUES ($1, $2, $3, $4, $5, 0, $6)', ['binding-credit', 'policy-test', 'profile-credit', 'tenant', 'policy-test', now])

async function callModel(model = 'credited-chat') {
  return fetch(gatewayBase + '/llm/v1/chat/completions', {
    method: 'POST', headers: { authorization: 'Bearer ' + personalKey, 'content-type': 'application/json' },
    body: JSON.stringify({ model, messages: [{ role: 'user', content: 'test' }] }),
  })
}

assert.equal((await callModel()).status, 200)
const row = await db.get('SELECT credits_micro, cost_micros FROM gateway_requests WHERE tenant_id = $1 ORDER BY started_at DESC LIMIT 1', ['policy-test'])
assert.equal(Number(row.credits_micro), 236_000, 'successful cached usage is charged once')
assert.equal(row.cost_micros, null, 'no legacy prices means no legacy cost')

await db.run('UPDATE catalog_models SET multiplier = NULL WHERE tenant_id = $1 AND id = $2', ['policy-test', 'credited-chat'])
assert.equal((await callModel()).status, 200)
assert.equal((await db.get('SELECT credits_micro FROM gateway_requests WHERE tenant_id = $1 ORDER BY started_at DESC LIMIT 1', ['policy-test'])).credits_micro, null, 'null multiplier remains unpriced')

await db.run('UPDATE catalog_models SET multiplier = $1 WHERE tenant_id = $2 AND id = $3', [10_000_000, 'policy-test', 'credited-chat'])
assert.equal((await callModel()).status, 200)
assert.equal(Number((await db.get('SELECT credits_micro FROM gateway_requests WHERE tenant_id = $1 ORDER BY started_at DESC LIMIT 1', ['policy-test'])).credits_micro), 2_360_000, '10x uses the selected model multiplier')

failUpstream = true
assert.equal((await callModel()).status, 500)
assert.equal((await db.get('SELECT credits_micro FROM gateway_requests WHERE status = $1 ORDER BY started_at DESC LIMIT 1', ['error'])).credits_micro, null, 'failed responses never earn credits')

await db.run('INSERT INTO quotas (id, tenant_id, scope_type, scope_id, period, metric, amount, action, fallback_model, created_at, updated_at) VALUES ($1, $2, $3, NULL, $4, $5, $6, $7, $8, $9, $9)',
  ['quota-fallback', 'policy-test', 'member_default', 'day', 'credits', 1, 'fallback', 'fallback-chat', now])
assert.equal((await callModel('credited-chat')).status, 200)
const fallbackRow = await db.get('SELECT model, fallback_from, credits_micro FROM gateway_requests WHERE tenant_id = $1 ORDER BY started_at DESC LIMIT 1', ['policy-test'])
assert.equal(fallbackRow.model, 'fallback-chat')
assert.equal(fallbackRow.fallback_from, 'credited-chat')
assert.equal(Number(fallbackRow.credits_micro), 2_360_000, 'fallback uses the fallback model multiplier')

// Policy failures share the same fail-closed counter as write failures.
await db.run('ALTER TABLE billing_policy RENAME TO billing_policy_offline')
for (let index = 0; index < 3; index += 1) assert.equal((await callModel('fallback-chat')).status, 200, 'the current requests finish, but their accounting fails')
assert.equal((await callModel('fallback-chat')).status, 503, 'the next request is refused after three accounting failures')
await db.run('ALTER TABLE billing_policy_offline RENAME TO billing_policy')
```

Close in the outer `finally` in this order, each app closing its own pool:

```js
} finally {
  await new Promise(resolve => upstreamServer.close(resolve))
  if (billingRenamed) await db.run('ALTER TABLE billing_policy_offline RENAME TO billing_policy')
  await gatewayApp?.close()
  await app?.close()
  await db.close()
}
```

Declare `let billingRenamed = false` before `try` and set it true when the table is renamed, so a failed assertion cannot leave the rename in place. Do not add a second `db.close()` for a pool an app already owns.

- [ ] **Step 2: Prove failure**

Run the PostgreSQL contract.
Expected: FAIL because `credits_micro` is never written.

- [ ] **Step 3: Put preparation and writing in one catch**

In `apps/server/src/proxy.ts`, replace `recorded` with a shared helper that preserves the existing counter:

```ts
  type ChargeFields = Pick<RequestRecord, 'costMicros' | 'creditsMicro'>
  type RecordWithoutCharges = Omit<RequestRecord, 'costMicros' | 'creditsMicro'>
  const recordPrepared = async (entry: RecordWithoutCharges, prepare: () => ChargeFields | Promise<ChargeFields>): Promise<boolean> => {
    try {
      const charges = await prepare()
      await metering.record({ ...entry, ...charges })
      unrecorded = 0
      return true
    } catch (error) {
      unrecorded += 1
      console.error('[gateway] could not record a request (' + String(unrecorded) + ' in a row)', error)
      return false
    }
  }
  const recorded = async (entry: RequestRecord): Promise<boolean> => recordPrepared(entry, () => ({ costMicros: entry.costMicros, creditsMicro: entry.creditsMicro }))
```

All existing refusal/error calls continue to use `recorded`.

In the same task, extend the request record so this feature is self-contained:

- Add `creditsMicro?: number | null` to `RequestRecord` beside `costMicros`. It is optional so early refusal fixtures stay small; `record` writes `entry.creditsMicro ?? null`.
- Replace `record` with:

```ts
  async function record(entry: RequestRecord): Promise<void> {
    await db.run('INSERT INTO gateway_requests (id, tenant_id, user_id, department_id, started_at, day, endpoint, model, served_model, upstream_id, fallback_from, client, stream, '
      + 'status, http_status, error, stop_reason, input_tokens, cache_read_tokens, output_tokens, reasoning_tokens, cost_micros, credits_micro, ttft_ms, duration_ms, device_id) '
      + 'VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26)', [
      newId('req'), tenantId, entry.userId, entry.departmentId, entry.startedAt, localDay(entry.startedAt, timeZone), entry.endpoint, entry.model,
      entry.servedModel ?? null, entry.upstreamId ?? null, entry.fallbackFrom ?? null, entry.client ?? null, entry.stream ? 1 : 0,
      entry.status, entry.httpStatus, entry.error ?? null, entry.stopReason ?? null,
      entry.tokens.input, entry.tokens.cacheRead, entry.tokens.output, entry.tokens.reasoning,
      entry.costMicros, entry.creditsMicro ?? null, entry.ttftMs ?? null, entry.durationMs, entry.deviceId ?? null,
    ])
  }
```

- [ ] **Step 4: Compute charges after fallback and only for successful credits**

Replace the final `await recorded({ ...record, ... })` block with:

```ts
      await recordPrepared({ ...record, status: ok ? 'ok' : 'error', httpStatus: upstream.status,
        error: ok ? null : cut ? 'stream_interrupted' : reply.error ?? 'upstream_' + String(upstream.status),
        servedModel: reply.model ?? null, stopReason: reply.stop ?? null, tokens,
        ttftMs: stream ? ttftMs : null, durationMs: Date.now() - startedAt,
      }, async () => {
        const policy = ok && entry !== undefined ? await store.policy() : null
        const creditsMicro = ok && entry !== undefined && policy !== null ? creditOf(tokens, policy, entry.multiplier) : null
        const costMicros = entry === undefined ? null : costOf(tokens, {
          input: entry.prices.input === null ? null : Math.round(entry.prices.input * 1_000_000),
          output: entry.prices.output === null ? null : Math.round(entry.prices.output * 1_000_000),
          cacheRead: entry.prices.cacheRead === null ? null : Math.round(entry.prices.cacheRead * 1_000_000),
        })
        return { costMicros, creditsMicro }
      })
```

Do not move policy reading or `creditOf` outside `recordPrepared`.

- [ ] **Step 5: Format credit quota errors correctly**

In `proxy.ts`, replace the `what` assignment with:

```ts
        const what = quota.metric === 'cost'
          ? (quota.amount / 1_000_000).toFixed(2) + ' yuan'
          : quota.metric === 'credits'
            ? (quota.amount / 1_000_000).toFixed(6).replace(/\.?0+$/, '') + ' credits'
            : String(quota.amount) + (quota.metric === 'tokens' ? ' tokens' : ' requests')
```

Add a 429 contract assertion that a credits limit says `credits`, not `requests`, and shows credits rather than the raw micro-credit integer.

- [ ] **Step 6: Verify and commit**

Run the PostgreSQL contract, `node scripts/check-gateway.mjs`, `node scripts/check-server.mjs`, `npm run lint`, and `npm run typecheck`.
Expected: all pass.

```bash
git add apps/server/src/proxy.ts scripts/check-credits.mjs
git commit -m "feat(server): record successful credits and preserve legacy costs"
```

---

## Task 8: Usage schema and CSV export

**Files:**
- Modify: `apps/server/src/metering.ts` (request record, inserts, summaries, queries)
- Modify: `apps/server/src/app.ts:856-879` (CSV)
- Test: `scripts/check-credits.mjs`

- [ ] **Step 1: Add failing schema/export tests**

After a successful credited request in the fixture, add:

```js
  const summary = await api('GET', '/admin/api/usage/summary')
  assert.equal(summary.body.totals.creditsMicro, 7_316_000, 'summary sums the four credited successes (0.236 + 2.36 + 2.36 + 2.36 credits)')
  assert.equal(summary.body.totals.uncredited, 1, 'only the deliberately unpriced success counts as uncredited; failures and refusals do not')
  assert.equal(summary.body.totals.costMicros, 0, 'legacy totals remain numeric and separate')
  const requests = await api('GET', '/admin/api/usage/requests')
  assert.ok(requests.body.some(row => Number(row.credits_micro) === 236_000), 'request rows expose credits_micro')
  assert.ok(requests.body.some(row => row.credits_micro === null && row.status === 'error'), 'failed request rows have null credits')
  const exported = await fetch(base + '/admin/api/usage/export', { headers: { cookie } })
  const csv = await exported.text()
  const header = csv.replace(/^\uFEFF/, '').split('\r\n')[0].split(',')
  assert.ok(header.includes('credits'))
  assert.ok(header.includes('legacy_cost_yuan'))
  assert.ok(!header.includes('cost_yuan'))
  assert.ok(csv.includes('0.236000'), 'CSV writes credits, not raw micro-credits')
  // A header/row misalignment would silently shift every later column.
  const lines = csv.replace(/^\uFEFF/, '').split('\r\n').filter(line => line !== '')
  const creditsAt = header.indexOf('credits')
  const legacyAt = header.indexOf('legacy_cost_yuan')
  assert.ok(creditsAt >= 0 && legacyAt === creditsAt + 1, 'credits sits immediately before legacy_cost_yuan')
  const creditedLine = lines.slice(1).find(line => line.split(',')[creditsAt] === '0.236000')
  assert.ok(creditedLine !== undefined, 'a row carries 0.236000 in the credits column')
  assert.equal(creditedLine.split(',').length, header.length, 'every CSV row has the same number of cells as its header')

  // Legacy cost must keep accruing on failed requests, exactly as before this feature.
  // Run this last so the summary and CSV assertions above keep their fixed values.
  await db.run('UPDATE catalog_models SET input_price = $1, output_price = $2 WHERE tenant_id = $3 AND id = $4', [2_000_000, 8_000_000, 'policy-test', 'credited-chat'])
  failUpstream = true
  assert.equal((await callModel()).status, 500)
  const failedCost = await latestRow()
  assert.equal(failedCost.status, 'error')
  assert.equal(failedCost.credits_micro, null, 'a failed request earns no credits')
  assert.equal(Number(failedCost.cost_micros), 6_000, 'a failed request still accrues legacy cost from the catalog prices')
```

Run the PostgreSQL contract.
Expected: FAIL because the response and CSV still expose only costs.

- [ ] **Step 2: Extend usage summaries and request queries**

In `apps/server/src/metering.ts`:

In the summary `SUMS` SQL, add both aggregates:

```ts
    + 'SUM(credits_micro) AS credits, '
    + "SUM(CASE WHEN status = 'ok' AND credits_micro IS NULL THEN 1 ELSE 0 END) AS uncredited, "
```

Add `creditsMicro: number` and `uncredited: number` to the `Sums` type, and add to the returned totals:

```ts
      creditsMicro: n('credits'),
      uncredited: n('uncredited'),
```

Keep `costMicros` and the legacy `unpriced` field unchanged for compatibility. Add `credits_micro` to the SELECT list in `requests`. Do not remove any existing cost field in this release.

- [ ] **Step 3: Change the CSV contract**

In `apps/server/src/app.ts`, change the CSV header's `cost_yuan` entry to two entries:

```ts
      'credits', 'legacy_cost_yuan', 'ttft_ms', 'duration_ms'
```

In each exported row, replace the single `cost_micros` expression with:

```ts
        row['credits_micro'] === null ? '' : (Number(row['credits_micro']) / 1_000_000).toFixed(6),
        row['cost_micros'] === null ? '' : (Number(row['cost_micros']) / 1_000_000).toFixed(6),
```

Keep the existing CSV injection escaping and UTF-8 BOM unchanged.

- [ ] **Step 4: Verify and commit**

Run the PostgreSQL contract, `npm run lint`, and `npm run typecheck`.
Expected: all pass.

```bash
git add apps/server/src/metering.ts apps/server/src/app.ts scripts/check-credits.mjs
git commit -m "feat(server): expose credit usage and update CSV export schema"
```

---

## Task 9: Console model editor and policy settings

**Files:**
- Modify: `apps/console/format.js`
- Modify: `apps/console/page-models.js`
- Modify: `apps/console/page-settings.js`
- Modify: `apps/console/api.js`
- Modify: `apps/console/app.js` (route and menu)
- Test: `scripts/check-credits.mjs` (static source assertions); browser verification below

- [ ] **Step 1: Add failing static console assertions**

Append to `scripts/check-credits.mjs` after closing the database:

```js
import { readFile } from 'node:fs/promises'

const modelSource = await readFile(new URL('../apps/console/page-models.js', import.meta.url), 'utf8')
const policySource = await readFile(new URL('../apps/console/page-settings.js', import.meta.url), 'utf8')
const appSource = await readFile(new URL('../apps/console/app.js', import.meta.url), 'utf8')
assert.ok(modelSource.includes('积分倍率'))
assert.ok(modelSource.includes('不计积分'))
assert.ok(!modelSource.includes("priceField('input'"), 'the three-price editor is removed')
assert.ok(policySource.includes('/admin/api/policy'))
assert.ok(appSource.includes('#/billing') && appSource.includes('积分汇率'), 'billing settings are reachable')
```

Run: `node scripts/check-credits.mjs`
Expected: FAIL on the console assertions after all server assertions pass.

- [ ] **Step 2: Add shared credit formatting**

In `apps/console/format.js`, append:

```js
/** Micro-credits → a compact decimal with no currency sign. */
export function credits(micros) {
  if (micros === null || micros === undefined) return '—'
  const value = Number(micros) / 1e6
  return value.toLocaleString('zh-CN', { minimumFractionDigits: 0, maximumFractionDigits: 6 })
}

/** Micro-credits → the decimal string used by an editor. */
export function creditInput(micros) {
  if (micros === null || micros === undefined) return ''
  const whole = Math.floor(Number(micros) / 1e6)
  const fraction = String(Number(micros) % 1e6).padStart(6, '0').replace(/0+$/, '')
  return String(whole) + (fraction === '' ? '' : '.' + fraction)
}

/** Decimal credits from an editor → a safe scaled integer for the server API. */
export function parseCreditInput(text) {
  const match = /^(\d+)(?:\.(\d{1,6}))?$/.exec(String(text).trim())
  if (match === null) throw new Error(t('请输入大于 0 的数字，最多 6 位小数。'))
  const scaled = BigInt(match[1]) * 1_000_000n + BigInt((match[2] ?? '').padEnd(6, '0') || '0')
  if (scaled <= 0n || scaled > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error(t('请输入大于 0 且在允许范围内的数字。'))
  return Number(scaled)
}
```

Extend `METRIC_LABEL` and `quotaAmount`:

```js
export const METRIC_LABEL = { tokens: t('Token 数'), credits: t('积分'), requests: t('请求数'), cost: t('旧版费用') }

// In quotaAmount, insert this branch before the tokens branch:
  if (metric === 'credits') return credits(value) + ' ' + t('积分')
```

- [ ] **Step 3: Replace the model price editor with a multiplier editor**

In `apps/console/page-models.js`:

- Import `creditInput` and remove `price` if no legacy price list remains.
- Change the model-table price column to:

```js
        { label: t('积分倍率'), className: 'num', cell: model => model.multiplier === null ? badge(t('未计积分'), 'warn') : creditInput(model.multiplier) + '×' },
```

- In `modelDialog`, initialize `multiplierText` and `unpriced` alongside the existing legacy `prices` object:

```js
  let multiplierText = creditInput(model?.multiplier ?? 1_000_000)
  let unpriced = model?.multiplier === null
```

- Remove the three `priceField` calls and the paired-price validation. Insert this form section, keeping a reference to the multiplier input so the checkbox can disable it immediately:

```js
          h('div', { class: 'section-title' }, t('积分')),
```

Before the dialog body is returned, define the input and checkbox behavior:

```js
      const multiplierInput = h('input', {
        type: 'text', inputmode: 'decimal', value: multiplierText, disabled: unpriced,
        placeholder: '例如 1、0.5、10',
        oninput: (event) => { multiplierText = event.target.value },
      })
```

Then insert:

```js
          field(t('积分倍率'), multiplierInput, t('相对于基础汇率的倍数，最多 6 位小数。1 表示基础价，10 表示 10 倍。')),
          h('label', { class: 'check' }, h('input', {
            type: 'checkbox', checked: unpriced,
            onchange: (event) => { unpriced = event.target.checked; multiplierInput.disabled = unpriced },
          }), t('此模型不计积分')),
```

- In the save body, replace `prices: draft.prices` with the new multiplier while preserving legacy prices on the server by omitting that field:

```js
          name: draft.name || id, upstreamId: draft.upstreamId, upstreamModel: draft.upstreamModel || id,
          multiplier: unpriced ? null : multiplierText,
          contextWindow: draft.contextWindow, tags: draft.tags, recommended: draft.recommended, enabled: draft.enabled,
```

- Change model-page descriptions to say credits are computed from the global rate and this multiplier; keep the existing upstream and routing behavior unchanged.

- [ ] **Step 4: Add the policy editor and route**

Append to `apps/console/page-settings.js`:

```js
export async function renderBilling(ctx) {
  const policy = await api('GET', '/admin/api/policy')
  const draft = {
    inputCreditsPerMillion: creditInput(policy.inputCreditsPerMillion),
    cachedCreditsPerMillion: creditInput(policy.cachedCreditsPerMillion),
    outputCreditsPerMillion: creditInput(policy.outputCreditsPerMillion),
  }
  const writable = ctx.canWrite()
  const save = async () => {
    // The API stores scaled integers; the editor displays decimal credits.
    const payload = Object.fromEntries(Object.entries(draft).map(([key, value]) => [key, parseCreditInput(value)]))
    await api('PUT', '/admin/api/policy', payload)
    toast(t('已保存积分汇率'))
    ctx.refresh()
  }
  const rateField = (key, label) => field(label, h('input', {
    type: 'text', inputmode: 'decimal', value: draft[key], disabled: !writable,
    oninput: (event) => { draft[key] = event.target.value },
  }), t('正数，最多 6 位小数。'))
  const saveButton = button(t('保存'), { kind: 'primary', onclick: () => busy(saveButton, save) })
  ctx.render([{ label: t('积分汇率') }], [
    pageHead({ title: t('积分汇率'), description: t('所有已计价模型共享这三项基础汇率，实际积分为基础汇率乘以模型倍率。历史记录不随修改重算。') }),
    panel({
      title: t('基础汇率'),
      body: [
        rateField('inputCreditsPerMillion', t('输入 Token 价格（积分/百万 Token）')),
        rateField('cachedCreditsPerMillion', t('缓存命中价格（积分/百万 Token）')),
        rateField('outputCreditsPerMillion', t('输出 Token 价格（积分/百万 Token）')),
        writable && saveButton,
      ].filter(Boolean),
    }),
  ])
}
```

At the top of that file, extend imports:

```js
import { creditInput, parseCreditInput } from './format.js'
import { badge, busy, button, callout, copyButton, field, h, icon, pageHead, panel, tabs, toast } from './ui.js'
```

In `apps/console/app.js`, `settings` is already imported as a namespace. Add `[/^#\/billing$/, settings.renderBilling]` to `ROUTES`, and add `{ href: '#/billing', label: t('积分汇率'), icon: 'gauge' }` to the `模型与用量` navigation group. Do not add a separate lazy page component; `page-settings.js` is already loaded. Keep the existing gateway route unchanged.

- [ ] **Step 5: Map new errors**

Add to `describeError` in `apps/console/api.js`:

```js
    invalid_policy: t('积分汇率必须是大于 0 的数字，最多 6 位小数。'),
    empty_patch: t('没有需要保存的修改。'),
    invalid_multiplier: t('积分倍率必须大于 0，最多 6 位小数且不超过 1000。'),
    legacy_metric: t('不能新建旧版费用额度，请改用积分额度。'),
    metric_immutable: t('额度的统计指标不能修改，请删除后新建。'),
```

- [ ] **Step 6: Verify statically and in the browser**

Run: `node scripts/check-credits.mjs && npm run lint && npm run typecheck`
Expected: all pass.

Start the console against a test PostgreSQL server, then verify in Chromium:

1. New model defaults to multiplier 1 and shows `1×`.
2. `0.5`, `10`, and the unpriced checkbox save and render correctly.
3. A 7-decimal multiplier shows the validation message.
4. The three policy fields load, save and reload unchanged.
5. Auditor mode shows policy values but no enabled save button.
6. No page or console errors occur.

```bash
git add apps/console/format.js apps/console/page-models.js apps/console/page-settings.js apps/console/app.js apps/console/api.js scripts/check-credits.mjs
git commit -m "feat(console): edit model multipliers and global credit rates"
```

---

## Task 10: Console quotas and usage views

**Files:**
- Modify: `apps/console/page-quotas.js`
- Modify: `apps/console/page-usage.js`
- Modify: `apps/console/page-overview.js`
- Modify: `apps/console/page-members.js`
- Test: `scripts/check-credits.mjs`

- [ ] **Step 1: Add failing source assertions**

Append to `scripts/check-credits.mjs`:

```js
const usageSource = await readFile(new URL('../apps/console/page-usage.js', import.meta.url), 'utf8')
const quotaSource = await readFile(new URL('../apps/console/page-quotas.js', import.meta.url), 'utf8')
const overviewSource = await readFile(new URL('../apps/console/page-overview.js', import.meta.url), 'utf8')
const memberSource = await readFile(new URL('../apps/console/page-members.js', import.meta.url), 'utf8')
assert.ok(usageSource.includes('creditsMicro') && usageSource.includes('credits_micro'))
assert.ok(!usageSource.includes("const MEASURES = { cost:"), 'cost is no longer the main measure')
assert.ok(quotaSource.includes("metric: 'credits'"))
assert.ok(quotaSource.includes("quota.metric === 'credits'"))
assert.ok(overviewSource.includes('近 30 天模型积分') && overviewSource.includes('creditsMicro'))
assert.ok(memberSource.includes('creditsMicro'))
```

Run: `node scripts/check-credits.mjs`
Expected: FAIL until the console views use credits.

- [ ] **Step 2: Update quota creation and editing**

In `apps/console/page-quotas.js`:

Replace the quota draft initialization with:

```js
  const draft = quota
    ? { ...quota, amount: quota.metric === 'cost' || quota.metric === 'credits' ? creditInput(quota.amount) : String(quota.amount) }
    : { scopeType: 'member_default', scopeId: null, period: 'month', metric: 'credits', amount: '', action: 'block', fallbackModel: null, ...preset }
```

Import `creditInput` and `parseCreditInput` from `./format.js`.

The request must carry the **decimal** amount (`'100'`, `'0.000001'`), never the scaled integer: `saveQuota` passes credits and legacy cost through `parseScaledDecimal`, which multiplies by 1e6 itself. Sending an already-scaled number inflates every quota by 10^6. Use `parseCreditInput` only to validate and to normalise the typed text before putting it back on the wire:

```js
        const scaled = draft.metric === 'cost' || draft.metric === 'credits'
        const amount = scaled ? creditInput(parseCreditInput(draft.amount)) : Number(draft.amount)
        if (!scaled && !(Number.isSafeInteger(amount) && amount > 0)) throw new Error(t('请填写大于 0 的整数上限。'))
        const body = { scopeType: draft.scopeType, scopeId: draft.scopeId, period: draft.period, metric: draft.metric, amount, action: draft.action, fallbackModel: draft.fallbackModel }
```

When editing an existing quota, make the metric control actually disabled and explain the immutable rule. Replace the existing metric `field(...)` call with a function that recreates the control on each draw:

```js
      const metricField = () => {
        const control = select(
          quota ? Object.entries(METRIC_LABEL) : Object.entries(NEW_METRIC_LABEL),
          draft.metric,
          (value) => { draft.metric = value; draw() },
          t('统计'),
        )
        control.disabled = quota !== undefined
        return field(t('统计'), control, quota ? t('统计指标不能修改；需要换指标时，请删除后新建。') : undefined)
      }
```

Then use `metricField()` in the existing field-row.

Use credits for the unit and decimal step:

```js
      const unit = () => (draft.metric === 'cost' ? t('元') : draft.metric === 'credits' ? t('积分') : draft.metric === 'tokens' ? 'Token' : t('次'))
```

Set the numeric input `step` to `'0.000001'` for both credits and legacy cost, and `'1'` otherwise. Show the credits help:

```js
          draft.metric === 'credits' ? t('按基础汇率和实际服务模型的倍率计算；只统计升级后成功且计价的请求。')
            : draft.metric === 'cost' ? t('旧版费用额度，保持原有微元金额和统计口径。')
            : draft.metric === 'tokens' ? t('输入（含缓存命中）加输出的 Token。') : t('每分钟请求数适合用来防止脚本刷接口。')
```

Keep existing legacy cost quotas visible, editable in amount/period/scope and deletable, but remove cost from the new-quota selector. Implement that by passing a filtered label map when `quota` is undefined:

```js
const NEW_METRIC_LABEL = Object.fromEntries(Object.entries(METRIC_LABEL).filter(([key]) => key !== 'cost'))
```

and using `NEW_METRIC_LABEL` only for new quotas.

- [ ] **Step 3: Move usage views to credits**

In `apps/console/page-usage.js`:

```js
import { compact, credits, duration, full, percent, shareBar, shiftDay } from './format.js'
const MEASURES = { credits: t('积分'), tokens: 'Token', requests: t('请求') }
```

Change the default measure to `'credits'`; replace every measure comparison of `'cost'` with `'credits'`; replace `costMicros` reads used by the main charts with `creditsMicro`, and request-detail `cost_micros` reads with `credits_micro`; replace `yuan(...)` with `credits(...)` for credit displays.

The credit KPI becomes:

```js
    kpi(t('积分'), credits(totals.creditsMicro), totals.uncredited > 0 ? tf('另有 {n} 次请求未计积分', { n: full(totals.uncredited) }) : t('按基础汇率和模型倍率计算'), totals.uncredited > 0 ? 'warn' : ''),
```

The request-details column label is `积分`. The trend tooltip uses `积分` and `credits(...)`. The info callout becomes:

```js
    callout('info', t('积分按基础汇率和实际服务模型的倍率计算。未登记或明确设为不计积分的模型不进入积分合计。')),
```

- [ ] **Step 4: Update overview and member details**

In `apps/console/page-overview.js`, import `credits` instead of `yuan` for the usage stat and replace the cost stat with:

```js
          usage && stat(t('近 30 天模型积分'), credits(usage.totals.creditsMicro), '#/usage'),
```

In `apps/console/page-members.js`, import `credits` and keep `yuan` only if a legacy cost panel uses it. Replace the member usage figures and by-model credits with:

```js
    h('div', { class: 'usage-figures' }, figure(t('请求'), full(totals.requests)), figure('Token', compact(totals.tokens)), figure(t('积分'), credits(totals.creditsMicro))),
```

and:

```js
      { label: t('积分'), className: 'num', cell: row => credits(row.creditsMicro) },
```

Existing quota rows continue through shared `quotaAmount`, so legacy cost quotas still show yuan.

- [ ] **Step 5: Verify statically and in the browser**

Run: `node scripts/check-credits.mjs && npm run lint && npm run typecheck`
Expected: all pass.

In Chromium against the seeded test data, verify:

1. A new credit quota accepts 100 and 0.000001 credits and displays the same values after reload.
2. Existing cost quotas show 旧版费用 and retain their amount; the metric selector is disabled during editing.
3. Credit quota overview/member/usage values match the API and no raw micro-credit value appears.
4. Usage trend, distribution, overview, member details and request details all use credits.
5. No yuan label remains in the new primary credit views.

```bash
git add apps/console/page-quotas.js apps/console/page-usage.js apps/console/page-overview.js apps/console/page-members.js scripts/check-credits.mjs
git commit -m "feat(console): present credit quotas and usage throughout"
```

---

## Task 11: Documentation, packaging gate and final verification

**Files:**
- Modify: `package.json` (`pack` and `dist` chains)
- Modify: `docs/enterprise.zh.md`
- Test: `scripts/check-credits.mjs`

- [ ] **Step 1: Document the new operator contract**

In `docs/enterprise.zh.md`, update the model catalog, quota and usage sections to state:

```markdown
### 积分计费与额度

模型积分由“基础汇率 × 模型倍率”计算。基础汇率在控制台「系统设置 → 积分汇率」配置，分别设置输入、缓存命中和输出的每百万 Token 积分；模型目录里的倍率默认为 1，可设置为小数。选择“此模型不计积分”后仍统计 Token 和请求数，但不产生积分。

未登记在模型目录里的模型按现有规则转发，不计积分。只有成功请求进入积分额度；失败、中断和被拒绝的请求不进入。额度仍按已完成请求统计，同时发出的请求可能让用量略超上限。

### 从旧费用模型升级

v8 只新增积分配置和字段，不改名、不换算历史费用。旧 `cost_micros` 和旧费用额度的阈值保持原值；仍有旧价格的模型在过渡期同时记录费用和积分。新积分额度只统计升级后写入的积分，不包含历史金额。

旧费用额度标记为“旧版费用”，不能新建，也不能把已有额度的统计指标从费用改成积分；需要积分额度时请新建。没有旧价格的新模型不受旧费用额度覆盖，应为这些模型先建立积分额度。

CSV 导出包含 `credits` 与 `legacy_cost_yuan` 两列。前者来自微积分，后者来自保留的微元历史字段；已有对账脚本需要相应调整列名。

升级前已经成功、但没有积分的历史请求，在汇总里会被算作“未计积分”，因为它们确实没有产生积分。这不是故障，也不是数据丢失；判断历史费用请看 `legacy_cost_yuan` 和旧费用额度。

### 回滚

正常回滚只回滚应用，不删除新增表、列或积分历史，也不删除 migration 8 的记录。旧应用不认识积分额度，因此回滚前必须导出并删除新版积分额度；再次升级后按导出恢复。不要直接 DROP 积分列或 Policy 表。
```

- [ ] **Step 2: Add the packaging gate**

In both `pack` and `dist` in `package.json`, replace:

```text
npm run check:server && npm run check:console-auth && npm run check:gateway
```

with:

```text
npm run check:server && npm run check:console-auth && npm run check:credits && npm run check:gateway
```

The credits gate requires `DSH_CHECK_DATABASE_URL` to reference an empty PostgreSQL database whose name starts with `dsh_test_`. Document this prerequisite beside the packaging commands in `docs/development.zh.md`; never point it at a shared or production database.

- [ ] **Step 3: Run every verification**

Run:

```bash
DSH_CHECK_DATABASE_URL='postgres://USER:PASSWORD@HOST:5432/dsh_test_credits' node scripts/check-credits.mjs
node scripts/check-server.mjs
node scripts/check-gateway.mjs
node scripts/check-console-auth.mjs
npm run lint
npm run typecheck
git diff --check origin/fea/develop_1126...HEAD
```

Expected: every command exits 0. The PostgreSQL run must cover migration 8, legacy rows, credits accounting, quota units, failure handling, CSV and console source contracts.

Run the two browser checklists in Tasks 9 and 10 once more against the final tree.

- [ ] **Step 4: Commit**

```bash
git add package.json docs/enterprise.zh.md docs/development.zh.md scripts/check-credits.mjs
git commit -m "docs: document credit migration and add its verification gate"
```

---

## Self-Review

### Spec coverage

| Spec requirement | Task |
|---|---|
| Exact scaled-decimal input and safe bounds | 1, 5, 6 |
| Existing non-cached `Tokens.input` contract | 2, 7 |
| bigint formula and one final half-up rounding | 2 |
| Additive migration 8; no `gateway_usage` rename | 3 |
| Tenant-scoped default policy and idempotent lazy creation | 3 |
| Full policy validation and auditor read-only behavior | 4 |
| Nullable multiplier, defaults, editing and audit | 5 |
| Immutable quota metric; no runtime unit reclassification | 6 |
| Credit and legacy-cost aggregates stay separate | 6, 8 |
| Final fallback entry determines multiplier | 7 |
| Successful-only credits; legacy cost behavior preserved | 7 |
| Policy/calculation/write failures share fail-closed counter | 7 |
| Credit 429 message uses credits, not requests | 7 |
| Usage schema and CSV columns | 8 |
| Model editor and policy settings | 9 |
| Quota, usage, overview and member views | 10 |
| Application-only rollback and credit-quota export | 11 |
| PostgreSQL migration/integration tests | 3-11 |
| Chinese-only console copy | 9-11 |

### Consistency checks

- Names are stable across tasks: `parseScaledDecimal`, `Policy`, `PolicyRates`, `DEFAULT_POLICY_RATES`, `validatePolicyPatch`, `creditOf`, `creditsMicro`, `credits_micro`, `creditInput`, `credits`.
- `RequestRecord` retains `costMicros` and gains `creditsMicro`; legacy `cost` remains a supported metric only for existing quotas.
- New quotas cannot use cost; no existing quota can change metric.
- No task asks for a database rename, historical amount conversion, `root_credits`, `cycle`, or `policy.enabled`.
- `store.model(entry.model)` is never used; proxy accounting uses the final `entry`.
- Every code-changing task includes executable assertions, expected failure, expected success, static checks and a commit point.
