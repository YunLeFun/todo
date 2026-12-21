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
import { computed, onBeforeUnmount, shallowRef, watch } from 'vue'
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
const updatingPolicy = shallowRef(false)
const deletingList = shallowRef(false)
const confirmDeleteList = shallowRef(false)
const creatingInvite = shallowRef(false)
const latestInviteUrl = shallowRef<string | null>(null)
const invitesLoading = shallowRef(false)
const expiresInHours = shallowRef<24 | 168 | 720>(168)
const maxUses = shallowRef<1 | 5 | 20 | 50>(20)
const showInviteRules = shallowRef(false)
const lastCreatedRuleLabel = shallowRef('7 天有效 · 限 20 人')
const copiedRecent = shallowRef(false)
let copyTimer: ReturnType<typeof setTimeout> | null = null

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
const currentTitle = computed(() => snapshot.value?.list.title ?? summary.value?.title ?? '')
const isOwner = computed(() => (snapshot.value?.list.role ?? summary.value?.role) === 'owner')
const canManage = computed(() => isOwner.value || (snapshot.value?.list.isAdmin ?? summary.value?.isAdmin))
const changingAdmin = shallowRef(false)
const allowCollaboratorDelete = computed(() => Boolean(snapshot.value?.list.allowCollaboratorDelete ?? summary.value?.allowCollaboratorDelete))
const activeMembers = computed(() => (snapshot.value?.members ?? []).filter(m => m.active))
const visibleHeroMembers = computed(() => activeMembers.value.slice(0, 4))
const extraHeroMembersCount = computed(() => Math.max(0, activeMembers.value.length - visibleHeroMembers.value.length))
const invites = computed(() => (
  props.listId
    ? sharedStore.invitesByListId.get(props.listId) ?? []
    : []
))
const isTitleDirty = computed(() => {
  const clean = renameTitle.value.trim()
  return clean.length > 0 && clean !== currentTitle.value.trim()
})
const currentRuleLabel = computed(() => {
  const daysLabel = expiresInHours.value === 24
    ? '24 小时'
    : expiresInHours.value === 720
      ? '30 天'
      : '7 天'
  return `${daysLabel}有效 · 限 ${maxUses.value} 人`
})
const canWebShare = computed(() => typeof navigator !== 'undefined' && typeof navigator.share === 'function')

let currentLoadSeq = 0

onBeforeUnmount(() => {
  if (copyTimer) {
    clearTimeout(copyTimer)
    copyTimer = null
  }
})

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
    copiedRecent.value = false
    showInviteRules.value = false
    const loadedSnapshot = await sharedStore.refreshSnapshot(nextListId, { force: true }).catch(() => null)
    if (seq !== currentLoadSeq || !open.value || props.listId !== nextListId)
      return
    if (loadedSnapshot?.list.title)
      renameTitle.value = loadedSnapshot.list.title
    if (canManage.value) {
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

async function handleToggleCollaboratorDelete() {
  if (!props.listId || !isOwner.value || updatingPolicy.value)
    return
  const nextValue = !allowCollaboratorDelete.value
  updatingPolicy.value = true
  try {
    const updated = await sharedStore.updateSharedList(props.listId, {
      allowCollaboratorDelete: nextValue,
    })
    if (updated) {
      showToast({
        message: nextValue
          ? '已允许协作者删除任意待办'
          : '已恢复仅拥有者、管理员或提出人可删除',
        tone: 'success',
      })
    }
  }
  catch (error) {
    showToast({
      message: error instanceof Error
        ? error.message
        : '更新协作权限失败，请稍后重试',
      tone: 'warning',
    })
  }
  finally {
    updatingPolicy.value = false
  }
}

async function handleCreateInvite() {
  if (!props.listId || !canManage.value || creatingInvite.value)
    return
  creatingInvite.value = true
  const capturedRule = currentRuleLabel.value
  try {
    const res = await sharedStore.createInvite(props.listId, {
      expiresInHours: expiresInHours.value,
      maxUses: maxUses.value,
    })
    if (!res)
      return
    const url = `${window.location.origin}/join#token=${res.token}`
    latestInviteUrl.value = url
    lastCreatedRuleLabel.value = capturedRule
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
    copiedRecent.value = true
    if (copyTimer)
      clearTimeout(copyTimer)
    copyTimer = setTimeout(() => {
      copiedRecent.value = false
    }, 2500)
    showToast({ message: '邀请链接已复制，可直接发给协作者', tone: 'success' })
  }
  catch {
    showToast({ message: '请手动复制下方邀请链接', tone: 'default' })
  }
}

async function shareInviteLink(url: string) {
  if (!canWebShare.value) {
    await copyInviteLink(url)
    return
  }
  try {
    await navigator.share({
      title: `加入共享清单「${currentTitle.value}」`,
      text: `邀请你一起协作「${currentTitle.value}」`,
      url,
    })
  }
  catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError')
      return
    await copyInviteLink(url)
  }
}

