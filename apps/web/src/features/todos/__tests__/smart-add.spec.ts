import { afterEach, expect, it, vi } from 'vitest'
import { createApp, nextTick, ref } from 'vue'
import * as smartAddImageModule from '../smart-add-image'
import SmartAddDialog from '../SmartAddDialog.vue'

const sessionId = ref('session-1')
const activeUid = ref('member1')
const createTask = vi.fn(async () => true)
const getEntitlements = vi.fn<() => Promise<Record<string, unknown>>>(async () => ({
  tier: 'member',
  membershipActive: true,
  membershipStatus: 'active',
  smartAddImage: { enabled: true, maxImageBytes: 1_048_576 },
}))
const showToast = vi.fn()
const mutateTask = vi.fn()
const snapshotsByListId = ref(new Map<string, { list: { membershipInstanceId: string }, tasks: [] }>())
const sharedLists = ref([
  { id: 'team', title: '团队', membershipInstanceId: 'm' },
])
const activeNav = ref<{ type: 'smart', key: string } | { type: 'shared', listId: string }>({ type: 'smart', key: 'today' })

vi.mock('@/features/shared/store', () => ({
  useSharedListsStore: () => ({
    get lists() {
      return sharedLists.value
    },
    get snapshotsByListId() { return snapshotsByListId.value },
    get activeSharedListId() {
      return activeNav.value.type === 'shared'
        ? activeNav.value.listId
        : null
    },
    currentSessionScope: () => ({ uid: activeUid.value, sessionId: sessionId.value }),
    selectedTag: null,
    mutateTask,
  }),
}))
vi.mock('../store', () => ({
  useTodoStore: () => ({
    get activeUid() {
      return activeUid.value
    },
    get activeNav() {
      return activeNav.value
    },
    lists: [
      { id: 'work', title: '工作' },
    ],
    tasks: [
      {
        value: {
          listId: 'work',
          tags: ['汇报', '会议'],
        },
      },
    ],
    createTask,
  }),
}))
vi.mock('../use-toast', () => ({
  useToast: () => ({ showToast }),
}))
vi.mock('@/features/auth', () => ({
  sharedTokenManager: {
    getAccessToken: async () => 'test-only',
  },
  useAuth: () => ({
    startLogin: vi.fn(),
    displayName: ref('会员用户'),
    sessionId,
    uid: ref('member1'),
    isAuthenticated: ref(true),
  }),
}))
vi.mock('@/features/sync/api-client', () => ({
  createTodoApiClient: () => ({ getEntitlements }),
}))

const fetchMock = vi.fn<typeof fetch>(async () => Response.json({
  tasks: [
    {
      title: '开会',
      date: '2026-12-18',
      time: '09:00',
      important: true,
    },
    {
      title: '买牛奶',
      date: '',
      time: '',
      important: false,
    },
  ],
}, {
  headers: { 'Yunle-Todo-Subject': 'member1' },
}))

let app: ReturnType<typeof createApp>

afterEach(() => {
  vi.useRealTimers()
  sessionId.value = 'session-1'
  activeUid.value = 'member1'
  snapshotsByListId.value.clear()
  sharedLists.value = [
    { id: 'team', title: '团队', membershipInstanceId: 'm' },
  ]
  activeNav.value = { type: 'smart', key: 'today' }
  app?.unmount()
  document.body.replaceChildren()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

async function mount(inputText = '明天九点开会并标为重要，再买牛奶', autoSubmit = true) {
  vi.stubGlobal('fetch', fetchMock)
  const close = vi.fn()
  app = createApp(SmartAddDialog, { 'open': true, 'onUpdate:open': close })
  app.mount(document.body.appendChild(document.createElement('div')))
  await nextTick()
  if (inputText) {
    const text = document.querySelector('textarea')!
    text.value = inputText
    text.dispatchEvent(new Event('input'))
    await nextTick()
    if (autoSubmit)
      document.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }))
  }
  return close
}

it.each([
  [402, 'ai_points_insufficient', true],
  [402, 'task_limit_exceeded', false],
  [403, 'ai_points_insufficient', false],
] as const)('only offers account usage for insufficient points (%i %s)', async (status, error, visible) => {
  fetchMock.mockResolvedValueOnce(Response.json({ error, message: '识别未完成' }, { status }))
  await mount()
  await vi.waitFor(() => expect(document.body.textContent).toContain('识别未完成'))
  expect(document.body.textContent?.includes('查看账户余额')).toBe(visible)
  expect(fetchMock).toHaveBeenCalledOnce()
})

