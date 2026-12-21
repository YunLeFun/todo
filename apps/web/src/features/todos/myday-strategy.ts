export type MyDayDisplayStrategy = 'includeOverdue' | 'todayOnly' | 'manualOnly'

export interface MyDayDisplayStrategyMeta {
  key: MyDayDisplayStrategy
  shortLabel: string
  label: string
  description: string
}

export const MYDAY_STRATEGY_OPTIONS: ReadonlyArray<MyDayDisplayStrategyMeta> = [
  {
    key: 'includeOverdue',
    shortLabel: '手动 + 今日 + 逾期',
    label: '手动 + 今日 + 逾期',
    description: '手动加入、今天到期与已逾期（默认）',
  },
  {
    key: 'todayOnly',
    shortLabel: '手动 + 仅今日到期',
    label: '手动 + 仅今日到期',
    description: '手动加入与今天到期（不含历史逾期）',
  },
  {
    key: 'manualOnly',
    shortLabel: '仅手动加入',
    label: '仅手动加入',
    description: '仅显示手动加入「我的一天」的待办',
  },
]

export const MYDAY_STRATEGY_STORAGE_KEY = 'yunle:todo:myday-strategy'

const VALID_STRATEGIES = new Set<MyDayDisplayStrategy>([
  'includeOverdue',
  'todayOnly',
  'manualOnly',
])

export interface StorageLike {
  getItem: (key: string) => string | null
  setItem: (key: string, value: string) => void
}

function getDefaultStorage(): StorageLike | null {
  if (typeof window === 'undefined')
    return null
  try {
    return window.localStorage
  }
  catch {
    return null
  }
}

export function parseMyDayDisplayStrategy(raw: unknown): MyDayDisplayStrategy {
  if (typeof raw === 'string' && VALID_STRATEGIES.has(raw as MyDayDisplayStrategy))
    return raw as MyDayDisplayStrategy
  return 'includeOverdue'
}

export function getMyDayStrategyMeta(strategy: MyDayDisplayStrategy): MyDayDisplayStrategyMeta {
  return MYDAY_STRATEGY_OPTIONS.find(option => option.key === strategy) ?? MYDAY_STRATEGY_OPTIONS[0]
}

export function loadMyDayDisplayStrategy(storage: StorageLike | null = getDefaultStorage()): MyDayDisplayStrategy {
  if (!storage)
    return 'includeOverdue'
  try {
    return parseMyDayDisplayStrategy(storage.getItem(MYDAY_STRATEGY_STORAGE_KEY))
  }
  catch {
    return 'includeOverdue'
  }
}

export function saveMyDayDisplayStrategy(
  strategy: MyDayDisplayStrategy,
  storage: StorageLike | null = getDefaultStorage(),
): void {
  if (!storage)
    return
  try {
    storage.setItem(MYDAY_STRATEGY_STORAGE_KEY, strategy)
  }
  catch {
    // Ignore quota / restricted storage errors
  }
}