async function handleRevokeInvite(inviteId: string) {
  if (!props.listId || !canManage.value)
    return
  await sharedStore.revokeInvite(props.listId, inviteId)
  showToast({ message: '已撤销该邀请链接', tone: 'default' })
}

async function handleAdmin(targetUid: string, isAdmin: boolean) {
  const list = snapshot.value?.list
  if (!list || !isOwner.value || changingAdmin.value)
    return
  changingAdmin.value = true
  try {
    if (await sharedStore.setAdmin(list.id, targetUid, isAdmin, list.listRevision)) {
      showToast({
        message: isAdmin ? '已设为管理员' : '已撤销管理员',
        tone: 'default',
      })
    }
  }
  catch {
    showToast({ message: '授权未完成，请刷新清单后重试', tone: 'warning' })
  }
  finally {
    changingAdmin.value = false
  }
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

function formatExpiryDetail(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime()))
    return iso
  const seconds = Math.floor((date.getTime() - Date.now()) / 1000)
  if (seconds <= 0)
    return '已过期'
  if (seconds < 3600)
    return '即将过期（不足 1 小时）'
  const shortDate = `${date.getMonth() + 1}月${date.getDate()}日 ${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
  if (seconds < 86400) {
    const hours = Math.max(1, Math.ceil(seconds / 3600))
    return `剩余 ${hours} 小时 · ${shortDate} 到期`
  }
  const days = Math.max(1, Math.ceil(seconds / 86400))
  return `剩余 ${days} 天 · ${shortDate} 到期`
}

function compactInviteUrl(url: string): string {
  const stripped = url.replace(/^https?:\/\//, '')
  const marker = '#token='
  const idx = stripped.indexOf(marker)
  if (idx < 0)
    return stripped
  const prefix = stripped.slice(0, idx + marker.length)
  const token = stripped.slice(idx + marker.length)
  if (token.length <= 10)
    return stripped
  return `${prefix}${token.slice(0, 4)}…${token.slice(-4)}`
}

function memberDisplayName(displayName?: string | null, memberUid?: string): string {
  const clean = displayName?.trim()
  if (clean)
    return clean
  return (memberUid ?? '').slice(0, 8) || '协作者'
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
              成员与共享
            </DialogTitle>
            <DialogDescription class="text-xs text-fg-muted mt-0.5">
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
          <!-- Hero Collaboration Header -->
          <div class="p-3.5 border border-border/80 rounded-ylf bg-bg-soft/45 space-y-3">
            <div class="flex gap-3 items-center">
              <div class="flex shrink-0 items-center -space-x-2">
                <MemberAvatar
                  v-for="member in visibleHeroMembers"
                  :key="member.uid"
                  :name="memberDisplayName(member.displayName, member.uid)"
                  :uid="member.uid"
                  :avatar-url="member.avatarUrl"
                  size="md"
                  class="ring-2 ring-surface"
                />
                <span
                  v-if="extraHeroMembersCount > 0"
                  class="text-[11px] text-fg-muted font-semibold rounded-full bg-bg-soft inline-flex h-8 w-8 ring-2 ring-surface items-center justify-center"
                >
                  +{{ extraHeroMembersCount }}
                </span>
                <button
                  v-else-if="isOwner && activeMembers.length === 1"
                  type="button"
                  :disabled="creatingInvite"
                  title="生成邀请链接"
                  aria-label="生成邀请链接"
                  class="text-brand border border-brand/45 rounded-full border-dashed bg-surface inline-flex h-8 w-8 cursor-pointer ring-2 ring-surface transition items-center justify-center hover:bg-brand-soft/50 disabled:opacity-50"
                  @click="handleCreateInvite"
                >
                  <span class="i-lucide-plus size-3.5" />
                </button>
              </div>

              <div class="flex-1 min-w-0">
                <form v-if="isOwner" class="flex gap-2 items-center" @submit.prevent="handleRename">
                  <input
                    v-model="renameTitle"
                    type="text"
                    maxlength="200"
                    class="text-sm text-fg font-semibold px-2.5 py-1.5 outline-none border border-transparent rounded-ylf-sm bg-transparent flex-1 min-w-0 transition focus:border-brand hover:border-border focus:bg-surface"
                  >
                  <button
                    type="submit"
                    :disabled="!renameTitle.trim() || renaming"
                    class="text-xs font-medium px-2.5 py-1.5 rounded-ylf-sm shrink-0 cursor-pointer transition disabled:opacity-50"
                    :class="isTitleDirty
                      ? 'bg-brand text-fg-onAccent hover:bg-brand-hover'
                      : 'border border-border bg-surface text-fg-muted hover:text-fg hover:bg-bg-soft'"
                  >
                    {{ renaming ? '保存中…' : '保存名称' }}
                  </button>
                </form>
                <div v-else class="text-sm text-fg font-semibold truncate">
                  {{ currentTitle }}
                </div>

                <div class="mt-1 flex gap-2 items-center">
                  <span
                    class="text-[11px] font-semibold px-2 py-0.5 rounded-full"
                    :class="isOwner ? 'bg-brand/12 text-brand' : 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300'"
                  >
                    {{ isOwner ? '拥有者' : canManage ? '管理员' : '协作者' }}
                  </span>
                  <span class="text-xs text-fg-muted">
                    {{ activeMembers.length }} 位成员{{ isOwner && activeMembers.length === 1 ? ' · 发个链接邀请伙伴一起推进' : '' }}
                  </span>
                </div>
              </div>
            </div>
          </div>

          <!-- Invite Collaborators -->
          <section v-if="canManage" class="p-3.5 border border-border rounded-ylf bg-bg-soft/40 space-y-3">
            <div class="flex gap-2 items-center justify-between">
              <div>
                <h3 class="text-xs text-fg font-semibold">
                  邀请协作者
                </h3>
                <p class="text-[11px] text-fg-muted mt-0.5">
                  当前规则：{{ currentRuleLabel }}
                </p>
              </div>
              <div class="flex gap-2 items-center">
                <button
                  type="button"
                  class="text-[11px] text-brand font-medium px-2 py-1 rounded-ylf-xs cursor-pointer hover:bg-brand-soft/45"
                  @click="showInviteRules = !showInviteRules"
                >
                  {{ showInviteRules ? '收起规则' : '调整规则' }}
                </button>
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
            </div>

            <div v-if="showInviteRules" class="pt-2 border-t border-border/60 space-y-2.5">
              <div class="flex flex-wrap gap-1.5 items-center">
                <span class="text-[11px] text-fg-muted w-14">有效期</span>
                <button
                  v-for="opt in ([{ value: 24, label: '24 小时' }, { value: 168, label: '7 天' }, { value: 720, label: '30 天' }] as const)"
                  :key="opt.value"
                  type="button"
                  class="text-[11px] px-2.5 py-1 border rounded-full cursor-pointer transition"
                  :class="expiresInHours === opt.value
                    ? 'border-brand bg-brand/12 text-brand font-semibold'
                    : 'border-border bg-surface text-fg-muted hover:text-fg'"
                  @click="expiresInHours = opt.value"
                >
                  {{ opt.label }}
                </button>
              </div>
              <div class="flex flex-wrap gap-1.5 items-center">
                <span class="text-[11px] text-fg-muted w-14">可用人数</span>
                <button
                  v-for="opt in ([{ value: 1, label: '1 次' }, { value: 5, label: '5 次' }, { value: 20, label: '20 次' }, { value: 50, label: '50 次' }] as const)"
                  :key="opt.value"
                  type="button"
                  class="text-[11px] px-2.5 py-1 border rounded-full cursor-pointer transition"
                  :class="maxUses === opt.value
                    ? 'border-brand bg-brand/12 text-brand font-semibold'
                    : 'border-border bg-surface text-fg-muted hover:text-fg'"
                  @click="maxUses = opt.value"
                >
                  {{ opt.label }}
                </button>
              </div>
            </div>

            <div v-if="latestInviteUrl" class="p-3 border border-brand/30 rounded-ylf-sm bg-brand-soft/35 space-y-2.5">
              <div class="flex items-center justify-between">
                <span class="text-xs text-fg font-semibold inline-flex gap-1.5 items-center">
                  <span class="i-lucide-badge-check text-emerald-600 size-3.5 dark:text-emerald-400" />
                  <span>邀请链接已就绪</span>
                </span>
                <span class="text-[10px] text-brand font-medium px-2 py-0.5 rounded-full bg-brand/12">
                  {{ lastCreatedRuleLabel }}
                </span>
              </div>

              <div class="px-2.5 py-1.5 border border-border/70 rounded-ylf-xs bg-surface flex gap-2 items-center">
                <span class="i-lucide-link text-brand shrink-0 size-3.5" />
                <input
                  :value="latestInviteUrl"
                  type="text"
                  readonly
                  :title="compactInviteUrl(latestInviteUrl)"
                  class="text-xs text-fg-muted font-mono outline-none bg-transparent flex-1 min-w-0 select-all"
                >
              </div>

              <div class="flex gap-2 items-center">
                <button
                  type="button"
                  class="text-xs font-medium px-3 py-1.5 border border-border rounded-ylf-sm bg-surface inline-flex flex-1 gap-1.5 cursor-pointer transition items-center justify-center hover:bg-bg-soft"
                  :class="copiedRecent ? 'text-emerald-700 border-emerald-500/40 dark:text-emerald-300' : 'text-fg'"
                  @click="copyInviteLink(latestInviteUrl)"
                >
                  <span :class="copiedRecent ? 'i-lucide-check size-3.5' : 'i-lucide-copy size-3.5'" />
                  <span>{{ copiedRecent ? '已复制' : '复制链接' }}</span>
                </button>
                <button
                  v-if="canWebShare"
                  type="button"
                  class="text-xs text-fg-onAccent font-medium px-3 py-1.5 rounded-ylf-sm bg-brand inline-flex flex-1 gap-1.5 cursor-pointer transition items-center justify-center hover:bg-brand-hover"
                  @click="shareInviteLink(latestInviteUrl)"
                >
                  <span class="i-lucide-share size-3.5" />
                  <span>分享</span>
                </button>
              </div>
            </div>

            <div v-if="invitesLoading" class="text-[11px] text-fg-muted">
              正在读取有效邀请…
            </div>
            <ul v-else-if="invites.length > 0" class="pt-1 space-y-2">
              <li
                v-for="inv in invites"
                :key="inv.id"
                class="px-3 py-2 border border-border/70 rounded-ylf-sm bg-surface flex gap-3 items-center justify-between"
              >
                <div class="flex-1 min-w-0 space-y-1">
                  <div class="text-xs text-fg font-medium">
                    已用 {{ inv.useCount }}/{{ inv.maxUses }} 次
                  </div>
                  <div class="rounded-full bg-bg-soft h-1.5 w-full overflow-hidden">
                    <div
                      class="rounded-full bg-brand h-full transition-all"
                      :style="{ width: `${Math.min(100, Math.round((inv.useCount / Math.max(1, inv.maxUses)) * 100))}%` }"
                    />
                  </div>
                  <div class="text-[11px] text-fg-muted">
                    {{ formatExpiryDetail(inv.expiresAt) }}
                  </div>
                </div>
                <button
                  type="button"
                  class="text-xs text-danger-text font-medium px-2 py-1 rounded-ylf-xs shrink-0 cursor-pointer hover:bg-danger-soft"
                  @click="handleRevokeInvite(inv.id)"
                >
                  撤销
                </button>
              </li>
            </ul>
          </section>

          <!-- Collaboration Permissions -->
          <section class="p-3.5 border border-border rounded-ylf bg-bg-soft/40 flex gap-3 items-center justify-between">
            <div class="min-w-0">
              <h3 class="text-xs text-fg font-semibold">
                协作权限 · 允许协作者删除任意待办
              </h3>
              <p class="text-[11px] text-fg-muted leading-relaxed mt-0.5">
                {{ allowCollaboratorDelete
                  ? '已开启：所有协作者均可删除任意待办（含他人创建与已完成项）'
                  : '默认关闭：协作者仅可删除自己创建的待办，拥有者可随时调整' }}
              </p>
            </div>
            <button
              v-if="isOwner"
              type="button"
              role="switch"
              :aria-checked="allowCollaboratorDelete"
              aria-label="允许协作者删除任意待办"
              :disabled="updatingPolicy"
              class="rounded-full shrink-0 h-6 w-10.5 cursor-pointer transition-colors relative disabled:opacity-55"
              :class="allowCollaboratorDelete ? 'bg-brand' : 'bg-fg/20'"
              @click="handleToggleCollaboratorDelete"
            >
              <span
                class="rounded-full bg-white h-4.5 w-4.5 shadow-xs transition-transform left-0.75 top-0.75 absolute"
                :class="allowCollaboratorDelete ? 'translate-x-4.5' : 'translate-x-0'"
              />
            </button>
            <span
              v-else
              class="text-[11px] font-medium px-2 py-0.5 rounded-full shrink-0"
              :class="allowCollaboratorDelete
                ? 'bg-brand/12 text-brand'
                : 'bg-fg/8 text-fg-muted'"
            >
              {{ allowCollaboratorDelete ? '已开启' : '未开启' }}
            </span>
          </section>

          <!-- Members Section -->
          <section class="space-y-2">
            <h3 class="text-xs text-fg font-semibold">
              当前成员（{{ activeMembers.length }}）
            </h3>
            <ul class="border border-border rounded-ylf overflow-hidden divide-border/70 divide-y">
              <li
                v-for="member in activeMembers"
                :key="member.uid"
                class="px-3 py-2.5 bg-surface flex gap-2.5 items-center justify-between"
              >
                <div class="flex gap-2.5 min-w-0 items-center">
                  <MemberAvatar :name="memberDisplayName(member.displayName, member.uid)" :uid="member.uid" :avatar-url="member.avatarUrl" size="md" />
                  <div class="min-w-0">
                    <div class="text-xs text-fg font-medium flex gap-1.5 items-center">
                      <span class="truncate">{{ memberDisplayName(member.displayName, member.uid) }}</span>
                      <span
                        v-if="member.uid === uid"
                        class="text-[10px] text-brand font-semibold px-1.5 py-0.25 rounded-full bg-brand/12"
                      >
                        我
                      </span>
                    </div>
                    <div class="text-[11px] text-fg-muted">
                      {{ member.role === 'owner'
                        ? '拥有者 · 可管理成员与删除任意待办'
                        : member.isAdmin ? '管理员 · 可管理普通成员与删除任意待办' : (allowCollaboratorDelete
                          ? '协作者 · 可新增编辑与删除任意待办'
                          : '协作者 · 可新增编辑与删除自己提出的待办') }}
                    </div>
                  </div>
                </div>

                <button
                  v-if="isOwner && member.role === 'editor'"
                  type="button"
                  class="text-xs text-primary cursor-pointer"
                  :data-testid="`shared.admin.${member.uid}`"
                  :disabled="changingAdmin"
                  @click="handleAdmin(member.uid, !member.isAdmin)"
                >
                  {{ member.isAdmin ? '撤销管理员' : '设为管理员' }}
                </button>
                <button
                  v-if="(isOwner || (canManage && !member.isAdmin)) && member.role === 'editor'"
                  type="button"
                  class="text-xs text-danger-text px-2 py-1 rounded-ylf-xs cursor-pointer hover:bg-danger-soft"
                  @click="handleRemoveMember(member.uid)"
                >
                  移除
                </button>
              </li>
            </ul>
          </section>

          <!-- Danger Zone -->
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
