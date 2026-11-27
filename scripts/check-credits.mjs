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
