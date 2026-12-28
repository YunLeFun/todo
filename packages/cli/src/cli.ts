import type { StepMutationRefs, TaskTarget } from './adapter.js'
import type {
  AuthConfig,
  CredentialStore,
  PersonalListSummary,
  PersonalSnapshot,
  PersonalTaskRecord,
  ResolvedBinding,
  SafeLinkInput,
  SharedListSnapshot,
  SharedListSummary,
  SharedTaskRecord,
  TaskQueryFilter,
  UnifiedTaskPresentation,
} from './types.js'
import { createHash, randomUUID } from 'node:crypto'
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import {
  comparePresentations,
  createTaskAdapter,
  filterAndSortPresentations,
  formatUnifiedTaskDetail,
  formatUnifiedTaskSummary,
  isPersonalTaskInTodayView,
  toCompactTaskItem,
  toPersonalPresentation,
  toSharedPresentation,
} from './adapter.js'
import {
  filterPersonalTasksByTag,
  filterTasksByTag,
  findPersonalListByIdOrPrefix,
  findPersonalTaskByIdOrPrefix,
  YunleTodoClient,
} from './client.js'
import {
  buildSharedCopyTitle,
  projectPersonalTasksForSharedCopy,
} from './copy-projection.js'
import {
  clearSession,
  ensureValidSession,
  loginWithPkce,
  resolveAuthConfig,
} from './oauth.js'
import {
  buildCliRecurrence,
  extractDateKey,
  hasAnyRecurrenceModifier,
  MAX_REMINDERS_PER_TASK,
  normalizeTaskReminders,
  parseCliRecurrenceOptions,
  parseDueDateInput,
  parseReminderInput,
} from './schedule.js'
import {
  BindingStore,
  buildProfileKey,
  createDefaultCredentialStore,
  detectGitRemote,
  ensurePrivateTempDir,
  PersonalSyncCacheStore,
  readRepoBindingSuggestion,
  resolveBinding,
  writeRepoBindingFile,
} from './storage.js'
import { YunleTodoError } from './types.js'
import {
  addLocalDays,
  assertUuid,
  buildSafeAttachmentFilename,
  deterministicUuid,
  extractDueDateKey,
  formatLocalDateKey,
  isValidUuid,
  MAX_PERSONAL_VALUE_BYTES,
  normalizeTag,
  parseDueBeforeFilter,
  parsePersonalTaskAttachmentEntries,
  parseTaskSortField,
  parseTodoStatus,
  parseUpdatedSinceMs,
  validateDateKey,
} from './validation.js'

export interface RunCliOptions {
  argv?: string[]
  cwd?: string
  env?: NodeJS.ProcessEnv
  store?: CredentialStore
  bindingStore?: BindingStore
  fetchImpl?: typeof fetch
  stdin?: AsyncIterable<Uint8Array | string> | string
  stdout?: (text: string) => void
  stderr?: (text: string) => void
}

const HELP_TEXT = `ylf-todo — 云待办 CLI（@yunlefun/todo）

用法:
  ylf-todo <command> [options]

认证与绑定:
  login [--force] [--no-open]            通过浏览器 OAuth2 PKCE 登录
  logout                                 退出当前环境登录态
  whoami                                 查看当前登录主体 (UID) 与配置
  lists [--shared | --personal | --all]  列出可访问的共享清单与个人清单（含收件箱）
  list create <title> [--personal | --shared] [--list-id <uuid>] [--mutation-id <uuid>]
                                         创建个人清单（默认）或共享清单
  list rename <id> <title> [--personal | --shared]
                                         重命名个人清单或共享清单
  list delete <id> [--personal | --shared]
                                         删除个人清单（需为空）或解散共享清单（别名: rm）
  list share <personalListId> [--preview] [--title <title>] [--include-completed] [--list-id <uuid>]
                                         将个人清单按白名单复制为共享清单（始终保留原清单，不自动签发邀请）
  invite list [sharedListId]             查看共享清单的有效邀请链接
  invite create [sharedListId] [--expires-hours <n>] [--max-uses <n>]
                                         显式生成共享邀请链接（不自动重试）
  invite revoke [sharedListId] <inviteId>
                                         撤销共享邀请链接
  bind [listId] [--tag <tag>] [--shared | --personal] [--inbox] [--repo] [--no-git-remote]
                                         绑定当前目录到共享清单、个人清单或收件箱（默认仅存本机）
  bindings [--all]                       查看本机已建立的目录与清单绑定
  unbind [--repo]                        解除当前目录绑定

待办操作:
  brief [--limit <1-100>]                 单命令 AI 巡检视图（进行中/待验收/我的一天/逾期/近期）
  tasks [--all] [--all-scopes] [--status <csv>] [--tag <tag>] [--assignee me|<uid>]
        [--search <query>] [--my-day] [--important] [--due-before <date>]
        [--updated-since <date|7d|24h>] [--sort <updated|created|due|importance|status>]
        [--limit <1-500>] [--compact]
  search <query> [--personal | --shared | --inbox | --list <id>] [--all] [--compact]
                 [--status <csv>] [--tag <tag>] [--sort <field>] [--limit <1-500>]
                                         跨所有清单（或指定范围）检索待办
  show <id>                              查看待办详情（未绑定目录时自动跨范围定位）
  attachments <id> [attIdOrIndex] [--download] [--out <dir>] [--force]
                                         查看或下载个人待办附件（仅只读）
  add <title> [--note <text> | --note-file <path|->] [--step <text>...]
              [--link <url>...] [--link-title <t>...] [--tag <t>...] [--important]
              [--due <date|iso>] [--remind <datetime>... [--tz <iana>]]  (最多 5 个提醒)
              [--repeat <rule> [--repeat-interval <n>] [--repeat-day <1-31>] [--repeat-days <csv>]
               [--repeat-start <date>] [--repeat-end <date> | --repeat-count <n>]]
              [--my-day | --my-day-date <YYYY-MM-DD>]
              [--assign-me] [--task-id <uuid>] [--mutation-id <uuid>]
  start <id> [--no-assign]               标记进行中 (inProgress) 并默认指派给自己（仅共享）
  wait <id> [--note-append <text> | --note-append-file <path|->]
            [--link <url>...] [--link-title <t>...] [--step-check <step|all>...]
                                         标记等待他人验收 (waitingOnOthers)
  done <id> [--note-append <text> | --note-append-file <path|->]
            [--link <url>...] [--link-title <t>...] [--step-check <step|all>...]
                                         标记已完成 (completed)
  update <id> [--title ...] [--status ...]
              [--note-append <text> | --note-append-file <path|-> | --note-replace <text> | --note-replace-file <path|->]
              [--link ...] [--link-title ...] [--tag-add ...] [--tag-remove ...]
              [--assign <uid|me|none>] [--important|--normal|--low] [--due <date|iso|none>]
              [--remind <datetime|none>... [--tz <iana>]]  (可重复，最多 5 个提醒)
              [--repeat <rule|none> [--repeat-interval <n>] [--repeat-day <1-31>] [--repeat-days <csv>]
               [--repeat-start <date>] [--repeat-end <date> | --repeat-count <n>]]
              [--my-day | --no-my-day | --my-day-date <YYYY-MM-DD|none>]
              [--move-to <listId|prefix|inbox>]
              [--step <text>... | --step-add <text>...] [--step-check <step|all>...]
              [--step-uncheck <step|all>...] [--step-remove <step>...]
  move <id> (--to <personalListIdOrPrefix> | --to-inbox)
                                         将个人待办移动到指定个人清单或收件箱
  delete <id> [--mutation-id <uuid>]     删除待办（别名: rm；共享待办受 canDelete 权限校验）
  step <id> add <text> | check <step...|all> | uncheck <step...|all> | remove <step...>
  watch [--json] [--once]                订阅实时变更事件流（GET /v1/todos/events SSE）

AI Skill:
  skill [--install] [--force]            输出内置 SKILL.md 或安装到 ~/.agents/skills/ylf-todo/

通用选项:
  --json                                 以 JSON 格式输出
  --compact                              在 tasks/search 中输出节省上下文的精简摘要
  --all-scopes                           在 tasks 中聚合拉取个人（含收件箱）与共享清单
  --search <query>                       按关键词筛选标题、备注、标签、子步骤、链接与清单名
  --my-day                               筛选或设为「我的一天」（当地今日 YYYY-MM-DD）
  --no-my-day                            移出「我的一天」（仅个人待办 update）
  --my-day-date <YYYY-MM-DD|none>        显式设置或清除「我的一天」日期（仅个人待办）
  --due-before <today|YYYY-MM-DD|ISO>    筛选截止时间不晚于指定日期/时间的待办
  --updated-since <today|date|ISO|7d>    筛选指定时间之后更新的待办（支持 m/h/d/w）
  --sort <field>                         排序: updated | created | due | importance | status
  --limit <1-500>                        限制返回条数
  --to <personalListIdOrPrefix>          move 目标个人清单 ID 或前缀
  --to-inbox                             move 移动到个人收件箱
  --step-add <text>                      update 时原子追加子步骤（可重复）
  --step-check <step|all>                update/wait/done 时原子勾选子步骤（支持逗号/all）
  --step-uncheck <step|all>              update 时原子取消勾选子步骤（支持逗号/all）
  --step-remove <step>                   update 时原子删除子步骤（不支持 all）
  --note-file <path|->                   add 时从文件或 stdin 读取备注（≤64 KiB）
  --note-append-file <path|->            wait/done/update 时从文件或 stdin 追加备注
  --note-replace-file <path|->           update 时从文件或 stdin 替换备注
  --download                             attachments 模式下下载附件到本地
  --out <dir>                            attachments 下载输出目录（默认私有临时目录）
  --list <uuid|prefix>                   临时指定清单 ID（配合 --personal 支持个人清单前缀）
  --personal                             操作个人清单或个人待办
  --shared                               操作共享清单或共享待办
  --inbox                                操作个人收件箱待办
  --list-id <uuid>                       创建清单时显式指定 UUID
  --preview                              仅预览个人清单转共享的裁剪结果（不写入）
  --include-completed                    复制为共享清单时包含已完成待办
  --expires-hours <n>                    邀请链接有效期（1-720 小时）
  --max-uses <n>                         邀请链接最大使用次数（1-50 次）
  --tag <tag>                            临时指定/筛选标签（自动兼容 #saier / saier）
  --auth-origin <origin>                 覆盖认证服务地址（默认 https://auth.yunle.fun）
  --api-origin <origin>                  覆盖同步 API 地址（默认 https://todo-api.yunle.fun）
  --client-id <id>                       覆盖 OAuth2 Client ID（默认 todo-cli）
  --redirect-uri <url>                   覆盖回环回调地址（默认 http://127.0.0.1:43821/oauth/callback）
  --trust-repo                           允许只读命令使用未在本机确认的 .yunle-todo.json
  --once                                 watch 模式下收到首条事件后立即退出
  -h, --help                             显示帮助信息
`

const DEFAULT_WEB_ORIGIN = 'https://todo.yunle.fun'

function getBundledSkillPath(): string {
  const here = dirname(fileURLToPath(import.meta.url))
  return join(here, '..', 'skills', 'ylf-todo', 'SKILL.md')
}

function sanitizeTerminalText(text: string): string {
  // Escape ANSI/C0/C1 control sequences in human-readable terminal output while keeping \n and \t.
  let out = ''
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    const isUnsafe = (code < 0x20 && code !== 0x09 && code !== 0x0A) || (code >= 0x7F && code <= 0x9F)
    out += isUnsafe
      ? `\\x${code.toString(16).padStart(2, '0')}`
      : text[i]
  }
  return out
}

function buildLinks(
  urls: string[] | undefined,
  titles: string[] | undefined,
  mutationSeed?: string,
): SafeLinkInput[] {
  if (!urls || urls.length === 0)
    return []
  return urls.map((webUrl, idx) => ({
    ...(mutationSeed
      ? {
          id: deterministicUuid(`${mutationSeed}:link:${idx}:${webUrl.trim()}`),
        }
      : {}),
    webUrl,
    ...(titles?.[idx]
      ? { displayName: titles[idx] }
      : {}),
  }))
}

function isSharedListsUnavailableError(error: unknown): boolean {
  return error instanceof YunleTodoError
    && error.status === 503
    && (error.code === 'shared_lists_unavailable' || error.code === 'shared_storage_not_ready')
}

function buildJoinUrl(apiOrigin: string, token: string): string {
  const webOrigin = apiOrigin === 'https://todo-api.yunle.fun'
    ? DEFAULT_WEB_ORIGIN
    : apiOrigin
  return `${webOrigin.replace(/\/+$/, '')}/join#token=${token}`
}

function formatCopyOmittedLines(summary: ReturnType<typeof projectPersonalTasksForSharedCopy>['omittedSummary'], truncatedCount: number): string[] {
  const lines: string[] = []
  if (summary.completedSkipped > 0)
    lines.push(`跳过 ${summary.completedSkipped} 条已完成待办`)
  if (truncatedCount > 0)
    lines.push(`超出单次 50 项复制上限，剩余 ${truncatedCount} 项未纳入本次复制`)
  if (summary.htmlNotesConverted > 0)
    lines.push(`${summary.htmlNotesConverted} 条 HTML 备注已转为纯文本`)
  if (summary.attachmentsStripped > 0)
    lines.push(`${summary.attachmentsStripped} 条待办的私有图片附件不会复制`)
  if (summary.recurrenceStripped > 0)
    lines.push(`${summary.recurrenceStripped} 条重复规则不会复制`)
  if (summary.remindersStripped > 0 || summary.myDayStripped > 0)
    lines.push('个人提醒与「我的一天」标记不会复制')
  if (summary.invalidLinksDropped > 0)
    lines.push(`${summary.invalidLinksDropped} 个非 http/https 或超限链接已过滤`)
  if (summary.tagsTrimmed > 0)
    lines.push(`${summary.tagsTrimmed} 条待办的超限标签已按共享规范裁剪`)
  if (summary.oversizedTrimmed > 0)
    lines.push(`${summary.oversizedTrimmed} 条待办备注超长，已自动截断`)
  if (summary.oversizedSkipped > 0)
    lines.push(`${summary.oversizedSkipped} 条待办超出 32 KiB 限制，已略过`)
  return lines
}

