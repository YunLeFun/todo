import type {
  AuthConfig,
  CredentialStore,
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
  filterTasksByTag,
  findTaskByIdOrPrefix,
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
import { assertUuid, deterministicUuid, normalizeTag, normalizeTags, parseTodoStatus } from './validation.js'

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
  lists                                  列出可访问的共享项目清单
  bind [listId] [--tag <tag>] [--repo] [--no-git-remote]
                                         绑定当前目录到共享清单（默认仅存本机，可选记录 Git remote）
  unbind [--repo]                        解除当前目录绑定

待办操作:
  tasks [--all] [--status <csv>] [--tag <tag>] [--assignee me|<uid>]
  show <id>                              查看待办详情（支持 ID 前缀）
  add <title> [--note <text>] [--step <text>...] [--link <url>...] [--link-title <t>...]
              [--tag <t>...] [--important] [--due <iso>] [--assign-me]
              [--task-id <uuid>] [--mutation-id <uuid>]
  start <id> [--no-assign]               标记进行中 (inProgress) 并默认指派给自己
  wait <id> [--note-append <text>] [--link <url>...] [--link-title <t>...]
                                         标记等待他人验收 (waitingOnOthers)
  done <id> [--note-append <text>] [--link <url>...] [--link-title <t>...]
                                         标记已完成 (completed)
  update <id> [--title ...] [--status ...] [--note-append ...] [--note-replace ...]
              [--link ...] [--link-title ...] [--tag-add ...] [--tag-remove ...]
              [--assign <uid|me|none>] [--important|--normal|--low] [--due <iso|none>]
  step <id> add <text> | check <step> | uncheck <step> | remove <step>

AI Skill:
  skill [--install] [--force]            输出内置 SKILL.md 或安装到 ~/.agents/skills/ylf-todo/

通用选项:
  --json                                 以 JSON 格式输出
  --list <uuid>                          临时指定共享清单 ID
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
      '当前目录尚未绑定共享清单。请先运行 ylf-todo lists 查看清单，再运行 ylf-todo bind <listId> --tag <tag>（或传 --list <listId>）。',
    )
  }
  if (binding.source === 'repo-untrusted') {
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
      const { lists, uid } = await client.listSharedLists()
      const text = lists.length === 0
        ? '暂无可访问的共享项目清单。'
        : lists.map((list: SharedListSummary) => `${list.id}  ${list.title}  (未完成 ${list.activeTaskCount} / 已完成 ${list.completedTaskCount} / 成员 ${list.memberCount})`).join('\n')
      emit({ uid, lists }, text)
      return 0
    }

    if (command === 'bind') {
      const rawListId = positionals[1] ?? values.list
      if (!rawListId)
        throw new YunleTodoError(400, 'invalid_id', '请指定要绑定的共享清单 ID：ylf-todo bind <listId> [--tag <tag>]')
      const listId = assertUuid(rawListId, 'listId')
      const tag = values.tag?.[0]
        ? normalizeTag(values.tag[0])
        : undefined
      const client = createClientForAuth(authConfig, store, env, options.fetchImpl)
      const { lists, uid } = await client.listSharedLists()
      const matched = lists.find(l => l.id === listId)
      if (!matched)
        throw new YunleTodoError(404, 'list_not_found', `当前账号无法访问共享清单: ${listId}`)
      const gitRemote = values['no-git-remote']
        ? null
        : detectGitRemote(cwd)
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

    // All remaining commands require a valid session and resolved shared list binding.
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
    ].includes(command)
    const flagTag = values.tag?.[0]
    const binding = await resolveBindingForCommand({
      cwd,
      bindingStore,
      flagListId: values.list,
      flagTag,
      apiOrigin: authConfig.apiOrigin,
      uid: session.uid,
      write: isWriteCommand,
      trustRepo: Boolean(values['trust-repo']),
    })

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
