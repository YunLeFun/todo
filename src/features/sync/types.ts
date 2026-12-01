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

export interface TodoTaskValue {
  title: string
  status: TodoStatus
  listId?: string
  importance?: TodoImportance
  body?: TodoBody | string
  dueDateTime?: TodoDateTime
  completedDateTime?: TodoDateTime
  startDateTime?: TodoDateTime
  reminderDateTime?: TodoDateTime
  isReminderOn?: boolean
  categories?: string[]
  recurrence?: unknown
  checklistItems?: TodoChecklistItem[]
  linkedResources?: TodoLinkedResource[]
  [key: string]: unknown
}

export interface TodoRecord {
  id: string
  kind: TodoRecordKind
  version: number
  value: TodoListValue | TodoTaskValue | null
  updatedAt: string
  deletedAt: string | null
}

export interface QueuedMutation {
  uid: string
  mutationId: string
  id: string
  kind: TodoRecordKind
  version: number
  value: TodoListValue | TodoTaskValue | null
  removeGroup?: boolean
  createdAt: number
  attempts: number
  lastError?: string
}

export interface PartitionMeta {
  uid: string
  cursor: string
  lastSyncedAt: number | null
}

export interface SyncPageResponse {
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
