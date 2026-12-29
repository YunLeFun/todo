import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, nextTick } from 'vue'
import { sharedTokenManager, useAuth } from '@/features/auth'
import AccountMenu from '../AccountMenu.vue'
import { parseActionDeepLink, parseSharedTaskLink, stripActionDeepLinkQuery } from '../action-deep-link'
import { STARTUP_VIEW_STORAGE_KEY } from '../startup-view'
import { useTodoStore } from '../store'

function mountAccountMenu() {
  const pinia = createPinia()
  setActivePinia(pinia)

  const events: string[] = []
  const container = document.body.appendChild(document.createElement('div'))
  const outside = document.body.appendChild(document.createElement('button'))

  const app = createApp(AccountMenu, {
    onOpenMicrosoftImport: () => events.push('openMicrosoftImport'),
    onOpenIntegrations: () => events.push('openIntegrations'),
    onOpenDownloads: () => events.push('openDownloads'),
    onOpenAbout: () => events.push('openAbout'),
  })
  app.use(pinia)
  app.mount(container)

  return {
    container,
    outside,
    events,
    cleanup: () => {
      app.unmount()
      container.remove()
      outside.remove()
    },
  }
}

function getActiveMenu(container: HTMLElement): HTMLElement | null {
  return container.querySelector<HTMLElement>('[role="menu"]:not(.popover-pop-leave-active)')
}

describe('action deep link helpers', () => {
  it('parses supported action values and rejects unknown actions', () => {
    expect(parseActionDeepLink('?action=smart-add')).toBe('smart-add')
    expect(parseActionDeepLink('?action=microsoft-import')).toBe('microsoft-import')
    expect(parseActionDeepLink('?action=integrations')).toBe('integrations')
    expect(parseActionDeepLink('?foo=bar&action=integrations')).toBe('integrations')
    expect(parseActionDeepLink('?action=unknown')).toBeNull()
    expect(parseActionDeepLink('')).toBeNull()
  })

  it('strips only the action query parameter while preserving unrelated params', () => {
    expect(stripActionDeepLinkQuery('/', '?action=integrations')).toBe('/')
    expect(stripActionDeepLinkQuery('/', '?foo=1&action=integrations&bar=2')).toBe('/?foo=1&bar=2')
    expect(stripActionDeepLinkQuery('/workspace', '?action=microsoft-import')).toBe('/workspace')
  })
})

