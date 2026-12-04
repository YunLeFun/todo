import type { PendingAuthFlow } from './types'
import { OFFICIAL_DEPLOYMENT_ID } from '@/config/env'

const PENDING_FLOW_KEY = 'yunlefun.todo.oauth.pending.v1'
const FLOW_TTL_MS = 10 * 60 * 1000

function pendingFlowStorageKey(storageSuffix = ''): string {
  return `${PENDING_FLOW_KEY}${storageSuffix}`
}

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
export function savePendingAuthFlow(
  flow: PendingAuthFlow,
  storage: Storage = window.sessionStorage,
  storageSuffix = '',
): void {
  storage.setItem(pendingFlowStorageKey(storageSuffix), JSON.stringify(flow))
}

/**
 * Atomically read and remove the pending PKCE transaction matching `expectedState` (and `expectedDeploymentId` when given).
 */
export function consumePendingAuthFlow(
  expectedState: string,
  storage: Storage = window.sessionStorage,
  now: number = Date.now(),
  storageSuffix = '',
  expectedDeploymentId?: string,
): PendingAuthFlow | null {
  const key = pendingFlowStorageKey(storageSuffix)
  const raw = storage.getItem(key)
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
      storage.removeItem(key)
      return null
    }
    if (now - parsed.createdAt > FLOW_TTL_MS) {
      storage.removeItem(key)
      return null
    }
    const flowDeployment = typeof parsed.deploymentId === 'string' && parsed.deploymentId.trim()
      ? parsed.deploymentId.trim()
      : OFFICIAL_DEPLOYMENT_ID
    if (expectedDeploymentId && flowDeployment !== expectedDeploymentId) {
      storage.removeItem(key)
      return null
    }
    if (parsed.state !== expectedState)
      return null
    storage.removeItem(key)
    return parsed as PendingAuthFlow
  }
  catch {
    storage.removeItem(key)
    return null
  }
}
