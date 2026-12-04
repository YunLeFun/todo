export interface AuthPrincipal {
  uid: string
  clientId: string
  scopes: string[]
}

export class AuthVerificationError extends Error {
  readonly status: 401 | 403 | 503
  readonly code: string

  constructor(status: 401 | 403 | 503, code: string, message: string) {
    super(message)
    this.name = 'AuthVerificationError'
    this.status = status
    this.code = code
  }
}

export interface AuthVerifier {
  verifyAccessToken: (token: string, requiredScope: string) => Promise<AuthPrincipal>
}
