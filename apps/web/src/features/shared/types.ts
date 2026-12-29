import type { TodoStatus } from '@/features/sync'

export type SharedListRole = 'owner' | 'editor'

export interface SharedMemberPreview {
  uid: string
  displayName: string
  avatarUrl?: string | null
  isAdmin?: boolean
  role: SharedListRole
}

export interface SharedMemberView {
  uid: string
  displayName: string
  avatarUrl?: string | null
  isAdmin?: boolean
  role: SharedListRole | null
  active: boolean
  joinedAt: string | null
}

export interface SharedListSummary {
  id: string
  title: string
  ownerUid: string
  isAdmin?: boolean
  role: SharedListRole
  membershipInstanceId: string
  listRevision: string
  allowCollaboratorDelete?: boolean
  groupTags?: string[]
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
  createdAt: string
  updatedAt: string
  lastActivityAt?: string
  deletedAt: string | null
}

export interface SharedListSnapshotHeader {
  id: string
  title: string
  ownerUid: string
  isAdmin?: boolean
  role: SharedListRole
  membershipInstanceId: string
  listRevision: string
  allowCollaboratorDelete?: boolean
  groupTags?: string[]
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
  ownerAvatarUrl?: string | null
  memberCount: number
  maxMembers: number
  alreadyMember: boolean
  expiresAt: string
}

export interface SharedMutationConflictState {
  listId: string
  taskId: string
  serverTask: SharedTaskRecord | null
  draftValue: SharedTaskValue
  isDeletedOnServer: boolean
}

export interface CreateSharedListRequest {
  requestId: number
  sourceListId?: string
  origin: 'quick_copy' | 'new'
  uid: string
  sessionId: string | null
}
