# Console Password Sign-In Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let administrators and auditors sign in to the DSH Desktop Pro console with an e-mail and password, created through a Dify-style first-run setup page.

**Architecture:** Password sign-in becomes a fourth way to obtain the existing `console` session — alongside SSO, development login and the bootstrap token. New unauthenticated endpoints (`setup-state`, `setup`, `login`) and one authenticated endpoint (`change-password`) live in `apps/server/src/app.ts`; password hashing lives in `crypto.ts`; the session itself is still written by the existing `auth.consoleSession()`, which also closes the bootstrap token. The console grows a first-run page and a rewritten login page, both plain DOM built with the existing `h()`/`field()`/`button()` helpers.

**Tech Stack:** Node.js 24 (runs the TypeScript sources directly, type-stripping only — no enums, no parameter properties), `node:crypto` scrypt, plain-JS console (`apps/console/`), PostgreSQL 16 or SQLite via the shared `Db` shim, contract tests in `scripts/check-*.mjs`.

**Design doc:** `docs/superpowers/specs/2026-11-26-console-password-login-design.md`

---

## File Structure

| File | Responsibility |
|---|---|
| `apps/server/src/crypto.ts` | `hashPassword`, `verifyPassword`, `passwordProblem` — every password rule and every byte of hashing lives here and nowhere else |
| `apps/server/src/migrations.ts` | Migration 7: two nullable columns on `users` |
| `apps/server/src/store.ts` | `hasAdministrator`, `createFirstAdministrator`, `passwordHashOf`, `setPassword` — the SQL for password rows |
| `apps/server/src/app.ts` | The four endpoints; the per-process lockout map; wiring into the existing router |
| `apps/console/page-setup.js` | First-run page: name, e-mail, password, confirmation, strength meter |
| `apps/console/page-password.js` | Change-password dialog, shared strength-meter helper |
| `apps/console/app.js` | `login()` becomes the e-mail/password form; boot asks `setup-state` first; avatar menu gains "Change password" |
| `apps/console/style.css` | `.strength` meter, `.login-card .error` line, `.login-card .alt` secondary link |
| `apps/console/i18n.js` / `i18n-en.js` | ~20 new strings |
| `apps/console/api.js` | `describeError()` gains the new codes |
| `scripts/check-console-auth.mjs` | One contract test walking the whole feature |
| `package.json` | `check:console-auth` script |

**Why these boundaries:** password hashing must be one module so the server and the tests agree on the stored format; the SQL for `users.password_hash` must be in `store.ts` so `app.ts` keeps containing no SQL (matching the rest of the file); the strength meter is shared by setup and change-password so it lives in one exported helper.

---

## Task 1: Password helpers

**Files:**
- Modify: `apps/server/src/crypto.ts` (append after `createSealer`)
- Create: `scripts/check-console-auth.mjs`
- Modify: `package.json:80` (the `scripts` block)

- [ ] **Step 1: Write the failing test**

Create `scripts/check-console-auth.mjs`:

```js
/**
 * Console password sign-in: the hash format, first-run setup, password login,
 * lockout, password change, and the bootstrap token closing itself.
 *
 * Runs against SQLite by default; `DSH_CHECK_DATABASE_URL=postgres://…` runs the
 * same flow against an empty PostgreSQL database.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { hashPassword, passwordProblem, verifyPassword } from '../apps/server/src/crypto.ts'
import { createApp } from '../apps/server/src/app.ts'
import { loadConfig } from '../apps/server/src/config.ts'
import { openDb } from '../apps/server/src/db.ts'

// ---- the hash format ----

const stored = hashPassword('GoodPass1')
assert.match(stored, /^scrypt\$N=16384,r=8,p=1\$[A-Za-z0-9+/=]+\$[A-Za-z0-9+/=]+$/, 'the record is self-describing')
assert.equal(verifyPassword('GoodPass1', stored), true, 'the right password verifies')
assert.equal(verifyPassword('GoodPass2', stored), false, 'a wrong password does not')
assert.equal(verifyPassword('GoodPass1', 'garbage'), false, 'a malformed record never verifies')
assert.equal(verifyPassword('GoodPass1', 'scrypt$N=x,r=8,p=1$AA$AA'), false, 'non-numeric parameters never verify')
assert.notEqual(hashPassword('GoodPass1'), hashPassword('GoodPass1'), 'each hash salts itself')

// ---- the password rules ----

assert.equal(passwordProblem('short1A'), 'weak_password', 'under eight characters is weak')
assert.equal(passwordProblem('alllowercase1'), 'weak_password', 'needs an uppercase letter')
assert.equal(passwordProblem('ALLUPPERCASE1'), 'weak_password', 'needs a lowercase letter')
assert.equal(passwordProblem('NoDigitsHere'), 'weak_password', 'needs a digit')
assert.equal(passwordProblem('GoodPass1'), null, 'eight characters with every class passes')
assert.equal(passwordProblem('GoodPass1!'), null, 'a symbol is allowed but not required')

console.log('[check-console-auth] password helpers OK')
```

- [ ] **Step 2: Add the script to package.json**

In `package.json`, inside `"scripts"`, after the `"check:server"` line, add:

```json
    "check:console-auth": "node scripts/check-console-auth.mjs",
```

- [ ] **Step 3: Run the test to verify it fails**

Run: `node scripts/check-console-auth.mjs`
Expected: FAIL — `SyntaxError: The requested module '../apps/server/src/crypto.ts' does not provide an export named 'hashPassword'`

- [ ] **Step 4: Write the implementation**

In `apps/server/src/crypto.ts`, extend the import line at the top:

```ts
import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto'
```

Then append after `createSealer`:

```ts
/**
 * Passwords: scrypt with a per-password salt, stored as a self-describing
 * string so the cost parameters can move later without a flag day.
 *   scrypt$N=16384,r=8,p=1$<salt-base64>$<hash-base64>
 * `maxmem` is raised because Node's default 32 MB is below what N=16384 needs.
 */
const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 32, saltBytes: 16, maxmem: 64 * 1024 * 1024 } as const

export function hashPassword(plain: string): string {
  const salt = randomBytes(SCRYPT.saltBytes)
  const key = scryptSync(plain, salt, SCRYPT.keylen, { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p, maxmem: SCRYPT.maxmem })
  return 'scrypt$N=' + SCRYPT.N + ',r=' + SCRYPT.r + ',p=' + SCRYPT.p
    + '$' + salt.toString('base64') + '$' + key.toString('base64')
}

export function verifyPassword(plain: string, stored: string): boolean {
  const parts = stored.split('$')
  if (parts.length !== 4 || parts[0] !== 'scrypt') return false
  const params = /^N=(\d+),r=(\d+),p=(\d+)$/.exec(parts[1] ?? '')
  if (params === null) return false
  const N = Number(params[1])
  const r = Number(params[2])
  const p = Number(params[3])
  if (![N, r, p].every(Number.isSafeInteger)) return false
  const salt = Buffer.from(parts[2] ?? '', 'base64')
  const expected = Buffer.from(parts[3] ?? '', 'base64')
  if (salt.length === 0 || expected.length === 0) return false
  let actual: Buffer
  try {
    actual = scryptSync(plain, salt, expected.length, { N, r, p, maxmem: SCRYPT.maxmem })
  } catch {
    return false
  }
  return actual.length === expected.length && timingSafeEqual(actual, expected)
}

/**
 * The password rules, in one place so the server enforces them and the console
 * can only display them. Returns the error code, or `null` when acceptable.
 * Symbols are allowed but never required — a requirement sends people to a
 * sticky note on the monitor.
 */
