import type { TodoUsageSummary } from '../entitlements/types.js'
import type {
  CompletedCleanupResult,
  MutationApplyResult,
  SyncPage,
  TodoImportResult,
  TodoRecord,
  TodoTimestampRepairItem,
  TodoTimestampRepairResult,
  ValidatedCompletedCleanupInput,
  ValidatedImportRecord,
  ValidatedMutationInput,
} from './types.js'

export interface TodoMutationStoreOptions {
  maxTasks?: number | null
}

export class ExportSnapshotConflictError extends Error {
  constructor(message = '导出期间数据发生并发变更，请稍后重试') {
    super(message)
    this.name = 'ExportSnapshotConflictError'
  }
}

export class StoreBadRequestError extends Error {
  constructor(message = '请求参数无效') {
    super(message)
    this.name = 'StoreBadRequestError'
  }
}

export class StoreUnavailableError extends Error {
  constructor(message = '待办存储服务暂不可用') {
    super(message)
    this.name = 'StoreUnavailableError'
  }
}

export interface PatchReceipt {
  record?: TodoRecord
  task?: import('../shared/types.js').SharedTaskRecord
  listRevision?: string
  reused?: boolean
}

export interface TodoStore {
  readSidebar?: (uid: string, known: number) => Promise<import('./sidebar.js').SidebarRow | null>
  writeSidebar?: (uid: string, revision: number, payload: string) => Promise<boolean>
  readPatchReceipt?: (uid: string, mutationId: string, hash: string, shared?: { listId: string, membershipInstanceId: string }) => Promise<PatchReceipt>
  readonly dialect?: 'postgres' | 'sqlite' | 'd1'
  syncPage: (uid: string, cursor: string, limit: number, sidebar?: import('./sidebar.js').SidebarLookup) => Promise<SyncPage>
  applyMutation: (
    uid: string,
    mutation: ValidatedMutationInput,
    nowIso?: string,
    options?: TodoMutationStoreOptions,
  ) => Promise<MutationApplyResult>
  exportLiveRecords: (uid: string) => Promise<TodoRecord[]>
  importBatch: (
    uid: string,
    items: ValidatedImportRecord[],
    applyChanges: boolean,
    nowIso?: string,
    options?: TodoMutationStoreOptions,
  ) => Promise<TodoImportResult>
  repairRecordTimestamps?: (
    uid: string,
    repairs: TodoTimestampRepairItem[],
    nowIso?: string,
  ) => Promise<TodoTimestampRepairResult>
  cleanupCompletedTasks?: (
    uid: string,
    input: ValidatedCompletedCleanupInput,
    nowIso?: string,
  ) => Promise<CompletedCleanupResult>
  getUsageSummary?: (uid: string) => Promise<TodoUsageSummary>
  checkOrBindIssuer?: (issuerKey: string, allowSwitch: boolean) => Promise<boolean>
}

export interface StoredUser {
  id: string
  username: string
  displayName: string
  passwordHash: string
  role: 'admin' | 'member'
  authVersion: number
  disabledAt: string | null
  createdAt: string
  updatedAt: string
}

export interface OAuthAuthorizeTransaction {
  id: string
  sessionHash: string
  clientId: string
  redirectUri: string
  resource: string
  scope: string
  state: string
  nonce: string
  codeChallenge: string
  prompt: string | null
  csrfToken: string
  expiresAt: number
  createdAt: number
}

export interface AuthSessionRecord {
  idHash: string
  uid: string
  expiresAt: number
  createdAt: number
}

export interface OAuthCodeRecord {
  codeHash: string
  uid: string
  clientId: string
  redirectUri: string
  resource: string
  scope: string
  codeChallenge: string
  nonce: string
  expiresAt: number
  usedAt: number | null
  createdAt: number
}

export interface OAuthRefreshTokenRecord {
  tokenHash: string
  familyId: string
  uid: string
  clientId: string
  resource: string
  scope: string
  expiresAt: number
  revokedAt: number | null
  replacedByHash: string | null
  createdAt: number
}

