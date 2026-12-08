export type TodoIntegrationScope = 'today' | 'important' | 'planned' | 'all' | 'list'
export type DotTextTaskType = 'loop' | 'fixed'

export interface DotTextApiConfig {
  deviceId: string
  taskType: DotTextTaskType
  taskKey?: string
  taskAlias?: string
  refreshNow: boolean
  scope: TodoIntegrationScope
  listId?: string
  maxItems: number
  titleOverride?: string
  link?: string
  timeZone: string
}

export interface IntegrationProviderMeta {
  id: string
  displayName: string
  description: string
  requiresSecret: boolean
}

export interface IntegrationCardPreview {
  title: string
  message: string
  signature: string
}

export interface IntegrationRecordView<TConfig = DotTextApiConfig> {
  provider: string
  enabled: boolean
  config: Partial<TConfig>
  hasSecret: boolean
  secretHint: string | null
  lastPushedAt: string | null
  lastError: string | null
  updatedAt: string
}

export interface IntegrationsListResponse {
  encryptionConfigured: boolean
  providers: IntegrationProviderMeta[]
  integrations: IntegrationRecordView[]
  autoPushAllowed?: boolean
  manualPushCooldownSeconds?: number
}

export interface UpsertIntegrationPayload {
  enabled: boolean
  config: DotTextApiConfig
  secret?: string
  clearSecret?: boolean
}

export interface UpsertIntegrationResponse {
  integration: IntegrationRecordView
}

export interface PushIntegrationPayload {
  config?: DotTextApiConfig
  secret?: string
  dryRun?: boolean
}

export interface IntegrationPushResponse {
  ok: boolean
  message: string
  statusCode?: number
  retryAfterSeconds?: number
  pushedAt?: string
  preview?: IntegrationCardPreview
}
