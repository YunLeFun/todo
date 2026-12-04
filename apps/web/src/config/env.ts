import type { AuthConfig } from '@/features/auth/types'

export const TODO_RESOURCE = 'https://todo-api.yunle.fun'
export const TODO_SCOPES = 'openid profile offline_access todos:read todos:write'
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

export const MICROSOFT_GRAPH_ORIGIN = 'https://graph.microsoft.com'
export const MICROSOFT_TODO_SCOPES = 'https://graph.microsoft.com/Tasks.Read'
export const DEFAULT_MS_TODO_CLIENT_ID = 'f0724970-3af8-4449-aea0-c6f982275072'
export const DEFAULT_MS_TODO_TENANT = 'common'

export interface MicrosoftImportConfig {
  clientId: string
  tenant: string
  authority: string
  graphOrigin: string
  scopes: string
}

/**
 * Resolve Microsoft Entra ID SPA OAuth2 configuration for one-click Microsoft To Do import.
 */
export function getMicrosoftImportConfig(): MicrosoftImportConfig {
  const clientId = (import.meta.env.VITE_MS_TODO_CLIENT_ID || DEFAULT_MS_TODO_CLIENT_ID).trim() || DEFAULT_MS_TODO_CLIENT_ID
  const tenant = (import.meta.env.VITE_MS_TODO_TENANT || DEFAULT_MS_TODO_TENANT).trim() || DEFAULT_MS_TODO_TENANT

  return {
    clientId,
    tenant,
    authority: `https://login.microsoftonline.com/${encodeURIComponent(tenant)}`,
    graphOrigin: MICROSOFT_GRAPH_ORIGIN,
    scopes: MICROSOFT_TODO_SCOPES,
  }
}