export interface AuthStore {
  ensureAdminUser: (input: {
    username: string
    resolveInitialHash: () => Promise<string>
    resetToken?: string
    resolveResetHash?: () => Promise<string>
    nowMs?: number
  }) => Promise<void>
  findUserByUsername: (username: string) => Promise<StoredUser | null>
  findUserById: (id: string) => Promise<StoredUser | null>
  createUserWithLimit: (input: {
    id: string
    username: string
    displayName: string
    passwordHash: string
    maxUsers: number
  }) => Promise<{ status: 'created', user: StoredUser } | { status: 'username_taken' | 'user_limit_reached' }>
  updateUserProfileAndPassword: (input: {
    uid: string
    displayName?: string
    passwordHash?: string
    revokeAllAuth?: boolean
    keepSessionHash?: string
    newSession?: AuthSessionRecord
    nowIso: string
    nowMs: number
  }) => Promise<StoredUser | null>

  checkAndConsumeRateLimit: (bucket: string, limit: number, windowMs: number, nowMs: number) => Promise<boolean>

  createAuthSession: (session: AuthSessionRecord, expectedAuthVersion?: number) => Promise<boolean>
  getAuthSession: (idHash: string, nowMs: number) => Promise<AuthSessionRecord | null>
  deleteAuthSession: (idHash: string) => Promise<void>

  createAuthorizeTx: (tx: OAuthAuthorizeTransaction) => Promise<void>
  consumeAuthorizeTx: (txId: string, nowMs: number) => Promise<OAuthAuthorizeTransaction | null>

  saveOAuthCode: (code: OAuthCodeRecord, expectedAuthVersion?: number) => Promise<boolean>
  exchangeOAuthCodeForRefreshToken: (input: {
    codeHash: string
    clientId: string
    redirectUri: string
    resource: string
    expectedChallenge: string
    nowMs: number
    refreshToken: {
      tokenHash: string
      familyId: string
      expiresAt: number
    }
  }) => Promise<{ code: OAuthCodeRecord, user: StoredUser } | null>

  saveRefreshToken: (record: OAuthRefreshTokenRecord) => Promise<void>
  rotateRefreshToken: (input: {
    tokenHash: string
    clientId: string
    resource: string
    nextRecord: OAuthRefreshTokenRecord
    nowMs: number
  }) => Promise<
    | { status: 'rotated', previous: OAuthRefreshTokenRecord, next: OAuthRefreshTokenRecord, authVersion: number }
    | { status: 'reused_revoked' | 'invalid' }
  >
  revokeAllUserAuth: (uid: string, nowMs: number, keepSessionHash?: string) => Promise<void>
  checkOrBindIssuer?: (issuerKey: string, allowSwitch: boolean) => Promise<boolean>
}

export interface StoredMicrosoftSyncSummary {
  syncedAt: string
  newLists: number
  newTasks: number
  repairedTasks?: number
  skippedDuplicates: number
  filteredCompleted: number
  oversizedTasks: number
  importedAttachments?: number
  skippedAttachments?: number
}

export interface StoredMicrosoftConnection {
  uid: string
  encryptedRefreshToken: string | null
  includeCompleted: boolean
  listIdMapping: Record<string, string>
  connectedAt: string | null
  lastSyncedAt: string | null
  lastSyncSummary: StoredMicrosoftSyncSummary | null
  updatedAt: string
}

export interface StoredMicrosoftOAuthState {
  stateHash: string
  uid: string
  codeVerifier: string
  returnTo: string | null
  includeCompleted: boolean
  autoSync: boolean
  expiresAt: number
  createdAt: number
}

export const MICROSOFT_COMPLETION_LEASE_PREFIX = 'completion:'
export const MICROSOFT_COMPLETION_LEASE_TTL_MS = 5 * 60 * 1000

export interface MicrosoftIntegrationStore {
  getMicrosoftConnection: (uid: string) => Promise<StoredMicrosoftConnection | null>
  upsertMicrosoftConnection: (conn: StoredMicrosoftConnection) => Promise<void>
  updateMicrosoftConnectionIfConnected?: (
    conn: StoredMicrosoftConnection,
    expectedConnectedAt: string | null,
  ) => Promise<boolean>
  completeMicrosoftOAuthConnection: (
    completionStateHash: string,
    conn: StoredMicrosoftConnection,
    nowMs: number,
  ) => Promise<boolean>
  deleteMicrosoftConnection: (uid: string) => Promise<void>
  saveMicrosoftOAuthState: (state: StoredMicrosoftOAuthState) => Promise<void>
  consumeMicrosoftOAuthState: (stateHash: string, nowMs: number) => Promise<StoredMicrosoftOAuthState | null>
}
