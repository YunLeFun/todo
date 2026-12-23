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
      .map(el => el.textContent?.trim() ?? '')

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
})
