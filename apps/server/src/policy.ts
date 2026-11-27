export interface PolicyRates {
  inputCreditsPerMillion: number
  cachedCreditsPerMillion: number
  outputCreditsPerMillion: number
}

export interface Policy extends PolicyRates { updatedAt: number }

export const DEFAULT_POLICY_RATES: PolicyRates = {
  inputCreditsPerMillion: 100_000_000,
  cachedCreditsPerMillion: 20_000_000,
  outputCreditsPerMillion: 400_000_000,
}

export const POLICY_FIELDS = ['inputCreditsPerMillion', 'cachedCreditsPerMillion', 'outputCreditsPerMillion'] as const

import { HttpError } from './http.ts'

/** Validate a partial policy update. Unknown fields and an empty patch are errors. */
export function validatePolicyPatch(value: unknown): Partial<PolicyRates> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new HttpError(400, 'invalid_policy')
  const input = value as Record<string, unknown>
  const keys = Object.keys(input)
  if (keys.length === 0) throw new HttpError(400, 'empty_patch')
  for (const key of keys) if (!(POLICY_FIELDS as readonly string[]).includes(key)) throw new HttpError(400, 'invalid_policy')
  const out: Partial<PolicyRates> = {}
  for (const field of POLICY_FIELDS) {
    if (!Object.hasOwn(input, field)) continue
    const fieldValue = input[field]
    if (typeof fieldValue !== 'number' || !Number.isSafeInteger(fieldValue) || fieldValue < 1 || fieldValue > 1_000_000_000_000) throw new HttpError(400, 'invalid_policy')
    out[field] = fieldValue
  }
  return out
}