export function passwordProblem(password: string): string | null {
  if (password.length < 8) return 'weak_password'
  if (!/[a-z]/.test(password)) return 'weak_password'
  if (!/[A-Z]/.test(password)) return 'weak_password'
  if (!/[0-9]/.test(password)) return 'weak_password'
  return null
}
```

- [ ] **Step 5: Run the test to verify it passes**

Run: `node scripts/check-console-auth.mjs`
Expected: PASS — prints `[check-console-auth] password helpers OK`

- [ ] **Step 6: Commit**

```bash
git add apps/server/src/crypto.ts scripts/check-console-auth.mjs package.json
git commit -m "feat(server): scrypt password helpers for console sign-in"
```

---

## Task 2: Migration 7 — password columns

**Files:**
- Modify: `apps/server/src/migrations.ts:185` (end of the `MIGRATIONS` array)

- [ ] **Step 1: Write the failing test**

In `scripts/check-console-auth.mjs`, replace the final `console.log` line with the fixture and the column assertion:

```js
console.log('[check-console-auth] password helpers OK')

// ---- fixture ----

const work = mkdtempSync(join(tmpdir(), 'dsh-console-auth-'))
const config = loadConfig({
  DSH_PUBLIC_URL: 'http://127.0.0.1', DSH_SERVER_SECRET: 'x'.repeat(40), PORT: '0', HOST: '127.0.0.1',
  DSH_TENANT_ID: 'acme', DSH_TENANT_NAME: 'Acme', DSH_BOOTSTRAP_TOKEN: 'bootstrap-secret',
  // loadConfig refuses to start with no way to sign in at all; dev login is the
  // cheapest way to satisfy it when the test is only exercising passwords.
  DSH_DEV_LOGIN: '1',
  DSH_GATEWAY: 'none',
})
const db = await openDb(process.env.DSH_CHECK_DATABASE_URL ?? 'sqlite:' + join(work, 'server.sqlite'))
const app = await createApp({ config, db })
const base = await app.listen()

/** A console request. Node's fetch sends no Origin, so crossSiteWrite lets it through. */
async function call(method, path, body, cookie = '') {
  const response = await fetch(base + path, {
    method,
    headers: { ...cookie !== '' && { cookie }, ...body !== undefined && { 'content-type': 'application/json' } },
    ...body !== undefined && { body: JSON.stringify(body) },
  })
  const text = await response.text()
  return {
    status: response.status,
    body: text.startsWith('{') ? JSON.parse(text) : text,
    cookie: (response.headers.get('set-cookie') ?? '').split(';')[0],
  }
}

try {
  // ---- the columns exist ----

  const columns = await db.all('SELECT column_name AS name FROM information_schema.columns WHERE table_name = $1', ['users'])
    .catch(async () => db.all("SELECT name FROM pragma_table_info('users')"))
  const names = columns.map(column => column.name)
  assert.ok(names.includes('password_hash'), 'users has password_hash')
  assert.ok(names.includes('password_updated_at'), 'users has password_updated_at')

  console.log('[check-console-auth] migration OK')
} finally {
  await app.close()
  rmSync(work, { recursive: true, force: true })
}
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `node scripts/check-console-auth.mjs`
Expected: FAIL — `AssertionError: users has password_hash`

- [ ] **Step 3: Write the implementation**

In `apps/server/src/migrations.ts`, inside `MIGRATIONS`, after the entry with `id: 6` and before the closing `]`:

```ts
  {
    id: 7,
    statements: [
      // Console password sign-in. NULL means "never set": SSO users and
      // directory-synced members stay NULL and keep signing in through the IdP.
      `ALTER TABLE users ADD COLUMN password_hash TEXT`,
      `ALTER TABLE users ADD COLUMN password_updated_at BIGINT`,
    ],
  },
```

- [ ] **Step 4: Run the test to verify it passes**

Run: `node scripts/check-console-auth.mjs`
Expected: PASS — prints `[check-console-auth] password helpers OK` and `[check-console-auth] migration OK`

Also confirm the existing suite still runs (the new columns must not disturb it):

Run: `node scripts/check-server.mjs`
Expected: PASS — its existing assertions still hold

- [ ] **Step 5: Commit**

```bash
git add apps/server/src/migrations.ts scripts/check-console-auth.mjs
git commit -m "feat(server): migration 7 adds users.password_hash"
```

---

## Task 3: Store — administrator queries and password rows

**Files:**
- Modify: `apps/server/src/store.ts` (add four functions inside `createStore`, before the `return {` at the end)

- [ ] **Step 1: Write the failing test**

In `scripts/check-console-auth.mjs`, **append** the store assertions after the column assertions (keep everything above), and add the two lines that build the store to the fixture block:

```js
  // ---- the store knows whether an administrator exists ----

  assert.equal((await db.get("SELECT COUNT(*) AS n FROM users WHERE tenant_id = $1 AND role = 'admin'", ['acme'])).n, 0, 'a fresh tenant has no administrator')

  const created = await store.createFirstAdministrator({ name: 'Ada', email: 'ada@acme.example', passwordHash: hashPassword('GoodPass1') })
  assert.equal(created.role, 'admin', 'the first administrator is an admin')
  assert.equal(created.email, 'ada@acme.example', 'the e-mail is stored lower-cased')
  assert.equal(await store.hasAdministrator(), true, 'now there is an administrator')
  assert.notEqual(await store.passwordHashOf(created.id), null, 'the hash is readable back')
  assert.equal(await store.passwordHashOf('usr_missing'), null, 'an unknown id has no hash')

  await assert.rejects(
    () => store.createFirstAdministrator({ name: 'Eve', email: 'eve@acme.example', passwordHash: hashPassword('GoodPass2') }),
    (error) => error.status === 409 && error.code === 'already_initialized',
    'a second first-run setup is refused',
  )
  assert.equal((await db.get("SELECT COUNT(*) AS n FROM users WHERE tenant_id = $1 AND role = 'admin'", ['acme'])).n, 1, 'the refused setup created nobody')

  await store.setPassword(created.id, null)
  assert.equal(await store.passwordHashOf(created.id), null, 'clearing a password is possible')
  await store.setPassword(created.id, hashPassword('GoodPass1'))
```

The fixture needs the store, so add these lines to the fixture block right after `const app = await createApp(...)`:

```js
const { createStore } = await import('../apps/server/src/store.ts')
const { createSealer } = await import('../apps/server/src/crypto.ts')
const store = createStore(db, 'acme', createSealer(config.secret))
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `node scripts/check-console-auth.mjs`
Expected: FAIL — `TypeError: store.createFirstAdministrator is not a function`

- [ ] **Step 3: Write the implementation**

In `apps/server/src/store.ts`, inside `createStore`, add these four functions (put them after `async function audit` so they sit together):

```ts
  /**
   * Whether the organisation has an administrator yet. The console asks this
   * before rendering: with none, the only way in is the setup form.
   */
  async function hasAdministrator(): Promise<boolean> {
    const row = await db.get<{ n: number }>(
      "SELECT COUNT(*) AS n FROM users WHERE tenant_id = $1 AND role = 'admin'", [tenantId])
    return (row?.n ?? 0) > 0
  }

  /**
   * Create the very first administrator. The check and the insert share one
   * transaction, so two consoles racing the setup form cannot both win.
   */
  async function createFirstAdministrator(input: { name: string; email: string; passwordHash: string }): Promise<User> {
    return db.transaction(async (tx) => {
      const row = await tx.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM users WHERE tenant_id = $1 AND role = 'admin'", [tenantId])
      if ((row?.n ?? 0) > 0) throw new HttpError(409, 'already_initialized')
      const id = newId('usr')
      const at = Date.now()
      await tx.run(
        'INSERT INTO users (id, tenant_id, name, email, role, status, department_id, created_at, updated_at, password_hash, password_updated_at) '
        + 'VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)',
        [id, tenantId, input.name, input.email, 'admin', 'active', null, at, at, input.passwordHash, at])
      await tx.run('UPDATE tenants SET config_revision = config_revision + 1 WHERE id = $1', [tenantId])
      return { id, name: input.name, email: input.email, role: 'admin', status: 'active', department_id: null, source: null, disabled_by: null }
    })
  }

  /** The stored hash for one person, or `null` when they never set a password. */
  async function passwordHashOf(userId: string): Promise<string | null> {
    const row = await db.get<{ password_hash: string | null }>(
      'SELECT password_hash FROM users WHERE tenant_id = $1 AND id = $2', [tenantId, userId])
    return row?.password_hash ?? null
  }

  /** Write (or clear, with `null`) a password. Never bumps the config revision: nothing a device receives depends on it. */
  async function setPassword(userId: string, hash: string | null): Promise<void> {
    await db.run(
      'UPDATE users SET password_hash = $1, password_updated_at = $2, updated_at = $2 WHERE tenant_id = $3 AND id = $4',
      [hash, Date.now(), tenantId, userId])
  }
