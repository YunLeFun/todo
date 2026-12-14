<script setup lang="ts">
import {
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogOverlay,
  DialogPortal,
  DialogRoot,
  DialogTitle,
} from 'reka-ui'
import { computed, shallowRef, watch } from 'vue'
import { useAuth } from '@/features/auth'
import { useToast } from '@/features/todos/use-toast'
import MemberAvatar from './MemberAvatar.vue'
import { useSharedListsStore } from './store'

interface Props {
  listId: string | null
}

const props = defineProps<Props>()
const open = defineModel<boolean>('open', { required: true })

const sharedStore = useSharedListsStore()
const { uid } = useAuth()
const { showToast } = useToast()

const renameTitle = shallowRef('')
const renaming = shallowRef(false)
const deletingList = shallowRef(false)
const confirmDeleteList = shallowRef(false)
const creatingInvite = shallowRef(false)
const latestInviteUrl = shallowRef<string | null>(null)
const invitesLoading = shallowRef(false)

const summary = computed(() => (
  props.listId
    ? sharedStore.lists.find(l => l.id === props.listId) ?? null
    : null
))
const snapshot = computed(() => (
  props.listId
    ? sharedStore.snapshotsByListId.get(props.listId) ?? null
    : null
))
const isOwner = computed(() => (snapshot.value?.list.role ?? summary.value?.role) === 'owner')
const activeMembers = computed(() => (snapshot.value?.members ?? []).filter(m => m.active))
const invites = computed(() => (
  props.listId
    ? sharedStore.invitesByListId.get(props.listId) ?? []
    : []
))

let currentLoadSeq = 0

watch(
  [
    open,
    () => props.listId,
  ],
  async ([isOpen, nextListId]) => {
    const seq = ++currentLoadSeq
    if (!isOpen || !nextListId)
      return
    renameTitle.value = snapshot.value?.list.title ?? summary.value?.title ?? ''
    latestInviteUrl.value = null
    confirmDeleteList.value = false
    const loadedSnapshot = await sharedStore.refreshSnapshot(nextListId, { force: true }).catch(() => null)
    if (seq !== currentLoadSeq || !open.value || props.listId !== nextListId)
      return
    if (loadedSnapshot?.list.title)
      renameTitle.value = loadedSnapshot.list.title
    if ((loadedSnapshot?.list.role ?? summary.value?.role) === 'owner') {
      invitesLoading.value = true
      try {
        await sharedStore.loadInvites(nextListId).catch(() => [])
      }
      finally {
        if (seq === currentLoadSeq)
          invitesLoading.value = false
      }
    }
  },
  { immediate: true },
)

async function handleRename() {
  const clean = renameTitle.value.trim()
  if (!props.listId || !clean || !isOwner.value || renaming.value)
    return
  renaming.value = true
  try {
    await sharedStore.renameSharedList(props.listId, clean)
    showToast({ message: '已更新共享清单名称', tone: 'success' })
  }
  finally {
    renaming.value = false
  }
}

async function handleCreateInvite() {
  if (!props.listId || !isOwner.value || creatingInvite.value)
    return
  creatingInvite.value = true
  try {
    const res = await sharedStore.createInvite(props.listId, {
      expiresInHours: 168,
      maxUses: 20,
    })
    if (!res)
      return
    const url = `${window.location.origin}/join#token=${res.token}`
    latestInviteUrl.value = url
    await copyInviteLink(url)
  }
  catch (error) {
    showToast({
      message: error instanceof Error
        ? error.message
        : '生成邀请链接失败',
      tone: 'warning',
    })
  }
  finally {
    creatingInvite.value = false
  }
}

async function copyInviteLink(url: string) {
  try {
    await navigator.clipboard.writeText(url)
    showToast({ message: '邀请链接已复制，可直接发给协作者', tone: 'success' })
  }
  catch {
    showToast({ message: '请手动复制下方邀请链接', tone: 'default' })
  }
}

async function handleRevokeInvite(inviteId: string) {
  if (!props.listId || !isOwner.value)
    return
  await sharedStore.revokeInvite(props.listId, inviteId)
  showToast({ message: '已撤销该邀请链接', tone: 'default' })
}

