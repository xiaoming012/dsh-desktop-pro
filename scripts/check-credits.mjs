/**
 * Credit model contract.
 *
 * Runs in two parts. The unit part always runs. The integration part needs an
 * empty PostgreSQL database named `dsh_test_*`, passed as DSH_CHECK_DATABASE_URL;
 * without it the integration part prints a skip line and the script still exits 0,
 * so packaging works on a machine with no database. Set DSH_REQUIRE_CREDITS_DB=1
 * in CI to make a missing database an error. A database that already holds tables
 * is only rebuilt when DSH_CHECK_DATABASE_RESET=1 is set: resetting is destructive
 * and must be asked for explicitly.
 */
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { parseScaledDecimal } from '../apps/server/src/decimal.ts'
import { creditOf } from '../apps/server/src/metering.ts'
import { openDb } from '../apps/server/src/db.ts'
import { migrate } from '../apps/server/src/migrations.ts'
import { createSealer, sha256 } from '../apps/server/src/crypto.ts'
import { createStore } from '../apps/server/src/store.ts'
import { createApp } from '../apps/server/src/app.ts'
import { loadConfig } from '../apps/server/src/config.ts'

// ---- static contracts for the console, which has no build step and no unit tests ----
const modelSource = await readFile(new URL('../apps/console/page-models.js', import.meta.url), 'utf8')
const policySource = await readFile(new URL('../apps/console/page-settings.js', import.meta.url), 'utf8')
const appSource = await readFile(new URL('../apps/console/app.js', import.meta.url), 'utf8')
const formatSource = await readFile(new URL('../apps/console/format.js', import.meta.url), 'utf8')
const usageSource = await readFile(new URL('../apps/console/page-usage.js', import.meta.url), 'utf8')
const quotaSource = await readFile(new URL('../apps/console/page-quotas.js', import.meta.url), 'utf8')
const overviewSource = await readFile(new URL('../apps/console/page-overview.js', import.meta.url), 'utf8')
const memberSource = await readFile(new URL('../apps/console/page-members.js', import.meta.url), 'utf8')
assert.ok(modelSource.includes('积分倍率'), 'the model editor exposes a multiplier')
assert.ok(modelSource.includes('此模型不计积分'), 'the editor can mark a model unpriced')
assert.ok(!modelSource.includes("priceField('input'"), 'the three-price editor is gone')
assert.ok(policySource.includes('/admin/api/policy'), 'the policy editor reads the policy API')
assert.ok(policySource.includes('confirmAction'), 'an order-of-magnitude rate change is confirmed first')
assert.ok(appSource.includes("href: '#/billing'") && appSource.includes('settings.renderBilling'), 'the billing page is routed and linked')
assert.ok(formatSource.includes('export function credits') && formatSource.includes('export function parseCreditInput'), 'shared credit formatting exists')
assert.ok(!formatSource.includes('export const price'), 'the unused price formatter is gone')
assert.ok(usageSource.includes('creditsMicro'), 'usage views read credits')
assert.ok(usageSource.includes("cost: t('旧版费用')"), 'legacy cost stays available as a measure')
assert.ok(quotaSource.includes("metric: 'credits'"), 'new quotas default to credits')
assert.ok(quotaSource.includes('parseCreditInput'), 'quota amounts are parsed exactly')
assert.ok(overviewSource.includes('credits('), 'the overview shows credits')
assert.ok(memberSource.includes('credits('), 'member details show credits')
console.log('✓ the console exposes multipliers, credit rates and credit formatting')

