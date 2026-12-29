import type { TodoStatus } from '../todo/types.js'

export type SharedListRole = 'owner' | 'editor'

export interface SharedMemberPreview {
  uid: string
  displayName: string
  avatarUrl: string | null
  role: SharedListRole
}

export interface SharedMemberView {
  isAdmin?: boolean
  uid: string
  displayName: string
  avatarUrl: string | null
  role: SharedListRole | null
  active: boolean
  joinedAt: string | null
}

export interface SharedListSummary {
  id: string
  title: string
  ownerUid: string
  role: SharedListRole
  isAdmin?: boolean
  membershipInstanceId: string
  listRevision: string
  allowCollaboratorDelete: boolean
  groupTags: string[]
  activeTaskCount: number
  completedTaskCount: number
  memberCount: number
  membersPreview: SharedMemberPreview[]
  updatedAt: string
}

export interface SharedTaskBody {
  content: string
  contentType: 'text'
}

export interface SharedTaskChecklistItem {
  id: string
  displayName: string
  isChecked: boolean
}

export interface SharedTaskLinkedResource {
  id?: string
  webUrl: string
  displayName?: string
}

export interface SharedTaskDueDateTime {
  dateTime: string
  timeZone?: string
}

export type SharedTaskImportance = 'low' | 'normal' | 'high'

export interface SharedTaskValue {
  title: string
  status: TodoStatus
  importance?: SharedTaskImportance
  body?: SharedTaskBody
  dueDateTime?: SharedTaskDueDateTime
  checklistItems?: SharedTaskChecklistItem[]
  linkedResources?: SharedTaskLinkedResource[]
  tags?: string[]
  assigneeUid?: string | null
}

export interface SharedTaskRecord {
  id: string
  version: number
  value: SharedTaskValue | null
  createdByUid: string
  updatedByUid: string
  completedByUid: string | null
  completedAt: string | null
  lastActivityAt?: string
  createdAt: string
  updatedAt: string
  deletedAt: string | null
}

export interface SharedListSnapshotHeader {
  id: string
  title: string
  ownerUid: string
  role: SharedListRole
  isAdmin?: boolean
  membershipInstanceId: string
  listRevision: string
  allowCollaboratorDelete: boolean
  groupTags: string[]
  updatedAt: string
}

export interface SharedListSnapshot {
  list: SharedListSnapshotHeader
  members: SharedMemberView[]
  tasks: SharedTaskRecord[]
}

export interface SharedInviteMeta {
  id: string
  expiresAt: string
  maxUses: number
  useCount: number
  createdAt: string
}

export interface SharedInvitePreview {
  listId: string
  listTitle: string
  ownerDisplayName: string
  ownerAvatarUrl: string | null
  memberCount: number
  maxMembers: number
  alreadyMember: boolean
  expiresAt: string
}

export interface SharedListLimits {
  maxOwnedLists: number
  maxJoinedLists: number
  maxMembersPerList: number
  maxTasksPerList: number
  maxActiveInvitesPerList: number
}

export type SharedInviteErrorCode
  = | 'invite_invalid'
    | 'invite_revoked'
    | 'invite_expired'
    | 'invite_exhausted'

export class SharedStorageNotReadyError extends Error {
  constructor(message = '共享清单数据库表尚未迁移，请联系管理员执行迁移脚本') {
    super(message)
    this.name = 'SharedStorageNotReadyError'
  }
}

export interface SharedProfileAvatarPatch {
  update: boolean
  url: string | null
}

export interface SharedListStore {
  upsertSharedProfile: (
    uid: string,
    displayName: string,
    nowIso: string,
    avatar?: SharedProfileAvatarPatch,
  ) => Promise<{
    displayName: string
    avatarUrl: string | null
    affectedUids: string[]
  }>

  listSharedLists: (uid: string) => Promise<SharedListSummary[]>

  createSharedList: (input: {
    id: string
    ownerUid: string
    title: string
    ownerDisplayName: string
    ownerAvatarUrl?: string | null
    membershipInstanceId: string
    nowIso: string
    limits: SharedListLimits
  }) => Promise<
    | { status: 'created' | 'existing', list: SharedListSummary }
    | { status: 'limit_reached', error: 'owned_list_limit_reached' | 'joined_list_limit_reached' }
    | { status: 'conflict', error: 'list_id_conflict' }
  >