it('recognizes in one click without secondary OAuth grant or points UI', async () => {
  await mount()
  await vi.waitFor(() => expect(document.querySelectorAll('input[type=date]')).toHaveLength(2))
  expect(fetchMock).toHaveBeenCalledOnce()
  const [, init] = fetchMock.mock.calls[0]!
  const payload = JSON.parse(String(init?.body)) as Record<string, unknown>
  expect(payload).toMatchObject({
    text: '明天九点开会并标为重要，再买牛奶',
    requestId: expect.stringMatching(/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/),
  })
  expect(payload).not.toHaveProperty('maxMicroPoints')
  expect(document.body.textContent).not.toContain('AI 点')
  expect(document.body.textContent).not.toContain('授权使用')
})

it('preflights non-members on open and never transmits their text', async () => {
  getEntitlements.mockResolvedValueOnce({ tier: 'free', membershipActive: false, membershipStatus: 'inactive' })
  await mount('不应该发出的内容', false)
  await vi.waitFor(() => expect(document.body.textContent).toContain('智能添加仅对会员账号开放'))
  document.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }))
  await nextTick()
  expect(fetchMock).not.toHaveBeenCalled()
})

it('fills example chip into textarea on click', async () => {
  await mount('', false)
  const exampleBtn = Array.from(document.querySelectorAll('button')).find(b => b.textContent?.includes('明早 9 点开会'))
  expect(exampleBtn).toBeDefined()
  exampleBtn!.click()
  await nextTick()
  expect(document.querySelector('textarea')!.value).toContain('明早 9 点开会')
})

it('previews drafts, auto-fills date when picking reminder time, supports add/remove and keeps original text when returning', async () => {
  const close = await mount()
  await vi.waitFor(() => expect(document.querySelectorAll('input[type=date]')).toHaveLength(2))
  expect(createTask).not.toHaveBeenCalled()

  // Picking reminder time on second draft without date auto-fills today's date
  const timeInputs = document.querySelectorAll<HTMLInputElement>('input[type=time]')
  timeInputs[1]!.value = '18:30'
  timeInputs[1]!.dispatchEvent(new Event('input'))
  timeInputs[1]!.dispatchEvent(new Event('change'))
  await nextTick()
  const dateInputs = document.querySelectorAll<HTMLInputElement>('input[type=date]')
  expect(dateInputs[1]!.value).toMatch(/^\d{4}-\d{2}-\d{2}$/)

  // Clear date on second draft clears reminder time too
  const clearDateButtons = document.querySelectorAll<HTMLButtonElement>('button[aria-label="清除日期"]')
  clearDateButtons[1]!.click()
  await nextTick()
  expect(document.querySelectorAll<HTMLInputElement>('input[type=time]')[1]!.value).toBe('')

  // Add a blank draft then return to edit and verify original input is preserved
  const addDraftBtn = Array.from(document.querySelectorAll('button')).find(b => b.textContent?.includes('+ 加一条'))!
  addDraftBtn.click()
  await nextTick()
  expect(document.querySelectorAll('input[type=date]')).toHaveLength(3)

  const backBtn = Array.from(document.querySelectorAll('button')).find(b => b.textContent?.includes('返回修改'))!
  backBtn.click()
  await nextTick()
  expect(document.querySelector('textarea')!.value).toBe('明天九点开会并标为重要，再买牛奶')

  // Recognize again and save reviewed drafts
  document.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }))
  await vi.waitFor(() => expect(document.querySelectorAll('input[type=date]')).toHaveLength(2))
  const stars = document.querySelectorAll<HTMLButtonElement>('button[aria-pressed]')
  expect(Array.from(stars, star => star.getAttribute('aria-pressed'))).toEqual(['true', 'false'])
  stars.forEach(star => star.click())
  await nextTick()

  document.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }))
  await vi.waitFor(() => expect(createTask).toHaveBeenCalledTimes(2))
  expect(createTask).toHaveBeenNthCalledWith(1, expect.objectContaining({ dueDate: '2026-12-18', isReminderOn: true, important: false }))
  expect(createTask).toHaveBeenNthCalledWith(2, expect.objectContaining({ title: '买牛奶', isReminderOn: false, important: true }))
  expect(close).toHaveBeenCalledWith(false)
})

