import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, nextTick } from 'vue'
import AccountMenu from '@/features/todos/AccountMenu.vue'
import { useTodoStore } from '@/features/todos/store'
import TaskListPane from '@/features/todos/TaskListPane.vue'
import { sharedTokenManager } from '../use-auth'

function setBrowserLocale(locale: 'zh-CN' | 'en-US') {
  Object.defineProperty(navigator, 'language', { configurable: true, value: locale })
  Object.defineProperty(navigator, 'languages', {
    configurable: true,
    value: [locale],
  })
}

function seedSessionEndedState() {
  sharedTokenManager.setSession('uid-reauth-ui', {
    access_token: 'at-initial',
    refresh_token: 'rt-initial',
    expires_in: 300,
  }, {
    name: '云游君',
    updatedAt: Date.now(),
  })
  const sessionId = sharedTokenManager.getSnapshot().sessionId!
  sharedTokenManager.markReauthRequired('uid-reauth-ui', sessionId, 'session_ended')
}

describe('localized reauth UI copy', () => {
  const originalLanguage = navigator.language
  const originalLanguages = navigator.languages

  beforeEach(() => {
    window.localStorage.clear()
    window.sessionStorage.clear()
    sharedTokenManager.clearSession()
  })

  afterEach(() => {
    Object.defineProperty(navigator, 'language', { configurable: true, value: originalLanguage })
    Object.defineProperty(navigator, 'languages', { configurable: true, value: originalLanguages })
    sharedTokenManager.clearSession()
    vi.restoreAllMocks()
  })

  it.each([
    {
      locale: 'zh-CN' as const,
      expectedBanner: '当前登录会话已失效',
      expectedButton: '重新授权',
      expectedMenuTitle: '授权已过期',
      expectedMenuSubtitle: '待发送 0 条本地保留',
    },
    {
      locale: 'en-US' as const,
      expectedBanner: 'Your sign-in session is no longer active',
      expectedButton: 'Re-authorize',
      expectedMenuTitle: 'Authorization expired',
      expectedMenuSubtitle: '0 pending changes kept locally',
    },
  ])('renders localized session_ended copy in $locale without raw server text', async ({
    locale,
    expectedBanner,
    expectedButton,
    expectedMenuTitle,
    expectedMenuSubtitle,
  }) => {
    setBrowserLocale(locale)
    seedSessionEndedState()

    const pinia = createPinia()
    setActivePinia(pinia)
    useTodoStore()

    const paneHost = document.body.appendChild(document.createElement('div'))
    const menuHost = document.body.appendChild(document.createElement('div'))
    const paneApp = createApp(TaskListPane, {
      onOpenSmartAdd: () => {},
      onOpenSidebar: () => {},
      onCopyCurrentListToShared: () => {},
    })
    const menuApp = createApp(AccountMenu, {
      onOpenMicrosoftImport: () => {},
      onOpenIntegrations: () => {},
      onOpenDownloads: () => {},
      onOpenAbout: () => {},
    })
    paneApp.use(pinia)
    menuApp.use(pinia)
    paneApp.mount(paneHost)
    menuApp.mount(menuHost)

    try {
      await nextTick()
      const banner = paneHost.querySelector('[data-testid="reauth-banner"]')
      expect(banner).not.toBeNull()
      expect(banner!.textContent).toContain(expectedBanner)
      expect(banner!.textContent).toContain(expectedButton)
      expect(banner!.textContent!.toLowerCase()).not.toContain('session not found')

      const trigger = menuHost.querySelector<HTMLButtonElement>('button')
      expect(trigger).not.toBeNull()
      trigger!.click()
      await nextTick()
      expect(menuHost.textContent).toContain(expectedMenuTitle)
      expect(menuHost.textContent).toContain(expectedMenuSubtitle)
      expect(menuHost.textContent!.toLowerCase()).not.toContain('session not found')
    }
    finally {
      paneApp.unmount()
      menuApp.unmount()
      paneHost.remove()
      menuHost.remove()
    }
  })
})
