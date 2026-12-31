import type { AuthReauthReason } from './error-messages'

export type AuthStatus = 'guest' | 'authenticated' | 'reauth_required'

export interface AuthConfig {
  authOrigin: string
  apiOrigin: string
  clientId: string
  resource: string
  scopes: string
}

export interface OAuthTokenResponse {
  access_token: string
  refresh_token?: string
  expires_in?: number
  token_type?: string
  scope?: string
  id_token?: string
}

export interface AuthProfile {
  name?: string
  preferredUsername?: string
  avatarUrl?: string
  hintVersion?: string
  updatedAt: number
}

export interface PersistedAuthSession {
  uid: string
  sessionId: string
  deploymentId?: string
  refreshToken: string
  reauthRequired: boolean
  reauthReason?: AuthReauthReason | null
  updatedAt: number
  profile?: AuthProfile | null
  profileScopeGranted?: boolean
}

export interface PendingAuthFlow {
  state: string
  nonce: string
  codeVerifier: string
  redirectUri: string
  deploymentId?: string
  expectedUpgradeUid?: string
  expectedUpgradeSessionId?: string
  silent?: boolean
  returnTo?: string
  createdAt: number
}

export interface AuthSnapshot {
  status: AuthStatus
  uid: string | null
  sessionId: string | null
  profile: AuthProfile | null
  profileScopeGranted: boolean | null
  reauthReason?: AuthReauthReason | null
}
