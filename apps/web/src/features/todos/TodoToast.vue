<script setup lang="ts">
import { useToast } from './use-toast'

const { activeToast, dismissToast, runToastAction } = useToast()
</script>

<template>
  <Transition name="toast-rise">
    <div
      v-if="activeToast"
      :key="activeToast.id"
      role="status"
      aria-live="polite"
      class="px-3.5 py-2 rounded-ylf-pill flex gap-2.5 max-w-[calc(100vw-2rem)] shadow-panel items-center bottom-20 left-1/2 fixed ylf-glass z-ylf-toast -translate-x-1/2 md:bottom-6"
    >
      <span
        class="shrink-0 size-4.5"
        :class="activeToast.tone === 'success'
          ? 'i-lucide-check-circle-2 text-palette-green'
          : activeToast.tone === 'warning'
            ? 'i-lucide-alert-circle text-palette-sun'
            : 'i-lucide-sparkles text-brand'"
      />
      <span class="text-xs text-fg font-medium truncate sm:text-sm">
        {{ activeToast.message }}
      </span>
      <button
        v-if="activeToast.actionLabel"
        type="button"
        class="text-xs text-brand font-semibold px-2.5 py-1 rounded-ylf-pill bg-brand-soft shrink-0 cursor-pointer transition hover:text-fg-onAccent hover:bg-brand"
        @click="runToastAction()"
      >
        {{ activeToast.actionLabel }}
      </button>
      <button
        type="button"
        aria-label="关闭通知"
        class="text-fg-muted rounded-ylf-pill shrink-0 grid h-6 w-6 cursor-pointer transition place-items-center hover:text-fg hover:bg-bg-soft"
        @click="dismissToast(activeToast.id)"
      >
        <span class="i-lucide-x size-3.5" />
      </button>
    </div>
  </Transition>
</template>
