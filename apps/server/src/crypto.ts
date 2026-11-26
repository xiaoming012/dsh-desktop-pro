/**
 * Server-side secrets: opaque tokens stored only as hashes, and AES-256-GCM
 * sealing for values the server must read back (gateway keys, the
 * organisation signing key). The sealing key is derived from
 * `DSH_SERVER_SECRET`; losing that secret makes sealed values unreadable.
 * @module @dsh-desktop-pro/server/crypto
 */

import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto'

export function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString('base64url')
}

export function newId(prefix: string): string {
  return prefix + '_' + randomBytes(12).toString('base64url')
}

export function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

export function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a)
  const right = Buffer.from(b)
  return left.length === right.length && timingSafeEqual(left, right)
}

export function createSealer(secret: string) {
  const key = Buffer.from(hkdfSync('sha256', secret, 'dsh-desktop-pro-server', 'seal-v1', 32))
  return {
    seal(plain: string): string {
      const iv = randomBytes(12)
      const cipher = createCipheriv('aes-256-gcm', key, iv)
      const body = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()])
      return 'v1.' + Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64')
    },
    open(sealed: string): string {
      if (!sealed.startsWith('v1.')) throw new Error('unknown sealed value format')
      const raw = Buffer.from(sealed.slice(3), 'base64')
      const decipher = createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12))
      decipher.setAuthTag(raw.subarray(12, 28))
      return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8')
    },
  }
}

export type Sealer = ReturnType<typeof createSealer>

/**
 * Passwords: scrypt with a per-password salt, stored as a self-describing
 * string so the cost parameters can move later without a flag day.
 *   scrypt$N=16384,r=8,p=1$<salt-base64>$<hash-base64>
 * `maxmem` is raised because Node's default 32 MB is below what N=16384 needs.
 */
const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 32, saltBytes: 16, maxmem: 64 * 1024 * 1024 } as const

export function hashPassword(plain: string): string {
  const salt = randomBytes(SCRYPT.saltBytes)
  const key = scryptSync(plain, salt, SCRYPT.keylen, { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p, maxmem: SCRYPT.maxmem })
  return 'scrypt$N=' + SCRYPT.N + ',r=' + SCRYPT.r + ',p=' + SCRYPT.p
    + '$' + salt.toString('base64') + '$' + key.toString('base64')
}

export function verifyPassword(plain: string, stored: string): boolean {
  const parts = stored.split('$')
  if (parts.length !== 4 || parts[0] !== 'scrypt') return false
  const params = /^N=(\d+),r=(\d+),p=(\d+)$/.exec(parts[1] ?? '')
  if (params === null) return false
  const N = Number(params[1])
  const r = Number(params[2])
  const p = Number(params[3])
  if (![N, r, p].every(Number.isSafeInteger)) return false
  const salt = Buffer.from(parts[2] ?? '', 'base64')
  const expected = Buffer.from(parts[3] ?? '', 'base64')
  if (salt.length === 0 || expected.length === 0) return false
  let actual: Buffer
  try {
    actual = scryptSync(plain, salt, expected.length, { N, r, p, maxmem: SCRYPT.maxmem })
  } catch {
    return false
  }
  return actual.length === expected.length && timingSafeEqual(actual, expected)
}

/**
 * The password rules, in one place so the server enforces them and the console
 * can only display them. Returns the error code, or `null` when acceptable.
 * Symbols are allowed but never required — a requirement sends people to a
 * sticky note on the monitor.
 */
export function passwordProblem(password: string): string | null {
  if (password.length < 8) return 'weak_password'
  if (!/[a-z]/.test(password)) return 'weak_password'
  if (!/[A-Z]/.test(password)) return 'weak_password'
  if (!/[0-9]/.test(password)) return 'weak_password'
  return null
}
