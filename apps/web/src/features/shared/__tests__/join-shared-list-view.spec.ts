import type { SharedApiClient } from '../api-client'
import type { SharedInvitePreview, SharedListSummary } from '../types'
// @vitest-environment happy-dom
import type { AuthSnapshot } from '@/features/auth/types'
import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { computed, createApp, nextTick, ref } from 'vue'
import { getTodoConfig } from '@/config/env'
import { createMemoryStorage, createSyncEngine, createTodoApiClient } from '@/features/sync'
import { createMemoryGroupStorage } from '@/features/todos/group-storage'
import { useTodoStore } from '@/features/todos/store'
import { SharedApiError } from '../api-client'
import JoinSharedListView from '../JoinSharedListView.vue'
import { clearPendingInvite, readPendingInvite, savePendingInvite } from '../pending-invite'
import { useSharedListsStore } from '../store'

const routerReplaceMock = vi.fn(async () => undefined)
const authState = {
  isAuthenticated: ref(false),
  uid: ref<string | null>(null),
  displayName: ref<string | null>(null),
  avatarUrl: ref<string | null>(null),
  startLogin: vi.fn(async () => undefined),
  switchAccount: vi.fn(async () => undefined),
}

vi.mock('vue-router', () => ({
  useRouter: () => ({
    replace: routerReplaceMock,
  }),
}))

vi.mock('@/features/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/features/auth')>()
  return {
    ...actual,
    useAuth: () => ({
      isAuthenticated: computed(() => authState.isAuthenticated.value),
      uid: computed(() => authState.uid.value),
      displayName: computed(() => authState.displayName.value),
      avatarUrl: computed(() => authState.avatarUrl.value),
      startLogin: authState.startLogin,
      switchAccount: authState.switchAccount,
    }),
  }
})

async function flushUi() {
  await nextTick()
  await new Promise(resolve => setTimeout(resolve, 0))
  await nextTick()
}