async function handleRemoveMember(targetUid: string) {
  if (!props.listId)
    return
  const ok = await sharedStore.leaveOrRemoveMember(props.listId, targetUid)
  if (ok && (targetUid === 'me' || targetUid === uid.value)) {
    open.value = false
    showToast({ message: '已退出该共享清单', tone: 'default' })
  }
  else if (ok) {
    showToast({ message: '已移除该成员', tone: 'default' })
  }
}

async function handleDeleteList() {
  if (!props.listId || !isOwner.value || deletingList.value)
    return
  deletingList.value = true
  try {
    const ok = await sharedStore.deleteSharedList(props.listId)
    if (ok) {
      open.value = false
      showToast({ message: '已解散该共享清单', tone: 'default' })
    }
  }
  finally {
    deletingList.value = false
  }
}

function formatExpiry(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime()))
    return iso
  return `${date.getMonth() + 1}月${date.getDate()}日 ${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
}
</script>

<template>
  <DialogRoot v-model:open="open">
    <DialogPortal>
      <DialogOverlay class="bg-black/35 inset-0 fixed backdrop-blur-xs z-ylf-overlay" />
      <DialogContent
        class="p-6 border border-border rounded-ylf-lg bg-surface max-h-[85svh] max-w-500px w-[calc(100vw-2rem)] shadow-panel left-1/2 top-1/2 fixed overflow-y-auto z-ylf-modal focus:outline-none -translate-x-1/2 -translate-y-1/2"
      >
        <div class="flex items-start justify-between">
          <div>
            <DialogTitle class="text-base text-fg font-semibold">
              共享与成员管理
            </DialogTitle>
            <DialogDescription class="text-xs text-fg-muted mt-1">
              {{ isOwner ? '生成邀请链接分享给协作者，或管理当前清单成员。' : '查看协作伙伴或退出当前共享清单。' }}
            </DialogDescription>
          </div>
          <DialogClose as-child>
            <button
              type="button"
              aria-label="关闭"
              class="text-fg-muted rounded-ylf-2xs grid h-7 w-7 cursor-pointer place-items-center hover:text-fg hover:bg-fg/5"
            >
              <span class="i-lucide-x size-4" />
            </button>
          </DialogClose>
        </div>

        <div class="mt-4 space-y-5">
          <form v-if="isOwner" class="flex gap-2 items-center" @submit.prevent="handleRename">
            <input
              v-model="renameTitle"
              type="text"
              maxlength="200"
              class="text-sm text-fg px-3 py-2 outline-none border border-border rounded-ylf-sm bg-[var(--todo-well-bg)] flex-1 focus:border-brand focus:bg-surface"
            >
            <button
              type="submit"
              :disabled="!renameTitle.trim() || renaming"
              class="text-xs text-fg font-medium px-3 py-2 border border-border rounded-ylf-sm bg-surface cursor-pointer hover:bg-bg-soft disabled:opacity-50"
            >
              保存名称
            </button>
          </form>

          <section v-if="isOwner" class="p-3.5 border border-border rounded-ylf-sm bg-bg-soft/50 space-y-3">
            <div class="flex items-center justify-between">
              <div>
                <h3 class="text-xs text-fg font-semibold">
                  邀请链接
                </h3>
                <p class="text-[11px] text-fg-muted mt-0.5">
                  7 天内有效、最多 20 人加入；可随时撤销失效
                </p>
              </div>
              <button
                type="button"
                :disabled="creatingInvite"
                class="text-xs text-fg-onAccent font-medium px-3 py-1.5 rounded-ylf-sm bg-brand inline-flex gap-1.5 cursor-pointer transition items-center hover:bg-brand-hover disabled:opacity-50"
                @click="handleCreateInvite"
              >
                <span class="i-lucide-link size-3.5" />
                <span>{{ creatingInvite ? '生成中…' : '生成邀请链接' }}</span>
              </button>
            </div>

            <div v-if="latestInviteUrl" class="p-2.5 border border-brand/35 rounded-ylf-xs bg-brand-soft/45 flex gap-2 items-center">
              <input
                :value="latestInviteUrl"
                type="text"
                readonly
                class="text-xs text-fg outline-none bg-transparent flex-1 min-w-0 select-all"
              >
              <button
                type="button"
                class="text-xs text-brand font-medium px-2.5 py-1 rounded-ylf-xs bg-surface shrink-0 cursor-pointer hover:bg-bg-soft"
                @click="copyInviteLink(latestInviteUrl)"
              >
                复制
              </button>
            </div>

            <div v-if="invitesLoading" class="text-[11px] text-fg-muted">
              正在读取有效邀请…
            </div>
            <ul v-else-if="invites.length > 0" class="space-y-1.5">
              <li
                v-for="inv in invites"
                :key="inv.id"
                class="text-[11px] px-2.5 py-1.5 border border-border/70 rounded-ylf-xs bg-surface flex gap-2 items-center justify-between"
              >
                <span class="text-fg-muted">
                  已用 {{ inv.useCount }}/{{ inv.maxUses }} 次 · 有效期至 {{ formatExpiry(inv.expiresAt) }}
                </span>
                <button
                  type="button"
                  class="text-danger-text font-medium cursor-pointer hover:underline"
                  @click="handleRevokeInvite(inv.id)"
                >
                  撤销
                </button>
              </li>
            </ul>
          </section>

          <section class="space-y-2">
            <h3 class="text-xs text-fg font-semibold">
              当前成员（{{ activeMembers.length }}）
            </h3>
            <ul class="border border-border rounded-ylf-sm divide-border/70 divide-y">
              <li
                v-for="member in activeMembers"
                :key="member.uid"
                class="px-3 py-2.5 flex gap-2.5 items-center justify-between"
              >
                <div class="flex gap-2.5 min-w-0 items-center">
                  <MemberAvatar :name="member.displayName" :uid="member.uid" size="md" />
                  <div class="min-w-0">
                    <div class="text-xs text-fg font-medium flex gap-1.5 items-center">
                      <span class="truncate">{{ member.displayName }}</span>
                      <span v-if="member.uid === uid" class="text-[10px] text-fg-muted">(我)</span>
                    </div>
                    <div class="text-[11px] text-fg-muted">
                      {{ member.role === 'owner' ? '清单主人 · 可管理成员与删除任意待办' : '协作者 · 可新增编辑与删除自己提出的待办' }}
                    </div>
                  </div>
                </div>

                <button
                  v-if="isOwner && member.role !== 'owner'"
                  type="button"
                  class="text-xs text-danger-text px-2 py-1 rounded-ylf-xs cursor-pointer hover:bg-danger-soft"
                  @click="handleRemoveMember(member.uid)"
                >
                  移除
                </button>
              </li>
            </ul>
          </section>

          <div class="pt-2 border-t border-border/75 flex items-center justify-between">
            <button
              v-if="!isOwner"
              type="button"
              class="text-xs text-danger-text px-3 py-1.5 rounded-ylf-sm bg-danger-soft cursor-pointer hover:bg-danger/15"
              @click="handleRemoveMember('me')"
            >
              退出该共享清单
            </button>

            <template v-else>
              <button
                v-if="!confirmDeleteList"
                type="button"
                class="text-xs text-danger-text px-3 py-1.5 rounded-ylf-sm bg-danger-soft cursor-pointer hover:bg-danger/15"
                @click="confirmDeleteList = true"
              >
                解散共享清单
              </button>
              <div v-else class="flex gap-2 items-center">
                <span class="text-xs text-danger-text">解散后所有成员都将无法访问，确认？</span>
                <button
                  type="button"
                  :disabled="deletingList"
                  class="text-xs text-white font-medium px-3 py-1.5 rounded-ylf-sm bg-danger cursor-pointer disabled:opacity-50"
                  @click="handleDeleteList"
                >
                  {{ deletingList ? '解散中…' : '确认解散' }}
                </button>
                <button
                  type="button"
                  class="text-xs text-fg-muted px-2.5 py-1.5 cursor-pointer"
                  @click="confirmDeleteList = false"
                >
                  取消
                </button>
              </div>
            </template>
          </div>
        </div>
      </DialogContent>
    </DialogPortal>
  </DialogRoot>
</template>
