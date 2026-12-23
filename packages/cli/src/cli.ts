import type {
  AuthConfig,
  CredentialStore,
  PersonalListSummary,
  PersonalSnapshot,
  PersonalTaskRecord,
  PersonalTaskValue,
  ResolvedBinding,
  SafeLinkInput,
  SharedListSummary,
  SharedTaskRecord,
  SharedTaskValue,
  TodoStatus,
} from './types.js'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import {
  filterPersonalTasksByTag,
  filterTasksByTag,
  findPersonalListByIdOrPrefix,
  findPersonalTaskByIdOrPrefix,
  findTaskByIdOrPrefix,
  resolvePersonalStepTarget,
  resolveStepId,
  YunleTodoClient,
} from './client.js'
import {
  clearSession,
  ensureValidSession,
  loginWithPkce,
  resolveAuthConfig,
} from './oauth.js'
import {
  BindingStore,
  createDefaultCredentialStore,
  detectGitRemote,
  resolveBinding,
  writeRepoBindingFile,
} from './storage.js'
import { YunleTodoError } from './types.js'
import {
  assertUuid,
  deterministicUuid,
  isValidUuid,
  normalizePersonalTags,
  normalizeTag,
  normalizeTags,
  parseTodoStatus,
} from './validation.js'

export interface RunCliOptions {
  argv?: string[]
  cwd?: string
  env?: NodeJS.ProcessEnv
  store?: CredentialStore
  bindingStore?: BindingStore
  fetchImpl?: typeof fetch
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
  bind [listId] [--tag <tag>] [--shared | --personal] [--inbox] [--repo] [--no-git-remote]
                                         绑定当前目录到共享清单、个人清单或收件箱（默认仅存本机）
  unbind [--repo]                        解除当前目录绑定

待办操作:
  tasks [--all] [--status <csv>] [--tag <tag>] [--assignee me|<uid>]
  show <id>                              查看待办详情（支持 ID 前缀）
  add <title> [--note <text>] [--step <text>...] [--link <url>...] [--link-title <t>...]
              [--tag <t>...] [--important] [--due <iso>] [--assign-me]
              [--task-id <uuid>] [--mutation-id <uuid>]
  start <id> [--no-assign]               标记进行中 (inProgress) 并默认指派给自己（仅共享）
  wait <id> [--note-append <text>] [--link <url>...] [--link-title <t>...]
                                         标记等待他人验收 (waitingOnOthers)
  done <id> [--note-append <text>] [--link <url>...] [--link-title <t>...]
                                         标记已完成 (completed)
  update <id> [--title ...] [--status ...] [--note-append ...] [--note-replace ...]
              [--link ...] [--link-title ...] [--tag-add ...] [--tag-remove ...]
              [--assign <uid|me|none>] [--important|--normal|--low] [--due <iso|none>]
  delete <id> [--mutation-id <uuid>]     删除待办（别名: rm；共享待办受 canDelete 权限校验）
  step <id> add <text> | check <step> | uncheck <step> | remove <step>

AI Skill:
  skill [--install] [--force]            输出内置 SKILL.md 或安装到 ~/.agents/skills/ylf-todo/

通用选项:
  --json                                 以 JSON 格式输出
  --list <uuid|prefix>                   临时指定清单 ID（配合 --personal 支持个人清单前缀）
  --personal                             操作个人清单或个人待办
  --shared                               操作共享清单或共享待办
  --inbox                                操作个人收件箱待办
  --list-id <uuid>                       创建清单时显式指定 UUID
  --tag <tag>                            临时指定/筛选标签（自动兼容 #saier / saier）
  --auth-origin <origin>                 覆盖认证服务地址（默认 https://auth.yunle.fun）
  --api-origin <origin>                  覆盖同步 API 地址（默认 https://todo-api.yunle.fun）
  --client-id <id>                       覆盖 OAuth2 Client ID（默认 todo-cli）
  --redirect-uri <url>                   覆盖回环回调地址（默认 http://127.0.0.1:43821/oauth/callback）
  --trust-repo                           允许只读命令使用未在本机确认的 .yunle-todo.json
  -h, --help                             显示帮助信息
`

const STATUS_LABELS: Record<TodoStatus, string> = {
  notStarted: '未开始',
  inProgress: '进行中',
  waitingOnOthers: '待验收',
  deferred: '已延期',
  completed: '已完成',
}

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

function formatTaskSummary(task: SharedTaskRecord): string {
  const v = task.value
  if (!v)
    return `${task.id.slice(0, 8)} [已删除]`
  const status = STATUS_LABELS[v.status] ?? v.status
  const tags = v.tags?.length
    ? ` ${v.tags.map(t => `#${t}`).join(' ')}`
    : ''
  const steps = v.checklistItems?.length
    ? ` [${v.checklistItems.filter(s => s.isChecked).length}/${v.checklistItems.length}]`
    : ''
  const star = v.importance === 'high'
    ? ' ★'
    : ''
  return `${task.id.slice(0, 8)} [${status}]${star} ${v.title}${tags}${steps}`
}

function formatTaskDetail(task: SharedTaskRecord): string {
  const v = task.value
  if (!v)
    return `ID: ${task.id}\n状态: 已删除`
  const lines = [
    `ID: ${task.id} (v${task.version})`,
    `标题: ${v.title}`,
    `状态: ${STATUS_LABELS[v.status] ?? v.status} (${v.status})`,
    `重要度: ${v.importance ?? 'normal'}`,
  ]
  if (v.tags?.length)
    lines.push(`标签: ${v.tags.map(t => `#${t}`).join(' ')}`)
  if (v.assigneeUid)
    lines.push(`负责人: ${v.assigneeUid}`)
  if (v.dueDateTime?.dateTime)
    lines.push(`截止: ${v.dueDateTime.dateTime}`)
  if (v.body?.content)
    lines.push(`\n备注:\n${v.body.content}`)
  if (v.checklistItems?.length) {
    lines.push('\n子步骤:')
    v.checklistItems.forEach((step, idx) => {
      lines.push(`  ${idx + 1}. [${step.isChecked ? 'x' : ' '}] ${step.displayName} (${step.id.slice(0, 8)})`)
    })
  }
  if (v.linkedResources?.length) {
    lines.push('\n参考链接:')
    for (const link of v.linkedResources) {
      lines.push(`  - ${link.displayName
        ? `${link.displayName}: `
        : ''}${link.webUrl}`)
    }
  }
  return lines.join('\n')
}

function formatPersonalTaskSummary(task: PersonalTaskRecord, listTitleMap?: Map<string, string>): string {
  const v = task.value
  if (!v)
    return `${task.id.slice(0, 8)} [已删除]`
  const status = STATUS_LABELS[v.status] ?? v.status
  const tags = v.tags?.length
    ? ` ${v.tags.map(t => `#${t.replace(/^[\s#＃]+/, '')}`).join(' ')}`
    : ''
  const steps = v.checklistItems?.length
    ? ` [${v.checklistItems.filter(s => s.isChecked).length}/${v.checklistItems.length}]`
    : ''
  const star = v.importance === 'high'
    ? ' ★'
    : ''
  const listLabel = listTitleMap
    ? (v.listId && listTitleMap.has(v.listId)
        ? ` [${listTitleMap.get(v.listId)}]`
        : ' [收件箱]')
    : ''
  return `${task.id.slice(0, 8)} [${status}]${star} ${v.title}${listLabel}${tags}${steps}`
}

function formatPersonalTaskDetail(task: PersonalTaskRecord, listTitleMap?: Map<string, string>): string {
  const v = task.value
  if (!v)
    return `ID: ${task.id}\n状态: 已删除`
  const listLabel = v.listId
    ? (listTitleMap?.get(v.listId) ?? v.listId)
    : '收件箱'
  const lines = [
    `ID: ${task.id} (v${task.version})`,
    `标题: ${v.title}`,
    `清单: ${listLabel}`,
    `状态: ${STATUS_LABELS[v.status] ?? v.status} (${v.status})`,
    `重要度: ${v.importance ?? 'normal'}`,
  ]
  if (v.tags?.length)
    lines.push(`标签: ${v.tags.map(t => `#${t.replace(/^[\s#＃]+/, '')}`).join(' ')}`)
  if (v.dueDateTime?.dateTime)
    lines.push(`截止: ${v.dueDateTime.dateTime}`)
  if (v.completedDateTime?.dateTime)
    lines.push(`完成于: ${v.completedDateTime.dateTime}`)
  const bodyContent = typeof v.body === 'string'
    ? v.body
    : v.body?.content
  if (bodyContent)
    lines.push(`\n备注:\n${bodyContent}`)
  if (v.checklistItems?.length) {
    lines.push('\n子步骤:')
    v.checklistItems.forEach((step, idx) => {
      const idSuffix = step.id
        ? ` (${step.id.slice(0, 8)})`
        : ''
      lines.push(`  ${idx + 1}. [${step.isChecked ? 'x' : ' '}] ${step.displayName}${idSuffix}`)
    })
  }
  if (v.linkedResources?.length) {
    lines.push('\n参考链接:')
    for (const link of v.linkedResources) {
      if (!link.webUrl && !link.displayName)
        continue
      const label = link.displayName
        ? (link.webUrl
            ? `${link.displayName}: `
            : link.displayName)
        : ''
      lines.push(`  - ${label}${link.webUrl ?? ''}`)
    }
  }
  return lines.join('\n')
}

function scopePersonalTasks(
  snapshot: PersonalSnapshot,
  target: { inbox?: boolean, listId?: string },
): PersonalTaskRecord[] {
  if (target.inbox)
    return snapshot.tasks.filter(t => !t.value?.listId)
  if (target.listId)
    return snapshot.tasks.filter(t => t.value?.listId === target.listId)
  return snapshot.tasks
}

function isSharedListsUnavailableError(error: unknown): boolean {
  return error instanceof YunleTodoError
    && error.status === 503
    && (error.code === 'shared_lists_unavailable' || error.code === 'shared_storage_not_ready')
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
) {
  return new YunleTodoClient({
    apiOrigin: config.apiOrigin,
    fetchImpl,
    expectedUid,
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
        'tag': { type: 'string', multiple: true },
        'tag-add': { type: 'string', multiple: true },
        'tag-remove': { type: 'string', multiple: true },
        'repo': { type: 'boolean', default: false },
        'no-git-remote': { type: 'boolean', default: false },
        'trust-repo': { type: 'boolean', default: false },
        'all': { type: 'boolean', default: false },
        'status': { type: 'string' },
        'assignee': { type: 'string' },
        'note': { type: 'string' },
        'note-append': { type: 'string' },
        'note-replace': { type: 'string' },
        'step': { type: 'string', multiple: true },
        'link': { type: 'string', multiple: true },
        'link-title': { type: 'string', multiple: true },
        'important': { type: 'boolean', default: false },
        'normal': { type: 'boolean', default: false },
        'low': { type: 'boolean', default: false },
        'due': { type: 'string' },
        'title': { type: 'string' },
        'assign': { type: 'string' },
        'assign-me': { type: 'boolean', default: false },
        'no-assign': { type: 'boolean', default: false },
        'install': { type: 'boolean', default: false },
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
    const command = positionals[0]
    if (values.help || !command || command === 'help') {
      stdout(HELP_TEXT.trimEnd())
      return 0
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
      await clearSession({ config: authConfig, store, env })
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

    if (command === 'lists') {
      const client = createClientForAuth(authConfig, store, env, options.fetchImpl)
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
      const client = createClientForAuth(authConfig, store, env, options.fetchImpl)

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

        // Auto-detect scope: try shared lists on valid UUID, otherwise personal snapshot.
        const { snapshot } = await client.getPersonalSnapshot()
        if (isValidUuid(rawListId)) {
          const canonicalId = rawListId.trim().toLowerCase()
          const sharedRes = await client.listSharedLists().catch((error) => {
            if (isSharedListsUnavailableError(error))
              return { lists: [] as SharedListSummary[] }
            throw error
          })
          if (sharedRes.lists.some(l => l.id === canonicalId)) {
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
          if (sharedRes.lists.some(l => l.id === canonicalId)) {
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

      throw new YunleTodoError(400, 'invalid_args', '用法: ylf-todo list create|rename|delete [...]')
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

      const client = createClientForAuth(authConfig, store, env, options.fetchImpl)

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

      // Shared explicitly, or auto-detect (try shared lists first, then personal lists).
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
    const client = createClientForAuth(authConfig, store, env, options.fetchImpl, session.uid)
    const isWriteCommand = [
      'add',
      'start',
      'wait',
      'done',
      'update',
      'step',
      'delete',
      'rm',
    ].includes(command)
    const flagTag = values.tag?.[0]

    // Determine whether this command targets personal or shared mode.
    let personalTarget: { inbox?: boolean, listId?: string, listTitle?: string, tag?: string } | null = null
    let sharedBinding: Extract<ResolvedBinding, { scope?: 'shared' }> | null = null

    if (values.inbox) {
      personalTarget = {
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
        personalTarget = {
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
          personalTarget = {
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
          personalTarget = {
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
      sharedBinding = resolved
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
        personalTarget = {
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
        sharedBinding = resolved
      }
    }

    if (personalTarget !== null) {
      if (command === 'tasks') {
        const { snapshot } = await client.getPersonalSnapshot()
        const listTitleMap = new Map(snapshot.listSummaries.map(l => [l.id, l.title]))
        let tasks = scopePersonalTasks(snapshot, personalTarget)
        if (personalTarget.tag)
          tasks = filterPersonalTasksByTag(tasks, personalTarget.tag)
        if (!values.all && !values.status)
          tasks = tasks.filter(t => t.value?.status !== 'completed')
        if (values.status) {
          const statuses = new Set(values.status.split(',').map(parseTodoStatus))
          tasks = tasks.filter(t => t.value && statuses.has(t.value.status))
        }
        if (values.assignee)
          throw new YunleTodoError(400, 'invalid_args', '个人待办不支持 --assignee 筛选')

        const scopeTitle = personalTarget.inbox
          ? '收件箱'
          : personalTarget.listId
            ? (listTitleMap.get(personalTarget.listId) ?? personalTarget.listTitle ?? personalTarget.listId)
            : '个人待办'
        const showListLabel = !personalTarget.inbox && !personalTarget.listId
        const header = `${scopeTitle}${personalTarget.tag
          ? ` (#${personalTarget.tag})`
          : ''} · ${tasks.length} 项`
        const text = tasks.length === 0
          ? `${header}\n(无匹配待办)`
          : `${header}\n${tasks.map(t => formatPersonalTaskSummary(t, showListLabel ? listTitleMap : undefined)).join('\n')}`
        emit({
          scope: 'personal',
          inbox: Boolean(personalTarget.inbox),
          listId: personalTarget.listId ?? null,
          tag: personalTarget.tag ?? null,
          tasks,
        }, text)
        return 0
      }

      if (command === 'show') {
        const idOrPrefix = positionals[1]
        if (!idOrPrefix)
          throw new YunleTodoError(400, 'invalid_id', '用法: ylf-todo show <id>')
        const { snapshot } = await client.getPersonalSnapshot()
        const listTitleMap = new Map(snapshot.listSummaries.map(l => [l.id, l.title]))
        const scopedTasks = scopePersonalTasks(snapshot, personalTarget)
        const task = findPersonalTaskByIdOrPrefix(scopedTasks, idOrPrefix)
        emit({ scope: 'personal', task }, formatPersonalTaskDetail(task, listTitleMap))
        return 0
      }

      if (command === 'add') {
        const title = positionals.slice(1).join(' ').trim()
        if (!title)
          throw new YunleTodoError(400, 'invalid_title', '用法: ylf-todo add <title> [...]')
        if (values['assign-me'])
          throw new YunleTodoError(400, 'invalid_args', '个人待办不支持 --assign-me')
        const tagInputs: string[] = []
        if (personalTarget.tag)
          tagInputs.push(personalTarget.tag)
        if (values.tag)
          tagInputs.push(...values.tag)
        const tags = tagInputs.length > 0
          ? normalizePersonalTags(tagInputs)
          : undefined
        const explicitMutationId = values['mutation-id']
          ? assertUuid(values['mutation-id'], 'mutationId')
          : undefined
        const explicitTaskId = values['task-id']
          ? assertUuid(values['task-id'], 'taskId')
          : undefined
        const stableTaskId = explicitTaskId ?? (explicitMutationId
          ? deterministicUuid(`${explicitMutationId}:task`)
          : undefined)
        const links = buildLinks(values.link, values['link-title'], explicitMutationId)
        const steps = values.step?.map((displayName, idx) => ({
          id: explicitMutationId
            ? deterministicUuid(`${explicitMutationId}:step:${idx}:${displayName.trim()}`)
            : randomUUID(),
          displayName: displayName.trim(),
          isChecked: false,
        }))
        const taskValue: PersonalTaskValue = {
          title,
          status: 'notStarted',
          ...(personalTarget.listId
            ? { listId: personalTarget.listId }
            : {}),
          ...(values.important
            ? { importance: 'high' }
            : values.low
              ? { importance: 'low' }
              : {}),
          ...(values.note
            ? {
                body: { content: values.note, contentType: 'text' },
              }
            : {}),
          ...(values.due
            ? {
                dueDateTime: {
                  dateTime: values.due.trim(),
                },
              }
            : {}),
          ...(steps?.length
            ? { checklistItems: steps }
            : {}),
          ...(links.length
            ? { linkedResources: links }
            : {}),
          ...(tags?.length
            ? { tags }
            : {}),
        }
        const result = await client.createPersonalTask(taskValue, {
          ...(stableTaskId
            ? { taskId: stableTaskId }
            : {}),
          ...(explicitMutationId
            ? { mutationId: explicitMutationId }
            : {}),
        })
        emit(
          { scope: 'personal', record: result.record },
          `已创建个人待办: ${formatPersonalTaskSummary(result.record)}`,
        )
        return 0
      }

      if (command === 'start') {
        const idOrPrefix = positionals[1]
        if (!idOrPrefix)
          throw new YunleTodoError(400, 'invalid_id', '用法: ylf-todo start <id>')
        const { snapshot } = await client.getPersonalSnapshot()
        const scopedTasks = scopePersonalTasks(snapshot, personalTarget)
        const result = await client.updatePersonalTask(idOrPrefix, { status: 'inProgress' }, { scopedTasks })
        emit({ scope: 'personal', record: result.record }, `已开始: ${formatPersonalTaskSummary(result.record)}`)
        return 0
      }

      if (command === 'wait') {
        const idOrPrefix = positionals[1]
        if (!idOrPrefix)
          throw new YunleTodoError(400, 'invalid_id', '用法: ylf-todo wait <id> [--note-append ...] [--link ...]')
        const links = buildLinks(values.link, values['link-title'])
        const { snapshot } = await client.getPersonalSnapshot()
        const scopedTasks = scopePersonalTasks(snapshot, personalTarget)
        const result = await client.updatePersonalTask(idOrPrefix, {
          status: 'waitingOnOthers',
          ...(values['note-append']
            ? { noteAppend: values['note-append'] }
            : {}),
          ...(links.length
            ? { addLinks: links }
            : {}),
        }, { scopedTasks })
        emit({ scope: 'personal', record: result.record }, `已提交待验收: ${formatPersonalTaskSummary(result.record)}`)
        return 0
      }

      if (command === 'done') {
        const idOrPrefix = positionals[1]
        if (!idOrPrefix)
          throw new YunleTodoError(400, 'invalid_id', '用法: ylf-todo done <id> [--note-append ...] [--link ...]')
        const links = buildLinks(values.link, values['link-title'])
        const { snapshot } = await client.getPersonalSnapshot()
        const scopedTasks = scopePersonalTasks(snapshot, personalTarget)
        const result = await client.updatePersonalTask(idOrPrefix, {
          status: 'completed',
          ...(values['note-append']
            ? { noteAppend: values['note-append'] }
            : {}),
          ...(links.length
            ? { addLinks: links }
            : {}),
        }, { scopedTasks })
        emit({ scope: 'personal', record: result.record }, `已完成: ${formatPersonalTaskSummary(result.record)}`)
        return 0
      }

      if (command === 'update') {
        const idOrPrefix = positionals[1]
        if (!idOrPrefix)
          throw new YunleTodoError(400, 'invalid_id', '用法: ylf-todo update <id> [...]')
        if (values.assign !== undefined)
          throw new YunleTodoError(400, 'invalid_args', '个人待办不支持 --assign')
        const links = buildLinks(values.link, values['link-title'])
        const importance = values.important
          ? 'high'
          : values.low
            ? 'low'
            : values.normal
              ? 'normal'
              : undefined
        const dueDateTime = values.due !== undefined
          ? (values.due === 'none'
              ? null
              : {
                  dateTime: values.due.trim(),
                })
          : undefined
        const { snapshot } = await client.getPersonalSnapshot()
        const scopedTasks = scopePersonalTasks(snapshot, personalTarget)
        const result = await client.updatePersonalTask(idOrPrefix, {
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
          ...(values['note-append'] !== undefined
            ? { noteAppend: values['note-append'] }
            : {}),
          ...(values['note-replace'] !== undefined
            ? { noteReplace: values['note-replace'] }
            : {}),
          ...(dueDateTime !== undefined
            ? { dueDateTime }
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
        }, { scopedTasks })
        emit({ scope: 'personal', record: result.record }, `已更新: ${formatPersonalTaskSummary(result.record)}`)
        return 0
      }

      if (command === 'step') {
        const idOrPrefix = positionals[1]
        const action = positionals[2]
        const arg = positionals.slice(3).join(' ').trim()
        if (!idOrPrefix || !action || !arg)
          throw new YunleTodoError(400, 'invalid_args', '用法: ylf-todo step <id> add|check|uncheck|remove <text|stepIdOrIndex>')
        const { snapshot } = await client.getPersonalSnapshot()
        const scopedTasks = scopePersonalTasks(snapshot, personalTarget)
        if (action === 'add') {
          const result = await client.updatePersonalTask(idOrPrefix, {
            addSteps: [arg],
          }, { scopedTasks })
          emit({ scope: 'personal', record: result.record }, `已添加子步骤: ${formatPersonalTaskSummary(result.record)}`)
          return 0
        }
        if (action !== 'check' && action !== 'uncheck' && action !== 'remove')
          throw new YunleTodoError(400, 'invalid_args', `未知的子步骤操作: ${action}（可选: add | check | uncheck | remove）`)
        const task = findPersonalTaskByIdOrPrefix(scopedTasks, idOrPrefix)
        const targetStep = resolvePersonalStepTarget(task, arg)
        const result = await client.updatePersonalTask(
          task.id,
          action === 'remove'
            ? (targetStep.stepId
                ? {
                    removeStepIds: [targetStep.stepId],
                  }
                : {
                    removeStepIndices: [targetStep.stepIndex],
                  })
            : {
                toggleSteps: [
                  {
                    ...(targetStep.stepId
                      ? { stepId: targetStep.stepId }
                      : { stepIndex: targetStep.stepIndex }),
                    isChecked: action === 'check',
                  },
                ],
              },
          {
            scopedTasks: [task],
          },
        )
        emit({ scope: 'personal', record: result.record }, `已更新子步骤: ${formatPersonalTaskSummary(result.record)}`)
        return 0
      }

      if (command === 'delete' || command === 'rm') {
        const idOrPrefix = positionals[1]
        if (!idOrPrefix)
          throw new YunleTodoError(400, 'invalid_id', '用法: ylf-todo delete <id> [--mutation-id <uuid>]')
        const { snapshot } = await client.getPersonalSnapshot()
        const scopedTasks = scopePersonalTasks(snapshot, personalTarget)
        const result = await client.deletePersonalTask(idOrPrefix, {
          scopedTasks,
          ...(values['mutation-id']
            ? { mutationId: values['mutation-id'] }
            : {}),
        })
        const deletedTitle = result.deletedTask.value?.title ?? result.deletedTask.id
        emit(
          { scope: 'personal', record: result.record, deletedTask: result.deletedTask },
          `已删除个人待办: ${deletedTitle} (${result.deletedTask.id})`,
        )
        return 0
      }

      throw new YunleTodoError(400, 'unknown_command', `未知命令: ${command}。运行 ylf-todo --help 查看帮助。`)
    }

    const binding = sharedBinding!

    if (command === 'tasks') {
      const snapResult = await client.getSharedListSnapshot(binding.sharedListId)
      if (!snapResult.modified)
        throw new YunleTodoError(500, 'unexpected_not_modified', '未能获取共享清单快照')
      const snapshot = snapResult.snapshot
      let tasks = snapshot.tasks.filter(t => t.value !== null && t.deletedAt === null)
      if (binding.tag)
        tasks = filterTasksByTag(tasks, binding.tag)
      if (!values.all && !values.status)
        tasks = tasks.filter(t => t.value?.status !== 'completed')
      if (values.status) {
        const statuses = new Set(values.status.split(',').map(parseTodoStatus))
        tasks = tasks.filter(t => t.value && statuses.has(t.value.status))
      }
      if (values.assignee) {
        const targetUid = values.assignee === 'me'
          ? session.uid
          : values.assignee.trim()
        tasks = tasks.filter(t => t.value?.assigneeUid === targetUid)
      }
      const header = `${snapshot.list.title}${binding.tag
        ? ` (#${binding.tag})`
        : ''} · ${tasks.length} 项`
      const text = tasks.length === 0
        ? `${header}\n(无匹配待办)`
        : `${header}\n${tasks.map(formatTaskSummary).join('\n')}`
      emit({ list: snapshot.list, tag: binding.tag ?? null, tasks }, text)
      return 0
    }

    if (command === 'show') {
      const idOrPrefix = positionals[1]
      if (!idOrPrefix)
        throw new YunleTodoError(400, 'invalid_id', '用法: ylf-todo show <id>')
      const snapResult = await client.getSharedListSnapshot(binding.sharedListId)
      if (!snapResult.modified)
        throw new YunleTodoError(500, 'unexpected_not_modified', '未能获取共享清单快照')
      const task = findTaskByIdOrPrefix(snapResult.snapshot, idOrPrefix)
      emit({ list: snapResult.snapshot.list, task }, formatTaskDetail(task))
      return 0
    }

    if (command === 'add') {
      const title = positionals.slice(1).join(' ').trim()
      if (!title)
        throw new YunleTodoError(400, 'invalid_title', '用法: ylf-todo add <title> [...]')
      const tagInputs: string[] = []
      if (binding.tag)
        tagInputs.push(binding.tag)
      if (values.tag)
        tagInputs.push(...values.tag)
      const tags = tagInputs.length > 0
        ? normalizeTags(tagInputs)
        : undefined
      const explicitMutationId = values['mutation-id']
        ? assertUuid(values['mutation-id'], 'mutationId')
        : undefined
      const explicitTaskId = values['task-id']
        ? assertUuid(values['task-id'], 'taskId')
        : undefined
      const stableTaskId = explicitTaskId ?? (explicitMutationId
        ? deterministicUuid(`${explicitMutationId}:task`)
        : undefined)
      const links = buildLinks(values.link, values['link-title'], explicitMutationId)
      const steps = values.step?.map((displayName, idx) => ({
        id: explicitMutationId
          ? deterministicUuid(`${explicitMutationId}:step:${idx}:${displayName.trim()}`)
          : randomUUID(),
        displayName: displayName.trim(),
        isChecked: false,
      }))
      const taskValue: SharedTaskValue = {
        title,
        status: 'notStarted',
        ...(values.important
          ? { importance: 'high' }
          : values.low
            ? { importance: 'low' }
            : {}),
        ...(values.note
          ? {
              body: { content: values.note, contentType: 'text' },
            }
          : {}),
        ...(values.due
          ? {
              dueDateTime: {
                dateTime: values.due.trim(),
              },
            }
          : {}),
        ...(steps?.length
          ? { checklistItems: steps }
          : {}),
        ...(links.length
          ? { linkedResources: links }
          : {}),
        ...(tags?.length
          ? { tags }
          : {}),
        ...(values['assign-me']
          ? { assigneeUid: session.uid }
          : {}),
      }
      const result = await client.createSharedTask(binding.sharedListId, taskValue, {
        ...(stableTaskId
          ? { taskId: stableTaskId }
          : {}),
        ...(explicitMutationId
          ? { mutationId: explicitMutationId }
          : {}),
      })
      emit(result, `已创建待办: ${formatTaskSummary(result.task)}`)
      return 0
    }

    if (command === 'start') {
      const idOrPrefix = positionals[1]
      if (!idOrPrefix)
        throw new YunleTodoError(400, 'invalid_id', '用法: ylf-todo start <id>')
      const result = await client.updateSharedTask(binding.sharedListId, idOrPrefix, {
        status: 'inProgress',
        ...(!values['no-assign']
          ? { assignUid: session.uid }
          : {}),
      })
      emit(result, `已开始: ${formatTaskSummary(result.task)}`)
      return 0
    }

    if (command === 'wait') {
      const idOrPrefix = positionals[1]
      if (!idOrPrefix)
        throw new YunleTodoError(400, 'invalid_id', '用法: ylf-todo wait <id> [--note-append ...] [--link ...]')
      const links = buildLinks(values.link, values['link-title'])
      const result = await client.updateSharedTask(binding.sharedListId, idOrPrefix, {
        status: 'waitingOnOthers',
        ...(values['note-append']
          ? { noteAppend: values['note-append'] }
          : {}),
        ...(links.length
          ? { addLinks: links }
          : {}),
      })
      emit(result, `已提交待验收: ${formatTaskSummary(result.task)}`)
      return 0
    }

    if (command === 'done') {
      const idOrPrefix = positionals[1]
      if (!idOrPrefix)
        throw new YunleTodoError(400, 'invalid_id', '用法: ylf-todo done <id> [--note-append ...] [--link ...]')
      const links = buildLinks(values.link, values['link-title'])
      const result = await client.updateSharedTask(binding.sharedListId, idOrPrefix, {
        status: 'completed',
        ...(values['note-append']
          ? { noteAppend: values['note-append'] }
          : {}),
        ...(links.length
          ? { addLinks: links }
          : {}),
      })
      emit(result, `已完成: ${formatTaskSummary(result.task)}`)
      return 0
    }

    if (command === 'update') {
      const idOrPrefix = positionals[1]
      if (!idOrPrefix)
        throw new YunleTodoError(400, 'invalid_id', '用法: ylf-todo update <id> [...]')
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
        ? (values.due === 'none'
            ? null
            : {
                dateTime: values.due.trim(),
              })
        : undefined
      const result = await client.updateSharedTask(binding.sharedListId, idOrPrefix, {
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
        ...(values['note-append'] !== undefined
          ? { noteAppend: values['note-append'] }
          : {}),
        ...(values['note-replace'] !== undefined
          ? { noteReplace: values['note-replace'] }
          : {}),
        ...(dueDateTime !== undefined
          ? { dueDateTime }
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
      })
      emit(result, `已更新: ${formatTaskSummary(result.task)}`)
      return 0
    }

    if (command === 'step') {
      const idOrPrefix = positionals[1]
      const action = positionals[2]
      const arg = positionals.slice(3).join(' ').trim()
      if (!idOrPrefix || !action || !arg)
        throw new YunleTodoError(400, 'invalid_args', '用法: ylf-todo step <id> add|check|uncheck|remove <text|stepIdOrIndex>')
      if (action === 'add') {
        const result = await client.updateSharedTask(binding.sharedListId, idOrPrefix, {
          addSteps: [arg],
        })
        emit(result, `已添加子步骤: ${formatTaskSummary(result.task)}`)
        return 0
      }
      if (action !== 'check' && action !== 'uncheck' && action !== 'remove')
        throw new YunleTodoError(400, 'invalid_args', `未知的子步骤操作: ${action}（可选: add | check | uncheck | remove）`)

      // Resolve positional step index to immutable step.id before issuing the mutation (prevents M4 index shift bug).
      const snapResult = await client.getSharedListSnapshot(binding.sharedListId)
      if (!snapResult.modified)
        throw new YunleTodoError(500, 'unexpected_not_modified', '未能获取共享清单快照')
      const task = findTaskByIdOrPrefix(snapResult.snapshot, idOrPrefix)
      const stepId = resolveStepId(task, arg)
      const result = await client.updateSharedTask(
        binding.sharedListId,
        task.id,
        action === 'remove'
          ? {
              removeStepIds: [stepId],
            }
          : {
              toggleSteps: [
                { stepId, isChecked: action === 'check' },
              ],
            },
        { baseSnapshot: snapResult.snapshot },
      )
      emit(result, `已更新子步骤: ${formatTaskSummary(result.task)}`)
      return 0
    }

    if (command === 'delete' || command === 'rm') {
      const idOrPrefix = positionals[1]
      if (!idOrPrefix)
        throw new YunleTodoError(400, 'invalid_id', '用法: ylf-todo delete <id> [--mutation-id <uuid>]')
      const result = await client.deleteSharedTask(binding.sharedListId, idOrPrefix, {
        ...(values['mutation-id']
          ? { mutationId: values['mutation-id'] }
          : {}),
      })
      const deletedTitle = result.deletedTask.value?.title ?? result.deletedTask.id
      emit(result, `已删除待办: ${deletedTitle} (${result.deletedTask.id})`)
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
