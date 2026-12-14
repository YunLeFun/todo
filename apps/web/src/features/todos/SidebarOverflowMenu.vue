<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'

export interface SidebarOverflowMenuItem {
  id: string
  label: string
  icon: string
  danger?: boolean
}

interface Props {
  menuLabel: string
  items: SidebarOverflowMenuItem[]
  minWidthClass?: string
}

const props = withDefaults(defineProps<Props>(), {
  minWidthClass: 'min-w-128px',
})

const emit = defineEmits<{
  select: [id: string]
}>()

const open = ref(false)
const triggerRef = ref<HTMLButtonElement | null>(null)
const menuRef = ref<HTMLDivElement | null>(null)
const menuCoords = ref<{ right: number, top?: number, bottom?: number }>({ right: 8, top: 8 })

const menuStyle = computed(() => ({
  right: `${menuCoords.value.right}px`,
  ...(menuCoords.value.top !== undefined
    ? { top: `${menuCoords.value.top}px` }
    : {}),
  ...(menuCoords.value.bottom !== undefined
    ? { bottom: `${menuCoords.value.bottom}px` }
    : {}),
}))

function updatePosition() {
  const trigger = triggerRef.value
  if (!trigger || typeof window === 'undefined')
    return
  const rect = trigger.getBoundingClientRect()
  const right = Math.max(8, Math.round(window.innerWidth - rect.right))
  const estimatedHeight = props.items.length * 36 + 12
  const spaceBelow = window.innerHeight - rect.bottom - 8
  if (spaceBelow < estimatedHeight && rect.top > spaceBelow) {
    menuCoords.value = {
      right,
      bottom: Math.max(8, Math.round(window.innerHeight - rect.top + 4)),
    }
  }
  else {
    menuCoords.value = {
      right,
      top: Math.max(8, Math.round(rect.bottom + 4)),
    }
  }
}

function close(restoreFocus = false) {
  if (!open.value)
    return
  open.value = false
  if (restoreFocus)
    triggerRef.value?.focus()
}

function toggle() {
  if (open.value) {
    close()
    return
  }
  updatePosition()
  open.value = true
}

function handleSelect(id: string) {
  close()
  emit('select', id)
}

function handleKeydown(event: KeyboardEvent) {
  if (!open.value)
    return
  if (event.key === 'Escape') {
    event.preventDefault()
    event.stopPropagation()
    close(true)
    return
  }
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    const buttons = menuRef.value
      ? [
          ...menuRef.value.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'),
        ]
      : []
    if (!buttons.length)
      return
    event.preventDefault()
    const currentIndex = buttons.indexOf(document.activeElement as HTMLButtonElement)
    const step = event.key === 'ArrowDown'
      ? 1
      : -1
    const nextIndex = currentIndex < 0
      ? (step > 0
          ? 0
          : buttons.length - 1)
      : (currentIndex + step + buttons.length) % buttons.length
    buttons[nextIndex]?.focus()
  }
}

function handleViewportChange() {
  close()
}

function handleOutsidePointerDown(event: PointerEvent) {
  const target = event.target as Node | null
  if (!target)
    return
  if (menuRef.value?.contains(target) || triggerRef.value?.contains(target))
    return
  close()
}

function detachListeners() {
  if (typeof window === 'undefined')
    return
  window.removeEventListener('keydown', handleKeydown, true)
  window.removeEventListener('pointerdown', handleOutsidePointerDown, true)
  window.removeEventListener('scroll', handleViewportChange, true)
  window.removeEventListener('resize', handleViewportChange)
}

watch(open, (isOpen) => {
  if (typeof window === 'undefined')
    return
  if (isOpen) {
    updatePosition()
    window.addEventListener('keydown', handleKeydown, true)
    window.addEventListener('pointerdown', handleOutsidePointerDown, true)
    window.addEventListener('scroll', handleViewportChange, true)
    window.addEventListener('resize', handleViewportChange)
  }
  else {
    detachListeners()
  }
}, { flush: 'post' })

onBeforeUnmount(() => {
  detachListeners()
})
</script>

<template>
  <button
    ref="triggerRef"
    type="button"
    :aria-label="menuLabel"
    aria-haspopup="menu"
    :aria-expanded="open"
    class="text-fg-muted rounded-ylf-2xs h-7 w-7 hidden cursor-pointer transition place-items-center active:bg-fg/8 [@media(hover:none)]:grid"
    @click.stop="toggle"
  >
    <span class="i-lucide-more-horizontal size-4" />
  </button>

  <Teleport to="body">
    <div
      v-if="open"
      ref="menuRef"
      role="menu"
      :aria-label="menuLabel"
      :style="menuStyle"
      class="p-1 border border-border rounded-ylf bg-surface shadow-panel fixed z-ylf-popover"
      :class="minWidthClass"
      @click.stop
    >
      <button
        v-for="item in items"
        :key="item.id"
        type="button"
        role="menuitem"
        class="text-xs px-2.5 py-2 outline-none rounded-ylf-xs flex gap-2 w-full cursor-pointer items-center"
        :class="item.danger
          ? 'text-danger-text hover:bg-danger-soft focus-visible:bg-danger-soft'
          : 'text-fg hover:text-brand hover:bg-brand-soft focus-visible:text-brand focus-visible:bg-brand-soft'"
        @click="handleSelect(item.id)"
      >
        <span class="size-3.5" :class="[item.icon]" />
        <span>{{ item.label }}</span>
      </button>
    </div>
  </Teleport>
</template>
