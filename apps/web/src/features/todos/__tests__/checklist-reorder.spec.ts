// @vitest-environment happy-dom
import type { SharedListSnapshot, SharedTaskRecord } from '@/features/shared/types'
import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, nextTick } from 'vue'
import SharedTaskDetailDrawer from '@/features/shared/SharedTaskDetailDrawer.vue'
import { useSharedListsStore } from '@/features/shared/store'
import { createMemoryStorage, createSyncEngine, createTodoApiClient } from '@/features/sync'
import { useTodoStore } from '@/features/todos/store'
import TaskDetailDrawer from '@/features/todos/TaskDetailDrawer.vue'

async function flushUi() {
  for (let i = 0; i < 6; i++) {
    await Promise.resolve()
    await nextTick()
  }
}

function createMockDragEvent(type: string, clientY = 0) {
  const store = new Map<string, string>()
  const event = new Event(type, { bubbles: true, cancelable: true }) as DragEvent
  Object.defineProperty(event, 'clientY', { value: clientY })
  Object.defineProperty(event, 'dataTransfer', {
    value: {
      effectAllowed: 'move',
      dropEffect: 'move',
      setData: (key: string, value: string) => store.set(key, value),
      getData: (key: string) => store.get(key) ?? '',
    },
  })
  return event
}

