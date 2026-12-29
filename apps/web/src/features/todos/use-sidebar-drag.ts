import type { SidebarDrop, SidebarKey } from './sidebar-order'
import type { useTodoStore } from './store'
import { onBeforeUnmount, ref, watch } from 'vue'
import { groupKey, listKey, sidebarDrop } from './sidebar-order'

export function useSidebarDrag(store: ReturnType<typeof useTodoStore>) {
  const source = ref<{ key: SidebarKey, uid: string } | null>(null)
  const drop = ref<SidebarDrop | null>(null)
  let pointer: { id: number, key: SidebarKey, y: number } | null = null
  let scrollFrame = 0

  function reset() {
    source.value = null
    drop.value = null
    pointer = null
    if (scrollFrame)
      cancelAnimationFrame(scrollFrame)
    scrollFrame = 0
  }

  watch(() => store.activeUid, reset, { flush: 'sync' })
  onBeforeUnmount(reset)

  function start(event: DragEvent, key: SidebarKey) {
    if (pointer) {
      event.preventDefault()
      return
    }
    source.value = { key, uid: store.activeUid }
    if (event.dataTransfer) {
      event.dataTransfer.effectAllowed = 'move'
      event.dataTransfer.setData('application/x-yunle-sidebar-item', key)
    }
  }

  function over(element: Element | null, clientY: number) {
    const row = element?.closest<HTMLElement>('[data-sidebar-key]')
    if (!source.value || !row) {
      drop.value = null
      return
    }
    const rect = row.getBoundingClientRect()
    const fraction = rect.height
      ? (clientY - rect.top) / rect.height
      : 0.5
    drop.value = sidebarDrop(store.sidebarItems, source.value.key, row.dataset.sidebarKey as SidebarKey, row.dataset.parent || null, fraction)
  }

  function commit() {
    const drag = source.value
    const target = drop.value
    reset()
    if (drag && target)
      void store.moveSidebarItem(drag.key, target, drag.uid)
  }

  function onDragOver(event: DragEvent) {
    if (!source.value)
      return
    event.preventDefault()
    if (event.dataTransfer)
      event.dataTransfer.dropEffect = 'move'
    over(event.target as Element, event.clientY)
  }

  function onDragLeave(event: DragEvent) {
    if (!(event.currentTarget as HTMLElement).contains(event.relatedTarget as Node | null))
      drop.value = null
  }

  function onDrop(event: DragEvent) {
    if (!source.value)
      return
    onDragOver(event)
    commit()
  }

  // Capture only the grip on touch screens so the rest of the row still scrolls normally.
  function onPointerDown(event: PointerEvent) {
    if (!event.isPrimary || event.pointerType === 'mouse' || !(event.target as Element).closest('[data-reorder-handle]'))
      return
    const row = (event.target as Element).closest<HTMLElement>('[data-sidebar-key]')
    if (!row)
      return
    event.preventDefault()
    pointer = { id: event.pointerId, key: row.dataset.sidebarKey as SidebarKey, y: event.clientY }
    ;(event.currentTarget as HTMLElement).setPointerCapture(event.pointerId)
  }

  function onPointerMove(event: PointerEvent) {
    if (!pointer || event.pointerId !== pointer.id)
      return
    const { clientX, clientY } = event
    if (!source.value) {
      // A tap near the lower edge of the last child must not move it out of the group.
      if (Math.abs(clientY - pointer.y) < 5)
        return
      source.value = { key: pointer.key, uid: store.activeUid }
    }
    const container = event.currentTarget as HTMLElement
    const nav = container.closest('nav')
    if (scrollFrame)
      cancelAnimationFrame(scrollFrame)
    function refresh() {
      const element = document.elementFromPoint(clientX, clientY)
      over(container.contains(element)
        ? element
        : null, clientY)
      if (!nav)
        return
      const rect = nav.getBoundingClientRect()
      const delta = clientY < rect.top + 32
        ? -8
        : clientY > rect.bottom - 32
          ? 8
          : 0
      if (delta && clientX >= rect.left && clientX <= rect.right) {
        const top = nav.scrollTop
        nav.scrollTop += delta
        if (nav.scrollTop !== top)
          scrollFrame = requestAnimationFrame(refresh)
      }
    }
    refresh()
  }

  function onPointerUp(event: PointerEvent) {
    if (event.pointerId === pointer?.id) {
      onPointerMove(event)
      commit()
    }
  }

  function edge(key: SidebarKey) {
    const target = drop.value
    if (!target || target.marker !== key)
      return
    if (target.edge === 'inside')
      return 'inside'
    return (target.groupId ? 'child-' : 'root-') + target.edge
  }

  return {
    source,
    edge,
    reset,
    startGroup: (event: DragEvent, id: string) => start(event, groupKey(id)),
    startList: (event: DragEvent, id: string) => start(event, listKey(id)),
    onDragOver,
    onDragLeave,
    onDrop,
    onPointerDown,
    onPointerMove,
    onPointerUp,
    cancelPointer: (event: PointerEvent) => {
      if (event.pointerId === pointer?.id)
        reset()
    },
  }
}