it('discards the preview on session change and revokes any attached image preview URL', async () => {
  const revokeSpy = vi.fn()
  vi.stubGlobal('URL', {
    ...URL,
    createObjectURL: () => 'blob:preview-session-1',
    revokeObjectURL: revokeSpy,
  })
  vi.spyOn(smartAddImageModule, 'compressImageForSmartAdd').mockResolvedValueOnce({
    dataUrl: 'data:image/jpeg;base64,/9j/4AAQ',
    previewUrl: 'blob:preview-session-1',
    name: 'note.png',
    width: 800,
    height: 600,
    sizeBytes: 2048,
  })

  const close = await mount('明天开会', false)
  await vi.waitFor(() => expect(getEntitlements).toHaveBeenCalled())
  await nextTick()

  const fileInput = document.querySelector<HTMLInputElement>('input[type="file"]')!
  const file = new File([
    new Uint8Array([1, 2, 3]),
  ], 'note.png', { type: 'image/png' })
  Object.defineProperty(fileInput, 'files', {
    value: [file],
    configurable: true,
  })
  fileInput.dispatchEvent(new Event('change'))
  await vi.waitFor(() => expect(document.body.textContent).toContain('note.png'))

  document.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }))
  await vi.waitFor(() => expect(document.querySelectorAll('input[type=date]')).toHaveLength(2))

  sessionId.value = 'session-2'
  expect(close).toHaveBeenCalledWith(false)
  expect(createTask).not.toHaveBeenCalled()
  expect(revokeSpy).toHaveBeenCalledWith('blob:preview-session-1')
})

it('fails closed for vision when capability is missing, disabled, or preflight fails', async () => {
  for (const snapshot of [
    { tier: 'member', membershipActive: true, membershipStatus: 'active' },
    {
      tier: 'member',
      membershipActive: true,
      membershipStatus: 'active',
      smartAddImage: { enabled: false, maxImageBytes: 1_048_576 },
    },
  ]) {
    getEntitlements.mockResolvedValueOnce(snapshot)
    await mount('', false)
    await vi.waitFor(() => expect(getEntitlements).toHaveBeenCalled())
    await nextTick()
    const uploadBtn = Array.from(document.querySelectorAll('button')).find(b => b.textContent?.includes('识图添加'))!
    expect(uploadBtn.disabled).toBe(true)

    const textarea = document.querySelector('textarea')!
    const imgFile = new File([
      new Uint8Array([1, 2, 3]),
    ], 'shot.png', { type: 'image/png' })
    const pasteEvent = new Event('paste', { bubbles: true, cancelable: true }) as ClipboardEvent
    Object.defineProperty(pasteEvent, 'clipboardData', {
      value: {
        items: [
          {
            kind: 'file',
            type: 'image/png',
            getAsFile: () => imgFile,
          },
        ],
        files: [imgFile],
      },
    })
    textarea.dispatchEvent(pasteEvent)
    await vi.waitFor(() => expect(document.body.textContent).toContain('当前服务端暂未开启云端识图功能'))
    expect(fetchMock).not.toHaveBeenCalled()
    app.unmount()
    document.body.replaceChildren()
  }

  getEntitlements.mockRejectedValueOnce(new Error('network'))
  await mount('', false)
  await vi.waitFor(() => expect(getEntitlements).toHaveBeenCalled())
  await nextTick()
  const uploadBtn = Array.from(document.querySelectorAll('button')).find(b => b.textContent?.includes('识图添加'))!
  expect(uploadBtn.disabled).toBe(true)
})

