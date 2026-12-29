export type TodoStatus
  = | 'notStarted'
    | 'inProgress'
    | 'completed'
    | 'waitingOnOthers'
    | 'deferred'

export type SharedListRole = 'owner' | 'editor'
export type SharedTaskImportance = 'low' | 'normal' | 'high'
export type TodoListScope = 'shared' | 'personal'
export type PersonalRecordKind = 'list' | 'task'

export interface PersonalListGroupRef {
  id: string
  name: string
}

export interface PersonalListValue {
  title: string
  group?: PersonalListGroupRef
  [key: string]: unknown
}

export interface PersonalTaskBody {
  content: string
  contentType: 'text' | 'html'
}

export interface PersonalTaskChecklistItem {
  id?: string
  displayName: string
  isChecked: boolean
}

export interface PersonalTaskLinkedResource {
  id?: string
  webUrl?: string
  applicationName?: string
  displayName?: string
  externalId?: string
}

export interface PersonalTaskAttachmentMeta {
  id: string
  name: string
  contentType: string
  size: number
  sha256: string
  width?: number
  height?: number
  createdAt?: string
}

export type TodoRecurrencePreset = 'none' | 'daily' | 'weekdays' | 'weekly' | 'monthly' | 'yearly'

export interface TodoRecurrencePattern {
  type: string
  interval?: number
  daysOfWeek?: string[]
  dayOfMonth?: number
  month?: number
  index?: string
  firstDayOfWeek?: string
  [key: string]: unknown
}

export interface TodoRecurrenceRange {
  type: string
  startDate?: string
  endDate?: string
  numberOfOccurrences?: number
  [key: string]: unknown
}

export interface TodoRecurrence {
  pattern: TodoRecurrencePattern
  range?: TodoRecurrenceRange
  [key: string]: unknown
}

export interface TodoReminderEntry {
  id: string
  dateTime: string
  timeZone?: string
}

export interface PersonalTaskValue {
  title: string
  status: TodoStatus
  listId?: string
  importance?: SharedTaskImportance
  sortOrder?: number
  body?: PersonalTaskBody | string
  dueDateTime?: SharedTaskDueDateTime
  completedDateTime?: SharedTaskDueDateTime
  startDateTime?: SharedTaskDueDateTime
  reminderDateTime?: SharedTaskDueDateTime
  isReminderOn?: boolean
  additionalReminders?: TodoReminderEntry[]
  myDayDate?: string
  tags?: string[]
  recurrence?: TodoRecurrence | Record<string, unknown>
  checklistItems?: PersonalTaskChecklistItem[]
  linkedResources?: PersonalTaskLinkedResource[]
  attachments?: unknown[]
  [key: string]: unknown
}

export interface PersonalListRecord {
  id: string
  kind: 'list'
  version: number
  value: PersonalListValue | null
  createdAt?: string | null
  updatedAt: string
  deletedAt: string | null
}

export interface PersonalTaskRecord {
  id: string
  kind: 'task'
  version: number
  value: PersonalTaskValue | null
  createdAt?: string | null
  lastActivityAt?: string
  updatedAt: string
  deletedAt: string | null
}

export type PersonalRecord = PersonalListRecord | PersonalTaskRecord

export interface PersonalListSummary {
  id: string
  title: string
  version: number
  group?: PersonalListGroupRef
  activeTaskCount: number
  completedTaskCount: number
  updatedAt: string
}

export interface PersonalInboxSummary {
  activeTaskCount: number
  completedTaskCount: number
}

export interface PersonalSnapshot {
  lists: PersonalListRecord[]
  tasks: PersonalTaskRecord[]
  listSummaries: PersonalListSummary[]
  inbox: PersonalInboxSummary
}

export interface PersonalMutationInput {
  mutationId: string
  id: string
  kind: PersonalRecordKind
  version: number
  value: PersonalListValue | PersonalTaskValue | null
  removeGroup?: boolean
}

