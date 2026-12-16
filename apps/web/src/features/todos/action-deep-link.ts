export type WorkspaceActionDeepLink = 'smart-add' | 'microsoft-import' | 'integrations'

/**
 * Parse the `?action=` deep-link query parameter used by native clients and route redirects.
 */
export function parseActionDeepLink(search: string): WorkspaceActionDeepLink | null {
  const action = new URLSearchParams(search).get('action')?.trim()
  if (action === 'smart-add' || action === 'microsoft-import' || action === 'integrations')
    return action
  return null
}

/**
 * Remove the transient `action` query parameter while keeping all other query parameters intact.
 */
export function stripActionDeepLinkQuery(pathname: string, search: string): string {
  const params = new URLSearchParams(search)
  params.delete('action')
  const cleanQuery = params.toString()
  return cleanQuery
    ? `${pathname}?${cleanQuery}`
    : pathname
}
