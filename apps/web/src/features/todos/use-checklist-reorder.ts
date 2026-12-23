import { onBeforeUnmount, ref } from 'vue'

export interface ChecklistReorderEvent {
  fromIndex: number
  toIndex: number
  itemKey: string
  targetItemKey: string
  placement: 'before' | 'after'
  scopeKey: string
}

export interface UseChecklistReorderOptions {
  getScopeKey: () => string
  getItemKeys: () => string[]
  getItemCount: () => number
  onReorder: (event: ChecklistReorderEvent) => void | Promise<unknown>
  dragMime?: string
  longPressMs?: number
  moveCancelPx?: number
}

interface SerializedDragPayload {
  scopeKey: string
  itemKey: string
  index: number
}

export function useChecklistReorder(options: UseChecklistReorderOptions) {
  const dragMime = options.dragMime ?? 'application/x-yunle-todo-step'
  const longPressMs = options.longPressMs ?? 300
  const moveCancelPx = options.moveCancelPx ?? 8

  const draggingScopeKey = ref<string | null>(null)
  const draggingItemKey = ref<string | null>(null)
  const draggingIndex = ref<number | null>(null)
  const dragOverIndex = ref<number | null>(null)
  const dropPosition = ref<'before' | 'after' | null>(null)
  const touchDragging = ref(false)

  const itemElements = new Map<number, HTMLElement>()
  let longPressTimer: ReturnType<typeof setTimeout> | null = null
  let pendingTouchScopeKey: string | null = null
  let pendingTouchItemKey: string | null = null
  let pendingTouchIndex: number | null = null
  let pendingStartX = 0
  let pendingStartY = 0
  let activePointerId: number | null = null
  let windowListenersAttached = false

  function setItemRef(index: number, el: unknown) {
    if (el instanceof HTMLElement)
      itemElements.set(index, el)
    else
      itemElements.delete(index)
  }

  function clearLongPressTimer() {
    if (longPressTimer !== null) {
      clearTimeout(longPressTimer)
      longPressTimer = null
    }
  }

  function handleWindowTouchMove(event: TouchEvent) {
    if (!touchDragging.value)
      return
    event.preventDefault()
  }

  function detachWindowListeners() {
    if (!windowListenersAttached || typeof window === 'undefined')
      return
    window.removeEventListener('pointermove', handleWindowPointerMove, true)
    window.removeEventListener('pointerup', handleWindowPointerUp, true)
    window.removeEventListener('pointercancel', handleWindowPointerCancel, true)
    window.removeEventListener('touchmove', handleWindowTouchMove, true)
    windowListenersAttached = false
  }

  function attachWindowListeners() {
    if (windowListenersAttached || typeof window === 'undefined')
      return
    window.addEventListener('pointermove', handleWindowPointerMove, { passive: false, capture: true })
    window.addEventListener('pointerup', handleWindowPointerUp, true)
    window.addEventListener('pointercancel', handleWindowPointerCancel, true)
    window.addEventListener('touchmove', handleWindowTouchMove, { passive: false, capture: true })
    windowListenersAttached = true
  }

  function resetState() {
    clearLongPressTimer()
    detachWindowListeners()
    draggingScopeKey.value = null
    draggingItemKey.value = null
    draggingIndex.value = null
    dragOverIndex.value = null
    dropPosition.value = null
    touchDragging.value = false
    pendingTouchScopeKey = null
    pendingTouchItemKey = null
    pendingTouchIndex = null
    activePointerId = null
  }

  function parseDragPayload(raw: string | undefined): SerializedDragPayload | null {
    if (!raw)
      return null
    try {
      const parsed = JSON.parse(raw) as Partial<SerializedDragPayload>
      if (
        typeof parsed.scopeKey === 'string'
        && typeof parsed.itemKey === 'string'
        && Number.isInteger(parsed.index)
      ) {
        return {
          scopeKey: parsed.scopeKey,
          itemKey: parsed.itemKey,
          index: parsed.index as number,
        }
      }
    }
    catch {
      return null
    }
    return null
  }

  function resolveSourceIndex(
    sourceScopeKey: string | null,
    sourceItemKey: string | null,
    fallbackIndex: number | null,
  ): number {
    const currentScope = options.getScopeKey()
    if (!currentScope || sourceScopeKey !== currentScope)
      return -1
    const keys = options.getItemKeys()
    if (keys.length <= 1)
      return -1
    if (sourceItemKey)
      return keys.indexOf(sourceItemKey)
    if (fallbackIndex !== null && fallbackIndex >= 0 && fallbackIndex < keys.length)
      return fallbackIndex
    return -1
  }

  function resolveTargetIndex(fromIndex: number, targetIndex: number, position: 'before' | 'after'): number | null {
    const count = options.getItemCount()
    if (count <= 1 || fromIndex < 0 || fromIndex >= count || targetIndex < 0 || targetIndex >= count)
      return null
    let toIndex = position === 'before'
      ? targetIndex
      : targetIndex + 1
    if (fromIndex < toIndex)
      toIndex -= 1
    if (toIndex < 0 || toIndex >= count || toIndex === fromIndex)
      return null
    return toIndex
  }

  function commitMove(
    fromIndex: number,
    toIndex: number,
    itemKey: string,
    targetItemKey: string,
    placement: 'before' | 'after',
    scopeKey: string,
  ) {
    const count = options.getItemCount()
    if (count <= 1 || fromIndex < 0 || fromIndex >= count)
      return
    const clamped = Math.max(0, Math.min(count - 1, toIndex))
    if (clamped === fromIndex)
      return
    void options.onReorder({
      fromIndex,
      toIndex: clamped,
      itemKey,
      targetItemKey,
      placement,
      scopeKey,
    })
  }

  function onDragStart(index: number, event: DragEvent) {
    const scopeKey = options.getScopeKey()
    const keys = options.getItemKeys()
    const itemKey = keys[index]
    if (!scopeKey || !itemKey || keys.length <= 1) {
      event.preventDefault()
      return
    }
    draggingScopeKey.value = scopeKey
    draggingItemKey.value = itemKey
    draggingIndex.value = index
    dragOverIndex.value = index
    dropPosition.value = null
    if (event.dataTransfer) {
      event.dataTransfer.effectAllowed = 'move'
      const payload: SerializedDragPayload = { scopeKey, itemKey, index }
      event.dataTransfer.setData(dragMime, JSON.stringify(payload))
      event.dataTransfer.setData('text/plain', itemKey)
    }
  }

  function onDragOver(index: number, event: DragEvent) {
    if (options.getItemCount() <= 1)
      return
    const sourceIdx = resolveSourceIndex(draggingScopeKey.value, draggingItemKey.value, draggingIndex.value)
    if (sourceIdx === -1 || sourceIdx === index)
      return
    event.preventDefault()
    if (event.dataTransfer)
      event.dataTransfer.dropEffect = 'move'
    const el = (event.currentTarget as HTMLElement | null) ?? itemElements.get(index)
    if (el) {
      const rect = el.getBoundingClientRect()
      dropPosition.value = event.clientY < rect.top + rect.height / 2
        ? 'before'
        : 'after'
    }
    else {
      dropPosition.value = 'after'
    }
    dragOverIndex.value = index
  }

  function onDrop(index: number, event: DragEvent) {
    event.preventDefault()
    const payload = parseDragPayload(event.dataTransfer?.getData(dragMime))
    const sourceScopeKey = draggingScopeKey.value ?? payload?.scopeKey ?? null
    const sourceItemKey = draggingItemKey.value ?? payload?.itemKey ?? null
    const fallbackIndex = draggingIndex.value ?? payload?.index ?? null
    const position = dropPosition.value ?? 'after'
    const keysBeforeReset = options.getItemKeys()
    const targetItemKey = keysBeforeReset[index] ?? ''
    resetState()

    if (!sourceScopeKey || !sourceItemKey || !targetItemKey)
      return
    const fromIndex = resolveSourceIndex(sourceScopeKey, sourceItemKey, fallbackIndex)
    if (fromIndex === -1 || fromIndex === index)
      return
    const toIndex = resolveTargetIndex(fromIndex, index, position)
    if (toIndex !== null)
      commitMove(fromIndex, toIndex, sourceItemKey, targetItemKey, position, sourceScopeKey)
  }

  function onDragEnd() {
    resetState()
  }

  function updateHoverFromPoint(clientY: number) {
    const count = options.getItemCount()
    for (let i = 0; i < count; i++) {
      const el = itemElements.get(i)
      if (!el)
        continue
      const rect = el.getBoundingClientRect()
      if (clientY >= rect.top && clientY <= rect.bottom) {
        dragOverIndex.value = i
        dropPosition.value = clientY < rect.top + rect.height / 2
          ? 'before'
          : 'after'
        return
      }
    }
    const first = itemElements.get(0)
    const last = itemElements.get(count - 1)
    if (first && clientY < first.getBoundingClientRect().top) {
      dragOverIndex.value = 0
      dropPosition.value = 'before'
    }
    else if (last && clientY > last.getBoundingClientRect().bottom) {
      dragOverIndex.value = count - 1
      dropPosition.value = 'after'
    }
  }

  function activateTouchDrag(scopeKey: string, itemKey: string, index: number) {
    if (!scopeKey || !itemKey || options.getScopeKey() !== scopeKey || options.getItemCount() <= 1)
      return
    if (!options.getItemKeys().includes(itemKey))
      return
    draggingScopeKey.value = scopeKey
    draggingItemKey.value = itemKey
    draggingIndex.value = index
    dragOverIndex.value = index
    dropPosition.value = null
    touchDragging.value = true
  }

  function handleWindowPointerMove(event: PointerEvent) {
    if (activePointerId !== null && event.pointerId !== activePointerId)
      return
    if (!touchDragging.value) {
      const dx = Math.abs(event.clientX - pendingStartX)
      const dy = Math.abs(event.clientY - pendingStartY)
      if (dx > moveCancelPx || dy > moveCancelPx)
        resetState()
      return
    }
    if (resolveSourceIndex(draggingScopeKey.value, draggingItemKey.value, draggingIndex.value) === -1) {
      resetState()
      return
    }
    event.preventDefault()
    updateHoverFromPoint(event.clientY)
  }

  function handleWindowPointerUp(event: PointerEvent) {
    if (activePointerId !== null && event.pointerId !== activePointerId)
      return
    const sourceScopeKey = draggingScopeKey.value
    const sourceItemKey = draggingItemKey.value
    const fallbackIndex = draggingIndex.value
    const targetIndex = dragOverIndex.value
    const position = dropPosition.value
    const wasDragging = touchDragging.value
    const keysBeforeReset = options.getItemKeys()
    const targetItemKey = targetIndex !== null
      ? (keysBeforeReset[targetIndex] ?? '')
      : ''
    resetState()
    if (!wasDragging || !sourceScopeKey || !sourceItemKey || !targetItemKey || targetIndex === null || position === null)
      return
    const fromIndex = resolveSourceIndex(sourceScopeKey, sourceItemKey, fallbackIndex)
    if (fromIndex === -1)
      return
    const toIndex = resolveTargetIndex(fromIndex, targetIndex, position)
    if (toIndex !== null)
      commitMove(fromIndex, toIndex, sourceItemKey, targetItemKey, position, sourceScopeKey)
  }

  function handleWindowPointerCancel(event: PointerEvent) {
    if (activePointerId !== null && event.pointerId !== activePointerId)
      return
    resetState()
  }

  function onHandlePointerDown(index: number, event: PointerEvent) {
    if (event.pointerType !== 'touch' || options.getItemCount() <= 1)
      return
    const scopeKey = options.getScopeKey()
    const itemKey = options.getItemKeys()[index]
    if (!scopeKey || !itemKey)
      return
    event.stopPropagation()
    resetState()
    activePointerId = event.pointerId
    pendingTouchScopeKey = scopeKey
    pendingTouchItemKey = itemKey
    pendingTouchIndex = index
    pendingStartX = event.clientX
    pendingStartY = event.clientY
    activateTouchDrag(scopeKey, itemKey, index)
    attachWindowListeners()
  }

  function onRowPointerDown(index: number, event: PointerEvent) {
    if (event.pointerType !== 'touch' || options.getItemCount() <= 1)
      return
    const target = event.target as HTMLElement | null
    if (target?.closest('button, input, textarea, select, a, [role="checkbox"]'))
      return
    const scopeKey = options.getScopeKey()
    const itemKey = options.getItemKeys()[index]
    if (!scopeKey || !itemKey)
      return
    resetState()
    activePointerId = event.pointerId
    pendingTouchScopeKey = scopeKey
    pendingTouchItemKey = itemKey
    pendingTouchIndex = index
    pendingStartX = event.clientX
    pendingStartY = event.clientY
    attachWindowListeners()
    longPressTimer = setTimeout(() => {
      longPressTimer = null
      if (
        pendingTouchScopeKey === scopeKey
        && pendingTouchItemKey === itemKey
        && pendingTouchIndex === index
      ) {
        activateTouchDrag(scopeKey, itemKey, index)
      }
    }, longPressMs)
  }

  function onHandleKeydown(index: number, event: KeyboardEvent) {
    const scopeKey = options.getScopeKey()
    const keys = options.getItemKeys()
    const itemKey = keys[index]
    if (!scopeKey || !itemKey || keys.length <= 1)
      return
    if (event.key === 'ArrowUp') {
      event.preventDefault()
      if (index > 0) {
        const targetItemKey = keys[index - 1]
        if (targetItemKey)
          commitMove(index, index - 1, itemKey, targetItemKey, 'before', scopeKey)
      }
    }
    else if (event.key === 'ArrowDown') {
      event.preventDefault()
      if (index < keys.length - 1) {
        const targetItemKey = keys[index + 1]
        if (targetItemKey)
          commitMove(index, index + 1, itemKey, targetItemKey, 'after', scopeKey)
      }
    }
  }

  function rowIndicatorClass(index: number): string[] {
    if (!draggingScopeKey.value || draggingScopeKey.value !== options.getScopeKey())
      return []
    const liveDraggingIdx = resolveSourceIndex(draggingScopeKey.value, draggingItemKey.value, draggingIndex.value)
    if (liveDraggingIdx === -1)
      return []
    const classes: string[] = []
    if (liveDraggingIdx === index)
      classes.push('opacity-45')
    if (
      liveDraggingIdx !== index
      && dragOverIndex.value === index
    ) {
      if (dropPosition.value === 'before')
        classes.push('border-t-2', 'border-t-brand')
      else if (dropPosition.value === 'after')
        classes.push('border-b-2', 'border-b-brand')
    }
    return classes
  }

  onBeforeUnmount(() => {
    resetState()
    itemElements.clear()
  })

  return {
    draggingScopeKey,
    draggingItemKey,
    draggingIndex,
    dragOverIndex,
    dropPosition,
    touchDragging,
    setItemRef,
    onDragStart,
    onDragOver,
    onDrop,
    onDragEnd,
    onHandlePointerDown,
    onRowPointerDown,
    onHandleKeydown,
    rowIndicatorClass,
    resetState,
  }
}