export interface PersonalMutationResult {
  record: PersonalRecord
}

export interface SyncPageResponse {
  records: PersonalRecord[]
  cursor: string
  hasMore: boolean
}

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
  lastActivityAt?: string
  updatedAt: string
  deletedAt: string | null
  canDelete?: boolean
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

export type SharedListSnapshotResult
  = | { modified: false, listRevision: string }
    | { modified: true, snapshot: SharedListSnapshot }

export interface SharedTaskMutationInput {
  mutationId: string
  taskId: string
  membershipInstanceId: string
  expectedVersion: number
  value: SharedTaskValue | null
}

export interface SharedTaskMutationResult {
  task: SharedTaskRecord
  listRevision: string
}

export interface AuthConfig {
  authOrigin: string
  apiOrigin: string
  clientId: string
  redirectUri: string
  scope?: string
}

export interface StoredSession {
  sessionId: string
  uid: string
  accessToken: string
  refreshToken: string
  expiresAt: number
  scope: string
  issuer: string
  authOrigin: string
  apiOrigin: string
  clientId: string
  requiresReauth?: boolean
  reauthReason?: string
}

export interface CredentialStore {
  readonly lockNamespace?: string
  get: (profileKey: string) => Promise<StoredSession | null>
  set: (profileKey: string, session: StoredSession) => Promise<void>
  delete: (profileKey: string) => Promise<void>
}

export interface LocalSharedBinding {
  scope?: 'shared'
  sharedListId: string
  sharedListTitle?: string
  tag?: string
  gitRemote?: string
  apiOrigin: string
  authOrigin: string
  expectedUid: string
  updatedAt: string
}

export interface LocalPersonalBinding {
  scope: 'personal'
  personalListId?: string
  personalListTitle?: string
  tag?: string
  gitRemote?: string
  apiOrigin: string
  authOrigin: string
  expectedUid: string
  updatedAt: string
}

export type LocalBinding = LocalSharedBinding | LocalPersonalBinding

export interface ResolvedSharedBinding {
  scope?: 'shared'
  source: 'flag' | 'local' | 'local-git-remote' | 'repo-untrusted'
  directory?: string
  sharedListId: string
  sharedListTitle?: string
  tag?: string
  gitRemote?: string
  apiOrigin?: string
  authOrigin?: string
  expectedUid?: string
}

export interface ResolvedPersonalBinding {
  scope: 'personal'
  source: 'flag' | 'local' | 'local-git-remote'
  directory?: string
  personalListId?: string
  personalListTitle?: string
  inbox?: boolean
  tag?: string
  gitRemote?: string
  apiOrigin?: string
  authOrigin?: string
  expectedUid?: string
}

export type ResolvedBinding = ResolvedSharedBinding | ResolvedPersonalBinding

export interface SafeLinkInput {
  id?: string
  webUrl: string
  displayName?: string
}

export interface SafeTaskUpdateSpec {
  title?: string
  status?: TodoStatus
  importance?: SharedTaskImportance
  targetListId?: string | null
  myDayDate?: string | null
  requireExactVersion?: boolean
  noteAppend?: string
  noteReplace?: string
  dueDateTime?: SharedTaskDueDateTime | null
  reminderDateTime?: SharedTaskDueDateTime | null
  additionalReminders?: TodoReminderEntry[] | null
  recurrence?: TodoRecurrence | null
  addLinks?: SafeLinkInput[]
  addTags?: string[]
  removeTags?: string[]
  assignUid?: string | null
  addSteps?: string[]
  toggleSteps?: Array<{ stepId?: string, stepIndex?: number, isChecked: boolean }>
  removeStepIds?: string[]
  removeStepIndices?: number[]
}

export class YunleTodoError extends Error {
  readonly status: number
  readonly code: string
  readonly details?: Record<string, unknown>