it('supports image-only and image+text attach via paste/drop while preserving plain text paste and keeping image on back-to-edit', async () => {
  vi.spyOn(smartAddImageModule, 'compressImageForSmartAdd').mockResolvedValue({
    dataUrl: 'data:image/jpeg;base64,/9j/4AAQSkZJRg==',
    previewUrl: 'data:image/jpeg;base64,/9j/4AAQSkZJRg==',
    name: 'schedule.png',
    width: 1200,
    height: 900,
    sizeBytes: 4096,
  })

  await mount('', false)
  await vi.waitFor(() => expect(getEntitlements).toHaveBeenCalled())
  await nextTick()

  const textarea = document.querySelector('textarea')!
  // Plain text paste is not prevented
  const textPaste = new Event('paste', { bubbles: true, cancelable: true }) as ClipboardEvent
  Object.defineProperty(textPaste, 'clipboardData', {
    value: { items: [], files: [] },
  })
  expect(textarea.dispatchEvent(textPaste)).toBe(true)

  // Drop an image onto the dropzone
  const dropFile = new File([
    new Uint8Array([1, 2, 3]),
  ], 'schedule.png', { type: 'image/png' })
  const dropZone = textarea.parentElement!
  const dropEvent = new Event('drop', { bubbles: true, cancelable: true }) as DragEvent
  Object.defineProperty(dropEvent, 'dataTransfer', {
    value: {
      items: [
        {
          kind: 'file',
          type: 'image/png',
          getAsFile: () => dropFile,
        },
      ],
      files: [dropFile],
    },
  })
  dropZone.dispatchEvent(dropEvent)
  await vi.waitFor(() => expect(document.body.textContent).toContain('schedule.png'))

  // Submit image-only without text
  document.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }))
  await vi.waitFor(() => expect(document.querySelectorAll('input[type=date]')).toHaveLength(2))
  const firstPayload = JSON.parse(String(fetchMock.mock.calls[0]![1]?.body)) as Record<string, unknown>
  expect(firstPayload.image).toBe('data:image/jpeg;base64,/9j/4AAQSkZJRg==')
  expect(firstPayload).not.toHaveProperty('text')

  // Return to edit preserves attached image
  const backBtn = Array.from(document.querySelectorAll('button')).find(b => b.textContent?.includes('返回修改'))!
  backBtn.click()
  await nextTick()
  expect(document.body.textContent).toContain('schedule.png')

  // Add optional note and submit image + text
  const noteInput = document.querySelector('textarea')!
  noteInput.value = '只保留开会'
  noteInput.dispatchEvent(new Event('input'))
  await nextTick()
  document.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }))
  await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2))
  const secondPayload = JSON.parse(String(fetchMock.mock.calls[1]![1]?.body)) as Record<string, unknown>
  expect(secondPayload.text).toBe('只保留开会')
  expect(secondPayload.image).toBe('data:image/jpeg;base64,/9j/4AAQSkZJRg==')
})

it('guards against out-of-order compression races and removal during compression', async () => {
  const revokeSpy = vi.fn()
  vi.stubGlobal('URL', {
    ...URL,
    createObjectURL: () => 'blob:unused',
    revokeObjectURL: revokeSpy,
  })

  let resolveA!: (value: smartAddImageModule.PreparedSmartAddImage) => void
  let resolveB!: (value: smartAddImageModule.PreparedSmartAddImage) => void
  const compressSpy = vi.spyOn(smartAddImageModule, 'compressImageForSmartAdd')
  compressSpy
    .mockImplementationOnce(() => new Promise(resolve => (resolveA = resolve)))
    .mockImplementationOnce(() => new Promise(resolve => (resolveB = resolve)))

  await mount('', false)
  await vi.waitFor(() => expect(getEntitlements).toHaveBeenCalled())
  await nextTick()

  const fileInput = document.querySelector<HTMLInputElement>('input[type="file"]')!
  const fileA = new File([
    new Uint8Array([1]),
  ], 'slow-a.png', { type: 'image/png' })
  const fileB = new File([
    new Uint8Array([2]),
  ], 'fast-b.png', { type: 'image/png' })

  Object.defineProperty(fileInput, 'files', {
    value: [fileA],
    configurable: true,
  })
  fileInput.dispatchEvent(new Event('change'))
  Object.defineProperty(fileInput, 'files', {
    value: [fileB],
    configurable: true,
  })
  fileInput.dispatchEvent(new Event('change'))

  // B finishes first
  resolveB({
    dataUrl: 'data:image/jpeg;base64,BBBB',
    previewUrl: 'blob:preview-b',
    name: 'fast-b.png',
    width: 400,
    height: 300,
    sizeBytes: 1024,
  })
  await vi.waitFor(() => expect(document.body.textContent).toContain('fast-b.png'))

  // A finishes later -> must be ignored and revoked, never overwriting B
  resolveA({
    dataUrl: 'data:image/jpeg;base64,AAAA',
    previewUrl: 'blob:preview-a',
    name: 'slow-a.png',
    width: 400,
    height: 300,
    sizeBytes: 1024,
  })
  await nextTick()
  expect(revokeSpy).toHaveBeenCalledWith('blob:preview-a')
  expect(document.body.textContent).toContain('fast-b.png')
  expect(document.body.textContent).not.toContain('slow-a.png')
})

