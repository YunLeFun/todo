export const DEFAULT_PRIVACY_POLICY_URL = 'https://www.yunle.fun/docs/privacy-policy'
export const OFFICIAL_WECHAT_ACCOUNT = '云乐坊工作室'

export interface YunleAppCatalogItem {
  id: 'yunlefun' | 'cook' | 'life' | 'todo'
  name: string
  subtitle: string
  websiteUrl: string
  iconClass: string
  badgeClass: string
}

export const YUNLE_APP_CATALOG: YunleAppCatalogItem[] = [
  {
    id: 'yunlefun',
    name: '云乐坊',
    subtitle: '云乐坊应用入口与统一账号中心',
    websiteUrl: 'https://apps.yunle.fun',
    iconClass: 'i-lucide-sparkles',
    badgeClass: 'bg-indigo-500/12 text-indigo-600 dark:text-indigo-400',
  },
  {
    id: 'cook',
    name: '云食册',
    subtitle: '有什么食材，就做什么菜',
    websiteUrl: 'https://cook.yunle.fun',
    iconClass: 'i-lucide-utensils',
    badgeClass: 'bg-orange-500/12 text-orange-600 dark:text-orange-400',
  },
  {
    id: 'life',
    name: '云生',
    subtitle: '把值得记住的生活瞬间做成纪念章',
    websiteUrl: 'https://life.yunle.fun',
    iconClass: 'i-lucide-star',
    badgeClass: 'bg-blue-500/12 text-blue-600 dark:text-blue-400',
  },
  {
    id: 'todo',
    name: '云待办',
    subtitle: '简洁、离线优先的跨端待办工作台',
    websiteUrl: 'https://todo.yunle.fun',
    iconClass: 'i-lucide-check-circle-2',
    badgeClass: 'bg-cyan-500/12 text-cyan-600 dark:text-cyan-400',
  },
]

export function getYunleAppCatalog(excludingId: YunleAppCatalogItem['id'] | null = 'todo'): YunleAppCatalogItem[] {
  if (!excludingId)
    return YUNLE_APP_CATALOG
  return YUNLE_APP_CATALOG.filter(item => item.id !== excludingId)
}

export type YunleSocialKind = 'wechat' | 'github' | 'x' | 'bilibili' | 'website'

export interface YunleSocialItem {
  id: YunleSocialKind
  title: string
  value?: string
  url?: string
  kind: YunleSocialKind
}

export const YUNLE_SOCIAL_ITEMS: YunleSocialItem[] = [
  {
    id: 'wechat',
    title: '微信公众号',
    value: OFFICIAL_WECHAT_ACCOUNT,
    kind: 'wechat',
  },
  {
    id: 'github',
    title: 'GitHub',
    value: 'YunLeFun',
    url: 'https://github.com/yunlefun',
    kind: 'github',
  },
  {
    id: 'x',
    title: 'X',
    value: '@yunlefun',
    url: 'https://x.com/yunlefun',
    kind: 'x',
  },
  {
    id: 'bilibili',
    title: '哔哩哔哩',
    value: OFFICIAL_WECHAT_ACCOUNT,
    url: 'https://space.bilibili.com/yunlefun',
    kind: 'bilibili',
  },
  {
    id: 'website',
    title: '云乐坊官网',
    url: 'https://www.yunle.fun',
    kind: 'website',
  },
]
