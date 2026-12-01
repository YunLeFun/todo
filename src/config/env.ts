import type { AuthConfig } from '@/features/auth/types'

export const TODO_RESOURCE = 'https://todo-api.yunle.fun'
export const TODO_SCOPES = 'openid offline_access todos:read todos:write'
export const DEFAULT_AUTH_ORIGIN = 'https://auth.yunle.fun'
export const DEFAULT_API_ORIGIN = 'https://todo-api.yunle.fun'
export const DEFAULT_CLIENT_ID = 'todo-web'

/**
 * Resolve runtime endpoints and OAuth client settings from Vite env variables.
 */
export function getTodoConfig(): AuthConfig {
  const authOrigin = (import.meta.env.VITE_TODO_AUTH_ORIGIN || DEFAULT_AUTH_ORIGIN).replace(/\/+$/, '')
  const apiOrigin = (import.meta.env.VITE_TODO_API_ORIGIN || DEFAULT_API_ORIGIN).replace(/\/+$/, '')
  const clientId = (import.meta.env.VITE_TODO_CLIENT_ID || DEFAULT_CLIENT_ID).trim() || DEFAULT_CLIENT_ID

  return {
    authOrigin,
    apiOrigin,
    clientId,
    resource: TODO_RESOURCE,
    scopes: TODO_SCOPES,
  }
}
