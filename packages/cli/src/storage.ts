import type {
  CredentialStore,
  LocalBinding,
  PersonalRecord,
  ResolvedBinding,
  StoredSession,
  TodoListScope,
} from './types.js'
import { Buffer } from 'node:buffer'
import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import process from 'node:process'
import { setTimeout as delay } from 'node:timers/promises'
import { YunleTodoError } from './types.js'
import { assertUuid, normalizeTag } from './validation.js'

const KEYCHAIN_SERVICE_PREFIX = 'fun.yunle.todo.cli'
const SECURITY_BIN = '/usr/bin/security'
const LOCK_STALE_MS = 30_000
const LOCK_TIMEOUT_MS = 15_000

export function getConfigDir(env: NodeJS.ProcessEnv = process.env): string {
  const custom = env.YLF_TODO_CONFIG_DIR?.trim()
  if (custom)
    return custom
  const xdg = env.XDG_CONFIG_HOME?.trim()
  if (xdg)
    return join(xdg, 'ylf-todo')
  return join(homedir(), '.config', 'ylf-todo')
}

export function ensurePrivateDir(dirPath: string): void {
  mkdirSync(dirPath, { recursive: true, mode: 0o700 })
  try {
    chmodSync(dirPath, 0o700)
  }
  catch {
    // Ignore chmod failures on filesystems that do not support POSIX modes.
  }
}

export function atomicWriteFile(filePath: string, content: string, mode?: number): void {
  const dir = dirname(filePath)
  const tmpPath = join(dir, `.${randomUUID()}.tmp`)
  try {
    writeFileSync(tmpPath, content, {
      encoding: 'utf8',
      ...(mode !== undefined
        ? { mode }
        : {}),
    })
    if (mode !== undefined) {
      try {
        chmodSync(tmpPath, mode)
      }
      catch {
        // Ignore chmod failures on filesystems that do not support POSIX modes.
      }
    }
    renameSync(tmpPath, filePath)
  }
  catch (error) {
    try {
      unlinkSync(tmpPath)
    }
    catch {
      // Best-effort temp cleanup.
    }
    throw error
  }
}

export function atomicWritePrivateFile(filePath: string, content: string): void {
  ensurePrivateDir(dirname(filePath))
  atomicWriteFile(filePath, content, 0o600)
}

export function ensurePrivateTempDir(dirPath: string): void {
  if (!existsSync(dirPath)) {
    mkdirSync(dirPath, { recursive: true, mode: 0o700 })
  }
  const stat = lstatSync(dirPath)
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new YunleTodoError(403, 'unsafe_download_dir', `下载目录不是安全的普通目录: ${dirPath}`)
  }
  if (typeof process.getuid === 'function') {
    if (stat.uid !== process.getuid())
      throw new YunleTodoError(403, 'unsafe_download_dir', `下载目录所有者不匹配: ${dirPath}`)
    if ((stat.mode & 0o077) !== 0)
      throw new YunleTodoError(403, 'unsafe_download_dir', `下载目录权限过于宽松（需 0700）: ${dirPath}`)
  }
}

export function atomicWriteBinaryFile(
  filePath: string,
  data: Uint8Array,
  options: { mode?: number, exclusive?: boolean } = {},
): void {
  const mode = options.mode ?? 0o600
  const exclusive = options.exclusive !== false
  const dir = dirname(filePath)
  const tmpPath = join(dir, `.dl-${randomUUID()}.tmp`)
  try {
    writeFileSync(tmpPath, data, { mode })
    try {
      chmodSync(tmpPath, mode)
    }
    catch {
      // Ignore chmod failures on filesystems that do not support POSIX modes.
    }
    if (exclusive) {
      try {
        linkSync(tmpPath, filePath)
      }
      catch (error) {
        const code = (error as NodeJS.ErrnoException)?.code
        if (code === 'EEXIST')
          throw new YunleTodoError(409, 'file_exists', `目标文件已存在（如需覆盖请附加 --force）: ${filePath}`)
        throw error
      }
    }
    else {
      renameSync(tmpPath, filePath)
    }
  }
  finally {
    try {
      if (existsSync(tmpPath))
        unlinkSync(tmpPath)
    }
    catch {
      // Best-effort temp cleanup.
    }
  }
}

