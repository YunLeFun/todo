import type { Ref } from 'vue'
import type { useTodoStore } from './store'
import { onScopeDispose, watch } from 'vue'
import { parsePersonalTaskLink, personalTaskPath } from './action-deep-link'
import { GUEST_PARTITION } from './store'

interface LinkAuth {
  uid: Ref<string | null>
  sessionId: Ref<string | null>
  isAuthenticated: Ref<boolean>
  needsReauth?: Ref<boolean>
}

export function usePersonalTaskLink(store: ReturnType<typeof useTodoStore>) {
  let disposed = false
  let cancelled = false
  let returnTo: string | undefined
  let stopWatch: (() => void) | undefined

  function clearWatch() {
    stopWatch?.()
    stopWatch = undefined
  }

  function cancel() {
    cancelled = true
    returnTo = undefined
    clearWatch()
  }

  onScopeDispose(() => {
    disposed = true
    cancel()
  })

  async function open(params: URLSearchParams, auth: LinkAuth, partition: Promise<void>) {
    clearWatch()
    cancelled = false
    returnTo = undefined
    const link = parsePersonalTaskLink(params)
    const initialUid = auth.uid.value
    const initialSession = auth.sessionId.value
    const authenticated = auth.isAuthenticated.value
    if (link && !authenticated)
      returnTo = personalTaskPath(link.taskId)

    // Startup restoration doesn't count as user navigation. Even a round trip
    // to another view or session must invalidate the pending request, except
    // same-session reauthorization which retains the canonical target.
    let waitingReauth = false
    stopWatch = watch([
      auth.uid,
      auth.sessionId,
      auth.isAuthenticated,
      () => store.activeUid,
      () => store.navigationRevision,
      () => store.selectedTaskId,
    ], (
      [nextUid, nextSession, nextAuthed, nextActiveUid, nextNavRev, nextSelectedId],
      [, , , prevActiveUid, prevNavRev, prevSelectedId],
    ) => {
      // Read needsReauth lazily so two computeds derived from the same auth snapshot never race under sync flush.
      const sameSessionReauth = !disposed
        && !waitingReauth
        && auth.needsReauth?.value === true
        && !nextAuthed
        && Boolean(link)
        && authenticated
        && Boolean(initialUid)
        && initialUid !== GUEST_PARTITION
        && nextUid === initialUid
        && nextSession === initialSession
        && nextActiveUid === prevActiveUid
        && nextNavRev === prevNavRev
        && nextSelectedId === prevSelectedId
      if (sameSessionReauth && link) {
        cancelled = true
        waitingReauth = true
        returnTo = personalTaskPath(link.taskId)
        return
      }
      cancel()
    }, { flush: 'sync' })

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

    clearWatch()
    if (task.value.status === 'completed')
      store.activeNav = { type: 'smart', key: 'completed' }
    else if (task.value.listId)
      store.activeNav = { type: 'list', listId: task.value.listId }
    else
      store.activeNav = { type: 'smart', key: 'inbox' }
    // Changing the view synchronously clears selection.
    store.selectedTaskId = task.id
    // Keep watching after cache-hit open so delayed background sync reauth preserves the target.
    const openedNavRev = store.navigationRevision
    waitingReauth = false
    stopWatch = watch([
      auth.uid,
      auth.sessionId,
      auth.isAuthenticated,
      () => store.activeUid,
      () => store.navigationRevision,
      () => store.selectedTaskId,
    ], ([nextUid, nextSession, nextAuthed, nextActiveUid, nextNavRev, nextSelectedId]) => {
      const sameSessionReauth = !disposed
        && !waitingReauth
        && auth.needsReauth?.value === true
        && !nextAuthed
        && nextUid === initialUid
        && nextSession === initialSession
        && nextActiveUid === initialUid
        && nextNavRev === openedNavRev
        && nextSelectedId === task.id
      if (sameSessionReauth) {
        cancelled = true
        waitingReauth = true
        returnTo = personalTaskPath(link.taskId)
        return
      }
      cancel()
    }, { flush: 'sync' })
    return 'opened'
  }

  return {
    open,
    getReturnTo: () => returnTo,
  }
}
