import { useStorage } from '@vueuse/core'
import chimeUrl from '@/assets/completion.wav'

export const completionSoundEnabled = useStorage('ylf-todo-completion-sound', true, undefined, { writeDefaults: false })

function prepareChime() {
  try {
    const audio = new Audio(chimeUrl)
    audio.preload = 'auto'
    audio.volume = 0.65
    return audio
  }
  catch {
    return null
  }
}

const DEFERRED_PLAY_TTL_MS = 2_000

interface DeferredPlayRequest {
  requestedAt: number
  isCurrent?: () => boolean
}

let chime: HTMLAudioElement | null | undefined
let audioContext: AudioContext | null = null
let decodedBuffer: AudioBuffer | null = null
let decodingPromise: Promise<void> | null = null
let resumePromise: Promise<void> | null = null
let pendingPlay: DeferredPlayRequest | null = null
let flushScheduled = false

function getFallbackChime(): HTMLAudioElement | null {
  if (chime === undefined)
    chime = prepareChime()
  return chime
}

function ensureAudioContext(): AudioContext | null {
  if (typeof window === 'undefined')
    return null
  const Ctor = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
  if (!Ctor)
    return null
  try {
    audioContext ??= new Ctor()
    return audioContext
  }
  catch {
    return null
  }
}

function loadDecodedBuffer(ctx: AudioContext) {
  if (decodedBuffer || decodingPromise || typeof fetch !== 'function')
    return
  decodingPromise = fetch(chimeUrl)
    .then(res => (res.ok
      ? res.arrayBuffer()
      : null))
    .then(data => (data
      ? ctx.decodeAudioData(data)
      : null))
    .then((buffer) => {
      if (buffer)
        decodedBuffer = buffer
    })
    .catch(() => {})
    .finally(() => {
      decodingPromise = null
    })
}

/**
 * Call synchronously inside the initiating user gesture so Safari/WebKit unlocks
 * audio playback before asynchronous IndexedDB or HTTP mutations finish.
 */
export function unlockCompletionSound() {
  if (!completionSoundEnabled.value)
    return
  const ctx = ensureAudioContext()
  if (!ctx)
    return
  try {
    if (ctx.state === 'suspended' && !resumePromise) {
      resumePromise = ctx.resume()
        .catch(() => {})
        .finally(() => {
          resumePromise = null
        })
    }
    loadDecodedBuffer(ctx)
  }
  catch {
    // Ignore autoplay or device audio restrictions.
  }
}

function playBuffer(ctx: AudioContext, buffer: AudioBuffer) {
  const source = ctx.createBufferSource()
  const gain = ctx.createGain()
  source.buffer = buffer
  gain.gain.value = 0.65
  source.connect(gain)
  gain.connect(ctx.destination)
  source.start(0)
}

function playFallbackAudio() {
  const fallback = getFallbackChime()
  if (!fallback)
    return
  try {
    fallback.currentTime = 0
    void fallback.play().catch(() => {})
  }
  catch {
    // Audio availability and autoplay policy must never affect a saved task.
  }
}

function flushDeferredPlayback() {
  const pending: Promise<void>[] = []
  if (resumePromise)
    pending.push(resumePromise)
  if (decodingPromise)
    pending.push(decodingPromise)
  if (pending.length === 0) {
    flushScheduled = false
    const req = pendingPlay
    pendingPlay = null
    if (!req)
      return
    if (Date.now() - req.requestedAt > DEFERRED_PLAY_TTL_MS)
      return
    if (!completionSoundEnabled.value || !(req.isCurrent?.() ?? true))
      return
    if (audioContext && audioContext.state === 'running' && decodedBuffer) {
      try {
        playBuffer(audioContext, decodedBuffer)
        return
      }
      catch {
        // Fall through to HTMLAudioElement fallback.
      }
    }
    playFallbackAudio()
    return
  }
  void Promise.allSettled(pending).then(() => {
    flushDeferredPlayback()
  })
}

function scheduleDeferredPlayback(options?: { isCurrent?: () => boolean }) {
  pendingPlay = {
    requestedAt: Date.now(),
    isCurrent: options?.isCurrent,
  }
  if (!flushScheduled) {
    flushScheduled = true
    flushDeferredPlayback()
  }
}

export function playCompletionSound(player?: HTMLAudioElement | null, options?: { isCurrent?: () => boolean }) {
  const canPlay = () => completionSoundEnabled.value && (options?.isCurrent?.() ?? true)
  if (!canPlay())
    return
  if (player !== undefined) {
    if (!player)
      return
    try {
      player.currentTime = 0
      void player.play().catch(() => {})
    }
    catch {
      // Audio availability and autoplay policy must never affect a saved task.
    }
    return
  }
  if (audioContext) {
    if (audioContext.state === 'running' && decodedBuffer) {
      pendingPlay = null
      try {
        playBuffer(audioContext, decodedBuffer)
        return
      }
      catch {
        // Fall through to HTMLAudioElement fallback.
      }
    }
    else if (resumePromise || decodingPromise) {
      scheduleDeferredPlayback(options)
      return
    }
  }
  playFallbackAudio()
}
