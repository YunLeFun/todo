export const TODO_STATUSES = [
  'notStarted',
  'inProgress',
  'completed',
  'waitingOnOthers',
  'deferred',
] as const

export type TodoStatus = (typeof TODO_STATUSES)[number]
export type TodoImportance = 'low' | 'normal' | 'high'
export type TodoRecordKind = 'list' | 'task'

export interface TodoDateTime {
  dateTime: string
  timeZone?: string
}

export interface TodoReminderEntry {
  id: string
  dateTime: string
  timeZone?: string
}

export interface TodoBody {
  content: string
  contentType: 'text' | 'html'
}

export interface TodoChecklistItem {
  id?: string
  displayName: string
  isChecked: boolean
}

export interface TodoLinkedResource {
  id?: string
  webUrl?: string
  applicationName?: string
  displayName?: string
  externalId?: string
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

export interface TodoListGroupRef {
  id: string
  name: string
}

export interface LocalListGroup {
  id: string
  name: string
  order: number
  isExpanded: boolean
  synced?: boolean
}

export interface TodoListValue {
  title: string
  group?: TodoListGroupRef
  [key: string]: unknown
}

export interface TodoCloudAttachmentMeta {
  id: string
  name: string
  contentType: string
  size: number
  sha256: string
  width?: number
  height?: number
  createdAt?: string
}

export interface TodoTaskValue {
  title: string
  status: TodoStatus
  listId?: string
  importance?: TodoImportance
  sortOrder?: number
  body?: TodoBody | string
  dueDateTime?: TodoDateTime
  completedDateTime?: TodoDateTime
  startDateTime?: TodoDateTime
  reminderDateTime?: TodoDateTime
  isReminderOn?: boolean
  additionalReminders?: TodoReminderEntry[]
  myDayDate?: string
  tags?: string[]
  recurrence?: TodoRecurrence | Record<string, unknown>
  checklistItems?: TodoChecklistItem[]
  linkedResources?: TodoLinkedResource[]
  attachments?: TodoCloudAttachmentMeta[]
  [key: string]: unknown
}

export interface TodoRecord {
  id: string
  kind: TodoRecordKind
  version: number
  value: TodoListValue | TodoTaskValue | null
  createdAt?: string | null
  updatedAt: string
  lastActivityAt?: string
  deletedAt: string | null
}

export type TodoImportStatus = 'ready' | 'created' | 'existing' | 'conflict' | 'deleted' | 'missing_list' | 'limit_exceeded'

export interface ImportMutationItem {
  mutationId: string
  id: string
  kind: TodoRecordKind
  version: 0
  value: TodoListValue | TodoTaskValue
  createdAt?: string | null
  updatedAt?: string | null
  lastActivityAt?: string | null
}

export interface ImportResponse {
  items: Array<{ id: string, status: TodoImportStatus }>
}

export interface QueuedMutation {
  uid: string
  mutationId: string
  id: string
  kind: TodoRecordKind
  version: number
  value: TodoListValue | TodoTaskValue | null
  removeGroup?: boolean
  dependsOnMutationId?: string
  createdAt: number
  attempts: number
  lastError?: string
}

export interface PartitionMeta {
  uid: string
  cursor: string
  lastSyncedAt: number | null
}

export interface SidebarSync {
  revision: number
  edit?: { token: string, moved: string[], order: Record<string, string[]> }
}
export interface SyncPageResponse {
  sidebar?: { revision: number, order: Record<string, string[]> }
  records: TodoRecord[]
  cursor: string
  hasMore: boolean
}

export interface MutationSuccessResponse {
  record: TodoRecord
}

export interface MutationConflictResponse {
  error: 'version_conflict' | 'mutation_reused' | 'list_not_found' | 'list_not_empty'
  record?: TodoRecord | null
}

export interface TodoExportSnapshot {
  format: string
  version: number
  exportedAt: string
  records: TodoRecord[]
}

export interface SyncNotice {
  id: string
  kind: 'conflict' | 'error'
  message: string
}

export type EntitlementTier = 'self_hosted' | 'member' | 'free'
export type MembershipCheckStatus = 'not_applicable' | 'active' | 'inactive' | 'unavailable'

export interface TodoEntitlementsSnapshot {
  smartAddPoints?: { authorized: boolean, maxMicroPoints: number }
  smartAddImage?: { enabled: boolean, maxImageBytes: number }
  tier: EntitlementTier
  membershipActive: boolean
  membershipStatus: MembershipCheckStatus
  limits: {
    maxTasks: number | null
  }
  features: {
    microsoftManagedSync: boolean
    microsoftAttachmentImport: boolean
    dotAutoPush: boolean
    dotManualPush: boolean
    dotManualPushCooldownSeconds: number
  }
  usage: {
    activeTasks: number
    totalLiveTasks: number
    totalLiveLists: number
  }
  attachments: {
    enabled: boolean
    maxUploadBytes: number
    maxPerTask: number
    quotaUnavailable?: boolean
    quota: {
      quotaBytes: number
      usedBytes: number
      todoUsedBytes: number
      externalUsedBytes: number
      reservedBytes: number
      availableBytes: number
      isOverQuota: boolean
    } | null
  }
}

export interface PresignAttachmentRequest {
  mutationId: string
  filename: string
  contentType: string
  size: number
  sha256: string
  width?: number
  height?: number
}

export interface PresignAttachmentResponse {
  attachmentId: string
  uploadUrl: string
  method: 'PUT'
  headers: Record<string, string>
  expiresAt: string
}

export type CompletedCleanupMode = 'older_than_days' | 'all'

export interface CompletedCleanupRequest {
  mode: CompletedCleanupMode
  olderThanDays?: number | null
  dryRun?: boolean
  limit?: number
}

export interface CompletedCleanupResponse {
  mode: CompletedCleanupMode
  olderThanDays: number | null
  cutoffIso: string | null
  dryRun: boolean
  matchedCount: number
  deletedCount: number
  remainingCount: number
  hasMore: boolean
  affectedAttachmentCount: number
  cursor: string
  usage: {
    activeTasks: number
    totalLiveTasks: number
    totalLiveLists: number
  }
}

export interface CommitAttachmentResponse {
  attachment: TodoCloudAttachmentMeta
  record: TodoRecord
}

export interface AttachmentDownloadUrlResponse {
  url: string
  expiresAt: string
}
