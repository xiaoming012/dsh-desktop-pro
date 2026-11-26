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