describe('accountMenu data & integrations submenu', () => {
  beforeEach(() => {
    window.localStorage.clear()
    setActivePinia(createPinia())
  })

  it.each(['none', 'summary', 'next-page'])('reuses the balance and retries only the failed request (%s)', async (failure) => {
    let summaryRequests = 0
    let firstPages = 0
    let nextPages = 0
    const signals: AbortSignal[] = []
    const request = vi.fn(async (url: string, init: RequestInit) => {
      if (init.signal)
        signals.push(init.signal)
      const base = { schemaVersion: 1, business: 'todo', uid: 'balance-user' }
      if (url.includes('/usage/summary')) {
        summaryRequests++
        if (failure === 'summary' && summaryRequests === 1)
          return new Response(null, { status: 503 })
        return Response.json({
          ...base,
          period: {
            kind: 'month',
            timeZone: 'Asia/Shanghai',
            startAt: 1,
            endAt: 2,
          },
          aiPoints: {
            netChargedMicroPoints: 1250,
            chargedMicroPoints: 1500,
            refundedMicroPoints: 250,
            transactionCount: 2,
          },
        })
      }
      if (url.includes('/usage/transactions')) {
        if (url.includes('cursor=more')) {
          nextPages++
          if (failure === 'next-page' && nextPages === 1)
            return new Response(null, { status: 503 })
        }
        else {
          firstPages++
        }
        const first = {
          id: '1',
          appId: 'todo',
          type: 'settle',
          scope: 's',
          chargedMicroPoints: 1500,
          availableDelta: 0,
          createdAt: 1,
        }
        const second = {
          ...first,
          id: '2',
          appId: 'todo-vision',
          type: 'refund',
          chargedMicroPoints: -250,
          availableDelta: 250,
        }
        return Response.json(url.includes('cursor=more')
          ? {
              ...base,
              items: [first, second],
              nextCursor: null,
            }
          : {
              ...base,
              items: [first],
              nextCursor: 'more',
            })
      }
      return Response.json({ uid: 'balance-user', coin: 23, availableMicroPoints: 12005 })
    })
    vi.stubGlobal('fetch', request)
    sharedTokenManager.setSession('balance-user', {
      access_token: 'test-token',
      refresh_token: 'test-refresh',
      expires_in: 3600,
    })
    const { container, cleanup } = mountAccountMenu()
    try {
      container.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]')!.click()
      await vi.waitFor(() => expect(container.textContent).toContain('AI 点数 12.005'))
      expect(container.textContent).toContain('云币 23')
      const button = (name: string) => [
        ...document.querySelectorAll('button'),
      ].find(el => el.textContent?.includes(name))
      const retry = async () => {
        await vi.waitFor(() => expect(button('加载失败，重试')).toBeDefined())
        button('加载失败，重试')!.click()
      }
      button('账户余额')!.click()
      if (failure === 'summary')
        await retry()
      await vi.waitFor(() => expect(document.body.textContent).toContain('AI 点数 1.25'))
      await vi.waitFor(() => expect(button('查看更多记录')).toBeDefined())
      button('查看更多记录')!.click()
      if (failure === 'next-page')
        await retry()
      await vi.waitFor(() => expect(document.body.textContent).toContain('+0.25'))
      expect(document.body.textContent?.match(/文字智能识别/g)).toHaveLength(1)
      expect(request.mock.calls.filter(([url]) => url.endsWith('/account/balances'))).toHaveLength(1)
      expect(summaryRequests).toBe(failure === 'summary'
        ? 2
        : 1)
      expect(firstPages).toBe(1)
      expect(nextPages).toBe(failure === 'next-page'
        ? 2
        : 1)
      expect(document.querySelector('a[href*="view=history"]')?.getAttribute('href'))
        .toBe('https://www.yunle.fun/wallet?view=history&asset=ai-points')
      sharedTokenManager.clearSession()
      await nextTick()
      expect(document.body.textContent).not.toContain('12.005')
      expect(signals.at(-1)?.aborted).toBe(true)
    }
    finally {
      cleanup()
      sharedTokenManager.clearSession()
      vi.unstubAllGlobals()
    }
  })

  it('never displays a late response for the previous account when the next lookup fails', async () => {
    let resolveFirst!: (value: Response) => void
    const first = new Promise<Response>((resolve) => {
      resolveFirst = resolve
    })
    const request = vi.fn((url: string, init: RequestInit) => {
      if (url !== 'https://api.yunle.fun/v1/account/balances')
        return Promise.resolve(new Response(null, { status: 503 }))
      if (new Headers(init.headers).get('Authorization') === 'Bearer first')
        return first
      return Promise.resolve(new Response(null, { status: 503 }))
    })
    vi.stubGlobal('fetch', request)
    const login = (id: string) => sharedTokenManager.setSession(id, {
      access_token: id,
      refresh_token: 'mock',
      expires_in: 3600,
    })
    login('first')
    const { container, cleanup } = mountAccountMenu()
    try {
      container.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]')!.click()
      await vi.waitFor(() => expect(request).toHaveBeenCalledWith('https://api.yunle.fun/v1/account/balances', expect.anything()))
      login('second')
      await nextTick()
      resolveFirst(new Response(JSON.stringify({ uid: 'first', coin: 123, availableMicroPoints: 9000 })))
      await new Promise(resolve => setTimeout(resolve, 0))
      expect(container.textContent).toContain('AI 点数 —')
      expect(container.textContent).toContain('云币 —')
    }
    finally {
      cleanup()
      sharedTokenManager.clearSession()
      vi.unstubAllGlobals()
    }
  })

  it('does not fetch account data for a signed-in self-hosted deployment', async () => {
    const { config } = useAuth()
    const original = config.apiOrigin
    config.apiOrigin = 'https://nas.example'
    const request = vi.fn().mockResolvedValue(new Response(null, { status: 503 }))
    vi.stubGlobal('fetch', request)
    sharedTokenManager.setSession('self', { access_token: 'test', refresh_token: 'test', expires_in: 3600 })
    const { container, cleanup } = mountAccountMenu()
    try {
      container.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]')!.click()
      await nextTick()
      expect(container.textContent).not.toContain('账户余额')
      expect(request.mock.calls.some(([url]) => String(url).startsWith('https://api.yunle.fun/'))).toBe(false)
    }
    finally {
      cleanup()
      sharedTokenManager.clearSession()
      config.apiOrigin = original
      vi.unstubAllGlobals()
    }
  })

  it('copies only the configured API origin on a self-hosted instance', async () => {
    const { config } = useAuth()
    const original = config.apiOrigin
    const writeText = vi.fn().mockResolvedValue(undefined)
    vi.stubGlobal('navigator', {
      clipboard: { writeText },
      onLine: true,
    })
    config.apiOrigin = 'https://nas.example:8443'
    const { container, cleanup } = mountAccountMenu()
    try {
      container.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]')!.click()
      await nextTick()
      const menu = getActiveMenu(container)!
      expect(menu.textContent).toContain('登录自建账号同步')
      const copy = [
        ...menu.querySelectorAll('button'),
      ].find(button => button.textContent?.includes('复制同步服务地址'))!
      copy.click()
      expect(writeText).toHaveBeenCalledWith('https://nas.example:8443')
    }
    finally {
      cleanup()
      config.apiOrigin = original
      vi.unstubAllGlobals()
    }
  })

  it('moves backup, Microsoft migration, and Dot. e-ink into a secondary submenu and resets on reopen', async () => {
    const { container, events, cleanup } = mountAccountMenu()
    try {
      await nextTick()
      const trigger = container.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]')!
      expect(trigger).not.toBeNull()

      trigger.click()
      await nextTick()

      const rootMenu = getActiveMenu(container)!
      expect(rootMenu).not.toBeNull()
      expect(rootMenu.getAttribute('aria-label')).toBe('账号与数据操作')
      expect(rootMenu.textContent).toContain('数据与集成')
      expect(rootMenu.textContent).not.toContain('Dot. 墨水屏')
      expect(rootMenu.textContent).not.toContain('从微软 To Do 搬家')
      expect(rootMenu.textContent).not.toContain('导出 JSON 备份')
      expect(rootMenu.textContent).not.toContain('导入 JSON 备份')

      const dataIntegrationsBtn = [
        ...rootMenu.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'),
      ].find(item => item.textContent?.includes('数据与集成'))!
      expect(dataIntegrationsBtn).toBeDefined()

      dataIntegrationsBtn.click()
      await nextTick()

      const submenu = getActiveMenu(container)!
      expect(submenu.getAttribute('aria-label')).toBe('数据与集成')
      expect(submenu.textContent).toContain('导出 JSON 备份')
      expect(submenu.textContent).toContain('导入 JSON 备份')
      expect(submenu.textContent).toContain('从微软 To Do 搬家')
      expect(submenu.textContent).toContain('Dot. 墨水屏')

      const dotBtn = [
        ...submenu.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'),
      ].find(item => item.textContent?.includes('Dot. 墨水屏'))!
      dotBtn.click()
      await nextTick()

      expect(events).toEqual(['openIntegrations'])
      expect(trigger.getAttribute('aria-expanded')).toBe('false')
      expect(getActiveMenu(container)).toBeNull()

      // Reopening always starts on the root menu rather than the previous submenu.
      trigger.click()
      await nextTick()
      expect(trigger.getAttribute('aria-expanded')).toBe('true')
      const reopened = getActiveMenu(container)!
      expect(reopened.getAttribute('aria-label')).toBe('账号与数据操作')
      expect(reopened.textContent).not.toContain('Dot. 墨水屏')

      const reopenedSubTrigger = [
        ...reopened.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'),
      ].find(item => item.textContent?.includes('数据与集成'))!
      reopenedSubTrigger.click()
      await nextTick()

      const msBtn = [
        ...getActiveMenu(container)!.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'),
      ].find(item => item.textContent?.includes('从微软 To Do 搬家'))!
      msBtn.click()
      await nextTick()

      expect(events).toEqual(['openIntegrations', 'openMicrosoftImport'])
      expect(trigger.getAttribute('aria-expanded')).toBe('false')
      expect(getActiveMenu(container)).toBeNull()
    }
    finally {
      cleanup()
    }
  })

  it('supports ArrowRight/ArrowLeft submenu navigation, Escape restore, and outside-click reset', async () => {
    const { container, outside, cleanup } = mountAccountMenu()
    try {
      await nextTick()
      const trigger = container.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]')!

      trigger.click()
      await nextTick()

      const menu = getActiveMenu(container)!
      const dataBtn = [
        ...menu.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'),
      ].find(item => item.textContent?.includes('数据与集成'))!
      dataBtn.focus()
      menu.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))
      await nextTick()

      const activeSubmenu = getActiveMenu(container)!
      expect(activeSubmenu.getAttribute('aria-label')).toBe('数据与集成')
      const backBtn = activeSubmenu.querySelector<HTMLButtonElement>('[role="menuitem"]')!
      expect(backBtn.textContent).toContain('数据与集成')
      expect(document.activeElement).toBe(backBtn)

      activeSubmenu.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }),
      )
      await nextTick()

      const restoredRoot = getActiveMenu(container)!
      expect(restoredRoot.getAttribute('aria-label')).toBe('账号与数据操作')
      const restoredDataBtn = [
        ...restoredRoot.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'),
      ].find(item => item.textContent?.includes('数据与集成'))!
      expect(document.activeElement).toBe(restoredDataBtn)

      restoredRoot.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
      await nextTick()
      expect(trigger.getAttribute('aria-expanded')).toBe('false')
      expect(getActiveMenu(container)).toBeNull()
      expect(document.activeElement).toBe(trigger)

      // Clicking outside while in submenu closes and resets to root for next open.
      trigger.click()
      await nextTick()
      const dataBtnAgain = [
        ...getActiveMenu(container)!.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'),
      ].find(item => item.textContent?.includes('数据与集成'))!
      dataBtnAgain.click()
      await nextTick()
      expect(getActiveMenu(container)?.getAttribute('aria-label')).toBe('数据与集成')

      await new Promise(resolve => setTimeout(resolve, 0))
      outside.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))
      outside.click()
      await nextTick()
      expect(trigger.getAttribute('aria-expanded')).toBe('false')
      expect(getActiveMenu(container)).toBeNull()

      trigger.click()
      await nextTick()
      expect(trigger.getAttribute('aria-expanded')).toBe('true')
      expect(getActiveMenu(container)?.getAttribute('aria-label')).toBe('账号与数据操作')
    }
    finally {
      cleanup()
    }
  })

  it('supports opening startup-view submenu by click and keyboard and updates preference', async () => {
    const { container, cleanup } = mountAccountMenu()
    try {
      await nextTick()
      const store = useTodoStore()
      const trigger = container.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]')!
      trigger.click()
      await nextTick()

      const rootMenu = getActiveMenu(container)!
      const sound = rootMenu.querySelector<HTMLButtonElement>('[data-testid="completion-sound-toggle"]')!
      expect(sound.getAttribute('aria-checked')).toBe('true')
      sound.click()
      await nextTick()
      expect(sound.getAttribute('aria-checked')).toBe('false')
      expect(localStorage.getItem('ylf-todo-completion-sound')).toBe('false')
      sound.click()
      await nextTick()
      const startupTrigger = rootMenu.querySelector<HTMLButtonElement>('[data-testid="startup-view-trigger"]')!
      expect(startupTrigger.textContent).toContain('启动默认视图')
      expect(startupTrigger.textContent).toContain('我的一天')

      startupTrigger.focus()
      rootMenu.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))
      await nextTick()

      const submenu = getActiveMenu(container)!
      expect(submenu.getAttribute('aria-label')).toBe('启动默认视图')
      const lastOpt = submenu.querySelector<HTMLButtonElement>('[data-testid="startup-view-option-last"]')!
      const todayOpt = submenu.querySelector<HTMLButtonElement>('[data-testid="startup-view-option-today"]')!
      expect(todayOpt.getAttribute('aria-checked')).toBe('true')
      expect(lastOpt.getAttribute('aria-checked')).toBe('false')

      lastOpt.click()
      await nextTick()
      expect(store.startupView).toBe('last')
      expect(window.localStorage.getItem(STARTUP_VIEW_STORAGE_KEY)).toBe('last')
      expect(lastOpt.getAttribute('aria-checked')).toBe('true')
      expect(todayOpt.getAttribute('aria-checked')).toBe('false')

      submenu.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }))
      await nextTick()
      const restoredRoot = getActiveMenu(container)!
      const restoredStartupTrigger = restoredRoot.querySelector<HTMLButtonElement>('[data-testid="startup-view-trigger"]')!
      expect(document.activeElement).toBe(restoredStartupTrigger)
      expect(restoredStartupTrigger.textContent).toContain('上次打开的视图')

      // Switch to My Day display strategy submenu
      const strategyTrigger = restoredRoot.querySelector<HTMLButtonElement>('[data-testid="myday-strategy-menu-trigger"]')!
      expect(strategyTrigger.textContent).toContain('我的一天规则')
      strategyTrigger.focus()
      restoredRoot.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))
      await nextTick()

      const strategySubmenu = getActiveMenu(container)!
      expect(strategySubmenu.getAttribute('aria-label')).toBe('我的一天展示规则')
      const manualOpt = strategySubmenu.querySelector<HTMLButtonElement>('[data-testid="myday-strategy-option-manualOnly"]')!
      manualOpt.click()
      await nextTick()
      expect(store.myDayDisplayStrategy).toBe('manualOnly')
      expect(window.localStorage.getItem('yunle:todo:myday-strategy')).toBe('manualOnly')
      expect(manualOpt.getAttribute('aria-checked')).toBe('true')
    }
    finally {
      cleanup()
    }
  })
})

it('requires an unambiguous shared list and task pair', () => {
  const listId = crypto.randomUUID()
  const taskId = crypto.randomUUID()
  const params = new URLSearchParams({ scope: 'shared', listId, taskId })
  expect(parseSharedTaskLink(params)).toEqual({ listId, taskId })
  params.append('taskId', taskId)
  expect(parseSharedTaskLink(params)).toBeNull()
  params.delete('listId')
  expect(parseSharedTaskLink(params)).toBeNull()
})
