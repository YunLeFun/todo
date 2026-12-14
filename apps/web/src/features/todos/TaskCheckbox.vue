<script setup lang="ts">
withDefaults(defineProps<{
  checked: boolean
  disabled?: boolean
  label: string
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
    role="checkbox"
    :aria-checked="checked"
    :aria-label="label"
    :disabled="disabled"
    class="todo-check-btn rounded-ylf-pill shrink-0 grid h-8 w-8 cursor-pointer transition-transform place-items-center -m-1.5 disabled:opacity-50 disabled:cursor-not-allowed active:scale-90"
    @click.stop="emit('toggle')"
  >
    <span
      class="border-[1.5px] rounded-ylf-pill grid h-5 w-5 transition-colors place-items-center"
      :class="checked
        ? 'border-brand bg-brand text-fg-onAccent todo-check-pop'
        : 'todo-check-circle border-border-strong bg-transparent'"
    >
      <svg
        v-if="checked"
        viewBox="0 0 16 16"
        class="size-3.5"
        fill="none"
        aria-hidden="true"
      >
        <path
          d="M3.5 8.5L6.5 11.5L12.5 4.5"
          stroke="currentColor"
          stroke-width="2.2"
          stroke-linecap="round"
          stroke-linejoin="round"
          class="todo-check-stroke"
        />
      </svg>
      <svg
        v-else
        viewBox="0 0 16 16"
        class="todo-check-preview text-brand size-3.5"
        fill="none"
        aria-hidden="true"
      >
        <path
          d="M3.5 8.5L6.5 11.5L12.5 4.5"
          stroke="currentColor"
          stroke-width="2.2"
          stroke-linecap="round"
          stroke-linejoin="round"
        />
      </svg>
    </span>
  </button>
</template>
