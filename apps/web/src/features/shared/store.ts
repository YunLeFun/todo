import type { SharedApiClient } from './api-client'
import type {
  SharedInviteMeta,
  SharedInvitePreview,
  SharedListSnapshot,
  SharedListSnapshotHeader,
  SharedListSummary,
  SharedMemberView,
  SharedMutationConflictState,
  SharedTaskRecord,
  SharedTaskValue,
} from './types'
import type { TagFilter, TaskViewMode } from '@/features/sync'
import { defineStore } from 'pinia'
import { computed, ref, shallowRef, watch } from 'vue'
import { getDeploymentId, getTodoConfig } from '@/config/env'
import { sharedTokenManager } from '@/features/auth'
import { playCompletionSound, unlockCompletionSound } from '@/features/completion-sound'
import { extractTagCounts, matchesTagSearch, normalizeGroupTags, readTaskValueTags, tagLookupKey } from '@/features/sync'
import { useTodoStore } from '@/features/todos/store'
import { useToast } from '@/features/todos/use-toast'
import { sortActiveTasks, useTaskViewPreferences } from '../todos/task-view'
import { createSharedApiClient, SharedApiError } from './api-client'

export interface SharedStoreDeps {
  apiClient?: SharedApiClient
  getAuthSnapshot?: () => ReturnType<typeof sharedTokenManager.getSnapshot>
  getDeploymentId?: () => string
  isOnline?: () => boolean
}

function buildScopeKey(deploymentId: string, uid: string | null, sessionId: string | null): string | null {
  if (!uid || !sessionId)
    return null
  return `${deploymentId}:${uid}:${sessionId}`
}

function parseRevisionBigInt(rev: string | null | undefined): bigint {
  if (!rev || !/^\d+$/.test(rev.trim()))
    return 0n
  try {
    return BigInt(rev.trim())
  }
  catch {
    return 0n
  }
}

export function canDeleteSharedTask(
  list: Pick<SharedListSummary | SharedListSnapshotHeader, 'role' | 'isAdmin' | 'allowCollaboratorDelete'> | null | undefined,
  task: Pick<SharedTaskRecord, 'createdByUid'> | null | undefined,
  currentUid: string | null | undefined,
): boolean {
  if (!list || !task)
    return false
  if (list.role === 'owner' || list.isAdmin || Boolean(list.allowCollaboratorDelete))
    return true
  return Boolean(currentUid && task.createdByUid === currentUid)
}

