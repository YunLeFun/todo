import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, nextTick } from 'vue'
import { useAuth } from '@/features/auth'
import AccountMenu from '../AccountMenu.vue'
import { parseActionDeepLink, stripActionDeepLinkQuery } from '../action-deep-link'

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
    setActivePinia(createPinia())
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
})
