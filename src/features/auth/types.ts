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

export interface PersistedAuthSession {
  uid: string
  sessionId: string
  refreshToken: string
  reauthRequired: boolean
  updatedAt: number
}

export interface PendingAuthFlow {
  state: string
  nonce: string
  codeVerifier: string
  redirectUri: string
  createdAt: number
}

export interface AuthSnapshot {
  status: AuthStatus
  uid: string | null
  sessionId: string | null
}