```

Then add them to the object returned by `createStore` (the existing `return { ... }`):

```ts
    hasAdministrator, createFirstAdministrator, passwordHashOf, setPassword,
```

- [ ] **Step 4: Run the test to verify it passes**

Run: `node scripts/check-console-auth.mjs`
Expected: PASS — prints all three `OK` lines

- [ ] **Step 5: Commit**

```bash
git add apps/server/src/store.ts scripts/check-console-auth.mjs
git commit -m "feat(server): store queries for the first administrator and password rows"
```

---

## Task 4: `GET /admin/api/setup-state` and `POST /admin/api/setup`

**Files:**
- Modify: `apps/server/src/app.ts:340` (insert a `first-run setup` section before `// ---------- console sign-in ----------`)

- [ ] **Step 1: Write the failing test**

In `scripts/check-console-auth.mjs`, **append** the endpoint assertions after the store assertions (keep everything above):

```js
  // ---- first-run setup ----

  assert.deepEqual((await call('GET', '/admin/api/setup-state')).body, { needsSetup: false }, 'with an administrator, setup is closed')
  assert.deepEqual(await (async () => { const r = await call('POST', '/admin/api/setup', { name: 'Eve', email: 'eve@acme.example', password: 'GoodPass2' }); return [r.status, r.body.error] })(),
    [409, 'already_initialized'], 'setup refuses when an administrator exists')

  // A second tenant with no administrator at all: the real first-run path.
  const freshWork = mkdtempSync(join(tmpdir(), 'dsh-console-setup-'))
  const freshConfig = loadConfig({
    DSH_PUBLIC_URL: 'http://127.0.0.1', DSH_SERVER_SECRET: 'y'.repeat(40), PORT: '0', HOST: '127.0.0.1',
    DSH_TENANT_ID: 'fresh', DSH_TENANT_NAME: 'Fresh', DSH_GATEWAY: 'none',
    DSH_DEV_LOGIN: '1', DSH_BOOTSTRAP_TOKEN: 'fresh-bootstrap',
  })
  const freshDb = await openDb('sqlite:' + join(freshWork, 'fresh.sqlite'))
  const freshApp = await createApp({ config: freshConfig, db: freshDb })
  const freshBase = await freshApp.listen()
  async function freshCall(method, path, body, cookie = '') {
    const response = await fetch(freshBase + path, {
      method,
      headers: { ...cookie !== '' && { cookie }, ...body !== undefined && { 'content-type': 'application/json' } },
      ...body !== undefined && { body: JSON.stringify(body) },
    })
    const text = await response.text()
    return { status: response.status, body: text.startsWith('{') ? JSON.parse(text) : text, cookie: (response.headers.get('set-cookie') ?? '').split(';')[0] }
  }
  try {
    assert.deepEqual((await freshCall('GET', '/admin/api/setup-state')).body, { needsSetup: true }, 'an empty tenant needs setup')

    assert.deepEqual(await (async () => { const r = await freshCall('POST', '/admin/api/setup', { name: '', email: 'a@b.c', password: 'GoodPass1' }); return [r.status, r.body.error] })(),
      [400, 'invalid_name'], 'a blank name is refused')
    assert.deepEqual(await (async () => { const r = await freshCall('POST', '/admin/api/setup', { name: 'Ada', email: 'not-an-email', password: 'GoodPass1' }); return [r.status, r.body.error] })(),
      [400, 'invalid_email'], 'a malformed e-mail is refused')
    assert.deepEqual(await (async () => { const r = await freshCall('POST', '/admin/api/setup', { name: 'Ada', email: 'ada@fresh.example', password: 'weakpass' }); return [r.status, r.body.error] })(),
      [400, 'weak_password'], 'a weak password is refused')
    assert.equal((await freshDb.get("SELECT COUNT(*) AS n FROM users WHERE tenant_id = $1", ['fresh'])).n, 0, 'refused setups create nobody')

    const setup = await freshCall('POST', '/admin/api/setup', { name: 'Ada', email: 'ada@fresh.example', password: 'GoodPass1' })
    assert.equal(setup.status, 200, 'setup succeeds')
    assert.ok(setup.cookie.startsWith('dsh_console='), 'setup signs the new administrator in')
    assert.deepEqual((await freshCall('GET', '/admin/api/setup-state')).body, { needsSetup: false }, 'setup is closed afterwards')

    const me = await freshCall('GET', '/admin/api/me', undefined, setup.cookie)
    assert.equal(me.status, 200, 'the session cookie works')
    assert.equal(me.body.role, 'admin', 'the session is an administrator')

    assert.deepEqual(await (async () => { const r = await freshCall('POST', '/admin/api/setup', { name: 'Eve', email: 'eve@fresh.example', password: 'GoodPass2' }); return [r.status, r.body.error] })(),
      [409, 'already_initialized'], 'a second setup is refused')

    console.log('[check-console-auth] setup OK')
  } finally {
    await freshApp.close()
    rmSync(freshWork, { recursive: true, force: true })
  }
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `node scripts/check-console-auth.mjs`
Expected: FAIL — `AssertionError` on `needsSetup`, or a 404 body from the missing endpoint

- [ ] **Step 3: Write the implementation**

In `apps/server/src/app.ts`, add the imports at the top (extend the existing `crypto.ts` import — there is currently none, so add a new line near the other local imports):

```ts
import { hashPassword, passwordProblem, verifyPassword } from './crypto.ts'
```

Then insert this section immediately before the `// ---------- console sign-in ----------` comment (line ~340):

```ts
  // ---------- first-run setup ----------

  /**
   * The console asks this before rendering: with no administrator yet, the only
   * way in is the setup form. It answers with a boolean and nothing else.
   */
  router.get('/admin/api/setup-state', async ({ res }) => {
    sendJson(res, 200, { needsSetup: !await store.hasAdministrator() })
  })

  /**
   * Create the first administrator. Unauthenticated by necessity — there is
   * nobody to authenticate as yet — and closed for good once one exists.
   */
  router.post('/admin/api/setup', async ({ req, res }) => {
    const body = await readJson(req) as { name?: unknown; email?: unknown; password?: unknown }
    const name = str(body.name, 'name')
    const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : ''
    if (email === '' || email.length > 254 || !EMAIL.test(email)) throw new HttpError(400, 'invalid_email')
    const password = typeof body.password === 'string' ? body.password : ''
    if (passwordProblem(password) !== null) throw new HttpError(400, 'weak_password')
    const person = await store.createFirstAdministrator({ name, email, passwordHash: hashPassword(password) })
    await store.audit({ actorType: 'admin', actorId: person.id, action: 'console.setup', detail: { email } })
    const session = await auth.consoleSession(person)
    setCookie(res, CONSOLE_COOKIE, session, { secure: secureCookies, maxAge: config.refreshTokenDays * 86_400 })
    sendJson(res, 200, { ok: true })
  })
```

