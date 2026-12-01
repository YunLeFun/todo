import type { PendingAuthFlow } from './types'

const PENDING_FLOW_KEY = 'yunlefun.todo.oauth.pending.v1'
const FLOW_TTL_MS = 10 * 60 * 1000

function toBase64Url(bytes: Uint8Array): string {
  let binary = ''
  for (const byte of bytes)
    binary += String.fromCharCode(byte)
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
}

/**
 * Generate a URL-safe cryptographically random token.
 */
export function generateRandomToken(byteLength = 32): string {
  const bytes = new Uint8Array(byteLength)
  crypto.getRandomValues(bytes)
  return toBase64Url(bytes)
}

/**
 * Compute an RFC 7636 S256 code challenge for a PKCE verifier.
 */
export async function computeCodeChallenge(verifier: string): Promise<string> {
  const encoded = new TextEncoder().encode(verifier)
  const digest = await crypto.subtle.digest('SHA-256', encoded)
  return toBase64Url(new Uint8Array(digest))
}

/**
 * Persist a tab-scoped one-time PKCE authorization state before redirecting.
 */
export function savePendingAuthFlow(flow: PendingAuthFlow, storage: Storage = window.sessionStorage): void {
  storage.setItem(PENDING_FLOW_KEY, JSON.stringify(flow))
}

/**
 * Atomically read and remove the pending PKCE transaction matching `expectedState`.
 */
export function consumePendingAuthFlow(
  expectedState: string,
  storage: Storage = window.sessionStorage,
  now: number = Date.now(),
): PendingAuthFlow | null {
  const raw = storage.getItem(PENDING_FLOW_KEY)
  if (!raw || !expectedState)
    return null

  try {
    const parsed = JSON.parse(raw) as Partial<PendingAuthFlow>
    if (
      typeof parsed.state !== 'string'
      || typeof parsed.nonce !== 'string'
      || typeof parsed.codeVerifier !== 'string'
      || typeof parsed.redirectUri !== 'string'
      || typeof parsed.createdAt !== 'number'
    ) {
      storage.removeItem(PENDING_FLOW_KEY)
      return null
    }
    if (now - parsed.createdAt > FLOW_TTL_MS) {
      storage.removeItem(PENDING_FLOW_KEY)
      return null
    }
    if (parsed.state !== expectedState)
      return null
    storage.removeItem(PENDING_FLOW_KEY)
    return parsed as PendingAuthFlow
  }
  catch {
    storage.removeItem(PENDING_FLOW_KEY)
    return null
  }
}
