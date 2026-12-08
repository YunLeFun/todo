import type { EntitlementResolver } from '../entitlements/types.js'
import type { TodoStore } from '../todo/store.js'
import type {
  IntegrationProvider,
  IntegrationProviderMeta,
  IntegrationPushResult,
  IntegrationStore,
  SanitizedIntegrationView,
  StoredIntegration,
} from './types.js'
import { decryptSecret, encryptSecret, maskSecretHint } from '../crypto.js'
import { createDotTextApiProvider } from './providers/dot-text-api.js'
import {
  IntegrationEncryptionUnconfiguredError,
  IntegrationValidationError,
} from './types.js'

export interface CreateIntegrationDispatcherOptions {
  store: TodoStore
  integrationStore?: IntegrationStore
  providers?: Array<IntegrationProvider<any>>
  encryptionKey: string
  entitlementResolver?: EntitlementResolver
  dotApiBaseUrl?: string
  defaultLink?: string
  fetchImpl?: typeof fetch
  now?: () => Date
  debounceMs?: number
  minRefreshIntervalMs?: number
}

export interface UpsertIntegrationInput {
  enabled: boolean
  config: unknown
  secret?: string
  clearSecret?: boolean
}

export interface PushIntegrationOverrides {
  config?: unknown
  secret?: string
  dryRun?: boolean
}

export interface IntegrationListPayload {
  encryptionConfigured: boolean
  providers: IntegrationProviderMeta[]
  integrations: SanitizedIntegrationView[]
}

export interface IntegrationDispatcher {
  isEncryptionConfigured: () => boolean
  listForUser: (uid: string) => Promise<IntegrationListPayload>
  getLastPushedAtForUser: (uid: string, providerId: string) => Promise<string | null>
  upsertForUser: (uid: string, providerId: string, input: UpsertIntegrationInput) => Promise<SanitizedIntegrationView>
  deleteForUser: (uid: string, providerId: string) => Promise<void>
  pushNowForUser: (
    uid: string,
    providerId: string,
    overrides?: PushIntegrationOverrides,
  ) => Promise<IntegrationPushResult & { pushedAt?: string }>
  schedulePushForUser: (uid: string, waitUntil?: (promise: Promise<unknown>) => void) => void
  dispose: () => void
}

export class UnknownIntegrationProviderError extends Error {
  constructor(providerId: string) {
    super(`未知的集成提供方：${providerId}`)
    this.name = 'UnknownIntegrationProviderError'
  }
}

function parseStoredConfig(configJson: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(configJson) as unknown
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed))
      return parsed as Record<string, unknown>
    return {}
  }
  catch {
    return {}
  }
}

function sanitizeStoredIntegration(row: StoredIntegration): SanitizedIntegrationView {
  const parsed = parseStoredConfig(row.configJson)
  const rawHint = typeof parsed.secretHint === 'string' && parsed.secretHint.trim()
    ? parsed.secretHint.trim()
    : null
  const { secretHint: _ignored, ...cleanConfig } = parsed

  return {
    provider: row.provider,
    enabled: row.enabled,
    config: cleanConfig,
    hasSecret: Boolean(row.secretCiphertext),
    secretHint: row.secretCiphertext ? rawHint : null,
    lastPushedAt: row.lastPushedAt,
    lastError: row.lastError,
    updatedAt: row.updatedAt,
  }
}

function validatePlaintextSecret(rawSecret: string): string {
  if (/[\r\n\0]/.test(rawSecret))
    throw new IntegrationValidationError('invalid_secret', 'API Key 不能包含换行或空字符')
  const trimmed = rawSecret.trim()
  if (trimmed.length > 512)
    throw new IntegrationValidationError('invalid_secret', 'API Key 长度不能超过 512 个字符')
  return trimmed
}

/**
 * Create the decoupled integration dispatcher managing provider registration, encrypted config CRUD, manual test pushes, and debounced/background sync pushes.
 */
