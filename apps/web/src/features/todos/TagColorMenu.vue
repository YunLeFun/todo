<script setup lang="ts">
import { getTagColorStyle, PRESET_TAGS, selectedTagColor, setTagColor } from '../sync/tags'

defineProps<{ tag: string }>()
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
  <span class="rounded-ylf-pill inline-flex gap-1.5 min-w-0 items-center relative focus-within:ring-2">
    <span class="rounded-full shrink-0 h-1.5 w-1.5" :class="getTagColorStyle(tag).dot" aria-hidden="true" />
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
</template>