it('compressImageForSmartAdd flattens onto white canvas, respects server maxBytes, and rejects oversized sources', async () => {
  const { compressImageForSmartAdd, resolveEffectiveImageLimit } = smartAddImageModule
  expect(resolveEffectiveImageLimit(undefined)).toBe(1_048_576)
  expect(resolveEffectiveImageLimit(500_000)).toBe(500_000)
  expect(resolveEffectiveImageLimit(5_000_000)).toBe(1_048_576)

  const huge = new File([
    new Uint8Array([1]),
  ], 'huge.jpg', { type: 'image/jpeg' })
  Object.defineProperty(huge, 'size', { value: 21 * 1024 * 1024 })
  await expect(compressImageForSmartAdd(huge)).rejects.toThrow('20 MB')

  const closeBitmap = vi.fn()
  vi.stubGlobal('createImageBitmap', vi.fn(async () => ({
    width: 3072,
    height: 1536,
    close: closeBitmap,
  })))
  const fillRect = vi.fn()
  const drawImage = vi.fn()
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
    fillStyle: '',
    fillRect,
    drawImage,
  } as unknown as CanvasRenderingContext2D)
  const toBlobSpy = vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation((cb) => {
    // Emit small JPEG payload (with SOI/EOI) fitting under limit
    cb(new Blob([
      Uint8Array.from([
        0xFF,
        0xD8,
        0xFF,
        0xE0,
        0x00,
        0x04,
        0xFF,
        0xD9,
      ]),
    ], { type: 'image/jpeg' }))
  })
  vi.stubGlobal('URL', {
    ...URL,
    createObjectURL: () => 'blob:prepared',
  })

  const sample = new File([
    new Uint8Array([1, 2, 3, 4]),
  ], 'poster.png', { type: 'image/png' })
  const prepared = await compressImageForSmartAdd(sample, { maxBytes: 512_000 })
  expect(prepared.width).toBe(1536)
  expect(prepared.height).toBe(768)
  expect(prepared.dataUrl).toMatch(/^data:image\/jpeg;base64,/)
  expect(fillRect).toHaveBeenCalledWith(0, 0, 1536, 768)
  expect(closeBitmap).toHaveBeenCalledOnce()
  expect(toBlobSpy).toHaveBeenCalledWith(expect.any(Function), 'image/jpeg', 0.85)
})

it('times out even when response headers arrive before a stalled body', async () => {
  vi.useFakeTimers()
  await mount('明早开会', false)
  await vi.advanceTimersByTimeAsync(0)

  fetchMock.mockImplementationOnce(async () => ({
    ok: true,
    status: 200,
    headers: new Headers({ 'Yunle-Todo-Subject': 'member1' }),
    json: () => new Promise(() => {}),
  }) as unknown as Response)

  document.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }))
  await vi.advanceTimersByTimeAsync(0)
  await vi.advanceTimersByTimeAsync(45_001)
  await nextTick()

  expect(document.body.textContent).toContain('识别超时，请稍后重试')
  const submitBtn = Array.from(document.querySelectorAll('button')).find(b => b.getAttribute('type') === 'submit')
  expect(submitBtn?.disabled).toBe(false)
})