  updateSharedList: (
    uid: string,
    listId: string,
    patch: { title?: string, allowCollaboratorDelete?: boolean, groupTags?: string[] },
    nowIso: string,
  ) => Promise<
    | { status: 'ok', list: SharedListSummary, notifyUids: string[] }
    | { status: 'forbidden', error: 'not_a_member' | 'owner_required' }
  >

  renameSharedListTag: (
    uid: string,
    listId: string,
    input: { fromTag: string, toTag: string },
    nowIso: string,
  ) => Promise<
    | { status: 'ok', list: SharedListSummary, updatedTaskCount: number, listRevision: string, notifyUids: string[] }
    | { status: 'forbidden', error: 'not_a_member' }
    | { status: 'error', error: 'payload_too_large' }
    | { status: 'conflict', error: 'list_conflict' }
  >

  deleteSharedList: (uid: string, listId: string, nowIso: string) => Promise<
    | { status: 'ok', notifyUids: string[] }
    | { status: 'forbidden', error: 'not_a_member' | 'owner_required' }
  >

  getSharedListSnapshot: (uid: string, listId: string, knownRevision?: string | null) => Promise<
    | { status: 'ok', snapshot: SharedListSnapshot }
    | { status: 'not_modified', listRevision: string }
    | { status: 'forbidden', error: 'not_a_member' }
  >

  applySharedTaskMutation: (input: {
    listId: string
    actorUid: string
    membershipInstanceId: string
    mutationId: string
    taskId: string
    expectedVersion: number
    value: SharedTaskValue | null
    requestHash: string
    nowIso: string
    limits: SharedListLimits
  }) => Promise<
    | { status: 'ok', task: SharedTaskRecord, listRevision: string, notifyUids: string[] }
    | { status: 'forbidden', error: 'not_a_member' | 'forbidden_delete' }
    | {
      status: 'conflict'
      error: 'membership_changed' | 'version_conflict' | 'mutation_reused' | 'invalid_assignee' | 'list_task_limit_reached'
      task?: SharedTaskRecord | null
      listRevision?: string
    }
  >

  createSharedInvite: (input: {
    listId: string
    actorUid: string
    inviteId: string
    tokenHash: string
    expiresAt: string
    maxUses: number
    nowIso: string
    limits: SharedListLimits
  }) => Promise<
    | { status: 'ok', invite: SharedInviteMeta }
    | { status: 'forbidden', error: 'not_a_member' | 'owner_required' }
    | { status: 'limit_reached', error: 'invite_limit_reached' }
  >

  listSharedInvites: (uid: string, listId: string, nowIso: string) => Promise<
    | { status: 'ok', invites: SharedInviteMeta[] }
    | { status: 'forbidden', error: 'not_a_member' | 'owner_required' }
  >

  revokeSharedInvite: (uid: string, listId: string, inviteId: string, nowIso: string) => Promise<
    | { status: 'ok' }
    | { status: 'not_found' }
    | { status: 'forbidden', error: 'not_a_member' | 'owner_required' }
  >

  previewSharedInvite: (uid: string, tokenHash: string, nowIso: string, maxMembersPerList: number) => Promise<
    | { status: 'ok', preview: SharedInvitePreview }
    | { status: 'error', error: SharedInviteErrorCode }
  >

  joinSharedInvite: (input: {
    uid: string
    tokenHash: string
    displayName: string
    avatarUrl?: string | null
    membershipInstanceId: string
    nowIso: string
    limits: SharedListLimits
  }) => Promise<
    | { status: 'joined' | 'already_member', list: SharedListSummary, notifyUids: string[] }
    | { status: 'error', error: SharedInviteErrorCode | 'list_member_limit_reached' | 'joined_list_limit_reached' }
  >

  setSharedAdmin: (uid: string, listId: string, targetUid: string, enabled: boolean, revision: string, nowIso: string) => Promise<
    | { status: 'ok', notifyUids: string[] }
    | { status: 'forbidden' | 'conflict' }
  >

  removeSharedMember: (uid: string, listId: string, targetUid: string, nowIso: string) => Promise<
    | { status: 'ok', notifyUids: string[] }
    | { status: 'forbidden', error: 'not_a_member' | 'owner_required' }
    | { status: 'bad_request', error: 'owner_cannot_leave' }
    | { status: 'not_found' }
  >
}
