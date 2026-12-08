import type { TodoEntitlementsSnapshot } from '@/features/sync/types'
import { computed, ref, watch } from 'vue'
import { getTodoConfig } from '@/config/env'
import { createTodoApiClient } from '@/features/sync/api-client'
import { sharedTokenManager, useAuth } from './use-auth'

const entitlements = ref<TodoEntitlementsSnapshot | null>(null)
const entitlementsUid = ref<string | null>(null)
const loading = ref(false)
let inFlight: { uid: string, promise: Promise<TodoEntitlementsSnapshot | null> } | null = null
let watcherRegistered = false

export function formatStorageBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0)
    return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  const exp = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)))
  const value = bytes / (1024 ** exp)
  const digits = exp === 0
    ? 0
    : value >= 100
      ? 0
      : 1
  return `${value.toFixed(digits).replace(/\.0$/, '')} ${units[exp]}`
}

export function resetEntitlementsCache(): void {
  entitlements.value = null
  entitlementsUid.value = null
  inFlight = null
}

/**
 * Shared reactive composable for inspecting user membership tier, active task cap, and shared drive quota.
 */
export function useEntitlements() {
  const { isAuthenticated, uid, sessionId } = useAuth()

  if (!watcherRegistered) {
    watcherRegistered = true
    watch(uid, (nextUid) => {
      if (!nextUid || nextUid !== entitlementsUid.value)
        resetEntitlementsCache()
    })
  }

  async function refreshEntitlements(
    options: { force?: boolean, refreshServer?: boolean, fetchImpl?: typeof fetch } = {},
  ): Promise<TodoEntitlementsSnapshot | null> {
    if (!isAuthenticated.value || !uid.value) {
      resetEntitlementsCache()
      return null
    }

    const targetUid = uid.value
    const targetSessionId = sessionId.value ?? undefined
    if (
      !options.force
      && !options.refreshServer
      && entitlementsUid.value === targetUid
      && entitlements.value
    ) {
      return entitlements.value
    }
    if (!options.force && !options.refreshServer && inFlight?.uid === targetUid)
      return inFlight.promise

    const apiClient = createTodoApiClient({
      apiOrigin: getTodoConfig().apiOrigin,
      tokenManager: sharedTokenManager,
      fetchImpl: options.fetchImpl,
    })

    loading.value = true
    const promise = (async () => {
      try {
        const snapshot = await apiClient.getEntitlements({
          refresh: options.refreshServer,
          expectedUid: targetUid,
          expectedSessionId: targetSessionId,
        })
        if (uid.value === targetUid) {
          entitlements.value = snapshot
          entitlementsUid.value = targetUid
        }
        return snapshot
      }
      catch {
        // Older self-hosted servers without `/v1/todos/entitlements` degrade gracefully.
        return uid.value === targetUid
          ? entitlements.value
          : null
      }
      finally {
        loading.value = false
        if (inFlight?.uid === targetUid)
          inFlight = null
      }
    })()

    inFlight = { uid: targetUid, promise }
    return promise
  }

  const activeEntitlements = computed(() => {
    if (!isAuthenticated.value || !uid.value || entitlementsUid.value !== uid.value)
      return null
    return entitlements.value
  })

  return {
    entitlements: activeEntitlements,
    loading,
    refreshEntitlements,
    resetEntitlements: resetEntitlementsCache,
  }
}
