<script setup lang="ts">
import { computed } from 'vue'
import { getTagColorStyle, PRESET_TAGS, selectedTagColor, setTagColor } from '../sync/tags'

const props = defineProps<{ tag: string }>()
const emit = defineEmits<{ remove: [tag: string] }>()
const color = computed(() => getTagColorStyle(props.tag))
const choices = [
  '自动',
  '红色',
  '橙色',
  '黄色',
  '绿色',
  '蓝色',
  '紫色',
]

function choose(tag: string, event: Event) {
  setTagColor(tag, Number((event.target as HTMLSelectElement).value))
}
</script>

<template>
  <span
    class="text-xs px-2 py-0.5 border rounded-ylf-pill inline-flex gap-1.5 max-w-full items-center"
    :class="color.pill"
  >
    <span class="rounded-ylf-pill inline-flex gap-1.5 min-w-0 items-center relative focus-within:ring-2">
      <span class="rounded-full shrink-0 h-1.5 w-1.5" :class="color.dot" aria-hidden="true" />
      <span class="truncate">{{ tag }}</span>
      <select
        v-if="!PRESET_TAGS.some(name => name === tag)"
        :aria-label="`设置标签 ${tag} 的颜色`"
        title="设置本机同名标签的颜色"
        class="opacity-0 h-full w-full cursor-pointer inset-0 absolute"
        :value="selectedTagColor(tag)"
        @change="choose(tag, $event)"
      >
        <option v-for="(choice, index) in choices" :key="choice" :value="index - 1">
          {{ choice }}
        </option>
      </select>
    </span>
    <button
      type="button"
      :aria-label="`移除标签 ${tag}`"
      class="rounded-ylf-pill opacity-75 shrink-0 grid h-4 w-4 cursor-pointer transition place-items-center hover:text-danger-text hover:bg-danger-soft/80 hover:opacity-100"
      @click="emit('remove', tag)"
    >
      <span class="i-lucide-x size-3" />
    </button>
  </span>
</template>