it('revokes pending compressed image when session switches during compression', async () => {
  const revokeSpy = vi.fn()
  vi.stubGlobal('URL', {
    ...URL,
    createObjectURL: () => 'blob:unused',
    revokeObjectURL: revokeSpy,
  })

  let resolvePending!: (value: smartAddImageModule.PreparedSmartAddImage) => void
  vi.spyOn(smartAddImageModule, 'compressImageForSmartAdd').mockImplementationOnce(
    () => new Promise(resolve => (resolvePending = resolve)),
  )

  const close = await mount('', false)
  await vi.waitFor(() => expect(getEntitlements).toHaveBeenCalled())
  await nextTick()

  const fileInput = document.querySelector<HTMLInputElement>('input[type="file"]')!
  const file = new File([
    new Uint8Array([1]),
  ], 'switch-race.png', { type: 'image/png' })
  Object.defineProperty(fileInput, 'files', {
    value: [file],
    configurable: true,
  })
  fileInput.dispatchEvent(new Event('change'))
  await nextTick()

  sessionId.value = 'session-2'
  await nextTick()
  expect(close).toHaveBeenCalledWith(false)

  resolvePending({
    dataUrl: 'data:image/jpeg;base64,LATE',
    previewUrl: 'blob:late-after-switch',
    name: 'switch-race.png',
    width: 400,
    height: 300,
    sizeBytes: 1024,
  })
  await nextTick()
  await Promise.resolve()

  expect(revokeSpy).toHaveBeenCalledWith('blob:late-after-switch')
  expect(document.body.textContent).not.toContain('switch-race.png')
})

it('keeps the unsaved shared draft with stable IDs and does not repeat personal saves or recognition', async () => {
  mutateTask.mockResolvedValueOnce(null).mockResolvedValueOnce({ id: 'ok' })
  const close = await mount()
  const targets = () => document.querySelectorAll<HTMLSelectElement>('select[aria-label="所属清单"]')
  await vi.waitFor(() => expect(targets()).toHaveLength(2))
  expect(targets()[0]!.value).toBe('p:work')
  expect(targets()[1]!.value).toBe('p:')
  targets()[1]!.value = 's:team:m'
  targets()[1]!.dispatchEvent(new Event('change'))
  await nextTick()
  expect(document.body.textContent).toContain('成员可见')
  const submit = () => document.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }))
  submit()
  await vi.waitFor(() => expect(targets()).toHaveLength(1))
  expect(document.body.textContent).toContain('已保存前 1 条待办，剩余 1 条未保存')
  expect(createTask).toHaveBeenCalledWith(expect.objectContaining({ listId: 'work' }))
  submit()
  await vi.waitFor(() => expect(close).toHaveBeenCalledWith(false))
  expect(createTask).toHaveBeenCalledOnce()
  expect(fetchMock).toHaveBeenCalledOnce()
  expect(mutateTask.mock.calls[0]).toEqual(mutateTask.mock.calls[1])
  expect(mutateTask.mock.calls[0]![1].value).not.toHaveProperty('reminderDateTime')
  expect(showToast).toHaveBeenCalledWith({ message: '已添加 2 条待办', tone: 'success' })
})

it('rotates mutationId while keeping taskId when editing a failed shared draft', async () => {
  mutateTask.mockResolvedValueOnce(null).mockResolvedValueOnce({ id: 'ok' })
  const close = await mount()
  const targets = () => document.querySelectorAll<HTMLSelectElement>('select[aria-label="所属清单"]')
  await vi.waitFor(() => expect(targets()).toHaveLength(2))
  targets()[1]!.value = 's:team:m'
  targets()[1]!.dispatchEvent(new Event('change'))
  await nextTick()

  const submit = () => document.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }))
  submit()
  await vi.waitFor(() => expect(targets()).toHaveLength(1))

  const titleInput = document.querySelector<HTMLInputElement>('input[aria-label="待办标题"]')!
  titleInput.value = '买燕麦奶'
  titleInput.dispatchEvent(new Event('input'))
  await nextTick()

  submit()
  await vi.waitFor(() => expect(close).toHaveBeenCalledWith(false))
  expect(mutateTask).toHaveBeenCalledTimes(2)
  expect(mutateTask.mock.calls[1]![1].taskId).toBe(mutateTask.mock.calls[0]![1].taskId)
  expect(mutateTask.mock.calls[1]![1].mutationId).not.toBe(mutateTask.mock.calls[0]![1].mutationId)
  expect(mutateTask.mock.calls[1]![1].value.title).toBe('买燕麦奶')
})