export function buildProfileKey(authOrigin: string, apiOrigin: string, clientId: string): string {
  const canonical = `${authOrigin.replace(/\/+$/, '')}|${apiOrigin.replace(/\/+$/, '')}|${clientId.trim()}`
  return createHash('sha256').update(canonical).digest('hex').slice(0, 24)
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0)
    return false
  try {
    process.kill(pid, 0)
    return true
  }
  catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code
    return code === 'EPERM'
  }
}

export interface FileLockOptions {
  timeoutMs?: number
  staleMs?: number
  retryDelayMs?: number
}

function tryAtomicCreateLockFile(lockPath: string, payload: string): boolean {
  const tmpPath = join(dirname(lockPath), `.lock-${randomUUID()}.tmp`)
  writeFileSync(tmpPath, payload, { encoding: 'utf8', mode: 0o600 })
  try {
    // Hard-link publishes complete metadata atomically and fails with EEXIST if lock exists.
    linkSync(tmpPath, lockPath)
    return true
  }
  catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code
    if (code === 'EEXIST')
      return false
    throw error
  }
  finally {
    try {
      unlinkSync(tmpPath)
    }
    catch {
      // Best-effort temp cleanup.
    }
  }
}

function isLockStale(lockPath: string, staleMs: number): boolean {
  let ageMs = 0
  try {
    const stat = statSync(lockPath)
    ageMs = Date.now() - stat.mtimeMs
  }
  catch {
    return false
  }
  try {
    const raw = readFileSync(lockPath, 'utf8')
    const parsed = JSON.parse(raw) as { pid?: number, createdAt?: number }
    if (typeof parsed.createdAt === 'number')
      ageMs = Math.max(ageMs, Date.now() - parsed.createdAt)
    if (ageMs < staleMs)
      return false
    return typeof parsed.pid !== 'number' || !isPidAlive(parsed.pid)
  }
  catch {
    // Recover from incomplete/corrupt lock files only after the stale window elapses.
    return ageMs >= staleMs
  }
}

/**
 * Cross-process advisory lock using atomic hard-link creation with ownership-safe stale recovery.
 */
export async function withFileLock<T>(
  lockPath: string,
  fn: () => Promise<T> | T,
  options: FileLockOptions = {},
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? LOCK_TIMEOUT_MS
  const staleMs = options.staleMs ?? LOCK_STALE_MS
  const baseRetryMs = options.retryDelayMs ?? 25
  ensurePrivateDir(dirname(lockPath))
  const token = randomUUID()
  const payload = JSON.stringify({
    pid: process.pid,
    token,
    createdAt: Date.now(),
  })
  const deadline = Date.now() + timeoutMs
  const reapPath = `${lockPath}.reap`

  let acquired = false
  while (!acquired) {
    if (tryAtomicCreateLockFile(lockPath, payload)) {
      acquired = true
      break
    }

    if (isLockStale(lockPath, staleMs)) {
      // Serialize stale-lock reclamation via a companion reap lock and inode/token check
      // so two contenders cannot unlink a newly acquired lock.
      const reapToken = randomUUID()
      const reapPayload = JSON.stringify({
        pid: process.pid,
        token: reapToken,
        createdAt: Date.now(),
      })
      let reapAcquired = false
      try {
        reapAcquired = tryAtomicCreateLockFile(reapPath, reapPayload)
        if (!reapAcquired && isLockStale(reapPath, staleMs)) {
          try {
            renameSync(reapPath, `${reapPath}.dead.${randomUUID()}`)
          }
          catch {
            // Another contender reclaimed it.
          }
        }
        if (reapAcquired && isLockStale(lockPath, staleMs)) {
          const movedPath = `${lockPath}.stale.${randomUUID()}`
          try {
            renameSync(lockPath, movedPath)
            try {
              unlinkSync(movedPath)
            }
            catch {
              // Best-effort cleanup.
            }
          }
          catch {
            // Lock changed before rename; retry outer loop.
          }
          continue
        }
      }
      finally {
        if (reapAcquired) {
          try {
            const raw = readFileSync(reapPath, 'utf8')
            const parsed = JSON.parse(raw) as { token?: string }
            if (parsed.token === reapToken)
              unlinkSync(reapPath)
          }
          catch {
            // Best-effort reap lock cleanup.
          }
        }
      }
    }

    if (Date.now() >= deadline)
      throw new YunleTodoError(503, 'lock_timeout', '等待本机锁超时，请稍后重试')
    const jitter = Math.floor(Math.random() * baseRetryMs)
    await delay(baseRetryMs + jitter)
  }

  try {
    return await fn()
  }
  finally {
    try {
      const raw = readFileSync(lockPath, 'utf8')
      const parsed = JSON.parse(raw) as { token?: string }
      if (parsed.token === token)
        unlinkSync(lockPath)
    }
    catch {
      // Lock already removed or replaced.
    }
  }
}