- [ ] **Step 4: Run the test to verify it passes**

Run: `node scripts/check-console-auth.mjs`
Expected: PASS — prints `[check-console-auth] setup OK`

If it fails on the cookie name, check `CONSOLE_COOKIE` in `app.ts` and use the constant in the assertion instead of the literal.

- [ ] **Step 5: Commit**

```bash
git add apps/server/src/app.ts scripts/check-console-auth.mjs
git commit -m "feat(server): first-run setup endpoints"
```

---

## Task 5: `POST /admin/api/login` with lockout

**Files:**
- Modify: `apps/server/src/app.ts` (inside the `first-run setup` section, after the setup route)

- [ ] **Step 1: Write the failing test**

In `scripts/check-console-auth.mjs`, inside the `fresh` block, after the `console.log('[check-console-auth] setup OK')` line, add the login walk:

```js
    // ---- password login ----

    const wrongPassword = await freshCall('POST', '/admin/api/login', { email: 'ada@fresh.example', password: 'WrongPass1' })
    const unknownEmail = await freshCall('POST', '/admin/api/login', { email: 'nobody@fresh.example', password: 'WrongPass1' })
    assert.deepEqual([wrongPassword.status, wrongPassword.body.error], [401, 'invalid_credentials'], 'a wrong password is refused')
    assert.deepEqual([unknownEmail.status, unknownEmail.body.error], [401, 'invalid_credentials'], 'an unknown address is refused')
    assert.deepEqual(wrongPassword.body, unknownEmail.body, 'both refusals are indistinguishable')

    const loggedIn = await freshCall('POST', '/admin/api/login', { email: 'ADA@fresh.example', password: 'GoodPass1' })
    assert.equal(loggedIn.status, 200, 'the right password signs in, case-insensitively on the e-mail')
    const loginMe = await freshCall('GET', '/admin/api/me', undefined, loggedIn.cookie)
    assert.equal(loginMe.body.role, 'admin', 'the login session is an administrator')

    // A person with no password at all: the SSO and directory path.
    const noPasswordId = 'usr_nopass'
    await freshDb.run("INSERT INTO users (id, tenant_id, name, email, role, status, department_id, created_at, updated_at) VALUES ($1, $2, $3, $4, 'admin', 'active', NULL, $5, $6)",
      [noPasswordId, 'fresh', 'Sso Only', 'sso@fresh.example', Date.now(), Date.now()])
    assert.deepEqual(await (async () => { const r = await freshCall('POST', '/admin/api/login', { email: 'sso@fresh.example', password: 'GoodPass1' }); return [r.status, r.body.error] })(),
      [403, 'no_password'], 'an account without a password is refused explicitly')

    // A member cannot open the console even with the right password.
    await freshDb.run("INSERT INTO users (id, tenant_id, name, email, role, status, department_id, created_at, updated_at, password_hash) VALUES ($1, $2, $3, $4, 'member', 'active', NULL, $5, $6, $7)",
      ['usr_member', 'fresh', 'Member', 'member@fresh.example', Date.now(), Date.now(), hashPassword('GoodPass1')])
    assert.deepEqual(await (async () => { const r = await freshCall('POST', '/admin/api/login', { email: 'member@fresh.example', password: 'GoodPass1' }); return [r.status, r.body.error] })(),
      [403, 'not_an_administrator'], 'members cannot open the console')

    // A disabled administrator is refused.
    await freshDb.run("INSERT INTO users (id, tenant_id, name, email, role, status, department_id, created_at, updated_at, password_hash) VALUES ($1, $2, $3, $4, 'admin', 'disabled', NULL, $5, $6, $7)",
      ['usr_disabled', 'fresh', 'Disabled', 'off@fresh.example', Date.now(), Date.now(), hashPassword('GoodPass1')])
    assert.deepEqual(await (async () => { const r = await freshCall('POST', '/admin/api/login', { email: 'off@fresh.example', password: 'GoodPass1' }); return [r.status, r.body.error] })(),
      [403, 'user_disabled'], 'a disabled account is refused')

    // ---- lockout: five misses, then refuse for a while ----

    for (let attempt = 0; attempt < 5; attempt += 1) {
      await freshCall('POST', '/admin/api/login', { email: 'ada@fresh.example', password: 'WrongPass1' })
    }
    const locked = await freshCall('POST', '/admin/api/login', { email: 'ada@fresh.example', password: 'GoodPass1' })
    assert.deepEqual([locked.status, locked.body.error], [429, 'too_many_attempts'], 'the sixth attempt is refused even with the right password')

    console.log('[check-console-auth] login OK')
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `node scripts/check-console-auth.mjs`
Expected: FAIL — 404 for `/admin/api/login`

- [ ] **Step 3: Write the implementation**

In `apps/server/src/app.ts`, append these two pieces.

First, the lockout state — put it at the top of the `first-run setup` section, just under the section comment:

```ts
  /**
   * Failed password attempts per e-mail, in this process. Five misses lock the
   * address for five minutes; a success clears the count. Like `usedProofs`,
   * this is per instance: a multi-instance deployment counts each separately.
   */
  const passwordFailures = new Map<string, { count: number; lockedUntil: number }>()
  const PASSWORD_LOCK_AFTER = 5
  const PASSWORD_LOCK_MS = 5 * 60_000

  function passwordLock(email: string): number {
    const entry = passwordFailures.get(email)
    if (entry === undefined) return 0
    if (entry.lockedUntil > Date.now()) return entry.lockedUntil
    passwordFailures.delete(email)
    return 0
  }

  function notePasswordFailure(email: string): void {
    const entry = passwordFailures.get(email) ?? { count: 0, lockedUntil: 0 }
    entry.count += 1
    if (entry.count >= PASSWORD_LOCK_AFTER) entry.lockedUntil = Date.now() + PASSWORD_LOCK_MS
    passwordFailures.set(email, entry)
  }

  /** One scrypt run against a throwaway hash, so an unknown address costs the same as a wrong password. */
  const DUMMY_PASSWORD_HASH = hashPassword('timing-equaliser-not-a-real-password')
```

Second, the login route (after the setup route):

```ts
  /**
   * E-mail and password. Every failure that could reveal whether an address is
   * registered answers exactly like a wrong password; the reason is recorded in
   * the audit log, never in the response.
   */
  router.post('/admin/api/login', async ({ req, res }) => {
    const body = await readJson(req) as { email?: unknown; password?: unknown }
    const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : ''
    const password = typeof body.password === 'string' ? body.password : ''
    const lockedUntil = passwordLock(email)
    if (lockedUntil > 0) {
      res.setHeader('retry-after', String(Math.ceil((lockedUntil - Date.now()) / 1000)))
      await store.audit({ actorType: 'admin', action: 'console.login.locked', detail: { email } })
      throw new HttpError(429, 'too_many_attempts')
    }
    const person = email === '' ? undefined : await store.userByEmail(email)
    const stored = person === undefined ? null : await store.passwordHashOf(person.id)
    const matches = stored === null ? (verifyPassword(password, DUMMY_PASSWORD_HASH), false) : verifyPassword(password, stored)
    if (person === undefined || !matches) {
      notePasswordFailure(email)
      await store.audit({ actorType: 'admin', action: 'login.refused', detail: { email, method: 'password' } })
      throw new HttpError(401, 'invalid_credentials')
    }
    if (stored === null) {
      await store.audit({ actorType: 'admin', action: 'login.refused', detail: { email, reason: 'no_password' } })
      throw new HttpError(403, 'no_password')
    }
    if (person.status !== 'active') {
      await store.audit({ actorType: 'admin', action: 'login.refused', detail: { email, reason: 'disabled' } })
      throw new HttpError(403, 'user_disabled')
    }
    passwordFailures.delete(email)
    // Console sign-in only, and it closes the bootstrap token on the first real
    // administrator — the same behaviour SSO sign-in already has.
    const session = await auth.consoleSession(person)
    setCookie(res, CONSOLE_COOKIE, session, { secure: secureCookies, maxAge: config.refreshTokenDays * 86_400 })
    sendJson(res, 200, { ok: true })
  })
