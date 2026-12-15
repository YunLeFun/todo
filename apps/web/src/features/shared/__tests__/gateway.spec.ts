import { describe, expect, it, vi } from 'vitest'
import { createSharedApiClient } from '../api-client'

describe('shared list gateway failures', () => {
  it('rechecks the session and keeps the snapshot revision on retry', async () => {
    const getAccessToken = vi.fn().mockResolvedValueOnce('first').mockResolvedValueOnce('second')
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(new Response('Bad Gateway', { status: 502 }))
      .mockResolvedValueOnce(new Response(null, {
        status: 304,
        headers: { ETag: '"9"' },
      }))
    const client = createSharedApiClient({
      apiOrigin: 'https://example.test',
      tokenManager: { getAccessToken },
      fetchImpl,
    })
    const scope = { expectedUid: 'user', expectedSessionId: 'session' }
    await expect(client.getSnapshot('list', { ...scope, knownRevision: '9' }))
      .resolves
      .toEqual({ status: 'not_modified', listRevision: '9' })
    expect(getAccessToken).toHaveBeenLastCalledWith({ ...scope, forceRefresh: false })
    expect(fetchImpl.mock.calls[1]?.[1].headers).toEqual({ 'Authorization': 'Bearer second', 'If-None-Match': '"9"' })
  })

  it('stops after one retry and never replays a write on 502', async () => {
    const fetchImpl = vi.fn(async () => new Response('Bad Gateway', { status: 502 }))
    const client = createSharedApiClient({
      apiOrigin: 'https://example.test',
      tokenManager: {
        getAccessToken: async () => 'token',
      },
      fetchImpl,
    })
    await expect(client.listSharedLists()).rejects.toMatchObject({ status: 502 })
    expect(fetchImpl).toHaveBeenCalledTimes(2)
    await expect(client.deleteSharedList('list')).rejects.toMatchObject({ status: 502 })
    expect(fetchImpl).toHaveBeenCalledTimes(3)
  })
})