export function getKeychainLockDir(service = KEYCHAIN_SERVICE_PREFIX): string {
  // Always derive macOS Keychain lock dir from the shared Keychain namespace (never YLF_TODO_CONFIG_DIR).
  const key = createHash('sha256').update(service).digest('hex').slice(0, 16)
  return join(homedir(), '.cache', 'ylf-todo', `keychain-locks-${key}`)
}

export function getRefreshLockPath(
  profileKey: string,
  env: NodeJS.ProcessEnv = process.env,
  store?: CredentialStore,
): string {
  if (store?.lockNamespace)
    return join(store.lockNamespace, `refresh-${profileKey}.lock`)
  return join(getConfigDir(env), `refresh-${profileKey}.lock`)
}

export function getBindingsLockPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(getConfigDir(env), 'bindings.lock')
}

export interface FileCredentialStoreOptions {
  filePath?: string
  lockPath?: string
  env?: NodeJS.ProcessEnv
}

export class FileCredentialStore implements CredentialStore {
  readonly filePath: string
  readonly lockPath: string
  readonly lockNamespace: string

  constructor(options: FileCredentialStoreOptions = {}) {
    const configDir = getConfigDir(options.env)
    this.filePath = options.filePath ?? join(configDir, 'credentials.json')
    this.lockPath = options.lockPath ?? join(dirname(this.filePath), 'credentials.lock')
    this.lockNamespace = dirname(this.filePath)
  }

  private readAll(): Record<string, StoredSession> {
    if (!existsSync(this.filePath))
      return {}
    const raw = readFileSync(this.filePath, 'utf8').trim()
    if (!raw)
      return {}
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
      return {}
    return parsed as Record<string, StoredSession>
  }

  async get(profileKey: string): Promise<StoredSession | null> {
    return withFileLock(this.lockPath, () => {
      const map = this.readAll()
      return map[profileKey] ?? null
    })
  }

  async set(profileKey: string, session: StoredSession): Promise<void> {
    await withFileLock(this.lockPath, () => {
      const map = this.readAll()
      map[profileKey] = session
      atomicWritePrivateFile(this.filePath, JSON.stringify(map, null, 2))
    })
  }

  async delete(profileKey: string): Promise<void> {
    await withFileLock(this.lockPath, () => {
      const map = this.readAll()
      if (!(profileKey in map))
        return
      delete map[profileKey]
      atomicWritePrivateFile(this.filePath, JSON.stringify(map, null, 2))
    })
  }
}

export type SecurityRunner = (args: string[], options?: { input?: string }) => string

function defaultSecurityRunner(args: string[], options?: { input?: string }): string {
  try {
    return execFileSync(SECURITY_BIN, args, {
      encoding: 'utf8',
      input: options?.input,
      stdio: ['pipe', 'pipe', 'pipe'],
      timeout: 10_000,
    })
  }
  catch (error) {
    // Never leak argv/stdin/stdout token contents in thrown error objects.
    const err = error as { status?: number | null, stderr?: string | Buffer }
    const status = typeof err.status === 'number'
      ? err.status
      : null
    const stderrText = typeof err.stderr === 'string'
      ? err.stderr
      : Buffer.isBuffer(err.stderr)
        ? err.stderr.toString('utf8')
        : ''
    const sanitized = stderrText.includes('could not be found') || status === 44
      ? 'KEYCHAIN_ITEM_NOT_FOUND'
      : status === 36 || /user interaction is not allowed|keychain is locked/i.test(stderrText)
        ? 'KEYCHAIN_LOCKED'
        : `KEYCHAIN_ERROR_${status ?? 'UNKNOWN'}`
    const cleanError = new Error(sanitized) as Error & { code: string }
    cleanError.code = sanitized
    throw cleanError
  }
}

/**
 * Format stdin command for `/usr/bin/security -i` so credentials NEVER appear in argv (CWE-214).
 * Guards against macOS `security -i`'s 4095-byte interactive line buffer limit.
 */
