import type { TodoRecord } from '../todo/types.js'

export class IntegrationStorageNotReadyError extends Error {
  constructor(message = '集成存储表尚未完成数据库迁移，请先执行最新数据库迁移') {
    super(message)
    this.name = 'IntegrationStorageNotReadyError'
  }
}

export class IntegrationValidationError extends Error {
  readonly status = 400 as const
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.name = 'IntegrationValidationError'
    this.code = code
  }
}

export class IntegrationEncryptionUnconfiguredError extends Error {
  constructor(message = '服务端未配置 INTEGRATION_ENCRYPTION_KEY，暂不支持保存外部集成密钥') {
    super(message)
    this.name = 'IntegrationEncryptionUnconfiguredError'
  }
}

export interface StoredIntegration {
  uid: string
  provider: string
  enabled: boolean
  configJson: string
  secretCiphertext: string | null
  lastPushedAt: string | null
  lastError: string | null
  updatedAt: string
}

export interface IntegrationStore {
  listUserIntegrations: (uid: string) => Promise<StoredIntegration[]>
  getUserIntegration: (uid: string, provider: string) => Promise<StoredIntegration | null>
  upsertUserIntegration: (record: StoredIntegration) => Promise<void>
  deleteUserIntegration: (uid: string, provider: string) => Promise<void>
  updateIntegrationPushStatus: (
    uid: string,
    provider: string,
    status: { lastPushedAt?: string | null, lastError: string | null, updatedAt: string },
  ) => Promise<void>
}

export interface IntegrationCardPreview {
  title: string
  message: string
  signature: string
}

export interface IntegrationPushResult {
  ok: boolean
  message: string
  statusCode?: number
  retryAfterSeconds?: number
  preview?: IntegrationCardPreview
}

export interface IntegrationPushContext<TConfig = Record<string, unknown>> {
  uid: string
  records: TodoRecord[]
  now: Date
  config: TConfig
  secret: string | null
  forceRefresh?: boolean
  fetchImpl: typeof fetch
}

export interface IntegrationProvider<TConfig = Record<string, unknown>> {
  readonly id: string
  readonly displayName: string
  readonly description: string
  readonly requiresSecret: boolean
  validateConfig: (raw: unknown, existing?: TConfig | null) => TConfig
  buildPreview: (records: TodoRecord[], config: TConfig, now: Date) => IntegrationCardPreview
  push: (ctx: IntegrationPushContext<TConfig>) => Promise<IntegrationPushResult>
}

export interface IntegrationProviderMeta {
  id: string
  displayName: string
  description: string
  requiresSecret: boolean
}

export interface SanitizedIntegrationView<TConfig = Record<string, unknown>> {
  provider: string
  enabled: boolean
  config: TConfig
  hasSecret: boolean
  secretHint: string | null
  lastPushedAt: string | null
  lastError: string | null
  updatedAt: string
}
