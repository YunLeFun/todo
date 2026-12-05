import type { SmartViewKey } from './store'

export type AccentTone = 'neutral' | 'blue'

export interface AccentStyleSpec {
  canvasClass: string
  iconBgClass: string
  iconTextClass: string
  ringStrokeVar: string
}

export interface SmartViewMeta extends AccentStyleSpec {
  key: SmartViewKey
  label: string
  icon: string
  emptyTitle: string
  emptyDescription: string
}

export const ACCENT_STYLES: Record<AccentTone, AccentStyleSpec> = {
  neutral: {
    canvasClass: 'canvas-tone-neutral',
    iconBgClass: 'bg-[var(--todo-well-bg)]',
    iconTextClass: 'text-fg-muted',
    ringStrokeVar: 'var(--ylf-c-brand)',
  },
  blue: {
    canvasClass: 'canvas-tone-blue',
    iconBgClass: 'bg-brand-soft',
    iconTextClass: 'text-brand',
    ringStrokeVar: 'var(--ylf-c-brand)',
  },
}

export const SMART_VIEW_LIST: SmartViewMeta[] = [
  {
    key: 'today',
    label: '我的一天',
    icon: 'i-lucide-sun',
    emptyTitle: '今天还没有安排任务',
    emptyDescription: '在上方快速添加今日目标，或点击右上角「今日建议」挑选待办',
    ...ACCENT_STYLES.neutral,
  },
  {
    key: 'important',
    label: '重要',
    icon: 'i-lucide-star',
    emptyTitle: '暂无星标重要待办',
    emptyDescription: '点击任意任务右侧星标，或在此直接添加高优先级事项',
    ...ACCENT_STYLES.neutral,
  },
  {
    key: 'planned',
    label: '计划中',
    icon: 'i-lucide-calendar-days',
    emptyTitle: '还没有安排截止日期的任务',
    emptyDescription: '为任务设置今天、明天或具体日期，日程会按时间线自动归类',
    ...ACCENT_STYLES.neutral,
  },
  {
    key: 'inbox',
    label: '收集箱',
    icon: 'i-lucide-inbox',
    emptyTitle: '收集箱已经清空',
    emptyDescription: '在上方写下接下来的想法或待办，支持断网编辑与多端同步',
    ...ACCENT_STYLES.neutral,
  },
  {
    key: 'all',
    label: '全部待办',
    icon: 'i-lucide-layers',
    emptyTitle: '所有待办都已妥当',
    emptyDescription: '当前工作区还没有待办事项，随时按 N 键快速记录',
    ...ACCENT_STYLES.neutral,
  },
  {
    key: 'completed',
    label: '已完成',
    icon: 'i-lucide-check-circle-2',
    emptyTitle: '还没有已完成的待办记录',
    emptyDescription: '勾选完成的任务会安静地归档在这里，方便随时回顾',
    ...ACCENT_STYLES.neutral,
  },
]

export const SMART_VIEW_META: Record<SmartViewKey, SmartViewMeta> = {
  today: SMART_VIEW_LIST[0],
  important: SMART_VIEW_LIST[1],
  planned: SMART_VIEW_LIST[2],
  inbox: SMART_VIEW_LIST[3],
  all: SMART_VIEW_LIST[4],
  completed: SMART_VIEW_LIST[5],
}