// ---- exact decimal parsing ----
assert.equal(parseScaledDecimal('100', 1_000_000_000_000), 100_000_000, '100 credits become 100000000 micro-credits')
assert.equal(parseScaledDecimal('0.000001', 1_000_000_000_000), 1, 'the smallest unit survives')
assert.equal(parseScaledDecimal('0.5', 1_000_000_000_000), 500_000, 'fractional values are exact')
assert.equal(parseScaledDecimal('001.250000', 1_000_000_000_000), 1_250_000, 'leading zeroes are harmless')
assert.equal(parseScaledDecimal(100, 1_000_000_000_000), 100_000_000, 'existing numeric clients still work')
for (const value of ['', 'abc', '-1', '0', '0.0000001', '1e-3', 'NaN', 'Infinity', null, undefined, {}, [], Number.NaN, Number.POSITIVE_INFINITY]) {
  assert.throws(() => parseScaledDecimal(value, 1_000_000_000_000), error => error.status === 400 && error.code === 'invalid_amount', JSON.stringify(value))
}
assert.throws(() => parseScaledDecimal(Number.MAX_SAFE_INTEGER, 1_000_000_000_000), error => error.code === 'invalid_amount', 'scaled values must remain safe integers')

// ---- the credit formula ----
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

// Half-up rounding: input rate 1 micro-credit per million tokens makes the
// remainder observable. 500000 tokens -> exactly half a micro-credit -> 1.
const fractional = { inputCreditsPerMillion: 1, cachedCreditsPerMillion: 1, outputCreditsPerMillion: 1, updatedAt: 0 }
assert.equal(creditOf({ input: 500_000, cacheRead: 0, output: 0, reasoning: 0 }, fractional, 1_000_000), 1, 'an exact half rounds up')
assert.equal(creditOf({ input: 499_999, cacheRead: 0, output: 0, reasoning: 0 }, fractional, 1_000_000), 0, 'just below half rounds down')
assert.equal(creditOf({ input: 500_001, cacheRead: 0, output: 0, reasoning: 0 }, fractional, 1_000_000), 1, 'just above half rounds up')
console.log('✓ scaled decimal parsing is exact and bounded')

// ---- integration: schema, policy API, catalog, quotas, the gateway, CSV, upgrade ----
const databaseUrl = process.env.DSH_CHECK_DATABASE_URL
if (databaseUrl === undefined || databaseUrl === '') {
  if (process.env.DSH_REQUIRE_CREDITS_DB === '1') {
    throw new Error('DSH_REQUIRE_CREDITS_DB=1 but DSH_CHECK_DATABASE_URL is not set; point it at an empty dsh_test_* database')
  }
  console.log('… PostgreSQL contract skipped: set DSH_CHECK_DATABASE_URL to an empty dsh_test_* database to run it')
} else {
  await databaseContract(databaseUrl)
}