export const MAX_KEYCHAIN_INTERACTIVE_COMMAND_BYTES = 4000

export function buildKeychainSetCommand(service: string, account: string, session: StoredSession): string {
  if (!/^[\w.-]+$/.test(service) || !/^[\w.-]+$/.test(account))
    throw new YunleTodoError(400, 'invalid_keychain_key', 'Keychain 标识格式无效')
  const encoded = Buffer.from(JSON.stringify(session), 'utf8').toString('base64url')
  const command = `add-generic-password -U -s ${service} -a ${account} -w ${encoded}\n`
  if (Buffer.byteLength(command, 'utf8') > MAX_KEYCHAIN_INTERACTIVE_COMMAND_BYTES) {
    throw new YunleTodoError(
      413,
      'keychain_payload_too_large',
      '会话凭据超出 macOS security -i 交互行长度限制（4095 字节），已中止写入以避免截断。如需保存大体积令牌，请显式设置 YLF_TODO_TOKEN_STORE=file。',
    )
  }
  return command
}

export function getProfileGenerationPath(
  profileKey: string,
  env: NodeJS.ProcessEnv = process.env,
  store?: CredentialStore,
): string {
  const baseDir = store?.lockNamespace ?? getConfigDir(env)
  return join(baseDir, `generation-${profileKey}.txt`)
}

export function readProfileGeneration(genPath: string): number {
  try {
    const raw = readFileSync(genPath, 'utf8').trim()
    const num = Number(raw)
    return Number.isSafeInteger(num) && num >= 0
      ? num
      : 0
  }
  catch {
    return 0
  }
}

export function bumpProfileGeneration(genPath: string): number {
  const next = readProfileGeneration(genPath) + 1
  atomicWritePrivateFile(genPath, `${next}\n`)
  return next
}

export class MacKeychainCredentialStore implements CredentialStore {
  readonly lockNamespace: string
  private readonly service: string
  private readonly runSecurity: SecurityRunner

  constructor(options: { service?: string, runSecurity?: SecurityRunner } = {}) {
    this.service = options.service ?? KEYCHAIN_SERVICE_PREFIX
    this.lockNamespace = getKeychainLockDir(this.service)
    this.runSecurity = options.runSecurity ?? defaultSecurityRunner
  }

  private wrapKeychainError(error: unknown, action: string): YunleTodoError {
    const code = (error as { code?: string })?.code ?? ''
    if (code === 'KEYCHAIN_LOCKED') {
      return new YunleTodoError(
        503,
        'keychain_locked',
        `macOS 钥匙串已锁定或不可交互，无法${action}凭据。请解锁钥匙串，或显式设置 YLF_TODO_TOKEN_STORE=file。`,
      )
    }
    return new YunleTodoError(
      503,
      'keychain_unavailable',
      `macOS 钥匙串不可用，无法${action}凭据（不会自动降级为明文文件）。如需改用本地文件存储，请显式设置 YLF_TODO_TOKEN_STORE=file。`,
    )
  }

  async get(profileKey: string): Promise<StoredSession | null> {
    let raw: string
    try {
      raw = this.runSecurity([
        'find-generic-password',
        '-s',
        this.service,
        '-a',
        profileKey,
        '-w',
      ]).trim()
    }
    catch (error) {
      const code = (error as { code?: string })?.code ?? ''
      if (code === 'KEYCHAIN_ITEM_NOT_FOUND')
        return null
      throw this.wrapKeychainError(error, '读取')
    }
    if (!raw)
      return null
    try {
      const decoded = Buffer.from(raw, 'base64url').toString('utf8')
      const parsed = JSON.parse(decoded) as StoredSession
      if (!parsed || typeof parsed.accessToken !== 'string' || typeof parsed.refreshToken !== 'string')
        return null
      return parsed
    }
    catch {
      throw new YunleTodoError(500, 'invalid_stored_credentials', '钥匙串中的凭据格式已损坏，请重新执行 ylf-todo login')
    }
  }

  async set(profileKey: string, session: StoredSession): Promise<void> {
    const cmd = buildKeychainSetCommand(this.service, profileKey, session)
    try {
      this.runSecurity(['-i'], { input: cmd })
    }
    catch (error) {
      throw this.wrapKeychainError(error, '写入')
    }
  }

