// @vitest-environment happy-dom
import type { SharedApiClient } from '../api-client'
import type { CreateSharedListRequest, SharedInviteMeta, SharedListSnapshot, SharedListSummary, SharedTaskRecord } from '../types'
import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, ref } from 'vue'
import { createMemoryStorage, createSyncEngine, createTodoApiClient } from '@/features/sync'
import { createMemoryGroupStorage } from '@/features/todos/group-storage'
import { useTodoStore } from '@/features/todos/store'
import { SharedApiError } from '../api-client'
import { buildSharedCopyTitle, codePointLength } from '../copy-projection'
import CreateSharedListDialog from '../CreateSharedListDialog.vue'
import MemberAvatar from '../MemberAvatar.vue'
import SharedHelpDialog from '../SharedHelpDialog.vue'
import SharedListPane from '../SharedListPane.vue'
import SharedTaskDetailDrawer from '../SharedTaskDetailDrawer.vue'
import ShareManageDialog from '../ShareManageDialog.vue'
import { useSharedListsStore } from '../store'

async function flushUi() {
  await nextTick()
  await new Promise(resolve => setTimeout(resolve, 0))
  await nextTick()
}

describe('shared project list UI components', () => {
  const listId = '11111111-1111-4111-8111-111111111111'
  const membershipInstanceId = '22222222-2222-4222-8222-222222222222'
  let authState = { status: 'authenticated' as const, uid: 'owner-uid', sessionId: 'sess-1' } as ReturnType<typeof import('@/features/auth').sharedTokenManager.getSnapshot>
  const mountedApps: Array<{ unmount: () => void, el: HTMLElement }> = []

  beforeEach(() => {
    setActivePinia(createPinia())
    authState = {
      status: 'authenticated',
      uid: 'owner-uid',
      sessionId: 'sess-1',
      profile: null,
      profileScopeGranted: true,
    } as typeof authState
  })

  afterEach(() => {
    while (mountedApps.length > 0) {
      const item = mountedApps.pop()!
      item.unmount()
      item.el.remove()
    }
    vi.restoreAllMocks()
  })

  function mountWithPinia(component: Parameters<typeof createApp>[0], props: Record<string, unknown> = {}) {
    const pinia = createPinia()
    setActivePinia(pinia)
    const el = document.body.appendChild(document.createElement('div'))
    const app = createApp(component, props)
    app.use(pinia)
    app.mount(el)
    mountedApps.push({
      unmount: () => app.unmount(),
      el,
    })
    return { app, el, pinia }
  }

  it('ShareManageDialog loads invites and initializes rename field when mounted already open, and revokes invite on click', async () => {
    const inviteMeta: SharedInviteMeta = {
      id: '33333333-3333-4333-8333-333333333333',
      expiresAt: '2026-12-21T00:00:00.000Z',
      maxUses: 20,
      useCount: 3,
      createdAt: '2026-12-14T00:00:00.000Z',
    }
    const snapshot: SharedListSnapshot = {
      list: {
        id: listId,
        title: 'Fresh Session List',
        ownerUid: 'owner-uid',
        role: 'owner',
        membershipInstanceId,
        listRevision: '4',
        updatedAt: '2026-12-14T00:00:00.000Z',
      },
      members: [
        {
          uid: 'editor-uid',
          displayName: 'Editor',
          role: 'editor',
          active: true,
          joinedAt: '2026-12-14T00:00:00.000Z',
        },
        {
          uid: 'owner-uid',
          displayName: 'Alice',
          role: 'owner',
          active: true,
          joinedAt: '2026-12-14T00:00:00.000Z',
        },
      ],
      tasks: [],
    }
    const listInvites = vi.fn<SharedApiClient['listInvites']>(async () => [inviteMeta])
    const revokeInvite = vi.fn<SharedApiClient['revokeInvite']>(async () => {})
    const getSnapshot = vi.fn<SharedApiClient['getSnapshot']>(async () => ({ status: 'ok', snapshot }))

    const apiClient = {
      upsertProfile: vi.fn(),
      listSharedLists: vi.fn(async () => []),
      createSharedList: vi.fn(),
      renameSharedList: vi.fn(),
      deleteSharedList: vi.fn(),
      getSnapshot,
      mutateTask: vi.fn(),
      createInvite: vi.fn(),
      listInvites,
      revokeInvite,
      previewInvite: vi.fn(),
      joinInvite: vi.fn(),
      setAdmin: vi.fn(),
      removeMember: vi.fn(),
    } as unknown as SharedApiClient

    const { pinia } = mountWithPinia(ShareManageDialog, {
      'open': true,
      listId,
      'onUpdate:open': () => {},
    })
    setActivePinia(pinia)
    const sharedStore = useSharedListsStore()
    sharedStore.configureDeps({
      apiClient,
      getAuthSnapshot: () => authState,
      getDeploymentId: () => 'dep-ui',
      isOnline: () => true,
    })

    // Re-mount cleanly now that store deps are configured (simulating Workspace v-if="shareManageOpen" mount with open=true)
    mountedApps.pop()!.unmount()
    const el2 = document.body.appendChild(document.createElement('div'))
    const app2 = createApp(ShareManageDialog, {
      'open': true,
      listId,
      'onUpdate:open': () => {},
    })
    app2.use(pinia)
    app2.mount(el2)
    mountedApps.push({
      unmount: () => app2.unmount(),
      el: el2,
    })

    await flushUi()
    expect(getSnapshot).toHaveBeenCalledWith(listId, expect.anything())
    expect(listInvites).toHaveBeenCalledWith(listId, expect.anything())

    const renameInput = document.body.querySelector('input[maxlength="200"]') as HTMLInputElement | null
    expect(renameInput?.value).toBe('Fresh Session List')
    expect(document.body.textContent).toContain('已用 3/20 次')

    const revokeButton = [
      ...document.body.querySelectorAll('button'),
    ].find(btn => btn.textContent?.trim() === '撤销')
    expect(revokeButton).toBeTruthy()
    revokeButton!.click()
    await flushUi()

    expect(revokeInvite).toHaveBeenCalledWith(listId, inviteMeta.id, expect.anything())
    expect(document.body.textContent).not.toContain('已用 3/20 次')

    expect(document.querySelector('[data-testid="shared.admin.owner-uid"]')).toBeNull()
    const admin = document.querySelector<HTMLButtonElement>('[data-testid="shared.admin.editor-uid"]')
    expect(admin?.textContent?.trim()).toBe('设为管理员')
    admin!.click()
    await flushUi()
    expect(apiClient.setAdmin).toHaveBeenCalledWith(listId, 'editor-uid', true, '4', expect.anything())
  })

  it('SharedTaskDetailDrawer preserves unsaved title and note drafts across background snapshot refreshes', async () => {
    const taskId = '44444444-4444-4444-8444-444444444444'
    const baseTask: SharedTaskRecord = {
      id: taskId,
      version: 1,
      value: {
        title: 'Original Title',
        status: 'notStarted',
        body: { content: 'Original Note', contentType: 'text' },
      },
      createdByUid: 'owner-uid',
      updatedByUid: 'owner-uid',
      completedByUid: null,
      completedAt: null,
      createdAt: '2026-12-14T00:00:00.000Z',
      updatedAt: '2026-12-14T00:00:00.000Z',
      deletedAt: null,
    }
    const snap1: SharedListSnapshot = {
      list: {
        id: listId,
        title: 'Collab',
        ownerUid: 'owner-uid',
        role: 'owner',
        membershipInstanceId,
        listRevision: '1',
        updatedAt: '2026-12-14T00:00:00.000Z',
      },
      members: [],
      tasks: [baseTask],
    }
    const snap2: SharedListSnapshot = {
      ...snap1,
      list: { ...snap1.list, listRevision: '2', updatedAt: '2026-12-14T00:01:00.000Z' },
      // Background refresh returns new task object references (e.g. checklist/other peer change)
      tasks: [
        {
          ...baseTask,
          version: 2,
          value: { ...baseTask.value!, importance: 'high' },
        },
      ],
    }

    const getSnapshot = vi.fn<SharedApiClient['getSnapshot']>()
      .mockResolvedValueOnce({ status: 'ok', snapshot: snap1 })
      .mockResolvedValueOnce({ status: 'ok', snapshot: snap2 })

    const apiClient = {
      upsertProfile: vi.fn(),
      listSharedLists: vi.fn(async () => []),
      createSharedList: vi.fn(),
      renameSharedList: vi.fn(),
      deleteSharedList: vi.fn(),
      getSnapshot,
      mutateTask: vi.fn(),
      createInvite: vi.fn(),
      listInvites: vi.fn(),
      revokeInvite: vi.fn(),
      previewInvite: vi.fn(),
      joinInvite: vi.fn(),
      setAdmin: vi.fn(),
      removeMember: vi.fn(),
    } as unknown as SharedApiClient

    const pinia = createPinia()
    setActivePinia(pinia)
    const sharedStore = useSharedListsStore()
    sharedStore.configureDeps({
      apiClient,
      getAuthSnapshot: () => authState,
      getDeploymentId: () => 'dep-drawer',
      isOnline: () => true,
    })
    expect(await sharedStore.openSharedTask(listId, taskId)).toBe(true)
    expect(sharedStore.selectedTaskId).toBe(taskId)
    expect(sharedStore.activeSharedListId).toBe(listId)

    const el = document.body.appendChild(document.createElement('div'))
    const app = createApp(SharedTaskDetailDrawer)
    app.use(pinia)
    app.mount(el)
    mountedApps.push({
      unmount: () => app.unmount(),
      el,
    })

    await flushUi()
    const textareas = [
      ...el.querySelectorAll('textarea'),
    ]
    const titleBox = textareas[0]!
    const noteBox = textareas[1]!
    expect(titleBox.value).toBe('Original Title')
    expect(noteBox.value).toBe('Original Note')

    // User types unsaved edits into both fields
    titleBox.value = 'Unsaved User Title'
    titleBox.dispatchEvent(new Event('input'))
    noteBox.value = 'Unsaved User Note'
    noteBox.dispatchEvent(new Event('input'))
    await flushUi()

    // Background snapshot refresh replaces task object
    await sharedStore.refreshSnapshot(listId, { force: true })
    await flushUi()

    expect(titleBox.value).toBe('Unsaved User Title')
    expect(noteBox.value).toBe('Unsaved User Note')
  })

  it('CreateSharedListDialog reuses frozen taskId/mutationId on retry after partial failure and aborts if account switches', async () => {
    const createdSummary: SharedListSummary = {
      id: listId,
      title: 'Copied List',
      ownerUid: 'owner-uid',
      role: 'owner',
      membershipInstanceId,
      listRevision: '1',
      activeTaskCount: 0,
      completedTaskCount: 0,
      memberCount: 1,
      membersPreview: [],
      updatedAt: '2026-12-14T00:00:00.000Z',
    }
    const createdSnap: SharedListSnapshot = {
      list: {
        id: listId,
        title: 'Copied List',
        ownerUid: 'owner-uid',
        role: 'owner',
        membershipInstanceId,
        listRevision: '1',
        updatedAt: '2026-12-14T00:00:00.000Z',
      },
      members: [],
      tasks: [],
    }

    const createSharedList = vi.fn<SharedApiClient['createSharedList']>(async () => createdSummary)
    const getSnapshot = vi.fn<SharedApiClient['getSnapshot']>(async () => ({ status: 'ok', snapshot: createdSnap }))
    const mutateTask = vi.fn<SharedApiClient['mutateTask']>()
      .mockResolvedValueOnce({
        task: {
          id: 't1',
          version: 1,
          value: { title: 'Task 1', status: 'notStarted' },
          createdByUid: 'owner-uid',
          updatedByUid: 'owner-uid',
          completedByUid: null,
          completedAt: null,
          createdAt: '2026-12-14T00:00:00.000Z',
          updatedAt: '2026-12-14T00:00:00.000Z',
          deletedAt: null,
        },
        listRevision: '2',
      })
      .mockRejectedValueOnce(new Error('network drop on task 2'))
      .mockResolvedValueOnce({
        task: {
          id: 't2',
          version: 1,
          value: { title: 'Task 2', status: 'notStarted' },
          createdByUid: 'owner-uid',
          updatedByUid: 'owner-uid',
          completedByUid: null,
          completedAt: null,
          createdAt: '2026-12-14T00:00:00.000Z',
          updatedAt: '2026-12-14T00:00:00.000Z',
          deletedAt: null,
        },
        listRevision: '3',
      })

    const apiClient = {
      upsertProfile: vi.fn(),
      listSharedLists: vi.fn(async () => [createdSummary]),
      createSharedList,
      renameSharedList: vi.fn(),
      deleteSharedList: vi.fn(),
      getSnapshot,
      mutateTask,
      createInvite: vi.fn(),
      listInvites: vi.fn(),
      revokeInvite: vi.fn(),
      previewInvite: vi.fn(),
      joinInvite: vi.fn(),
      setAdmin: vi.fn(),
      removeMember: vi.fn(),
    } as unknown as SharedApiClient

    const pinia = createPinia()
    setActivePinia(pinia)
    const storage = createMemoryStorage()
    const groupStorage = createMemoryGroupStorage()
    const syncApiClient = createTodoApiClient({
      apiOrigin: 'https://todo-api.yunle.fun',
      tokenManager: {
        getAccessToken: async () => 'unused',
      },
      fetchImpl: async () => Response.json({ records: [], cursor: '0', hasMore: false }),
    })
    const syncEngine = createSyncEngine({ storage, apiClient: syncApiClient })
    const todoStore = useTodoStore()
    todoStore.configureDeps({
      storage,
      groupStorage,
      syncEngine,
      getAuthSnapshot: () => authState,
    })
    await todoStore.switchPartition(authState.uid)
    await todoStore.createList('My Personal')
    const createdPersonalId = todoStore.lists[0]!.id
    await todoStore.createTask({ title: 'Task 1', listId: createdPersonalId })
    await todoStore.createTask({ title: 'Task 2', listId: createdPersonalId })

    const sharedStore = useSharedListsStore()
    sharedStore.configureDeps({
      apiClient,
      getAuthSnapshot: () => authState,
      getDeploymentId: () => 'dep-copy',
      isOnline: () => true,
    })

    const openRef = { value: true }
    const el = document.body.appendChild(document.createElement('div'))
    const app = createApp(CreateSharedListDialog, {
      'open': true,
      'onUpdate:open': (v: boolean) => {
        openRef.value = v
      },
    })
    app.use(pinia)
    app.mount(el)
    mountedApps.push({
      unmount: () => app.unmount(),
      el,
    })
    await flushUi()

    // Enter title and enable copyFromPersonal
    const titleInput = document.body.querySelector('[data-testid="shared-list-title-input"]') as HTMLInputElement
    titleInput.value = 'Copied List'
    titleInput.dispatchEvent(new Event('input'))
    const copyCheckbox = document.body.querySelector('input[type="checkbox"]') as HTMLInputElement
    copyCheckbox.click()
    await flushUi()

    const form = document.body.querySelector('form')!
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    await flushUi()

    // First attempt: task 1 committed, task 2 failed -> dialog stays open & shows retry!
    expect(openRef.value).toBe(true)
    expect(createSharedList).toHaveBeenCalledTimes(1)
    expect(mutateTask).toHaveBeenCalledTimes(2)
    expect(document.body.textContent).toContain('重试未完成复制')
    const failedTask2Call = mutateTask.mock.calls[1]!

    // Switch account mid-retry -> must abort immediately without sending Task 2!
    authState = {
      status: 'authenticated',
      uid: 'other-uid',
      sessionId: 'sess-2',
      profile: null,
      profileScopeGranted: true,
    } as typeof authState
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    await flushUi()
    expect(mutateTask).toHaveBeenCalledTimes(2)
    expect(document.body.textContent).toContain('当前登录账号已变更')

    // Restore initiating session -> retries ONLY unfinished Task 2 with exact same taskId & mutationId!
    authState = {
      status: 'authenticated',
      uid: 'owner-uid',
      sessionId: 'sess-1',
      profile: null,
      profileScopeGranted: true,
    } as typeof authState
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    await flushUi()

    expect(createSharedList).toHaveBeenCalledTimes(1)
    expect(mutateTask).toHaveBeenCalledTimes(3)
    const retriedCall = mutateTask.mock.calls[2]!
    expect(retriedCall[1].taskId).toBe(failedTask2Call[1].taskId)
    expect(retriedCall[1].mutationId).toBe(failedTask2Call[1].mutationId)
    expect(openRef.value).toBe(false)
  })

  it('SharedTaskDetailDrawer preserves text typed while an in-flight save resolves', async () => {
    const taskId = '66666666-6666-4666-8666-666666666666'
    const baseTask: SharedTaskRecord = {
      id: taskId,
      version: 1,
      value: { title: 'Initial Title', status: 'notStarted' },
      createdByUid: 'owner-uid',
      updatedByUid: 'owner-uid',
      completedByUid: null,
      completedAt: null,
      createdAt: '2026-12-14T00:00:00.000Z',
      updatedAt: '2026-12-14T00:00:00.000Z',
      deletedAt: null,
    }
    const snap: SharedListSnapshot = {
      list: {
        id: listId,
        title: 'Collab',
        ownerUid: 'owner-uid',
        role: 'owner',
        membershipInstanceId,
        listRevision: '1',
        updatedAt: '2026-12-14T00:00:00.000Z',
      },
      members: [],
      tasks: [baseTask],
    }

    let resolveFirstSave!: (res: { task: SharedTaskRecord, listRevision: string }) => void
    const mutateTask = vi.fn<SharedApiClient['mutateTask']>()
      .mockImplementationOnce(() => new Promise((resolve) => {
        resolveFirstSave = resolve
      }))
      .mockResolvedValueOnce({
        task: {
          ...baseTask,
          version: 3,
          value: { title: 'Draft 2', status: 'notStarted' },
        },
        listRevision: '3',
      })

    const apiClient = {
      upsertProfile: vi.fn(),
      listSharedLists: vi.fn(async () => []),
      createSharedList: vi.fn(),
      renameSharedList: vi.fn(),
      deleteSharedList: vi.fn(),
      getSnapshot: vi.fn(async () => ({ status: 'ok' as const, snapshot: snap })),
      mutateTask,
      createInvite: vi.fn(),
      listInvites: vi.fn(),
      revokeInvite: vi.fn(),
      previewInvite: vi.fn(),
      joinInvite: vi.fn(),
      setAdmin: vi.fn(),
      removeMember: vi.fn(),
    } as unknown as SharedApiClient

    const pinia = createPinia()
    setActivePinia(pinia)
    const sharedStore = useSharedListsStore()
    sharedStore.configureDeps({
      apiClient,
      getAuthSnapshot: () => authState,
      getDeploymentId: () => 'dep-inflight',
      isOnline: () => true,
    })
    await sharedStore.selectSharedList(listId)
    sharedStore.selectedTaskId = taskId

    const el = document.body.appendChild(document.createElement('div'))
    const app = createApp(SharedTaskDetailDrawer)
    app.use(pinia)
    app.mount(el)
    mountedApps.push({
      unmount: () => app.unmount(),
      el,
    })
    await flushUi()

    const titleBox = el.querySelectorAll('textarea')[0]!
    titleBox.value = 'Draft 1'
    titleBox.dispatchEvent(new Event('input'))
    titleBox.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    await nextTick()

    // While Draft 1 is in flight, user keeps typing Draft 2
    titleBox.value = 'Draft 2'
    titleBox.dispatchEvent(new Event('input'))

    // First save resolves with Draft 1 (version 2)
    resolveFirstSave({
      task: {
        ...baseTask,
        version: 2,
        value: { title: 'Draft 1', status: 'notStarted' },
      },
      listRevision: '2',
    })
    await flushUi()

    // Draft 2 MUST be preserved!
    expect(titleBox.value).toBe('Draft 2')

    // Blur saves Draft 2 cleanly against version 2
    titleBox.dispatchEvent(new Event('blur'))
    await flushUi()
    expect(mutateTask).toHaveBeenCalledTimes(2)
    expect(mutateTask.mock.calls[1]![1].expectedVersion).toBe(2)
    expect(mutateTask.mock.calls[1]![1].value?.title).toBe('Draft 2')
  })

  it('SharedListPane quick-add reuses frozen taskId and mutationId after an ambiguous failure', async () => {
    const snap: SharedListSnapshot = {
      list: {
        id: listId,
        title: 'Quick Add Retry',
        ownerUid: 'owner-uid',
        role: 'owner',
        membershipInstanceId,
        listRevision: '1',
        updatedAt: '2026-12-14T00:00:00.000Z',
      },
      members: [],
      tasks: [],
    }
    const mutateTask = vi.fn<SharedApiClient['mutateTask']>()
      .mockRejectedValueOnce(new Error('timeout after commit'))
      .mockResolvedValueOnce({
        task: {
          id: 'unused',
          version: 1,
          value: { title: 'Retry Item', status: 'notStarted' },
          createdByUid: 'owner-uid',
          updatedByUid: 'owner-uid',
          completedByUid: null,
          completedAt: null,
          createdAt: '2026-12-14T00:00:00.000Z',
          updatedAt: '2026-12-14T00:00:00.000Z',
          deletedAt: null,
        },
        listRevision: '2',
      })

    const apiClient = {
      upsertProfile: vi.fn(),
      listSharedLists: vi.fn(async () => []),
      createSharedList: vi.fn(),
      renameSharedList: vi.fn(),
      deleteSharedList: vi.fn(),
      getSnapshot: vi.fn(async () => ({ status: 'ok' as const, snapshot: snap })),
      mutateTask,
      createInvite: vi.fn(),
      listInvites: vi.fn(),
      revokeInvite: vi.fn(),
      previewInvite: vi.fn(),
      joinInvite: vi.fn(),
      setAdmin: vi.fn(),
      removeMember: vi.fn(),
    } as unknown as SharedApiClient

    const pinia = createPinia()
    setActivePinia(pinia)
    const todoStore = useTodoStore()
    const sharedStore = useSharedListsStore()
    sharedStore.configureDeps({
      apiClient,
      getAuthSnapshot: () => authState,
      getDeploymentId: () => 'dep-quickadd',
      isOnline: () => true,
    })
    await sharedStore.selectSharedList(listId)
    todoStore.activeNav = { type: 'shared', listId }

    const el = document.body.appendChild(document.createElement('div'))
    const app = createApp(SharedListPane)
    app.use(pinia)
    app.mount(el)
    mountedApps.push({
      unmount: () => app.unmount(),
      el,
    })
    await flushUi()

    const input = el.querySelector('input[maxlength="512"]') as HTMLInputElement
    const form = input.closest('form')!
    input.value = 'Retry Item'
    input.dispatchEvent(new Event('input'))
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    await flushUi()

    // First attempt failed -> input remains populated; retry reuses exact taskId & mutationId!
    expect(input.value).toBe('Retry Item')
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    await flushUi()

    expect(mutateTask).toHaveBeenCalledTimes(2)
    expect(mutateTask.mock.calls[1]![1].taskId).toBe(mutateTask.mock.calls[0]![1].taskId)
    expect(mutateTask.mock.calls[1]![1].mutationId).toBe(mutateTask.mock.calls[0]![1].mutationId)
    expect(input.value).toBe('')
  })

  it('SharedHelpDialog guides users and validates pasted fragment invite links only', async () => {
    const receivedTokens: string[] = []
    mountWithPinia(SharedHelpDialog, {
      'open': true,
      'onUpdate:open': () => {},
      'onOpenJoin': (token: string) => receivedTokens.push(token),
    })
    await flushUi()

    const dialog = document.body.querySelector('[role="dialog"]')!
    expect(dialog.textContent).toContain('共享项目清单使用指南')
    expect(dialog.textContent).toContain('三步开始协作')

    const input = dialog.querySelector('input[type="text"]') as HTMLInputElement
    const form = dialog.querySelector('form')!

    // Query-only tokens (including prefixed params) should be rejected with guidance error
    for (const badInput of [
      'https://todo.yunle.fun/join?token=AbCdEfGhIjKlMnOpQrStUvWx',
      'https://todo.yunle.fun/join?a=1&token=AbCdEfGhIjKlMnOpQrStUvWx',
    ]) {
      input.value = badInput
      input.dispatchEvent(new Event('input'))
      await flushUi()
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
      await flushUi()
      expect(receivedTokens).toHaveLength(0)
      expect(dialog.textContent).toContain('#token=')
    }

    // Fragment token should be accepted and emitted
    input.value = 'https://todo.yunle.fun/join#token=AbCdEfGhIjKlMnOpQrStUvWx'
    input.dispatchEvent(new Event('input'))
    await flushUi()
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    await flushUi()
    expect(receivedTokens).toEqual(['AbCdEfGhIjKlMnOpQrStUvWx'])
  })

  it('buildSharedCopyTitle truncates CJK and emoji titles within 200 Unicode code points', () => {
    const emojiTitle = '🚀'.repeat(210)
    const built = buildSharedCopyTitle(emojiTitle)
    expect(codePointLength(built)).toBe(200)
    expect(built.endsWith('（共享）')).toBe(true)
    expect(buildSharedCopyTitle('  项目待办  ')).toBe('项目待办（共享）')
    expect(buildSharedCopyTitle('   ')).toBe('')
  })

  it('CreateSharedListDialog supports prefilled quick copy, missing source warning, reset on normal open, and partial open separation without auto-inviting', async () => {
    const createdEvents: Array<{ listId: string, fromQuickCopy: boolean }> = []
    const openedPartialEvents: string[] = []
    const createInvite = vi.fn()
    const createSharedList = vi.fn(async (input: { id?: string, title: string }) => ({
      id: input.id ?? listId,
      title: input.title,
      ownerUid: 'owner-uid',
      role: 'owner' as const,
      membershipInstanceId,
      listRevision: '1',
      activeTaskCount: 0,
      completedTaskCount: 0,
      memberCount: 1,
      membersPreview: [],
      updatedAt: '2026-12-14T00:00:00.000Z',
    }))
    const mutateTask = vi.fn()
      .mockRejectedValueOnce(new Error('Network error'))
      .mockResolvedValue({
        task: {
          id: 'task-ok',
          version: 1,
          value: { title: 'Task 1', status: 'notStarted' },
          createdByUid: 'owner-uid',
          updatedByUid: 'owner-uid',
          completedByUid: null,
          completedAt: null,
          createdAt: '2026-12-14T00:00:00.000Z',
          updatedAt: '2026-12-14T00:00:00.000Z',
          deletedAt: null,
        },
        listRevision: '2',
      })

    const apiClient = {
      upsertProfile: vi.fn(),
      listSharedLists: vi.fn().mockResolvedValue([]),
      createSharedList,
      renameSharedList: vi.fn(),
      deleteSharedList: vi.fn(),
      getSnapshot: vi.fn().mockResolvedValue({
        status: 'updated',
        snapshot: {
          list: {
            id: listId,
            title: '个人项目（共享）',
            ownerUid: 'owner-uid',
            role: 'owner',
            membershipInstanceId,
            listRevision: '1',
            updatedAt: '2026-12-14T00:00:00.000Z',
          },
          members: [],
          tasks: [],
        },
      }),
      mutateTask,
      createInvite,
      listInvites: vi.fn().mockResolvedValue([]),
      revokeInvite: vi.fn(),
      previewInvite: vi.fn(),
      joinInvite: vi.fn(),
      setAdmin: vi.fn(),
      removeMember: vi.fn(),
    } as unknown as SharedApiClient

    let authState = {
      status: 'authenticated' as const,
      uid: 'owner-uid',
      sessionId: 'sess-1',
      profile: null,
      profileScopeGranted: true,
    }
    const pinia = createPinia()
    setActivePinia(pinia)
    const storage = createMemoryStorage()
    const groupStorage = createMemoryGroupStorage()
    const syncApiClient = createTodoApiClient({
      apiOrigin: 'https://todo-api.yunle.fun',
      tokenManager: {
        getAccessToken: async () => 'tok-1',
      },
      fetchImpl: async () => Response.json({ records: [], cursor: '0', hasMore: false }),
    })
    const syncEngine = createSyncEngine({ storage, apiClient: syncApiClient })
    const todoStore = useTodoStore()
    todoStore.configureDeps({
      storage,
      groupStorage,
      syncEngine,
      getAuthSnapshot: () => authState,
    })
    await todoStore.switchPartition(authState.uid)
    await todoStore.createList('个人项目')
    const personalId = todoStore.lists[0]!.id
    await todoStore.createTask({ title: 'Task 1', listId: personalId })

    const sharedStore = useSharedListsStore()
    sharedStore.configureDeps({
      apiClient,
      getAuthSnapshot: () => authState,
      getDeploymentId: () => 'dep-quick-copy',
      isOnline: () => true,
    })

    const requestProp = ref<CreateSharedListRequest | null>({
      requestId: 1,
      sourceListId: 'missing-list-id',
      origin: 'quick_copy',
      uid: 'owner-uid',
      sessionId: 'sess-1',
    })
    const openState = ref(true)
    const el = document.body.appendChild(document.createElement('div'))
    const app = createApp({
      render() {
        return h(CreateSharedListDialog, {
          'open': openState.value,
          'request': requestProp.value,
          'onUpdate:open': (v: boolean) => {
            openState.value = v
          },
          'onCreated': (payload: { listId: string, fromQuickCopy: boolean }) => {
            createdEvents.push(payload)
          },
          'onOpenedPartial': (id: string) => {
            openedPartialEvents.push(id)
          },
        })
      },
    })
    app.use(pinia)
    app.mount(el)
    mountedApps.push({
      unmount: () => app.unmount(),
      el,
    })
    await flushUi()

    // Missing source warns user & blocks submit until valid selection
    expect(document.body.textContent).toContain('来源清单已不存在')

    // Reopen via normal '+' request -> resets cleanly without copy checkbox checked
    openState.value = false
    await flushUi()
    requestProp.value = {
      requestId: 2,
      origin: 'new',
      uid: 'owner-uid',
      sessionId: 'sess-1',
    }
    openState.value = true
    await flushUi()
    const checkboxNormal = document.body.querySelector('input[type="checkbox"]') as HTMLInputElement
    expect(checkboxNormal.checked).toBe(false)

    // Reopen via quick copy with valid personalId -> prefilled title & checked
    openState.value = false
    await flushUi()
    requestProp.value = {
      requestId: 3,
      sourceListId: personalId,
      origin: 'quick_copy',
      uid: 'owner-uid',
      sessionId: 'sess-1',
    }
    openState.value = true
    await flushUi()

    const titleInput = document.body.querySelector('[data-testid="shared-list-title-input"]') as HTMLInputElement
    expect(titleInput.value).toBe('个人项目（共享）')
    expect(document.body.textContent).toContain('复制并创建')
    expect(document.body.textContent).toContain('原个人清单会保留')

    // First submit fails on task -> partial failure; clicking "打开已创建的清单" after account switch must block!
    const form = document.body.querySelector('form')!
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    await flushUi()
    expect(createdEvents).toHaveLength(0)
    expect(document.body.textContent).toContain('打开已创建的清单')

    const partialOpenBtn = [
      ...document.body.querySelectorAll('button'),
    ].find(b => b.textContent?.includes('打开已创建的清单'))!
    authState = {
      status: 'authenticated',
      uid: 'other-uid',
      sessionId: 'sess-2',
      profile: null,
      profileScopeGranted: true,
    } as typeof authState
    partialOpenBtn.click()
    await flushUi()
    expect(openedPartialEvents).toHaveLength(0)

    // Restore session and open partial -> emits openedPartial (NOT created)
    authState = {
      status: 'authenticated',
      uid: 'owner-uid',
      sessionId: 'sess-1',
      profile: null,
      profileScopeGranted: true,
    }
    partialOpenBtn.click()
    await flushUi()
    expect(openedPartialEvents).toHaveLength(1)
    expect(createdEvents).toHaveLength(0)

    // New quick copy succeeds completely -> emits created { fromQuickCopy: true } and NEVER calls createInvite
    requestProp.value = {
      requestId: 4,
      sourceListId: personalId,
      origin: 'quick_copy',
      uid: 'owner-uid',
      sessionId: 'sess-1',
    }
    openState.value = true
    await flushUi()
    const form2 = document.body.querySelector('form')!
    form2.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    await flushUi()
    expect(createdEvents).toHaveLength(1)
    expect(createdEvents[0]?.fromQuickCopy).toBe(true)
    expect(createInvite).not.toHaveBeenCalled()

    // Quick-copy shortcut where user explicitly unchecks copy-from-personal -> blank list emits fromQuickCopy: false
    requestProp.value = {
      requestId: 5,
      sourceListId: personalId,
      origin: 'quick_copy',
      uid: 'owner-uid',
      sessionId: 'sess-1',
    }
    openState.value = true
    await flushUi()
    const copyToggle5 = document.body.querySelector('input[type="checkbox"]') as HTMLInputElement
    copyToggle5.click()
    await flushUi()
    const titleInput5 = document.body.querySelector('[data-testid="shared-list-title-input"]') as HTMLInputElement
    titleInput5.value = '改为新建空白清单'
    titleInput5.dispatchEvent(new Event('input'))
    await flushUi()
    const form5 = document.body.querySelector('form')!
    form5.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    await flushUi()
    expect(createdEvents).toHaveLength(2)
    expect(createdEvents[1]?.fromQuickCopy).toBe(false)
    expect(createInvite).not.toHaveBeenCalled()
  })

  it('SharedListPane renders quick-copy inline invite banner and opens share management on click', async () => {
    const apiClient = {
      upsertProfile: vi.fn(),
      listSharedLists: vi.fn().mockResolvedValue([]),
      createSharedList: vi.fn(),
      renameSharedList: vi.fn(),
      deleteSharedList: vi.fn(),
      getSnapshot: vi.fn().mockResolvedValue({
        status: 'updated',
        snapshot: {
          list: {
            id: listId,
            title: 'Copied Shared',
            ownerUid: 'owner-uid',
            role: 'owner',
            membershipInstanceId,
            listRevision: '1',
            updatedAt: '2026-12-14T00:00:00.000Z',
          },
          members: [
            {
              uid: 'owner-uid',
              displayName: 'Owner',
              role: 'owner',
              active: true,
              joinedAt: '2026-12-14T00:00:00.000Z',
            },
          ],
          tasks: [],
        },
      }),
      mutateTask: vi.fn(),
      createInvite: vi.fn(),
      listInvites: vi.fn().mockResolvedValue([]),
      revokeInvite: vi.fn(),
      previewInvite: vi.fn(),
      joinInvite: vi.fn(),
      setAdmin: vi.fn(),
      removeMember: vi.fn(),
    } as unknown as SharedApiClient

    const authState = {
      status: 'authenticated' as const,
      uid: 'owner-uid',
      sessionId: 'sess-1',
      profile: null,
      profileScopeGranted: true,
    }
    const pinia = createPinia()
    setActivePinia(pinia)
    const todoStore = useTodoStore()
    const sharedStore = useSharedListsStore()
    sharedStore.configureDeps({
      apiClient,
      getAuthSnapshot: () => authState,
      getDeploymentId: () => 'dep-banner',
      isOnline: () => true,
    })
    await sharedStore.selectSharedList(listId)
    todoStore.activeNav = { type: 'shared', listId }

    let openManageCount = 0
    let dismissCount = 0
    const el = document.body.appendChild(document.createElement('div'))
    const app = createApp(SharedListPane, {
      showQuickCopyBanner: true,
      onOpenShareManage: () => {
        openManageCount += 1
      },
      onDismissQuickCopyBanner: () => {
        dismissCount += 1
      },
    })
    app.use(pinia)
    app.mount(el)
    mountedApps.push({
      unmount: () => app.unmount(),
      el,
    })
    await flushUi()

    expect(el.textContent).toContain('已从个人清单复制创建')
    const inviteBtn = [
      ...el.querySelectorAll('button'),
    ].find(b => b.textContent?.includes('邀请成员'))!
    inviteBtn.click()
    await flushUi()
    expect(openManageCount).toBe(1)
    expect(dismissCount).toBe(1)
  })

  it('supports shared task tag filtering, frozen quick-add retry payload, and explicit [] clear in SharedTaskDetailDrawer', async () => {
    const listId = 'aaaaaaaa-7777-4777-8777-777777777777'
    const taskId = 'bbbbbbbb-7777-4777-8777-777777777777'
    const m1 = 'cccccccc-7777-4777-8777-777777777777'
    let failFirstQuickAdd = true

    const snapshot: SharedListSnapshot = {
      list: {
        id: listId,
        title: '共享标签看板',
        ownerUid: 'owner-uid',
        role: 'owner',
        membershipInstanceId: m1,
        listRevision: '1',
        updatedAt: '2026-12-14T00:00:00.000Z',
      },
      members: [
        {
          uid: 'owner-uid',
          displayName: 'Owner',
          role: 'owner',
          active: true,
          joinedAt: '2026-12-14T00:00:00.000Z',
        },
      ],
      tasks: [
        {
          id: taskId,
          version: 1,
          value: {
            title: '现有共享任务',
            status: 'notStarted',
            tags: ['阻塞'],
          },
          createdByUid: 'owner-uid',
          updatedByUid: 'owner-uid',
          completedByUid: null,
          completedAt: null,
          createdAt: '2026-12-14T00:00:00.000Z',
          updatedAt: '2026-12-14T00:00:00.000Z',
          deletedAt: null,
        },
      ],
    }

    const mutateTask = vi.fn<SharedApiClient['mutateTask']>(async (_listId, req) => {
      if (req.expectedVersion === 0 && failFirstQuickAdd) {
        failFirstQuickAdd = false
        throw new Error('network lost')
      }
      const nextVal = req.value
        ? { ...req.value }
        : null
      if (nextVal && Array.isArray(nextVal.tags) && nextVal.tags.length === 0)
        delete nextVal.tags
      return {
        task: {
          id: req.taskId,
          version: req.expectedVersion + 1,
          value: nextVal,
          createdByUid: 'owner-uid',
          updatedByUid: 'owner-uid',
          completedByUid: null,
          completedAt: null,
          createdAt: '2026-12-14T00:00:00.000Z',
          updatedAt: '2026-12-14T00:01:00.000Z',
          deletedAt: null,
        },
        listRevision: String(req.expectedVersion + 2),
      }
    })

    const apiClient = {
      upsertProfile: vi.fn(),
      listSharedLists: vi.fn().mockResolvedValue([
        {
          ...snapshot.list,
          activeTaskCount: 1,
          completedTaskCount: 0,
          memberCount: 1,
          membersPreview: [
            { uid: 'owner-uid', displayName: 'Owner', role: 'owner' },
          ],
        },
      ]),
      createSharedList: vi.fn(),
      renameSharedList: vi.fn(),
      deleteSharedList: vi.fn(),
      getSnapshot: vi.fn().mockResolvedValue({ status: 'ok' as const, snapshot }),
      mutateTask,
      createInvite: vi.fn(),
      listInvites: vi.fn().mockResolvedValue([]),
      revokeInvite: vi.fn(),
      previewInvite: vi.fn(),
      joinInvite: vi.fn(),
      setAdmin: vi.fn(),
      removeMember: vi.fn(),
    } as unknown as SharedApiClient

    const authState = {
      status: 'authenticated' as const,
      uid: 'owner-uid',
      sessionId: 'sess-1',
      profile: null,
      profileScopeGranted: true,
    }
    const pinia = createPinia()
    setActivePinia(pinia)
    const todoStore = useTodoStore()
    const sharedStore = useSharedListsStore()
    sharedStore.configureDeps({
      apiClient,
      getAuthSnapshot: () => authState,
      getDeploymentId: () => 'dep-shared-tags',
      isOnline: () => true,
    })
    await sharedStore.selectSharedList(listId)
    todoStore.activeNav = { type: 'shared', listId }
    sharedStore.selectedTaskId = taskId

    const el = document.body.appendChild(document.createElement('div'))
    const Host = {
      components: { SharedListPane, SharedTaskDetailDrawer },
      template: '<div><SharedListPane /><SharedTaskDetailDrawer /></div>',
    }
    const app = createApp(Host)
    app.use(pinia)
    app.mount(el)
    mountedApps.push({
      unmount: () => app.unmount(),
      el,
    })
    await flushUi()

    // Click tag pill on SharedTaskItem to activate filter
    const row = el.querySelector(`[data-shared-task-id="${taskId}"]`)!
    const tagBtn = [
      ...row.querySelectorAll('button'),
    ].find(b => b.textContent?.trim() === '阻塞')!
    tagBtn.click()
    await flushUi()
    expect(sharedStore.selectedTag).toBe('阻塞')

    // Quick-add fails once, user clears filter, then retries -> retry MUST still send frozen ['阻塞'] and same taskId/mutationId!
    const quickInput = el.querySelector<HTMLInputElement>('input[placeholder*="输入项目待办"]')!
    quickInput.value = '重试冻结标签任务'
    quickInput.dispatchEvent(new Event('input'))
    quickInput.closest('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    await flushUi()

    sharedStore.selectedTag = null
    await flushUi()
    quickInput.closest('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    await flushUi()

    expect(mutateTask).toHaveBeenCalledTimes(2)
    expect(mutateTask.mock.calls[0]![1].taskId).toBe(mutateTask.mock.calls[1]![1].taskId)
    expect(mutateTask.mock.calls[0]![1].mutationId).toBe(mutateTask.mock.calls[1]![1].mutationId)
    expect(mutateTask.mock.calls[1]![1].value?.tags).toEqual(['阻塞'])

    // Remove the only tag in SharedTaskDetailDrawer -> sends explicit tags: []
    const removeBtn = el.querySelector<HTMLButtonElement>('button[aria-label="移除标签 阻塞"]')!
    removeBtn.click()
    await flushUi()
    const lastPayload = mutateTask.mock.calls.at(-1)![1].value!
    expect(Object.hasOwn(lastPayload, 'tags')).toBe(true)
    expect(lastPayload.tags).toEqual([])
  })

  it('gates quick delete on completed shared tasks by allowCollaboratorDelete and confirms before deleting', async () => {
    const listId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    const ownerDoneId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
    const selfDoneId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
    const snapshot: SharedListSnapshot = {
      list: {
        id: listId,
        title: '权限测试共享清单',
        ownerUid: 'owner-uid',
        role: 'editor',
        membershipInstanceId: 'm-editor',
        listRevision: '1',
        allowCollaboratorDelete: false,
        updatedAt: '2026-12-14T00:00:00.000Z',
      },
      members: [
        {
          uid: 'owner-uid',
          displayName: 'Owner',
          role: 'owner',
          active: true,
          joinedAt: '2026-12-14T00:00:00.000Z',
        },
        {
          uid: 'editor-uid',
          displayName: 'Editor',
          role: 'editor',
          active: true,
          joinedAt: '2026-12-14T00:01:00.000Z',
        },
      ],
      tasks: [
        {
          id: ownerDoneId,
          version: 1,
          value: { title: '主人完成的任务', status: 'completed' },
          createdByUid: 'owner-uid',
          updatedByUid: 'owner-uid',
          completedByUid: 'owner-uid',
          completedAt: '2026-12-14T00:01:00.000Z',
          createdAt: '2026-12-14T00:00:00.000Z',
          updatedAt: '2026-12-14T00:01:00.000Z',
          deletedAt: null,
        },
        {
          id: selfDoneId,
          version: 2,
          value: { title: '协作者自己完成的任务', status: 'completed' },
          createdByUid: 'editor-uid',
          updatedByUid: 'editor-uid',
          completedByUid: 'editor-uid',
          completedAt: '2026-12-14T00:02:00.000Z',
          createdAt: '2026-12-14T00:00:00.000Z',
          updatedAt: '2026-12-14T00:02:00.000Z',
          deletedAt: null,
        },
      ],
    }

    const mutateTask = vi.fn<SharedApiClient['mutateTask']>().mockResolvedValue({
      task: {
        id: selfDoneId,
        version: 3,
        value: null,
        createdByUid: 'editor-uid',
        updatedByUid: 'editor-uid',
        completedByUid: null,
        completedAt: null,
        createdAt: '2026-12-14T00:00:00.000Z',
        updatedAt: '2026-12-14T00:03:00.000Z',
        deletedAt: '2026-12-14T00:03:00.000Z',
      },
      listRevision: '2',
    })

    const apiClient = {
      upsertProfile: vi.fn(),
      listSharedLists: vi.fn().mockResolvedValue([
        {
          ...snapshot.list,
          activeTaskCount: 0,
          completedTaskCount: 2,
          memberCount: 2,
          membersPreview: [],
        },
      ]),
      createSharedList: vi.fn(),
      updateSharedList: vi.fn(),
      renameSharedList: vi.fn(),
      deleteSharedList: vi.fn(),
      getSnapshot: vi.fn().mockResolvedValue({ status: 'ok' as const, snapshot }),
      mutateTask,
      createInvite: vi.fn(),
      listInvites: vi.fn(),
      revokeInvite: vi.fn(),
      previewInvite: vi.fn(),
      joinInvite: vi.fn(),
      setAdmin: vi.fn(),
      removeMember: vi.fn(),
    } as unknown as SharedApiClient

    const pinia = createPinia()
    setActivePinia(pinia)
    const todoStore = useTodoStore()
    const sharedStore = useSharedListsStore()
    sharedStore.configureDeps({
      apiClient,
      getAuthSnapshot: () => ({
        status: 'authenticated',
        uid: 'editor-uid',
        sessionId: 'sess-editor',
        profile: null,
        profileScopeGranted: true,
      }),
      getDeploymentId: () => 'dep-quick-del',
      isOnline: () => true,
    })
    await sharedStore.selectSharedList(listId)
    todoStore.activeNav = { type: 'shared', listId }

    const el = document.body.appendChild(document.createElement('div'))
    const app = createApp(SharedListPane)
    app.use(pinia)
    app.mount(el)
    mountedApps.push({
      unmount: () => app.unmount(),
      el,
    })
    await flushUi()

    // Collaborator cannot quick-delete owner's completed task when allowCollaboratorDelete === false
    const ownerRow = el.querySelector(`[data-shared-task-id="${ownerDoneId}"]`)!
    expect(ownerRow.querySelector('button[aria-label="删除待办"]')).toBeNull()

    // Collaborator can quick-delete their own completed task, with confirmation dialog
    const selfRow = el.querySelector(`[data-shared-task-id="${selfDoneId}"]`)!
    const delBtn = selfRow.querySelector<HTMLButtonElement>('button[aria-label="删除待办"]')
    expect(delBtn).not.toBeNull()
    delBtn!.click()
    await flushUi()

    expect(mutateTask).not.toHaveBeenCalled()
    expect(document.body.textContent).toContain('删除这条共享待办？')

    const confirmBtn = [
      ...document.body.querySelectorAll('button'),
    ].find(b => b.textContent?.trim() === '删除')
    expect(confirmBtn).toBeDefined()
    confirmBtn!.click()
    await flushUi()

    expect(mutateTask).toHaveBeenCalledWith(
      listId,
      expect.objectContaining({
        taskId: selfDoneId,
        expectedVersion: 2,
        value: null,
      }),
      expect.any(Object),
    )

    // When allowCollaboratorDelete becomes true, collaborator sees delete button on owner's completed task too
    const currentSnap = sharedStore.snapshotsByListId.get(listId)!
    const nextSnaps = new Map(sharedStore.snapshotsByListId)
    nextSnaps.set(listId, {
      ...currentSnap,
      list: { ...currentSnap.list, allowCollaboratorDelete: true },
    })
    sharedStore.snapshotsByListId = nextSnaps
    await flushUi()
    expect(el.querySelector(`[data-shared-task-id="${ownerDoneId}"] button[aria-label="删除待办"]`)).not.toBeNull()
  })

  it('aligns tactile task row chrome and lingers completed shared tasks before moving to completed section', async () => {
    const listId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
    const taskId = 'ffffffff-ffff-4fff-8fff-ffffffffffff'
    const snapshot: SharedListSnapshot = {
      list: {
        id: listId,
        title: '动画对齐测试清单',
        ownerUid: 'owner-uid',
        role: 'owner',
        membershipInstanceId: 'm-owner',
        listRevision: '1',
        allowCollaboratorDelete: false,
        updatedAt: '2026-12-14T00:00:00.000Z',
      },
      members: [
        {
          uid: 'owner-uid',
          displayName: 'Owner',
          role: 'owner',
          active: true,
          joinedAt: '2026-12-14T00:00:00.000Z',
        },
      ],
      tasks: [
        {
          id: taskId,
          version: 1,
          value: { title: '触发滞留特效', status: 'notStarted' },
          createdByUid: 'owner-uid',
          updatedByUid: 'owner-uid',
          completedByUid: null,
          completedAt: null,
          createdAt: '2026-12-14T00:00:00.000Z',
          updatedAt: '2026-12-14T00:00:00.000Z',
          deletedAt: null,
        },
      ],
    }

    const mutateTask = vi.fn<SharedApiClient['mutateTask']>().mockResolvedValue({
      task: {
        ...snapshot.tasks[0]!,
        version: 2,
        value: { title: '触发滞留特效', status: 'completed' },
        completedByUid: 'owner-uid',
        completedAt: '2026-12-14T00:01:00.000Z',
      },
      listRevision: '2',
    })

    const apiClient = {
      upsertProfile: vi.fn(),
      listSharedLists: vi.fn().mockResolvedValue([
        {
          ...snapshot.list,
          activeTaskCount: 1,
          completedTaskCount: 0,
          memberCount: 1,
          membersPreview: [],
        },
      ]),
      createSharedList: vi.fn(),
      updateSharedList: vi.fn(),
      renameSharedList: vi.fn(),
      deleteSharedList: vi.fn(),
      getSnapshot: vi.fn().mockResolvedValue({ status: 'ok' as const, snapshot }),
      mutateTask,
      createInvite: vi.fn(),
      listInvites: vi.fn(),
      revokeInvite: vi.fn(),
      previewInvite: vi.fn(),
      joinInvite: vi.fn(),
      setAdmin: vi.fn(),
      removeMember: vi.fn(),
    } as unknown as SharedApiClient

    const pinia = createPinia()
    setActivePinia(pinia)
    const todoStore = useTodoStore()
    const sharedStore = useSharedListsStore()
    sharedStore.configureDeps({
      apiClient,
      getAuthSnapshot: () => ({
        status: 'authenticated',
        uid: 'owner-uid',
        sessionId: 'sess-owner',
        profile: null,
        profileScopeGranted: true,
      }),
      getDeploymentId: () => 'dep-linger',
      isOnline: () => true,
    })
    await sharedStore.selectSharedList(listId)
    todoStore.activeNav = { type: 'shared', listId }

    const el = document.body.appendChild(document.createElement('div'))
    const app = createApp(SharedListPane)
    app.use(pinia)
    app.mount(el)
    mountedApps.push({
      unmount: () => app.unmount(),
      el,
    })
    await flushUi()

    const row = el.querySelector<HTMLElement>(`[data-shared-task-id="${taskId}"]`)!
    expect(row.classList.contains('todo-task-row')).toBe(true)
    const checkBtn = row.querySelector<HTMLButtonElement>('.todo-check-btn')!
    expect(checkBtn).not.toBeNull()

    checkBtn.click()
    await flushUi()

    // Immediately after click: visually checked + lingering in active list with todo-check-pop animation
    const lingeringRow = el.querySelector<HTMLElement>(`[data-shared-task-id="${taskId}"]`)!
    expect(lingeringRow.classList.contains('opacity-65')).toBe(true)
    expect(lingeringRow.querySelector('.todo-check-pop')).not.toBeNull()
    expect(lingeringRow.querySelector('.todo-check-stroke')).not.toBeNull()

    await new Promise(resolve => setTimeout(resolve, 720))
    await flushUi()

    // After 650ms linger: settles into completed section without lingering opacity-65
    const settledRow = el.querySelector<HTMLElement>(`[data-shared-task-id="${taskId}"]`)!
    expect(settledRow.classList.contains('opacity-65')).toBe(false)
    expect(el.textContent).toContain('已完成')
  })

  it('MemberAvatar renders validated image URLs, rejects unsafe schemes, and falls back to initial on load error', async () => {
    const el = document.body.appendChild(document.createElement('div'))
    const avatarUrl = ref<string | null>('https://api.yunle.fun/v1/avatars/member.webp')
    const app = createApp({
      render: () => h(MemberAvatar, {
        name: 'Alice',
        uid: 'u-avatar-1',
        avatarUrl: avatarUrl.value,
        size: 'md',
      }),
    })
    app.mount(el)
    mountedApps.push({
      unmount: () => app.unmount(),
      el,
    })
    await flushUi()

    const img = el.querySelector('img')
    expect(img).not.toBeNull()
    expect(img?.getAttribute('src')).toBe('https://api.yunle.fun/v1/avatars/member.webp')
    expect(img?.getAttribute('referrerpolicy')).toBe('no-referrer')

    // Error event falls back to initial letter
    img!.dispatchEvent(new Event('error'))
    await flushUi()
    expect(el.querySelector('img')).toBeNull()
    expect(el.textContent?.trim()).toBe('A')

    // Updating to a new valid URL resets loadFailed and renders image again
    avatarUrl.value = 'https://api.yunle.fun/v1/avatars/member-v2.webp'
    await flushUi()
    expect(el.querySelector('img')?.getAttribute('src')).toBe('https://api.yunle.fun/v1/avatars/member-v2.webp')

    // Unsafe URLs are stripped and fall back to initial
    avatarUrl.value = 'javascript:alert(1)'
    await flushUi()
    expect(el.querySelector('img')).toBeNull()
    expect(el.textContent?.trim()).toBe('A')

    avatarUrl.value = 'cloud://env.bucket/avatars/a.png'
    await flushUi()
    expect(el.querySelector('img')).toBeNull()
    expect(el.textContent?.trim()).toBe('A')
  })

  it('SharedListPane supports grouped-by-tag view, empty pinned group quick-add, #tag autocomplete, and collaborator group tag dialog', async () => {
    const listId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
    const task1Id = 'ffffffff-ffff-4fff-8fff-ffffffffffff'
    const task2Id = '11111111-ffff-4fff-8fff-ffffffffffff'

    const snapshot: SharedListSnapshot = {
      list: {
        id: listId,
        title: '产品需求池',
        ownerUid: 'owner-uid',
        role: 'editor',
        membershipInstanceId: 'm-editor',
        listRevision: '1',
        allowCollaboratorDelete: false,
        groupTags: ['iOS', 'Android'],
        updatedAt: '2026-12-14T00:00:00.000Z',
      },
      members: [
        {
          uid: 'owner-uid',
          displayName: 'Alice',
          avatarUrl: null,
          role: 'owner',
          active: true,
          joinedAt: '2026-12-14T00:00:00.000Z',
        },
        {
          uid: 'editor-uid',
          displayName: 'Bob',
          avatarUrl: null,
          role: 'editor',
          active: true,
          joinedAt: '2026-12-14T00:00:00.000Z',
        },
      ],
      tasks: [
        {
          id: task1Id,
          version: 1,
          value: {
            title: '适配灵动岛',
            status: 'notStarted',
            tags: ['iOS'],
          },
          createdByUid: 'owner-uid',
          updatedByUid: 'owner-uid',
          completedByUid: null,
          completedAt: null,
          createdAt: '2026-12-14T00:00:00.000Z',
          updatedAt: '2026-12-14T00:00:00.000Z',
          deletedAt: null,
        },
        {
          id: task2Id,
          version: 1,
          value: { title: '临时备忘', status: 'notStarted' },
          createdByUid: 'editor-uid',
          updatedByUid: 'editor-uid',
          completedByUid: null,
          completedAt: null,
          createdAt: '2026-12-14T00:00:00.000Z',
          updatedAt: '2026-12-14T00:00:00.000Z',
          deletedAt: null,
        },
      ],
    }

    const mutateTask = vi.fn(async (_id: string, body: any) => ({
      task: {
        id: body.taskId,
        listId,
        version: 1,
        value: body.value,
        createdBy: 'editor-uid',
        updatedBy: 'editor-uid',
        createdAt: '2026-12-14T00:01:00.000Z',
        updatedAt: '2026-12-14T00:01:00.000Z',
        deletedAt: null,
      },
      listRevision: '2',
    }))
    const updateSharedList = vi.fn(async (_id: string, patch: any) => ({
      id: listId,
      title: '产品需求池',
      ownerUid: 'owner-uid',
      role: 'editor' as const,
      membershipInstanceId: 'm-editor',
      listRevision: '3',
      allowCollaboratorDelete: false,
      groupTags: patch.groupTags ?? ['Android', 'iOS'],
      activeTaskCount: 2,
      completedTaskCount: 0,
      memberCount: 2,
      membersPreview: [],
      updatedAt: '2026-12-14T00:02:00.000Z',
    }))

    const pinia = createPinia()
    setActivePinia(pinia)
    const todoStore = useTodoStore()
    const sharedStore = useSharedListsStore()
    const apiClient = {
      upsertProfile: vi.fn(),
      listSharedLists: vi.fn().mockResolvedValue([
        {
          id: listId,
          title: '产品需求池',
          ownerUid: 'owner-uid',
          role: 'editor',
          membershipInstanceId: 'm-editor',
          listRevision: '1',
          groupTags: ['iOS', 'Android'],
          activeTaskCount: 2,
          completedTaskCount: 0,
          memberCount: 2,
          membersPreview: [],
          updatedAt: '2026-12-14T00:00:00.000Z',
        },
      ]),
      createSharedList: vi.fn(),
      updateSharedList,
      renameSharedList: vi.fn(),
      renameSharedListTag: vi.fn(),
      deleteSharedList: vi.fn(),
      getSnapshot: vi.fn().mockResolvedValue({ status: 'ok', snapshot }),
      mutateTask,
      createInvite: vi.fn(),
      listInvites: vi.fn(),
      revokeInvite: vi.fn(),
      previewInvite: vi.fn(),
      joinInvite: vi.fn(),
      setAdmin: vi.fn(),
      removeMember: vi.fn(),
    } as unknown as SharedApiClient

    sharedStore.configureDeps({
      apiClient,
      getAuthSnapshot: () => ({
        status: 'authenticated',
        uid: 'editor-uid',
        sessionId: 'sess-editor',
        profile: { displayName: 'Bob', updatedAt: 0 },
        profileScopeGranted: true,
      }),
      getDeploymentId: () => 'dep-test',
      isOnline: () => true,
    })

    await sharedStore.refreshInventory()
    await sharedStore.refreshSnapshot(listId, { force: true })
    todoStore.activeNav = { type: 'shared', listId }

    const el = document.body.appendChild(document.createElement('div'))
    const app = createApp(SharedListPane)
    app.use(pinia)
    app.mount(el)
    mountedApps.push({
      unmount: () => app.unmount(),
      el,
    })
    await flushUi()

    // Uncategorized chip shows count 1 and filters cleanly
    const uncatBtn = el.querySelector<HTMLButtonElement>('[data-testid="shared-uncategorized-filter-chip"]')!
    expect(uncatBtn.textContent).toContain('未分类')
    expect(uncatBtn.textContent).toContain('1')
    uncatBtn.click()
    await flushUi()
    expect(sharedStore.tagFilter).toEqual({ kind: 'uncategorized' })
    expect(el.querySelectorAll('[data-shared-task-id]').length).toBe(1)
    uncatBtn.click()
    await flushUi()

    // Switch to grouped-by-tag view: shows empty pinned Android bucket and allows quick-add inside Android group
    const viewToggleBtn = el.querySelector<HTMLButtonElement>('[data-testid="task-view-menu"]')!
    expect(viewToggleBtn.textContent).toContain('分组与排序')
    expect(viewToggleBtn.title).toContain('平铺 · 最近更新')
    viewToggleBtn.click()
    await flushUi()
    document.body.querySelector<HTMLInputElement>('[data-testid="task-group-byTag"]')!.click()
    await flushUi()
    expect(sharedStore.currentViewMode).toBe('byTag')
    expect(document.body.textContent).toContain('当前：按标签 · 最近更新')
    expect(document.body.querySelector('[data-testid="task-sort-manual"]')).toBeNull()
    expect(document.body.textContent).not.toContain('拖拽待办会自动切换')
    const checkbox = document.body.querySelector<HTMLInputElement>('[data-testid="task-ignore-organizing"]')!
    expect(checkbox.checked).toBe(true)
    expect(checkbox.disabled).toBe(false)
    checkbox.click()
    await flushUi()
    expect(sharedStore.ignoreOrganizing).toBe(false)
    document.body.querySelector<HTMLInputElement>('[data-testid="task-sort-created"]')!.click()
    await flushUi()
    const disabledCheckbox = document.body.querySelector<HTMLInputElement>('[data-testid="task-ignore-organizing"]')!
    expect(disabledCheckbox).not.toBeNull()
    expect(disabledCheckbox.disabled).toBe(true)
    expect(document.body.textContent).toContain('仅「最近更新」排序下生效')
    document.body.querySelector<HTMLInputElement>('[data-testid="task-sort-updated"]')!.click()
    await flushUi()
    const reenabledCheckbox = document.body.querySelector<HTMLInputElement>('[data-testid="task-ignore-organizing"]')!
    expect(reenabledCheckbox.disabled).toBe(false)
    expect(reenabledCheckbox.checked).toBe(false)
    expect(document.body.textContent).toContain('修改标签、指派或日期不影响排序')
    viewToggleBtn.click()
    await flushUi()
    expect(el.textContent).toContain('Android')
    expect(el.textContent).toContain('未分类')

    // Click `+ 在此分组新建` on Android section
    const sections = [
      ...el.querySelectorAll('section'),
    ]
    const androidSection = sections.find(s => s.textContent?.includes('Android'))!
    const inGroupAddBtn = androidSection.querySelector<HTMLButtonElement>('button')!
    inGroupAddBtn.click()
    await flushUi()
    const inGroupInput = androidSection.querySelector<HTMLInputElement>('input')!
    inGroupInput.value = '支持深色模式 #P0'
    inGroupInput.dispatchEvent(new Event('input'))
    inGroupInput.closest('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    await flushUi()
    expect(mutateTask).toHaveBeenCalledTimes(1)
    expect(mutateTask.mock.calls[0]![1].value).toEqual({
      title: '支持深色模式',
      status: 'notStarted',
      tags: ['Android', 'P0'],
    })

    // Main quick-add supports #tag autocomplete and inline tag parsing
    const quickInput = el.querySelector<HTMLInputElement>('input[placeholder*="输入项目待办"]')!
    quickInput.dispatchEvent(new FocusEvent('focusin', { bubbles: true }))
    quickInput.value = '排查登录 #an'
    quickInput.dispatchEvent(new Event('input'))
    await flushUi()
    const option = document.body.querySelector<HTMLButtonElement>('[role="option"]')!
    expect(option.textContent).toContain('#Android')
    option.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }))
    await flushUi()
    expect(quickInput.value).toBe('排查登录 #Android ')
    quickInput.closest('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    await flushUi()
    expect(mutateTask).toHaveBeenCalledTimes(2)
    expect(mutateTask.mock.calls[1]![1].value.title).toBe('排查登录')
    expect(mutateTask.mock.calls[1]![1].value.tags).toEqual(['Android'])

    // Collaborator (editor) can open 管理分组标签 dialog and save reordered groupTags
    el.querySelector<HTMLButtonElement>('[data-testid="manage-group-tags-button"]')!.click()
    await flushUi()
    const moveDownBtns = [
      ...document.body.querySelectorAll<HTMLButtonElement>('button[aria-label="下移"]'),
    ]
    moveDownBtns[0]!.click()
    await flushUi()
    document.body.querySelector<HTMLButtonElement>('[data-testid="save-group-tags-button"]')!.click()
    await flushUi()
    expect(updateSharedList).toHaveBeenCalledWith(
      listId,
      {
        groupTags: ['Android', 'iOS'],
      },
      { expectedUid: 'editor-uid', expectedSessionId: 'sess-editor' },
    )
  })

  it('SharedTaskDetailDrawer flushes dirty title and note drafts on close button and task switch', async () => {
    const taskId1 = '77777777-7777-4777-8777-777777777777'
    const taskId2 = '88888888-8888-4888-8888-888888888888'
    const task1: SharedTaskRecord = {
      id: taskId1,
      version: 1,
      value: {
        title: 'Task One',
        status: 'notStarted',
        body: { content: 'Note One', contentType: 'text' },
      },
      createdByUid: 'owner-uid',
      updatedByUid: 'owner-uid',
      completedByUid: null,
      completedAt: null,
      createdAt: '2026-12-14T00:00:00.000Z',
      updatedAt: '2026-12-14T00:00:00.000Z',
      deletedAt: null,
    }
    const task2: SharedTaskRecord = {
      id: taskId2,
      version: 1,
      value: {
        title: 'Task Two',
        status: 'notStarted',
        body: { content: 'Note Two', contentType: 'text' },
      },
      createdByUid: 'owner-uid',
      updatedByUid: 'owner-uid',
      completedByUid: null,
      completedAt: null,
      createdAt: '2026-12-14T00:00:00.000Z',
      updatedAt: '2026-12-14T00:00:00.000Z',
      deletedAt: null,
    }
    const snap: SharedListSnapshot = {
      list: {
        id: listId,
        title: 'Flush Test',
        ownerUid: 'owner-uid',
        role: 'owner',
        membershipInstanceId,
        listRevision: '1',
        updatedAt: '2026-12-14T00:00:00.000Z',
      },
      members: [],
      tasks: [task1, task2],
    }

    const mutateTask = vi.fn<SharedApiClient['mutateTask']>(async (_listId, payload) => ({
      task: {
        ...(payload.taskId === taskId1
          ? task1
          : task2),
        version: payload.expectedVersion + 1,
        value: payload.value,
      },
      listRevision: '2',
    }))

    const apiClient = {
      upsertProfile: vi.fn(),
      listSharedLists: vi.fn(async () => []),
      createSharedList: vi.fn(),
      renameSharedList: vi.fn(),
      deleteSharedList: vi.fn(),
      getSnapshot: vi.fn(async () => ({ status: 'ok' as const, snapshot: snap })),
      mutateTask,
      createInvite: vi.fn(),
      listInvites: vi.fn(),
      revokeInvite: vi.fn(),
      previewInvite: vi.fn(),
      joinInvite: vi.fn(),
      setAdmin: vi.fn(),
      removeMember: vi.fn(),
    } as unknown as SharedApiClient

    const pinia = createPinia()
    setActivePinia(pinia)
    const sharedStore = useSharedListsStore()
    sharedStore.configureDeps({
      apiClient,
      getAuthSnapshot: () => authState,
      getDeploymentId: () => 'dep-flush',
      isOnline: () => true,
    })
    await sharedStore.selectSharedList(listId)
    sharedStore.selectedTaskId = taskId1

    const el = document.body.appendChild(document.createElement('div'))
    const app = createApp(SharedTaskDetailDrawer)
    app.use(pinia)
    app.mount(el)
    mountedApps.push({
      unmount: () => app.unmount(),
      el,
    })
    await flushUi()

    // Edit task 1 title & note without blurring, then switch to task 2
    const [titleBox1, noteBox1] = el.querySelectorAll('textarea')
    titleBox1!.value = 'Task One Edited'
    titleBox1!.dispatchEvent(new Event('input'))
    noteBox1!.value = 'Note One Edited'
    noteBox1!.dispatchEvent(new Event('input'))
    await nextTick()

    sharedStore.selectedTaskId = taskId2
    await flushUi()

    expect(mutateTask).toHaveBeenCalledTimes(1)
    expect(mutateTask.mock.calls[0]![1].taskId).toBe(taskId1)
    expect(mutateTask.mock.calls[0]![1].value?.title).toBe('Task One Edited')
    expect(mutateTask.mock.calls[0]![1].value?.body?.content).toBe('Note One Edited')

    // Edit task 2 title & note without blurring, then click close button
    const [titleBox2, noteBox2] = el.querySelectorAll('textarea')
    titleBox2!.value = 'Task Two Edited'
    titleBox2!.dispatchEvent(new Event('input'))
    noteBox2!.value = 'Note Two Edited'
    noteBox2!.dispatchEvent(new Event('input'))
    await nextTick()

    el.querySelector<HTMLButtonElement>('button[aria-label="关闭详情"]')!.click()
    await flushUi()

    expect(mutateTask).toHaveBeenCalledTimes(2)
    expect(mutateTask.mock.calls[1]![1].taskId).toBe(taskId2)
    expect(mutateTask.mock.calls[1]![1].value?.title).toBe('Task Two Edited')
    expect(mutateTask.mock.calls[1]![1].value?.body?.content).toBe('Note Two Edited')
    expect(sharedStore.selectedTaskId).toBeNull()
  })

  it('SharedTaskDetailDrawer deduplicates blur-before-close saves and rebases sequential text saves', async () => {
    const taskId = '99999999-9999-4999-8999-999999999999'
    const baseTask: SharedTaskRecord = {
      id: taskId,
      version: 1,
      value: {
        title: 'Original Title',
        status: 'notStarted',
        body: { content: 'Original Note', contentType: 'text' },
        tags: ['工作'],
      },
      createdByUid: 'owner-uid',
      updatedByUid: 'owner-uid',
      completedByUid: null,
      completedAt: null,
      createdAt: '2026-12-14T00:00:00.000Z',
      updatedAt: '2026-12-14T00:00:00.000Z',
      deletedAt: null,
    }
    const snap: SharedListSnapshot = {
      list: {
        id: listId,
        title: 'Dedup Test',
        ownerUid: 'owner-uid',
        role: 'owner',
        membershipInstanceId,
        listRevision: '1',
        updatedAt: '2026-12-14T00:00:00.000Z',
      },
      members: [],
      tasks: [baseTask],
    }

    let releaseFirst!: () => void
    const firstPending = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    let callCount = 0
    const mutateTask = vi.fn<SharedApiClient['mutateTask']>(async (_listId, payload) => {
      callCount += 1
      if (callCount === 1)
        await firstPending
      return {
        task: {
          ...baseTask,
          version: payload.expectedVersion + 1,
          value: payload.value,
        },
        listRevision: String(payload.expectedVersion + 1),
      }
    })

    const apiClient = {
      upsertProfile: vi.fn(),
      listSharedLists: vi.fn(async () => []),
      createSharedList: vi.fn(),
      renameSharedList: vi.fn(),
      deleteSharedList: vi.fn(),
      getSnapshot: vi.fn(async () => ({ status: 'ok' as const, snapshot: snap })),
      mutateTask,
      createInvite: vi.fn(),
      listInvites: vi.fn(),
      revokeInvite: vi.fn(),
      previewInvite: vi.fn(),
      joinInvite: vi.fn(),
      setAdmin: vi.fn(),
      removeMember: vi.fn(),
    } as unknown as SharedApiClient

    const pinia = createPinia()
    setActivePinia(pinia)
    const sharedStore = useSharedListsStore()
    sharedStore.configureDeps({
      apiClient,
      getAuthSnapshot: () => authState,
      getDeploymentId: () => 'dep-dedup',
      isOnline: () => true,
    })
    await sharedStore.selectSharedList(listId)
    sharedStore.selectedTaskId = taskId

    const el = document.body.appendChild(document.createElement('div'))
    const app = createApp(SharedTaskDetailDrawer)
    app.use(pinia)
    app.mount(el)
    mountedApps.push({
      unmount: () => app.unmount(),
      el,
    })
    await flushUi()

    const [titleBox, noteBox] = el.querySelectorAll('textarea')
    // Edit note & title, blur note (starts in-flight mutation v1), then immediately click close
    noteBox!.value = 'Updated Note'
    noteBox!.dispatchEvent(new Event('input'))
    titleBox!.value = 'Updated Title'
    titleBox!.dispatchEvent(new Event('input'))
    await nextTick()
    noteBox!.dispatchEvent(new Event('blur'))
    await nextTick()
    el.querySelector<HTMLButtonElement>('button[aria-label="关闭详情"]')!.click()
    await flushUi()

    expect(mutateTask).toHaveBeenCalledTimes(1)
    releaseFirst()
    await flushUi()
    await flushUi()

    // Second queued save must rebase onto version 2 and preserve both updated fields + tags (no duplicate v1 request)
    expect(mutateTask).toHaveBeenCalledTimes(2)
    expect(mutateTask.mock.calls[0]![1].expectedVersion).toBe(1)
    expect(mutateTask.mock.calls[1]![1].expectedVersion).toBe(2)
    expect(mutateTask.mock.calls[1]![1].value?.title).toBe('Updated Title')
    expect(mutateTask.mock.calls[1]![1].value?.body?.content).toBe('Updated Note')
    expect(mutateTask.mock.calls[1]![1].value?.tags).toEqual(['工作'])
    expect(mutateTask.mock.calls[0]![2]).toEqual({ expectedUid: 'owner-uid', expectedSessionId: 'sess-1' })
    expect(mutateTask.mock.calls[1]![2]).toEqual({ expectedUid: 'owner-uid', expectedSessionId: 'sess-1' })
  })

  it('SharedTaskDetailDrawer rejects queued close flush if session changes before queue drains', async () => {
    const taskId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const baseTask: SharedTaskRecord = {
      id: taskId,
      version: 1,
      value: {
        title: 'Session Guard Task',
        status: 'notStarted',
      },
      createdByUid: 'owner-uid',
      updatedByUid: 'owner-uid',
      completedByUid: null,
      completedAt: null,
      createdAt: '2026-12-14T00:00:00.000Z',
      updatedAt: '2026-12-14T00:00:00.000Z',
      deletedAt: null,
    }
    const snap: SharedListSnapshot = {
      list: {
        id: listId,
        title: 'Session Guard List',
        ownerUid: 'owner-uid',
        role: 'owner',
        membershipInstanceId,
        listRevision: '1',
        updatedAt: '2026-12-14T00:00:00.000Z',
      },
      members: [],
      tasks: [baseTask],
    }

    let releaseFirst!: () => void
    const firstPending = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    const mutateTask = vi.fn<SharedApiClient['mutateTask']>(async (_listId, payload) => {
      await firstPending
      return {
        task: {
          ...baseTask,
          version: payload.expectedVersion + 1,
          value: payload.value,
        },
        listRevision: '2',
      }
    })
    const apiClient = {
      upsertProfile: vi.fn(),
      listSharedLists: vi.fn(async () => []),
      createSharedList: vi.fn(),
      renameSharedList: vi.fn(),
      deleteSharedList: vi.fn(),
      getSnapshot: vi.fn(async () => ({ status: 'ok' as const, snapshot: snap })),
      mutateTask,
      createInvite: vi.fn(),
      listInvites: vi.fn(),
      revokeInvite: vi.fn(),
      previewInvite: vi.fn(),
      joinInvite: vi.fn(),
      setAdmin: vi.fn(),
      removeMember: vi.fn(),
    } as unknown as SharedApiClient

    const pinia = createPinia()
    setActivePinia(pinia)
    const sharedStore = useSharedListsStore()
    sharedStore.configureDeps({
      apiClient,
      getAuthSnapshot: () => authState,
      getDeploymentId: () => 'dep-sess-guard',
      isOnline: () => true,
    })
    await sharedStore.selectSharedList(listId)
    sharedStore.selectedTaskId = taskId

    const el = document.body.appendChild(document.createElement('div'))
    const app = createApp(SharedTaskDetailDrawer)
    app.use(pinia)
    app.mount(el)
    mountedApps.push({
      unmount: () => app.unmount(),
      el,
    })
    await flushUi()

    const [titleBox, noteBox] = el.querySelectorAll('textarea')
    // Start in-flight blur save under sess-1
    titleBox!.value = 'First Edit'
    titleBox!.dispatchEvent(new Event('input'))
    await nextTick()
    titleBox!.dispatchEvent(new Event('blur'))
    await nextTick()

    // Queue a second close flush while sess-1 is active (simulating originating session capture)
    noteBox!.value = 'Stale Note'
    noteBox!.dispatchEvent(new Event('input'))
    await nextTick()
    // Ensure originScope is captured when queuing with real auth token state? (Mocked authState is used by store)
    const prevAuth = authState
    el.querySelector<HTMLButtonElement>('button[aria-label="关闭详情"]')!.click()
    await nextTick()

    // Switch session before first mutation finishes
    authState = {
      status: 'authenticated',
      uid: 'owner-uid',
      sessionId: 'sess-2',
      profile: null,
      profileScopeGranted: true,
    } as typeof authState
    releaseFirst()
    await flushUi()
    await flushUi()

    expect(mutateTask).toHaveBeenCalledTimes(1)
    expect(mutateTask.mock.calls[0]![1].value?.title).toBe('First Edit')
    authState = prevAuth
  })

  it('SharedTaskDetailDrawer preserves unresolved conflict across unrelated toggle and close flush', async () => {
    const taskId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    const baseTask: SharedTaskRecord = {
      id: taskId,
      version: 1,
      value: {
        title: 'Original Title',
        status: 'notStarted',
        importance: 'normal',
      },
      createdByUid: 'owner-uid',
      updatedByUid: 'owner-uid',
      completedByUid: null,
      completedAt: null,
      createdAt: '2026-12-14T00:00:00.000Z',
      updatedAt: '2026-12-14T00:00:00.000Z',
      deletedAt: null,
    }
    const serverV2: SharedTaskRecord = {
      ...baseTask,
      version: 2,
      value: {
        title: 'Collaborator Title',
        status: 'notStarted',
        importance: 'normal',
      },
    }
    const snap: SharedListSnapshot = {
      list: {
        id: listId,
        title: 'Conflict Guard List',
        ownerUid: 'owner-uid',
        role: 'owner',
        membershipInstanceId,
        listRevision: '1',
        updatedAt: '2026-12-14T00:00:00.000Z',
      },
      members: [],
      tasks: [baseTask],
    }

    const mutateTask = vi.fn<SharedApiClient['mutateTask']>()
      .mockRejectedValueOnce(new SharedApiError(409, 'version_conflict', 'Version conflict', { task: serverV2, listRevision: '2' }))
    const apiClient = {
      upsertProfile: vi.fn(),
      listSharedLists: vi.fn(async () => []),
      createSharedList: vi.fn(),
      renameSharedList: vi.fn(),
      deleteSharedList: vi.fn(),
      getSnapshot: vi.fn(async () => ({ status: 'ok' as const, snapshot: snap })),
      mutateTask,
      createInvite: vi.fn(),
      listInvites: vi.fn(),
      revokeInvite: vi.fn(),
      previewInvite: vi.fn(),
      joinInvite: vi.fn(),
      setAdmin: vi.fn(),
      removeMember: vi.fn(),
    } as unknown as SharedApiClient

    const pinia = createPinia()
    setActivePinia(pinia)
    const sharedStore = useSharedListsStore()
    sharedStore.configureDeps({
      apiClient,
      getAuthSnapshot: () => authState,
      getDeploymentId: () => 'dep-conflict-guard',
      isOnline: () => true,
    })
    await sharedStore.selectSharedList(listId)
    sharedStore.selectedTaskId = taskId

    const el = document.body.appendChild(document.createElement('div'))
    const app = createApp(SharedTaskDetailDrawer)
    app.use(pinia)
    app.mount(el)
    mountedApps.push({
      unmount: () => app.unmount(),
      el,
    })
    await flushUi()

    const titleBox = el.querySelectorAll('textarea')[0]!
    titleBox.value = 'My Conflicting Title'
    titleBox.dispatchEvent(new Event('input'))
    await nextTick()
    titleBox.dispatchEvent(new Event('blur'))
    await flushUi()

    expect(sharedStore.conflictState?.taskId).toBe(taskId)
    expect(mutateTask).toHaveBeenCalledTimes(1)

    // Clicking importance toggle while conflict is unresolved must not send a mutation or clear conflict
    const toggleButtons = Array.from(el.querySelectorAll('button'))
    const importantBtn = toggleButtons.find(b => b.textContent?.trim() === '普通' || b.textContent?.trim() === '重要')
    expect(importantBtn).toBeTruthy()
    importantBtn!.click()
    await flushUi()
    expect(sharedStore.conflictState?.taskId).toBe(taskId)
    expect(mutateTask).toHaveBeenCalledTimes(1)

    // Closing drawer must not submit rejected local title at a newer version
    el.querySelector<HTMLButtonElement>('button[aria-label="关闭详情"]')!.click()
    await flushUi()
    expect(sharedStore.conflictState?.taskId).toBe(taskId)
    expect(mutateTask).toHaveBeenCalledTimes(1)
  })

  it('SharedTaskDetailDrawer does not rebase dirty title across unrelated save after remote update', async () => {
    const taskId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
    const baseTask: SharedTaskRecord = {
      id: taskId,
      version: 1,
      value: {
        title: 'Initial Title',
        status: 'notStarted',
        importance: 'normal',
      },
      createdByUid: 'owner-uid',
      updatedByUid: 'owner-uid',
      completedByUid: null,
      completedAt: null,
      createdAt: '2026-12-14T00:00:00.000Z',
      updatedAt: '2026-12-14T00:00:00.000Z',
      deletedAt: null,
    }
    const remoteV2: SharedTaskRecord = {
      ...baseTask,
      version: 2,
      value: {
        title: 'Remote Title',
        status: 'notStarted',
        importance: 'normal',
      },
    }
    const snap: SharedListSnapshot = {
      list: {
        id: listId,
        title: 'Baseline Chain List',
        ownerUid: 'owner-uid',
        role: 'owner',
        membershipInstanceId,
        listRevision: '1',
        updatedAt: '2026-12-14T00:00:00.000Z',
      },
      members: [],
      tasks: [baseTask],
    }

    const mutateTask = vi.fn<SharedApiClient['mutateTask']>()
      .mockResolvedValueOnce({
        task: {
          ...remoteV2,
          version: 3,
          value: {
            ...remoteV2.value!,
            importance: 'high',
          },
        },
        listRevision: '3',
      })
      .mockRejectedValueOnce(new SharedApiError(409, 'version_conflict', 'Version conflict', { task: remoteV2, listRevision: '3' }))
    const apiClient = {
      upsertProfile: vi.fn(),
      listSharedLists: vi.fn(async () => []),
      createSharedList: vi.fn(),
      renameSharedList: vi.fn(),
      deleteSharedList: vi.fn(),
      getSnapshot: vi.fn(async () => ({ status: 'ok' as const, snapshot: snap })),
      mutateTask,
      createInvite: vi.fn(),
      listInvites: vi.fn(),
      revokeInvite: vi.fn(),
      previewInvite: vi.fn(),
      joinInvite: vi.fn(),
      setAdmin: vi.fn(),
      removeMember: vi.fn(),
    } as unknown as SharedApiClient

    const pinia = createPinia()
    setActivePinia(pinia)
    const sharedStore = useSharedListsStore()
    sharedStore.configureDeps({
      apiClient,
      getAuthSnapshot: () => authState,
      getDeploymentId: () => 'dep-baseline-chain',
      isOnline: () => true,
    })
    await sharedStore.selectSharedList(listId)
    sharedStore.selectedTaskId = taskId

    const el = document.body.appendChild(document.createElement('div'))
    const app = createApp(SharedTaskDetailDrawer)
    app.use(pinia)
    app.mount(el)
    mountedApps.push({
      unmount: () => app.unmount(),
      el,
    })
    await flushUi()

    // User edits title at v1 (no blur yet)
    const titleBox = el.querySelectorAll('textarea')[0]!
    titleBox.value = 'Local Draft At V1'
    titleBox.dispatchEvent(new Event('input'))
    await nextTick()

    // Remote snapshot advances task to v2
    const nextSnaps = new Map(sharedStore.snapshotsByListId)
    nextSnaps.set(listId, {
      ...snap,
      list: { ...snap.list, listRevision: '2' },
      tasks: [remoteV2],
    })
    sharedStore.snapshotsByListId = nextSnaps
    await flushUi()

    // User clicks importance toggle -> saves v2 -> v3
    const toggleButtons = Array.from(el.querySelectorAll('button'))
    const importantBtn = toggleButtons.find(b => b.textContent?.trim() === '普通' || b.textContent?.trim() === '重要')
    expect(importantBtn).toBeTruthy()
    importantBtn!.click()
    await flushUi()
    expect(mutateTask).toHaveBeenCalledTimes(1)
    expect(mutateTask.mock.calls[0]![1].expectedVersion).toBe(2)

    // Closing drawer must submit dirty title against original baseline v1, NOT v3
    el.querySelector<HTMLButtonElement>('button[aria-label="关闭详情"]')!.click()
    await flushUi()
    expect(mutateTask).toHaveBeenCalledTimes(2)
    expect(mutateTask.mock.calls[1]![1].expectedVersion).toBe(1)
    expect(mutateTask.mock.calls[1]![1].value?.title).toBe('Local Draft At V1')
  })

  it('SharedListPane linger quick-undo restores waitingOnOthers even when tapped mid-flight', async () => {
    const listId = '11111111-1111-4111-8111-111111111111'
    const taskId = '22222222-2222-4222-8222-222222222222'
    const initialTask: SharedTaskRecord = {
      id: taskId,
      version: 1,
      value: { title: '等待验收任务', status: 'waitingOnOthers' },
      createdByUid: 'u-owner',
      updatedByUid: 'u-owner',
      completedByUid: null,
      completedAt: null,
      createdAt: '2026-12-30T00:00:00.000Z',
      updatedAt: '2026-12-30T00:00:00.000Z',
      deletedAt: null,
    }
    const snapshot: SharedListSnapshot = {
      list: {
        id: listId,
        title: 'AI 协作',
        ownerUid: 'u-owner',
        role: 'owner',
        membershipInstanceId: 'm-owner',
        listRevision: '1',
        allowCollaboratorDelete: false,
        updatedAt: '2026-12-30T00:00:00.000Z',
      },
      members: [
        {
          uid: 'u-owner',
          displayName: 'Owner',
          role: 'owner',
          active: true,
          joinedAt: '2026-12-30T00:00:00.000Z',
        },
      ],
      tasks: [initialTask],
    }

    let resolveFirst!: (val: { task: SharedTaskRecord, listRevision: string }) => void
    const mutateTask = vi.fn<SharedApiClient['mutateTask']>()
      .mockImplementationOnce(() => new Promise((resolve) => {
        resolveFirst = resolve
      }))
      .mockResolvedValueOnce({
        task: {
          ...initialTask,
          version: 3,
          value: { title: '等待验收任务', status: 'waitingOnOthers' },
        },
        listRevision: '3',
      })

    const apiClient = {
      upsertProfile: vi.fn(),
      listSharedLists: vi.fn().mockResolvedValue([
        {
          ...snapshot.list,
          activeTaskCount: 1,
          completedTaskCount: 0,
          memberCount: 1,
          membersPreview: [],
        },
      ]),
      createSharedList: vi.fn(),
      updateSharedList: vi.fn(),
      renameSharedList: vi.fn(),
      deleteSharedList: vi.fn(),
      getSnapshot: vi.fn().mockResolvedValue({ status: 'ok' as const, snapshot }),
      mutateTask,
      createInvite: vi.fn(),
      listInvites: vi.fn(),
      revokeInvite: vi.fn(),
      previewInvite: vi.fn(),
      joinInvite: vi.fn(),
      setAdmin: vi.fn(),
      removeMember: vi.fn(),
    } as unknown as SharedApiClient

    const pinia = createPinia()
    setActivePinia(pinia)
    const todoStore = useTodoStore()
    const sharedStore = useSharedListsStore()
    sharedStore.configureDeps({
      apiClient,
      getAuthSnapshot: () => ({
        status: 'authenticated',
        uid: 'u-owner',
        sessionId: 'sess-owner',
        profile: null,
        profileScopeGranted: true,
      }),
      getDeploymentId: () => 'dep-linger-undo',
      isOnline: () => true,
    })
    await sharedStore.selectSharedList(listId)
    todoStore.activeNav = { type: 'shared', listId }

    const el = document.body.appendChild(document.createElement('div'))
    const app = createApp(SharedListPane)
    app.use(pinia)
    app.mount(el)
    mountedApps.push({
      unmount: () => app.unmount(),
      el,
    })
    await flushUi()

    // Tap complete -> first mutation is in-flight, task enters lingering state.
    const row = el.querySelector(`[data-shared-task-id="${taskId}"]`)!
    const completeBtn = row.querySelector<HTMLButtonElement>('button[aria-label="将 等待验收任务 标记为已完成"]')!
    completeBtn.click()
    await flushUi()
    expect(mutateTask).toHaveBeenCalledTimes(1)
    expect(mutateTask.mock.calls[0]![1].value?.status).toBe('completed')

    // Tap again while lingering AND while first request is still in-flight -> queues undo of waitingOnOthers.
    const undoBtn = row.querySelector<HTMLButtonElement>('button[aria-label="将 等待验收任务 标记为未完成"]')!
    undoBtn.click()
    await flushUi()
    expect(mutateTask).toHaveBeenCalledTimes(1)

    // First completion resolves -> queued undo immediately restores waitingOnOthers (NOT notStarted).
    resolveFirst({
      task: {
        ...initialTask,
        version: 2,
        value: { title: '等待验收任务', status: 'completed' },
      },
      listRevision: '2',
    })
    await flushUi()
    await flushUi()
    expect(mutateTask).toHaveBeenCalledTimes(2)
    expect(mutateTask.mock.calls[1]![1].expectedVersion).toBe(2)
    expect(mutateTask.mock.calls[1]![1].value?.status).toBe('waitingOnOthers')
  })
})
