import type { IntegrationCardPreview, TodoIntegrationScope } from './types'
import type { TodoListItem, TodoTaskItem } from '@/features/todos/store'
import { extractDueDateInput } from '@/features/sync'

export interface LocalCardPreviewInput {
  lists: TodoListItem[]
  tasks: TodoTaskItem[]
  todayKey: string
  scope: TodoIntegrationScope
  listId?: string
  maxItems: number
  titleOverride?: string
  now?: Date
}

const SCOPE_LABELS: Record<Exclude<TodoIntegrationScope, 'list'>, string> = {
  today: '我的一天',
  important: '重要待办',
  planned: '计划中',
  all: '全部待办',
}

function truncateText(input: string, maxChars: number): string {
  const normalized = input.replace(/\s+/g, ' ').trim()
  const chars = [...normalized]
  if (chars.length <= maxChars)
    return normalized
  return `${chars.slice(0, Math.max(1, maxChars - 1)).join('')}…`
}

function formatClock(now: Date): string {
  const hh = String(now.getHours()).padStart(2, '0')
  const mm = String(now.getMinutes()).padStart(2, '0')
  return `${hh}:${mm}`
}

/**
 * Compute a local e-ink text card preview matching the server `buildTodoCardSummary` layout.
 */
export function buildLocalDotCardPreview(input: LocalCardPreviewInput): IntegrationCardPreview {
  const maxItems = Math.min(10, Math.max(1, Math.trunc(input.maxItems || 5)))
  const listTitleMap = new Map(input.lists.map(list => [list.id, list.title]))

  const matched = input.tasks.filter(({ value }) => {
    switch (input.scope) {
      case 'today': {
        if (typeof value.myDayDate === 'string' && value.myDayDate.trim() === input.todayKey)
          return true
        const dueKey = extractDueDateInput(value)
        return Boolean(dueKey && dueKey <= input.todayKey)
      }
      case 'important':
        return value.importance === 'high'
      case 'planned':
        return Boolean(extractDueDateInput(value))
      case 'list':
        return Boolean(input.listId && value.listId === input.listId)
      case 'all':
      default:
        return true
    }
  })

  const completedCount = matched.filter(item => item.value.status === 'completed').length
  const openTasks = matched
    .filter(item => item.value.status !== 'completed')
    .sort((a, b) => {
      const aHigh = a.value.importance === 'high'
        ? 1
        : 0
      const bHigh = b.value.importance === 'high'
        ? 1
        : 0
      if (aHigh !== bHigh)
        return bHigh - aHigh

      const aDue = extractDueDateInput(a.value)
      const bDue = extractDueDateInput(b.value)
      if (aDue && bDue && aDue !== bDue) {
        return aDue < bDue
          ? -1
          : 1
      }
      if (Boolean(aDue) !== Boolean(bDue)) {
        return aDue
          ? -1
          : 1
      }

      if (a.updatedAt !== b.updatedAt) {
        return a.updatedAt > b.updatedAt
          ? -1
          : 1
      }
      return 0
    })

  const scopeLabel = input.scope === 'list'
    ? (listTitleMap.get(input.listId ?? '') || '待办清单')
    : SCOPE_LABELS[input.scope]

  const trimmedOverride = input.titleOverride?.trim()
  const title = trimmedOverride || (
    openTasks.length > 0
      ? `${scopeLabel} (${openTasks.length})`
      : `${scopeLabel} · 已清空`
  )

  let message: string
  if (openTasks.length === 0) {
    message = input.scope === 'today'
      ? '今日待办已全部完成'
      : '暂无未完成待办'
  }
  else {
    const visible = openTasks.slice(0, maxItems)
    const lines = visible.map(({ value }) => {
      const prefix = value.importance === 'high'
        ? '★ '
        : '☐ '
      const dueKey = extractDueDateInput(value)
      const overdueTag = dueKey && dueKey < input.todayKey
        ? ' [逾期]'
        : ''
      return `${prefix}${truncateText(value.title, 26)}${overdueTag}`
    })
    if (openTasks.length > visible.length)
      lines.push(`… 还有 ${openTasks.length - visible.length} 项`)
    message = lines.join('\n')
  }

  const timeLabel = formatClock(input.now ?? new Date())
  const total = matched.length
  const signature = total > 0
    ? `云待办 · ${completedCount}/${total} · ${timeLabel}`
    : `云待办 · ${timeLabel}`

  return {
    title,
    message,
    signature,
  }
}
