import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createForegroundResumeController } from '../foreground-resume'

describe('createForegroundResumeController', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('debounces visible network resume and cancels on quick hide without dropping local refresh', () => {
    let visibility: DocumentVisibilityState = 'hidden'
    const refreshLocal = vi.fn()
    const syncRealtimeState = vi.fn()
    const runNetworkResume = vi.fn()

    const controller = createForegroundResumeController({
      debounceMs: 350,
      getVisibilityState: () => visibility,
      isOnline: () => true,
      getAuthKey: () => '1:uid-1:sess-1',
      refreshLocal,
      syncRealtimeState,
      runNetworkResume,
    })

    // Brief visible -> hidden burst before 350ms expires
    visibility = 'visible'
    controller.handleVisibilityChange()
    expect(refreshLocal).toHaveBeenCalledTimes(1)
    expect(runNetworkResume).not.toHaveBeenCalled()
    expect(controller.shouldSuppressAutoPoll()).toBe(true)

    vi.advanceTimersByTime(200)
    expect(runNetworkResume).not.toHaveBeenCalled()

    // Hide stops SSE immediately and cancels pending network resume
    visibility = 'hidden'
    controller.handleVisibilityChange()
    expect(syncRealtimeState).toHaveBeenCalledTimes(1)
    expect(controller.shouldSuppressAutoPoll()).toBe(false)

    vi.advanceTimersByTime(500)
    expect(runNetworkResume).not.toHaveBeenCalled()

    // Staying visible past debounce triggers realtime restart and network resume once
    visibility = 'visible'
    controller.handleVisibilityChange()
    expect(refreshLocal).toHaveBeenCalledTimes(2)
    vi.advanceTimersByTime(349)
    expect(runNetworkResume).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(syncRealtimeState).toHaveBeenCalledTimes(2)
    expect(runNetworkResume).toHaveBeenCalledTimes(1)
    expect(controller.shouldSuppressAutoPoll()).toBe(false)

    controller.dispose()
  })

  it('suppresses competing online events and polls during pending visibility debounce, and stops immediately when offline', () => {
    const visibility: DocumentVisibilityState = 'visible'
    let online = true
    const syncRealtimeState = vi.fn()
    const runNetworkResume = vi.fn()

    const controller = createForegroundResumeController({
      debounceMs: 350,
      getVisibilityState: () => visibility,
      isOnline: () => online,
      getAuthKey: () => '1:uid-1:sess-1',
      refreshLocal: vi.fn(),
      syncRealtimeState,
      runNetworkResume,
    })

    controller.handleVisibilityChange()
    expect(controller.shouldSuppressAutoPoll()).toBe(true)

    // Online event during debounce must not bypass debounce or double-fire
    controller.handleOnline()
    expect(runNetworkResume).not.toHaveBeenCalled()

    // Going offline cancels debounce and stops realtime immediately
    online = false
    controller.handleOffline()
    expect(syncRealtimeState).toHaveBeenCalledTimes(1)
    expect(controller.shouldSuppressAutoPoll()).toBe(false)

    vi.advanceTimersByTime(500)
    expect(runNetworkResume).not.toHaveBeenCalled()

    // Reconnecting online while stably visible fires immediately
    online = true
    controller.handleOnline()
    expect(syncRealtimeState).toHaveBeenCalledTimes(2)
    expect(runNetworkResume).toHaveBeenCalledTimes(1)

    controller.dispose()
  })

  it('reschedules pending resume for replacement session and cancels on unmount', () => {
    let authKey = '1:uid-1:sess-1'
    const observedKeys: string[] = []
    const syncRealtimeState = vi.fn()
    const runNetworkResume = vi.fn(() => {
      observedKeys.push(authKey)
    })

    const controller = createForegroundResumeController({
      debounceMs: 350,
      getVisibilityState: () => 'visible',
      isOnline: () => true,
      getAuthKey: () => authKey,
      refreshLocal: vi.fn(),
      syncRealtimeState,
      runNetworkResume,
    })

    controller.handleVisibilityChange()
    vi.advanceTimersByTime(200)
    // Same-account session replacement mid-debounce cancels stale timer and schedules a fresh full window.
    authKey = '1:uid-1:sess-2'
    controller.handleSessionChanged()
    vi.advanceTimersByTime(200)
    expect(runNetworkResume).not.toHaveBeenCalled()
    vi.advanceTimersByTime(150)
    expect(syncRealtimeState).toHaveBeenCalledTimes(1)
    expect(runNetworkResume).toHaveBeenCalledTimes(1)
    expect(observedKeys).toEqual(['1:uid-1:sess-2'])

    controller.handleVisibilityChange()
    controller.dispose()
    vi.advanceTimersByTime(500)
    expect(runNetworkResume).toHaveBeenCalledTimes(1)
  })

  it('flushes pending offline edits when coming online in a hidden tab without starting foreground resume', () => {
    const syncRealtimeState = vi.fn()
    const runNetworkResume = vi.fn()
    const flushPendingOfflineEdits = vi.fn()

    const controller = createForegroundResumeController({
      debounceMs: 350,
      getVisibilityState: () => 'hidden',
      isOnline: () => true,
      getAuthKey: () => '1:uid-1:sess-1',
      refreshLocal: vi.fn(),
      syncRealtimeState,
      runNetworkResume,
      flushPendingOfflineEdits,
    })

    controller.handleOnline()
    expect(syncRealtimeState).toHaveBeenCalledTimes(1)
    expect(flushPendingOfflineEdits).toHaveBeenCalledTimes(1)
    expect(runNetworkResume).not.toHaveBeenCalled()
    controller.dispose()
  })
})
