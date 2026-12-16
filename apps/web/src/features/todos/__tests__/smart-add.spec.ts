import { afterEach, expect, it, vi } from 'vitest'
import { createApp, nextTick, ref } from 'vue'
import SmartAddDialog from '../SmartAddDialog.vue'

const sessionId = ref('session-1')
const createTask = vi.fn(async () => true)
const getEntitlements = vi.fn(async () => ({ tier: 'member', membershipActive: true, membershipStatus: 'active' }))
vi.mock('../store', () => ({
  useTodoStore: () => ({ activeUid: 'member1', createTask }),
}))
vi.mock('@/features/auth', () => ({
  sharedTokenManager: {
    getAccessToken: async () => 'test-only',
  },
  useAuth: () => ({
    sessionId,
    uid: ref('member1'),
    isAuthenticated: ref(true),
  }),
}))
vi.mock('@/features/sync/api-client', () => ({
  createTodoApiClient: () => ({ getEntitlements }),
}))
const fetchMock = vi.fn(async () => Response.json({
  tasks: [
    { title: '开会', date: '2026-12-18', time: '09:00' },
    { title: '买牛奶', date: '', time: '' },
  ],
}, {
  headers: { 'Yunle-Todo-Subject': 'member1' },
}))
let app: ReturnType<typeof createApp>

afterEach(() => {
  app.unmount()
  document.body.replaceChildren()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

async function mount() {
  vi.stubGlobal('fetch', fetchMock)
  const close = vi.fn()
  app = createApp(SmartAddDialog, { 'open': true, 'onUpdate:open': close })
  app.mount(document.body.appendChild(document.createElement('div')))
  await nextTick()
  const text = document.querySelector('textarea')!
  text.value = '明天九点开会，再买牛奶'
  text.dispatchEvent(new Event('input'))
  await nextTick()
  document.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }))
  return close
}

it('does not transmit non-member text', async () => {
  getEntitlements.mockResolvedValueOnce({ tier: 'free', membershipActive: false, membershipStatus: 'inactive' })
  await mount()
  await vi.waitFor(() => expect(document.body.textContent).toContain('仅限会员'))
  expect(fetchMock).not.toHaveBeenCalled()
})

it('previews first and saves reminders only on explicit confirmation', async () => {
  await mount()
  await vi.waitFor(() => expect(document.querySelectorAll('input[type=date]')).toHaveLength(2))
  expect(createTask).not.toHaveBeenCalled()
  document.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }))
  await vi.waitFor(() => expect(createTask).toHaveBeenCalledTimes(2))
  expect(createTask).toHaveBeenNthCalledWith(1, expect.objectContaining({ dueDate: '2026-12-18', isReminderOn: true }))
  expect(createTask).toHaveBeenNthCalledWith(2, expect.objectContaining({ title: '买牛奶', isReminderOn: false }))
})

it('discards the preview on session change', async () => {
  const close = await mount()
  await vi.waitFor(() => expect(document.querySelectorAll('input[type=date]')).toHaveLength(2))
  sessionId.value = 'session-2'
  expect(close).toHaveBeenCalledWith(false)
  expect(createTask).not.toHaveBeenCalled()
})
