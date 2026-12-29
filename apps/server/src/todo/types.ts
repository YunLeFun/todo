export type TodoRecordKind = 'list' | 'task'

export type TodoStatus
  = | 'notStarted'
    | 'inProgress'
    | 'completed'
    | 'waitingOnOthers'
    | 'deferred'

export interface TodoListGroupRef {
  id: string
  name: string
}

export interface TodoListValue {
  title: string
  group?: TodoListGroupRef
  [key: string]: unknown
}

export interface TodoDateTime {
  dateTime: string
  timeZone?: string
}

export interface TodoReminderEntry {
  id: string
  dateTime: string
  timeZone?: string
}

export interface TodoTaskValue {
  title: string
  status: TodoStatus
  listId?: string
  sortOrder?: number
  tags?: string[]
  isReminderOn?: boolean
  reminderDateTime?: TodoDateTime
  additionalReminders?: TodoReminderEntry[]
  [key: string]: unknown
}

export interface TodoRecord {
  id: string
  kind: TodoRecordKind
  version: number
  value: TodoListValue | TodoTaskValue | null
  createdAt: string | null
  lastActivityAt?: string
  updatedAt: string
  deletedAt: string | null
}

export interface SyncPage {
  records: TodoRecord[]
  cursor: string
  hasMore: boolean
}

export interface ValidatedMutationInput {
  mutationId: string
  id: string
  kind: TodoRecordKind
  version: number
  value: TodoListValue | TodoTaskValue | null
  rawValue?: TodoListValue | TodoTaskValue | null
  removeGroup: boolean
  webListGroupMode?: 'preserve' | 'remove'
  listId: string | null
  patchHash?: string
  requestHash: string
  preserveGroupWhenOmitted: boolean
}

export type TodoImportStatus = 'ready' | 'created' | 'existing' | 'conflict' | 'deleted' | 'missing_list' | 'limit_exceeded'

export interface TodoImportItemResult {
  id: string
  status: TodoImportStatus
}

export interface TodoImportResult {
  items: TodoImportItemResult[]
}

export interface ValidatedImportRecord {
  id: string
  mutationId: string
  kind: TodoRecordKind
  value: TodoListValue | TodoTaskValue
  rawValue?: TodoListValue | TodoTaskValue
  listId: string | null
  requestHash: string
  createdAt?: string | null
  updatedAt?: string | null
  lastActivityAt?: string | null
}

export interface TodoTimestampRepairItem {
  id: string
  createdAt?: string | null
  updatedAt?: string | null
  updateUpdatedAtOnlyIfVersion?: number | null
}

export interface TodoTimestampRepairResult {
  repairedIds: string[]
  skippedIds: string[]
}

export type MutationApplyResult
  = | { status: 'ok', record: TodoRecord, replayed?: boolean }
    | { status: 'conflict', error: 'version_conflict' | 'mutation_reused' | 'list_not_found' | 'list_not_empty', record?: TodoRecord | null }
    | { status: 'limit_exceeded', limit: number }

export interface TodoExportSnapshot {
  format: 'yunlefun/todo-backup'
  version: 1
  exportedAt: string
  records: TodoRecord[]
}

export type CompletedCleanupMode = 'older_than_days' | 'all'

export interface ValidatedCompletedCleanupInput {
  mode: CompletedCleanupMode
  olderThanDays: number | null
  dryRun: boolean
  limit: number
}

export interface CompletedCleanupResult {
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