  async delete(profileKey: string): Promise<void> {
    try {
      this.runSecurity([
        'delete-generic-password',
        '-s',
        this.service,
        '-a',
        profileKey,
      ])
    }
    catch (error) {
      const code = (error as { code?: string })?.code ?? ''
      if (code === 'KEYCHAIN_ITEM_NOT_FOUND')
        return
      throw this.wrapKeychainError(error, '删除')
    }
  }
}

export function createDefaultCredentialStore(env: NodeJS.ProcessEnv = process.env): CredentialStore {
  const mode = (env.YLF_TODO_TOKEN_STORE || '').trim().toLowerCase()
  if (mode === 'file')
    return new FileCredentialStore({ env })
  if (mode === 'keychain') {
    if (process.platform !== 'darwin')
      throw new YunleTodoError(400, 'keychain_unsupported', 'YLF_TODO_TOKEN_STORE=keychain 仅支持 macOS')
    return new MacKeychainCredentialStore()
  }
  if (mode && mode !== 'auto')
    throw new YunleTodoError(400, 'invalid_token_store', `不支持的 YLF_TODO_TOKEN_STORE: ${mode}（可选: auto | keychain | file）`)
  if (process.platform === 'darwin')
    return new MacKeychainCredentialStore()
  return new FileCredentialStore({ env })
}

export interface BindingStoreOptions {
  filePath?: string
  lockPath?: string
  env?: NodeJS.ProcessEnv
}

export class BindingStore {
  readonly filePath: string
  readonly lockPath: string

  constructor(options: BindingStoreOptions = {}) {
    const configDir = getConfigDir(options.env)
    this.filePath = options.filePath ?? join(configDir, 'bindings.json')
    this.lockPath = options.lockPath ?? join(dirname(this.filePath), 'bindings.lock')
  }

  private readAll(): Record<string, LocalBinding> {
    if (!existsSync(this.filePath))
      return {}
    const raw = readFileSync(this.filePath, 'utf8').trim()
    if (!raw)
      return {}
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
      return {}
    return parsed as Record<string, LocalBinding>
  }

  async list(): Promise<Record<string, LocalBinding>> {
    return withFileLock(this.lockPath, () => this.readAll())
  }

  async set(dir: string, binding: LocalBinding): Promise<string> {
    const canonicalDir = realpathSync(dir)
    await withFileLock(this.lockPath, () => {
      const all = this.readAll()
      all[canonicalDir] = binding
      atomicWritePrivateFile(this.filePath, JSON.stringify(all, null, 2))
    })
    return canonicalDir
  }

  async delete(dir: string): Promise<boolean> {
    const canonicalDir = realpathSync(dir)
    return withFileLock(this.lockPath, () => {
      const all = this.readAll()
      if (!(canonicalDir in all))
        return false
      delete all[canonicalDir]
      atomicWritePrivateFile(this.filePath, JSON.stringify(all, null, 2))
      return true
    })
  }
}

export interface PersonalSyncCacheEntry {
  uid: string
  apiOrigin: string
  cursor: string
  records: Record<string, PersonalRecord>
  updatedAt: string
}

interface PersonalSyncCacheFile {
  version: 1
  profiles: Record<string, PersonalSyncCacheEntry>
}

export class PersonalSyncCacheStore {
  readonly filePath: string
  readonly lockPath: string

  constructor(options: { filePath?: string, lockPath?: string, env?: NodeJS.ProcessEnv } = {}) {
    const dir = getConfigDir(options.env)
    this.filePath = options.filePath ?? join(dir, 'personal-sync-cache.json')
    this.lockPath = options.lockPath ?? `${this.filePath}.lock`
  }

  private readFileUnsafe(): PersonalSyncCacheFile {
    if (!existsSync(this.filePath))
      return { version: 1, profiles: {} }
    try {
      const raw = readFileSync(this.filePath, 'utf8').trim()
      if (!raw)
        return { version: 1, profiles: {} }
      const parsed = JSON.parse(raw) as unknown
      if (
        !parsed
        || typeof parsed !== 'object'
        || Array.isArray(parsed)
        || (parsed as Record<string, unknown>).version !== 1
        || typeof (parsed as Record<string, unknown>).profiles !== 'object'
        || (parsed as Record<string, unknown>).profiles === null
        || Array.isArray((parsed as Record<string, unknown>).profiles)
      ) {
        return { version: 1, profiles: {} }
      }
      return parsed as PersonalSyncCacheFile
    }
    catch {
      // Corrupt cache must never break CLI operations; fall back to full rebuild.
      return { version: 1, profiles: {} }
    }
  }

