<script setup lang="ts">
import { useEventListener, useIntervalFn } from '@vueuse/core'
import { defineAsyncComponent, onMounted, ref, watch } from 'vue'
import { useAuth } from '@/features/auth'
import AppSidebar from './AppSidebar.vue'
import MobileTabBar from './MobileTabBar.vue'
import { useTodoStore } from './store'
import TaskListPane from './TaskListPane.vue'

const TaskDetailDrawer = defineAsyncComponent(() => import('./TaskDetailDrawer.vue'))

const store = useTodoStore()
const { uid } = useAuth()

const mobileSidebarOpen = ref(false)
const listPaneRef = ref<InstanceType<typeof TaskListPane> | null>(null)

onMounted(async () => {
  await store.switchPartition(uid.value)
})

watch(uid, async (nextUid, prevUid) => {
  if (nextUid !== prevUid)
    await store.switchPartition(nextUid)
})

useEventListener(window, 'online', () => {
  void store.syncNow()
})

useIntervalFn(() => {
  store.refreshTodayKey()
}, 60_000)

useEventListener(document, 'visibilitychange', () => {
  if (document.visibilityState === 'visible') {
    store.refreshTodayKey()
    void store.syncNow()
  }
})

useEventListener(window, 'keydown', (event: KeyboardEvent) => {
  const target = event.target as HTMLElement | null
  const isTyping = target?.tagName === 'INPUT' || target?.tagName === 'TEXTAREA' || target?.isContentEditable

  if (event.key === 'Escape') {
    if (store.selectedTaskId)
      store.selectedTaskId = null
    mobileSidebarOpen.value = false
    return
  }

  if (isTyping || event.metaKey || event.ctrlKey || event.altKey)
    return

  if (event.key === '/') {
    event.preventDefault()
    void listPaneRef.value?.focusSearch()
  }
  else if (event.key.toLowerCase() === 'n') {
    event.preventDefault()
    listPaneRef.value?.focusQuickAdd()
  }
})
</script>

<template>
  <div class="font-ui text-fg bg-bg flex w-full overflow-hidden h-svh">
    <div class="h-full hidden md:block">
      <AppSidebar />
    </div>

    <div
      v-if="mobileSidebarOpen"
      class="flex inset-0 fixed z-ylf-overlay md:hidden"
    >
      <div
        class="bg-black/35 inset-0 fixed backdrop-blur-xs"
        @click="mobileSidebarOpen = false"
      />
      <div class="h-full relative z-10">
        <AppSidebar @navigate="mobileSidebarOpen = false" />
      </div>
    </div>

    <TaskListPane
      ref="listPaneRef"
      @open-sidebar="mobileSidebarOpen = true"
    />

    <MobileTabBar @open-lists="mobileSidebarOpen = true" />

    <div
      v-if="store.selectedTask"
      class="bg-surface inset-0 fixed z-ylf-modal lg:h-full lg:static lg:z-auto"
    >
      <TaskDetailDrawer />
    </div>
  </div>
</template>
