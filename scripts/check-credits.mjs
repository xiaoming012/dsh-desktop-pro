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

console.log('✓ scaled decimal parsing is exact and bounded')