```

- [ ] **Step 4: Run the test to verify it passes**

Run: `node scripts/check-console-auth.mjs`
Expected: PASS — prints `[check-console-auth] login OK`

- [ ] **Step 5: Commit**

```bash
git add apps/server/src/app.ts scripts/check-console-auth.mjs
git commit -m "feat(server): password login with lockout"
```

---

## Task 6: `POST /admin/api/change-password`

**Files:**
- Modify: `apps/server/src/app.ts` (in the `first-run setup` section, after the login route)

- [ ] **Step 1: Write the failing test**

In `scripts/check-console-auth.mjs`, inside the `fresh` block after `console.log('[check-console-auth] login OK')`, add:

```js
    // ---- changing a password ----

    // Lockout is per address; using a different administrator avoids it here.
    const changer = await freshDb.get("SELECT id FROM users WHERE email = $1", ['sso@fresh.example'])
    await freshDb.run('UPDATE users SET password_hash = $1 WHERE id = $2', [hashPassword('FirstPass1'), changer.id])
    const changerLogin = await freshCall('POST', '/admin/api/login', { email: 'sso@fresh.example', password: 'FirstPass1' })
    assert.equal(changerLogin.status, 200, 'the newly-passworded administrator signs in')

    assert.deepEqual(await (async () => { const r = await freshCall('POST', '/admin/api/change-password', { currentPassword: 'WrongPass1', newPassword: 'SecondPass2' }, changerLogin.cookie); return [r.status, r.body.error] })(),
      [401, 'invalid_credentials'], 'the wrong current password is refused')
    assert.deepEqual(await (async () => { const r = await freshCall('POST', '/admin/api/change-password', { currentPassword: 'FirstPass1', newPassword: 'weak' }, changerLogin.cookie); return [r.status, r.body.error] })(),
      [400, 'weak_password'], 'a weak new password is refused')
    assert.equal((await freshCall('POST', '/admin/api/change-password', { currentPassword: 'WrongPass1', newPassword: 'SecondPass2' }, '')).status, 401, 'an anonymous change is refused')

    const changed = await freshCall('POST', '/admin/api/change-password', { currentPassword: 'FirstPass1', newPassword: 'SecondPass2' }, changerLogin.cookie)
    assert.equal(changed.status, 200, 'the change succeeds')
    assert.equal((await freshCall('GET', '/admin/api/me', undefined, changerLogin.cookie)).status, 401, 'the old session is gone')
    assert.equal((await freshCall('POST', '/admin/api/login', { email: 'sso@fresh.example', password: 'FirstPass1' })).status, 401, 'the old password no longer works')
    assert.equal((await freshCall('POST', '/admin/api/login', { email: 'sso@fresh.example', password: 'SecondPass2' })).status, 200, 'the new password works')

    // First password ever set: no current password is required, because there is
    // nothing to compare against and the person already authenticated.
    const virginId = 'usr_virgin'
    await freshDb.run("INSERT INTO users (id, tenant_id, name, email, role, status, department_id, created_at, updated_at) VALUES ($1, $2, $3, $4, 'admin', 'active', NULL, $5, $6)",
      [virginId, 'fresh', 'Virgin', 'virgin@fresh.example', Date.now(), Date.now()])
    // Sign in as virgin by giving a temporary password, then clear it.
    await freshDb.run('UPDATE users SET password_hash = $1 WHERE id = $2', [hashPassword('TempPass1'), virginId])
    const virginLogin = await freshCall('POST', '/admin/api/login', { email: 'virgin@fresh.example', password: 'TempPass1' })
    await freshDb.run('UPDATE users SET password_hash = NULL WHERE id = $1', [virginId])
    const blank = await freshCall('POST', '/admin/api/change-password', { newPassword: 'FirstEver1' }, virginLogin.cookie)
    assert.equal(blank.status, 200, 'the first password can be set without a current one')
    assert.equal((await freshCall('POST', '/admin/api/login', { email: 'virgin@fresh.example', password: 'FirstEver1' })).status, 200, 'the first password works')

    // The bootstrap session has no user row, so it cannot own a password.
    await freshDb.run('UPDATE tenants SET bootstrap_closed_at = NULL WHERE id = $1', ['fresh'])
    const bootstrapLogin = await freshCall('POST', '/admin/api/session', { token: 'fresh-bootstrap' })
    assert.equal(bootstrapLogin.status, 200, 'the bootstrap token still opens a session')
    assert.deepEqual(await (async () => { const r = await freshCall('POST', '/admin/api/change-password', { newPassword: 'Anything1' }, bootstrapLogin.cookie); return [r.status, r.body.error] })(),
      [403, 'bootstrap_password_forbidden'], 'the bootstrap session cannot set a password')

    console.log('[check-console-auth] change-password OK')
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `node scripts/check-console-auth.mjs`
Expected: FAIL — 404 for `/admin/api/change-password`

- [ ] **Step 3: Write the implementation**

In `apps/server/src/app.ts`, after the login route:

```ts
  /**
   * Change your own password. Administrators only (the `admin()` helper refuses
   * auditors with `read_only`). A person who never set one may skip the current
   * password: they already proved who they are, and there is nothing to compare
   * against — this is how an SSO administrator adopts a password for the first
   * time.
   */
  router.post('/admin/api/change-password', async (ctx) => {
    const me = await admin(ctx)
    if (me.role === 'bootstrap') throw new HttpError(403, 'bootstrap_password_forbidden', 'Sign in with an administrator account to set a password.')
    const body = await readJson(ctx.req) as { currentPassword?: unknown; newPassword?: unknown }
    const newPassword = typeof body.newPassword === 'string' ? body.newPassword : ''
    if (passwordProblem(newPassword) !== null) throw new HttpError(400, 'weak_password')
    const stored = await store.passwordHashOf(me.id)
    if (stored !== null) {
      const current = typeof body.currentPassword === 'string' ? body.currentPassword : ''
      if (!verifyPassword(current, stored)) throw new HttpError(401, 'invalid_credentials')
    }
    await store.setPassword(me.id, hashPassword(newPassword))
    await store.audit({ actorType: 'admin', actorId: me.id, action: 'console.password.changed' })
    // Every other session of this person dies with the old password.
    await auth.revokeUserSessions(me.id)
    setCookie(ctx.res, CONSOLE_COOKIE, '', { secure: secureCookies, maxAge: 0 })
    sendJson(ctx.res, 200, { ok: true })
  })
```

- [ ] **Step 4: Run the test to verify it passes**

Run: `node scripts/check-console-auth.mjs`
Expected: PASS — prints `[check-console-auth] change-password OK`

- [ ] **Step 5: Commit**

```bash
git add apps/server/src/app.ts scripts/check-console-auth.mjs
git commit -m "feat(server): change your own console password"
```

---

## Task 7: Console — first-run setup page

