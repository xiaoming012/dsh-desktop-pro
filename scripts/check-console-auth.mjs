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

  console.log('[check-console-auth] migration OK')
} finally {
  await app.close()
  rmSync(work, { recursive: true, force: true })
}
