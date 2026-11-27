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