**Files:**
- Create: `apps/console/page-setup.js`
- Modify: `apps/console/app.js:211-220` (the boot block)

- [ ] **Step 1: Write the page**

Create `apps/console/page-setup.js`:

```js
// The very first administrator: shown instead of the login form while the
// organisation has none. Fields are validated here for feedback and again on
// the server for truth.
import { api } from './api.js'
import { t } from './i18n.js'
import { button, field, h } from './ui.js'

/** The rules, mirrored from `passwordProblem` in the server for live feedback. */
export function passwordStrength(value) {
  if (value.length < 8) return 'weak'
  const classes = [/[a-z]/.test(value), /[A-Z]/.test(value), /[0-9]/.test(value)].filter(Boolean).length
  if (classes < 2) return 'weak'
  if (classes < 3) return 'mid'
  return /[^A-Za-z0-9]/.test(value) ? 'strong-plus' : 'strong'
}

/** A meter whose width and tone follow the strength. Returns the element so callers can update it. */
export function strengthMeter() {
  const fill = h('span')
  const label = h('span', { class: 'strength-label' })
  const meter = h('div', { class: 'strength', 'aria-live': 'polite' }, h('div', { class: 'strength-track' }, fill), label)
  return {
    element: meter,
    update(value) {
      const level = value === '' ? null : passwordStrength(value)
      meter.className = 'strength' + (level === null ? '' : ' ' + level)
      fill.style.width = level === null ? '0%' : { weak: '33%', mid: '66%', strong: '100%', 'strong-plus': '100%' }[level]
      label.textContent = level === null ? '' : { weak: t('弱'), mid: t('中'), strong: t('强'), 'strong-plus': t('强') }[level]
    },
  }
}

export function render(root) {
  const name = h('input', { id: 'setup-name', autocomplete: 'name', required: true })
  const email = h('input', { id: 'setup-email', type: 'email', autocomplete: 'email', required: true, placeholder: 'name@example.com' })
  const password = h('input', { id: 'setup-password', type: 'password', autocomplete: 'new-password', required: true })
  const confirm = h('input', { id: 'setup-confirm', type: 'password', autocomplete: 'new-password', required: true })
  const error = h('div', { class: 'error', role: 'alert' })
  const meter = strengthMeter()
  const submit = button(t('创建管理员并登录'), { kind: 'primary wide', type: 'submit' })

  const revalidate = () => {
    meter.update(password.value)
    const mismatch = confirm.value !== '' && confirm.value !== password.value
    const weak = password.value !== '' && passwordStrength(password.value) === 'weak'
    const complete = name.value.trim() !== '' && email.value.trim() !== '' && password.value !== '' && confirm.value !== ''
    submit.disabled = weak || mismatch || !complete
    error.textContent = mismatch ? t('两次输入的密码不一致') : ''
  }
  password.addEventListener('input', revalidate)
  confirm.addEventListener('input', revalidate)
  name.addEventListener('input', revalidate)
  email.addEventListener('input', revalidate)

  const form = h('form', {
    onsubmit: async (event) => {
      event.preventDefault()
      error.textContent = ''
      submit.disabled = true
      try {
        await api('POST', '/admin/api/setup', { name: name.value.trim(), email: email.value.trim(), password: password.value })
        location.hash = '#/overview'
        location.reload()
      } catch (failure) {
        error.textContent = failure.message
        submit.disabled = false
      }
    },
  },
  h('div', { class: 'identity' }, h('img', { class: 'brand-mark', src: '/console/logo.svg', alt: '' })),
  h('h1', {}, t('欢迎使用 DSH Desktop Pro')),
  h('p', {}, t('首次使用请先创建管理员账号。')),
  field(t('管理员姓名'), name),
  field(t('管理员邮箱'), email, t('之后用这个邮箱登录控制台')),
  field(t('设置密码'), password, t('至少 8 位，包含大小写字母和数字'), meter.element),
  field(t('确认密码'), confirm),
  error,
  submit)

  root.replaceChildren(h('main', { class: 'login' }, h('div', { class: 'login-card' }, form)))
  name.focus()
}
```

- [ ] **Step 2: Wire the boot block**

In `apps/console/app.js`, replace the boot block at the end (currently lines 211-220):

```js
document.title = t('DSH Desktop Pro 控制台')
try {
  me = await api('GET', '/admin/api/me')
  if (!location.hash) history.replaceState(null, '', '#/overview')
  lastHash = location.hash
  await route()
} catch (error) {
  if (error.status === 401) login()
  else toast(error.message, 'bad')
}
```

with:

```js
document.title = t('DSH Desktop Pro 控制台')
try {
  me = await api('GET', '/admin/api/me')
  if (!location.hash) history.replaceState(null, '', '#/overview')
  lastHash = location.hash
  await route()
} catch (error) {
  if (error.status !== 401) { toast(error.message, 'bad') }
  else {
    // No administrator yet means there is nobody to sign in as: show setup.
    let needsSetup = false
    try { needsSetup = (await api('GET', '/admin/api/setup-state')).needsSetup } catch { needsSetup = false }
    if (needsSetup) (await import('./page-setup.js')).render(root)
    else login()
  }
}
```

- [ ] **Step 3: Verify by hand**

Run the server against a throwaway database:

```bash
DSH_PUBLIC_URL=http://127.0.0.1:8080 DSH_SERVER_SECRET=$(node -e "console.log('z'.repeat(40))") PORT=8080 HOST=127.0.0.1 DSH_TENANT_ID=demo DSH_TENANT_NAME=Demo DSH_GATEWAY=none node apps/server/src/main.ts
```

Open `http://127.0.0.1:8080/console/`.
Expected: the setup card appears (not the login card). Typing a short password keeps the button disabled and shows "弱"; a matching strong pair enables it. Submitting lands on the overview page and a page reload shows the console, not the setup card.

- [ ] **Step 4: Commit**

```bash
git add apps/console/page-setup.js apps/console/app.js
git commit -m "feat(console): first-run administrator setup page"
```

---

## Task 8: Console — password login form

**Files:**
- Modify: `apps/console/app.js:186-209` (`login()`)

- [ ] **Step 1: Replace `login()`**

In `apps/console/app.js`, replace the whole `login()` function (lines 186-209) with:

```js
function login() {
  const email = h('input', { id: 'login-email', type: 'email', autocomplete: 'username', required: true, placeholder: 'name@example.com' })
  const password = h('input', { id: 'login-password', type: 'password', autocomplete: 'current-password', required: true })
  const error = h('div', { class: 'error', role: 'alert' })
  const submit = button(t('登录'), { kind: 'primary wide', type: 'submit' })

  const form = h('form', {
    onsubmit: async (event) => {
      event.preventDefault()
      error.textContent = ''
      submit.disabled = true
      try {
        await api('POST', '/admin/api/login', { email: email.value.trim(), password: password.value })
        // Back to whatever page they were on, so a session that expired mid-edit
        // does not lose its place.
        location.reload()
      } catch (failure) {
        error.textContent = failure.message
        submit.disabled = false
        password.select()
      }
    },
  },
  h('div', { class: 'login-top' }, h('img', { class: 'brand-mark', src: '/console/logo.svg', alt: '' }), languageSwitch()),
  h('h1', {}, t('登录 DSH Desktop Pro 控制台')),
  h('p', {}, t('管理员和审计员使用企业账号登录。')),
  field(t('邮箱'), email),
  field(t('密码'), password),
  error,
  submit,
  h('a', { class: 'alt', href: '/admin/login' }, t('使用企业 SSO 登录') + ' →'))

  // The bootstrap token is still the way in on a deployment that has an
  // administrator row but no password yet.
  const token = h('input', { type: 'password', autocomplete: 'off', id: 'bootstrap-token' })
  const tokenError = h('div', { class: 'error', role: 'alert' })
  const tokenForm = h('form', {
    onsubmit: async (event) => {
      event.preventDefault()
      tokenError.textContent = ''
      try {
        await api('POST', '/admin/api/session', { token: token.value })
        location.reload()
      } catch (failure) {
        tokenError.textContent = failure.status === 401 ? t('令牌不正确。') : failure.message
      }
    },
  },
  field(t('初始管理员令牌'), token, t('部署时设置的 DSH_BOOTSTRAP_TOKEN。建好管理员后，请从服务端配置里删除它。')),
  tokenError,
  button(t('用令牌登录'), { type: 'submit', kind: 'wide' }))

  root.replaceChildren(h('main', { class: 'login' }, h('div', { class: 'login-card' }, form,
    h('details', {}, h('summary', {}, t('还没有管理员？使用初始管理员令牌')), tokenForm))))
  email.focus()
}
```

