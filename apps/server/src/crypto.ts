const textEncoder = new TextEncoder()

export const PBKDF2_WORKERS_CEILING = 100_000
const MIN_PBKDF2_ITERATIONS = 10_000

export function toBase64Url(bytes: Uint8Array): string {
  let binary = ''
  for (const b of bytes)
    binary += String.fromCharCode(b)
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
}

export function fromBase64Url(encoded: string): Uint8Array | null {
  if (!/^[\w-]+$/.test(encoded))
    return null
  const padded = encoded + '='.repeat((4 - (encoded.length % 4)) % 4)
  const base64 = padded.replace(/-/g, '+').replace(/_/g, '/')
  try {
    const binary = atob(base64)
    const out = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i += 1)
      out[i] = binary.charCodeAt(i)
    return out
  }
  catch {
    return null
  }
}

export function generateToken(byteLength = 32): string {
  const bytes = new Uint8Array(byteLength)
  crypto.getRandomValues(bytes)
  return toBase64Url(bytes)
}

export async function sha256Bytes(input: string | Uint8Array): Promise<Uint8Array> {
  const raw = typeof input === 'string'
    ? textEncoder.encode(input)
    : input
  const copy = new Uint8Array(raw.byteLength)
  copy.set(raw)
  const digest = await crypto.subtle.digest('SHA-256', copy)
  return new Uint8Array(digest)
}

export async function sha256Hex(input: string | Uint8Array): Promise<string> {
  const bytes = await sha256Bytes(input)
  return [...bytes].map(b => b.toString(16).padStart(2, '0')).join('')
}

export async function sha256Base64Url(input: string | Uint8Array): Promise<string> {
  return toBase64Url(await sha256Bytes(input))
}

export function constantTimeEqualBytes(a: Uint8Array, b: Uint8Array): boolean {
  const maxLen = Math.max(a.length, b.length)
  let diff = a.length ^ b.length
  for (let i = 0; i < maxLen; i += 1)
    diff |= (a[i] ?? 0) ^ (b[i] ?? 0)
  return diff === 0
}

export function constantTimeEqualString(a: string, b: string): boolean {
  return constantTimeEqualBytes(textEncoder.encode(a), textEncoder.encode(b))
}

export async function verifyPkceS256(codeVerifier: string, codeChallenge: string): Promise<boolean> {
  // RFC 7636 verifier length is 43..128 characters from unreserved set [A-Za-z0-9-._~]
  if (codeVerifier.length < 43 || codeVerifier.length > 128)
    return false
  if (!/^[\w\-.~]+$/.test(codeVerifier))
    return false
  const derived = await sha256Base64Url(codeVerifier)
  return constantTimeEqualString(derived, codeChallenge)
}

async function derivePbkdf2Sha256(password: string, salt: Uint8Array, iterations: number, bitLength = 256): Promise<Uint8Array> {
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    textEncoder.encode(password),
    'PBKDF2',
    false,
    ['deriveBits'],
  )
  const saltCopy = new Uint8Array(salt.byteLength)
  saltCopy.set(salt)
  const bits = await crypto.subtle.deriveBits(
    {
      name: 'PBKDF2',
      hash: 'SHA-256',
      salt: saltCopy,
      iterations,
    },
    keyMaterial,
    bitLength,
  )
  return new Uint8Array(bits)
}

/**
 * Hash a user password using Web Crypto PBKDF2-SHA256 at the Cloudflare Workers 100k iteration ceiling.
 */
export async function hashPassword(password: string, iterations = PBKDF2_WORKERS_CEILING): Promise<string> {
  const clampedIterations = Math.min(Math.max(iterations, MIN_PBKDF2_ITERATIONS), PBKDF2_WORKERS_CEILING)
  const salt = new Uint8Array(16)
  crypto.getRandomValues(salt)
  const derived = await derivePbkdf2Sha256(password, salt, clampedIterations, 256)
  return `pbkdf2_sha256$${clampedIterations}$${toBase64Url(salt)}$${toBase64Url(derived)}`
}