  private isValidEntry(entry: unknown, uid: string, apiOrigin: string): entry is PersonalSyncCacheEntry {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry))
      return false
    const e = entry as Record<string, unknown>
    return e.uid === uid
      && e.apiOrigin === apiOrigin
      && typeof e.cursor === 'string'
      && /^\d{1,19}$/.test(e.cursor)
      && typeof e.records === 'object'
      && e.records !== null
      && !Array.isArray(e.records)
  }

  async get(profileKey: string, uid: string, apiOrigin: string): Promise<PersonalSyncCacheEntry | null> {
    return withFileLock(this.lockPath, () => {
      const file = this.readFileUnsafe()
      const entry = file.profiles[profileKey]
      return this.isValidEntry(entry, uid, apiOrigin)
        ? entry
        : null
    })
  }

  async set(profileKey: string, entry: PersonalSyncCacheEntry): Promise<void> {
    await withFileLock(this.lockPath, () => {
      const file = this.readFileUnsafe()
      file.profiles[profileKey] = entry
      atomicWritePrivateFile(this.filePath, JSON.stringify(file))
    })
  }

  async mergeRecord(profileKey: string, uid: string, apiOrigin: string, record: PersonalRecord): Promise<void> {
    await withFileLock(this.lockPath, () => {
      const file = this.readFileUnsafe()
      const existing = file.profiles[profileKey]
      if (!this.isValidEntry(existing, uid, apiOrigin))
        return
      existing.records[record.id.toLowerCase()] = record
      existing.updatedAt = new Date().toISOString()
      atomicWritePrivateFile(this.filePath, JSON.stringify(file))
    })
  }

  async delete(profileKey: string): Promise<void> {
    await withFileLock(this.lockPath, () => {
      const file = this.readFileUnsafe()
      if (!(profileKey in file.profiles))
        return
      delete file.profiles[profileKey]
      atomicWritePrivateFile(this.filePath, JSON.stringify(file))
    })
  }
}

export function readRepoBindingSuggestion(dir: string): { sharedListId: string, tag?: string, filePath: string } | null {
  const filePath = join(dir, '.yunle-todo.json')
  if (!existsSync(filePath))
    return null
  const raw = readFileSync(filePath, 'utf8')
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  }
  catch {
    throw new YunleTodoError(400, 'invalid_repo_binding', `仓库配置文件不是有效的 JSON: ${filePath}`)
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
    throw new YunleTodoError(400, 'invalid_repo_binding', `仓库配置文件必须是 JSON 对象: ${filePath}`)
  const record = parsed as Record<string, unknown>
  // Never honor authOrigin / apiOrigin / clientId / redirectUri from untrusted repo config.
  if (typeof record.sharedListId !== 'string')
    throw new YunleTodoError(400, 'invalid_repo_binding', `仓库配置缺少有效的 sharedListId: ${filePath}`)
  const sharedListId = assertUuid(record.sharedListId, 'sharedListId')
  const tag = typeof record.tag === 'string' && record.tag.trim()
    ? normalizeTag(record.tag)
    : undefined
  return { sharedListId, tag, filePath }
}

function hasWhitespaceOrControl(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code <= 0x20 || code === 0x7F || /\s/.test(value[i]))
      return true
  }
  return false
}

export function normalizeGitRemoteUrl(raw: string): string | null {
  const trimmed = raw.trim()
  if (!trimmed || hasWhitespaceOrControl(trimmed))
    return null

  let host: string
  let repoPath: string

  if (trimmed.includes('://')) {
    let parsed: URL
    try {
      parsed = new URL(trimmed)
    }
    catch {
      return null
    }
    if (!['https:', 'http:', 'ssh:', 'git:'].includes(parsed.protocol))
      return null
    if (!parsed.host)
      return null
    host = parsed.host.toLowerCase()
    repoPath = parsed.pathname
  }
  else {
    // SCP-like syntax: e.g. git@github.com:YunYouJun/saier.git
    const match = trimmed.match(/^(?:[^@/\s]+@)?([A-Z0-9.-]+):(.+)$/i)
    if (!match)
      return null
    const rawHost = match[1]
    const rawPath = match[2]
    // Reject Windows drive paths like C:\repo or C:/repo and bare non-hostname tokens.
    if (rawPath.includes('\\') || (rawHost.length === 1 && !rawHost.includes('.')))
      return null
    host = rawHost.toLowerCase()
    repoPath = rawPath
  }

  const normalizedPath = repoPath
    .replace(/^\/+|\/+$/g, '')
    .replace(/\.git$/i, '')
    .replace(/\/+$/g, '')
    .toLowerCase()
  if (!normalizedPath)
    return null
  const segments = normalizedPath.split('/')
  if (segments.some(seg => !seg || seg === '.' || seg === '..'))
    return null
  return `${host}/${normalizedPath}`
}

