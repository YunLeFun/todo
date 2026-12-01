import type { SmartViewKey } from './store'

export type AccentTone = 'blue' | 'sun' | 'cyan' | 'green' | 'coral' | 'pink'

export interface AccentStyleSpec {
  canvasClass: string
  iconBgClass: string
  iconTextClass: string
  activeNavClass: string
  dotClass: string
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
  blue: {
    canvasClass: 'canvas-tone-blue',
    iconBgClass: 'bg-accent-blue-soft',
    iconTextClass: 'text-accent-blue-text',
    activeNavClass: 'bg-accent-blue-soft text-accent-blue-text font-medium',
    dotClass: 'bg-palette-blue',
    ringStrokeVar: 'var(--ylf-palette-blue)',
  },
  sun: {
    canvasClass: 'canvas-tone-sun',
    iconBgClass: 'bg-accent-sun-soft',
    iconTextClass: 'text-accent-sun-text',
    activeNavClass: 'bg-accent-sun-soft text-accent-sun-text font-medium',
    dotClass: 'bg-palette-sun',
    ringStrokeVar: 'var(--ylf-palette-sun)',
  },
  cyan: {
    canvasClass: 'canvas-tone-cyan',
    iconBgClass: 'bg-accent-cyan-soft',
    iconTextClass: 'text-accent-cyan-text',
    activeNavClass: 'bg-accent-cyan-soft text-accent-cyan-text font-medium',
    dotClass: 'bg-palette-cyan',
    ringStrokeVar: 'var(--ylf-palette-cyan)',
  },
  green: {
    canvasClass: 'canvas-tone-green',
    iconBgClass: 'bg-accent-green-soft',
    iconTextClass: 'text-accent-green-text',
    activeNavClass: 'bg-accent-green-soft text-accent-green-text font-medium',
    dotClass: 'bg-palette-green',
    ringStrokeVar: 'var(--ylf-palette-green)',
  },
  coral: {
    canvasClass: 'canvas-tone-coral',
    iconBgClass: 'bg-accent-coral-soft',
    iconTextClass: 'text-accent-coral-text',
    activeNavClass: 'bg-accent-coral-soft text-accent-coral-text font-medium',
    dotClass: 'bg-palette-coral',
    ringStrokeVar: 'var(--ylf-palette-coral)',
  },
  pink: {
    canvasClass: 'canvas-tone-pink',
    iconBgClass: 'bg-accent-pink-soft',
    iconTextClass: 'text-accent-pink-text',
    activeNavClass: 'bg-accent-pink-soft text-accent-pink-text font-medium',
    dotClass: 'bg-palette-pink',
    ringStrokeVar: 'var(--ylf-palette-pink)',
  },
}

export const SMART_VIEW_LIST: SmartViewMeta[] = [
  {
    key: 'inbox',
    label: '收件箱',
    icon: 'i-lucide-inbox',
    emptyTitle: '收件箱已经清空',
    emptyDescription: '在上方写下接下来的想法或待办，支持断网编辑与多端同步',
    ...ACCENT_STYLES.blue,
  },
  {
    key: 'important',
    label: '重要',
    icon: 'i-lucide-star',
    emptyTitle: '暂无星标重要待办',
    emptyDescription: '点击任意任务右侧星标，或在此直接添加高优先级事项',
    ...ACCENT_STYLES.sun,
  },
  {
    key: 'planned',
    label: '计划中',
    icon: 'i-lucide-calendar-days',
    emptyTitle: '还没有安排截止日期的任务',
    emptyDescription: '为任务设置今天、明天或具体日期，日程会按时间线自动归类',
    ...ACCENT_STYLES.cyan,
  },
  {
    key: 'all',
    label: '全部待办',
    icon: 'i-lucide-layers',
    emptyTitle: '所有待办都已妥当',
    emptyDescription: '当前工作区还没有待办事项，随时按 N 键快速记录',
    ...ACCENT_STYLES.blue,
  },
  {
    key: 'completed',
    label: '已完成',
    icon: 'i-lucide-check-circle-2',
    emptyTitle: '还没有已完成的待办记录',
    emptyDescription: '勾选完成的任务会安静地归档在这里，方便随时回顾',
    ...ACCENT_STYLES.green,
  },
]

export const SMART_VIEW_META: Record<SmartViewKey, SmartViewMeta> = {
  inbox: SMART_VIEW_LIST[0],
  important: SMART_VIEW_LIST[1],
  planned: SMART_VIEW_LIST[2],
  all: SMART_VIEW_LIST[3],
  completed: SMART_VIEW_LIST[4],
}

const LIST_TONES: AccentTone[] = [
  'blue',
  'cyan',
  'green',
  'sun',
  'coral',
  'pink',
]

/**
 * Deterministically assign one of the 6 `@yunlefun/ui` palette tones to a custom list.
 */
export function getListAccentTone(seed: string): AccentTone {
  let hash = 0
  for (let i = 0; i < seed.length; i++) {
    hash = ((hash << 5) - hash + seed.charCodeAt(i)) | 0
  }
  return LIST_TONES[Math.abs(hash) % LIST_TONES.length]
}
