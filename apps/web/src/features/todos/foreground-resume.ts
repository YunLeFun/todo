export interface ForegroundResumeControllerDeps {
  debounceMs?: number
  getVisibilityState: () => DocumentVisibilityState
  isOnline: () => boolean
  getAuthKey: () => string
  refreshLocal: () => void
  syncRealtimeState: () => void
  runNetworkResume: () => void
  flushPendingOfflineEdits?: () => void
}

export interface ForegroundResumeController {
  handleVisibilityChange: () => void
  handleOnline: () => void
  handleOffline: () => void
  handleSessionChanged: () => void
  shouldSuppressAutoPoll: () => boolean
  dispose: () => void
}

/**
 * Coordinates foreground/visibility/online transitions on Web so a brief tab
 * switch immediately stops SSE and debounces network/auth refreshes, preventing
 * unnecessary refresh-token rotations and competing poll/online bursts.
 */
export function createForegroundResumeController(
  deps: ForegroundResumeControllerDeps,
): ForegroundResumeController {
  const debounceMs = deps.debounceMs ?? 350
  let pendingTimer: ReturnType<typeof setTimeout> | null = null
  let resumeGeneration = 0
  let disposed = false

  function cancelPending() {
    resumeGeneration += 1
    if (pendingTimer !== null) {
      clearTimeout(pendingTimer)
      pendingTimer = null
    }
  }

  function scheduleResume() {
    cancelPending()
    const capturedGeneration = resumeGeneration
    const capturedAuthKey = deps.getAuthKey()
    pendingTimer = setTimeout(() => {
      pendingTimer = null
      if (
        disposed
        || capturedGeneration !== resumeGeneration
        || deps.getVisibilityState() !== 'visible'
        || !deps.isOnline()
        || deps.getAuthKey() !== capturedAuthKey
      ) {
        return
      }
      deps.syncRealtimeState()
      deps.runNetworkResume()
    }, debounceMs)
  }

  function handleVisibilityChange() {
    if (disposed)
      return
    if (deps.getVisibilityState() !== 'visible') {
      cancelPending()
      deps.syncRealtimeState()
      return
    }

    deps.refreshLocal()
    if (!deps.isOnline()) {
      cancelPending()
      deps.syncRealtimeState()
      return
    }

    scheduleResume()
  }

  function handleOnline() {
    if (disposed)
      return
    if (deps.getVisibilityState() !== 'visible') {
      deps.syncRealtimeState()
      deps.flushPendingOfflineEdits?.()
      return
    }
    if (pendingTimer !== null) {
      // Do not bypass the pending foreground visibility debounce window.
      return
    }
    resumeGeneration += 1
    deps.syncRealtimeState()
    deps.runNetworkResume()
  }

  function handleOffline() {
    if (disposed)
      return
    cancelPending()
    deps.syncRealtimeState()
  }

  function handleSessionChanged() {
    if (disposed)
      return
    const hadPending = pendingTimer !== null
    cancelPending()
    // If a same-account session replacement happened mid-debounce while visible & online,
    // reschedule for the new session so SSE does not stay stopped indefinitely.
    if (hadPending && deps.getVisibilityState() === 'visible' && deps.isOnline())
      scheduleResume()
  }

  function shouldSuppressAutoPoll() {
    return pendingTimer !== null
  }

  function dispose() {
    disposed = true
    cancelPending()
  }

  return {
    handleVisibilityChange,
    handleOnline,
    handleOffline,
    handleSessionChanged,
    shouldSuppressAutoPoll,
    dispose,
  }
}