- [ ] **Step 2: Check imports**

`app.js` already imports `button`, `h`, `icon`, `initials`, `toast` from `./ui.js`. Extend that import to include `field`:

```js
import { button, field, h, icon, initials, toast } from './ui.js'
```

- [ ] **Step 3: Verify by hand**

Start the server as in Task 7 Step 3 but with an existing administrator (run setup first in the browser, then visit `/console/` in a private window).
Expected: e-mail and password fields, a failing attempt shows "邮箱或密码不正确" under the fields, a correct one lands on the overview. The "使用企业 SSO 登录 →" link opens the existing SSO chooser, and the collapsed token form still works.

- [ ] **Step 4: Commit**

```bash
git add apps/console/app.js
git commit -m "feat(console): e-mail and password sign-in"
```

---

## Task 9: Console — change-password dialog

**Files:**
- Create: `apps/console/page-password.js`
- Modify: `apps/console/app.js:80-83` (the avatar menu)

- [ ] **Step 1: Write the dialog module**

Create `apps/console/page-password.js`:

```js
// Changing your own console password, from the avatar menu.
import { api } from './api.js'
import { t } from './i18n.js'
import { button, field, h, openDialog, toast } from './ui.js'
import { passwordStrength, strengthMeter } from './page-setup.js'

export function openChangePassword() {
  return openDialog({
    title: t('修改密码'),
    build: (close) => {
      const current = h('input', { type: 'password', autocomplete: 'current-password' })
      const next = h('input', { type: 'password', autocomplete: 'new-password' })
      const confirm = h('input', { type: 'password', autocomplete: 'new-password' })
      const error = h('div', { class: 'error', role: 'alert' })
      const meter = strengthMeter()
      const save = button(t('确认修改'), { kind: 'primary', onclick: () => void submit() })

      const revalidate = () => {
        meter.update(next.value)
        const weak = next.value !== '' && passwordStrength(next.value) === 'weak'
        const mismatch = confirm.value !== '' && confirm.value !== next.value
        save.disabled = weak || mismatch || next.value === ''
        error.textContent = mismatch ? t('两次输入的密码不一致') : ''
      }
      next.addEventListener('input', revalidate)
      confirm.addEventListener('input', revalidate)

      async function submit() {
        error.textContent = ''
        save.disabled = true
        try {
          await api('POST', '/admin/api/change-password', { currentPassword: current.value, newPassword: next.value })
          close(true)
          toast(t('密码已修改，请重新登录'))
          await api('POST', '/admin/api/logout').catch(() => undefined)
          location.reload()
        } catch (failure) {
          error.textContent = failure.message
          save.disabled = false
        }
      }

      return {
        body: [field(t('当前密码'), current, t('首次设置密码时可以留空')),
          field(t('新密码'), next, t('至少 8 位，包含大小写字母和数字'), meter.element),
          field(t('确认新密码'), confirm),
          error],
        actions: [button(t('取消'), { onclick: () => close(undefined) }), save],
      }
    },
  })
}
```

- [ ] **Step 2: Add the menu entry**

In `apps/console/app.js`, in `shell()`'s `toggleMenu`, insert a "change password" item before the logout button (currently lines 82-83):

```js
      h('a', { href: '#/distribution', role: 'menuitem', onclick: () => menuHost.replaceChildren() }, icon('download'), t('注册与分发')),
      me.role !== 'bootstrap' && h('button', {
        role: 'menuitem',
        onclick: async () => { menuHost.replaceChildren(); (await import('./page-password.js')).openChangePassword() },
      }, icon('key'), t('修改密码')),
      h('button', { role: 'menuitem', onclick: async () => { await api('POST', '/admin/api/logout'); history.replaceState(null, '', location.pathname); location.reload() } }, icon('logout'), t('退出登录')))
```

- [ ] **Step 3: Verify by hand**

Sign in, open the avatar menu.
Expected: a "修改密码" item between "注册与分发" and "退出登录". Opening it and submitting a wrong current password shows an error; the right one toasts "密码已修改，请重新登录" and returns to the login page, where the new password works.

- [ ] **Step 4: Commit**

```bash
git add apps/console/page-password.js apps/console/app.js
git commit -m "feat(console): change password from the avatar menu"
```

---

## Task 10: i18n, error copy and the strength meter's styles

**Files:**
- Modify: `apps/console/i18n.js`
- Modify: `apps/console/i18n-en.js`
- Modify: `apps/console/api.js:22-59` (`describeError`)
- Modify: `apps/console/style.css` (append)

- [ ] **Step 1: Add the Chinese strings**

In `apps/console/i18n.js`, add these to the dictionary (place them next to the existing login-related entries):

```js
  '登录': '登录',
  '邮箱': '邮箱',
  '密码': '密码',
  '修改密码': '修改密码',
  '当前密码': '当前密码',
  '新密码': '新密码',
  '确认新密码': '确认新密码',
  '确认修改': '确认修改',
  '当前密码错误': '当前密码错误',
  '首次设置密码时可以留空': '首次设置密码时可以留空',
  '两次输入的密码不一致': '两次输入的密码不一致',
  '密码已修改，请重新登录': '密码已修改，请重新登录',
  '至少 8 位，包含大小写字母和数字': '至少 8 位，包含大小写字母和数字',
  '弱': '弱',
  '中': '中',
  '强': '强',
  '欢迎使用 DSH Desktop Pro': '欢迎使用 DSH Desktop Pro',
  '首次使用请先创建管理员账号。': '首次使用请先创建管理员账号。',
  '管理员姓名': '管理员姓名',
  '管理员邮箱': '管理员邮箱',
  '设置密码': '设置密码',
  '确认密码': '确认密码',
  '创建管理员并登录': '创建管理员并登录',
  '之后用这个邮箱登录控制台': '之后用这个邮箱登录控制台',
  '邮箱或密码不正确': '邮箱或密码不正确',
  '该账号未设置密码': '该账号未设置密码',
  '仅管理员可登录控制台': '仅管理员可登录控制台',
  '该账号已被停用': '该账号已被停用',
  '尝试次数过多，请稍后再试': '尝试次数过多，请稍后再试',
  '使用企业 SSO 登录': '使用企业 SSO 登录',
```

- [ ] **Step 2: Add the English strings**

In `apps/console/i18n-en.js`, add the matching keys:

