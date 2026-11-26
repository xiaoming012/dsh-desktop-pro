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

// The console's `i18n.js` stamps the language onto `document` while it loads, so
// the console helpers are reachable from Node only with that one property there
// (the same stub `check-permissions.mjs` installs). Nothing else in the console
// touches the DOM until a page renders, so nothing else is needed.
const originalDocument = globalThis.document
globalThis.document ??= { documentElement: {} }
const { passwordAcceptable } = await import('../apps/console/page-setup.js')
globalThis.document = originalDocument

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

// The console's gate must agree with the server's rule, or it offers a form that
// the server then rejects.
assert.equal(passwordAcceptable('GoodPass1'), true, 'the console accepts what the server accepts')
assert.equal(passwordAcceptable('abcdefg1'), false, 'two character classes are not enough, though the meter calls it mid')
assert.equal(passwordAcceptable('ABCDEFG1'), false, 'two character classes are not enough, upper only')
assert.equal(passwordAcceptable('abcdefGh'), false, 'two character classes are not enough, no digit')
assert.equal(passwordAcceptable('GoodPas'), false, 'under eight characters is not acceptable')
for (const sample of ['GoodPass1', 'abcdefg1', 'ABCDEFG1', 'abcdefGh', 'GoodPas', 'NoDigitsHere', '']) {
  assert.equal(passwordAcceptable(sample), passwordProblem(sample) === null, 'the console and the server agree on ' + JSON.stringify(sample))
}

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
const { createStore } = await import('../apps/server/src/store.ts')
const { createSealer } = await import('../apps/server/src/crypto.ts')
const store = createStore(db, 'acme', createSealer(config.secret))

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
  // The fixture is live: `call` gets used by later password assertions too.
  assert.equal((await call('GET', '/healthz')).status, 200, 'the fixture server answers')

  // ---- the columns exist ----

  // SQLite has no information_schema; on SQLite `prepare` throws before db.all
  // even returns a promise, so start the chain promise-first to catch it.
  const columns = await Promise.resolve()
    .then(async () => db.all('SELECT column_name AS name FROM information_schema.columns WHERE table_name = $1', ['users']))
    .catch(async () => db.all("SELECT name FROM pragma_table_info('users')"))
  const names = columns.map(column => column.name)
  assert.ok(names.includes('password_hash'), 'users has password_hash')
  assert.ok(names.includes('password_updated_at'), 'users has password_updated_at')

  // ---- the store knows whether an administrator exists ----

  assert.equal((await db.get("SELECT COUNT(*) AS n FROM users WHERE tenant_id = $1 AND role = 'admin'", ['acme'])).n, 0, 'a fresh tenant has no administrator')
  assert.equal(await store.hasAdministrator(), false, 'the store agrees the tenant is empty')

  const created = await store.createFirstAdministrator({ name: 'Ada', email: 'ada@acme.example', passwordHash: hashPassword('GoodPass1') })
  assert.equal(created.role, 'admin', 'the first administrator is an admin')
  assert.equal(created.email, 'ada@acme.example', 'the e-mail is stored as given')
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
  assert.notEqual(await store.passwordHashOf(created.id), null, 'setting it again is possible')

  console.log('[check-console-auth] migration OK')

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

    const setup = await freshCall('POST', '/admin/api/setup', { name: 'Ada', email: 'Ada@Fresh.Example', password: 'GoodPass1' })
    assert.equal(setup.status, 200, 'setup succeeds')
    assert.ok(setup.cookie.startsWith('dsh_console='), 'setup signs the new administrator in')
    assert.deepEqual((await freshCall('GET', '/admin/api/setup-state')).body, { needsSetup: false }, 'setup is closed afterwards')

    const me = await freshCall('GET', '/admin/api/me', undefined, setup.cookie)
    assert.equal(me.status, 200, 'the session cookie works')
    assert.equal(me.body.role, 'admin', 'the session is an administrator')

    // The address was submitted in mixed case; sign-in lower-cases before lookup,
    // so the stored row must be lower-case too or the administrator cannot log in.
    assert.equal((await freshDb.get("SELECT email FROM users WHERE tenant_id = $1 AND role = 'admin'", ['fresh'])).email, 'ada@fresh.example', 'the e-mail is stored lower-cased')

    assert.deepEqual(await (async () => { const r = await freshCall('POST', '/admin/api/setup', { name: 'Eve', email: 'eve@fresh.example', password: 'GoodPass2' }); return [r.status, r.body.error] })(),
      [409, 'already_initialized'], 'a second setup is refused')

    console.log('[check-console-auth] setup OK')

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
    await freshDb.run("INSERT INTO users (id, tenant_id, name, email, role, status, department_id, created_at, updated_at) VALUES ($1, $2, $3, $4, 'admin', 'active', NULL, $5, $6)",
      ['usr_nopass', 'fresh', 'Sso Only', 'sso@fresh.example', Date.now(), Date.now()])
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

    // ---- changing a password ----

    // `ada` is locked out by the block above; use a separate administrator.
    await freshDb.run("INSERT INTO users (id, tenant_id, name, email, role, status, department_id, created_at, updated_at) VALUES ($1, $2, $3, $4, 'admin', 'active', NULL, $5, $6)",
      ['usr_changer', 'fresh', 'Changer', 'changer@fresh.example', Date.now(), Date.now()])
    await freshDb.run('UPDATE users SET password_hash = $1 WHERE id = $2', [hashPassword('FirstPass1'), 'usr_changer'])
    const changerLogin = await freshCall('POST', '/admin/api/login', { email: 'changer@fresh.example', password: 'FirstPass1' })
    assert.equal(changerLogin.status, 200, 'the newly-passworded administrator signs in')

    assert.deepEqual(await (async () => { const r = await freshCall('POST', '/admin/api/change-password', { currentPassword: 'WrongPass1', newPassword: 'SecondPass2' }, changerLogin.cookie); return [r.status, r.body.error] })(),
      [401, 'invalid_credentials'], 'the wrong current password is refused')
    assert.deepEqual(await (async () => { const r = await freshCall('POST', '/admin/api/change-password', { currentPassword: 'FirstPass1', newPassword: 'weak' }, changerLogin.cookie); return [r.status, r.body.error] })(),
      [400, 'weak_password'], 'a weak new password is refused')
    assert.equal((await freshCall('POST', '/admin/api/change-password', { currentPassword: 'WrongPass1', newPassword: 'SecondPass2' }, '')).status, 401, 'an anonymous change is refused')

    const changed = await freshCall('POST', '/admin/api/change-password', { currentPassword: 'FirstPass1', newPassword: 'SecondPass2' }, changerLogin.cookie)
    assert.equal(changed.status, 200, 'the change succeeds')
    assert.equal((await freshCall('GET', '/admin/api/me', undefined, changerLogin.cookie)).status, 401, 'the old session is gone')
    assert.equal((await freshCall('POST', '/admin/api/login', { email: 'changer@fresh.example', password: 'FirstPass1' })).status, 401, 'the old password no longer works')
    assert.equal((await freshCall('POST', '/admin/api/login', { email: 'changer@fresh.example', password: 'SecondPass2' })).status, 200, 'the new password works')

    // An auditor holds a console session but is not an administrator.
    await freshDb.run("INSERT INTO users (id, tenant_id, name, email, role, status, department_id, created_at, updated_at, password_hash) VALUES ($1, $2, $3, $4, 'auditor', 'active', NULL, $5, $6, $7)",
      ['usr_auditor', 'fresh', 'Auditor', 'auditor@fresh.example', Date.now(), Date.now(), hashPassword('AuditPass1')])
    const auditorLogin = await freshCall('POST', '/admin/api/login', { email: 'auditor@fresh.example', password: 'AuditPass1' })
    assert.equal(auditorLogin.status, 200, 'an auditor may sign in')
    assert.deepEqual(await (async () => { const r = await freshCall('POST', '/admin/api/change-password', { currentPassword: 'AuditPass1', newPassword: 'Another1' }, auditorLogin.cookie); return [r.status, r.body.error] })(),
      [403, 'read_only'], 'an auditor cannot change a password')

    // First password ever set: no current password required, because there is
    // nothing to compare against and the person already authenticated.
    await freshDb.run("INSERT INTO users (id, tenant_id, name, email, role, status, department_id, created_at, updated_at) VALUES ($1, $2, $3, $4, 'admin', 'active', NULL, $5, $6)",
      ['usr_virgin', 'fresh', 'Virgin', 'virgin@fresh.example', Date.now(), Date.now()])
    await freshDb.run('UPDATE users SET password_hash = $1 WHERE id = $2', [hashPassword('TempPass1'), 'usr_virgin'])
    const virginLogin = await freshCall('POST', '/admin/api/login', { email: 'virgin@fresh.example', password: 'TempPass1' })
    assert.equal(virginLogin.status, 200, 'the temporary password works')
    await freshDb.run('UPDATE users SET password_hash = NULL WHERE id = $1', ['usr_virgin'])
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
  } finally {
    await freshApp.close()
    rmSync(freshWork, { recursive: true, force: true })
  }
} finally {
  await app.close()
  rmSync(work, { recursive: true, force: true })
}
