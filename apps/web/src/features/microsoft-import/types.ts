import type { TodoListValue, TodoTaskValue } from '@/features/sync'

export interface MsTodoDateTime {
  dateTime?: string
  timeZone?: string
}

export interface MsTodoBody {
  content?: string
  contentType?: string
}

export interface MsTodoChecklistItem {
  id?: string
  displayName?: string
  isChecked?: boolean
  createdDateTime?: string
  checkedDateTime?: string
}

export interface MsTodoLinkedResource {
  id?: string
  webUrl?: string
  applicationName?: string
  displayName?: string
  externalId?: string
}

export interface MsTodoTask {
  'id': string
  'title'?: string
  'status'?: string
  'importance'?: string
  'body'?: MsTodoBody | string | null
  'dueDateTime'?: MsTodoDateTime | null
  'completedDateTime'?: MsTodoDateTime | null
  'startDateTime'?: MsTodoDateTime | null
  'reminderDateTime'?: MsTodoDateTime | null
  'isReminderOn'?: boolean
  'categories'?: string[]
  'recurrence'?: unknown
  'checklistItems'?: MsTodoChecklistItem[]
  'checklistItems@odata.nextLink'?: string
  'linkedResources'?: MsTodoLinkedResource[]
  'linkedResources@odata.nextLink'?: string
  'hasAttachments'?: boolean
  'createdDateTime'?: string
  'lastModifiedDateTime'?: string
}

export interface MsTodoTaskAttachment {
  '@odata.type'?: string
  'id'?: string
  'name'?: string
  'contentType'?: string
  'size'?: number
}

export type MicrosoftAttachmentSkipReason
  = | 'non_image'
    | 'too_large'
    | 'quota_exceeded'
    | 'max_per_task'
    | 'invalid_image'
    | 'download_failed'
    | 'permission_denied'
    | 'already_exists'
    | 'membership_required'
    | 'attachments_unavailable'
    | 'local_only'

export interface MicrosoftAttachmentSkippedItem {
  taskId: string
  taskTitle?: string
  attachmentName: string
  contentType?: string
  size?: number
  reason: MicrosoftAttachmentSkipReason
}

export interface MicrosoftAttachmentTransferReport {
  importedCount: number
  skippedCount: number
  skippedItems: MicrosoftAttachmentSkippedItem[]
}

export interface MsTodoTaskList {
  id: string
  displayName?: string
  wellknownListName?: string
  isOwner?: boolean
  isShared?: boolean
}

export interface MsTodoListBundle {
  list: MsTodoTaskList
  tasks: MsTodoTask[]
}

export interface MsFetchedWorkspace {
  lists: MsTodoListBundle[]
  fetchedAt: number
}

export type MsImportFlowMode = 'preview' | 'quick-sync'

export interface MsImportPendingFlow {
  state: string
  codeVerifier: string
  redirectUri: string
  targetUid: string
  targetSessionId?: string | null
  createdAt: number
  mode?: MsImportFlowMode
  includeCompleted?: boolean
}

export interface MsTokenResponse {
  token_type?: string
  scope?: string
  expires_in?: number
  access_token: string
  refresh_token?: string
}

export interface MsSyncPreferences {
  includeCompleted: boolean
}

export interface MsLastSyncSummary {
  syncedAt: number
  newLists: number
  newTasks: number
  repairedTasks?: number
  skippedDuplicates: number
  filteredCompleted: number
  oversizedTasks: number
  cloudSynced: boolean
  importedAttachments?: number
  skippedAttachments?: number
}

export interface MsConnectionMetadata {
  connected: boolean
  hasRefreshToken: boolean
  connectedAt: number | null
  lastSyncedAt: number | null
  lastSyncSummary: MsLastSyncSummary | null
  includeCompleted: boolean
}

export interface MsFlashToastNotice {
  message: string
  tone: 'default' | 'success' | 'warning'
  createdAt: number
  targetUid: string
}

export interface MsImportFetchProgress {
  phase: 'lists' | 'tasks' | 'details'
  completedLists: number
  totalLists: number
  completedDetails: number
  totalDetails: number
}

export interface MsImportListSummary {
  msListId: string
  title: string
  isDefaultInbox: boolean
  reusedExistingList: boolean
  ambiguousTitleMatch?: boolean
  totalTasks: number
  activeTasks: number
  completedTasks: number
  newTasks: number
  repairableTasks: number
  reimportedDeletedTasks: number
  skippedDuplicates: number
  skippedExistingDuplicates: number
  skippedDeletedTasks: number
  deletedTasks: number
  skippedDeletedList?: boolean
  reimportedDeletedList?: boolean
  oversizedTasks: number
}

export type MsImportRecordInput
  = | { id: string, kind: 'list', value: TodoListValue, createdAt?: string | null, updatedAt?: string | null }
    | { id: string, kind: 'task', value: TodoTaskValue, createdAt?: string | null, updatedAt?: string | null }

export interface MsTimestampRepairTarget {
  targetTaskId: string
  msListId: string
  msTaskId: string
  createdAt: string | null
  updatedAt: string | null
  repairUpdatedAt: boolean
}

export interface MsAttachmentTarget {
  targetTaskId: string
  msListId: string
  msTaskId: string
  taskTitle?: string
}

export interface MsImportPlan {
  items: MsImportRecordInput[]
  newListsCount: number
  newTasksCount: number
  reimportedDeletedTasksCount: number
  reimportedDeletedTaskIds: string[]
  deletedListsCount: number
  skippedDeletedListsCount: number
  reimportedDeletedListsCount: number
  skippedTasksCount: number
  skippedExistingTasksCount: number
  skippedDeletedTasksCount: number
  deletedTasksCount: number
  filteredCompletedCount: number
  oversizedTasksCount: number
  oversizedTaskTitles: string[]
  listSummaries: MsImportListSummary[]
  attachmentTargets: MsAttachmentTarget[]
  repairTargets: MsTimestampRepairTarget[]
}