export const useSharedListsStore = defineStore('shared-lists', () => {
  let deps: SharedStoreDeps = {}
  const todoStore = useTodoStore()
  const { showToast } = useToast()

  let defaultClient: SharedApiClient | null = null
  function getClient(): SharedApiClient {
    if (deps.apiClient)
      return deps.apiClient
    if (!defaultClient) {
      const config = getTodoConfig()
      defaultClient = createSharedApiClient({
        apiOrigin: config.apiOrigin,
        tokenManager: sharedTokenManager,
      })
    }
    return defaultClient
  }

  function getAuth() {
    return deps.getAuthSnapshot
      ? deps.getAuthSnapshot()
      : sharedTokenManager.getSnapshot()
  }

  function currentScope(): { key: string, uid: string, sessionId: string, viewScope: string } | null {
    const auth = getAuth()
    if (auth.status !== 'authenticated' || !auth.uid || !auth.sessionId)
      return null
    const deploymentId = deps.getDeploymentId
      ? deps.getDeploymentId()
      : getDeploymentId(getTodoConfig())
    const key = buildScopeKey(deploymentId, auth.uid, auth.sessionId)
    if (!key)
      return null
    return {
      key,
      uid: auth.uid,
      sessionId: auth.sessionId,
      viewScope: JSON.stringify([deploymentId, auth.uid]),
    }
  }

  function checkOnline(): boolean {
    if (deps.isOnline)
      return deps.isOnline()
    return typeof navigator === 'undefined' || navigator.onLine !== false
  }

  const boundScopeKey = ref<string | null>(null)
  const boundViewScope = ref<string | null>(null)
  const lists = shallowRef<SharedListSummary[]>([])
  const snapshotsByListId = shallowRef<Map<string, SharedListSnapshot>>(new Map())
  const snapshotRevisionByListId = shallowRef<Map<string, string>>(new Map())
  const invitesByListId = shallowRef<Map<string, SharedInviteMeta[]>>(new Map())
  const selectedTaskId = ref<string | null>(null)
  const pendingSelectListId = shallowRef<string | null>(null)
  const loadingInventory = ref(false)
  const loadingListId = ref<string | null>(null)
  const conflictState = shallowRef<SharedMutationConflictState | null>(null)
  const searchQuery = ref('')
  const tagFilter = ref<TagFilter>({ kind: 'all' })
  const selectedTag = computed<string | null>({
    get: () => (tagFilter.value.kind === 'tag'
      ? tagFilter.value.tag
      : null),
    set: (val) => {
      const clean = val?.trim() ?? ''
      tagFilter.value = clean
        ? { kind: 'tag', tag: clean }
        : { kind: 'all' }
    },
  })
  let syncedProfileKey: string | null = null
  let inventoryMutationEpoch = 0
  let inventoryRequestSeq = 0
  let appliedInventorySeq = 0
  const listEpochById = new Map<string, number>()
  const snapshotRequestSeqByListId = new Map<string, number>()
  const appliedSnapshotSeqByListId = new Map<string, number>()
  const appliedMutationRevisionByListId = new Map<string, string>()
  const playedCompletionKeys = new Set<string>()

  function maxRevision(a: string | null | undefined, b: string | null | undefined): string | null {
    if (!a)
      return b ?? null
    if (!b)
      return a
    return parseRevisionBigInt(a) >= parseRevisionBigInt(b)
      ? a
      : b
  }

  function getListEpoch(listId: string): number {
    return listEpochById.get(listId) ?? 0
  }

  function bumpInventoryEpoch(listId?: string) {
    inventoryMutationEpoch += 1
    if (listId)
      listEpochById.set(listId, getListEpoch(listId) + 1)
  }

  function configureDeps(custom: SharedStoreDeps) {
    deps = custom
    if (custom.apiClient)
      defaultClient = custom.apiClient
  }

  function clearAll(options: { clearPendingSelect?: boolean } = {}) {
    boundScopeKey.value = null
    boundViewScope.value = null
    lists.value = []
    snapshotsByListId.value = new Map()
    snapshotRevisionByListId.value = new Map()
    invitesByListId.value = new Map()
    selectedTaskId.value = null
    tagFilter.value = { kind: 'all' }
    if (options.clearPendingSelect)
      pendingSelectListId.value = null
    loadingInventory.value = false
    loadingListId.value = null
    conflictState.value = null
    syncedProfileKey = null
    inventoryMutationEpoch += 1
    listEpochById.clear()
    snapshotRequestSeqByListId.clear()
    appliedSnapshotSeqByListId.clear()
    appliedMutationRevisionByListId.clear()
    playedCompletionKeys.clear()
  }

  function currentSessionScope(): { key: string, uid: string, sessionId: string } | null {
    return currentScope()
  }

  function ensureScopeMatches(): { key: string, uid: string, sessionId: string } | null {
    const scope = currentScope()
    if (!scope) {
      clearAll({ clearPendingSelect: true })
      return null
    }
    if (boundScopeKey.value && boundScopeKey.value !== scope.key)
      clearAll({ clearPendingSelect: true })
    boundScopeKey.value = scope.key
    boundViewScope.value = scope.viewScope
    return scope
  }

  const activeSharedListId = computed(() => (
    todoStore.activeNav.type === 'shared'
      ? todoStore.activeNav.listId
      : null
  ))

  watch(
    [activeSharedListId, boundScopeKey],
    () => {
      tagFilter.value = { kind: 'all' }
      selectedTaskId.value = null
      conflictState.value = null
    },
    { flush: 'sync' },
  )

  const activeListSummary = computed(() => {
    const id = activeSharedListId.value
    if (!id)
      return null
    return lists.value.find(item => item.id === id) ?? null
  })

  const activeSnapshot = computed(() => {
    const id = activeSharedListId.value
    if (!id)
      return null
    return snapshotsByListId.value.get(id) ?? null
  })

  function matchesSharedTaskSearch(task: SharedTaskRecord, q: string): boolean {
    if (!task.value)
      return false
    if (!q)
      return true
    const titleHit = task.value.title.toLowerCase().includes(q)
    const noteHit = (task.value.body?.content ?? '').toLowerCase().includes(q)
    const stepHit = Boolean(task.value.checklistItems?.some(s => s.displayName.toLowerCase().includes(q)))
    const tagHit = matchesTagSearch(readTaskValueTags(task.value as { tags?: unknown, categories?: unknown }), q)
    return titleHit || noteHit || stepHit || tagHit
  }

  function matchesSelectedSharedTag(task: SharedTaskRecord): boolean {
    const filter = tagFilter.value
    const taskTags = readTaskValueTags(task.value as { tags?: unknown, categories?: unknown })
    if (filter.kind === 'all')
      return true
    if (filter.kind === 'uncategorized')
      return taskTags.length === 0
    const tagKey = tagLookupKey(filter.tag)
    if (!tagKey)
      return true
    return taskTags.some(tag => tagLookupKey(tag) === tagKey)
  }

  const currentListTags = computed(() => {
    const snap = activeSnapshot.value
    if (!snap)
      return []
    const q = searchQuery.value.trim().toLowerCase()
    const matchingTasks = snap.tasks.filter(task => !task.deletedAt && task.value && matchesSharedTaskSearch(task, q))
    return extractTagCounts(matchingTasks.map(task => task.value!))
  })

  const uncategorizedCount = computed(() => {
    const snap = activeSnapshot.value
    if (!snap)
      return 0
    const q = searchQuery.value.trim().toLowerCase()
    return snap.tasks.filter((task) => {
      if (task.deletedAt || !task.value || task.value.status === 'completed')
        return false
      if (!matchesSharedTaskSearch(task, q))
        return false
      return readTaskValueTags(task.value as { tags?: unknown, categories?: unknown }).length === 0
    }).length
  })

  const currentGroupTags = computed(() => {
    const raw = activeSnapshot.value?.list.groupTags ?? activeListSummary.value?.groupTags ?? []
    return normalizeGroupTags(raw)
  })

  const { sortMode, ignoreOrganizing, currentViewMode, getViewMode: getListViewMode, setViewMode: setCurrentViewMode } = useTaskViewPreferences(
    () => boundViewScope.value ?? currentScope()?.viewScope ?? '',
    () => activeSharedListId.value ?? '',
    true,
  )

  function setListViewMode(listId: string, mode: TaskViewMode) {
    setCurrentViewMode(mode, listId)
  }

  const activeTasks = computed(() => {
    const snap = activeSnapshot.value
    if (!snap)
      return []
    const q = searchQuery.value.trim().toLowerCase()
    const active = snap.tasks.filter((task) => {
      if (task.deletedAt || !task.value || task.value.status === 'completed')
        return false
      return matchesSharedTaskSearch(task, q) && matchesSelectedSharedTag(task)
    })
    return sortActiveTasks(active, sortMode.value, ignoreOrganizing.value)
  })

  const completedTasks = computed(() => {
    const snap = activeSnapshot.value
    if (!snap)
      return []
    const q = searchQuery.value.trim().toLowerCase()
    return snap.tasks.filter((task) => {
      if (task.deletedAt || !task.value || task.value.status !== 'completed')
        return false
      return matchesSharedTaskSearch(task, q) && matchesSelectedSharedTag(task)
    })
  })

  const selectedTask = computed(() => {
    const snap = activeSnapshot.value
    const id = selectedTaskId.value
    if (!snap || !id)
      return null
    return snap.tasks.find(t => t.id === id && !t.deletedAt) ?? null
  })

  const activeMembersMap = computed(() => {
    const map = new Map<string, SharedMemberView>()
    for (const member of activeSnapshot.value?.members ?? [])
      map.set(member.uid, member)
    return map
  })

  function purgeListLocal(listId: string, options?: { notifyIfViewing?: boolean }) {
    bumpInventoryEpoch(listId)

    const nextSnaps = new Map(snapshotsByListId.value)
    nextSnaps.delete(listId)
    snapshotsByListId.value = nextSnaps

    const nextRevs = new Map(snapshotRevisionByListId.value)
    nextRevs.delete(listId)
    snapshotRevisionByListId.value = nextRevs

    const nextInvites = new Map(invitesByListId.value)
    nextInvites.delete(listId)
    invitesByListId.value = nextInvites

    appliedMutationRevisionByListId.delete(listId)

    lists.value = lists.value.filter(l => l.id !== listId)

    if (conflictState.value?.listId === listId)
      conflictState.value = null

    if (todoStore.activeNav.type === 'shared' && todoStore.activeNav.listId === listId) {
      selectedTaskId.value = null
      todoStore.activeNav = { type: 'smart', key: 'today' }
      if (options?.notifyIfViewing)
        showToast({ message: '你已不在该共享清单中或清单已解散', tone: 'warning' })
    }
  }

  async function syncProfileIfNeeded(displayNameRaw?: string | null, avatarUrlRaw?: string | null): Promise<void> {
    const scope = ensureScopeMatches()
    const cleanName = displayNameRaw?.trim()
    if (!scope || !cleanName || !checkOnline())
      return
    const normalizedAvatar = avatarUrlRaw === undefined
      ? undefined
      : (avatarUrlRaw?.trim() || null)
    const avatarKey = normalizedAvatar === undefined
      ? '__omit__'
      : (normalizedAvatar ?? '__null__')
    const key = `${scope.key}:${cleanName}:${avatarKey}`
    if (syncedProfileKey === key)
      return
    try {
      await getClient().upsertProfile(cleanName, {
        expectedUid: scope.uid,
        expectedSessionId: scope.sessionId,
        ...(normalizedAvatar !== undefined
          ? { avatarUrl: normalizedAvatar }
          : {}),
      })
      if (currentScope()?.key === scope.key)
        syncedProfileKey = key
    }
    catch {
      // Non-blocking profile sync.
    }
  }

  async function refreshInventory(): Promise<SharedListSummary[]> {
    const scope = ensureScopeMatches()
    if (!scope || !checkOnline())
      return lists.value

    const startScopeKey = scope.key
    const reqSeq = ++inventoryRequestSeq
    const startEpoch = inventoryMutationEpoch
    loadingInventory.value = true
    try {
      const nextLists = await getClient().listSharedLists({
        expectedUid: scope.uid,
        expectedSessionId: scope.sessionId,
      })
      if (currentScope()?.key !== startScopeKey)
        return []
      if (reqSeq < appliedInventorySeq)
        return lists.value
      if (inventoryMutationEpoch !== startEpoch) {
        // Local membership changed or a list was purged while this request was in flight.
        return lists.value
      }

      appliedInventorySeq = reqSeq
      const byId = new Map(nextLists.map(item => [item.id, item]))
      const previousMembershipByListId = new Map<string, string>()
      for (const item of lists.value)
        previousMembershipByListId.set(item.id, item.membershipInstanceId)
      for (const [id, snap] of snapshotsByListId.value)
        previousMembershipByListId.set(id, snap.list.membershipInstanceId)

      const knownListIds = new Set<string>([
        ...previousMembershipByListId.keys(),
        ...snapshotRequestSeqByListId.keys(),
      ])

      const nextSnaps = new Map(snapshotsByListId.value)
      const nextRevs = new Map(snapshotRevisionByListId.value)
      const nextInvites = new Map(invitesByListId.value)
      let viewingRemoved = false

      for (const listId of knownListIds) {
        const latest = byId.get(listId)
        const prevMembership = previousMembershipByListId.get(listId)
        if (!latest || (prevMembership && latest.membershipInstanceId !== prevMembership)) {
          listEpochById.set(listId, getListEpoch(listId) + 1)
          nextSnaps.delete(listId)
          nextRevs.delete(listId)
          nextInvites.delete(listId)
          appliedMutationRevisionByListId.delete(listId)
          if (todoStore.activeNav.type === 'shared' && todoStore.activeNav.listId === listId)
            viewingRemoved = true
          if (conflictState.value?.listId === listId)
            conflictState.value = null
        }
      }

      if (
        todoStore.activeNav.type === 'shared'
        && !byId.has(todoStore.activeNav.listId)
      ) {
        viewingRemoved = true
      }

      lists.value = nextLists
      snapshotsByListId.value = nextSnaps
      snapshotRevisionByListId.value = nextRevs
      invitesByListId.value = nextInvites

      if (viewingRemoved) {
        selectedTaskId.value = null
        todoStore.activeNav = { type: 'smart', key: 'today' }
        showToast({ message: '你已不在该共享清单中或清单已解散', tone: 'warning' })
      }
      return nextLists
    }
    catch (error) {
      if (error instanceof SharedApiError && error.status === 503)
        return lists.value
      return lists.value
    }
    finally {
      if (reqSeq === inventoryRequestSeq)
        loadingInventory.value = false
    }
  }

  async function refreshSnapshot(listId: string, options: { force?: boolean } = {}): Promise<SharedListSnapshot | null> {
    const scope = ensureScopeMatches()
    if (!scope || !checkOnline())
      return snapshotsByListId.value.get(listId) ?? null

    const knownRevision = options.force
      ? null
      : (snapshotRevisionByListId.value.get(listId) ?? null)
    const startScopeKey = scope.key
    const startListEpoch = getListEpoch(listId)
    const reqSeq = (snapshotRequestSeqByListId.get(listId) ?? 0) + 1
    snapshotRequestSeqByListId.set(listId, reqSeq)

    loadingListId.value = listId
    try {
      const result = await getClient().getSnapshot(listId, {
        expectedUid: scope.uid,
        expectedSessionId: scope.sessionId,
        knownRevision,
      })

      if (currentScope()?.key !== startScopeKey)
        return null
      if (getListEpoch(listId) !== startListEpoch)
        return null
      const prevAppliedSeq = appliedSnapshotSeqByListId.get(listId) ?? 0
      if (reqSeq < prevAppliedSeq)
        return snapshotsByListId.value.get(listId) ?? null

      if (result.status === 'not_modified') {
        appliedSnapshotSeqByListId.set(listId, reqSeq)
        return snapshotsByListId.value.get(listId) ?? null
      }

      const prevSnap = snapshotsByListId.value.get(listId)
      const highestKnownMutRev = appliedMutationRevisionByListId.get(listId)
      if (prevSnap && prevSnap.list.membershipInstanceId === result.snapshot.list.membershipInstanceId) {
        const incomingRev = parseRevisionBigInt(result.snapshot.list.listRevision)
        if (
          incomingRev < parseRevisionBigInt(prevSnap.list.listRevision)
          || (highestKnownMutRev && incomingRev < parseRevisionBigInt(highestKnownMutRev))
        ) {
          return prevSnap
        }
      }

      appliedSnapshotSeqByListId.set(listId, reqSeq)

      if (
        prevSnap
        && prevSnap.list.membershipInstanceId !== result.snapshot.list.membershipInstanceId
      ) {
        appliedMutationRevisionByListId.delete(listId)
        if (conflictState.value?.listId === listId)
          conflictState.value = null
      }

      const nextSnaps = new Map(snapshotsByListId.value)
      nextSnaps.set(listId, result.snapshot)
      snapshotsByListId.value = nextSnaps

      const nextRevs = new Map(snapshotRevisionByListId.value)
      nextRevs.set(listId, result.snapshot.list.listRevision)
      snapshotRevisionByListId.value = nextRevs

      const nextAppliedRev = maxRevision(
        appliedMutationRevisionByListId.get(listId),
        result.snapshot.list.listRevision,
      )
      if (nextAppliedRev)
        appliedMutationRevisionByListId.set(listId, nextAppliedRev)

      const nextLists = lists.value.map((item) => {
        if (item.id !== listId)
          return item
        const activeCount = result.snapshot.tasks.filter(t => !t.deletedAt && t.value?.status !== 'completed').length
        const completedCount = result.snapshot.tasks.filter(t => !t.deletedAt && t.value?.status === 'completed').length
        const activeMembers = result.snapshot.members.filter(m => m.active)
        return {
          ...item,
          title: result.snapshot.list.title,
          role: result.snapshot.list.role,
          isAdmin: result.snapshot.list.isAdmin,
          membershipInstanceId: result.snapshot.list.membershipInstanceId,
          listRevision: result.snapshot.list.listRevision,
          allowCollaboratorDelete: Boolean(result.snapshot.list.allowCollaboratorDelete),
          activeTaskCount: activeCount,
          completedTaskCount: completedCount,
          memberCount: activeMembers.length,
          membersPreview: activeMembers
            .filter((m): m is SharedMemberView & { role: 'owner' | 'editor' } => m.role !== null)
            .slice(0, 5)
            .map(m => ({
              uid: m.uid,
              displayName: m.displayName,
              avatarUrl: m.avatarUrl ?? null,
              role: m.role,
            })),
          updatedAt: result.snapshot.list.updatedAt,
        }
      })
      lists.value = nextLists

      if (selectedTaskId.value && todoStore.activeNav.type === 'shared' && todoStore.activeNav.listId === listId) {
        const stillLive = result.snapshot.tasks.some(t => t.id === selectedTaskId.value && !t.deletedAt)
        if (!stillLive)
          selectedTaskId.value = null
      }

      return result.snapshot
    }
    catch (error) {
      if (currentScope()?.key !== startScopeKey)
        return null
      if (getListEpoch(listId) !== startListEpoch)
        return null
      if (error instanceof SharedApiError && error.code === 'not_a_member') {
        purgeListLocal(listId, { notifyIfViewing: true })
        return null
      }
      throw error
    }
    finally {
      if (loadingListId.value === listId && reqSeq === snapshotRequestSeqByListId.get(listId))
        loadingListId.value = null
    }
  }

  async function openSharedTask(listId: string, taskId: string): Promise<boolean> {
    const scope = ensureScopeMatches()
    if (!scope || !checkOnline())
      return false
    const snapshot = await refreshSnapshot(listId, { force: true }).catch(() => null)
    if (!snapshot || currentScope()?.key !== scope.key || snapshot.list.id !== listId
      || !snapshot.tasks.some(task => task.id === taskId && !task.deletedAt && task.value)) {
      return false
    }
    todoStore.activeNav = { type: 'shared', listId }
    selectedTaskId.value = taskId
    return true
  }

  async function selectSharedList(listId: string): Promise<void> {
    todoStore.activeNav = { type: 'shared', listId }
    await refreshSnapshot(listId).catch(() => null)
  }

  async function createSharedList(input: {
    id?: string
    title: string
    displayName?: string
    avatarUrl?: string | null
    sessionScope?: { uid: string, sessionId: string }
  }): Promise<SharedListSummary | null> {
    const scope = ensureScopeMatches()
    if (!scope)
      return null
    if (
      input.sessionScope
      && (scope.uid !== input.sessionScope.uid || scope.sessionId !== input.sessionScope.sessionId)
    ) {
      return null
    }
    if (!checkOnline()) {
      showToast({ message: '共享清单需要联网创建', tone: 'warning' })
      return null
    }

    const created = await getClient().createSharedList(
      {
        id: input.id,
        title: input.title,
        displayName: input.displayName,
        ...(input.avatarUrl !== undefined
          ? { avatarUrl: input.avatarUrl }
          : {}),
      },
      {
        expectedUid: scope.uid,
        expectedSessionId: scope.sessionId,
      },
    )
    if (currentScope()?.key !== scope.key)
      return null
    bumpInventoryEpoch(created.id)
    lists.value = [
      created,
      ...lists.value.filter(l => l.id !== created.id),
    ]
    await refreshSnapshot(created.id, { force: true }).catch(() => null)
    return created
  }

  async function updateSharedList(
    listId: string,
    patch: { title?: string, allowCollaboratorDelete?: boolean, groupTags?: string[] },
  ): Promise<SharedListSummary | null> {
    const scope = ensureScopeMatches()
    if (!scope)
      return null
    if (!checkOnline()) {
      showToast({ message: '共享清单需要联网保存', tone: 'warning' })
      return null
    }
    const updated = await getClient().updateSharedList(listId, patch, {
      expectedUid: scope.uid,
      expectedSessionId: scope.sessionId,
    })
    if (currentScope()?.key !== scope.key)
      return null
    lists.value = lists.value.map(item => (item.id === listId
      ? updated
      : item))
    const existingSnap = snapshotsByListId.value.get(listId)
    if (existingSnap) {
      const nextSnaps = new Map(snapshotsByListId.value)
      nextSnaps.set(listId, {
        ...existingSnap,
        list: {
          ...existingSnap.list,
          title: updated.title,
          allowCollaboratorDelete: Boolean(updated.allowCollaboratorDelete),
          groupTags: normalizeGroupTags(updated.groupTags ?? patch.groupTags ?? existingSnap.list.groupTags ?? []),
          listRevision: updated.listRevision,
          updatedAt: updated.updatedAt,
        },
      })
      snapshotsByListId.value = nextSnaps
      const nextRevs = new Map(snapshotRevisionByListId.value)
      nextRevs.set(listId, updated.listRevision)
      snapshotRevisionByListId.value = nextRevs
    }
    await refreshSnapshot(listId, { force: true }).catch(() => null)
    return updated
  }

  async function updateSharedListGroupTags(listId: string, groupTags: string[]): Promise<SharedListSummary | null> {
    return updateSharedList(listId, {
      groupTags: normalizeGroupTags(groupTags),
    })
  }

  async function renameSharedListTag(
    listId: string,
    input: { fromTag: string, toTag: string },
  ): Promise<{ list: SharedListSummary, fromTag: string, toTag: string, updatedTaskCount: number } | null> {
    const scope = ensureScopeMatches()
    if (!scope)
      return null
    if (!checkOnline()) {
      showToast({ message: '共享清单需要联网保存', tone: 'warning' })
      return null
    }
    const result = await getClient().renameSharedListTag(listId, input, {
      expectedUid: scope.uid,
      expectedSessionId: scope.sessionId,
    })
    if (currentScope()?.key !== scope.key)
      return null
    lists.value = lists.value.map(item => (item.id === listId
      ? result.list
      : item))
    if (tagFilter.value.kind === 'tag' && tagLookupKey(tagFilter.value.tag) === tagLookupKey(result.fromTag))
      tagFilter.value = { kind: 'tag', tag: result.toTag }
    await Promise.all([
      refreshSnapshot(listId, { force: true }).catch(() => null),
      refreshInventory().catch(() => null),
    ])
    return result
  }

  async function renameSharedList(listId: string, title: string): Promise<SharedListSummary | null> {
    return updateSharedList(listId, { title })
  }

  async function deleteSharedList(listId: string): Promise<boolean> {
    const scope = ensureScopeMatches()
    if (!scope)
      return false
    if (!checkOnline()) {
      showToast({ message: '共享清单需要联网操作', tone: 'warning' })
      return false
    }
    await getClient().deleteSharedList(listId, {
      expectedUid: scope.uid,
      expectedSessionId: scope.sessionId,
    })
    if (currentScope()?.key !== scope.key)
      return false
    purgeListLocal(listId)
    return true
  }

  async function setAdmin(listId: string, targetUid: string, isAdmin: boolean, listRevision: string): Promise<boolean> {
    const scope = ensureScopeMatches()
    if (!scope)
      return false
    if (!checkOnline()) {
      showToast({ message: '共享清单需要联网操作', tone: 'warning' })
      return false
    }
    try {
      await getClient().setAdmin(listId, targetUid, isAdmin, listRevision, {
        expectedUid: scope.uid,
        expectedSessionId: scope.sessionId,
      })
    }
    catch (error) {
      if (error instanceof SharedApiError && error.status === 409 && currentScope()?.key === scope.key) {
        await refreshSnapshot(listId, { force: true })
        if (currentScope()?.key === scope.key)
          showToast({ message: '成员信息已变化，请核对后重新授权', tone: 'warning' })
        return false
      }
      throw error
    }
    if (currentScope()?.key !== scope.key)
      return false
    await refreshSnapshot(listId, { force: true })
    await refreshInventory()
    return true
  }

  async function leaveOrRemoveMember(listId: string, targetUid: string): Promise<boolean> {
    const scope = ensureScopeMatches()
    if (!scope)
      return false
    if (!checkOnline()) {
      showToast({ message: '共享清单需要联网操作', tone: 'warning' })
      return false
    }
    await getClient().removeMember(listId, targetUid, {
      expectedUid: scope.uid,
      expectedSessionId: scope.sessionId,
    })
    if (currentScope()?.key !== scope.key)
      return false
    if (targetUid === 'me' || targetUid === scope.uid) {
      purgeListLocal(listId)
      return true
    }
    await refreshSnapshot(listId, { force: true }).catch(() => null)
    await refreshInventory().catch(() => [])
    return true
  }

  function applyLocalTaskIntoSnapshot(
    listId: string,
    task: SharedTaskRecord,
    context?: {
      expectedEpoch?: number
      expectedMembershipInstanceId?: string
      listRevision?: string
    },
  ): boolean {
    if (context?.expectedEpoch !== undefined && getListEpoch(listId) !== context.expectedEpoch)
      return false

    const snap = snapshotsByListId.value.get(listId)
    if (!snap)
      return false
    if (
      context?.expectedMembershipInstanceId
      && snap.list.membershipInstanceId !== context.expectedMembershipInstanceId
    ) {
      return false
    }
    const minAllowedRevision = maxRevision(
      appliedMutationRevisionByListId.get(listId),
      snap.list.listRevision,
    )
    if (
      context?.listRevision
      && minAllowedRevision
      && parseRevisionBigInt(context.listRevision) < parseRevisionBigInt(minAllowedRevision)
    ) {
      return false
    }

    const existing = snap.tasks.find(item => item.id === task.id)
    if (existing && (task.version < existing.version || existing.deletedAt !== null))
      return false

    if (context?.listRevision) {
      const nextMutRev = maxRevision(appliedMutationRevisionByListId.get(listId), context.listRevision)
      if (nextMutRev)
        appliedMutationRevisionByListId.set(listId, nextMutRev)
    }

    let nextTasks: SharedTaskRecord[]
    if (task.deletedAt) {
      nextTasks = snap.tasks.filter(item => item.id !== task.id)
    }
    else {
      if (!existing) {
        nextTasks = [task, ...snap.tasks]
      }
      else {
        nextTasks = snap.tasks.map(item => (item.id === task.id
          ? task
          : item))
      }
    }

    const nextSnaps = new Map(snapshotsByListId.value)
    nextSnaps.set(listId, {
      ...snap,
      tasks: nextTasks,
    })
    snapshotsByListId.value = nextSnaps

    const activeCount = nextTasks.filter(t => !t.deletedAt && t.value?.status !== 'completed').length
    const completedCount = nextTasks.filter(t => !t.deletedAt && t.value?.status === 'completed').length
    lists.value = lists.value.map(item => (item.id === listId
      ? {
          ...item,
          activeTaskCount: activeCount,
          completedTaskCount: completedCount,
          updatedAt: task.updatedAt,
        }
      : item))
    return true
  }

  async function mutateTask(
    listId: string,
    input: {
      taskId: string
      expectedVersion: number
      value: SharedTaskValue | null
      mutationId?: string
      membershipInstanceId?: string
      sessionScope?: { uid: string, sessionId: string }
      isQuickCompleteToggle?: boolean
      resolvingConflict?: boolean
      _retried?: boolean
    },
  ): Promise<SharedTaskRecord | null> {
    const scope = ensureScopeMatches()
    if (!scope)
      return null
    if (
      input.sessionScope
      && (scope.uid !== input.sessionScope.uid || scope.sessionId !== input.sessionScope.sessionId)
    ) {
      return null
    }
    if (!checkOnline()) {
      showToast({ message: '共享清单需要联网保存', tone: 'warning' })
      return null
    }

    const summary = lists.value.find(l => l.id === listId)
    const snap = snapshotsByListId.value.get(listId)
    const resolvedMembership = snap?.list.membershipInstanceId ?? summary?.membershipInstanceId
    const membershipInstanceId = input.membershipInstanceId ?? resolvedMembership
    if (!membershipInstanceId || (resolvedMembership && membershipInstanceId !== resolvedMembership)) {
      if (resolvedMembership && membershipInstanceId !== resolvedMembership)
        return null
      showToast({ message: '正在加载共享清单成员状态，请稍后再试', tone: 'warning' })
      return null
    }

    const startEpoch = getListEpoch(listId)
    const previous = snap?.tasks.find(item => item.id === input.taskId && item.version === input.expectedVersion && !item.deletedAt)?.value
    const initiatedCompletion = previous && previous.status !== 'completed' && input.value?.status === 'completed'
    const unchecked = new Set(previous?.checklistItems?.filter(step => !step.isChecked).map(step => step.id))
    const checkedSteps = new Set(input.value?.checklistItems?.filter(step => step.isChecked && unchecked.has(step.id)).map(step => step.id))
    if (initiatedCompletion || checkedSteps.size)
      unlockCompletionSound()
    const mutationId = input.mutationId ?? crypto.randomUUID()
    try {
      const result = await getClient().mutateTask(
        listId,
        {
          mutationId,
          taskId: input.taskId,
          membershipInstanceId,
          expectedVersion: input.expectedVersion,
          value: input.value,
        },
        {
          expectedUid: scope.uid,
          expectedSessionId: scope.sessionId,
        },
      )

      if (currentScope()?.key !== scope.key)
        return null

      const currentSummary = lists.value.find(l => l.id === listId)
      if (currentSummary && currentSummary.membershipInstanceId !== membershipInstanceId)
        return null

      const applied = applyLocalTaskIntoSnapshot(listId, result.task, {
        expectedEpoch: startEpoch,
        expectedMembershipInstanceId: membershipInstanceId,
        listRevision: result.listRevision,
      })
      if (
        conflictState.value?.listId === listId
        && conflictState.value.taskId === input.taskId
        && (result.task.deletedAt !== null || input.resolvingConflict)
      ) {
        conflictState.value = null
      }

      if (
        applied
        && getListEpoch(listId) === startEpoch
        && result.task.deletedAt === null
        && ((initiatedCompletion && result.task.value?.status === 'completed')
          || result.task.value?.checklistItems?.some(step => step.isChecked && checkedSteps.has(step.id)))
      ) {
        const completionKey = `${listId}:${input.taskId}:${result.task.version}`
        if (!playedCompletionKeys.has(completionKey)) {
          playedCompletionKeys.add(completionKey)
          if (playedCompletionKeys.size > 200) {
            const oldest = playedCompletionKeys.values().next().value
            if (oldest !== undefined)
              playedCompletionKeys.delete(oldest)
          }
          playCompletionSound(undefined, {
            isCurrent: () => {
              if (currentScope()?.key !== scope.key || getListEpoch(listId) !== startEpoch)
                return false
              const latestSummary = lists.value.find(l => l.id === listId)
              return !latestSummary || latestSummary.membershipInstanceId === membershipInstanceId
            },
          })
        }
      }
      return result.task
    }
    catch (error) {
      if (currentScope()?.key !== scope.key)
        return null
      if (getListEpoch(listId) !== startEpoch)
        return null
      const latestSummary = lists.value.find(l => l.id === listId)
      if (latestSummary && latestSummary.membershipInstanceId !== membershipInstanceId)
        return null

      if (error instanceof SharedApiError) {
        if (error.code === 'not_a_member') {
          purgeListLocal(listId, { notifyIfViewing: true })
          return null
        }
        if (error.code === 'forbidden_delete') {
          showToast({ message: '仅清单主人、管理员或该待办的提出人可删除（拥有者可在共享设置中开启协作者删除权限）', tone: 'warning' })
          return null
        }
        if (error.code === 'membership_changed') {
          showToast({ message: '你的清单成员状态已更新，已重新加载', tone: 'warning' })
          await refreshInventory()
          await refreshSnapshot(listId, { force: true }).catch(() => null)
          return null
        }
        if (error.code === 'version_conflict') {
          const serverTask = error.task ?? null
          if (serverTask) {
            applyLocalTaskIntoSnapshot(listId, serverTask, {
              expectedEpoch: startEpoch,
              expectedMembershipInstanceId: membershipInstanceId,
              listRevision: error.listRevision,
            })
          }

          const isDeletedOnServer = !serverTask || serverTask.deletedAt !== null
          if (isDeletedOnServer) {
            if (selectedTaskId.value === input.taskId)
              selectedTaskId.value = null
            if (input.value !== null) {
              conflictState.value = {
                listId,
                taskId: input.taskId,
                serverTask,
                draftValue: input.value,
                isDeletedOnServer: true,
              }
            }
            showToast({ message: '该待办已被协作者删除', tone: 'warning' })
            await refreshSnapshot(listId, { force: true }).catch(() => null)
            return null
          }

          if (input.isQuickCompleteToggle && input.value && serverTask?.value && !input._retried) {
            const desiredCompleted = input.value.status === 'completed'
            const serverCompleted = serverTask.value.status === 'completed'
            if (desiredCompleted === serverCompleted) {
              await refreshSnapshot(listId, { force: true }).catch(() => null)
              return serverTask
            }
            return mutateTask(listId, {
              taskId: input.taskId,
              expectedVersion: serverTask.version,
              value: {
                ...serverTask.value,
                status: input.value.status,
              },
              isQuickCompleteToggle: true,
              _retried: true,
            })
          }

          if (input.value !== null) {
            conflictState.value = {
              listId,
              taskId: input.taskId,
              serverTask,
              draftValue: input.value,
              isDeletedOnServer: serverTask === null,
            }
          }
          showToast({ message: '该待办已被协作者修改，请确认冲突处理方式', tone: 'warning' })
          return null
        }
        showToast({ message: error.message || '保存共享待办失败', tone: 'warning' })
        return null
      }
      throw error
    }
  }

  async function previewInvite(token: string): Promise<SharedInvitePreview> {
    const scope = ensureScopeMatches()
    if (!scope)
      throw new SharedApiError(401, 'unauthorized', '请先登录云乐坊账号')
    return getClient().previewInvite(token, {
      expectedUid: scope.uid,
      expectedSessionId: scope.sessionId,
    })
  }

  async function joinInvite(
    token: string,
    displayName?: string,
    avatarUrl?: string | null,
  ): Promise<{ status: 'joined' | 'already_member', list: SharedListSummary }> {
    const scope = ensureScopeMatches()
    if (!scope)
      throw new SharedApiError(401, 'unauthorized', '请先登录云乐坊账号')
    const res = await getClient().joinInvite(token, displayName, {
      expectedUid: scope.uid,
      expectedSessionId: scope.sessionId,
      ...(avatarUrl !== undefined
        ? { avatarUrl }
        : {}),
    })
    if (currentScope()?.key === scope.key) {
      bumpInventoryEpoch(res.list.id)
      lists.value = [
        res.list,
        ...lists.value.filter(l => l.id !== res.list.id),
      ]
      await refreshSnapshot(res.list.id, { force: true }).catch(() => null)
    }
    return res
  }

  async function loadInvites(listId: string): Promise<SharedInviteMeta[]> {
    const scope = ensureScopeMatches()
    if (!scope || !checkOnline())
      return invitesByListId.value.get(listId) ?? []
    const invites = await getClient().listInvites(listId, {
      expectedUid: scope.uid,
      expectedSessionId: scope.sessionId,
    })
    if (currentScope()?.key === scope.key) {
      const next = new Map(invitesByListId.value)
      next.set(listId, invites)
      invitesByListId.value = next
    }
    return invites
  }

  async function createInvite(listId: string, opts?: { expiresInHours?: number, maxUses?: number }): Promise<{ invite: SharedInviteMeta, token: string } | null> {
    const scope = ensureScopeMatches()
    if (!scope || !checkOnline())
      return null
    const res = await getClient().createInvite(listId, opts, {
      expectedUid: scope.uid,
      expectedSessionId: scope.sessionId,
    })
    if (currentScope()?.key === scope.key) {
      const next = new Map(invitesByListId.value)
      next.set(listId, [
        res.invite,
        ...(next.get(listId) ?? []),
      ])
      invitesByListId.value = next
    }
    return res
  }

  async function revokeInvite(listId: string, inviteId: string): Promise<void> {
    const scope = ensureScopeMatches()
    if (!scope || !checkOnline())
      return
    await getClient().revokeInvite(listId, inviteId, {
      expectedUid: scope.uid,
      expectedSessionId: scope.sessionId,
    })
    if (currentScope()?.key === scope.key) {
      const next = new Map(invitesByListId.value)
      next.set(listId, (next.get(listId) ?? []).filter(i => i.id !== inviteId))
      invitesByListId.value = next
    }
  }

  function canDeleteTask(task: SharedTaskRecord): boolean {
    const listHeader = activeSnapshot.value?.list ?? activeListSummary.value
    const currentUid = getAuth().uid
    return canDeleteSharedTask(listHeader, task, currentUid)
  }

  function dismissConflict() {
    conflictState.value = null
  }

  return {
    lists,
    snapshotsByListId,
    snapshotRevisionByListId,
    invitesByListId,
    selectedTaskId,
    pendingSelectListId,
    loadingInventory,
    loadingListId,
    conflictState,
    searchQuery,
    tagFilter,
    selectedTag,
    currentListTags,
    uncategorizedCount,
    currentGroupTags,
    currentViewMode,
    sortMode,
    ignoreOrganizing,
    getListViewMode,
    setListViewMode,
    setCurrentViewMode,
    activeSharedListId,
    activeListSummary,
    activeSnapshot,
    activeTasks,
    completedTasks,
    selectedTask,
    activeMembersMap,
    configureDeps,
    currentSessionScope,
    clearAll,
    syncProfileIfNeeded,
    refreshInventory,
    refreshSnapshot,
    openSharedTask,
    selectSharedList,
    createSharedList,
    updateSharedList,
    updateSharedListGroupTags,
    renameSharedListTag,
    renameSharedList,
    deleteSharedList,
    setAdmin,
    leaveOrRemoveMember,
    mutateTask,
    canDeleteTask,
    previewInvite,
    joinInvite,
    loadInvites,
    createInvite,
    revokeInvite,
    dismissConflict,
  }
})