export function createIntegrationDispatcher(options: CreateIntegrationDispatcherOptions): IntegrationDispatcher {
  const providersList: Array<IntegrationProvider<any>> = options.providers?.length
    ? options.providers
    : [
        createDotTextApiProvider({
          apiBaseUrl: options.dotApiBaseUrl,
          defaultLink: options.defaultLink,
        }),
      ]
  const providerMap = new Map<string, IntegrationProvider<any>>(
    providersList.map(provider => [provider.id, provider]),
  )
  const fetchImpl = options.fetchImpl ?? fetch
  const nowFn = options.now ?? (() => new Date())
  const debounceMs = Math.max(0, options.debounceMs ?? 2_500)
  const minRefreshIntervalMs = Math.max(0, options.minRefreshIntervalMs ?? 2_500)
  const pendingTimers = new Map<string, ReturnType<typeof setTimeout>>()

  function getProviderOrThrow(providerId: string): IntegrationProvider<any> {
    const provider = providerMap.get(providerId)
    if (!provider)
      throw new UnknownIntegrationProviderError(providerId)
    return provider
  }

  function requireIntegrationStore(): IntegrationStore {
    if (!options.integrationStore)
      throw new Error('IntegrationStore is not configured')
    return options.integrationStore
  }

  function getProviderMeta(): IntegrationProviderMeta[] {
    return providersList.map(provider => ({
      id: provider.id,
      displayName: provider.displayName,
      description: provider.description,
      requiresSecret: provider.requiresSecret,
    }))
  }

  async function runAutoPush(uid: string): Promise<void> {
    if (!options.integrationStore || !options.encryptionKey)
      return
    try {
      if (options.entitlementResolver) {
        const entitlements = await options.entitlementResolver.resolve(uid, 'todo-server')
        if (!entitlements.features.dotAutoPush)
          return
      }

      const rows = await options.integrationStore.listUserIntegrations(uid)
      const activeRows = rows.filter((row) => {
        const provider = providerMap.get(row.provider)
        if (!provider || !row.enabled)
          return false
        if (provider.requiresSecret && !row.secretCiphertext)
          return false
        return true
      })
      if (activeRows.length === 0)
        return

      const records = await options.store.exportLiveRecords(uid)
      const now = nowFn()

      for (const row of activeRows) {
        const provider = providerMap.get(row.provider)
        if (!provider)
          continue

        let config: Record<string, unknown>
        try {
          config = provider.validateConfig(parseStoredConfig(row.configJson))
        }
        catch {
          continue
        }

        let secret: string | null = null
        if (row.secretCiphertext) {
          secret = await decryptSecret(row.secretCiphertext, options.encryptionKey)
          if (!secret) {
            await options.integrationStore.updateIntegrationPushStatus(uid, row.provider, {
              lastError: '无法解密已保存的集成密钥，请重新保存 API Key',
              updatedAt: now.toISOString(),
            }).catch(() => undefined)
            continue
          }
        }

        const lastPushedMs = row.lastPushedAt
          ? Date.parse(row.lastPushedAt)
          : Number.NaN
        const withinCooldown = Number.isFinite(lastPushedMs)
          && (now.getTime() - lastPushedMs) < minRefreshIntervalMs

        const result = await provider.push({
          uid,
          records,
          now,
          config,
          secret,
          forceRefresh: withinCooldown ? false : undefined,
          fetchImpl,
        })

        const updatedAt = nowFn().toISOString()
        await options.integrationStore.updateIntegrationPushStatus(uid, row.provider, result.ok
          ? { lastPushedAt: updatedAt, lastError: null, updatedAt }
          : { lastError: result.message, updatedAt }).catch(() => undefined)
      }
    }
    catch {
      // Never propagate background integration errors to todo sync/mutation paths.
    }
  }

  return {
    isEncryptionConfigured() {
      return Boolean(options.encryptionKey)
    },

    async listForUser(uid: string): Promise<IntegrationListPayload> {
      const store = requireIntegrationStore()
      const rows = await store.listUserIntegrations(uid)
      return {
        encryptionConfigured: Boolean(options.encryptionKey),
        providers: getProviderMeta(),
        integrations: rows
          .filter(row => providerMap.has(row.provider))
          .map(sanitizeStoredIntegration),
      }
    },

    async getLastPushedAtForUser(uid: string, providerId: string): Promise<string | null> {
      if (!options.integrationStore)
        return null
      getProviderOrThrow(providerId)
      const row = await options.integrationStore.getUserIntegration(uid, providerId)
      return row?.lastPushedAt ?? null
    },

    async upsertForUser(uid: string, providerId: string, input: UpsertIntegrationInput): Promise<SanitizedIntegrationView> {
      const provider = getProviderOrThrow(providerId)
      const store = requireIntegrationStore()

      if (typeof input.enabled !== 'boolean')
        throw new IntegrationValidationError('invalid_enabled', 'enabled 必须是布尔值')

      const existing = await store.getUserIntegration(uid, providerId)
      const existingConfig = existing
        ? parseStoredConfig(existing.configJson)
        : null

      const validatedConfig = provider.validateConfig(input.config, existingConfig) as Record<string, unknown>

      let secretCiphertext = existing?.secretCiphertext ?? null
      let nextSecretHint = typeof existingConfig?.secretHint === 'string'
        ? existingConfig.secretHint
        : undefined

      if (typeof input.secret === 'string' && input.secret.trim().length > 0) {
        if (!options.encryptionKey)
          throw new IntegrationEncryptionUnconfiguredError()
        const normalizedSecret = validatePlaintextSecret(input.secret)
        secretCiphertext = await encryptSecret(normalizedSecret, options.encryptionKey)
        nextSecretHint = maskSecretHint(normalizedSecret)
      }
      else if (input.clearSecret === true) {
        secretCiphertext = null
        nextSecretHint = undefined
      }

      if (provider.requiresSecret && input.enabled && !secretCiphertext)
        throw new IntegrationValidationError('missing_secret', '启用集成前请先填写 API Key')

      const configToPersist: Record<string, unknown> = {
        ...validatedConfig,
      }
      if (nextSecretHint && secretCiphertext)
        configToPersist.secretHint = nextSecretHint
      else
        delete configToPersist.secretHint

      const nowIso = nowFn().toISOString()
      const record: StoredIntegration = {
        uid,
        provider: provider.id,
        enabled: input.enabled,
        configJson: JSON.stringify(configToPersist),
        secretCiphertext,
        lastPushedAt: existing?.lastPushedAt ?? null,
        lastError: existing?.lastError ?? null,
        updatedAt: nowIso,
      }

      await store.upsertUserIntegration(record)
      return sanitizeStoredIntegration(record)
    },

    async deleteForUser(uid: string, providerId: string): Promise<void> {
      getProviderOrThrow(providerId)
      const store = requireIntegrationStore()
      await store.deleteUserIntegration(uid, providerId)
    },

    async pushNowForUser(
      uid: string,
      providerId: string,
      overrides: PushIntegrationOverrides = {},
    ): Promise<IntegrationPushResult & { pushedAt?: string }> {
      const provider = getProviderOrThrow(providerId)
      const store = requireIntegrationStore()
      const existing = await store.getUserIntegration(uid, providerId)
      const existingConfig = existing
        ? parseStoredConfig(existing.configJson)
        : null

      const hasConfigOverride = overrides.config !== undefined
      const effectiveConfig = hasConfigOverride
        ? provider.validateConfig(overrides.config, existingConfig)
        : existingConfig
          ? provider.validateConfig(existingConfig, existingConfig)
          : null

      if (!effectiveConfig)
        throw new IntegrationValidationError('integration_not_configured', '尚未配置该集成，请先填写设备与配置')

      const records = await options.store.exportLiveRecords(uid)
      const now = nowFn()

      if (overrides.dryRun === true) {
        const preview = provider.buildPreview(records, effectiveConfig, now)
        return {
          ok: true,
          message: '预览生成成功',
          preview,
        }
      }

      const rawOverrideSecret = typeof overrides.secret === 'string'
        ? overrides.secret.trim()
        : ''
      let resolvedSecret: string | null = null
      let usedOverrideSecret = false

      if (rawOverrideSecret) {
        resolvedSecret = validatePlaintextSecret(rawOverrideSecret)
        usedOverrideSecret = true
      }
      else if (existing?.secretCiphertext) {
        if (!options.encryptionKey)
          throw new IntegrationEncryptionUnconfiguredError()
        resolvedSecret = await decryptSecret(existing.secretCiphertext, options.encryptionKey)
        if (!resolvedSecret)
          throw new IntegrationValidationError('secret_decrypt_failed', '无法解密已保存的 API Key，请重新填写并保存')
      }

      if (provider.requiresSecret && !resolvedSecret)
        throw new IntegrationValidationError('missing_secret', '缺少 API Key，请填写后重试')

      const result = await provider.push({
        uid,
        records,
        now,
        config: effectiveConfig,
        secret: resolvedSecret,
        forceRefresh: true,
        fetchImpl,
      })

      const pushedAt = nowFn().toISOString()
      if (existing && !hasConfigOverride && !usedOverrideSecret) {
        await store.updateIntegrationPushStatus(uid, providerId, result.ok
          ? { lastPushedAt: pushedAt, lastError: null, updatedAt: pushedAt }
          : { lastError: result.message, updatedAt: pushedAt }).catch(() => undefined)
      }

      return {
        ...result,
        ...(result.ok
          ? { pushedAt }
          : {}),
      }
    },

    schedulePushForUser(uid: string, waitUntil?: (promise: Promise<unknown>) => void): void {
      if (!options.integrationStore || !options.encryptionKey)
        return

      if (waitUntil) {
        waitUntil(runAutoPush(uid))
        return
      }

      const existingTimer = pendingTimers.get(uid)
      if (existingTimer)
        clearTimeout(existingTimer)

      const timer = setTimeout(() => {
        pendingTimers.delete(uid)
        void runAutoPush(uid)
      }, debounceMs)

      if (typeof timer === 'object' && timer !== null && 'unref' in timer && typeof timer.unref === 'function')
        timer.unref()

      pendingTimers.set(uid, timer)
    },

    dispose(): void {
      for (const timer of pendingTimers.values())
        clearTimeout(timer)
      pendingTimers.clear()
    },
  }
}