function canonicalizeStoredGitRemote(raw: string): string | null {
  const fromUrl = normalizeGitRemoteUrl(raw)
  if (fromUrl)
    return fromUrl
  const trimmed = raw.trim().toLowerCase().replace(/\/+$/g, '').replace(/\.git$/i, '')
  if (!trimmed || hasWhitespaceOrControl(trimmed) || trimmed.startsWith('/') || trimmed.includes('\\') || trimmed.includes(':'))
    return null
  const parts = trimmed.split('/')
  if (parts.length < 2 || parts.some(p => !p || p === '.' || p === '..'))
    return null
  const host = parts[0]
  if (!host.includes('.') && host !== 'localhost')
    return null
  return trimmed
}

export function detectGitRemote(dir: string): string | null {
  try {
    const raw = execFileSync('git', [
      '-C',
      dir,
      'remote',
      'get-url',
      'origin',
    ], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 2000,
    }).trim()
    return normalizeGitRemoteUrl(raw)
  }
  catch {
    return null
  }
}

/**
 * Resolve binding for `cwd` walking up parent directories.
 * Priority: explicit flags > trusted local binding > trusted local git-remote match > untrusted repo suggestion (`.yunle-todo.json`).
 */
export async function resolveBinding(options: {
  cwd?: string
  bindingStore?: BindingStore
  flagListId?: string
  flagScope?: TodoListScope
  flagInbox?: boolean
  flagTag?: string
  apiOrigin?: string
  expectedUid?: string
  gitRemote?: string | null
}): Promise<ResolvedBinding | null> {
  if (options.flagInbox) {
    return {
      scope: 'personal',
      source: 'flag',
      inbox: true,
      ...(options.flagTag
        ? {
            tag: normalizeTag(options.flagTag),
          }
        : {}),
    }
  }

  if (options.flagListId) {
    if (options.flagScope === 'personal') {
      return {
        scope: 'personal',
        source: 'flag',
        personalListId: assertUuid(options.flagListId, 'listId'),
        ...(options.flagTag
          ? {
              tag: normalizeTag(options.flagTag),
            }
          : {}),
      }
    }
    return {
      source: 'flag',
      sharedListId: assertUuid(options.flagListId, 'listId'),
      ...(options.flagTag
        ? {
            tag: normalizeTag(options.flagTag),
          }
        : {}),
    }
  }

  const startDir = realpathSync(options.cwd ?? process.cwd())
  const store = options.bindingStore ?? new BindingStore()
  const all = await store.list()

  // Walk upward to find the closest local binding matching the active origin/uid.
  let current = startDir
  while (true) {
    const local = all[current]
    if (local) {
      const originMatches = !options.apiOrigin || local.apiOrigin === options.apiOrigin
      const uidMatches = !options.expectedUid || local.expectedUid === options.expectedUid
      if (originMatches && uidMatches) {
        const resolvedTag = options.flagTag
          ? normalizeTag(options.flagTag)
          : local.tag
        if (local.scope === 'personal') {
          return {
            scope: 'personal',
            source: 'local',
            directory: current,
            ...(local.personalListId
              ? { personalListId: local.personalListId }
              : { inbox: true }),
            ...(local.personalListTitle
              ? { personalListTitle: local.personalListTitle }
              : {}),
            ...(resolvedTag
              ? { tag: resolvedTag }
              : {}),
            ...(local.gitRemote
              ? { gitRemote: local.gitRemote }
              : {}),
            apiOrigin: local.apiOrigin,
            authOrigin: local.authOrigin,
            expectedUid: local.expectedUid,
          }
        }
        return {
          source: 'local',
          directory: current,
          sharedListId: local.sharedListId,
          sharedListTitle: local.sharedListTitle,
          tag: resolvedTag,
          ...(local.gitRemote
            ? { gitRemote: local.gitRemote }
            : {}),
          apiOrigin: local.apiOrigin,
          authOrigin: local.authOrigin,
          expectedUid: local.expectedUid,
        }
      }
    }
    const parent = dirname(current)
    if (parent === current)
      break
    current = parent
  }

  // Fallback to trusted local bindings sharing the same normalized Git origin remote (e.g. worktrees / sibling clones).
  const targetRemote = options.gitRemote !== undefined
    ? (options.gitRemote
        ? normalizeGitRemoteUrl(options.gitRemote)
        : null)
    : detectGitRemote(startDir)
  if (targetRemote) {
    const matches = Object.entries(all).filter(([, local]) => {
      const originMatches = !options.apiOrigin || local.apiOrigin === options.apiOrigin
      const uidMatches = !options.expectedUid || local.expectedUid === options.expectedUid
      const remoteMatches = Boolean(local.gitRemote) && canonicalizeStoredGitRemote(local.gitRemote!) === targetRemote
      return originMatches && uidMatches && remoteMatches
    })
    if (matches.length > 0) {
      const uniqueTargets = new Set(matches.map(([, local]) => {
        if (local.scope === 'personal')
          return `personal|${local.personalListId ?? 'inbox'}|${local.tag ?? ''}`
        return `shared|${local.sharedListId}|${local.tag ?? ''}`
      }))
      if (uniqueTargets.size > 1) {
        const conflictSummary = matches
          .map(([dir, local]) => {
            const label = local.scope === 'personal'
              ? `personal:${local.personalListId ?? 'inbox'}`
              : local.sharedListId
            return `${dir} -> ${label}${local.tag
              ? ` #${local.tag}`
              : ''}`
          })
          .join('; ')
        throw new YunleTodoError(
          409,
          'ambiguous_git_remote_binding',
          `检测到多个指向不同目标的 Git remote 绑定 (${targetRemote}): ${conflictSummary}。请在当前目录显式运行 ylf-todo bind <listId> [--tag <tag>] 或传入 --list。`,
        )
      }
      const [matchedDir, matched] = matches[0]
      const resolvedTag = options.flagTag
        ? normalizeTag(options.flagTag)
        : matched.tag
      if (matched.scope === 'personal') {
        return {
          scope: 'personal',
          source: 'local-git-remote',
          directory: matchedDir,
          ...(matched.personalListId
            ? { personalListId: matched.personalListId }
            : { inbox: true }),
          ...(matched.personalListTitle
            ? { personalListTitle: matched.personalListTitle }
            : {}),
          ...(resolvedTag
            ? { tag: resolvedTag }
            : {}),
          gitRemote: targetRemote,
          apiOrigin: matched.apiOrigin,
          authOrigin: matched.authOrigin,
          expectedUid: matched.expectedUid,
        }
      }
      return {
        source: 'local-git-remote',
        directory: matchedDir,
        sharedListId: matched.sharedListId,
        sharedListTitle: matched.sharedListTitle,
        tag: resolvedTag,
        gitRemote: targetRemote,
        apiOrigin: matched.apiOrigin,
        authOrigin: matched.authOrigin,
        expectedUid: matched.expectedUid,
      }
    }
  }

  // Fallback to untrusted repo suggestion (read-only notice; writes MUST refuse without explicit local bind).
  current = startDir
  while (true) {
    const suggestion = readRepoBindingSuggestion(current)
    if (suggestion) {
      return {
        source: 'repo-untrusted',
        directory: current,
        sharedListId: suggestion.sharedListId,
        tag: options.flagTag
          ? normalizeTag(options.flagTag)
          : suggestion.tag,
      }
    }
    const parent = dirname(current)
    if (parent === current)
      break
    current = parent
  }

  return null
}

export function writeRepoBindingFile(dir: string, sharedListId: string, tag?: string): string {
  const canonicalDir = realpathSync(dir)
  const filePath = join(canonicalDir, '.yunle-todo.json')
  const payload: Record<string, string> = {
    sharedListId: assertUuid(sharedListId, 'sharedListId'),
  }
  if (tag)
    payload.tag = normalizeTag(tag)
  atomicWriteFile(filePath, `${JSON.stringify(payload, null, 2)}\n`)
  return filePath
}
