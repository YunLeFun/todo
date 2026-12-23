import type { YunleTodoClient } from './client.js'
import type {
  ListFeatures,
  PersonalSnapshot,
  PersonalTaskRecord,
  PersonalTaskValue,
  SafeLinkInput,
  SafeTaskUpdateSpec,
  SharedListSnapshot,
  SharedTaskRecord,
  SharedTaskValue,
  TodoStatus,
  UnifiedTaskPresentation,
} from './types.js'
import { randomUUID } from 'node:crypto'
import {
  filterPersonalTasksByTag,
  filterTasksByTag,
  findPersonalTaskByIdOrPrefix,
  findTaskByIdOrPrefix,
  resolvePersonalStepTarget,
  resolveStepId,
} from './client.js'
import { YunleTodoError } from './types.js'
import {
  deterministicUuid,
  normalizePersonalTags,
  normalizeTags,
  parseTodoStatus,
} from './validation.js'

export type TaskTarget
  = | {
    scope: 'personal'
    inbox?: boolean
    listId?: string
    listTitle?: string
    tag?: string
  }
  | {
    scope: 'shared'
    listId: string
    listTitle?: string
    tag?: string
  }

export interface AddTaskCommandInput {
  title: string
  note?: string
  steps?: string[]
  links?: SafeLinkInput[]
  tags?: string[]
  importance?: 'low' | 'normal' | 'high'
  due?: string
  assignMeUid?: string
  taskId?: string
  mutationId?: string
}

export interface TaskAdapter {
  readonly target: TaskTarget
  readonly features: ListFeatures
  listTasks: (options: { all?: boolean, statusCsv?: string, assignee?: string, currentUid: string }) => Promise<{
    header: string
    json: Record<string, unknown>
    tasks: UnifiedTaskPresentation[]
  }>
  getTask: (idOrPrefix: string) => Promise<{
    json: Record<string, unknown>
    task: UnifiedTaskPresentation
  }>
  addTask: (input: AddTaskCommandInput) => Promise<{
    json: Record<string, unknown>
    task: UnifiedTaskPresentation
  }>
  updateTask: (idOrPrefix: string, spec: SafeTaskUpdateSpec) => Promise<{
    json: Record<string, unknown>
    task: UnifiedTaskPresentation
  }>
  stepTask: (idOrPrefix: string, action: 'add' | 'check' | 'uncheck' | 'remove', arg: string) => Promise<{
    json: Record<string, unknown>
    task: UnifiedTaskPresentation
  }>
  deleteTask: (idOrPrefix: string, options?: { mutationId?: string }) => Promise<{
    json: Record<string, unknown>
    deletedTask: UnifiedTaskPresentation
  }>
}

const STATUS_LABELS: Record<TodoStatus, string> = {
  notStarted: '未开始',
  inProgress: '进行中',
  waitingOnOthers: '待验收',
  deferred: '已延期',
  completed: '已完成',
}

export const PERSONAL_FEATURES: ListFeatures = {
  supportsAssignee: false,
  supportsAttachments: true,
  supportsReminders: true,
  supportsRecurrence: true,
  supportsMyDay: true,
  supportsGroupTags: false,
}

export const SHARED_FEATURES: ListFeatures = {
  supportsAssignee: true,
  supportsAttachments: false,
  supportsReminders: false,
  supportsRecurrence: false,
  supportsMyDay: false,
  supportsGroupTags: true,
}