```js
  '登录': 'Sign in',
  '邮箱': 'Email',
  '密码': 'Password',
  '修改密码': 'Change password',
  '当前密码': 'Current password',
  '新密码': 'New password',
  '确认新密码': 'Confirm new password',
  '确认修改': 'Change it',
  '当前密码错误': 'The current password is wrong',
  '首次设置密码时可以留空': 'Leave blank the first time',
  '两次输入的密码不一致': 'The passwords do not match',
  '密码已修改，请重新登录': 'Password changed. Sign in again.',
  '至少 8 位，包含大小写字母和数字': 'At least 8 characters with upper case, lower case and a digit',
  '弱': 'Weak',
  '中': 'Medium',
  '强': 'Strong',
  '欢迎使用 DSH Desktop Pro': 'Welcome to DSH Desktop Pro',
  '首次使用请先创建管理员账号。': 'Create the first administrator to get started.',
  '管理员姓名': 'Your name',
  '管理员邮箱': 'Your e-mail',
  '设置密码': 'Password',
  '确认密码': 'Confirm password',
  '创建管理员并登录': 'Create and sign in',
  '之后用这个邮箱登录控制台': 'You will sign in with this address',
  '邮箱或密码不正确': 'Incorrect e-mail or password',
  '该账号未设置密码': 'This account has no password',
  '仅管理员可登录控制台': 'Administrators only',
  '该账号已被停用': 'This account is disabled',
  '尝试次数过多，请稍后再试': 'Too many attempts, try again later',
  '使用企业 SSO 登录': 'Continue with company SSO',
```

- [ ] **Step 3: Map the server's error codes**

In `apps/console/api.js`, add these to the object returned by `describeError`:

```js
    invalid_credentials: t('邮箱或密码不正确'),
    no_password: t('该账号未设置密码'),
    not_an_administrator: t('仅管理员可登录控制台'),
    user_disabled: t('该账号已被停用'),
    too_many_attempts: t('尝试次数过多，请稍后再试'),
    weak_password: t('至少 8 位，包含大小写字母和数字'),
    already_initialized: t('这台服务端已经创建过管理员。'),
    bootstrap_password_forbidden: t('请用管理员账号登录后再修改密码。'),
```

- [ ] **Step 4: Style the meter and the secondary link**

Append to `apps/console/style.css`:

```css
/* Password strength: width and tone follow the rules in page-setup.js. */
.strength { display: flex; align-items: center; gap: 8px; margin-top: 2px; }
.strength-track { flex: 1; height: 3px; border-radius: 2px; background: var(--line); overflow: hidden; }
.strength-track > span { display: block; height: 100%; width: 0; transition: width .15s ease; background: var(--bad); }
.strength.mid .strength-track > span { background: var(--warn); }
.strength.strong .strength-track > span,
.strength.strong-plus .strength-track > span { background: var(--ok); }
.strength-label { font-size: 11px; color: var(--text-2); min-width: 2.5em; }
.login-card .error { font-size: 12.5px; color: var(--bad); margin: 0 0 12px; min-height: 1em; }
.login-card .alt { display: block; margin-top: 16px; text-align: center; font-size: 13px; }
```

- [ ] **Step 5: Verify by hand**

Reload the console in both languages (the 中文/EN switch on the login card).
Expected: every label, hint and error appears translated; the strength bar turns amber at "中" and green at "强"; no raw key or `undefined` appears anywhere.

- [ ] **Step 6: Commit**

```bash
git add apps/console/i18n.js apps/console/i18n-en.js apps/console/api.js apps/console/style.css
git commit -m "feat(console): copy and styles for password sign-in"
```

---

## Task 11: Wire the check into the project's gates and document the recovery path

**Files:**
- Modify: `package.json` (`pack` and `dist` script chains)
- Modify: `docs/enterprise.zh.md` (a "运维" note)
- Modify: `docs/enterprise.md` (the same note in English)

- [ ] **Step 1: Add the check to the packaging gates**

In `package.json`, add `npm run check:console-auth` to both the `"pack"` and `"dist"` chains, immediately after `npm run check:server` in each:

```
... && npm run check:server && npm run check:console-auth && npm run check:gateway && ...
```

- [ ] **Step 2: Document the forgotten-password recovery**

In `docs/enterprise.zh.md`, add a subsection under 控制台:

```markdown
**管理员忘记密码**：没有邮件找回。如果还有另一个管理员，请他用账号密码登录后…（账号密码登录暂不支持互相重置）；如果唯一的密码管理员忘记了密码，请运维在数据库里清空他的密码，然后重新通过「首次设置」路径设置：

```sql
UPDATE users SET password_hash = NULL WHERE email = 'admin@example.com';
```

清空后，该管理员用 SSO 登录控制台，在头像菜单「修改密码」里设置新密码（首次设置不需要当前密码）。
```

- [ ] **Step 3: Mirror it in English**

In `docs/enterprise.md`, add the equivalent under the console section:

```markdown
**An administrator forgot the password.** There is no e-mail recovery. If the only password-holding administrator is locked out, an operator clears the hash in the database and the person re-sets it:

```sql
UPDATE users SET password_hash = NULL WHERE email = 'admin@example.com';
```

They then sign in through SSO and use **Change password** in the avatar menu — the first set needs no current password.
```

- [ ] **Step 4: Run every gate**

Run each of these and confirm they pass:

```bash
node scripts/check-console-auth.mjs
node scripts/check-server.mjs
node scripts/check-enterprise-server.mjs
DSH_CHECK_DATABASE_URL='postgres://dsh:PASSWORD@127.0.0.1:5432/dsh' node scripts/check-console-auth.mjs
```

Expected: all four pass. The last one proves the migration and the transactions work on PostgreSQL, which is the only supported production database.

- [ ] **Step 5: Commit**

```bash
git add package.json docs/enterprise.zh.md docs/enterprise.md
git commit -m "docs: password sign-in recovery path; add check to packaging gates"
```

---

## Self-review notes

**Spec coverage** — every section of the design maps to a task:

| Spec section | Task |
|---|---|
| §4.1 migration 7 | Task 2 |
| §4.2 hash format | Task 1 |
| §5.1 `setup-state` | Task 4 |
| §5.2 `setup` (incl. concurrent guard) | Task 3 + 4 |
| §5.3 `login` (incl. `consoleSession` reuse, lockout, uniform 401) | Task 5 |
| §5.4 `change-password` (incl. first-password special case) | Task 6 |
| §5.5 password policy | Task 1 |
| §6.1 setup page | Task 7 |
| §6.2 login page | Task 8 |
| §6.3 change password | Task 9 |
| §6.4 strength meter | Task 7 (helper) + Task 10 (styles) |
| §6.5 i18n | Task 10 |
| §7 error handling + audit | Tasks 4, 5, 6, 10 |
| §8 security | Tasks 1, 5, 6 (timing equaliser, lockout, revoke sessions) |
| §9 tests | Tasks 1-6 build `check-console-auth.mjs`; Task 11 runs it on PostgreSQL |
| §10 backward compatibility | Task 2 (nullable columns) + Task 8 (bootstrap kept) |
| §11 file list | Task 1-11 |
| §12 known limits → recovery doc | Task 11 |

**Consistency check** — the names used across tasks agree: `hashPassword` / `verifyPassword` / `passwordProblem` (Task 1, used in 4-6); `store.hasAdministrator` / `createFirstAdministrator` / `passwordHashOf` / `setPassword` (Task 3, used in 4-6); `passwordStrength` / `strengthMeter` (Task 7, imported by Task 9); `openChangePassword` (Task 9, imported by Task 9's menu edit); error codes `invalid_credentials`, `no_password`, `not_an_administrator`, `user_disabled`, `too_many_attempts`, `weak_password`, `already_initialized`, `bootstrap_password_forbidden` (Task 10 maps exactly these).

**Deliberate omissions** — no admin-resets-other-admin path, no e-mail recovery, no MFA: all three were explicitly ruled out in the design and are recorded in §12 as known limits with the documented operator workaround.
