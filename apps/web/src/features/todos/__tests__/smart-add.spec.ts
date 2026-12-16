import { afterEach, expect, it, vi } from 'vitest'
import { createApp, nextTick, ref } from 'vue'
import SmartAddDialog from '../SmartAddDialog.vue'

const sessionId = ref('session-1')
const createTask = vi.fn(async () => true)
const authorizeSmartAdd = vi.fn()
const getEntitlements = vi.fn(async () => ({ tier: 'member', membershipActive: true, membershipStatus: 'active' }))
vi.mock('../store', () => ({
  useTodoStore: () => ({ activeUid: 'member1', createTask }),
}))
vi.mock('@/features/auth', () => ({
  sharedTokenManager: {
    getAccessToken: async () => 'test-only',
  },
  useAuth: () => ({
    authorizeSmartAdd,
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
    {
      title: '开会',
      date: '2026-12-18',
      time: '09:00',
      important: true,
    },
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
  text.value = '明天九点开会并标为重要，再买牛奶'
  text.dispatchEvent(new Event('input'))
  await nextTick()
  document.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }))
  return close
}

function quote(authorized: boolean, maxMicroPoints = 5000) {
  return {
    tier: 'member',
    membershipActive: true,
    membershipStatus: 'active',
    smartAddPoints: { authorized, maxMicroPoints },
  }
}

it('asks for a separate grant before sending text', async () => {
  getEntitlements.mockResolvedValueOnce(quote(false))
  await mount()
  await vi.waitFor(() => expect(document.body.textContent).toContain('授权使用 AI 点数'))
  document.querySelector<HTMLButtonElement>('fieldset button')!.click()
  expect(authorizeSmartAdd).toHaveBeenCalledOnce()
  expect(fetchMock).not.toHaveBeenCalled()
})

it('confirms changed prices again, displays the receipt and saves without a second charge', async () => {
  getEntitlements.mockResolvedValueOnce(quote(true)).mockResolvedValueOnce(quote(true, 6000)).mockResolvedValueOnce(quote(true, 6000))
  fetchMock.mockResolvedValueOnce(Response.json({
    tasks: [
      { title: '开会', date: '', time: '' },
    ],
    chargedMicroPoints: 250,
  }, {
    headers: { 'Yunle-Todo-Subject': 'member1' },
  }))
  await mount()
  const submit = () => document.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }))
  await vi.waitFor(() => expect(document.body.textContent).toContain('最多使用 5 AI 点'))
  submit()
  await vi.waitFor(() => expect(document.body.textContent).toContain('最多使用 6 AI 点'))
  expect(fetchMock).not.toHaveBeenCalled()
  submit()
  await vi.waitFor(() => expect(document.body.textContent).toContain('已扣 0.25 AI 点'))
  const [, init] = vi.mocked(fetch).mock.calls[0]!
  expect(JSON.parse(String(init?.body))).toMatchObject({
    maxMicroPoints: 6000,
    requestId: expect.stringMatching(/^[a-f0-9-]{36}$/),
  })
  submit()
  await vi.waitFor(() => expect(createTask).toHaveBeenCalledOnce())
  expect(fetchMock).toHaveBeenCalledOnce()
})

it('shows the exact ceiling and never rounds a small charge to zero', async () => {
  getEntitlements.mockResolvedValueOnce(quote(true, 1001)).mockResolvedValueOnce(quote(true, 1001))
  fetchMock.mockResolvedValueOnce(Response.json({
    tasks: [
      { title: '开会', date: '', time: '' },
    ],
    chargedMicroPoints: 1,
  }, {
    headers: { 'Yunle-Todo-Subject': 'member1' },
  }))
  await mount()
  await vi.waitFor(() => expect(document.body.textContent).toContain('最多使用 1.001 AI 点'))
  document.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }))
  await vi.waitFor(() => expect(document.body.textContent).toContain('已扣 0.001 AI 点'))
})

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
  expect(createTask).toHaveBeenNthCalledWith(1, expect.objectContaining({ dueDate: '2026-12-18', isReminderOn: true, important: true }))
  expect(createTask).toHaveBeenNthCalledWith(2, expect.objectContaining({ title: '买牛奶', isReminderOn: false, important: false }))
})

it('saves the reviewed importance for each draft', async () => {
  await mount()
  await vi.waitFor(() => expect(document.querySelectorAll('button[aria-pressed]')).toHaveLength(2))
  const stars = document.querySelectorAll<HTMLButtonElement>('button[aria-pressed]')
  expect(Array.from(stars, star => star.getAttribute('aria-pressed'))).toEqual(['true', 'false'])
  stars.forEach(star => star.click())
  await nextTick()
  document.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }))
  await vi.waitFor(() => expect(createTask).toHaveBeenCalledTimes(2))
  expect(createTask).toHaveBeenNthCalledWith(1, expect.objectContaining({ important: false }))
  expect(createTask).toHaveBeenNthCalledWith(2, expect.objectContaining({ important: true }))
})

it('discards the preview on session change', async () => {
  const close = await mount()
  await vi.waitFor(() => expect(document.querySelectorAll('input[type=date]')).toHaveLength(2))
  sessionId.value = 'session-2'
  expect(close).toHaveBeenCalledWith(false)
  expect(createTask).not.toHaveBeenCalled()
})
