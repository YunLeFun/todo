import type { Ref } from 'vue'
import type { useTodoStore } from './store'
import { onScopeDispose, watch } from 'vue'
import { parsePersonalTaskLink, personalTaskPath } from './action-deep-link'
import { GUEST_PARTITION } from './store'

interface LinkAuth {
  uid: Ref<string | null>
  sessionId: Ref<string | null>
  isAuthenticated: Ref<boolean>
}

export function usePersonalTaskLink(store: ReturnType<typeof useTodoStore>) {
  let cancelled = false
  let returnTo: string | undefined
  function cancel() {
    cancelled = true
    returnTo = undefined
  }

  onScopeDispose(cancel)

  async function open(params: URLSearchParams, auth: LinkAuth, partition: Promise<void>) {
    const link = parsePersonalTaskLink(params)
    const initialUid = auth.uid.value
    const initialSession = auth.sessionId.value
    const authenticated = auth.isAuthenticated.value
    if (link && !authenticated)
      returnTo = personalTaskPath(link.taskId)

    // Startup restoration doesn't count as user navigation. Even a round trip
    // to another view or session must invalidate the pending request.
    const stop = watch([
      auth.uid,
      auth.sessionId,
      auth.isAuthenticated,
      () => store.activeUid,
      () => store.navigationRevision,
      () => store.selectedTaskId,
    ], cancel, { flush: 'sync', once: true })

    const current = () => !cancelled && auth.isAuthenticated.value && auth.uid.value === initialUid
      && auth.sessionId.value === initialSession && store.activeUid === initialUid

    await partition
    if (cancelled)
      return
    if (!link)
      return 'unavailable'
    if (!authenticated)
      return 'login'
    if (!initialUid || initialUid === GUEST_PARTITION || !current())
      return

    const find = () => store.getTaskById(link.taskId)
    let task = find()
    if (!task) {
      await store.syncNow().catch(() => null)
      if (!current())
        return
      task = find()
    }
    if (!task)
      return 'unavailable'

    stop()
    if (task.value.status === 'completed')
      store.activeNav = { type: 'smart', key: 'completed' }
    else if (task.value.listId)
      store.activeNav = { type: 'list', listId: task.value.listId }
    else
      store.activeNav = { type: 'smart', key: 'inbox' }
    // Changing the view synchronously clears selection.
    store.selectedTaskId = task.id
    return 'opened'
  }

  return {
    open,
    getReturnTo: () => returnTo,
  }
}