async function databaseContract(url) {
  const parsedDatabase = new URL(url)
  if (!parsedDatabase.pathname.startsWith('/dsh_test_')) throw new Error('The contract database name must start with dsh_test_')

  const db = await openDb(url)
  let app
  let gatewayApp
  let upstreamServer
  let failUpstream = false
  let hugeUsage = false
  let billingRenamed = false
  try {
    // Resetting is destructive, so an existing database is only rebuilt when the
    // operator asked for it. The name guard above keeps production out of reach.
    const existing = await db.all("SELECT table_name AS name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE'")
    if (existing.length > 0) {
      if (process.env.DSH_CHECK_DATABASE_RESET !== '1') {
        throw new Error('The contract database already has tables (' + existing.map(row => String(row.name)).join(', ')
          + '); set DSH_CHECK_DATABASE_RESET=1 to rebuild it, or point DSH_CHECK_DATABASE_URL at an empty dsh_test_* database')
      }
      await db.run('DROP SCHEMA public CASCADE')
      await db.run('CREATE SCHEMA public')
    }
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

    // Task 3 changed the input rate; start from a known baseline.
    await store.updatePolicy({ inputCreditsPerMillion: 100_000_000 })

    app = await createApp({ config: loadConfig({
      DSH_PUBLIC_URL: 'http://127.0.0.1', DSH_SERVER_SECRET: 'x'.repeat(40), PORT: '0', HOST: '127.0.0.1',
      DSH_TENANT_ID: 'policy-test', DSH_TENANT_NAME: 'Policy test', DSH_DEV_LOGIN: '1', DSH_BOOTSTRAP_TOKEN: 'bootstrap-secret', DSH_GATEWAY: 'none',
    }), db: await openDb(url) })
    const base = await app.listen()
    const login = await fetch(base + '/admin/api/session', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: 'bootstrap-secret' }),
    })
    assert.equal(login.status, 200, 'the bootstrap token opens a console session')
    const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0]
    assert.ok(cookie.startsWith('dsh_console='), 'the console cookie is set')
    const api = async (method, path, body) => {
      const response = await fetch(base + path, {
        method,
        headers: { cookie, 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
      return { status: response.status, body: await response.json() }
    }

    assert.equal((await api('GET', '/admin/api/policy')).body.inputCreditsPerMillion, 100_000_000)
    assert.deepEqual(await (async () => { const r = await api('PUT', '/admin/api/policy', { inputCreditsPerMillion: 110_000_000 }); return [r.status, r.body.inputCreditsPerMillion] })(), [200, 110_000_000])
    for (const patch of [{}, { unknown: 1 }, { inputCreditsPerMillion: 0 }, { inputCreditsPerMillion: -1 }, { inputCreditsPerMillion: 1.5 }, { inputCreditsPerMillion: Number.MAX_SAFE_INTEGER + 1 }, { cachedCreditsPerMillion: '20' }, { outputCreditsPerMillion: null }]) {
      assert.equal((await api('PUT', '/admin/api/policy', patch)).status, 400, JSON.stringify(patch))
    }
    assert.equal((await api('GET', '/admin/api/policy')).body.inputCreditsPerMillion, 110_000_000, 'invalid patches do not change the policy')

    // An auditor reads the rates but never changes them.
    const auditor = await store.createUser({ name: 'Auditor', email: 'auditor@example.test', role: 'auditor' })
    const auditorSession = await app.auth.consoleSession(auditor)
    const asAuditor = async (method, path, body) => {
      const response = await fetch(base + path, {
        method, headers: { cookie: 'dsh_console=' + auditorSession, 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
      return { status: response.status, body: await response.json() }
    }
    assert.equal((await asAuditor('GET', '/admin/api/policy')).status, 200, 'an auditor may read the credit rates')
    const auditorWrite = await asAuditor('PUT', '/admin/api/policy', { inputCreditsPerMillion: 999_999 })
    assert.equal(auditorWrite.status, 403, 'an auditor may not change the credit rates')
    assert.equal(auditorWrite.body.error, 'read_only')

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

    // ---- credits on the wire: successful requests only, the serving model's
    // multiplier, fallback counted on the fallback model, and accounting
    // failures failing closed through the same counter as failed writes ----
    upstreamServer = createServer((req, res) => {
      let text = ''
      req.on('data', chunk => { text += chunk })
      req.on('end', () => {
        const body = JSON.parse(text)
        const usage = hugeUsage
          ? { prompt_tokens: 20_000_000, completion_tokens: 0 }
          : { prompt_tokens: 1000, prompt_tokens_details: { cached_tokens: 800 }, completion_tokens: 500 }
        res.writeHead(failUpstream ? 500 : 200, { 'content-type': 'application/json' })
        failUpstream = false
        res.end(JSON.stringify({ model: body.model, usage }))
      })
    })
    await new Promise(resolve => upstreamServer.listen(0, '127.0.0.1', resolve))
    const upstreamAddress = upstreamServer.address()
    if (typeof upstreamAddress !== 'object' || upstreamAddress === null) throw new Error('upstream has no port')

    gatewayApp = await createApp({ config: loadConfig({
      DSH_PUBLIC_URL: 'http://127.0.0.1', DSH_SERVER_SECRET: 'x'.repeat(40), PORT: '0', HOST: '127.0.0.1',
      DSH_TENANT_ID: 'policy-test', DSH_TENANT_NAME: 'Policy test', DSH_DEV_LOGIN: '1', DSH_GATEWAY: 'direct',
      DSH_UPSTREAM_URL: 'http://127.0.0.1:' + String(upstreamAddress.port), DSH_UPSTREAM_KEY: 'test-upstream-key',
    }), db: await openDb(url) })
    const gatewayBase = await gatewayApp.listen()
    // The API test above changed the input rate; restore the documented default
    // before using the fixed arithmetic expectations below.
    await store.updatePolicy({ inputCreditsPerMillion: 100_000_000 })

    const person = await store.createUser({ name: 'Credit User', email: 'credit@example.test' })
    const now = Date.now()
    await db.run('INSERT INTO devices (id, tenant_id, user_id, public_key, platform, arch, hostname, client_version, status, created_at, last_seen_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)',
      ['device-credit', 'policy-test', person.id, 'test-public-key', 'linux', 'x64', 'credit-host', '1.0.0', 'active', now, now])
    const personalKey = 'sk-dsh-credit-test'
    await db.run('INSERT INTO proxy_keys (key_hash, tenant_id, user_id, created_at, device_id) VALUES ($1, $2, $3, $4, $5)',
      [sha256(personalKey), 'policy-test', person.id, now, 'device-credit'])
    for (const [id, multiplier, upstreamModel] of [['credited-chat', 1_000_000, 'credited-chat'], ['fallback-chat', 10_000_000, 'fallback-chat']]) {
      await db.run('INSERT INTO catalog_models (tenant_id, id, name, upstream_id, upstream_model, input_price, output_price, cache_read_price, multiplier, context_window, tags, recommended, enabled, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, NULL, NULL, NULL, $6, NULL, $7, 0, 1, $8, $8)',
        ['policy-test', id, id, 'default', upstreamModel, multiplier, '[]', now])
    }
    const spec = { models: { providers: { company: { api: 'openai-completions', baseURL: 'http://gateway.test/llm/v1', credential: 'DSH_ORG_GATEWAY_KEY', models: [{ id: 'credited-chat' }, { id: 'fallback-chat' }] } } } }
    await db.run('INSERT INTO profiles (id, tenant_id, name, description, current_version, created_at, updated_at) VALUES ($1, $2, $3, NULL, 1, $4, $4)', ['profile-credit', 'policy-test', 'Credit profile', now])
    await db.run('INSERT INTO profile_versions (tenant_id, profile_id, version, spec, note, created_by, created_at) VALUES ($1, $2, 1, $3, NULL, NULL, $4)', ['policy-test', 'profile-credit', JSON.stringify(spec), now])
    await db.run('INSERT INTO profile_bindings (id, tenant_id, profile_id, target_type, target_id, priority, created_at) VALUES ($1, $2, $3, $4, $5, 0, $6)', ['binding-credit', 'policy-test', 'profile-credit', 'tenant', 'policy-test', now])

    async function callModelRaw(model = 'credited-chat') {
      const response = await fetch(gatewayBase + '/llm/v1/chat/completions', {
        method: 'POST', headers: { authorization: 'Bearer ' + personalKey, 'content-type': 'application/json' },
        body: JSON.stringify({ model, messages: [{ role: 'user', content: 'test' }] }),
      })
      // The gateway records a request before it ends the response, not before it
      // sends the headers: read to the end, or the row below races the record.
      return { status: response.status, text: await response.text() }
    }
    async function callModel(model = 'credited-chat') {
      const result = await callModelRaw(model)
      return { status: result.status }
    }
    const latestRow = async () => db.get('SELECT model, status, fallback_from, credits_micro, cost_micros FROM gateway_requests WHERE tenant_id = $1 ORDER BY started_at DESC, id DESC LIMIT 1', ['policy-test'])

    assert.equal((await callModel()).status, 200)
    const first = await latestRow()
    assert.equal(Number(first.credits_micro), 236_000, 'successful cached usage is charged once')
    assert.equal(first.cost_micros, null, 'no legacy prices means no legacy cost')

    await db.run('UPDATE catalog_models SET multiplier = NULL WHERE tenant_id = $1 AND id = $2', ['policy-test', 'credited-chat'])
    assert.equal((await callModel()).status, 200)
    assert.equal((await latestRow()).credits_micro, null, 'a null multiplier stays unpriced')

    await db.run('UPDATE catalog_models SET multiplier = $1 WHERE tenant_id = $2 AND id = $3', [10_000_000, 'policy-test', 'credited-chat'])
    assert.equal((await callModel()).status, 200)
    assert.equal(Number((await latestRow()).credits_micro), 2_360_000, '10x uses the selected model multiplier')

    failUpstream = true
    assert.equal((await callModel()).status, 500)
    const failed = await latestRow()
    assert.equal(failed.credits_micro, null, 'a failed response never earns credits')
    assert.equal(failed.status, 'error')

    await db.run('INSERT INTO quotas (id, tenant_id, scope_type, scope_id, period, metric, amount, action, fallback_model, created_at, updated_at) VALUES ($1, $2, $3, NULL, $4, $5, $6, $7, $8, $9, $9)',
      ['quota-fallback', 'policy-test', 'member_default', 'day', 'credits', 1, 'fallback', 'fallback-chat', now])
    assert.equal((await callModel('credited-chat')).status, 200)
    const fallbackRow = await latestRow()
    assert.equal(fallbackRow.model, 'fallback-chat')
    assert.equal(fallbackRow.fallback_from, 'credited-chat')
    assert.equal(Number(fallbackRow.credits_micro), 2_360_000, 'fallback uses the fallback model multiplier')
    await db.run('DELETE FROM quotas WHERE tenant_id = $1 AND id = $2', ['policy-test', 'quota-fallback'])

    // A spent credit limit must read as credits, never as requests.
    await db.run('INSERT INTO quotas (id, tenant_id, scope_type, scope_id, period, metric, amount, action, fallback_model, created_at, updated_at) VALUES ($1, $2, $3, NULL, $4, $5, $6, $7, NULL, $8, $8)',
      ['quota-block', 'policy-test', 'member_default', 'day', 'credits', 1, 'block', now])
    const blocked = await callModelRaw('credited-chat')
    assert.equal(blocked.status, 429)
    const blockedError = JSON.parse(blocked.text).error
    assert.equal(blockedError.type, 'quota_exceeded')
    assert.ok(blockedError.message.includes('0.000001 credits'), 'the refusal names credits with the decimal limit: ' + blockedError.message)
    assert.ok(!blockedError.message.includes('requests'), 'a credit limit is never reported as requests: ' + blockedError.message)
    await db.run('DELETE FROM quotas WHERE tenant_id = $1 AND id = $2', ['policy-test', 'quota-block'])

    // Policy failures share the same fail-closed counter as failed writes.
    await db.run('ALTER TABLE billing_policy RENAME TO billing_policy_offline')
    billingRenamed = true
    for (let index = 0; index < 3; index += 1) assert.equal((await callModel()).status, 200, 'the request still runs while its accounting fails')
    assert.equal((await callModel()).status, 503, 'the next request is refused after three accounting failures')
    await db.run('ALTER TABLE billing_policy_offline RENAME TO billing_policy')
    billingRenamed = false
    assert.equal((await callModel()).status, 200, 'accounting recovers once the policy is readable again')
    const summary = await api('GET', '/admin/api/usage/summary')
    assert.equal(summary.body.totals.creditsMicro, 7_316_000, 'summary sums the four credited successes (0.236 + 2.36 + 2.36 + 2.36 credits)')
    assert.equal(summary.body.totals.uncredited, 1, 'only the deliberately unpriced success counts as uncredited; failures and refusals do not')
    assert.equal(summary.body.totals.costMicros, 0, 'legacy totals remain numeric and separate')
    const sorted = (rows) => rows.every((row, index) => index === 0 || rows[index - 1].creditsMicro >= row.creditsMicro)
    assert.ok(sorted(summary.body.byUser) && sorted(summary.body.byModel) && sorted(summary.body.byClient), 'distribution rows come back sorted by credits')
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

    // A price that cannot be computed must not lose the usage row: the request
    // still completes and is recorded, only without credits.
    await store.updatePolicy({ inputCreditsPerMillion: 1_000_000_000_000, cachedCreditsPerMillion: 1, outputCreditsPerMillion: 1 })
    await db.run('UPDATE catalog_models SET multiplier = $1 WHERE tenant_id = $2 AND id = $3', [1_000_000_000, 'policy-test', 'credited-chat'])
    hugeUsage = true
    assert.equal((await callModel('credited-chat')).status, 200, 'a request that cannot be priced still completes')
    const hugeRow = await db.get("SELECT status, credits_micro FROM gateway_requests WHERE tenant_id = $1 AND model = $2 ORDER BY started_at DESC, id DESC LIMIT 1", ['policy-test', 'credited-chat'])
    assert.equal(hugeRow.status, 'ok', 'the unpriceable request is still recorded')
    assert.equal(hugeRow.credits_micro, null, 'an unpriceable request is recorded without credits')
    hugeUsage = false
    await store.updatePolicy({ inputCreditsPerMillion: 100_000_000, cachedCreditsPerMillion: 20_000_000, outputCreditsPerMillion: 400_000_000 })

    // ---- v7 -> v8 against data that already existed: the real upgrade path ----
    await db.run('DROP SCHEMA public CASCADE')
    await db.run('CREATE SCHEMA public')
    await migrate(db)
    // Rebuild the v7 shape and forget that migration 8 ran.
    await db.run('ALTER TABLE gateway_requests DROP COLUMN credits_micro')
    await db.run('ALTER TABLE catalog_models DROP CONSTRAINT catalog_models_multiplier_check')
    await db.run('ALTER TABLE catalog_models DROP COLUMN multiplier')
    await db.run('DROP TABLE billing_policy')
    await db.run('DELETE FROM schema_migrations WHERE id = $1', [8])
    const legacyNow = Date.now()
    await db.run('INSERT INTO users (id, tenant_id, name, email, role, status, department_id, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $6, NULL, $7, $7)',
      ['legacy-user', 'policy-test', 'Legacy', 'legacy@example.test', 'admin', 'active', legacyNow])
    await db.run('INSERT INTO catalog_models (tenant_id, id, name, upstream_id, upstream_model, input_price, output_price, cache_read_price, context_window, tags, recommended, enabled, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $6, $7, NULL, NULL, $8, 0, 1, $9, $9)',
      ['policy-test', 'legacy-model', 'Legacy model', 'default', 'legacy-model', 2_000_000, 8_000_000, '[]', legacyNow])
    await db.run('INSERT INTO gateway_requests (id, tenant_id, user_id, department_id, started_at, day, endpoint, model, served_model, upstream_id, fallback_from, client, stream, status, http_status, error, stop_reason, input_tokens, cache_read_tokens, output_tokens, reasoning_tokens, cost_micros, ttft_ms, duration_ms, device_id) VALUES ($1, $2, $3, NULL, $4, $5, $6, $7, $8, $9, NULL, $10, 0, $11, 200, NULL, NULL, $12, $13, $14, 0, $15, NULL, $16, NULL)',
      ['legacy-request', 'policy-test', 'legacy-user', legacyNow, '2026-11-01', 'chat/completions', 'legacy-model', 'legacy-model', 'default', 'legacy-client', 'ok', 200, 800, 500, 6_000, 1_200])

    await migrate(db)
    const upgradedModel = await db.get('SELECT multiplier, input_price FROM catalog_models WHERE tenant_id = $1 AND id = $2', ['policy-test', 'legacy-model'])
    assert.equal(Number(upgradedModel.multiplier), 1_000_000, 'an existing model gains the 1x multiplier')
    assert.equal(Number(upgradedModel.input_price), 2_000_000, 'its legacy prices survive the upgrade')
    const upgradedRequest = await db.get('SELECT cost_micros, credits_micro FROM gateway_requests WHERE id = $1', ['legacy-request'])
    assert.equal(Number(upgradedRequest.cost_micros), 6_000, 'historical cost is untouched')
    assert.equal(upgradedRequest.credits_micro, null, 'history starts with no credits')
    assert.equal((await store.policy()).inputCreditsPerMillion, 100_000_000, 'the upgrade creates the default rates')
    console.log('✓ an existing database upgrades without rewriting history')
    console.log('✓ migration 8 and tenant-scoped policy persistence')
  } finally {
    // Each app closes the pool it was given; the shared `db` is closed separately.
    if (upstreamServer !== undefined) await new Promise(resolve => upstreamServer.close(resolve))
    if (billingRenamed) await db.run('ALTER TABLE billing_policy_offline RENAME TO billing_policy')
    await gatewayApp?.close()
    await app?.close()
    await db.close()
  }
}