it('clears reminder time and inherited tags and rotates IDs when switching targets', async () => {
  mutateTask.mockResolvedValueOnce(null).mockResolvedValueOnce({ id: 'ok' })
  const close = await mount()
  const targets = () => document.querySelectorAll<HTMLSelectElement>('select[aria-label="所属清单"]')
  await vi.waitFor(() => expect(targets()).toHaveLength(2))

  // First draft matched 'work' and inherited '#汇报'. Switching it to shared clears inherited and time.
  expect(document.body.textContent).toContain('#汇报')
  targets()[0]!.value = 's:team:m'
  targets()[0]!.dispatchEvent(new Event('change'))
  await nextTick()
  expect(document.body.textContent).not.toContain('#汇报')

  // Clear date on the shared draft; hidden time must not block validation.
  document.querySelector<HTMLButtonElement>('button[aria-label="清除日期"]')!.click()
  await nextTick()

  // Remove 2nd draft so only the shared draft submits.
  document.querySelectorAll<HTMLButtonElement>('button[aria-label="移除"]')[1]!.click()
  await nextTick()

  const submit = () => document.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }))
  submit()
  await vi.waitFor(() => expect(document.body.textContent).toContain('共享待办保存失败'))
  const firstCall = mutateTask.mock.calls[0]![1]

  // Switch to personal and back to shared to verify both taskId and mutationId rotate.
  targets()[0]!.value = 'p:work'
  targets()[0]!.dispatchEvent(new Event('change'))
  await nextTick()
  targets()[0]!.value = 's:team:m'
  targets()[0]!.dispatchEvent(new Event('change'))
  await nextTick()

  submit()
  await vi.waitFor(() => expect(close).toHaveBeenCalledWith(false))
  const secondCall = mutateTask.mock.calls[1]![1]
  expect(secondCall.taskId).not.toBe(firstCall.taskId)
  expect(secondCall.mutationId).not.toBe(firstCall.mutationId)
})

it('blocks stale membership and missing shared list until user reselects', async () => {
  mutateTask.mockResolvedValue({ id: 'ok' })
  const close = await mount()
  const targets = () => document.querySelectorAll<HTMLSelectElement>('select[aria-label="所属清单"]')
  await vi.waitFor(() => expect(targets()).toHaveLength(2))
  document.querySelectorAll<HTMLButtonElement>('button[aria-label="移除"]')[0]!.click()
  await nextTick()

  targets()[0]!.value = 's:team:m'
  targets()[0]!.dispatchEvent(new Event('change'))
  await nextTick()

  snapshotsByListId.value.set('team', {
    list: { membershipInstanceId: 'm' },
    tasks: [],
  })
  sharedLists.value = [
    { id: 'team', title: '团队', membershipInstanceId: 'm2' },
  ]
  await nextTick()
  expect(document.body.textContent).toContain('共享清单不可用，请重选')
  document.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }))
  await nextTick()
  expect(mutateTask).not.toHaveBeenCalled()
  snapshotsByListId.value.clear()
  await nextTick()
  expect(document.body.textContent).toContain('成员已变更，请重选')

  const submit = () => document.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }))
  submit()
  await vi.waitFor(() => expect(document.body.textContent).toContain('共享清单成员状态已改变'))
  expect(mutateTask).not.toHaveBeenCalled()

  targets()[0]!.value = 's:team:m2'
  targets()[0]!.dispatchEvent(new Event('change'))
  await nextTick()
  submit()
  await vi.waitFor(() => expect(close).toHaveBeenCalledWith(false))
  expect(mutateTask).toHaveBeenCalledWith('team', expect.objectContaining({ membershipInstanceId: 'm2' }))
})

it('shows unavailable shared list option when removed and recovers after switching to inbox', async () => {
  const close = await mount()
  const targets = () => document.querySelectorAll<HTMLSelectElement>('select[aria-label="所属清单"]')
  await vi.waitFor(() => expect(targets()).toHaveLength(2))
  document.querySelectorAll<HTMLButtonElement>('button[aria-label="移除"]')[0]!.click()
  await nextTick()

  targets()[0]!.value = 's:team:m'
  targets()[0]!.dispatchEvent(new Event('change'))
  await nextTick()

  sharedLists.value = []
  await nextTick()
  expect(document.body.textContent).toContain('共享清单不可用，请重选')

  const submit = () => document.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }))
  submit()
  await vi.waitFor(() => expect(document.body.textContent).toContain('共享清单成员状态已改变'))
  expect(mutateTask).not.toHaveBeenCalled()

  targets()[0]!.value = 'p:'
  targets()[0]!.dispatchEvent(new Event('change'))
  await nextTick()
  submit()
  await vi.waitFor(() => expect(close).toHaveBeenCalledWith(false))
  expect(createTask).toHaveBeenCalledOnce()
})

