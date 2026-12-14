<script setup lang="ts">
import { computed } from 'vue'

interface Props {
  name: string
  uid?: string
  size?: 'xs' | 'sm' | 'md'
}

const props = withDefaults(defineProps<Props>(), {
  uid: '',
  size: 'sm',
})

const PALETTE = [
  'bg-brand/15 text-brand',
  'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300',
  'bg-amber-500/15 text-amber-700 dark:text-amber-300',
  'bg-sky-500/15 text-sky-700 dark:text-sky-300',
  'bg-violet-500/15 text-violet-700 dark:text-violet-300',
  'bg-rose-500/15 text-rose-700 dark:text-rose-300',
]

const initial = computed(() => {
  const trimmed = props.name.trim()
  if (!trimmed)
    return '协'
  return [...trimmed][0]!.toUpperCase()
})

const toneClass = computed(() => {
  const seed = props.uid || props.name || 'default'
  let hash = 0
  for (let i = 0; i < seed.length; i += 1)
    hash = ((hash * 31) + seed.charCodeAt(i)) >>> 0
  return PALETTE[hash % PALETTE.length]!
})

const sizeClass = computed(() => {
  switch (props.size) {
    case 'xs':
      return 'h-4.5 w-4.5 text-[10px]'
    case 'md':
      return 'h-8 w-8 text-xs'
    default:
      return 'h-6 w-6 text-[11px]'
  }
})
</script>

<template>
  <span
    :title="name"
    :aria-label="name"
    class="font-semibold rounded-full inline-flex shrink-0 select-none ring-1 ring-black/5 items-center justify-center dark:ring-white/10"
    :class="[toneClass, sizeClass]"
  >
    {{ initial }}
  </span>
</template>
