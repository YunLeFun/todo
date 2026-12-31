import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { completionSoundEnabled, playCompletionSound } from '@/features/completion-sound'
import { createMemoryStorage } from '@/features/sync'
import { GUEST_PARTITION, useTodoStore } from '../store'

beforeEach(() => {
  setActivePinia(createPinia())
})

afterEach(() => {
  completionSoundEnabled.value = true
  vi.restoreAllMocks()
})

async function setup() {
  const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined)
  const store = useTodoStore()
  const storage = createMemoryStorage()
  store.configureDeps({
    storage,
    getAuthSnapshot: () => ({ status: 'guest', uid: null }),
  })
  await store.switchPartition(null)
  await store.createTask({ title: '写周报' })
  return {
    play,
    store,
    storage,
    id: store.tasks[0]!.id,
  }
}

it('only chimes for a successfully checked step while sound is enabled', async () => {
  const { play, store, id } = await setup()
  await store.addChecklistItem(id, '步骤')
  expect(await store.toggleChecklistItem(id, 9)).toBe(false)
  expect(play).not.toHaveBeenCalled()
  await store.toggleChecklistItem(id, 0)
  expect(play).toHaveBeenCalledTimes(1)
  await store.toggleChecklistItem(id, 0)
  completionSoundEnabled.value = false
  await store.toggleChecklistItem(id, 0)
  expect(play).toHaveBeenCalledTimes(1)
})

it('chimes once after a committed completion, never for repeats, undo, reopen or disabled sound', async () => {
  const { play, store, id } = await setup()
  expect(completionSoundEnabled.value).toBe(true)
  const [result] = await Promise.all([
    store.completeTask(id),
    store.completeTask(id),
  ])
  expect(play).toHaveBeenCalledTimes(1)
  await store.undoCompleteTask(id, result!.seq, result!.previousStatus)
  expect(play).toHaveBeenCalledTimes(1)
  await store.updateTask(id, { status: 'completed' })
  await store.toggleTaskComplete(id)
  expect(play).toHaveBeenCalledTimes(2)
  completionSoundEnabled.value = false
  await store.toggleTaskComplete(id)
  expect(play).toHaveBeenCalledTimes(2)
})

it('stays silent on storage errors, background refresh and partition changes', async () => {
  const { play, store, id, storage } = await setup()
  vi.spyOn(storage, 'enqueueMutationBatch').mockRejectedValueOnce(new Error('write failed'))
  await expect(store.completeTask(id)).rejects.toThrow('write failed')
  const record = (await storage.getRecord!(GUEST_PARTITION, id))!
  await storage.putRecords(GUEST_PARTITION, [
    {
      ...record,
      value: { ...record.value!, status: 'completed' },
    },
  ])
  await store.refreshFromStorage()
  expect(store.tasks[0]!.value.status).toBe('completed')
  await store.toggleTaskComplete(id)
  await Promise.all([
    store.completeTask(id),
    store.switchPartition('other'),
  ])
  await store.switchPartition(null)
  expect(play).not.toHaveBeenCalled()
})

it('coalesces rapid clicks and plays once for a batch only if it changed tasks', async () => {
  const { play, store, id } = await setup()
  await Promise.all([
    store.toggleTaskComplete(id),
    store.toggleTaskComplete(id),
  ])
  expect(store.tasks[0]!.value.status).toBe('completed')
  expect(play).toHaveBeenCalledTimes(1)
  await store.createTask({ title: '第二项' })
  const ids = store.tasks.map(task => task.id)
  await store.batchSetTasksCompleted(ids, false)
  await store.batchSetTasksCompleted(ids, true)
  await store.batchSetTasksCompleted(ids, true)
  expect(play).toHaveBeenCalledTimes(2)
})

it('isolates playback failures from the write', () => {
  const player = new Audio()
  vi.spyOn(player, 'play').mockRejectedValue(new Error('blocked'))
  expect(() => playCompletionSound(player)).not.toThrow()
})

