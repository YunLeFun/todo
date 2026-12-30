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

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function parseSharedTaskLink(params: URLSearchParams) {
  const listId = params.get('listId')
  const taskId = params.get('taskId')
  if (params.get('scope') !== 'shared' || ['scope', 'listId', 'taskId'].some(key => params.getAll(key).length !== 1)
    || !listId || !uuid.test(listId) || !taskId || !uuid.test(taskId)) {
    return null
  }
  return {
    listId: listId.toLowerCase(),
    taskId: taskId.toLowerCase(),
  }
}

export function parsePersonalTaskLink(params: URLSearchParams) {
  const taskId = params.get('taskId')
  if (params.get('scope') !== 'personal' || params.getAll('scope').length !== 1
    || params.getAll('taskId').length !== 1 || !taskId || !uuid.test(taskId)
    || params.has('action') || params.has('ms_sync')) {
    return null
  }
  return {
    taskId: taskId.toLowerCase(),
  }
}

export function personalTaskPath(taskId: string): string {
  return `/?scope=personal&taskId=${encodeURIComponent(taskId.toLowerCase())}`
}

export function stripTaskLinkQuery(url: URL): string {
  const clean = new URL(url)
  for (const key of ['scope', 'listId', 'taskId', 'action'])
    clean.searchParams.delete(key)
  return clean.pathname + clean.search + clean.hash
}