function toPersonalPresentation(task: PersonalTaskRecord, listTitle?: string): UnifiedTaskPresentation {
  const v = task.value
  const bodyContent = v?.body
    ? (typeof v.body === 'string'
        ? v.body
        : v.body.content)
    : undefined
  return {
    scope: 'personal',
    id: task.id,
    version: task.version,
    title: v?.title ?? '',
    status: v?.status ?? 'notStarted',
    importance: v?.importance ?? 'normal',
    ...(listTitle
      ? { listTitle }
      : {}),
    ...(v?.tags?.length
      ? { tags: v.tags }
      : {}),
    ...(v?.dueDateTime?.dateTime
      ? { dueDateTime: v.dueDateTime.dateTime }
      : {}),
    ...(v?.completedDateTime?.dateTime
      ? { completedDateTime: v.completedDateTime.dateTime }
      : {}),
    ...(bodyContent
      ? { bodyContent }
      : {}),
    ...(v?.checklistItems?.length
      ? { checklistItems: v.checklistItems }
      : {}),
    ...(v?.linkedResources?.length
      ? { linkedResources: v.linkedResources }
      : {}),
    permissions: {
      canEdit: v !== null && task.deletedAt === null,
      canDelete: v !== null && task.deletedAt === null,
    },
  }
}

function toSharedPresentation(task: SharedTaskRecord): UnifiedTaskPresentation {
  const v = task.value
  return {
    scope: 'shared',
    id: task.id,
    version: task.version,
    title: v?.title ?? '',
    status: v?.status ?? 'notStarted',
    importance: v?.importance ?? 'normal',
    ...(v?.tags?.length
      ? { tags: v.tags }
      : {}),
    ...(v?.assigneeUid
      ? { assigneeUid: v.assigneeUid }
      : {}),
    ...(v?.dueDateTime?.dateTime
      ? { dueDateTime: v.dueDateTime.dateTime }
      : {}),
    ...(task.completedAt
      ? { completedDateTime: task.completedAt }
      : {}),
    ...(v?.body?.content
      ? { bodyContent: v.body.content }
      : {}),
    ...(v?.checklistItems?.length
      ? { checklistItems: v.checklistItems }
      : {}),
    ...(v?.linkedResources?.length
      ? { linkedResources: v.linkedResources }
      : {}),
    permissions: {
      canEdit: v !== null && task.deletedAt === null,
      canDelete: v !== null && task.deletedAt === null && task.canDelete !== false,
    },
  }
}

export function formatUnifiedTaskSummary(task: UnifiedTaskPresentation, options: { showListLabel?: boolean } = {}): string {
  const status = STATUS_LABELS[task.status] ?? task.status
  const tags = task.tags?.length
    ? ` ${task.tags.map(t => `#${t.replace(/^[\s#＃]+/, '')}`).join(' ')}`
    : ''
  const steps = task.checklistItems?.length
    ? ` [${task.checklistItems.filter(s => s.isChecked).length}/${task.checklistItems.length}]`
    : ''
  const star = task.importance === 'high'
    ? ' ★'
    : ''
  const listLabel = options.showListLabel && task.listTitle
    ? ` [${task.listTitle}]`
    : ''
  return `${task.id.slice(0, 8)} [${status}]${star} ${task.title}${listLabel}${tags}${steps}`
}