it('waits for pending AudioContext resume and decode before playing', async () => {
  vi.resetModules()
  let resolveResume!: () => void
  let resolveDecode!: (buffer: AudioBuffer) => void
  let markDecodeStarted!: () => void
  const decodeStarted = new Promise<void>((resolve) => {
    markDecodeStarted = resolve
  })
  const start = vi.fn()
  const mockCtx = {
    state: 'suspended' as AudioContextState,
    destination: {},
    resume: vi.fn(() => new Promise<void>((resolve) => {
      resolveResume = () => {
        mockCtx.state = 'running'
        resolve()
      }
    })),
    decodeAudioData: vi.fn(() => {
      markDecodeStarted()
      return new Promise<AudioBuffer>((resolve) => {
        resolveDecode = resolve
      })
    }),
    createBufferSource: vi.fn(() => ({
      buffer: null,
      connect: vi.fn(),
      start,
    })),
    createGain: vi.fn(() => ({
      gain: { value: 0 },
      connect: vi.fn(),
    })),
  }
  const originalAudioContext = window.AudioContext
  const originalFetch = globalThis.fetch
  const fallbackPlay = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined)
  window.AudioContext = function MockAudioContext() {
    return mockCtx
  } as unknown as typeof AudioContext
  globalThis.fetch = vi.fn().mockResolvedValue({
    ok: true,
    arrayBuffer: async () => new ArrayBuffer(8),
  }) as unknown as typeof fetch

  try {
    const sound = await import('@/features/completion-sound')
    sound.unlockCompletionSound()
    sound.playCompletionSound(undefined, {
      isCurrent: () => true,
    })
    await decodeStarted
    expect(start).not.toHaveBeenCalled()
    expect(fallbackPlay).not.toHaveBeenCalled()

    resolveResume()
    resolveDecode({} as AudioBuffer)
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(start).toHaveBeenCalledTimes(1)
    expect(fallbackPlay).not.toHaveBeenCalled()
  }
  finally {
    window.AudioContext = originalAudioContext
    globalThis.fetch = originalFetch
  }
})

it('suppresses deferred playback when the originating session changes during decode', async () => {
  vi.resetModules()
  let resolveDecode!: (buffer: AudioBuffer) => void
  let markDecodeStarted!: () => void
  const decodeStarted = new Promise<void>((resolve) => {
    markDecodeStarted = resolve
  })
  let current = true
  const start = vi.fn()
  const mockCtx = {
    state: 'running' as AudioContextState,
    destination: {},
    resume: vi.fn().mockResolvedValue(undefined),
    decodeAudioData: vi.fn(() => {
      markDecodeStarted()
      return new Promise<AudioBuffer>((resolve) => {
        resolveDecode = resolve
      })
    }),
    createBufferSource: vi.fn(() => ({
      buffer: null,
      connect: vi.fn(),
      start,
    })),
    createGain: vi.fn(() => ({
      gain: { value: 0 },
      connect: vi.fn(),
    })),
  }
  const originalAudioContext = window.AudioContext
  const originalFetch = globalThis.fetch
  const fallbackPlay = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined)
  window.AudioContext = function MockAudioContext() {
    return mockCtx
  } as unknown as typeof AudioContext
  globalThis.fetch = vi.fn().mockResolvedValue({
    ok: true,
    arrayBuffer: async () => new ArrayBuffer(8),
  }) as unknown as typeof fetch

  try {
    const sound = await import('@/features/completion-sound')
    sound.unlockCompletionSound()
    sound.playCompletionSound(undefined, {
      isCurrent: () => current,
    })
    await decodeStarted
    current = false
    resolveDecode({} as AudioBuffer)
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(start).not.toHaveBeenCalled()
    expect(fallbackPlay).not.toHaveBeenCalled()
  }
  finally {
    window.AudioContext = originalAudioContext
    globalThis.fetch = originalFetch
  }
})

it('falls back to HTML audio when async decoding fails', async () => {
  vi.resetModules()
  let rejectDecode!: (reason?: unknown) => void
  let markDecodeStarted!: () => void
  const decodeStarted = new Promise<void>((resolve) => {
    markDecodeStarted = resolve
  })
  const start = vi.fn()
  const mockCtx = {
    state: 'running' as AudioContextState,
    destination: {},
    resume: vi.fn().mockResolvedValue(undefined),
    decodeAudioData: vi.fn(() => {
      markDecodeStarted()
      return new Promise<AudioBuffer>((_resolve, reject) => {
        rejectDecode = reject
      })
    }),
    createBufferSource: vi.fn(() => ({
      buffer: null,
      connect: vi.fn(),
      start,
    })),
    createGain: vi.fn(() => ({
      gain: { value: 0 },
      connect: vi.fn(),
    })),
  }
  const originalAudioContext = window.AudioContext
  const originalFetch = globalThis.fetch
  const fallbackPlay = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined)
  window.AudioContext = function MockAudioContext() {
    return mockCtx
  } as unknown as typeof AudioContext
  globalThis.fetch = vi.fn().mockResolvedValue({
    ok: true,
    arrayBuffer: async () => new ArrayBuffer(8),
  }) as unknown as typeof fetch

  try {
    const sound = await import('@/features/completion-sound')
    sound.unlockCompletionSound()
    sound.playCompletionSound(undefined, {
      isCurrent: () => true,
    })
    await decodeStarted
    rejectDecode(new Error('decode failed'))
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(start).not.toHaveBeenCalled()
    expect(fallbackPlay).toHaveBeenCalledTimes(1)
  }
  finally {
    window.AudioContext = originalAudioContext
    globalThis.fetch = originalFetch
  }
})

