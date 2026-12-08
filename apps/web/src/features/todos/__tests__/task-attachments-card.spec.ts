import type { TodoRecord, TodoTaskValue } from '@/features/sync'
import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, nextTick, ref } from 'vue'
import { createMemoryStorage, createSyncEngine, createTodoApiClient } from '@/features/sync'
import { useTodoStore } from '../store'
import TaskAttachmentsCard from '../TaskAttachmentsCard.vue'

const mockEntitlements = ref({
  tier: 'free' as const,
  membershipActive: false,
  membershipStatus: 'inactive' as const,
  limits: { maxTasks: 1000 },
  features: {
    microsoftManagedSync: false,
    microsoftAttachmentImport: false,
    dotAutoPush: false,
    dotManualPush: true,
    dotManualPushCooldownSeconds: 60,
  },
  usage: {
    activeTasks: 1,
    totalLiveTasks: 1,
    totalLiveLists: 1,
  },
  attachments: {
    enabled: true,
    maxUploadBytes: 10 * 1024 * 1024,
    maxPerTask: 20,
    quota: {
      quotaBytes: 100 * 1024 * 1024,
      usedBytes: 1024,
      todoUsedBytes: 1024,
      externalUsedBytes: 0,
      reservedBytes: 0,
      availableBytes: 100 * 1024 * 1024 - 1024,
      isOverQuota: false,
    },
  },
})

const mockRefreshEntitlements = vi.fn(async () => mockEntitlements.value)

vi.mock('@/features/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/features/auth')>()
  return {
    ...actual,
    sharedTokenManager: {
      ...actual.sharedTokenManager,
      getAccessToken: vi.fn(async () => 'test-access-token'),
      getSnapshot: () => ({
        status: 'authenticated' as const,
        uid: 'uid-att',
        sessionId: 'sess-1',
        errorMessage: null,
        profile: null,
        profileScopeGranted: true,
      }),
    },
    useAuth: () => ({
      isAuthenticated: ref(true),
      needsReauth: ref(false),
      uid: ref('uid-att'),
      sessionId: ref('sess-1'),
      startLogin: vi.fn(),
    }),
    useEntitlements: () => ({
      entitlements: mockEntitlements,
      loading: ref(false),
      refreshEntitlements: mockRefreshEntitlements,
    }),
  }
})

async function flushPromises() {
  for (let i = 0; i < 6; i += 1) {
    await new Promise(resolve => setTimeout(resolve, 0))
    await nextTick()
  }
}