it('aborts remaining draft saves immediately if session switches mid-batch', async () => {
  let resolveFirst!: (value: boolean) => void
  createTask.mockImplementationOnce(() => new Promise(resolve => (resolveFirst = resolve)))
  const close = await mount()
  const targets = () => document.querySelectorAll<HTMLSelectElement>('select[aria-label="所属清单"]')
  await vi.waitFor(() => expect(targets()).toHaveLength(2))

  document.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }))
  await vi.waitFor(() => expect(createTask).toHaveBeenCalledOnce())

  sessionId.value = 'session-2'
  await nextTick()
  resolveFirst(true)
  await Promise.resolve()
  await nextTick()

  expect(close).toHaveBeenCalledWith(false)
  expect(createTask).toHaveBeenCalledOnce()
  expect(showToast).not.toHaveBeenCalled()
  expect(close).toHaveBeenCalledOnce()
})

it('creates drafts directly by line without calling AI, supports non-members, and keeps text when returning', async () => {
  getEntitlements.mockResolvedValueOnce({ tier: 'free', membershipActive: false, membershipStatus: 'inactive' })
  const close = await mount('开会\n\n买牛奶\r\n取快递', false)
  await vi.waitFor(() => expect(document.body.textContent).toContain('智能添加仅对会员账号开放'))

  const directBtn = document.querySelector<HTMLButtonElement>('[data-testid="smart_add.direct_add_button"]')!
  expect(directBtn).not.toBeNull()
  expect(directBtn.disabled).toBe(false)

  directBtn.click()
  await nextTick()

  expect(fetchMock).not.toHaveBeenCalled()
  expect(document.body.textContent).toContain('待添加 3 条待办')
  expect(document.body.textContent).not.toContain('已识别 3 条待办')

  const backBtn = Array.from(document.querySelectorAll('button')).find(b => b.textContent?.trim() === '返回修改')!
  backBtn.click()
  await nextTick()
  expect(document.querySelector('textarea')!.value).toBe('开会\n\n买牛奶\r\n取快递')

  document.querySelector<HTMLButtonElement>('[data-testid="smart_add.direct_add_button"]')!.click()
  await nextTick()
  expect(document.body.textContent).toContain('待添加 3 条待办')

  document.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }))
  await vi.waitFor(() => expect(close).toHaveBeenCalledWith(false))
  expect(createTask).toHaveBeenCalledTimes(3)
})

it('disables direct add when an image is attached and shows error for lines over 200 chars', async () => {
  vi.spyOn(smartAddImageModule, 'compressImageForSmartAdd').mockResolvedValueOnce({
    dataUrl: 'data:image/jpeg;base64,/9j/4AAQ',
    previewUrl: 'data:image/jpeg;base64,/9j/4AAQ',
    name: 'note.png',
    width: 800,
    height: 600,
    sizeBytes: 2048,
  })

  await mount('字'.repeat(201), false)
  await vi.waitFor(() => expect(getEntitlements).toHaveBeenCalled())
  await nextTick()

  const directBtn = document.querySelector<HTMLButtonElement>('[data-testid="smart_add.direct_add_button"]')!
  expect(directBtn.disabled).toBe(false)
  directBtn.click()
  await nextTick()
  expect(document.body.textContent).toContain('单条待办标题不能超过 200 个字符')
  expect(fetchMock).not.toHaveBeenCalled()

  const fileInput = document.querySelector<HTMLInputElement>('input[type="file"]')!
  const file = new File([
    new Uint8Array([1, 2, 3]),
  ], 'note.png', { type: 'image/png' })
  Object.defineProperty(fileInput, 'files', {
    value: [file],
    configurable: true,
  })
  fileInput.dispatchEvent(new Event('change'))
  await vi.waitFor(() => expect(document.body.textContent).toContain('note.png'))
  expect(document.querySelector<HTMLButtonElement>('[data-testid="smart_add.direct_add_button"]')!.disabled).toBe(true)
})