/**
 * Verify a candidate password against a versioned `pbkdf2_sha256$iters$salt$digest` string.
 */
export async function verifyPassword(password: string, encoded: string): Promise<boolean> {
  const parts = encoded.split('$')
  if (parts.length !== 4 || parts[0] !== 'pbkdf2_sha256')
    return false
  const iterations = Number.parseInt(parts[1], 10)
  if (!Number.isFinite(iterations) || iterations < MIN_PBKDF2_ITERATIONS || iterations > PBKDF2_WORKERS_CEILING)
    return false
  const salt = fromBase64Url(parts[2])
  const expected = fromBase64Url(parts[3])
  if (!salt || !expected || salt.length < 16 || expected.length !== 32)
    return false
  const derived = await derivePbkdf2Sha256(password, salt, iterations, expected.length * 8)
  return constantTimeEqualBytes(derived, expected)
}

const INTEGRATION_KEY_DOMAIN = 'yunle-todo-integration-v1:'

/**
 * Derive a 256-bit AES-GCM key from the configured server integration secret.
 */
export async function deriveAesGcmKey(masterSecret: string): Promise<CryptoKey> {
  const trimmed = masterSecret.trim()
  if (!trimmed)
    throw new Error('Integration encryption key is empty')
  const keyBytes = await sha256Bytes(`${INTEGRATION_KEY_DOMAIN}${trimmed}`)
  const keyCopy = new Uint8Array(keyBytes.byteLength)
  keyCopy.set(keyBytes)
  return crypto.subtle.importKey(
    'raw',
    keyCopy,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  )
}

/**
 * Encrypt a plaintext integration credential using Web Crypto AES-256-GCM (optionally bound to `aad`).
 */
export async function encryptSecret(plaintext: string, masterSecret: string, aad?: string): Promise<string> {
  const key = await deriveAesGcmKey(masterSecret)
  const iv = new Uint8Array(12)
  crypto.getRandomValues(iv)
  const encoded = textEncoder.encode(plaintext)
  const plaintextCopy = new Uint8Array(encoded.byteLength)
  plaintextCopy.set(encoded)
  const encrypted = await crypto.subtle.encrypt(
    aad
      ? {
          name: 'AES-GCM',
          iv,
          additionalData: textEncoder.encode(aad),
        }
      : { name: 'AES-GCM', iv },
    key,
    plaintextCopy,
  )
  return `v1$${toBase64Url(iv)}$${toBase64Url(new Uint8Array(encrypted))}`
}

/**
 * Decrypt a versioned `v1$<iv>$<ciphertext>` integration credential (optionally verified against `aad`).
 */
export async function decryptSecret(encoded: string, masterSecret: string, aad?: string): Promise<string | null> {
  const trimmedKey = masterSecret.trim()
  if (!trimmedKey || !encoded)
    return null
  const parts = encoded.split('$')
  if (parts.length !== 3 || parts[0] !== 'v1')
    return null
  const iv = fromBase64Url(parts[1])
  const ciphertext = fromBase64Url(parts[2])
  if (!iv || !ciphertext || iv.length !== 12 || ciphertext.length < 16)
    return null
  try {
    const key = await deriveAesGcmKey(trimmedKey)
    const ivCopy = new Uint8Array(iv.byteLength)
    ivCopy.set(iv)
    const ctCopy = new Uint8Array(ciphertext.byteLength)
    ctCopy.set(ciphertext)
    const decrypted = await crypto.subtle.decrypt(
      aad
        ? {
            name: 'AES-GCM',
            iv: ivCopy,
            additionalData: textEncoder.encode(aad),
          }
        : { name: 'AES-GCM', iv: ivCopy },
      key,
      ctCopy,
    )
    return new TextDecoder().decode(decrypted)
  }
  catch {
    return null
  }
}

/**
 * Return a non-sensitive masked display hint for a stored integration secret.
 */
export function maskSecretHint(secret: string): string {
  const trimmed = secret.trim()
  if (trimmed.length >= 8)
    return `••••${trimmed.slice(-4)}`
  return '••••'
}
