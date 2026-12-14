<script setup lang="ts">
withDefaults(defineProps<{
  important: boolean
  disabled?: boolean
}>(), {
  disabled: false,
})

const emit = defineEmits<{
  toggle: []
}>()
</script>

<template>
  <button
    type="button"
    :aria-label="important ? '取消重要标记' : '标记为重要'"
    :aria-pressed="important"
    :disabled="disabled"
    class="touch-visible rounded-ylf-xs shrink-0 grid h-8 w-8 cursor-pointer transition place-items-center disabled:opacity-45 disabled:cursor-not-allowed"
    :class="important
      ? 'text-palette-sun opacity-100 todo-star-pop [@media(hover:hover)]:hover:bg-warning-soft/50'
      : 'text-fg-subtle opacity-0 [@media(hover:hover)]:group-hover:opacity-100 [@media(hover:hover)]:hover:bg-fg/6 [@media(hover:hover)]:hover:text-fg focus-visible:opacity-100'"
    @click.stop="emit('toggle')"
  >
    <svg viewBox="0 0 24 24" class="h-4.5 w-4.5" aria-hidden="true">
      <path
        d="M12 2.5L14.95 8.48L21.55 9.44L16.77 14.1L17.9 20.68L12 17.57L6.1 20.68L7.23 14.1L2.45 9.44L9.05 8.48L12 2.5Z"
        :fill="important ? 'currentColor' : 'none'"
        stroke="currentColor"
        stroke-width="1.8"
        stroke-linecap="round"
        stroke-linejoin="round"
      />
    </svg>
  </button>
</template>