  constructor(status: number, code: string, message: string, details?: Record<string, unknown>) {
    super(message)
    this.name = 'YunleTodoError'
    this.status = status
    this.code = code
    this.details = details
  }
}

export interface SharedInviteSummary {
  id: string
  expiresAt: string
  maxUses: number
  useCount: number
  createdAt: string
}

export interface CreatedSharedInvite {
  invite: SharedInviteSummary
  token: string
}

export interface ListFeatures {
  supportsAssignee: boolean
  supportsAttachments: boolean
  supportsReminders: boolean
  supportsRecurrence: boolean
  supportsMyDay: boolean
  supportsGroupTags: boolean
}

export interface TaskPermissions {
  canEdit: boolean
  canDelete: boolean
}

export type TaskSortField = 'updated' | 'created' | 'due' | 'importance' | 'status'

export interface TaskQueryFilter {
  all?: boolean
  statusCsv?: string
  assignee?: string
  currentUid: string
  search?: string
  myDay?: boolean
  important?: boolean
  dueBeforeDateKey?: string
  dueBeforeMs?: number
  updatedSinceMs?: number
  sort?: TaskSortField
  limit?: number
  todayDateKey?: string
}

export interface CompactTaskItem {
  id: string
  shortId: string
  scope: TodoListScope
  listId: string | null
  listTitle: string
  title: string
  status: TodoStatus
  importance: SharedTaskImportance
  tags: string[]
  assigneeUid?: string | null
  myDayDate?: string
  dueDateTime?: string
  updatedAt?: string
  lastActivityAt?: string
  stepProgress?: string
  linkCount?: number
  attachmentCount?: number
  hasNote: boolean
  notePreview?: string
}

export interface UnifiedTaskPresentation {
  scope: TodoListScope
  id: string
  version: number
  title: string
  status: TodoStatus
  importance: SharedTaskImportance
  listId?: string | null
  listTitle?: string
  tags?: string[]
  assigneeUid?: string | null
  myDayDate?: string
  dueDateTime?: string
  dueTimeZone?: string
  completedDateTime?: string
  completedTimeZone?: string
  createdAt?: string | null
  updatedAt?: string
  lastActivityAt?: string
  isReminderOn?: boolean
  reminderDateTime?: string
  reminderTimeZone?: string
  additionalReminders?: TodoReminderEntry[]
  recurrence?: TodoRecurrence | Record<string, unknown>
  recurrenceLabel?: string
  bodyContent?: string
  plainBodyContent?: string
  checklistItems?: Array<{ id?: string, displayName: string, isChecked: boolean }>
  linkedResources?: Array<{ webUrl?: string, displayName?: string }>
  attachments?: PersonalTaskAttachmentMeta[]
  permissions: TaskPermissions
}

export interface SharedProjectedTaskItem {
  taskId: string
  mutationId: string
  value: SharedTaskValue
}

export interface SharedCopyProjectionResult {
  projectedTasks: SharedProjectedTaskItem[]
  truncatedCount: number
  omittedSummary: {
    completedSkipped: number
    htmlNotesConverted: number
    attachmentsStripped: number
    recurrenceStripped: number
    remindersStripped: number
    myDayStripped: number
    invalidLinksDropped: number
    tagsTrimmed: number
    oversizedTrimmed: number
    oversizedSkipped: number
  }
}

export interface TodoStreamEvent {
  type: 'connected' | 'todos_changed' | 'shared_lists_changed' | string
  uid?: string
  reason?: string
  timestamp?: string
  [key: string]: unknown
}

export const DEFAULT_AUTH_ORIGIN = 'https://auth.yunle.fun'
export const DEFAULT_API_ORIGIN = 'https://todo-api.yunle.fun'
export const DEFAULT_CLIENT_ID = 'todo-cli'
export const DEFAULT_REDIRECT_URI = 'http://127.0.0.1:43821/oauth/callback'
export const DEFAULT_SCOPE = 'openid offline_access todos:read todos:write'