export function formatUnifiedTaskDetail(task: UnifiedTaskPresentation): string {
  const lines = [
    `ID: ${task.id} (v${task.version})`,
    `标题: ${task.title}`,
  ]
  if (task.listTitle)
    lines.push(`清单: ${task.listTitle}`)
  lines.push(`状态: ${STATUS_LABELS[task.status] ?? task.status} (${task.status})`)
  lines.push(`重要度: ${task.importance}`)
  if (task.tags?.length)
    lines.push(`标签: ${task.tags.map(t => `#${t.replace(/^[\s#＃]+/, '')}`).join(' ')}`)
  if (task.assigneeUid)
    lines.push(`负责人: ${task.assigneeUid}`)
  if (task.dueDateTime)
    lines.push(`截止: ${task.dueDateTime}`)
  if (task.completedDateTime)
    lines.push(`完成于: ${task.completedDateTime}`)
  if (task.bodyContent)
    lines.push(`\n备注:\n${task.bodyContent}`)
  if (task.checklistItems?.length) {
    lines.push('\n子步骤:')
    task.checklistItems.forEach((step, idx) => {
      const idSuffix = step.id
        ? ` (${step.id.slice(0, 8)})`
        : ''
      lines.push(`  ${idx + 1}. [${step.isChecked ? 'x' : ' '}] ${step.displayName}${idSuffix}`)
    })
  }
  if (task.linkedResources?.length) {
    lines.push('\n参考链接:')
    for (const link of task.linkedResources) {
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
  target: Extract<TaskTarget, { scope: 'personal' }>,
): PersonalTaskRecord[] {
  if (target.inbox)
    return snapshot.tasks.filter(t => !t.value?.listId)
  if (target.listId)
    return snapshot.tasks.filter(t => t.value?.listId === target.listId)
  return snapshot.tasks
}

export function createPersonalTaskAdapter(
  client: YunleTodoClient,
  target: Extract<TaskTarget, { scope: 'personal' }>,
): TaskAdapter {
  return {
    target,
    features: PERSONAL_FEATURES,
    async listTasks({ all, statusCsv, assignee }) {
      if (assignee)
        throw new YunleTodoError(400, 'invalid_args', '个人待办不支持 --assignee 筛选')
      const { snapshot } = await client.getPersonalSnapshot()
      const listTitleMap = new Map(snapshot.listSummaries.map(l => [l.id, l.title]))
      let tasks = scopePersonalTasks(snapshot, target)
      if (target.tag)
        tasks = filterPersonalTasksByTag(tasks, target.tag)
      if (!all && !statusCsv)
        tasks = tasks.filter(t => t.value?.status !== 'completed')
      if (statusCsv) {
        const statuses = new Set(statusCsv.split(',').map(parseTodoStatus))
        tasks = tasks.filter(t => t.value && statuses.has(t.value.status))
      }
      const scopeTitle = target.inbox
        ? '收件箱'
        : target.listId
          ? (listTitleMap.get(target.listId) ?? target.listTitle ?? target.listId)
          : '个人待办'
      const header = `${scopeTitle}${target.tag
        ? ` (#${target.tag})`
        : ''} · ${tasks.length} 项`
      return {
        header,
        json: {
          scope: 'personal',
          inbox: Boolean(target.inbox),
          listId: target.listId ?? null,
          tag: target.tag ?? null,
          tasks,
        },
        tasks: tasks.map(t => toPersonalPresentation(
          t,
          t.value?.listId
            ? (listTitleMap.get(t.value.listId) ?? t.value.listId)
            : '收件箱',
        )),
      }
    },
    async getTask(idOrPrefix) {
      const { snapshot } = await client.getPersonalSnapshot()
      const listTitleMap = new Map(snapshot.listSummaries.map(l => [l.id, l.title]))
      const task = findPersonalTaskByIdOrPrefix(scopePersonalTasks(snapshot, target), idOrPrefix)
      const listTitle = task.value?.listId
        ? (listTitleMap.get(task.value.listId) ?? task.value.listId)
        : '收件箱'
      return {
        json: { scope: 'personal', task },
        task: toPersonalPresentation(task, listTitle),
      }
    },
    async addTask(input) {
      if (input.assignMeUid)
        throw new YunleTodoError(400, 'invalid_args', '个人待办不支持 --assign-me')
      const tagInputs = [
        ...(target.tag
          ? [target.tag]
          : []),
        ...(input.tags ?? []),
      ]
      const tags = tagInputs.length > 0
        ? normalizePersonalTags(tagInputs)
        : undefined
      const stableTaskId = input.taskId ?? (input.mutationId
        ? deterministicUuid(`${input.mutationId}:task`)
        : undefined)
      const steps = input.steps?.map((displayName, idx) => ({
        id: input.mutationId
          ? deterministicUuid(`${input.mutationId}:step:${idx}:${displayName.trim()}`)
          : randomUUID(),
        displayName: displayName.trim(),
        isChecked: false,
      }))
      const value: PersonalTaskValue = {
        title: input.title,
        status: 'notStarted',
        ...(target.listId
          ? { listId: target.listId }
          : {}),
        ...(input.importance && input.importance !== 'normal'
          ? { importance: input.importance }
          : {}),
        ...(input.note
          ? {
              body: { content: input.note, contentType: 'text' },
            }
          : {}),
        ...(input.due
          ? {
              dueDateTime: {
                dateTime: input.due.trim(),
              },
            }
          : {}),
        ...(steps?.length
          ? { checklistItems: steps }
          : {}),
        ...(input.links?.length
          ? { linkedResources: input.links }
          : {}),
        ...(tags?.length
          ? { tags }
          : {}),
      }
      const result = await client.createPersonalTask(value, {
        ...(stableTaskId
          ? { taskId: stableTaskId }
          : {}),
        ...(input.mutationId
          ? { mutationId: input.mutationId }
          : {}),
      })
      return {
        json: { scope: 'personal', record: result.record },
        task: toPersonalPresentation(result.record),
      }
    },
    async updateTask(idOrPrefix, spec) {
      if (spec.assignUid !== undefined)
        throw new YunleTodoError(400, 'invalid_args', '个人待办不支持 --assign')
      const { snapshot } = await client.getPersonalSnapshot()
      const result = await client.updatePersonalTask(idOrPrefix, spec, {
        scopedTasks: scopePersonalTasks(snapshot, target),
      })
      return {
        json: { scope: 'personal', record: result.record },
        task: toPersonalPresentation(result.record),
      }
    },
    async stepTask(idOrPrefix, action, arg) {
      const { snapshot } = await client.getPersonalSnapshot()
      const scopedTasks = scopePersonalTasks(snapshot, target)
      if (action === 'add') {
        const result = await client.updatePersonalTask(idOrPrefix, {
          addSteps: [arg],
        }, { scopedTasks })
        return {
          json: { scope: 'personal', record: result.record },
          task: toPersonalPresentation(result.record),
        }
      }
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
      return {
        json: { scope: 'personal', record: result.record },
        task: toPersonalPresentation(result.record),
      }
    },
    async deleteTask(idOrPrefix, options) {
      const { snapshot } = await client.getPersonalSnapshot()
      const result = await client.deletePersonalTask(idOrPrefix, {
        scopedTasks: scopePersonalTasks(snapshot, target),
        ...(options?.mutationId
          ? { mutationId: options.mutationId }
          : {}),
      })
      return {
        json: { scope: 'personal', record: result.record, deletedTask: result.deletedTask },
        deletedTask: toPersonalPresentation(result.deletedTask),
      }
    },
  }
}

export function createSharedTaskAdapter(
  client: YunleTodoClient,
  target: Extract<TaskTarget, { scope: 'shared' }>,
): TaskAdapter {
  const fetchSnapshot = async (): Promise<SharedListSnapshot> => {
    const snapResult = await client.getSharedListSnapshot(target.listId)
    if (!snapResult.modified)
      throw new YunleTodoError(500, 'unexpected_not_modified', '未能获取共享清单快照')
    return snapResult.snapshot
  }

  return {
    target,
    features: SHARED_FEATURES,
    async listTasks({ all, statusCsv, assignee, currentUid }) {
      const snapshot = await fetchSnapshot()
      let tasks = snapshot.tasks.filter(t => t.value !== null && t.deletedAt === null)
      if (target.tag)
        tasks = filterTasksByTag(tasks, target.tag)
      if (!all && !statusCsv)
        tasks = tasks.filter(t => t.value?.status !== 'completed')
      if (statusCsv) {
        const statuses = new Set(statusCsv.split(',').map(parseTodoStatus))
        tasks = tasks.filter(t => t.value && statuses.has(t.value.status))
      }
      if (assignee) {
        const targetUid = assignee === 'me'
          ? currentUid
          : assignee.trim()
        tasks = tasks.filter(t => t.value?.assigneeUid === targetUid)
      }
      const header = `${snapshot.list.title}${target.tag
        ? ` (#${target.tag})`
        : ''} · ${tasks.length} 项`
      return {
        header,
        json: { list: snapshot.list, tag: target.tag ?? null, tasks },
        tasks: tasks.map(toSharedPresentation),
      }
    },
    async getTask(idOrPrefix) {
      const snapshot = await fetchSnapshot()
      const task = findTaskByIdOrPrefix(snapshot, idOrPrefix)
      return {
        json: { list: snapshot.list, task },
        task: toSharedPresentation(task),
      }
    },
    async addTask(input) {
      const tagInputs = [
        ...(target.tag
          ? [target.tag]
          : []),
        ...(input.tags ?? []),
      ]
      const tags = tagInputs.length > 0
        ? normalizeTags(tagInputs)
        : undefined
      const stableTaskId = input.taskId ?? (input.mutationId
        ? deterministicUuid(`${input.mutationId}:task`)
        : undefined)
      const steps = input.steps?.map((displayName, idx) => ({
        id: input.mutationId
          ? deterministicUuid(`${input.mutationId}:step:${idx}:${displayName.trim()}`)
          : randomUUID(),
        displayName: displayName.trim(),
        isChecked: false,
      }))
      const value: SharedTaskValue = {
        title: input.title,
        status: 'notStarted',
        ...(input.importance && input.importance !== 'normal'
          ? { importance: input.importance }
          : {}),
        ...(input.note
          ? {
              body: { content: input.note, contentType: 'text' },
            }
          : {}),
        ...(input.due
          ? {
              dueDateTime: {
                dateTime: input.due.trim(),
              },
            }
          : {}),
        ...(steps?.length
          ? { checklistItems: steps }
          : {}),
        ...(input.links?.length
          ? { linkedResources: input.links }
          : {}),
        ...(tags?.length
          ? { tags }
          : {}),
        ...(input.assignMeUid
          ? { assigneeUid: input.assignMeUid }
          : {}),
      }
      const result = await client.createSharedTask(target.listId, value, {
        ...(stableTaskId
          ? { taskId: stableTaskId }
          : {}),
        ...(input.mutationId
          ? { mutationId: input.mutationId }
          : {}),
      })
      return {
        json: result as unknown as Record<string, unknown>,
        task: toSharedPresentation(result.task),
      }
    },
    async updateTask(idOrPrefix, spec) {
      const result = await client.updateSharedTask(target.listId, idOrPrefix, spec)
      return {
        json: result as unknown as Record<string, unknown>,
        task: toSharedPresentation(result.task),
      }
    },
    async stepTask(idOrPrefix, action, arg) {
      if (action === 'add') {
        const result = await client.updateSharedTask(target.listId, idOrPrefix, {
          addSteps: [arg],
        })
        return {
          json: result as unknown as Record<string, unknown>,
          task: toSharedPresentation(result.task),
        }
      }
      const snapshot = await fetchSnapshot()
      const task = findTaskByIdOrPrefix(snapshot, idOrPrefix)
      const stepId = resolveStepId(task, arg)
      const result = await client.updateSharedTask(
        target.listId,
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
        { baseSnapshot: snapshot },
      )
      return {
        json: result as unknown as Record<string, unknown>,
        task: toSharedPresentation(result.task),
      }
    },
    async deleteTask(idOrPrefix, options) {
      const result = await client.deleteSharedTask(target.listId, idOrPrefix, {
        ...(options?.mutationId
          ? { mutationId: options.mutationId }
          : {}),
      })
      return {
        json: result as unknown as Record<string, unknown>,
        deletedTask: toSharedPresentation(result.deletedTask),
      }
    },
  }
}

export function createTaskAdapter(client: YunleTodoClient, target: TaskTarget): TaskAdapter {
  return target.scope === 'personal'
    ? createPersonalTaskAdapter(client, target)
    : createSharedTaskAdapter(client, target)
}