function parsePositiveIntFlag(raw: string | undefined, label: string, min: number, max: number): number | undefined {
  if (raw === undefined)
    return undefined
  const num = Number(raw.trim())
  if (!Number.isInteger(num) || num < min || num > max)
    throw new YunleTodoError(400, 'invalid_args', `${label} 必须是 ${min} 到 ${max} 之间的整数`)
  return num
}

async function resolveBindingForCommand(options: {
  cwd: string
  bindingStore: BindingStore
  flagListId?: string
  flagTag?: string
  apiOrigin: string
  uid: string
  write: boolean
  trustRepo: boolean
}): Promise<ResolvedBinding> {
  const binding = await resolveBinding({
    cwd: options.cwd,
    bindingStore: options.bindingStore,
    flagListId: options.flagListId,
    flagTag: options.flagTag,
    apiOrigin: options.apiOrigin,
    expectedUid: options.uid,
  })
  if (!binding) {
    throw new YunleTodoError(
      400,
      'binding_required',
      '当前目录尚未绑定清单。请先运行 ylf-todo lists 查看清单，再运行 ylf-todo bind <listId>（或传 --list <listId> / --personal / --inbox）。',
    )
  }
  if (binding.scope !== 'personal' && binding.source === 'repo-untrusted') {
    const tagHint = binding.tag
      ? `（建议标签值: ${JSON.stringify(binding.tag)}，请自行加上 --tag 参数确认）`
      : ''
    if (options.write) {
      throw new YunleTodoError(
        403,
        'untrusted_repo_binding',
        `检测到未在本机确认的 .yunle-todo.json（建议清单 ${binding.sharedListId}）${tagHint}。为防止误写，请先显式运行 ylf-todo bind ${binding.sharedListId} 确认绑定。`,
      )
    }
    if (!options.trustRepo) {
      throw new YunleTodoError(
        403,
        'untrusted_repo_binding',
        `检测到未在本机确认的 .yunle-todo.json（建议清单 ${binding.sharedListId}）${tagHint}。请先运行 ylf-todo bind ${binding.sharedListId} 确认绑定，或附加 --trust-repo 仅只读查看。`,
      )
    }
  }
  return binding
}

function createClientForAuth(
  config: AuthConfig,
  store: CredentialStore,
  env: NodeJS.ProcessEnv,
  fetchImpl?: typeof fetch,
  expectedUid?: string,
  personalSyncCache?: PersonalSyncCacheStore,
) {
  const profileKey = buildProfileKey(config.authOrigin, config.apiOrigin, config.clientId)
  return new YunleTodoClient({
    apiOrigin: config.apiOrigin,
    fetchImpl,
    expectedUid,
    personalSyncCache,
    profileKey,
    getSession: opts => ensureValidSession({
      config,
      store,
      env,
      fetchImpl,
      forceRefresh: opts?.forceRefresh,
      staleAccessToken: opts?.staleAccessToken,
    }),
  })
}

function assertMaxPositionals(positionals: string[], max: number, usage: string): void {
  if (positionals.length > max) {
    throw new YunleTodoError(
      400,
      'invalid_args',
      `检测到多余参数: ${positionals.slice(max).join(' ')}。用法: ${usage}`,
    )
  }
}

function concatBytes(chunks: Uint8Array[], total: number): Uint8Array {
  const merged = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.byteLength
  }
  return merged
}

async function readNoteInput(
  sourcePath: string,
  cwd: string,
  stdinOption?: AsyncIterable<Uint8Array | string> | string,
): Promise<string> {
  const maxBytes = MAX_PERSONAL_VALUE_BYTES
  const decoder = new TextDecoder('utf-8', { fatal: true })
  const decodeStrict = (bytes: Uint8Array): string => {
    try {
      return decoder.decode(bytes)
    }
    catch {
      throw new YunleTodoError(400, 'invalid_input', '备注输入不是有效的 UTF-8 文本')
    }
  }

  if (sourcePath === '-') {
    if (typeof stdinOption === 'string') {
      const bytes = new TextEncoder().encode(stdinOption)
      if (bytes.byteLength > maxBytes)
        throw new YunleTodoError(413, 'payload_too_large', '备注输入超出 64 KiB 上限')
      return stdinOption
    }
    const stream = stdinOption ?? process.stdin
    const chunks: Uint8Array[] = []
    let total = 0
    for await (const chunk of stream) {
      const buf = typeof chunk === 'string'
        ? new TextEncoder().encode(chunk)
        : chunk
      total += buf.byteLength
      if (total > maxBytes)
        throw new YunleTodoError(413, 'payload_too_large', '备注输入超出 64 KiB 上限')
      chunks.push(buf)
    }
    return decodeStrict(concatBytes(chunks, total))
  }

  const resolvedPath = resolve(cwd, sourcePath)
  let fd: number
  try {
    fd = openSync(resolvedPath, 'r')
  }
  catch {
    throw new YunleTodoError(400, 'invalid_input', `无法读取备注文件: ${resolvedPath}`)
  }
  try {
    const chunks: Uint8Array[] = []
    const buf = new Uint8Array(8192)
    let total = 0
    for (;;) {
      const bytesRead = readSync(fd, buf, 0, buf.byteLength, null)
      if (bytesRead === 0)
        break
      total += bytesRead
      if (total > maxBytes)
        throw new YunleTodoError(413, 'payload_too_large', `备注文件超出 64 KiB 上限: ${sourcePath}`)
      chunks.push(buf.slice(0, bytesRead))
    }
    return decodeStrict(concatBytes(chunks, total))
  }
  finally {
    closeSync(fd)
  }
}

function buildQueryFilterFromFlags(
  values: {
    'all'?: boolean
    'status'?: string
    'assignee'?: string
    'search'?: string
    'my-day'?: boolean
    'important'?: boolean
    'due-before'?: string
    'updated-since'?: string
    'sort'?: string
    'limit'?: string
  },
  currentUid: string,
  searchOverride?: string,
): TaskQueryFilter {
  const search = searchOverride ?? values.search
  const dueFilter = values['due-before'] !== undefined
    ? parseDueBeforeFilter(values['due-before'])
    : undefined
  return {
    all: Boolean(values.all),
    statusCsv: values.status,
    assignee: values.assignee,
    currentUid,
    ...(search?.trim()
      ? {
          search: search.trim(),
        }
      : {}),
    ...(values['my-day']
      ? {
          myDay: true,
          todayDateKey: formatLocalDateKey(),
        }
      : {}),
    ...(values.important
      ? { important: true }
      : {}),
    ...(dueFilter?.dateKey
      ? { dueBeforeDateKey: dueFilter.dateKey }
      : {}),
    ...(dueFilter?.timestampMs !== undefined
      ? { dueBeforeMs: dueFilter.timestampMs }
      : {}),
    ...(values['updated-since'] !== undefined
      ? {
          updatedSinceMs: parseUpdatedSinceMs(values['updated-since']),
        }
      : {}),
    ...(values.sort !== undefined
      ? {
          sort: parseTaskSortField(values.sort),
        }
      : {}),
    ...(values.limit !== undefined
      ? {
          limit: parsePositiveIntFlag(values.limit, '--limit', 1, 500),
        }
      : {}),
  }
}

interface AllScopesData {
  personalSnapshot: PersonalSnapshot
  sharedSnapshots: SharedListSnapshot[]
  sharedUnavailable: boolean
  failedSharedListIds: string[]
}

async function mapWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = Array.from<R>({ length: items.length })
  let nextIndex = 0
  const workers = Array.from({
    length: Math.min(Math.max(concurrency, 1), items.length),
  }, async () => {
    while (nextIndex < items.length) {
      const idx = nextIndex++
      results[idx] = await fn(items[idx])
    }
  })
  await Promise.all(workers)
  return results
}

async function loadAllScopesData(
  client: YunleTodoClient,
  options: { skipPersonal?: boolean, skipShared?: boolean, concurrency?: number } = {},
): Promise<AllScopesData> {
  let sharedUnavailable = false
  const failedSharedListIds: string[] = []
  const emptyPersonal: PersonalSnapshot = {
    lists: [],
    tasks: [],
    listSummaries: [],
    inbox: { activeTaskCount: 0, completedTaskCount: 0 },
  }

  const [personalRes, sharedRes] = await Promise.all([
    options.skipPersonal
      ? Promise.resolve({ snapshot: emptyPersonal, uid: '' })
      : client.getPersonalSnapshot(),
    options.skipShared
      ? Promise.resolve({ lists: [] as SharedListSummary[], uid: undefined as string | undefined })
      : client.listSharedLists().catch((error) => {
          if (isSharedListsUnavailableError(error)) {
            sharedUnavailable = true
            return { lists: [] as SharedListSummary[], uid: undefined as string | undefined }
          }
          throw error
        }),
  ])

  const snapshots = await mapWithConcurrency(
    sharedRes.lists,
    options.concurrency ?? 5,
    async (list) => {
      try {
        const snapRes = await client.getSharedListSnapshot(list.id)
        return snapRes.modified
          ? snapRes.snapshot
          : null
      }
      catch (error) {
        if (isSharedListsUnavailableError(error)) {
          sharedUnavailable = true
          failedSharedListIds.push(list.id)
          return null
        }
        throw error
      }
    },
  )

  return {
    personalSnapshot: personalRes.snapshot,
    sharedSnapshots: snapshots.filter((s): s is SharedListSnapshot => s !== null),
    sharedUnavailable,
    failedSharedListIds,
  }
}

interface CrossScopeTaskMatch {
  scope: 'personal' | 'shared'
  id: string
  listId: string | null
  listTitle: string
  title: string
  presentation: UnifiedTaskPresentation
  personalTask?: PersonalTaskRecord
  sharedSnapshot?: SharedListSnapshot
  sharedTask?: SharedTaskRecord
}

function findCrossScopeTasksByIdOrPrefix(data: AllScopesData, idOrPrefix: string): CrossScopeTaskMatch[] {
  const query = idOrPrefix.trim().toLowerCase()
  if (!query)
    throw new YunleTodoError(400, 'invalid_id', '请提供待办 ID 或 ID 前缀')
  const isFullUuid = isValidUuid(query)
  const listTitleMap = new Map(data.personalSnapshot.listSummaries.map(l => [l.id, l.title]))

  const matches: CrossScopeTaskMatch[] = []
  for (const task of data.personalSnapshot.tasks) {
    if (task.deletedAt !== null || task.value === null)
      continue
    const taskIdLower = task.id.toLowerCase()
    const hit = isFullUuid
      ? taskIdLower === query
      : taskIdLower.startsWith(query)
    if (!hit)
      continue
    const listTitle = task.value.listId
      ? (listTitleMap.get(task.value.listId) ?? task.value.listId)
      : '收件箱'
    matches.push({
      scope: 'personal',
      id: task.id,
      listId: task.value.listId ?? null,
      listTitle,
      title: task.value.title,
      presentation: toPersonalPresentation(task, listTitle),
      personalTask: task,
    })
  }
  for (const snapshot of data.sharedSnapshots) {
    for (const task of snapshot.tasks) {
      if (task.deletedAt !== null || task.value === null)
        continue
      const taskIdLower = task.id.toLowerCase()
      const hit = isFullUuid
        ? taskIdLower === query
        : taskIdLower.startsWith(query)
      if (!hit)
        continue
      matches.push({
        scope: 'shared',
        id: task.id,
        listId: snapshot.list.id,
        listTitle: snapshot.list.title,
        title: task.value.title,
        presentation: toSharedPresentation(task, snapshot.list.id, snapshot.list.title),
        sharedSnapshot: snapshot,
        sharedTask: task,
      })
    }
  }
  return matches
}

function throwAmbiguousCrossScopeError(idOrPrefix: string, matches: CrossScopeTaskMatch[]): never {
  const summary = matches
    .slice(0, 6)
    .map(m => `${m.id.slice(0, 8)} [${m.scope}:${m.listTitle}] (${m.title})`)
    .join(', ')
  throw new YunleTodoError(
    409,
    'ambiguous_task_id',
    `ID "${idOrPrefix}" 跨范围匹配到多条待办，请显式指定 --personal / --inbox / --list <id>: ${summary}`,
    {
      matches: matches.map(m => ({
        id: m.id,
        scope: m.scope,
        listId: m.listId,
        listTitle: m.listTitle,
        title: m.title,
      })),
    },
  )
}

