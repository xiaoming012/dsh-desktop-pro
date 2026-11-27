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
import { createApp } from '../apps/server/src/app.ts'
import { loadConfig } from '../apps/server/src/config.ts'

const databaseUrl = process.env.DSH_CHECK_DATABASE_URL
if (databaseUrl === undefined || databaseUrl === '') {
  throw new Error('Set DSH_CHECK_DATABASE_URL to an empty PostgreSQL database named dsh_test_*; never use a production database')
}
const parsedDatabase = new URL(databaseUrl)
if (!parsedDatabase.pathname.startsWith('/dsh_test_')) throw new Error('The contract database name must start with dsh_test_')

const db = await openDb(databaseUrl)
let app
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

  // Task 3 changed the input rate; start from a known baseline.
  await store.updatePolicy({ inputCreditsPerMillion: 100_000_000 })

  app = await createApp({ config: loadConfig({
    DSH_PUBLIC_URL: 'http://127.0.0.1', DSH_SERVER_SECRET: 'x'.repeat(40), PORT: '0', HOST: '127.0.0.1',
    DSH_TENANT_ID: 'policy-test', DSH_TENANT_NAME: 'Policy test', DSH_DEV_LOGIN: '1', DSH_BOOTSTRAP_TOKEN: 'bootstrap-secret', DSH_GATEWAY: 'none',
  }), db: await openDb(databaseUrl) })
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
} finally {
  // Each app closes the pool it was given; the shared `db` is closed separately.
  await app?.close()
  await db.close()
}
console.log('✓ migration 8 and tenant-scoped policy persistence')

console.log('✓ scaled decimal parsing is exact and bounded')