describe('JoinSharedListView', () => {
  const validToken = 'AbCdEfGhIjKlMnOpQrStUvWxYz1234'
  const listId = '11111111-1111-4111-8111-111111111111'
  const membershipInstanceId = '22222222-2222-4222-8222-222222222222'
  const mountedApps: Array<{ unmount: () => void, el: HTMLElement }> = []

  beforeEach(() => {
    window.sessionStorage.clear()
    clearPendingInvite(getTodoConfig())
    routerReplaceMock.mockClear()
    authState.isAuthenticated.value = false
    authState.uid.value = null
    authState.displayName.value = null
    authState.avatarUrl.value = null
    authState.startLogin.mockClear()
    authState.switchAccount.mockClear()
  })

  afterEach(() => {
    while (mountedApps.length > 0) {
      const item = mountedApps.pop()!
      item.unmount()
      item.el.remove()
    }
    window.sessionStorage.clear()
    vi.restoreAllMocks()
  })

  function setupStores(apiOverrides: Partial<SharedApiClient> = {}) {
    const pinia = createPinia()
    setActivePinia(pinia)
    const storage = createMemoryStorage()
    const groupStorage = createMemoryGroupStorage()
    const syncApiClient = createTodoApiClient({
      apiOrigin: 'https://todo-api.yunle.fun',
      tokenManager: {
        getAccessToken: async () => 'test-token',
      },
      fetchImpl: async () => Response.json({ records: [], cursor: '0', hasMore: false }),
    })
    const syncEngine = createSyncEngine({ storage, apiClient: syncApiClient })
    const getAuthSnapshot = (): AuthSnapshot => authState.isAuthenticated.value
      ? {
          status: 'authenticated',
          uid: authState.uid.value,
          sessionId: 'sess-1',
          profile: null,
          profileScopeGranted: true,
        }
      : {
          status: 'guest',
          uid: null,
          sessionId: null,
          profile: null,
          profileScopeGranted: null,
        }

    const todoStore = useTodoStore()
    todoStore.configureDeps({
      storage,
      groupStorage,
      syncEngine,
      getAuthSnapshot,
    })

    const apiClient = {
      upsertProfile: vi.fn(),
      listSharedLists: vi.fn(async () => []),
      createSharedList: vi.fn(),
      renameSharedList: vi.fn(),
      deleteSharedList: vi.fn(),
      getSnapshot: vi.fn(),
      mutateTask: vi.fn(),
      createInvite: vi.fn(),
      listInvites: vi.fn(),
      revokeInvite: vi.fn(),
      previewInvite: vi.fn(),
      joinInvite: vi.fn(),
      setAdmin: vi.fn(),
      removeMember: vi.fn(),
      ...apiOverrides,
    } as unknown as SharedApiClient

    const sharedStore = useSharedListsStore()
    sharedStore.configureDeps({
      apiClient,
      getAuthSnapshot,
      getDeploymentId: () => 'dep-join-test',
      isOnline: () => true,
    })

    const el = document.body.appendChild(document.createElement('div'))
    const app = createApp(JoinSharedListView)
    app.use(pinia)
    app.mount(el)
    mountedApps.push({
      unmount: () => app.unmount(),
      el,
    })
    return { el, sharedStore }
  }

  it('allows pasting a valid invite link from empty state and starts login with returnTo=/join', async () => {
    const { el } = setupStores()
    await flushUi()

    expect(el.textContent).toContain('未检测到有效的邀请链接')
    const input = el.querySelector<HTMLInputElement>('input[type="text"]')!
    const form = el.querySelector('form')!

    // Query-string token is rejected
    input.value = `https://todo.yunle.fun/join?token=${validToken}`
    input.dispatchEvent(new Event('input', { bubbles: true }))
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    await nextTick()
    expect(el.textContent).toContain('请粘贴有效的共享邀请链接')

    // Fragment token transitions to unauthenticated invite card
    input.value = `https://todo.yunle.fun/join#token=${validToken}`
    input.dispatchEvent(new Event('input', { bubbles: true }))
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    await flushUi()

    expect(readPendingInvite(getTodoConfig())?.token).toBe(validToken)
    expect(el.textContent).toContain('你收到了一份共享清单邀请')

    const loginBtn = [
      ...el.querySelectorAll('button'),
    ].find(btn => btn.textContent?.includes('登录云乐坊并查看邀请'))!
    loginBtn.click()
    await flushUi()
    expect(authState.startLogin).toHaveBeenCalledWith({ returnTo: '/join' })
  })

  it('renders invite preview, current signed-in account, and joins shared list', async () => {
    savePendingInvite(getTodoConfig(), validToken)
    authState.isAuthenticated.value = true
    authState.uid.value = 'uid-collab'
    authState.displayName.value = '小云'
    authState.avatarUrl.value = 'https://api.yunle.fun/v1/avatars/collab.webp'

    const preview: SharedInvitePreview = {
      listId,
      listTitle: '周末采购计划',
      ownerDisplayName: 'Alice',
      ownerAvatarUrl: 'https://api.yunle.fun/v1/avatars/owner.webp',
      memberCount: 2,
      maxMembers: 10,
      expiresAt: new Date(Date.now() + 2 * 86_400_000).toISOString(),
      alreadyMember: false,
    }
    const summary: SharedListSummary = {
      id: listId,
      title: '周末采购计划',
      ownerUid: 'owner-1',
      role: 'editor',
      membershipInstanceId,
      listRevision: '1',
      activeTaskCount: 0,
      completedTaskCount: 0,
      memberCount: 3,
      membersPreview: [],
      updatedAt: '2026-12-14T00:00:00Z',
    }
    const previewInvite = vi.fn(async () => preview)
    const joinInvite = vi.fn(async () => ({ status: 'joined' as const, list: summary }))
    const { el, sharedStore } = setupStores({
      previewInvite,
      joinInvite,
    })
    await flushUi()

    expect(previewInvite).toHaveBeenCalledTimes(1)
    expect(previewInvite).toHaveBeenCalledWith(validToken, expect.anything())
    expect(el.textContent).toContain('Alice 邀请你加入')
    expect(el.textContent).toContain('周末采购计划')
    expect(el.textContent).toContain('成员 2/10 人')
    expect(el.textContent).toContain('当前账号：小云')
    const ownerAvatarImg = [
      ...el.querySelectorAll('img'),
    ].find(img => img.getAttribute('src') === 'https://api.yunle.fun/v1/avatars/owner.webp')
    expect(ownerAvatarImg).toBeDefined()

    const joinBtn = [
      ...el.querySelectorAll('button'),
    ].find(btn => btn.textContent?.includes('确认加入该共享清单'))!
    joinBtn.click()
    await flushUi()

    expect(joinInvite).toHaveBeenCalledWith(
      validToken,
      '小云',
      expect.objectContaining({ avatarUrl: 'https://api.yunle.fun/v1/avatars/collab.webp' }),
    )
    expect(readPendingInvite(getTodoConfig())).toBeNull()
    expect(sharedStore.pendingSelectListId).toBe(listId)
    expect(routerReplaceMock).toHaveBeenCalledWith('/')
  })

  it('triggers switchAccount with returnTo=/join and resets redirectingAuth on pageshow', async () => {
    savePendingInvite(getTodoConfig(), validToken)
    authState.isAuthenticated.value = true
    authState.uid.value = 'uid-collab'
    authState.displayName.value = '小云'

    const previewInvite = vi.fn(async (): Promise<SharedInvitePreview> => ({
      listId,
      listTitle: '周末采购计划',
      ownerDisplayName: 'Alice',
      memberCount: 2,
      maxMembers: 10,
      expiresAt: new Date(Date.now() + 2 * 86_400_000).toISOString(),
      alreadyMember: false,
    }))
    const { el } = setupStores({ previewInvite })
    await flushUi()

    const switchBtn = [
      ...el.querySelectorAll('button'),
    ].find(btn => btn.textContent?.trim() === '切换账号')!
    switchBtn.click()
    await flushUi()
    expect(authState.switchAccount).toHaveBeenCalledWith({ returnTo: '/join' })
    expect(switchBtn.disabled).toBe(true)

    window.dispatchEvent(new Event('pageshow'))
    await nextTick()
    expect(switchBtn.disabled).toBe(false)
  })

  it('supports retrying transient preview errors and resetting terminal invite errors to paste state', async () => {
    savePendingInvite(getTodoConfig(), validToken)
    authState.isAuthenticated.value = true
    authState.uid.value = 'uid-collab'
    authState.displayName.value = '小云'

    const previewInvite = vi.fn()
      .mockRejectedValueOnce(new Error('network down'))
      .mockRejectedValueOnce(new SharedApiError(410, 'invite_revoked', '该邀请链接已被撤销'))

    const { el } = setupStores({ previewInvite })
    await flushUi()

    expect(el.textContent).toContain('暂时无法获取邀请详情')
    const retryBtn = [
      ...el.querySelectorAll('button'),
    ].find(btn => btn.textContent?.includes('重新加载邀请'))!
    retryBtn.click()
    await flushUi()

    expect(el.textContent).toContain('该邀请链接已被撤销')
    const pasteNewBtn = [
      ...el.querySelectorAll('button'),
    ].find(btn => btn.textContent?.includes('粘贴新的邀请链接'))!
    pasteNewBtn.click()
    await flushUi()

    expect(el.textContent).toContain('未检测到有效的邀请链接')
    expect(readPendingInvite(getTodoConfig())).toBeNull()
  })
})