describe('checklist step reordering UI', () => {
  let host: HTMLDivElement

  beforeEach(() => {
    setActivePinia(createPinia())
    host = document.createElement('div')
    document.body.appendChild(host)
  })

  afterEach(() => {
    host.remove()
    document.body.innerHTML = ''
    vi.restoreAllMocks()
  })

  it('reorders personal checklist steps via HTML5 drag-and-drop and ArrowUp/ArrowDown keys', async () => {
    const pinia = createPinia()
    setActivePinia(pinia)
    const activeStore = useTodoStore()
    const storage = createMemoryStorage()
    const apiClient = createTodoApiClient({
      apiOrigin: 'https://todo-api.yunle.fun',
      tokenManager: {
        getAccessToken: async () => 'unused',
      },
      fetchImpl: async () => Response.json({ records: [], cursor: '0', hasMore: false }),
    })
    const syncEngine = createSyncEngine({ storage, apiClient })
    activeStore.configureDeps({
      storage,
      syncEngine,
      getAuthSnapshot: () => ({ status: 'guest', uid: null }),
    })
    await storage.putRecords('guest', [
      {
        id: 'task-personal-reorder',
        kind: 'task',
        version: 1,
        value: {
          title: '个人步骤重排',
          status: 'notStarted',
          checklistItems: [
            { id: 'p1', displayName: '第一', isChecked: false },
            { id: 'p2', displayName: '第二', isChecked: true },
            { id: 'p3', displayName: '第三', isChecked: false },
          ],
        },
        updatedAt: new Date().toISOString(),
        deletedAt: null,
      },
    ])
    await activeStore.switchPartition(null)
    activeStore.selectedTaskId = 'task-personal-reorder'

    const mounted = createApp(TaskDetailDrawer)
    mounted.use(pinia)
    mounted.mount(host)
    await flushUi()

    const getStepNames = () => [
      ...host.querySelectorAll('[data-testid="checklist-item"]'),
    ]
      .map(el => el.querySelector<HTMLTextAreaElement>('[data-testid="checklist-step-input"]')?.value ?? el.textContent?.trim() ?? '')

    expect(getStepNames()).toEqual(['第一', '第二', '第三'])

    // Keyboard ArrowDown on first drag handle moves '第一' below '第二'
    const handles = host.querySelectorAll<HTMLButtonElement>('[data-testid="checklist-drag-handle"]')
    expect(handles.length).toBe(3)
    handles[0]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }))
    await flushUi()
    expect(activeStore.tasks.find(t => t.id === 'task-personal-reorder')?.value.checklistItems?.map(s => s.displayName))
      .toEqual(['第二', '第一', '第三'])

    // Keyboard ArrowUp on last handle moves '第三' above '第一'
    const handlesAfter = host.querySelectorAll<HTMLButtonElement>('[data-testid="checklist-drag-handle"]')
    handlesAfter[2]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true }))
    await flushUi()
    expect(activeStore.tasks.find(t => t.id === 'task-personal-reorder')?.value.checklistItems?.map(s => s.displayName))
      .toEqual(['第二', '第三', '第一'])

    // Drag '第一' (index 2) onto top half of '第二' (index 0)
    const rows = host.querySelectorAll<HTMLLIElement>('[data-testid="checklist-item"]')
    rows[0]!.getBoundingClientRect = () => ({
      top: 0,
      bottom: 40,
      left: 0,
      right: 200,
      width: 200,
      height: 40,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    })
    rows[2]!.dispatchEvent(createMockDragEvent('dragstart', 100))
    rows[0]!.dispatchEvent(createMockDragEvent('dragover', 5))
    rows[0]!.dispatchEvent(createMockDragEvent('drop', 5))
    rows[2]!.dispatchEvent(createMockDragEvent('dragend', 5))
    await flushUi()

    expect(activeStore.tasks.find(t => t.id === 'task-personal-reorder')?.value.checklistItems?.map(s => s.displayName))
      .toEqual(['第一', '第二', '第三'])

    mounted.unmount()
  })

  it('reorders shared task checklist steps via keyboard and drag-and-drop', async () => {
    const pinia = createPinia()
    setActivePinia(pinia)
    const todoStore = useTodoStore()
    const sharedStore = useSharedListsStore()
    const taskId = '11111111-1111-4111-8111-111111111111'
    const listId = '22222222-2222-4222-8222-222222222222'
    const initialTask: SharedTaskRecord = {
      id: taskId,
      version: 1,
      value: {
        title: '共享步骤重排',
        status: 'notStarted',
        checklistItems: [
          { id: 'sh1', displayName: '共享一', isChecked: false },
          { id: 'sh2', displayName: '共享二', isChecked: false },
          { id: 'sh3', displayName: '共享三', isChecked: false },
        ],
      },
      createdByUid: 'owner-uid',
      updatedByUid: 'owner-uid',
      completedByUid: null,
      completedAt: null,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      deletedAt: null,
    }
    const snapshot: SharedListSnapshot = {
      list: {
        id: listId,
        title: '协作清单',
        role: 'owner',
        ownerUid: 'owner-uid',
        membershipInstanceId: '33333333-3333-4333-8333-333333333333',
        listRevision: '1',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
      members: [
        {
          uid: 'owner-uid',
          role: 'owner',
          displayName: '我',
          active: true,
          joinedAt: '2026-01-01T00:00:00.000Z',
        },
      ],
      tasks: [initialTask],
    }

    todoStore.activeNav = { type: 'shared', listId }
    sharedStore.snapshotsByListId = new Map([
      [listId, snapshot],
    ])
    sharedStore.selectedTaskId = taskId

    const mutateSpy = vi.spyOn(sharedStore, 'mutateTask').mockImplementation(async (_lid, input) => {
      const currentSnap = sharedStore.snapshotsByListId.get(listId)!
      const updated: SharedTaskRecord = {
        ...currentSnap.tasks[0]!,
        version: input.expectedVersion + 1,
        value: input.value,
      }
      const nextSnaps = new Map(sharedStore.snapshotsByListId)
      nextSnaps.set(listId, {
        ...currentSnap,
        tasks: [updated],
      })
      sharedStore.snapshotsByListId = nextSnaps
      return updated
    })

    const mounted = createApp(SharedTaskDetailDrawer)
    mounted.use(pinia)
    mounted.mount(host)
    await flushUi()

    const handles = host.querySelectorAll<HTMLButtonElement>('[data-testid="shared-checklist-drag-handle"]')
    expect(handles.length).toBe(3)
    handles[2]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true }))
    await flushUi()

    expect(mutateSpy).toHaveBeenCalledTimes(1)
    expect(sharedStore.snapshotsByListId.get(listId)!.tasks[0]!.value?.checklistItems?.map(s => s.displayName))
      .toEqual(['共享一', '共享三', '共享二'])

    const rows = host.querySelectorAll<HTMLLIElement>('[data-testid="shared-checklist-item"]')
    rows[2]!.getBoundingClientRect = () => ({
      top: 80,
      bottom: 120,
      left: 0,
      right: 200,
      width: 200,
      height: 40,
      x: 0,
      y: 80,
      toJSON: () => ({}),
    })
    rows[0]!.dispatchEvent(createMockDragEvent('dragstart', 10))
    rows[2]!.dispatchEvent(createMockDragEvent('dragover', 115))
    rows[2]!.dispatchEvent(createMockDragEvent('drop', 115))
    rows[0]!.dispatchEvent(createMockDragEvent('dragend', 115))
    await flushUi()

    expect(mutateSpy).toHaveBeenCalledTimes(2)
    expect(sharedStore.snapshotsByListId.get(listId)!.tasks[0]!.value?.checklistItems?.map(s => s.displayName))
      .toEqual(['共享三', '共享二', '共享一'])

    // Deleting the dragged step mid-drag ignores drop without moving another step
    const midRows = host.querySelectorAll<HTMLLIElement>('[data-testid="shared-checklist-item"]')
    midRows[2]!.getBoundingClientRect = () => ({
      top: 80,
      bottom: 120,
      left: 0,
      right: 200,
      width: 200,
      height: 40,
      x: 0,
      y: 80,
      toJSON: () => ({}),
    })
    midRows[0]!.dispatchEvent(createMockDragEvent('dragstart', 10))
    const nextSnap = new Map(sharedStore.snapshotsByListId)
    const curSnap = nextSnap.get(listId)!
    nextSnap.set(listId, {
      ...curSnap,
      tasks: [
        {
          ...curSnap.tasks[0]!,
          version: curSnap.tasks[0]!.version + 1,
          value: {
            ...curSnap.tasks[0]!.value!,
            checklistItems: curSnap.tasks[0]!.value!.checklistItems!.slice(1),
          },
        },
      ],
    })
    sharedStore.snapshotsByListId = nextSnap
    await flushUi()
    midRows[2]!.dispatchEvent(createMockDragEvent('dragover', 115))
    midRows[2]!.dispatchEvent(createMockDragEvent('drop', 115))
    midRows[0]!.dispatchEvent(createMockDragEvent('dragend', 115))
    await flushUi()
    expect(mutateSpy).toHaveBeenCalledTimes(2)

    // Queued ArrowDown twice on the last two items skips the second obsolete no-op write
    const finalHandles = host.querySelectorAll<HTMLButtonElement>('[data-testid="shared-checklist-drag-handle"]')
    expect(finalHandles.length).toBe(2)
    let releaseFirst!: () => void
    mutateSpy.mockImplementationOnce(async (_lid, input) => {
      await new Promise<void>((resolve) => {
        releaseFirst = resolve
      })
      const currentSnap = sharedStore.snapshotsByListId.get(listId)!
      const updated: SharedTaskRecord = {
        ...currentSnap.tasks[0]!,
        version: input.expectedVersion + 1,
        value: input.value,
      }
      const m = new Map(sharedStore.snapshotsByListId)
      m.set(listId, {
        ...currentSnap,
        tasks: [updated],
      })
      sharedStore.snapshotsByListId = m
      return updated
    })
    finalHandles[0]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }))
    finalHandles[0]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }))
    await flushUi()
    releaseFirst()
    await flushUi()
    expect(mutateSpy).toHaveBeenCalledTimes(3)

    // Queued delete of A followed by ArrowDown on B resolves against anchor C -> [C, B, D] (not [C, D, B])
    const abcdSnap = new Map(sharedStore.snapshotsByListId)
    const abcdCur = abcdSnap.get(listId)!
    abcdSnap.set(listId, {
      ...abcdCur,
      tasks: [
        {
          ...abcdCur.tasks[0]!,
          version: 10,
          value: {
            ...abcdCur.tasks[0]!.value!,
            checklistItems: [
              { id: 'A', displayName: 'A', isChecked: false },
              { id: 'B', displayName: 'B', isChecked: false },
              { id: 'C', displayName: 'C', isChecked: false },
              { id: 'D', displayName: 'D', isChecked: false },
            ],
          },
        },
      ],
    })
    sharedStore.snapshotsByListId = abcdSnap
    await flushUi()

    let releaseDelete!: () => void
    mutateSpy.mockImplementationOnce(async (_lid, input) => {
      await new Promise<void>((resolve) => {
        releaseDelete = resolve
      })
      const currentSnap = sharedStore.snapshotsByListId.get(listId)!
      const updated: SharedTaskRecord = {
        ...currentSnap.tasks[0]!,
        version: input.expectedVersion + 1,
        value: input.value,
      }
      const m = new Map(sharedStore.snapshotsByListId)
      m.set(listId, {
        ...currentSnap,
        tasks: [updated],
      })
      sharedStore.snapshotsByListId = m
      return updated
    })
    const delBtnA = host.querySelectorAll<HTMLButtonElement>('button[aria-label="删除子步骤"]')[0]!
    const handleB = host.querySelectorAll<HTMLButtonElement>('[data-testid="shared-checklist-drag-handle"]')[1]!
    delBtnA.click()
    handleB.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }))
    await flushUi()
    releaseDelete()
    await flushUi()
    expect(sharedStore.snapshotsByListId.get(listId)!.tasks[0]!.value?.checklistItems?.map(s => s.id))
      .toEqual(['C', 'B', 'D'])

    mounted.unmount()
  })

  it('keeps whitespace-distinct and numeric personal checklist IDs distinct without throwing', async () => {
    const pinia = createPinia()
    setActivePinia(pinia)
    const activeStore = useTodoStore()
    const storage = createMemoryStorage()
    const apiClient = createTodoApiClient({
      apiOrigin: 'https://todo-api.yunle.fun',
      tokenManager: {
        getAccessToken: async () => 'unused',
      },
      fetchImpl: async () => Response.json({ records: [], cursor: '0', hasMore: false }),
    })
    const syncEngine = createSyncEngine({ storage, apiClient })
    activeStore.configureDeps({
      storage,
      syncEngine,
      getAuthSnapshot: () => ({ status: 'guest', uid: null }),
    })
    await storage.putRecords('guest', [
      {
        id: 'task-raw-ids',
        kind: 'task',
        version: 1,
        value: {
          title: '特殊ID步骤',
          status: 'notStarted',
          checklistItems: [
            { id: 'dupid', displayName: '无空格', isChecked: false },
            { id: ' dupid ', displayName: '带空格', isChecked: false },
            { id: 42 as unknown as string, displayName: '数字ID', isChecked: false },
          ],
        },
        updatedAt: new Date().toISOString(),
        deletedAt: null,
      },
    ])
    await activeStore.switchPartition(null)
    activeStore.selectedTaskId = 'task-raw-ids'

    const mounted = createApp(TaskDetailDrawer)
    mounted.use(pinia)
    mounted.mount(host)
    await flushUi()

    const handles = host.querySelectorAll<HTMLButtonElement>('[data-testid="checklist-drag-handle"]')
    expect(handles.length).toBe(3)
    handles[1]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true }))
    await flushUi()
    expect(activeStore.tasks.find(t => t.id === 'task-raw-ids')?.value.checklistItems?.map(s => s.displayName))
      .toEqual(['带空格', '无空格', '数字ID'])

    mounted.unmount()
  })

  it('supports inline editing for personal and shared checklist steps with Enter commit and Escape revert', async () => {
    const pinia = createPinia()
    setActivePinia(pinia)
    const activeStore = useTodoStore()
    const storage = createMemoryStorage()
    const apiClient = createTodoApiClient({
      apiOrigin: 'https://todo-api.yunle.fun',
      tokenManager: {
        getAccessToken: async () => 'unused',
      },
      fetchImpl: async () => Response.json({ records: [], cursor: '0', hasMore: false }),
    })
    const syncEngine = createSyncEngine({ storage, apiClient })
    activeStore.configureDeps({
      storage,
      syncEngine,
      getAuthSnapshot: () => ({ status: 'guest', uid: null }),
    })
    await storage.putRecords('guest', [
      {
        id: 'task-inline-rename',
        kind: 'task',
        version: 1,
        value: {
          title: '行内编辑步骤',
          status: 'notStarted',
          checklistItems: [
            { id: 's1', displayName: '原标题', isChecked: true },
          ],
        },
        updatedAt: new Date().toISOString(),
        deletedAt: null,
      },
    ])
    await activeStore.switchPartition(null)
    activeStore.selectedTaskId = 'task-inline-rename'

    const personalMount = createApp(TaskDetailDrawer)
    personalMount.use(pinia)
    personalMount.mount(host)
    await flushUi()

    const input = host.querySelector<HTMLTextAreaElement>('[data-testid="checklist-step-input"]')!
    expect(input.value).toBe('原标题')
    input.focus()
    input.value = '放弃修改'
    input.dispatchEvent(new Event('input'))
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    await flushUi()
    expect(input.value).toBe('原标题')
    expect(activeStore.tasks.find(t => t.id === 'task-inline-rename')?.value.checklistItems?.[0].displayName).toBe('原标题')

    input.focus()
    input.value = '  已修改  '
    input.dispatchEvent(new Event('input'))
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    await flushUi()
    expect(activeStore.tasks.find(t => t.id === 'task-inline-rename')?.value.checklistItems?.[0]).toEqual({
      id: 's1',
      displayName: '已修改',
      isChecked: true,
    })
    personalMount.unmount()

    const sharedPinia = createPinia()
    setActivePinia(sharedPinia)
    const sharedStore = useSharedListsStore()
    const listId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const sharedTaskId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    const sharedTask: SharedTaskRecord = {
      id: sharedTaskId,
      version: 1,
      value: {
        title: '共享步骤编辑',
        status: 'notStarted',
        checklistItems: [
          { id: 'sh1', displayName: '共享原名', isChecked: true },
        ],
      },
      createdByUid: 'u1',
      updatedByUid: 'u1',
      completedByUid: null,
      completedAt: null,
      createdAt: '2026-12-30T00:00:00Z',
      updatedAt: '2026-12-30T00:00:00Z',
      deletedAt: null,
    }
    const snapshot: SharedListSnapshot = {
      list: {
        id: listId,
        title: '共享清单',
        ownerUid: 'u1',
        role: 'owner',
        membershipInstanceId: 'm1',
        listRevision: '1',
        allowCollaboratorDelete: false,
        updatedAt: '2026-12-30T00:00:00Z',
      },
      members: [
        {
          uid: 'u1',
          displayName: 'Owner',
          role: 'owner',
          active: true,
          joinedAt: '2026-12-30T00:00:00Z',
        },
      ],
      tasks: [sharedTask],
    }
    const mutateTask = vi.fn().mockImplementation(async (_lid: string, payload: { expectedVersion: number, value: SharedTaskRecord['value'] }) => ({
      task: { ...sharedTask, version: payload.expectedVersion + 1, value: payload.value },
      listRevision: '2',
    }))
    sharedStore.configureDeps({
      apiClient: {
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
        renameSharedListTag: vi.fn(),
        renameSharedList: vi.fn(),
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
      },
      getAuthSnapshot: () => ({
        status: 'authenticated',
        uid: 'u1',
        sessionId: 's1',
        profile: null,
        profileScopeGranted: true,
      }),
      getDeploymentId: () => 'dep-step-rename',
      isOnline: () => true,
    })
    await sharedStore.selectSharedList(listId)
    sharedStore.selectedTaskId = sharedTaskId

    const sharedHost = document.createElement('div')
    document.body.appendChild(sharedHost)
    const sharedMount = createApp(SharedTaskDetailDrawer)
    sharedMount.use(sharedPinia)
    sharedMount.mount(sharedHost)
    await flushUi()

    const sharedInput = sharedHost.querySelector<HTMLTextAreaElement>('[data-testid="shared-checklist-step-input"]')!
    sharedInput.focus()
    sharedInput.value = '共享新名'
    sharedInput.dispatchEvent(new Event('input'))
    sharedInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    await flushUi()
    expect(mutateTask).toHaveBeenCalledTimes(1)
    expect(mutateTask.mock.calls[0]![1].value.checklistItems).toEqual([
      { id: 'sh1', displayName: '共享新名', isChecked: true },
    ])
    sharedMount.unmount()
  })

  it('handles personal task switch, remote deletion, duplicate Enter, IME, and length validation', async () => {
    const pinia = createPinia()
    setActivePinia(pinia)
    const activeStore = useTodoStore()
    const storage = createMemoryStorage()
    const apiClient = createTodoApiClient({
      apiOrigin: 'https://todo-api.yunle.fun',
      tokenManager: {
        getAccessToken: async () => 'unused',
      },
      fetchImpl: async () => Response.json({ records: [], cursor: '0', hasMore: false }),
    })
    const syncEngine = createSyncEngine({ storage, apiClient })
    activeStore.configureDeps({
      storage,
      syncEngine,
      getAuthSnapshot: () => ({ status: 'guest', uid: null }),
    })
    await storage.putRecords('guest', [
      {
        id: 'task-a',
        kind: 'task',
        version: 1,
        value: {
          title: '任务 A',
          status: 'notStarted',
          checklistItems: [
            { displayName: 'same', isChecked: false },
            { displayName: 'same', isChecked: false },
          ],
        },
        updatedAt: new Date().toISOString(),
        deletedAt: null,
      },
      {
        id: 'task-b',
        kind: 'task',
        version: 1,
        value: {
          title: '任务 B',
          status: 'notStarted',
          checklistItems: [
            { id: 'b1', displayName: 'B原步骤', isChecked: false },
          ],
        },
        updatedAt: new Date().toISOString(),
        deletedAt: null,
      },
    ])
    await activeStore.switchPartition(null)
    activeStore.selectedTaskId = 'task-a'

    const mounted = createApp(TaskDetailDrawer)
    mounted.use(pinia)
    mounted.mount(host)
    await flushUi()

    // 1. IME composition: Enter and Escape (isComposing / keyCode 229) neither commit nor blur
    const inputsA = host.querySelectorAll<HTMLTextAreaElement>('[data-testid="checklist-step-input"]')
    inputsA[0]!.focus()
    inputsA[0]!.value = '拼音中'
    inputsA[0]!.dispatchEvent(new Event('input'))
    inputsA[0]!.dispatchEvent(new KeyboardEvent('keydown', {
      key: 'Enter',
      isComposing: true,
      bubbles: true,
      cancelable: true,
    }))
    inputsA[0]!.dispatchEvent(new KeyboardEvent('keydown', {
      key: 'Escape',
      isComposing: true,
      bubbles: true,
      cancelable: true,
    }))
    const legacyEnter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
    Object.defineProperty(legacyEnter, 'keyCode', { value: 229 })
    inputsA[0]!.dispatchEvent(legacyEnter)
    await flushUi()
    expect(document.activeElement).toBe(inputsA[0])
    expect(activeStore.tasks.find(t => t.id === 'task-a')?.value.checklistItems?.map(s => s.displayName)).toEqual(['same', 'same'])

    // 2. Enter commits once on duplicate ID-less steps (only first renamed)
    inputsA[0]!.value = 'only-first'
    inputsA[0]!.dispatchEvent(new Event('input'))
    inputsA[0]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    await flushUi()
    expect(activeStore.tasks.find(t => t.id === 'task-a')?.value.checklistItems?.map(s => s.displayName)).toEqual(['only-first', 'same'])

    // 3. Length > 512 code points rejected with alert, no silent truncation
    const inputsAfterEnter = host.querySelectorAll<HTMLTextAreaElement>('[data-testid="checklist-step-input"]')
    inputsAfterEnter[1]!.focus()
    inputsAfterEnter[1]!.value = '😀'.repeat(513)
    inputsAfterEnter[1]!.dispatchEvent(new Event('input'))
    inputsAfterEnter[1]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    await flushUi()
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('512')
    expect(inputsAfterEnter[1]!.value).toBe('😀'.repeat(513))
    expect(activeStore.tasks.find(t => t.id === 'task-a')?.value.checklistItems?.[1].displayName).toBe('same')

    // Valid 512 emoji draft survives task switch A -> B without mutating B
    inputsAfterEnter[1]!.value = '😀'.repeat(512)
    inputsAfterEnter[1]!.dispatchEvent(new Event('input'))
    activeStore.selectedTaskId = 'task-b'
    await flushUi()
    expect(activeStore.tasks.find(t => t.id === 'task-a')?.value.checklistItems?.[1].displayName).toBe('😀'.repeat(512))
    expect(activeStore.tasks.find(t => t.id === 'task-b')?.value.checklistItems?.[0].displayName).toBe('B原步骤')

    // 4. Remote removal of focused step throws no error; failed save reverts draft
    const inputB = host.querySelector<HTMLTextAreaElement>('[data-testid="checklist-step-input"]')!
    inputB.focus()
    inputB.value = '会被删除'
    inputB.dispatchEvent(new Event('input'))
    const taskB = activeStore.tasks.find(t => t.id === 'task-b')!
    await storage.putRecords('guest', [
      {
        ...taskB,
        kind: 'task',
        deletedAt: null,
        version: 2,
        value: { ...taskB.value, checklistItems: [] },
      },
    ])
    await activeStore.switchPartition(null)
    await flushUi()
    expect(activeStore.tasks.find(t => t.id === 'task-b')?.value.checklistItems).toEqual([])

    mounted.unmount()

    // 5. Failed personal save reverts draft
    activeStore.selectedTaskId = 'task-a'
    const mountedFail = createApp(TaskDetailDrawer)
    mountedFail.use(pinia)
    mountedFail.mount(host)
    await flushUi()
    vi.spyOn(activeStore, 'renameChecklistItem').mockResolvedValueOnce(false)
    const inputFail = host.querySelector<HTMLTextAreaElement>('[data-testid="checklist-step-input"]')!
    inputFail.focus()
    inputFail.value = '保存失败名'
    inputFail.dispatchEvent(new Event('input'))
    inputFail.blur()
    await flushUi()
    expect(inputFail.value).toBe('only-first')
    mountedFail.unmount()
  })

  it('protects shared checklist editing against untouched overwrite, stale versions, failures, and delayed A->B->A acks', async () => {
    const pinia = createPinia()
    setActivePinia(pinia)
    const sharedStore = useSharedListsStore()
    const listId = 'aaaaaaaa-aaaa-4aaa-8aaa-111111111111'
    const taskId = 'bbbbbbbb-bbbb-4bbb-8bbb-111111111111'
    const baseTask: SharedTaskRecord = {
      id: taskId,
      version: 1,
      value: {
        title: '共享并发',
        status: 'notStarted',
        checklistItems: [
          { id: 'st1', displayName: 'A', isChecked: false },
        ],
      },
      createdByUid: 'u1',
      updatedByUid: 'u1',
      completedByUid: null,
      completedAt: null,
      createdAt: '2026-12-30T00:00:00Z',
      updatedAt: '2026-12-30T00:00:00Z',
      deletedAt: null,
    }
    const baseSnapshot: SharedListSnapshot = {
      list: {
        id: listId,
        title: '协作',
        ownerUid: 'u1',
        role: 'owner',
        membershipInstanceId: 'm1',
        listRevision: '1',
        allowCollaboratorDelete: false,
        updatedAt: '2026-12-30T00:00:00Z',
      },
      members: [
        {
          uid: 'u1',
          displayName: 'Owner',
          role: 'owner',
          active: true,
          joinedAt: '2026-12-30T00:00:00Z',
        },
      ],
      tasks: [baseTask],
    }
    const mutateTask = vi.fn()
    sharedStore.configureDeps({
      apiClient: {
        upsertProfile: vi.fn(),
        listSharedLists: vi.fn().mockResolvedValue([
          {
            ...baseSnapshot.list,
            activeTaskCount: 1,
            completedTaskCount: 0,
            memberCount: 1,
            membersPreview: [],
          },
        ]),
        createSharedList: vi.fn(),
        updateSharedList: vi.fn(),
        renameSharedListTag: vi.fn(),
        renameSharedList: vi.fn(),
        deleteSharedList: vi.fn(),
        getSnapshot: vi.fn().mockResolvedValue({ status: 'ok', snapshot: baseSnapshot }),
        mutateTask,
        createInvite: vi.fn(),
        listInvites: vi.fn(),
        revokeInvite: vi.fn(),
        previewInvite: vi.fn(),
        joinInvite: vi.fn(),
        setAdmin: vi.fn(),
        removeMember: vi.fn(),
      },
      getAuthSnapshot: () => ({
        status: 'authenticated',
        uid: 'u1',
        sessionId: 's1',
        profile: null,
        profileScopeGranted: true,
      }),
      getDeploymentId: () => 'dep-shared-concurrency',
      isOnline: () => true,
    })
    await sharedStore.selectSharedList(listId)
    sharedStore.selectedTaskId = taskId

    const mounted = createApp(SharedTaskDetailDrawer)
    mounted.use(pinia)
    mounted.mount(host)
    await flushUi()

    // 1. Untouched focused row receives collaborator v2 rename -> adopts v2 and blur sends 0 mutations
    const input = host.querySelector<HTMLTextAreaElement>('[data-testid="shared-checklist-step-input"]')!
    input.focus()
    const pushSnap = (version: number, name: string) => {
      const m = new Map(sharedStore.snapshotsByListId)
      const snap = m.get(listId)!
      m.set(listId, {
        ...snap,
        tasks: [
          {
            ...snap.tasks[0]!,
            version,
            value: {
              ...snap.tasks[0]!.value!,
              checklistItems: [
                { id: 'st1', displayName: name, isChecked: false },
              ],
            },
          },
        ],
      })
      sharedStore.snapshotsByListId = m
    }
    pushSnap(2, 'collab')
    await flushUi()
    expect(input.value).toBe('collab')
    input.blur()
    await flushUi()
    expect(mutateTask).not.toHaveBeenCalled()

    // 2. Actively edited row on v2 receiving collaborator v3 submits expectedVersion: 2
    input.focus()
    input.value = 'mine'
    input.dispatchEvent(new Event('input'))
    pushSnap(3, 'collab-v3')
    await flushUi()
    expect(input.value).toBe('mine')
    mutateTask.mockResolvedValueOnce({
      task: {
        ...baseTask,
        version: 4,
        value: {
          ...baseTask.value!,
          checklistItems: [
            { id: 'st1', displayName: 'mine', isChecked: false },
          ],
        },
      },
      listRevision: '4',
    })
    input.blur()
    await flushUi()
    expect(mutateTask).toHaveBeenCalledTimes(1)
    expect(mutateTask.mock.calls[0]![1].expectedVersion).toBe(2)

    // 3. Delayed A -> B -> A ack submits A after B
    pushSnap(4, 'A')
    await flushUi()
    let resolveB!: (v: unknown) => void
    let resolveA!: (v: unknown) => void
    mutateTask
      .mockImplementationOnce(() => new Promise((res) => { resolveB = res }))
      .mockImplementationOnce(() => new Promise((res) => { resolveA = res }))

    input.focus()
    input.value = 'B'
    input.dispatchEvent(new Event('input'))
    input.blur()
    await flushUi()

    input.focus()
    input.value = 'A'
    input.dispatchEvent(new Event('input'))
    input.blur()
    await flushUi()

    expect(mutateTask).toHaveBeenCalledTimes(2)
    pushSnap(5, 'B')
    resolveB({
      task: {
        ...baseTask,
        version: 5,
        value: {
          ...baseTask.value!,
          checklistItems: [
            { id: 'st1', displayName: 'B', isChecked: false },
          ],
        },
      },
      listRevision: '5',
    })
    await flushUi()
    expect(mutateTask).toHaveBeenCalledTimes(3)
    resolveA({
      task: {
        ...baseTask,
        version: 6,
        value: {
          ...baseTask.value!,
          checklistItems: [
            { id: 'st1', displayName: 'A', isChecked: false },
          ],
        },
      },
      listRevision: '6',
    })
    await flushUi()
    pushSnap(6, 'A')
    await flushUi()
    expect(input.value).toBe('A')
    expect(mutateTask.mock.calls[2]![1].value.checklistItems[0].displayName).toBe('A')

    // 4. Failed shared save reverts draft
    mutateTask.mockRejectedValueOnce(new Error('network'))
    input.focus()
    input.value = 'broken'
    input.dispatchEvent(new Event('input'))
    input.blur()
    await flushUi()
    expect(input.value).toBe('A')

    // 5. Conflict "采用最新版本" resets editor text to latest server value (S1)
    sharedStore.conflictState = {
      listId,
      taskId,
      serverTask: {
        ...baseTask,
        version: 7,
        value: {
          ...baseTask.value!,
          checklistItems: [
            { id: 'st1', displayName: 'server-latest', isChecked: false },
          ],
        },
      },
      draftValue: {
        ...baseTask.value!,
        checklistItems: [
          { id: 'st1', displayName: 'local-conflict', isChecked: false },
        ],
      },
      isDeletedOnServer: false,
    }
    input.focus()
    input.value = 'local-conflict'
    input.dispatchEvent(new Event('input'))
    await flushUi()
    pushSnap(7, 'server-latest')
    await flushUi()
    const useLatestBtn = [
      ...host.querySelectorAll('button'),
    ].find(b => b.textContent?.includes('采用最新版本'))!
    useLatestBtn.click()
    await flushUi()
    expect(input.value).toBe('server-latest')

    // 6. Task switch A -> B preserves A's edit-start expectedVersion even after collaborator v8 update (M2)
    const taskB: SharedTaskRecord = {
      ...baseTask,
      id: 'bbbbbbbb-bbbb-4bbb-8bbb-222222222222',
      version: 1,
      value: {
        title: '共享 B',
        status: 'notStarted',
        checklistItems: [
          { id: 'stb1', displayName: 'B原名', isChecked: false },
        ],
      },
    }
    const snapWithB = new Map(sharedStore.snapshotsByListId)
    const curSnapWithB = snapWithB.get(listId)!
    snapWithB.set(listId, {
      ...curSnapWithB,
      tasks: [curSnapWithB.tasks[0]!, taskB],
    })
    sharedStore.snapshotsByListId = snapWithB
    await flushUi()

    input.focus()
    input.value = 'A-edited-on-v7'
    input.dispatchEvent(new Event('input'))
    const snapCollab = new Map(sharedStore.snapshotsByListId)
    const curCollab = snapCollab.get(listId)!
    snapCollab.set(listId, {
      ...curCollab,
      tasks: [
        {
          ...curCollab.tasks[0]!,
          version: 8,
          value: {
            ...curCollab.tasks[0]!.value!,
            checklistItems: [
              { id: 'st1', displayName: 'collab-v8', isChecked: false },
            ],
          },
        },
        taskB,
      ],
    })
    sharedStore.snapshotsByListId = snapCollab
    await flushUi()
    mutateTask.mockClear()
    mutateTask.mockResolvedValueOnce({
      task: {
        ...baseTask,
        version: 9,
        value: {
          ...baseTask.value!,
          checklistItems: [
            { id: 'st1', displayName: 'A-edited-on-v7', isChecked: false },
          ],
        },
      },
      listRevision: '9',
    })
    sharedStore.selectedTaskId = taskB.id
    await flushUi()
    expect(mutateTask).toHaveBeenCalledTimes(1)
    expect(mutateTask.mock.calls[0]![1].taskId).toBe(taskId)
    expect(mutateTask.mock.calls[0]![1].expectedVersion).toBe(7)

    // 7. Right-click unfocused step row opens context menu; focused textarea preserves native menu (S5)
    const rowB = host.querySelector<HTMLLIElement>('[data-testid="shared-checklist-item"]')!
    rowB.dispatchEvent(new MouseEvent('contextmenu', {
      bubbles: true,
      cancelable: true,
      clientX: 12,
      clientY: 34,
    }))
    await flushUi()
    expect(document.body.querySelector('[data-testid="checklist-context-menu"]')).not.toBeNull()
    const inputB = host.querySelector<HTMLTextAreaElement>('[data-testid="shared-checklist-step-input"]')!
    inputB.focus()
    await flushUi()
    const nativeMenuEvent = new MouseEvent('contextmenu', {
      bubbles: true,
      cancelable: true,
      clientX: 12,
      clientY: 34,
    })
    inputB.dispatchEvent(nativeMenuEvent)
    await flushUi()
    expect(nativeMenuEvent.defaultPrevented).toBe(false)
    expect(document.body.querySelector('[data-testid="checklist-context-menu"]')).toBeNull()

    mounted.unmount()
  })

  it('keeps focus on IME Escape with workspace keydown listener and avoids ID-less double-rename mismatch', async () => {
    const pinia = createPinia()
    setActivePinia(pinia)
    const activeStore = useTodoStore()
    const storage = createMemoryStorage()
    const apiClient = createTodoApiClient({
      apiOrigin: 'https://todo-api.yunle.fun',
      tokenManager: {
        getAccessToken: async () => 'unused',
      },
      fetchImpl: async () => Response.json({ records: [], cursor: '0', hasMore: false }),
    })
    const syncEngine = createSyncEngine({ storage, apiClient })
    activeStore.configureDeps({
      storage,
      syncEngine,
      getAuthSnapshot: () => ({ status: 'guest', uid: null }),
    })
    await storage.putRecords('guest', [
      {
        id: 'task-idless-seq',
        kind: 'task',
        version: 1,
        value: {
          title: '无 ID 连续改名',
          status: 'notStarted',
          checklistItems: [
            { displayName: 'same', isChecked: false },
            { displayName: 'same', isChecked: false },
          ],
        },
        updatedAt: new Date().toISOString(),
        deletedAt: null,
      },
    ])
    await activeStore.switchPartition(null)
    activeStore.selectedTaskId = 'task-idless-seq'

    const workspaceEscapeListener = (event: KeyboardEvent) => {
      if (event.defaultPrevented)
        return
      if (event.isComposing || event.keyCode === 229)
        return
      if (event.key === 'Escape' && event.target instanceof HTMLElement)
        event.target.blur()
    }
    window.addEventListener('keydown', workspaceEscapeListener)

    const mounted = createApp(TaskDetailDrawer)
    mounted.use(pinia)
    mounted.mount(host)
    await flushUi()

    try {
      const inputs = host.querySelectorAll<HTMLTextAreaElement>('[data-testid="checklist-step-input"]')
      inputs[0]!.focus()
      inputs[0]!.value = '输入法候选'
      inputs[0]!.dispatchEvent(new Event('input'))
      inputs[0]!.dispatchEvent(new KeyboardEvent('keydown', {
        key: 'Escape',
        isComposing: true,
        bubbles: true,
        cancelable: true,
      }))
      await flushUi()
      expect(document.activeElement).toBe(inputs[0])

      // Sequential rename same -> B -> C + immediate toggle on step 0 affects only step 0 (M3)
      inputs[0]!.value = 'B'
      inputs[0]!.dispatchEvent(new Event('input'))
      inputs[0]!.blur()
      inputs[0]!.focus()
      inputs[0]!.value = 'C'
      inputs[0]!.dispatchEvent(new Event('input'))
      inputs[0]!.blur()
      const toggleFirst = host.querySelector<HTMLButtonElement>('[data-testid="checklist-item"] button[role="checkbox"]')!
      toggleFirst.click()
      await flushUi()
      await new Promise(r => setTimeout(r, 20))
      await flushUi()
      expect(activeStore.tasks.find(t => t.id === 'task-idless-seq')?.value.checklistItems).toEqual([
        { displayName: 'C', isChecked: true },
        { displayName: 'same', isChecked: false },
      ])
    }
    finally {
      window.removeEventListener('keydown', workspaceEscapeListener)
      mounted.unmount()
    }
  })
})
