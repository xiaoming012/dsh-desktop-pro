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

// Half-up rounding: input rate 1 micro-credit per million tokens makes the
// remainder observable. 500000 tokens -> exactly half a micro-credit -> 1.
const fractional = { inputCreditsPerMillion: 1, cachedCreditsPerMillion: 1, outputCreditsPerMillion: 1, updatedAt: 0 }
assert.equal(creditOf({ input: 500_000, cacheRead: 0, output: 0, reasoning: 0 }, fractional, 1_000_000), 1, 'an exact half rounds up')
assert.equal(creditOf({ input: 499_999, cacheRead: 0, output: 0, reasoning: 0 }, fractional, 1_000_000), 0, 'just below half rounds down')
assert.equal(creditOf({ input: 500_001, cacheRead: 0, output: 0, reasoning: 0 }, fractional, 1_000_000), 1, 'just above half rounds up')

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

console.log('✓ scaled decimal parsing is exact and bounded')
