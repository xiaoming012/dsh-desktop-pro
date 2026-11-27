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
