import { ref } from 'vue'

export type ToastTone = 'default' | 'success' | 'warning'

export interface ToastItem {
  id: string
  message: string
  tone: ToastTone
  scopeKey?: string
  actionLabel?: string
  onAction?: () => void | Promise<void>
}

export interface ShowToastOptions {
  message: string
  tone?: ToastTone
  scopeKey?: string
  actionLabel?: string
  onAction?: () => void | Promise<void>
  durationMs?: number
}

const activeToast = ref<ToastItem | null>(null)
let dismissTimer: ReturnType<typeof setTimeout> | null = null

function clearTimer(): void {
  if (dismissTimer !== null) {
    clearTimeout(dismissTimer)
    dismissTimer = null
  }
}

function dismissToast(id?: string): void {
  if (id && activeToast.value?.id !== id)
    return
  clearTimer()
  activeToast.value = null
}

function showToast(options: ShowToastOptions): string {
  clearTimer()
  const id = crypto.randomUUID()
  activeToast.value = {
    id,
    message: options.message,
    tone: options.tone ?? 'default',
    scopeKey: options.scopeKey,
    actionLabel: options.actionLabel,
    onAction: options.onAction,
  }
  const duration = options.durationMs ?? 4500
  if (duration > 0) {
    dismissTimer = setTimeout(() => {
      dismissToast(id)
    }, duration)
  }
  return id
}

async function runToastAction(): Promise<void> {
  const current = activeToast.value
  if (!current?.onAction)
    return
  const handler = current.onAction
  dismissToast(current.id)
  await handler()
}

/**
 * Lightweight singleton toast state for transient confirmations and undo actions.
 */
export function useToast() {
  return {
    activeToast,
    showToast,
    dismissToast,
    runToastAction,
  }
}