it('coalesces multiple completions queued while AudioContext resume and decode are pending', async () => {
  vi.resetModules()
  let resolveResume!: () => void
  let resolveDecode!: (buffer: AudioBuffer) => void
  let markDecodeStarted!: () => void
  const decodeStarted = new Promise<void>((resolve) => {
    markDecodeStarted = resolve
  })
  const start = vi.fn()
  const mockCtx = {
    state: 'suspended' as AudioContextState,
    destination: {},
    resume: vi.fn(() => new Promise<void>((resolve) => {
      resolveResume = () => {
        mockCtx.state = 'running'
        resolve()
      }
    })),
    decodeAudioData: vi.fn(() => {
      markDecodeStarted()
      return new Promise<AudioBuffer>((resolve) => {
        resolveDecode = resolve
      })
    }),
    createBufferSource: vi.fn(() => ({
      buffer: null,
      connect: vi.fn(),
      start,
    })),
    createGain: vi.fn(() => ({
      gain: { value: 0 },
      connect: vi.fn(),
    })),
  }
  const originalAudioContext = window.AudioContext
  const originalFetch = globalThis.fetch
  const fallbackPlay = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined)
  window.AudioContext = function MockAudioContext() {
    return mockCtx
  } as unknown as typeof AudioContext
  globalThis.fetch = vi.fn().mockResolvedValue({
    ok: true,
    arrayBuffer: async () => new ArrayBuffer(8),
  }) as unknown as typeof fetch

  try {
    const sound = await import('@/features/completion-sound')
    sound.unlockCompletionSound()
    sound.playCompletionSound(undefined, {
      isCurrent: () => true,
    })
    sound.playCompletionSound(undefined, {
      isCurrent: () => true,
    })
    sound.playCompletionSound(undefined, {
      isCurrent: () => true,
    })
    await decodeStarted
    expect(start).not.toHaveBeenCalled()

    resolveResume()
    resolveDecode({} as AudioBuffer)
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(start).toHaveBeenCalledTimes(1)
    expect(fallbackPlay).not.toHaveBeenCalled()
  }
  finally {
    window.AudioContext = originalAudioContext
    globalThis.fetch = originalFetch
  }
})

it('discards stale deferred playback requests after TTL expires', async () => {
  vi.resetModules()
  let now = 1_000
  vi.spyOn(Date, 'now').mockImplementation(() => now)
  let resolveResume!: () => void
  let resolveDecode!: (buffer: AudioBuffer) => void
  let markDecodeStarted!: () => void
  const decodeStarted = new Promise<void>((resolve) => {
    markDecodeStarted = resolve
  })
  const start = vi.fn()
  const mockCtx = {
    state: 'suspended' as AudioContextState,
    destination: {},
    resume: vi.fn(() => new Promise<void>((resolve) => {
      resolveResume = () => {
        mockCtx.state = 'running'
        resolve()
      }
    })),
    decodeAudioData: vi.fn(() => {
      markDecodeStarted()
      return new Promise<AudioBuffer>((resolve) => {
        resolveDecode = resolve
      })
    }),
    createBufferSource: vi.fn(() => ({
      buffer: null,
      connect: vi.fn(),
      start,
    })),
    createGain: vi.fn(() => ({
      gain: { value: 0 },
      connect: vi.fn(),
    })),
  }
  const originalAudioContext = window.AudioContext
  const originalFetch = globalThis.fetch
  const fallbackPlay = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined)
  window.AudioContext = function MockAudioContext() {
    return mockCtx
  } as unknown as typeof AudioContext
  globalThis.fetch = vi.fn().mockResolvedValue({
    ok: true,
    arrayBuffer: async () => new ArrayBuffer(8),
  }) as unknown as typeof fetch

  try {
    const sound = await import('@/features/completion-sound')
    sound.unlockCompletionSound()
    sound.playCompletionSound(undefined, {
      isCurrent: () => true,
    })
    await decodeStarted
    now = 3_500
    resolveResume()
    resolveDecode({} as AudioBuffer)
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(start).not.toHaveBeenCalled()
    expect(fallbackPlay).not.toHaveBeenCalled()
  }
  finally {
    window.AudioContext = originalAudioContext
    globalThis.fetch = originalFetch
  }
})

it('lazily constructs and caches the fallback Audio element only when needed', async () => {
  vi.resetModules()
  const play = vi.fn().mockResolvedValue(undefined)
  function MockAudio() {
    return {
      preload: '',
      volume: 1,
      currentTime: 0,
      play,
    }
  }
  const audioCtor = vi.fn(MockAudio)
  const originalAudio = window.Audio
  window.Audio = audioCtor as unknown as typeof Audio

  try {
    const sound = await import('@/features/completion-sound')
    expect(audioCtor).not.toHaveBeenCalled()

    sound.completionSoundEnabled.value = false
    sound.playCompletionSound()
    expect(audioCtor).not.toHaveBeenCalled()
    expect(play).not.toHaveBeenCalled()

    sound.completionSoundEnabled.value = true
    sound.playCompletionSound()
    sound.playCompletionSound()
    expect(audioCtor).toHaveBeenCalledTimes(1)
    expect(play).toHaveBeenCalledTimes(2)
  }
  finally {
    window.Audio = originalAudio
  }
})