describe('taskAttachmentsCard', () => {
  let cleanupFns: Array<() => void> = []

  beforeEach(() => {
    setActivePinia(createPinia())
    mockRefreshEntitlements.mockClear()
    cleanupFns = []
  })

  afterEach(() => {
    for (const fn of cleanupFns)
      fn()
    vi.unstubAllGlobals()
  })

  async function mountWithRecord(record: TodoRecord) {
    const pinia = createPinia()
    setActivePinia(pinia)
    const storage = createMemoryStorage()
    await storage.putRecords('uid-att', [record])
    const apiClient = createTodoApiClient({
      apiOrigin: 'https://todo-api.yunle.fun',
      tokenManager: {
        getAccessToken: async () => 'test-access-token',
      },
      fetchImpl: async () => Response.json({ records: [], cursor: '0', hasMore: false }),
    })
    const syncEngine = createSyncEngine({ storage, apiClient })
    const store = useTodoStore()
    store.configureDeps({
      storage,
      syncEngine,
      getAuthSnapshot: () => ({ status: 'authenticated', uid: 'uid-att', sessionId: 'sess-1' }),
    })
    await store.switchPartition('uid-att')

    const container = document.body.appendChild(document.createElement('div'))
    const taskRef = ref(store.tasks[0])
    const app = createApp({
      components: { TaskAttachmentsCard },
      setup() {
        return { store, taskRef }
      },
      template: '<TaskAttachmentsCard :task="store.tasks[0] ?? taskRef" />',
    })
    app.use(pinia)
    app.mount(container)
    cleanupFns.push(() => {
      app.unmount()
      container.remove()
    })
    await flushPromises()
    return { store, container }
  }

  it('loads preview URL from server { url, expiresAt } response and deletes attachment cleanly', async () => {
    const taskId = '11111111-1111-4111-8111-111111111111'
    const attId = 'att_0123456789abcdef0123456789abcdef'
    const initialRecord: TodoRecord = {
      id: taskId,
      kind: 'task',
      version: 2,
      updatedAt: '2026-12-08T09:00:00Z',
      deletedAt: null,
      value: {
        title: '带图片附件的待办',
        status: 'notStarted',
        attachments: [
          {
            id: attId,
            name: 'photo.png',
            contentType: 'image/png',
            size: 128,
            sha256: 'a'.repeat(64),
          },
        ],
      },
    }

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.endsWith(`/v1/todos/attachments/${attId}/download-url`)) {
        return Response.json(
          {
            url: 'https://todo-attachments.yunle.fun/signed-photo.png',
            expiresAt: '2026-12-08T09:10:00Z',
          },
          {
            headers: { 'Yunle-Todo-Subject': 'uid-att' },
          },
        )
      }
      if (url.endsWith(`/v1/todos/tasks/${taskId}/attachments/${attId}`) && init?.method === 'DELETE') {
        const updated: TodoRecord = {
          ...initialRecord,
          version: 3,
          value: {
            title: '带图片附件的待办',
            status: 'notStarted',
            attachments: [],
          },
        }
        return Response.json({ record: updated }, {
          headers: { 'Yunle-Todo-Subject': 'uid-att' },
        })
      }
      return new Response('not found', { status: 404 })
    })
    vi.stubGlobal('fetch', fetchMock)
    vi.stubGlobal('createImageBitmap', vi.fn(async () => ({
      width: 64,
      height: 48,
      close: () => {},
    })))

    const { store, container } = await mountWithRecord(initialRecord)
    const img = container.querySelector('img') as HTMLImageElement | null
    expect(img).not.toBeNull()
    expect(img?.getAttribute('src')).toBe('https://todo-attachments.yunle.fun/signed-photo.png')

    const deleteTrigger = container.querySelector('button[aria-label="删除附件"]') as HTMLButtonElement | null
    expect(deleteTrigger).not.toBeNull()
    deleteTrigger?.click()
    await nextTick()

    const confirmBtn = [
      ...container.querySelectorAll('button'),
    ].find(btn => btn.textContent?.trim() === '确认')
    expect(confirmBtn).toBeDefined()
    confirmBtn?.click()
    await flushPromises()

    expect(store.tasks[0].version).toBe(3)
    expect((store.tasks[0].value as TodoTaskValue).attachments).toEqual([])
  })

  it('uploads PNG via presign PUT (stripping Content-Length) + commit, and shows membership link on 402 quota_exceeded', async () => {
    const taskId = '22222222-2222-4222-8222-222222222222'
    const attId = 'att_fedcba9876543210fedcba9876543210'
    const initialRecord: TodoRecord = {
      id: taskId,
      kind: 'task',
      version: 1,
      updatedAt: '2026-12-08T09:00:00Z',
      deletedAt: null,
      value: {
        title: '测试上传待办',
        status: 'notStarted',
      },
    }

    let putHeadersSeen: Record<string, string> | undefined
    let returnQuotaError = false

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.endsWith(`/v1/todos/tasks/${taskId}/attachments/presign`)) {
        if (returnQuotaError) {
          return Response.json(
            { statusCode: 402, error: 'quota_exceeded', message: '云盘空间已满，请删除旧附件或升级会员后继续' },
            { status: 402 },
          )
        }
        return Response.json(
          {
            attachmentId: attId,
            uploadUrl: 'https://bucket-123.cos.ap-guangzhou.myqcloud.com/staging/test.png?sign=abc',
            method: 'PUT',
            headers: {
              'Content-Type': 'image/png',
              'Content-Length': '8',
              'x-cos-acl': 'private',
            },
            expiresAt: '2026-12-08T09:15:00Z',
          },
          {
            headers: { 'Yunle-Todo-Subject': 'uid-att' },
          },
        )
      }
      if (url.startsWith('https://bucket-123.cos.ap-guangzhou.myqcloud.com/')) {
        putHeadersSeen = init?.headers as Record<string, string>
        return new Response(null, { status: 200 })
      }
      if (url.endsWith(`/v1/todos/tasks/${taskId}/attachments/${attId}/commit`)) {
        const attachment = {
          id: attId,
          name: 'upload.png',
          contentType: 'image/png',
          size: 8,
          sha256: 'b'.repeat(64),
        }
        return Response.json(
          {
            attachment,
            record: {
              ...initialRecord,
              version: 2,
              value: {
                title: '测试上传待办',
                status: 'notStarted',
                attachments: [attachment],
              },
            },
          },
          {
            headers: { 'Yunle-Todo-Subject': 'uid-att' },
          },
        )
      }
      if (url.endsWith(`/v1/todos/attachments/${attId}/download-url`)) {
        return Response.json(
          { url: 'https://bucket-123.cos.ap-guangzhou.myqcloud.com/final.png', expiresAt: '2026-12-08T09:20:00Z' },
          {
            headers: { 'Yunle-Todo-Subject': 'uid-att' },
          },
        )
      }
      return new Response('not found', { status: 404 })
    })
    vi.stubGlobal('fetch', fetchMock)
    vi.stubGlobal('createImageBitmap', vi.fn(async () => ({
      width: 64,
      height: 48,
      close: () => {},
    })))

    const { store, container } = await mountWithRecord(initialRecord)
    const input = container.querySelector('input[type="file"]') as HTMLInputElement
    const pngBytes = new Uint8Array([
      0x89,
      0x50,
      0x4E,
      0x47,
      0x0D,
      0x0A,
      0x1A,
      0x0A,
    ])
    const file = new File([pngBytes], 'upload.png', { type: 'image/png' })
    Object.defineProperty(file, 'arrayBuffer', {
      value: async () => pngBytes.buffer,
    })
    Object.defineProperty(input, 'files', {
      value: [file],
      configurable: true,
    })

    input.dispatchEvent(new Event('change'))
    await flushPromises()

    expect(putHeadersSeen).toEqual({
      'Content-Type': 'image/png',
      'x-cos-acl': 'private',
    })
    expect(store.tasks[0].version).toBe(2)
    expect((store.tasks[0].value as TodoTaskValue).attachments).toHaveLength(1)

    // Subsequent 402 quota_exceeded renders error + membership upgrade link
    returnQuotaError = true
    input.dispatchEvent(new Event('change'))
    await flushPromises()

    expect(container.textContent).toContain('云盘空间已满')
    const upgradeLink = container.querySelector('a[href="https://www.yunle.fun/pricing"]')
    expect(upgradeLink).not.toBeNull()
  })
})