async function queryAllScopesTasks(
  client: YunleTodoClient,
  filter: TaskQueryFilter,
  options: { tag?: string, scopeMode?: 'all' | 'personal' | 'shared' } = {},
): Promise<{
  header: string
  tasks: UnifiedTaskPresentation[]
  compactTasks: ReturnType<typeof toCompactTaskItem>[]
  totalCount: number
  truncated: boolean
  sharedUnavailable: boolean
}> {
  const scopeMode = options.scopeMode ?? 'all'
  const tag = options.tag
  const statusSet = filter.statusCsv
    ? new Set(filter.statusCsv.split(',').map(parseTodoStatus))
    : null
  const assigneeUid = filter.assignee
    ? (filter.assignee === 'me'
        ? filter.currentUid
        : filter.assignee.trim())
    : null

  const skipPersonal = scopeMode === 'shared' || Boolean(assigneeUid)
  const skipShared = scopeMode === 'personal' || Boolean(filter.myDay)
  const data = await loadAllScopesData(client, { skipPersonal, skipShared })

  const listTitleMap = new Map(data.personalSnapshot.listSummaries.map(l => [l.id, l.title]))
  const items: Array<{ presentation: UnifiedTaskPresentation, raw: UnifiedTaskPresentation }> = []

  if (!skipPersonal) {
    let personalTasks = data.personalSnapshot.tasks.filter(t => t.value !== null && t.deletedAt === null)
    if (tag)
      personalTasks = filterPersonalTasksByTag(personalTasks, tag)
    if (!filter.all && !statusSet)
      personalTasks = personalTasks.filter(t => t.value?.status !== 'completed')
    if (statusSet)
      personalTasks = personalTasks.filter(t => t.value && statusSet.has(t.value.status))
    for (const task of personalTasks) {
      const listTitle = task.value?.listId
        ? (listTitleMap.get(task.value.listId) ?? task.value.listId)
        : '收件箱'
      const pres = toPersonalPresentation(task, listTitle)
      items.push({ presentation: pres, raw: pres })
    }
  }

  for (const snapshot of data.sharedSnapshots) {
    let sharedTasks = snapshot.tasks.filter(t => t.value !== null && t.deletedAt === null)
    if (tag)
      sharedTasks = filterTasksByTag(sharedTasks, tag)
    if (!filter.all && !statusSet)
      sharedTasks = sharedTasks.filter(t => t.value?.status !== 'completed')
    if (statusSet)
      sharedTasks = sharedTasks.filter(t => t.value && statusSet.has(t.value.status))
    if (assigneeUid)
      sharedTasks = sharedTasks.filter(t => t.value?.assigneeUid === assigneeUid)
    for (const task of sharedTasks) {
      const pres = toSharedPresentation(task, snapshot.list.id, snapshot.list.title)
      items.push({ presentation: pres, raw: pres })
    }
  }

  const filtered = filterAndSortPresentations(items, filter)
  const finalTasks = filtered.items.map(i => i.presentation)
  const countLabel = filtered.truncated
    ? `${finalTasks.length}/${filtered.totalCount} 项`
    : `${finalTasks.length} 项`
  const scopeLabel = scopeMode === 'personal'
    ? '个人待办'
    : scopeMode === 'shared'
      ? '共享待办'
      : '全部清单'
  const header = `${scopeLabel}${tag
    ? ` (#${normalizeTag(tag)})`
    : ''}${filter.search
    ? ` · 搜索 "${filter.search}"`
    : ''} · ${countLabel}${data.sharedUnavailable
    ? '（部分或全部共享清单暂不可用）'
    : ''}`
  return {
    header,
    tasks: finalTasks,
    compactTasks: finalTasks.map(toCompactTaskItem),
    totalCount: filtered.totalCount,
    truncated: filtered.truncated,
    sharedUnavailable: data.sharedUnavailable,
  }
}

export async function runCli(options: RunCliOptions = {}): Promise<number> {
  const argv = options.argv ?? process.argv.slice(2)
  const cwd = options.cwd ?? process.cwd()
  const env = options.env ?? process.env
  const stdout = options.stdout ?? ((text: string) => process.stdout.write(`${text}\n`))
  const stderr = options.stderr ?? ((text: string) => process.stderr.write(`${text}\n`))

  let asJson = argv.includes('--json')
  const emit = (data: unknown, humanText: string) => {
    if (asJson)
      stdout(JSON.stringify(data, null, 2))
    else
      stdout(sanitizeTerminalText(humanText))
  }

  try {
    const { values, positionals } = parseArgs({
      args: argv,
      allowPositionals: true,
      strict: true,
      options: {
        'help': { type: 'boolean', short: 'h', default: false },
        'json': { type: 'boolean', default: false },
        'force': { type: 'boolean', default: false },
        'no-open': { type: 'boolean', default: false },
        'auth-origin': { type: 'string' },
        'api-origin': { type: 'string' },
        'client-id': { type: 'string' },
        'redirect-uri': { type: 'string' },
        'list': { type: 'string' },
        'list-id': { type: 'string' },
        'personal': { type: 'boolean', default: false },
        'shared': { type: 'boolean', default: false },
        'inbox': { type: 'boolean', default: false },
        'preview': { type: 'boolean', default: false },
        'include-completed': { type: 'boolean', default: false },
        'expires-hours': { type: 'string' },
        'max-uses': { type: 'string' },
        'tag': { type: 'string', multiple: true },
        'tag-add': { type: 'string', multiple: true },
        'tag-remove': { type: 'string', multiple: true },
        'repo': { type: 'boolean', default: false },
        'no-git-remote': { type: 'boolean', default: false },
        'trust-repo': { type: 'boolean', default: false },
        'all': { type: 'boolean', default: false },
        'all-scopes': { type: 'boolean', default: false },
        'compact': { type: 'boolean', default: false },
        'search': { type: 'string' },
        'my-day': { type: 'boolean', default: false },
        'no-my-day': { type: 'boolean', default: false },
        'my-day-date': { type: 'string' },
        'due-before': { type: 'string' },
        'updated-since': { type: 'string' },
        'sort': { type: 'string' },
        'limit': { type: 'string' },
        'to': { type: 'string' },
        'to-inbox': { type: 'boolean', default: false },
        'status': { type: 'string' },
        'assignee': { type: 'string' },
        'note': { type: 'string' },
        'note-file': { type: 'string' },
        'note-append': { type: 'string' },
        'note-append-file': { type: 'string' },
        'note-replace': { type: 'string' },
        'note-replace-file': { type: 'string' },
        'download': { type: 'boolean', default: false },
        'out': { type: 'string' },
        'step': { type: 'string', multiple: true },
        'step-add': { type: 'string', multiple: true },
        'step-check': { type: 'string', multiple: true },
        'step-uncheck': { type: 'string', multiple: true },
        'step-remove': { type: 'string', multiple: true },
        'link': { type: 'string', multiple: true },
        'link-title': { type: 'string', multiple: true },
        'important': { type: 'boolean', default: false },
        'normal': { type: 'boolean', default: false },
        'low': { type: 'boolean', default: false },
        'due': { type: 'string' },
        'remind': { type: 'string', multiple: true },
        'tz': { type: 'string' },
        'repeat': { type: 'string' },
        'repeat-interval': { type: 'string' },
        'repeat-day': { type: 'string' },
        'repeat-days': { type: 'string' },
        'repeat-start': { type: 'string' },
        'repeat-end': { type: 'string' },
        'repeat-count': { type: 'string' },
        'move-to': { type: 'string' },
        'title': { type: 'string' },
        'assign': { type: 'string' },
        'assign-me': { type: 'boolean', default: false },
        'no-assign': { type: 'boolean', default: false },
        'install': { type: 'boolean', default: false },
        'once': { type: 'boolean', default: false },
        'task-id': { type: 'string' },
        'mutation-id': { type: 'string' },
      },
    })

    asJson = Boolean(values.json)
    if (values.personal && values.shared)
      throw new YunleTodoError(400, 'invalid_args', '--personal 与 --shared 不能同时指定')
    if (values.inbox && values.shared)
      throw new YunleTodoError(400, 'invalid_args', '--inbox 与 --shared 不能同时指定')
    if (values.inbox && values.list)
      throw new YunleTodoError(400, 'invalid_args', '--inbox 与 --list 不能同时指定')
    if (values['all-scopes'] && (values.personal || values.shared || values.inbox || values.list))
      throw new YunleTodoError(400, 'invalid_args', '--all-scopes 不能与 --personal / --shared / --inbox / --list 同时指定')
    if (values['my-day'] && values['no-my-day'])
      throw new YunleTodoError(400, 'invalid_args', '--my-day 与 --no-my-day 不能同时指定')
    if (values['my-day-date'] !== undefined && (values['my-day'] || values['no-my-day']))
      throw new YunleTodoError(400, 'invalid_args', '--my-day-date 不能与 --my-day / --no-my-day 同时指定')
    if (values.to !== undefined && values['to-inbox'])
      throw new YunleTodoError(400, 'invalid_args', '--to 与 --to-inbox 不能同时指定')
    const command = positionals[0]
    if (values['all-scopes'] && command !== 'tasks' && command !== 'search')
      throw new YunleTodoError(400, 'invalid_args', '--all-scopes 仅支持用于 tasks 或 search 命令')
    if (values.help || !command || command === 'help') {
      stdout(HELP_TEXT.trimEnd())
      return 0
    }
    const hasScheduleFlags = (values.remind?.length ?? 0) > 0
      || values.tz !== undefined
      || values.repeat !== undefined
      || values['repeat-interval'] !== undefined
      || values['repeat-day'] !== undefined
      || values['repeat-days'] !== undefined
      || values['repeat-start'] !== undefined
      || values['repeat-end'] !== undefined
      || values['repeat-count'] !== undefined
    if (hasScheduleFlags && command !== 'add' && command !== 'update') {
      throw new YunleTodoError(
        400,
        'invalid_args',
        `命令 ${command} 不支持提醒或重复规则参数（仅 add / update 支持）`,
      )
    }
    if (values['move-to'] !== undefined && command !== 'update') {
      throw new YunleTodoError(
        400,
        'invalid_args',
        `命令 ${command} 不支持 --move-to 参数（仅 update 支持）`,
      )
    }
    if (values.due !== undefined && command !== 'add' && command !== 'update') {
      throw new YunleTodoError(
        400,
        'invalid_args',
        `命令 ${command} 不支持 --due 参数（仅 add / update 支持）`,
      )
    }
    if (values.step?.length && command !== 'add' && command !== 'update') {
      throw new YunleTodoError(
        400,
        'invalid_args',
        `命令 ${command} 不支持 --step 参数（仅 add / update 支持）`,
      )
    }
    if (command === 'skill') {
      const skillPath = getBundledSkillPath()
      const content = readFileSync(skillPath, 'utf8')
      if (!values.install) {
        if (asJson)
          stdout(JSON.stringify({ path: skillPath, content }, null, 2))
        else
          stdout(content.trimEnd())
        return 0
      }
      const targetDir = join(env.HOME || homedir(), '.agents', 'skills', 'ylf-todo')
      const targetPath = join(targetDir, 'SKILL.md')
      if (existsSync(targetPath) && !values.force) {
        const existing = readFileSync(targetPath, 'utf8')
        if (existing !== content) {
          throw new YunleTodoError(
            409,
            'skill_already_exists',
            `检测到已有自定义 Skill: ${targetPath}。为避免覆盖本地改动，已中止安装；如确认覆盖请附加 --force。`,
          )
        }
        emit({ installed: true, unchanged: true, path: targetPath }, `Skill 已是最新: ${targetPath}`)
        return 0
      }
      mkdirSync(targetDir, { recursive: true })
      writeFileSync(targetPath, content, 'utf8')
      emit({ installed: true, unchanged: false, path: targetPath }, `已安装 Skill 到: ${targetPath}`)
      return 0
    }

    const authConfig = resolveAuthConfig({
      authOrigin: values['auth-origin'],
      apiOrigin: values['api-origin'],
      clientId: values['client-id'],
      redirectUri: values['redirect-uri'],
    }, env)
    const store = options.store ?? createDefaultCredentialStore(env)
    const bindingStore = options.bindingStore ?? new BindingStore({ env })
    const personalSyncCache = new PersonalSyncCacheStore({ env })

    if (command === 'login') {
      const session = await loginWithPkce({
        config: authConfig,
        store,
        env,
        force: Boolean(values.force),
        open: !values['no-open'],
        fetchImpl: options.fetchImpl,
        onAuthorizeUrl: (url) => {
          stderr(`请在浏览器中打开以下地址完成授权:\n${url}`)
        },
      })
      emit(
        {
          loggedIn: true,
          uid: session.uid,
          authOrigin: session.authOrigin,
          apiOrigin: session.apiOrigin,
          clientId: session.clientId,
          expiresAt: new Date(session.expiresAt).toISOString(),
        },
        `登录成功！UID: ${session.uid}\nAPI: ${session.apiOrigin}`,
      )
      return 0
    }

    if (command === 'logout') {
      const profileKey = buildProfileKey(authConfig.authOrigin, authConfig.apiOrigin, authConfig.clientId)
      await clearSession({ config: authConfig, store, env })
      await personalSyncCache.delete(profileKey)
      emit({ loggedOut: true, apiOrigin: authConfig.apiOrigin, clientId: authConfig.clientId }, '已退出当前环境登录态。')
      return 0
    }

    if (command === 'whoami') {
      const session = await ensureValidSession({
        config: authConfig,
        store,
        env,
        fetchImpl: options.fetchImpl,
      })
      emit(
        {
          uid: session.uid,
          authOrigin: session.authOrigin,
          apiOrigin: session.apiOrigin,
          clientId: session.clientId,
          scope: session.scope,
          expiresAt: new Date(session.expiresAt).toISOString(),
        },
        `UID: ${session.uid}\nAuth: ${session.authOrigin}\nAPI: ${session.apiOrigin}\nClient: ${session.clientId}\nScopes: ${session.scope}`,
      )
      return 0
    }

    if (command === 'watch') {
      const client = createClientForAuth(authConfig, store, env, options.fetchImpl)
      const controller = new AbortController()
      const onSignal = () => controller.abort()
      process.once('SIGINT', onSignal)
      process.once('SIGTERM', onSignal)
      let backoffMs = 1000
      let emittedOnce = false
      const fatalCodes = new Set([
        'subject_mismatch',
        'origin_mismatch',
        'not_logged_in',
        'reauth_required',
      ])
      try {
        while (!controller.signal.aborted) {
          try {
            await client.watchEvents({
              signal: controller.signal,
              onEvent: (event) => {
                if (event.type === 'connected')
                  backoffMs = 1000
                if (asJson) {
                  stdout(JSON.stringify(event))
                }
                else {
                  stdout(`${event.timestamp ?? new Date().toISOString()} [${event.type}]${event.reason
                    ? ` (${event.reason})`
                    : ''}`)
                }
                if (values.once) {
                  emittedOnce = true
                  controller.abort()
                }
              },
            })
          }
          catch (error) {
            if (controller.signal.aborted)
              break
            if (
              error instanceof YunleTodoError
              && (error.status === 401 || error.status === 403 || fatalCodes.has(error.code))
            ) {
              throw error
            }
            stderr(`事件流已断开，${Math.round(backoffMs / 1000)} 秒后重连: ${error instanceof Error
              ? error.message
              : String(error)}`)
          }
          if (controller.signal.aborted || emittedOnce)
            break
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, backoffMs)
            const abortHandler = () => {
              clearTimeout(timer)
              resolve()
            }
            controller.signal.addEventListener('abort', abortHandler, { once: true })
          })
          backoffMs = Math.min(backoffMs * 2, 30_000)
        }
      }
      finally {
        process.off('SIGINT', onSignal)
        process.off('SIGTERM', onSignal)
      }
      return 0
    }

    if (command === 'lists') {
      const client = createClientForAuth(authConfig, store, env, options.fetchImpl, undefined, personalSyncCache)
      if (values.shared) {
        const { lists, uid } = await client.listSharedLists()
        const text = lists.length === 0
          ? '暂无可访问的共享项目清单。'
          : lists.map((list: SharedListSummary) => `${list.id}  ${list.title}  (未完成 ${list.activeTaskCount} / 已完成 ${list.completedTaskCount} / 成员 ${list.memberCount})`).join('\n')
        emit({ uid, lists }, text)
        return 0
      }
      if (values.personal) {
        const { snapshot, uid } = await client.getPersonalSnapshot()
        const lines = [
          `inbox  收件箱  (未完成 ${snapshot.inbox.activeTaskCount} / 已完成 ${snapshot.inbox.completedTaskCount})`,
          ...snapshot.listSummaries.map((list: PersonalListSummary) => `${list.id}  ${list.title}  (未完成 ${list.activeTaskCount} / 已完成 ${list.completedTaskCount})`),
        ]
        emit({ uid, personalLists: snapshot.listSummaries, inbox: snapshot.inbox }, lines.join('\n'))
        return 0
      }

      const [sharedRes, personalRes] = await Promise.all([
        client.listSharedLists().catch((error) => {
          if (isSharedListsUnavailableError(error))
            return { lists: [] as SharedListSummary[], uid: undefined as string | undefined }
          throw error
        }),
        client.getPersonalSnapshot(),
      ])
      const uid = personalRes.uid || sharedRes.uid || ''
      const sharedLists = sharedRes.lists
      const { listSummaries: personalLists, inbox } = personalRes.snapshot
      const sections: string[] = [
        '共享清单:',
        ...(sharedLists.length === 0
          ? ['  (暂无可访问的共享清单)']
          : sharedLists.map((list: SharedListSummary) => `  ${list.id}  ${list.title}  (未完成 ${list.activeTaskCount} / 已完成 ${list.completedTaskCount} / 成员 ${list.memberCount})`)),
        '',
        '个人清单:',
        `  inbox  收件箱  (未完成 ${inbox.activeTaskCount} / 已完成 ${inbox.completedTaskCount})`,
        ...personalLists.map((list: PersonalListSummary) => `  ${list.id}  ${list.title}  (未完成 ${list.activeTaskCount} / 已完成 ${list.completedTaskCount})`),
      ]
      emit({
        uid,
        lists: sharedLists,
        personalLists,
        inbox,
      }, sections.join('\n'))
      return 0
    }

    if (command === 'list') {
      const subCommand = positionals[1]
      const client = createClientForAuth(authConfig, store, env, options.fetchImpl, undefined, personalSyncCache)

      if (subCommand === 'create' || subCommand === 'add' || subCommand === 'new') {
        const title = positionals.slice(2).join(' ').trim()
        if (!title)
          throw new YunleTodoError(400, 'invalid_title', '用法: ylf-todo list create <title> [--personal | --shared] [--list-id <uuid>] [--mutation-id <uuid>]')
        if (values.shared) {
          const result = await client.createSharedList(title, {
            ...(values['list-id']
              ? { listId: values['list-id'] }
              : {}),
          })
          emit({ scope: 'shared', list: result.list }, `已创建共享清单: ${result.list.title} (${result.list.id})`)
          return 0
        }
        const result = await client.createPersonalList(title, {
          ...(values['list-id']
            ? { listId: values['list-id'] }
            : {}),
          ...(values['mutation-id']
            ? { mutationId: values['mutation-id'] }
            : {}),
        })
        const createdTitle = result.record.value?.title ?? title
        emit({ scope: 'personal', record: result.record }, `已创建个人清单: ${createdTitle} (${result.record.id})`)
        return 0
      }

      if (subCommand === 'rename') {
        const rawListId = positionals[2]
        const newTitle = positionals.slice(3).join(' ').trim()
        if (!rawListId || !newTitle)
          throw new YunleTodoError(400, 'invalid_args', '用法: ylf-todo list rename <id> <newTitle> [--personal | --shared]')

        if (values.shared) {
          const listId = assertUuid(rawListId, 'listId')
          const result = await client.updateSharedList(listId, { title: newTitle })
          emit({ scope: 'shared', list: result.list }, `已重命名共享清单: ${result.list.title} (${result.list.id})`)
          return 0
        }
        if (values.personal) {
          const result = await client.updatePersonalList(rawListId, { title: newTitle })
          emit({ scope: 'personal', record: result.record }, `已重命名个人清单: ${result.record.value?.title ?? newTitle} (${result.record.id})`)
          return 0
        }

        // Auto-detect scope: reject cross-scope UUID ambiguity instead of silently preferring shared.
        const { snapshot } = await client.getPersonalSnapshot()
        if (isValidUuid(rawListId)) {
          const canonicalId = rawListId.trim().toLowerCase()
          const sharedRes = await client.listSharedLists().catch((error) => {
            if (isSharedListsUnavailableError(error))
              return { lists: [] as SharedListSummary[] }
            throw error
          })
          const matchedShared = sharedRes.lists.some(l => l.id === canonicalId)
          const matchedPersonal = snapshot.lists.some(l => l.id === canonicalId)
          if (matchedShared && matchedPersonal) {
            throw new YunleTodoError(
              409,
              'ambiguous_list_id',
              `ID ${canonicalId} 同时存在于个人清单与共享清单，请显式指定 --personal 或 --shared`,
            )
          }
          if (matchedShared) {
            const result = await client.updateSharedList(canonicalId, { title: newTitle })
            emit({ scope: 'shared', list: result.list }, `已重命名共享清单: ${result.list.title} (${result.list.id})`)
            return 0
          }
        }
        const result = await client.updatePersonalList(rawListId, { title: newTitle }, { baseSnapshot: snapshot })
        emit({ scope: 'personal', record: result.record }, `已重命名个人清单: ${result.record.value?.title ?? newTitle} (${result.record.id})`)
        return 0
      }

      if (subCommand === 'delete' || subCommand === 'rm') {
        const rawListId = positionals[2]
        if (!rawListId)
          throw new YunleTodoError(400, 'invalid_id', '用法: ylf-todo list delete <id> [--personal | --shared]')

        if (values.shared) {
          const listId = assertUuid(rawListId, 'listId')
          const result = await client.deleteSharedList(listId)
          emit({ scope: 'shared', ok: result.ok, listId }, `已解散共享清单: ${listId}`)
          return 0
        }
        if (values.personal) {
          const result = await client.deletePersonalList(rawListId, {
            ...(values['mutation-id']
              ? { mutationId: values['mutation-id'] }
              : {}),
          })
          const title = result.deletedList.value?.title ?? result.deletedList.id
          emit({ scope: 'personal', record: result.record, deletedList: result.deletedList }, `已删除个人清单: ${title} (${result.deletedList.id})`)
          return 0
        }

        const { snapshot } = await client.getPersonalSnapshot()
        if (isValidUuid(rawListId)) {
          const canonicalId = rawListId.trim().toLowerCase()
          const sharedRes = await client.listSharedLists().catch((error) => {
            if (isSharedListsUnavailableError(error))
              return { lists: [] as SharedListSummary[] }
            throw error
          })
          const matchedShared = sharedRes.lists.some(l => l.id === canonicalId)
          const matchedPersonal = snapshot.lists.some(l => l.id === canonicalId)
          if (matchedShared && matchedPersonal) {
            throw new YunleTodoError(
              409,
              'ambiguous_list_id',
              `ID ${canonicalId} 同时存在于个人清单与共享清单，请显式指定 --personal 或 --shared`,
            )
          }
          if (matchedShared) {
            const result = await client.deleteSharedList(canonicalId)
            emit({ scope: 'shared', ok: result.ok, listId: canonicalId }, `已解散共享清单: ${canonicalId}`)
            return 0
          }
        }
        const result = await client.deletePersonalList(rawListId, {
          baseSnapshot: snapshot,
          ...(values['mutation-id']
            ? { mutationId: values['mutation-id'] }
            : {}),
        })
        const title = result.deletedList.value?.title ?? result.deletedList.id
        emit({ scope: 'personal', record: result.record, deletedList: result.deletedList }, `已删除个人清单: ${title} (${result.deletedList.id})`)
        return 0
      }

      if (subCommand === 'share') {
        const rawListId = positionals[2]
        if (!rawListId)
          throw new YunleTodoError(400, 'invalid_id', '用法: ylf-todo list share <personalListId> [--preview] [--title <title>] [--include-completed] [--list-id <uuid>]')
        const { snapshot } = await client.getPersonalSnapshot()
        const sourceList = findPersonalListByIdOrPrefix(snapshot, rawListId)
        const sourceTitle = sourceList.value?.title ?? ''
        const targetTitle = values.title?.trim() || buildSharedCopyTitle(sourceTitle)
        const sourceTasks = snapshot.tasks.filter(t => t.value?.listId === sourceList.id)
        const targetListId = values['list-id']
          ? assertUuid(values['list-id'], 'listId')
          : randomUUID()
        const projection = projectPersonalTasksForSharedCopy(sourceTasks, {
          includeCompleted: Boolean(values['include-completed']),
          copySeed: targetListId,
        })
        const omittedLines = formatCopyOmittedLines(projection.omittedSummary, projection.truncatedCount)

        if (values.preview) {
          const textLines = [
            `预览复制个人清单「${sourceTitle}」-> 共享清单「${targetTitle}」`,
            `预计带入: ${projection.projectedTasks.length} 项（原个人清单将完整保留，不会自动签发邀请）`,
            ...omittedLines.map(line => `· ${line}`),
          ]
          emit({
            preview: true,
            sourceListId: sourceList.id,
            sourceTitle,
            targetTitle,
            targetListId: values['list-id']
              ? targetListId
              : null,
            includedCount: projection.projectedTasks.length,
            truncatedCount: projection.truncatedCount,
            omittedSummary: projection.omittedSummary,
            sourcePreserved: true,
          }, textLines.join('\n'))
          return 0
        }

        const created = await client.createSharedList(targetTitle, { listId: targetListId })
        const succeeded: Array<{ taskId: string, title: string }> = []
        const failed: Array<{ taskId: string, mutationId: string, title: string, error: string, code: string }> = []
        for (const item of projection.projectedTasks) {
          try {
            await client.mutateSharedTask(created.list.id, {
              mutationId: item.mutationId,
              taskId: item.taskId,
              membershipInstanceId: created.list.membershipInstanceId,
              expectedVersion: 0,
              value: item.value,
            })
            succeeded.push({ taskId: item.taskId, title: item.value.title })
          }
          catch (error) {
            const code = error instanceof YunleTodoError
              ? error.code
              : 'unknown_error'
            const message = error instanceof Error
              ? error.message
              : String(error)
            failed.push({
              taskId: item.taskId,
              mutationId: item.mutationId,
              title: item.value.title,
              error: message,
              code,
            })
          }
        }
        const statusLines = [
          `已创建共享清单: ${created.list.title} (${created.list.id})`,
          `原个人清单已完整保留: ${sourceTitle} (${sourceList.id})`,
          `任务复制进度: 成功 ${succeeded.length}/${projection.projectedTasks.length} 项${failed.length > 0
            ? `，失败 ${failed.length} 项`
            : ''}`,
          ...omittedLines.map(line => `· ${line}`),
          ...failed.map(f => `× 失败 [${f.code}] ${f.title}: ${f.error}`),
          `如需邀请协作者，请显式运行: ylf-todo invite create ${created.list.id}`,
        ]
        emit({
          scope: 'shared',
          list: created.list,
          sourceListId: sourceList.id,
          sourcePreserved: true,
          succeededCount: succeeded.length,
          failedCount: failed.length,
          succeeded,
          failed,
          truncatedCount: projection.truncatedCount,
          omittedSummary: projection.omittedSummary,
        }, statusLines.join('\n'))
        return failed.length > 0
          ? 1
          : 0
      }

      throw new YunleTodoError(400, 'invalid_args', '用法: ylf-todo list create|rename|delete|share [...]')
    }

    if (command === 'invite') {
      const subCommand = positionals[1]
      const session = await ensureValidSession({
        config: authConfig,
        store,
        env,
        fetchImpl: options.fetchImpl,
      })
      const client = createClientForAuth(authConfig, store, env, options.fetchImpl, session.uid)
      const isInviteWrite = subCommand === 'create' || subCommand === 'revoke' || subCommand === 'rm'

      const resolveSharedListForInvite = async (explicitId?: string): Promise<string> => {
        if (explicitId)
          return assertUuid(explicitId, 'sharedListId')
        const resolved = await resolveBindingForCommand({
          cwd,
          bindingStore,
          flagListId: values.list,
          apiOrigin: authConfig.apiOrigin,
          uid: session.uid,
          write: isInviteWrite,
          trustRepo: Boolean(values['trust-repo']),
        })
        if (resolved.scope === 'personal') {
          throw new YunleTodoError(
            400,
            'binding_scope_mismatch',
            '当前目录绑定的是个人清单，不能管理共享邀请。请显式传入共享清单 ID。',
          )
        }
        return resolved.sharedListId
      }

      if (subCommand === 'list') {
        const listId = await resolveSharedListForInvite(positionals[2])
        const result = await client.listSharedInvites(listId)
        const text = result.invites.length === 0
          ? '当前无有效邀请链接。'
          : result.invites.map(inv => `${inv.id}  已用 ${inv.useCount}/${inv.maxUses}  过期 ${inv.expiresAt}`).join('\n')
        emit({ listId, invites: result.invites }, text)
        return 0
      }

      if (subCommand === 'create') {
        const listId = await resolveSharedListForInvite(positionals[2])
        const expiresInHours = parsePositiveIntFlag(values['expires-hours'], '--expires-hours', 1, 720)
        const maxUses = parsePositiveIntFlag(values['max-uses'], '--max-uses', 1, 50)
        const result = await client.createSharedInvite(listId, {
          ...(expiresInHours !== undefined
            ? { expiresInHours }
            : {}),
          ...(maxUses !== undefined
            ? { maxUses }
            : {}),
        })
        const joinUrl = buildJoinUrl(authConfig.apiOrigin, result.token)
        emit(
          {
            listId,
            invite: result.invite,
            token: result.token,
            joinUrl,
          },
          `已生成邀请链接（仅显示一次，请妥善发送）:\n${joinUrl}\n邀请 ID: ${result.invite.id}  可用次数: ${result.invite.maxUses}  过期: ${result.invite.expiresAt}`,
        )
        return 0
      }

      if (subCommand === 'revoke' || subCommand === 'rm') {
        const hasTwoArgs = Boolean(positionals[2] && positionals[3])
        const listId = await resolveSharedListForInvite(hasTwoArgs
          ? positionals[2]
          : undefined)
        const rawInviteId = hasTwoArgs
          ? positionals[3]
          : positionals[2]
        if (!rawInviteId)
          throw new YunleTodoError(400, 'invalid_id', '用法: ylf-todo invite revoke [sharedListId] <inviteId>')
        const inviteId = assertUuid(rawInviteId, 'inviteId')
        const result = await client.revokeSharedInvite(listId, inviteId)
        emit({ listId, inviteId, ok: result.ok }, `已撤销邀请链接: ${inviteId}`)
        return 0
      }

      throw new YunleTodoError(400, 'invalid_args', '用法: ylf-todo invite list|create|revoke [...]')
    }

    if (command === 'bind') {
      const tag = values.tag?.[0]
        ? normalizeTag(values.tag[0])
        : undefined
      const gitRemote = values['no-git-remote']
        ? null
        : detectGitRemote(cwd)

      if (values.inbox) {
        if (values.repo)
          throw new YunleTodoError(400, 'invalid_args', '个人清单绑定不支持 --repo（.yunle-todo.json 仅用于共享清单）')
        const session = await ensureValidSession({
          config: authConfig,
          store,
          env,
          fetchImpl: options.fetchImpl,
        })
        const canonicalDir = await bindingStore.set(cwd, {
          scope: 'personal',
          personalListTitle: '收件箱',
          ...(tag
            ? { tag }
            : {}),
          ...(gitRemote
            ? { gitRemote }
            : {}),
          apiOrigin: authConfig.apiOrigin,
          authOrigin: authConfig.authOrigin,
          expectedUid: session.uid,
          updatedAt: new Date().toISOString(),
        })
        emit(
          {
            scope: 'personal',
            directory: canonicalDir,
            personalListId: null,
            personalListTitle: '收件箱',
            inbox: true,
            tag: tag ?? null,
            gitRemote: gitRemote ?? null,
            repoFilePath: null,
          },
          `已绑定目录 ${canonicalDir} -> 个人收件箱${tag
            ? ` #${tag}`
            : ''}${gitRemote
            ? `\n已记录 Git remote: ${gitRemote}`
            : ''}`,
        )
        return 0
      }

      const rawListId = positionals[1] ?? values.list
      if (!rawListId)
        throw new YunleTodoError(400, 'invalid_id', '请指定要绑定的清单 ID：ylf-todo bind <listId> [--tag <tag>] [--shared | --personal] 或 ylf-todo bind --inbox')

      const client = createClientForAuth(authConfig, store, env, options.fetchImpl, undefined, personalSyncCache)

      if (values.personal) {
        if (values.repo)
          throw new YunleTodoError(400, 'invalid_args', '个人清单绑定不支持 --repo（.yunle-todo.json 仅用于共享清单）')
        const { snapshot, uid } = await client.getPersonalSnapshot()
        const matched = findPersonalListByIdOrPrefix(snapshot, rawListId)
        const listTitle = matched.value?.title ?? ''
        const canonicalDir = await bindingStore.set(cwd, {
          scope: 'personal',
          personalListId: matched.id,
          personalListTitle: listTitle,
          ...(tag
            ? { tag }
            : {}),
          ...(gitRemote
            ? { gitRemote }
            : {}),
          apiOrigin: authConfig.apiOrigin,
          authOrigin: authConfig.authOrigin,
          expectedUid: uid,
          updatedAt: new Date().toISOString(),
        })
        emit(
          {
            scope: 'personal',
            directory: canonicalDir,
            personalListId: matched.id,
            personalListTitle: listTitle,
            tag: tag ?? null,
            gitRemote: gitRemote ?? null,
            repoFilePath: null,
          },
          `已绑定目录 ${canonicalDir} -> ${listTitle} (个人清单 ${matched.id})${tag
            ? ` #${tag}`
            : ''}${gitRemote
            ? `\n已记录 Git remote: ${gitRemote}`
            : ''}`,
        )
        return 0
      }

      // Shared explicitly, or auto-detect (reject cross-scope UUID ambiguity).
      const canTryShared = values.shared || isValidUuid(rawListId)
      if (canTryShared) {
        const listId = assertUuid(rawListId, 'listId')
        const sharedRes = await client.listSharedLists().catch((error) => {
          if (!values.shared && isSharedListsUnavailableError(error))
            return { lists: [] as SharedListSummary[], uid: undefined as string | undefined }
          throw error
        })
        const matched = sharedRes.lists.find(l => l.id === listId)
        if (matched) {
          if (!values.shared) {
            const { snapshot: personalCheck } = await client.getPersonalSnapshot()
            if (personalCheck.lists.some(l => l.id === listId)) {
              throw new YunleTodoError(
                409,
                'ambiguous_list_id',
                `ID ${listId} 同时存在于个人清单与共享清单，请显式指定 --personal 或 --shared`,
              )
            }
          }
          const uid = sharedRes.uid!
          const canonicalDir = await bindingStore.set(cwd, {
            sharedListId: matched.id,
            sharedListTitle: matched.title,
            ...(tag
              ? { tag }
              : {}),
            ...(gitRemote
              ? { gitRemote }
              : {}),
            apiOrigin: authConfig.apiOrigin,
            authOrigin: authConfig.authOrigin,
            expectedUid: uid,
            updatedAt: new Date().toISOString(),
          })
          const repoFilePath = values.repo
            ? writeRepoBindingFile(cwd, matched.id, tag)
            : undefined
          emit(
            {
              directory: canonicalDir,
              sharedListId: matched.id,
              sharedListTitle: matched.title,
              tag: tag ?? null,
              gitRemote: gitRemote ?? null,
              repoFilePath: repoFilePath ?? null,
            },
            `已绑定目录 ${canonicalDir} -> ${matched.title} (${matched.id})${tag
              ? ` #${tag}`
              : ''}${gitRemote
              ? `\n已记录 Git remote: ${gitRemote}`
              : ''}${repoFilePath
              ? `\n已写入仓库建议文件: ${repoFilePath}`
              : ''}`,
          )
          return 0
        }
        if (values.shared)
          throw new YunleTodoError(404, 'list_not_found', `当前账号无法访问共享清单: ${listId}`)
      }

      const { snapshot, uid } = await client.getPersonalSnapshot()
      const matchedPersonal = findPersonalListByIdOrPrefix(snapshot, rawListId)
      if (values.repo)
        throw new YunleTodoError(400, 'invalid_args', '个人清单绑定不支持 --repo（.yunle-todo.json 仅用于共享清单）')
      const listTitle = matchedPersonal.value?.title ?? ''
      const canonicalDir = await bindingStore.set(cwd, {
        scope: 'personal',
        personalListId: matchedPersonal.id,
        personalListTitle: listTitle,
        ...(tag
          ? { tag }
          : {}),
        ...(gitRemote
          ? { gitRemote }
          : {}),
        apiOrigin: authConfig.apiOrigin,
        authOrigin: authConfig.authOrigin,
        expectedUid: uid,
        updatedAt: new Date().toISOString(),
      })
      emit(
        {
          scope: 'personal',
          directory: canonicalDir,
          personalListId: matchedPersonal.id,
          personalListTitle: listTitle,
          tag: tag ?? null,
          gitRemote: gitRemote ?? null,
          repoFilePath: null,
        },
        `已绑定目录 ${canonicalDir} -> ${listTitle} (个人清单 ${matchedPersonal.id})${tag
          ? ` #${tag}`
          : ''}${gitRemote
          ? `\n已记录 Git remote: ${gitRemote}`
          : ''}`,
      )
      return 0
    }

    if (command === 'bindings') {
      const allBindings = await bindingStore.list()
      const profileKey = buildProfileKey(authConfig.authOrigin, authConfig.apiOrigin, authConfig.clientId)
      let currentUid: string | null = null
      try {
        const storedSession = await store.get(profileKey)
        currentUid = storedSession?.uid ?? null
      }
      catch {
        currentUid = null
      }
      let currentBinding: ResolvedBinding | null = null
      let currentBindingError: string | null = null
      try {
        if (currentUid) {
          currentBinding = await resolveBinding({
            cwd,
            bindingStore,
            apiOrigin: authConfig.apiOrigin,
            expectedUid: currentUid,
          })
        }
        else {
          // When logged out or credential lookup failed, never surface another account's local bindings.
          let dir = realpathSync(cwd)
          while (true) {
            const suggestion = readRepoBindingSuggestion(dir)
            if (suggestion) {
              currentBinding = {
                source: 'repo-untrusted',
                directory: dir,
                sharedListId: suggestion.sharedListId,
                tag: suggestion.tag,
              }
              break
            }
            const parent = dirname(dir)
            if (parent === dir)
              break
            dir = parent
          }
        }
      }
      catch (error) {
        if (error instanceof YunleTodoError && (error.code === 'ambiguous_git_remote_binding' || error.code === 'invalid_repo_binding'))
          currentBindingError = error.message
        else
          throw error
      }
      const entries = Object.entries(allBindings)
        .filter(([, binding]) => {
          if (values.all)
            return true
          if (!currentUid)
            return false
          if (binding.apiOrigin !== authConfig.apiOrigin)
            return false
          if (binding.expectedUid !== currentUid)
            return false
          return true
        })
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([directory, binding]) => ({
          directory,
          ...binding,
        }))

      const lines: string[] = []
      if (currentBinding) {
        const currentTarget = currentBinding.scope === 'personal'
          ? (currentBinding.personalListTitle || (currentBinding.personalListId ?? '收件箱'))
          : `${currentBinding.sharedListTitle ?? currentBinding.sharedListId} (${currentBinding.sharedListId})`
        lines.push(`当前目录 (${cwd}): [${currentBinding.source}] ${currentTarget}${currentBinding.tag
          ? ` #${currentBinding.tag}`
          : ''}`)
      }
      else if (currentBindingError) {
        lines.push(`当前目录 (${cwd}): 解析失败 - ${currentBindingError}`)
      }
      else {
        lines.push(`当前目录 (${cwd}): 未绑定`)
      }
      lines.push('')
      lines.push(values.all
        ? `全部本机绑定 (${entries.length}):`
        : !currentUid
            ? '当前未登录，未列出账号专属绑定（如需查看全部环境与历史账号绑定请加 --all）。'
            : `当前环境本机绑定 (${entries.length}):`)
      if (entries.length === 0 && (values.all || currentUid)) {
        lines.push('  (暂无本机绑定)')
      }
      else {
        for (const entry of entries) {
          const scopeLabel = entry.scope === 'personal'
            ? 'personal'
            : 'shared'
          const targetLabel = entry.scope === 'personal'
            ? (entry.personalListTitle || (entry.personalListId ?? '收件箱'))
            : `${entry.sharedListTitle ?? entry.sharedListId} (${entry.sharedListId})`
          const tagLabel = entry.tag
            ? ` #${entry.tag}`
            : ''
          const remoteLabel = entry.gitRemote
            ? ` [${entry.gitRemote}]`
            : ''
          lines.push(`  ${entry.directory} -> (${scopeLabel}) ${targetLabel}${tagLabel}${remoteLabel}`)
        }
      }
      emit({
        cwd,
        apiOrigin: authConfig.apiOrigin,
        currentUid,
        currentBinding,
        ...(currentBindingError
          ? { currentBindingError }
          : {}),
        bindings: entries,
      }, lines.join('\n'))
      return 0
    }

    if (command === 'unbind') {
      const removed = await bindingStore.delete(cwd)
      let repoRemoved = false
      if (values.repo) {
        const repoPath = join(realpathSync(cwd), '.yunle-todo.json')
        if (existsSync(repoPath)) {
          unlinkSync(repoPath)
          repoRemoved = true
        }
      }
      emit(
        { removed, repoRemoved, directory: cwd },
        removed || repoRemoved
          ? `已解除目录绑定: ${cwd}${repoRemoved ? '（已删除 .yunle-todo.json）' : ''}`
          : `当前目录无本地绑定: ${cwd}`,
      )
      return 0
    }

    // All remaining commands require a valid session and resolved target (shared list, personal list, or inbox).
    const session = await ensureValidSession({
      config: authConfig,
      store,
      env,
      fetchImpl: options.fetchImpl,
    })
    const client = createClientForAuth(authConfig, store, env, options.fetchImpl, session.uid, personalSyncCache)
    const flagTag = values.tag?.[0]

    const hasExplicitScopeFlag = Boolean(values.personal || values.shared || values.inbox || values.list)
    if (command === 'brief') {
      assertMaxPositionals(positionals, 1, 'ylf-todo brief [--limit <1-100>]')
      const limit = parsePositiveIntFlag(values.limit, '--limit', 1, 100) ?? 20
      const now = new Date()
      const todayKey = formatLocalDateKey(now)
      const dueSoonEndKey = formatLocalDateKey(addLocalDays(now, 3))
      const recentCutoffMs = now.getTime() - 7 * 86_400_000
      const [data, allBindings] = await Promise.all([
        loadAllScopesData(client),
        bindingStore.list(),
      ])
      const listTitleMap = new Map(data.personalSnapshot.listSummaries.map(l => [l.id, l.title]))
      const activeTasks: UnifiedTaskPresentation[] = []
      for (const task of data.personalSnapshot.tasks) {
        if (task.deletedAt !== null || task.value === null || task.value.status === 'completed')
          continue
        const listTitle = task.value.listId
          ? (listTitleMap.get(task.value.listId) ?? task.value.listId)
          : '收件箱'
        activeTasks.push(toPersonalPresentation(task, listTitle))
      }
      for (const snapshot of data.sharedSnapshots) {
        for (const task of snapshot.tasks) {
          if (task.deletedAt !== null || task.value === null || task.value.status === 'completed')
            continue
          activeTasks.push(toSharedPresentation(task, snapshot.list.id, snapshot.list.title))
        }
      }

      const sortByUpdated = (list: UnifiedTaskPresentation[]) =>
        [...list].sort((a, b) => comparePresentations(a, b, 'updated'))
      const sortByDue = (list: UnifiedTaskPresentation[]) =>
        [...list].sort((a, b) => comparePresentations(a, b, 'due'))
      const sortMyDay = (list: UnifiedTaskPresentation[]) =>
        [...list].sort((a, b) => comparePresentations(a, b, 'importance') || comparePresentations(a, b, 'updated'))

      const inProgressAll = sortByUpdated(activeTasks.filter(t => t.status === 'inProgress'))
      const waitingAll = sortByUpdated(activeTasks.filter(t => t.status === 'waitingOnOthers'))
      const myDayAll = sortMyDay(activeTasks.filter(t => isPersonalTaskInTodayView(t, todayKey)))
      const overdueAll = sortByDue(activeTasks.filter((t) => {
        const k = extractDueDateKey(t.dueDateTime)
        return Boolean(k && k < todayKey)
      }))
      const dueSoonAll = sortByDue(activeTasks.filter((t) => {
        const k = extractDueDateKey(t.dueDateTime)
        return Boolean(k && k >= todayKey && k <= dueSoonEndKey)
      }))
      const recentAll = sortByUpdated(activeTasks.filter((t) => {
        if (!t.updatedAt)
          return false
        const ms = Date.parse(t.updatedAt)
        return !Number.isNaN(ms) && ms >= recentCutoffMs
      }))

      const bindings = Object.entries(allBindings)
        .filter(([, b]) => b.apiOrigin === authConfig.apiOrigin && b.expectedUid === session.uid)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([directory, b]) => ({
          directory,
          scope: b.scope === 'personal'
            ? 'personal'
            : 'shared',
          listId: b.scope === 'personal'
            ? (b.personalListId ?? null)
            : b.sharedListId,
          listTitle: b.scope === 'personal'
            ? (b.personalListTitle ?? '收件箱')
            : (b.sharedListTitle ?? b.sharedListId),
          ...(b.tag
            ? { tag: b.tag }
            : {}),
        }))

      const counts = {
        activeTotal: activeTasks.length,
        inProgress: inProgressAll.length,
        waitingOnOthers: waitingAll.length,
        myDay: myDayAll.length,
        overdue: overdueAll.length,
        dueSoon: dueSoonAll.length,
        recentUpdates: recentAll.length,
      }
      const buckets = {
        inProgress: inProgressAll.slice(0, limit).map(toCompactTaskItem),
        waitingOnOthers: waitingAll.slice(0, limit).map(toCompactTaskItem),
        myDay: myDayAll.slice(0, limit).map(toCompactTaskItem),
        overdue: overdueAll.slice(0, limit).map(toCompactTaskItem),
        dueSoon: dueSoonAll.slice(0, limit).map(toCompactTaskItem),
        recentUpdates: recentAll.slice(0, limit).map(toCompactTaskItem),
      }
      const sections: Array<[string, UnifiedTaskPresentation[], number]> = [
        [
          '进行中',
          inProgressAll.slice(0, limit),
          counts.inProgress,
        ],
        [
          '待验收',
          waitingAll.slice(0, limit),
          counts.waitingOnOthers,
        ],
        [
          '我的一天',
          myDayAll.slice(0, limit),
          counts.myDay,
        ],
        [
          '已逾期',
          overdueAll.slice(0, limit),
          counts.overdue,
        ],
        [
          '3日内到期',
          dueSoonAll.slice(0, limit),
          counts.dueSoon,
        ],
        [
          '近7日更新',
          recentAll.slice(0, limit),
          counts.recentUpdates,
        ],
      ]
      const lines = [
        `云待办巡检简报 (${todayKey}) · 活跃 ${counts.activeTotal} 项${data.sharedUnavailable
          ? '（部分或全部共享清单暂不可用）'
          : ''}`,
      ]
      for (const [label, items, total] of sections) {
        lines.push(`\n${label} (${total}${total > items.length
          ? `，显示前 ${items.length}`
          : ''}):`)
        if (items.length === 0) {
          lines.push('  (无)')
        }
        else {
          lines.push(...items.map(t => `  [${t.scope === 'shared'
            ? '共享'
            : '个人'}] ${formatUnifiedTaskSummary(t, { showListLabel: true })}`))
        }
      }
      emit({
        generatedAt: now.toISOString(),
        todayKey,
        limit,
        ...(data.sharedUnavailable
          ? { sharedUnavailable: true }
          : {}),
        counts,
        bindings,
        buckets,
      }, lines.join('\n'))
      return 0
    }

    if (command === 'search' || (command === 'tasks' && values['all-scopes'])) {
      const searchQuery = command === 'search'
        ? positionals.slice(1).join(' ').trim()
        : values.search
      if (command === 'search' && !searchQuery)
        throw new YunleTodoError(400, 'invalid_args', '用法: ylf-todo search <query> [...]')
      const hasPinnedListTarget = Boolean(values.list || values.inbox)
      const runAggregated = Boolean(values['all-scopes']) || (command === 'search' && !hasPinnedListTarget)
      if (runAggregated) {
        const scopeMode: 'all' | 'personal' | 'shared' = values['all-scopes']
          ? 'all'
          : values.personal
            ? 'personal'
            : values.shared
              ? 'shared'
              : 'all'
        const filter = buildQueryFilterFromFlags(values, session.uid, searchQuery)
        const result = await queryAllScopesTasks(client, filter, {
          tag: flagTag,
          scopeMode,
        })
        const text = result.tasks.length === 0
          ? `${result.header}\n(无匹配待办)`
          : `${result.header}\n${result.tasks.map(t => `[${t.scope === 'shared'
            ? '共享'
            : '个人'}] ${formatUnifiedTaskSummary(t, { showListLabel: true })}`).join('\n')}`
        const outTasks = values.compact
          ? result.compactTasks
          : result.tasks
        emit({
          scope: scopeMode,
          ...(flagTag
            ? {
                tag: normalizeTag(flagTag),
              }
            : {}),
          ...(filter.search
            ? { query: filter.search }
            : {}),
          ...(result.sharedUnavailable
            ? { sharedUnavailable: true }
            : {}),
          totalCount: result.totalCount,
          returnedCount: outTasks.length,
          truncated: result.truncated,
          tasks: outTasks,
        }, text)
        return 0
      }
    }

    if (command === 'show' && !hasExplicitScopeFlag) {
      assertMaxPositionals(positionals, 2, 'ylf-todo show <id>')
      const idOrPrefix = positionals[1]
      if (!idOrPrefix)
        throw new YunleTodoError(400, 'invalid_id', '用法: ylf-todo show <id>')
      const existingBinding = await resolveBinding({
        cwd,
        bindingStore,
        flagTag,
        apiOrigin: authConfig.apiOrigin,
        expectedUid: session.uid,
      })
      if (!existingBinding) {
        const data = await loadAllScopesData(client)
        const matches = findCrossScopeTasksByIdOrPrefix(data, idOrPrefix)
        if (matches.length > 1)
          throwAmbiguousCrossScopeError(idOrPrefix, matches)
        if (data.sharedUnavailable) {
          throw new YunleTodoError(
            503,
            'shared_lists_unavailable',
            `部分或全部共享清单暂不可用，无法确认 "${idOrPrefix}" 在跨范围内的唯一性；请稍后重试或显式指定 --personal --list <id> / --inbox / --list <id>`,
          )
        }
        if (matches.length === 0)
          throw new YunleTodoError(404, 'task_not_found', `未找到匹配 "${idOrPrefix}" 的待办`)
        const matched = matches[0]
        if (matched.scope === 'personal') {
          emit({ scope: 'personal', task: matched.personalTask }, formatUnifiedTaskDetail(matched.presentation))
          return 0
        }
        emit({ list: matched.sharedSnapshot!.list, task: matched.sharedTask }, formatUnifiedTaskDetail(matched.presentation))
        return 0
      }
    }

    if (command === 'attachments') {
      assertMaxPositionals(positionals, 3, 'ylf-todo attachments <taskId> [attachmentIdOrIndex] [--download] [--out <dir>] [--force]')
      const idOrPrefix = positionals[1]
      const selector = positionals[2]
      if (!idOrPrefix)
        throw new YunleTodoError(400, 'invalid_id', '用法: ylf-todo attachments <taskId> [attachmentIdOrIndex] [--download] [--out <dir>] [--force]')
      if (values.shared)
        throw new YunleTodoError(400, 'unsupported_for_shared', '共享待办不支持附件，仅支持个人待办附件查看与下载')

      let task: PersonalTaskRecord | null = null
      let taskTitle = ''
      if (values.inbox || values.personal || values.list) {
        const resolvedPersonal = await client.getPersonalSnapshot()
        let scoped = resolvedPersonal.snapshot.tasks.filter(t => t.deletedAt === null && t.value !== null)
        if (values.inbox) {
          scoped = scoped.filter(t => !t.value?.listId)
        }
        else if (values.list) {
          const list = findPersonalListByIdOrPrefix(resolvedPersonal.snapshot, values.list)
          scoped = scoped.filter(t => t.value?.listId === list.id)
        }
        task = findPersonalTaskByIdOrPrefix(scoped, idOrPrefix)
        taskTitle = task.value?.title ?? ''
      }
      else {
        const binding = await resolveBindingForCommand({
          cwd,
          bindingStore,
          flagTag,
          apiOrigin: authConfig.apiOrigin,
          uid: session.uid,
          write: false,
          trustRepo: Boolean(values['trust-repo']),
        }).catch((error) => {
          if (error instanceof YunleTodoError && error.code === 'binding_required')
            return null
          throw error
        })
        if (binding && binding.scope !== 'personal')
          throw new YunleTodoError(400, 'unsupported_for_shared', '共享待办不支持附件，仅支持个人待办附件查看与下载')
        if (binding && binding.scope === 'personal') {
          const { snapshot } = await client.getPersonalSnapshot()
          const scoped = snapshot.tasks.filter((t) => {
            if (t.deletedAt !== null || t.value === null)
              return false
            return binding.personalListId
              ? t.value.listId === binding.personalListId
              : !t.value.listId
          })
          task = findPersonalTaskByIdOrPrefix(scoped, idOrPrefix)
          taskTitle = task.value?.title ?? ''
        }
        else {
          const data = await loadAllScopesData(client)
          const matches = findCrossScopeTasksByIdOrPrefix(data, idOrPrefix)
          if (matches.length > 1)
            throwAmbiguousCrossScopeError(idOrPrefix, matches)
          if (data.sharedUnavailable) {
            throw new YunleTodoError(
              503,
              'shared_lists_unavailable',
              `部分或全部共享清单暂不可用，无法确认 "${idOrPrefix}" 在跨范围内的唯一性；请稍后重试或显式指定 --personal / --inbox`,
            )
          }
          if (matches.length === 0)
            throw new YunleTodoError(404, 'task_not_found', `未找到匹配 "${idOrPrefix}" 的待办`)
          if (matches[0].scope !== 'personal' || !matches[0].personalTask)
            throw new YunleTodoError(400, 'unsupported_for_shared', '共享待办不支持附件，仅支持个人待办附件查看与下载')
          task = matches[0].personalTask
          taskTitle = matches[0].title
        }
      }

      const entries = parsePersonalTaskAttachmentEntries(task.value?.attachments)
      let selectedEntries = entries.map((entry, idx) => ({ ...entry, index: idx + 1 }))
      if (selector) {
        const trimmedSel = selector.trim()
        const exact = selectedEntries.filter(e => e.id === trimmedSel)
        if (exact.length === 1) {
          selectedEntries = exact
        }
        else if (exact.length > 1) {
          throw new YunleTodoError(409, 'ambiguous_attachment_id', `附件 ID "${trimmedSel}" 存在重复项，请使用 1 开始的序号`)
        }
        else if (/^[1-9]\d*$/.test(trimmedSel)) {
          const idx = Number(trimmedSel) - 1
          if (idx < 0 || idx >= selectedEntries.length)
            throw new YunleTodoError(404, 'attachment_not_found', `附件序号超出范围 (1-${selectedEntries.length}): ${trimmedSel}`)
          selectedEntries = [selectedEntries[idx]]
        }
        else {
          const lower = trimmedSel.toLowerCase()
          const prefixHits = selectedEntries.filter(e => e.id.toLowerCase().startsWith(lower))
          if (prefixHits.length === 0)
            throw new YunleTodoError(404, 'attachment_not_found', `未找到匹配 "${trimmedSel}" 的附件`)
          if (prefixHits.length > 1)
            throw new YunleTodoError(409, 'ambiguous_attachment_id', `附件前缀 "${trimmedSel}" 匹配到多项，请提供完整 ID 或序号`)
          selectedEntries = prefixHits
        }
      }

      if (!values.download) {
        const list = selectedEntries.map(e => e.meta
          ? e.meta
          : { id: e.id, invalidMetadata: true as const })
        const lines = [
          `附件列表: ${taskTitle} (${task.id}) · ${selectedEntries.length} 项`,
        ]
        if (selectedEntries.length === 0) {
          lines.push('  (无附件)')
        }
        else {
          for (const entry of selectedEntries) {
            if (!entry.meta) {
              lines.push(`  ${entry.index}. [元数据不完整] [${entry.id}]`)
              continue
            }
            const att = entry.meta
            const dims = att.width && att.height
              ? `, ${att.width}x${att.height}`
              : ''
            lines.push(`  ${entry.index}. ${att.name} (${att.contentType}, ${att.size} B${dims}) [${att.id}]`)
          }
        }
        emit({
          scope: 'personal',
          taskId: task.id,
          title: taskTitle,
          attachments: list,
        }, lines.join('\n'))
        return 0
      }

      if (selectedEntries.length === 0) {
        emit({
          scope: 'personal',
          taskId: task.id,
          outDir: null,
          downloaded: [],
        }, `任务无附件: ${taskTitle} (${task.id})`)
        return 0
      }

      for (const entry of selectedEntries) {
        if (!entry.meta)
          throw new YunleTodoError(422, 'invalid_attachment_metadata', `附件 ${entry.id} 元数据不完整（缺少合法 sha256、size 或类型）`)
      }

      const uidHash = createHash('sha256').update(session.uid).digest('hex').slice(0, 12)
      const outDir = values.out?.trim()
        ? resolve(cwd, values.out.trim())
        : join(tmpdir(), `ylf-todo-attachments-${uidHash}`)
      if (values.out?.trim()) {
        if (!existsSync(outDir))
          mkdirSync(outDir, { recursive: true })
      }
      else {
        ensurePrivateTempDir(outDir)
      }

      const downloaded: Array<{
        id: string
        name: string
        savedPath: string
        size: number
        sha256: string
        contentType: string
      }> = []
      for (const entry of selectedEntries) {
        const meta = entry.meta!
        const fileName = buildSafeAttachmentFilename(meta.id, meta.name)
        const destPath = join(outDir, fileName)
        const saved = await client.downloadAttachment(meta, destPath, {
          force: Boolean(values.force),
        })
        downloaded.push({
          id: meta.id,
          name: meta.name,
          ...saved,
        })
      }
      const lines = [
        `已下载 ${downloaded.length} 个附件到: ${outDir}`,
        ...downloaded.map(d => `  - ${d.name} (${d.size} B) -> ${d.savedPath}`),
      ]
      emit({
        scope: 'personal',
        taskId: task.id,
        outDir,
        downloaded,
      }, lines.join('\n'))
      return 0
    }

    const isWriteCommand = [
      'add',
      'start',
      'wait',
      'done',
      'update',
      'move',
      'step',
      'delete',
      'rm',
    ].includes(command)

    // Resolve a unified TaskTarget and delegate all task commands through TaskAdapter.
    let target: TaskTarget

    if (values.inbox) {
      target = {
        scope: 'personal',
        inbox: true,
        ...(flagTag
          ? {
              tag: normalizeTag(flagTag),
            }
          : {}),
      }
    }
    else if (values.personal) {
      if (values.list) {
        const { snapshot } = await client.getPersonalSnapshot()
        const matched = findPersonalListByIdOrPrefix(snapshot, values.list)
        target = {
          scope: 'personal',
          listId: matched.id,
          listTitle: matched.value?.title,
          ...(flagTag
            ? {
                tag: normalizeTag(flagTag),
              }
            : {}),
        }
      }
      else {
        const existing = await resolveBinding({
          cwd,
          bindingStore,
          flagTag,
          apiOrigin: authConfig.apiOrigin,
          expectedUid: session.uid,
        })
        if (existing && existing.scope === 'personal') {
          target = {
            scope: 'personal',
            ...(existing.personalListId
              ? { listId: existing.personalListId }
              : { inbox: true }),
            ...(existing.personalListTitle
              ? { listTitle: existing.personalListTitle }
              : {}),
            ...(existing.tag
              ? { tag: existing.tag }
              : {}),
          }
        }
        else {
          target = {
            scope: 'personal',
            ...(flagTag
              ? {
                  tag: normalizeTag(flagTag),
                }
              : {}),
          }
        }
      }
    }
    else if (values.shared || values.list) {
      const resolved = await resolveBindingForCommand({
        cwd,
        bindingStore,
        flagListId: values.list,
        flagTag,
        apiOrigin: authConfig.apiOrigin,
        uid: session.uid,
        write: isWriteCommand,
        trustRepo: Boolean(values['trust-repo']),
      })
      if (resolved.scope === 'personal') {
        throw new YunleTodoError(
          400,
          'binding_scope_mismatch',
          '当前目录绑定的是个人清单，如需操作共享清单请传入 --list <sharedListId>。',
        )
      }
      target = {
        scope: 'shared',
        listId: resolved.sharedListId,
        listTitle: resolved.sharedListTitle,
        ...(resolved.tag
          ? { tag: resolved.tag }
          : {}),
      }
    }
    else {
      const resolved = await resolveBindingForCommand({
        cwd,
        bindingStore,
        flagTag,
        apiOrigin: authConfig.apiOrigin,
        uid: session.uid,
        write: isWriteCommand,
        trustRepo: Boolean(values['trust-repo']),
      })
      if (resolved.scope === 'personal') {
        target = {
          scope: 'personal',
          ...(resolved.personalListId
            ? { listId: resolved.personalListId }
            : { inbox: true }),
          ...(resolved.personalListTitle
            ? { listTitle: resolved.personalListTitle }
            : {}),
          ...(resolved.tag
            ? { tag: resolved.tag }
            : {}),
        }
      }
      else {
        target = {
          scope: 'shared',
          listId: resolved.sharedListId,
          listTitle: resolved.sharedListTitle,
          ...(resolved.tag
            ? { tag: resolved.tag }
            : {}),
        }
      }
    }

    const adapter = createTaskAdapter(client, target)
    const showListLabel = target.scope === 'personal' && !target.inbox && !target.listId

    if (command === 'tasks' || command === 'search') {
      const searchQuery = command === 'search'
        ? positionals.slice(1).join(' ').trim()
        : values.search
      const filter = buildQueryFilterFromFlags(values, session.uid, searchQuery)
      const result = await adapter.listTasks(filter)
      const text = result.tasks.length === 0
        ? `${result.header}\n(无匹配待办)`
        : `${result.header}\n${result.tasks.map(t => formatUnifiedTaskSummary(t, { showListLabel })).join('\n')}`
      if (values.compact) {
        emit({
          scope: target.scope,
          ...(target.scope === 'personal'
            ? {
                inbox: Boolean(target.inbox),
                listId: target.listId ?? null,
              }
            : {
                listId: target.listId,
                listTitle: target.listTitle ?? null,
              }),
          ...(target.tag
            ? { tag: target.tag }
            : {}),
          ...(filter.search
            ? { query: filter.search }
            : {}),
          totalCount: result.totalCount,
          returnedCount: result.compactTasks.length,
          truncated: result.truncated,
          tasks: result.compactTasks,
        }, text)
      }
      else {
        emit(result.json, text)
      }
      return 0
    }

    if (command === 'show') {
      assertMaxPositionals(positionals, 2, 'ylf-todo show <id>')
      const idOrPrefix = positionals[1]
      if (!idOrPrefix)
        throw new YunleTodoError(400, 'invalid_id', '用法: ylf-todo show <id>')
      const result = await adapter.getTask(idOrPrefix)
      emit(result.json, formatUnifiedTaskDetail(result.task))
      return 0
    }

    if (command === 'add') {
      const title = positionals.slice(1).join(' ').trim()
      if (!title)
        throw new YunleTodoError(400, 'invalid_title', '用法: ylf-todo add <title> [...]')
      if (values.note !== undefined && values['note-file'] !== undefined)
        throw new YunleTodoError(400, 'invalid_args', '--note 与 --note-file 不能同时指定')
      const explicitMutationId = values['mutation-id']
        ? assertUuid(values['mutation-id'], 'mutationId')
        : undefined
      if (explicitMutationId && values['my-day'])
        throw new YunleTodoError(400, 'invalid_args', '使用 --mutation-id 幂等创建时请显式传入 --my-day-date YYYY-MM-DD，避免跨午夜重试改变载荷')
      const note = values['note-file'] !== undefined
        ? await readNoteInput(values['note-file'], cwd, options.stdin)
        : values.note
      const explicitTaskId = values['task-id']
        ? assertUuid(values['task-id'], 'taskId')
        : undefined
      const importance = values.important
        ? 'high'
        : values.low
          ? 'low'
          : undefined
      const links = buildLinks(values.link, values['link-title'], explicitMutationId)
      const repeatModifiers = {
        repeatInterval: values['repeat-interval'],
        repeatDay: values['repeat-day'],
        repeatDays: values['repeat-days'],
        repeatStart: values['repeat-start'],
        repeatEnd: values['repeat-end'],
        repeatCount: values['repeat-count'],
      }
      if (values.due !== undefined && values.due.trim().toLowerCase() === 'none')
        throw new YunleTodoError(400, 'invalid_due', '创建待办时 --due 不能为 none')
      const rawReminds = values.remind ?? []
      if (rawReminds.some(r => r.trim().toLowerCase() === 'none'))
        throw new YunleTodoError(400, 'invalid_reminder', '创建待办时 --remind 不能为 none')
      if (rawReminds.length > MAX_REMINDERS_PER_TASK)
        throw new YunleTodoError(400, 'invalid_reminder', `单条待办最多支持 ${MAX_REMINDERS_PER_TASK} 个提醒`)
      if (values.tz !== undefined && rawReminds.length === 0)
        throw new YunleTodoError(400, 'invalid_args', '--tz 需要配合 --remind 使用')
      if (values.repeat === undefined && hasAnyRecurrenceModifier(repeatModifiers))
        throw new YunleTodoError(400, 'invalid_args', '--repeat-* 参数需要配合 --repeat 使用')
      if (values.repeat !== undefined && values.repeat.trim().toLowerCase() === 'none')
        throw new YunleTodoError(400, 'invalid_recurrence', '创建待办时 --repeat 不能为 none')
      if (explicitMutationId) {
        if (values['my-day'])
          throw new YunleTodoError(400, 'invalid_args', '使用 --mutation-id 幂等创建时请显式传入 --my-day-date YYYY-MM-DD，避免跨午夜重试改变载荷')
        if (values.repeat !== undefined && values.due === undefined && values['repeat-start'] === undefined) {
          throw new YunleTodoError(
            400,
            'invalid_args',
            '使用 --mutation-id 幂等创建重复待办时，请显式传入 --due <YYYY-MM-DD> 或 --repeat-start <YYYY-MM-DD>',
          )
        }
        if (
          rawReminds.length > 0
          && values.tz === undefined
          && rawReminds.some(r => !/(?:Z|[+-]\d{2}:?\d{2})$/i.test(r.trim()))
        ) {
          throw new YunleTodoError(
            400,
            'invalid_args',
            '使用 --mutation-id 幂等创建带提醒的待办时，请显式传入 --tz <IANA> 或在 --remind 中包含时区偏移（如 Z / +08:00）',
          )
        }
      }

      const explicitDueDateTime = values.due !== undefined
        ? parseDueDateInput(values.due)
        : undefined
      const normalizedReminders = rawReminds.length > 0
        ? normalizeTaskReminders(
            rawReminds.map(r => parseReminderInput(r, values.tz)),
            explicitMutationId
              ? { deterministicSeed: explicitMutationId }
              : undefined,
          )
        : undefined
      const reminderDateTime = normalizedReminders?.reminderDateTime
      const additionalReminders = normalizedReminders?.additionalReminders
      const recurrence = values.repeat !== undefined
        ? buildCliRecurrence(
            parseCliRecurrenceOptions({
              repeat: values.repeat,
              ...repeatModifiers,
            }),
            {
              anchorDateKey: extractDateKey(explicitDueDateTime?.dateTime),
            },
          )
        : undefined
      const dueDateTime = explicitDueDateTime ?? (recurrence?.range?.startDate
        ? parseDueDateInput(recurrence.range.startDate)
        : undefined)
      const myDayDate = values['my-day']
        ? formatLocalDateKey()
        : values['my-day-date'] !== undefined
          ? validateDateKey(values['my-day-date'], '--my-day-date')
          : undefined
      const result = await adapter.addTask({
        title,
        ...(note
          ? { note }
          : {}),
        ...(values.step?.length
          ? { steps: values.step }
          : {}),
        ...(links.length
          ? { links }
          : {}),
        ...(values.tag?.length
          ? { tags: values.tag }
          : {}),
        ...(importance
          ? { importance }
          : {}),
        ...(dueDateTime
          ? { dueDateTime }
          : {}),
        ...(reminderDateTime
          ? { reminderDateTime }
          : {}),
        ...(additionalReminders?.length
          ? { additionalReminders }
          : {}),
        ...(recurrence
          ? { recurrence }
          : {}),
        ...(myDayDate
          ? { myDayDate }
          : {}),
        ...(values['assign-me']
          ? { assignMeUid: session.uid }
          : {}),
        ...(explicitTaskId
          ? { taskId: explicitTaskId }
          : {}),
        ...(explicitMutationId
          ? { mutationId: explicitMutationId }
          : {}),
      })
      const prefix = target.scope === 'personal'
        ? '已创建个人待办'
        : '已创建待办'
      emit(result.json, `${prefix}: ${formatUnifiedTaskSummary(result.task)}`)
      return 0
    }

    if (command === 'start') {
      assertMaxPositionals(positionals, 2, 'ylf-todo start <id> [--no-assign]')
      const idOrPrefix = positionals[1]
      if (!idOrPrefix)
        throw new YunleTodoError(400, 'invalid_id', '用法: ylf-todo start <id>')
      const result = await adapter.updateTask(idOrPrefix, {
        status: 'inProgress',
        ...(adapter.features.supportsAssignee && !values['no-assign']
          ? { assignUid: session.uid }
          : {}),
      })
      emit(result.json, `已开始: ${formatUnifiedTaskSummary(result.task)}`)
      return 0
    }

    if (command === 'wait' || command === 'done') {
      const targetStatus = command === 'wait'
        ? 'waitingOnOthers'
        : 'completed'
      const actionLabel = command === 'wait'
        ? '已提交待验收'
        : '已完成'
      assertMaxPositionals(positionals, 2, `ylf-todo ${command} <id> [--note-append ...] [--link ...] [--step-check ...]`)
      const idOrPrefix = positionals[1]
      if (!idOrPrefix)
        throw new YunleTodoError(400, 'invalid_id', `用法: ylf-todo ${command} <id> [--note-append ...] [--link ...] [--step-check ...]`)
      if (values['note-append'] !== undefined && values['note-append-file'] !== undefined)
        throw new YunleTodoError(400, 'invalid_args', '--note-append 与 --note-append-file 不能同时指定')
      const noteAppend = values['note-append-file'] !== undefined
        ? await readNoteInput(values['note-append-file'], cwd, options.stdin)
        : values['note-append']
      const links = buildLinks(values.link, values['link-title'])
      const stepRefs: StepMutationRefs | undefined = values['step-check']?.length
        ? { check: values['step-check'] }
        : undefined
      const result = await adapter.updateTask(
        idOrPrefix,
        {
          status: targetStatus,
          ...(noteAppend
            ? { noteAppend }
            : {}),
          ...(links.length
            ? { addLinks: links }
            : {}),
        },
        stepRefs
          ? { stepRefs }
          : undefined,
      )
      const nextLine = command === 'done' && result.nextOccurrence
        ? `\n${result.nextOccurrenceCreated
          ? '已生成下一期重复待办'
          : '已关联下一期重复待办'}: ${formatUnifiedTaskSummary(result.nextOccurrence)}${result.nextOccurrence.dueDateTime
          ? ` (截止 ${extractDateKey(result.nextOccurrence.dueDateTime) ?? result.nextOccurrence.dueDateTime})`
          : ''}`
        : ''
      emit(result.json, `${actionLabel}: ${formatUnifiedTaskSummary(result.task)}${nextLine}`)
      return 0
    }

    if (command === 'update') {
      assertMaxPositionals(positionals, 2, 'ylf-todo update <id> [...]')
      const idOrPrefix = positionals[1]
      if (!idOrPrefix)
        throw new YunleTodoError(400, 'invalid_id', '用法: ylf-todo update <id> [...]')
      const noteFlagCount = [
        values['note-append'] !== undefined,
        values['note-append-file'] !== undefined,
        values['note-replace'] !== undefined,
        values['note-replace-file'] !== undefined,
      ].filter(Boolean).length
      if (noteFlagCount > 1) {
        throw new YunleTodoError(
          400,
          'invalid_args',
          '--note-append / --note-append-file / --note-replace / --note-replace-file 互斥，最多只能指定一个',
        )
      }
      const noteAppend = values['note-append-file'] !== undefined
        ? await readNoteInput(values['note-append-file'], cwd, options.stdin)
        : values['note-append']
      const noteReplace = values['note-replace-file'] !== undefined
        ? await readNoteInput(values['note-replace-file'], cwd, options.stdin)
        : values['note-replace']
      const links = buildLinks(values.link, values['link-title'])
      const importance = values.important
        ? 'high'
        : values.low
          ? 'low'
          : values.normal
            ? 'normal'
            : undefined
      const assignUid = values.assign !== undefined
        ? (values.assign === 'none'
            ? null
            : values.assign === 'me'
              ? session.uid
              : values.assign.trim())
        : undefined
      const dueDateTime = values.due !== undefined
        ? (values.due.trim().toLowerCase() === 'none'
            ? null
            : parseDueDateInput(values.due))
        : undefined
      const myDayDate = values['my-day']
        ? formatLocalDateKey()
        : values['no-my-day']
          ? null
          : values['my-day-date'] !== undefined
            ? (values['my-day-date'].trim().toLowerCase() === 'none'
                ? null
                : validateDateKey(values['my-day-date'], '--my-day-date'))
            : undefined
      const rawReminds = values.remind ?? []
      const hasNoneReminder = rawReminds.some(r => r.trim().toLowerCase() === 'none')
      if (hasNoneReminder && rawReminds.length > 1)
        throw new YunleTodoError(400, 'invalid_reminder', '--remind none 不能与其他 --remind 时间同时指定')
      if (!hasNoneReminder && rawReminds.length > MAX_REMINDERS_PER_TASK)
        throw new YunleTodoError(400, 'invalid_reminder', `单条待办最多支持 ${MAX_REMINDERS_PER_TASK} 个提醒`)
      const isClearingReminder = hasNoneReminder && rawReminds.length === 1
      if (values.tz !== undefined && (rawReminds.length === 0 || isClearingReminder))
        throw new YunleTodoError(400, 'invalid_args', '--tz 需要配合有效的 --remind 时间使用')
      const normalizedUpdateReminders = rawReminds.length > 0 && !isClearingReminder
        ? normalizeTaskReminders(rawReminds.map(r => parseReminderInput(r, values.tz)))
        : undefined
      const reminderDateTime = rawReminds.length > 0
        ? (isClearingReminder
            ? null
            : (normalizedUpdateReminders?.reminderDateTime ?? null))
        : undefined
      const additionalReminders = rawReminds.length > 0
        ? (isClearingReminder
            ? null
            : (normalizedUpdateReminders?.additionalReminders ?? null))
        : undefined

      const repeatModifiers = {
        repeatInterval: values['repeat-interval'],
        repeatDay: values['repeat-day'],
        repeatDays: values['repeat-days'],
        repeatStart: values['repeat-start'],
        repeatEnd: values['repeat-end'],
        repeatCount: values['repeat-count'],
      }
      const isClearingRepeat = values.repeat !== undefined && values.repeat.trim().toLowerCase() === 'none'
      if (values.repeat === undefined && hasAnyRecurrenceModifier(repeatModifiers))
        throw new YunleTodoError(400, 'invalid_args', '--repeat-* 参数需要配合 --repeat 使用')
      if (isClearingRepeat && hasAnyRecurrenceModifier(repeatModifiers))
        throw new YunleTodoError(400, 'invalid_args', '--repeat none 不能与 --repeat-* 参数同时使用')

      let recurrenceSpec: ReturnType<typeof parseCliRecurrenceOptions> | undefined
      if (values.repeat !== undefined && !isClearingRepeat) {
        recurrenceSpec = parseCliRecurrenceOptions({
          repeat: values.repeat,
          ...repeatModifiers,
        })
      }
      const explicitDueKey = dueDateTime
        ? extractDateKey(dueDateTime.dateTime)
        : undefined
      if (recurrenceSpec && dueDateTime === null) {
        throw new YunleTodoError(
          400,
          'invalid_args',
          '设置重复规则时不能同时清除截止日期 (--due none)；如需移除重复请传入 --repeat none',
        )
      }
      const recurrence = isClearingRepeat
        ? null
        : (recurrenceSpec && explicitDueKey
            ? buildCliRecurrence(recurrenceSpec, { anchorDateKey: explicitDueKey })
            : undefined)
      const buildRecurrence = recurrenceSpec && recurrence === undefined
        ? (existingDueDateTime?: string) => buildCliRecurrence(recurrenceSpec, {
            anchorDateKey: extractDateKey(existingDueDateTime),
          })
        : undefined

      const stepRefs: StepMutationRefs | undefined = (
        values['step-check']?.length
        || values['step-uncheck']?.length
        || values['step-remove']?.length
      )
        ? {
            ...(values['step-check']?.length
              ? { check: values['step-check'] }
              : {}),
            ...(values['step-uncheck']?.length
              ? { uncheck: values['step-uncheck'] }
              : {}),
            ...(values['step-remove']?.length
              ? { remove: values['step-remove'] }
              : {}),
          }
        : undefined
      const combinedAddSteps: string[] = [
        ...(values['step-add'] ?? []),
        ...(values.step ?? []),
      ].map((step) => {
        const trimmed = step.trim()
        if (!trimmed)
          throw new YunleTodoError(400, 'invalid_step', '子步骤名称不能为空')
        return trimmed
      })

      const result = await adapter.updateTask(
        idOrPrefix,
        {
          ...(values.title !== undefined
            ? { title: values.title }
            : {}),
          ...(values.status !== undefined
            ? {
                status: parseTodoStatus(values.status),
              }
            : {}),
          ...(importance !== undefined
            ? { importance }
            : {}),
          ...(myDayDate !== undefined
            ? { myDayDate }
            : {}),
          ...(noteAppend !== undefined
            ? { noteAppend }
            : {}),
          ...(noteReplace !== undefined
            ? { noteReplace }
            : {}),
          ...(dueDateTime !== undefined
            ? { dueDateTime }
            : {}),
          ...(reminderDateTime !== undefined
            ? { reminderDateTime }
            : {}),
          ...(additionalReminders !== undefined
            ? { additionalReminders }
            : {}),
          ...(recurrence !== undefined
            ? { recurrence }
            : {}),
          ...(assignUid !== undefined
            ? { assignUid }
            : {}),
          ...(links.length
            ? { addLinks: links }
            : {}),
          ...(values['tag-add']?.length
            ? { addTags: values['tag-add'] }
            : {}),
          ...(values['tag-remove']?.length
            ? { removeTags: values['tag-remove'] }
            : {}),
          ...(combinedAddSteps.length
            ? { addSteps: combinedAddSteps }
            : {}),
        },
        (stepRefs || buildRecurrence || values['move-to'] !== undefined)
          ? {
              ...(stepRefs
                ? { stepRefs }
                : {}),
              ...(buildRecurrence
                ? { buildRecurrence }
                : {}),
              ...(values['move-to'] !== undefined
                ? { moveTo: values['move-to'] }
                : {}),
            }
          : undefined,
      )
      const nextLine = result.nextOccurrence
        ? `\n${result.nextOccurrenceCreated
          ? '已生成下一期重复待办'
          : '已关联下一期重复待办'}: ${formatUnifiedTaskSummary(result.nextOccurrence)}${result.nextOccurrence.dueDateTime
          ? ` (截止 ${extractDateKey(result.nextOccurrence.dueDateTime) ?? result.nextOccurrence.dueDateTime})`
          : ''}`
        : ''
      emit(result.json, `已更新: ${formatUnifiedTaskSummary(result.task)}${nextLine}`)
      return 0
    }

    if (command === 'move') {
      assertMaxPositionals(positionals, 2, 'ylf-todo move <id> (--to <personalListIdOrPrefix> | --to-inbox)')
      const idOrPrefix = positionals[1]
      if (!idOrPrefix)
        throw new YunleTodoError(400, 'invalid_id', '用法: ylf-todo move <id> (--to <personalListIdOrPrefix> | --to-inbox)')
      if (!values.to && !values['to-inbox'])
        throw new YunleTodoError(400, 'invalid_args', '用法: ylf-todo move <id> (--to <personalListIdOrPrefix> | --to-inbox)')
      const result = await adapter.moveTask(idOrPrefix, {
        ...(values.to
          ? { toListIdOrPrefix: values.to }
          : {}),
        ...(values['to-inbox']
          ? { toInbox: true }
          : {}),
      })
      emit(result.json, `已移动到「${result.targetListTitle}」: ${formatUnifiedTaskSummary(result.task)}`)
      return 0
    }

    if (command === 'step') {
      const idOrPrefix = positionals[1]
      const action = positionals[2]
      const rest = positionals.slice(3)
      if (!idOrPrefix || !action || rest.length === 0)
        throw new YunleTodoError(400, 'invalid_args', '用法: ylf-todo step <id> add <text> | check <step...|all> | uncheck <step...|all> | remove <step...>')
      if (action !== 'add' && action !== 'check' && action !== 'uncheck' && action !== 'remove')
        throw new YunleTodoError(400, 'invalid_args', `未知的子步骤操作: ${action}（可选: add | check | uncheck | remove）`)
      const arg = action === 'add'
        ? rest.join(' ').trim()
        : rest
      if (action === 'add' && !arg)
        throw new YunleTodoError(400, 'invalid_args', '用法: ylf-todo step <id> add <text>')
      const result = await adapter.stepTask(idOrPrefix, action, arg)
      const prefix = action === 'add'
        ? '已添加子步骤'
        : '已更新子步骤'
      emit(result.json, `${prefix}: ${formatUnifiedTaskSummary(result.task)}`)
      return 0
    }

    if (command === 'delete' || command === 'rm') {
      assertMaxPositionals(positionals, 2, 'ylf-todo delete <id> [--mutation-id <uuid>]')
      const idOrPrefix = positionals[1]
      if (!idOrPrefix)
        throw new YunleTodoError(400, 'invalid_id', '用法: ylf-todo delete <id> [--mutation-id <uuid>]')
      const result = await adapter.deleteTask(idOrPrefix, {
        ...(values['mutation-id']
          ? { mutationId: values['mutation-id'] }
          : {}),
      })
      const prefix = target.scope === 'personal'
        ? '已删除个人待办'
        : '已删除待办'
      emit(result.json, `${prefix}: ${result.deletedTask.title} (${result.deletedTask.id})`)
      return 0
    }

    throw new YunleTodoError(400, 'unknown_command', `未知命令: ${command}。运行 ylf-todo --help 查看帮助。`)
  }
  catch (error) {
    const errCode = (error as { code?: string })?.code
    const isParseArgsError = typeof errCode === 'string' && errCode.startsWith('ERR_PARSE_ARGS_')
    const todoErr = error instanceof YunleTodoError
      ? error
      : isParseArgsError
        ? new YunleTodoError(400, 'invalid_args', error instanceof Error
            ? error.message
            : String(error))
        : new YunleTodoError(500, 'internal_error', error instanceof Error
            ? error.message
            : String(error))
    if (asJson) {
      stderr(JSON.stringify({
        error: todoErr.code,
        status: todoErr.status,
        message: todoErr.message,
        ...(todoErr.details
          ? { details: todoErr.details }
          : {}),
      }, null, 2))
    }
    else {
      stderr(sanitizeTerminalText(`错误 [${todoErr.code}]: ${todoErr.message}`))
    }
    return 1
  }
}
