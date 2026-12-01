<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { useRouter } from 'vue-router'
import { useAuth } from './use-auth'

const router = useRouter()
const { completeCallback, startLogin } = useAuth()

const errorMessage = ref<string | null>(null)
const loading = ref(true)

onMounted(async () => {
  try {
    const params = new URLSearchParams(window.location.search)
    await completeCallback(params)
    await router.replace('/')
  }
  catch (error) {
    errorMessage.value = error instanceof Error
      ? error.message
      : '登录回调处理失败'
  }
  finally {
    loading.value = false
  }
})
</script>

<template>
  <main class="text-fg px-4 bg-bg grid place-items-center min-h-svh">
    <section class="rounded-ylf-lg p-7 border border-border bg-surface max-w-420px w-full shadow-panel">
      <div class="mb-4 flex gap-3 items-center">
        <span class="rounded-ylf text-brand bg-brand-soft grid h-10 w-10 place-items-center">
          <span v-if="loading" class="i-lucide-loader-2 text-lg animate-spin" />
          <span v-else-if="errorMessage" class="i-lucide-alert-circle text-lg text-danger" />
          <span v-else class="i-lucide-check text-lg" />
        </span>
        <div>
          <h1 class="text-base text-fg font-semibold">
            {{ loading ? '正在完成云乐坊授权…' : errorMessage ? '授权未能完成' : '授权成功' }}
          </h1>
          <p class="text-xs text-fg-muted">
            {{ loading ? '正在核对账号主体并切换本地待办分区' : '你可以返回待办或重新发起授权' }}
          </p>
        </div>
      </div>

      <p v-if="errorMessage" class="rounded-ylf-sm text-sm text-danger-text mb-5 px-3.5 py-2.5 border border-danger/25 bg-danger-soft">
        {{ errorMessage }}
      </p>

      <div v-if="!loading" class="flex gap-2.5 items-center">
        <button
          type="button"
          class="rounded-ylf-sm text-sm text-fg-onAccent font-medium px-4 py-2.5 bg-brand inline-flex flex-1 gap-1.5 cursor-pointer transition items-center justify-center hover:bg-brand-hover"
          @click="startLogin"
        >
          <span class="i-lucide-refresh-cw text-base" />
          重新授权
        </button>
        <button
          type="button"
          class="rounded-ylf-sm text-sm text-fg font-medium px-4 py-2.5 border border-border bg-surface inline-flex cursor-pointer transition items-center justify-center hover:bg-bg-soft"
          @click="router.replace('/')"
        >
          返回本地模式
        </button>
      </div>
    </section>
  </main>
</template>
