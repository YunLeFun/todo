import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApp, nextTick } from 'vue'
import {
  DEFAULT_GITHUB_RELEASES_URL,
  DEFAULT_GITHUB_REPO_URL,
  DEFAULT_IOS_TESTFLIGHT_URL,
  DEFAULT_LANDING_URL,
  setRuntimeConfigOverride,
} from '@/config/env'
import ClientDownloadsDialog from '../ClientDownloadsDialog.vue'

function mountDownloadsDialog() {
  const container = document.body.appendChild(document.createElement('div'))
  const app = createApp(ClientDownloadsDialog, {
    'open': true,
    'onUpdate:open': () => {},
  })
  app.mount(container)
  return {
    cleanup: () => {
      app.unmount()
      container.remove()
    },
  }
}

describe('clientDownloadsDialog', () => {
  afterEach(() => {
    setRuntimeConfigOverride(null)
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
  })

  it('shows default TestFlight link, landing page, and GitHub links when extra native URLs are unset', async () => {
    const { cleanup } = mountDownloadsDialog()
    try {
      await nextTick()
      const text = document.body.textContent ?? ''
      expect(text).toContain('下载云待办客户端')
      expect(text).toContain('加入 TestFlight 内测')
      expect(document.body.querySelector('[data-platform="ios"] svg')).not.toBeNull()
      expect(document.body.querySelector('[data-platform="android"] svg')).not.toBeNull()

      const links = [
        ...document.body.querySelectorAll('a'),
      ]
      const hrefs = links.map(link => link.getAttribute('href'))
      expect(hrefs).toContain(DEFAULT_IOS_TESTFLIGHT_URL)
      expect(hrefs).toContain(DEFAULT_LANDING_URL)
      expect(hrefs).toContain(DEFAULT_GITHUB_RELEASES_URL)
      expect(hrefs).toContain(DEFAULT_GITHUB_REPO_URL)

      for (const link of links) {
        expect(link.getAttribute('target')).toBe('_blank')
        expect(link.getAttribute('rel')).toBe('noopener noreferrer')
      }
    }
    finally {
      cleanup()
    }
  })

  it('renders iOS App Store, TestFlight, and Android APK download buttons when configured', async () => {
    setRuntimeConfigOverride({
      iosAppStoreUrl: 'https://apps.apple.com/app/id9999999999',
      iosTestFlightUrl: 'https://testflight.apple.com/join/YunleTodo',
      macosAppStoreUrl: 'https://apps.apple.com/app/id8888888888',
      macosDmgUrl: 'https://github.com/YunLeFun/todo/releases/latest/download/yunle-todo.dmg',
      androidApkUrl: 'https://github.com/YunLeFun/todo/releases/latest/download/yunle-todo.apk',
    })

    const { cleanup } = mountDownloadsDialog()
    try {
      await nextTick()
      const links = [
        ...document.body.querySelectorAll('a'),
      ]
      const byText = (label: string) => links.find(link => link.textContent?.includes(label))

      expect(byText('前往 App Store')?.getAttribute('href')).toBe('https://apps.apple.com/app/id9999999999')
      expect(byText('加入 TestFlight 内测')?.getAttribute('href')).toBe('https://testflight.apple.com/join/YunleTodo')
      expect(byText('Mac App Store')?.getAttribute('href')).toBe('https://apps.apple.com/app/id8888888888')
      expect(byText('下载 DMG 安装包')?.getAttribute('href')).toBe('https://github.com/YunLeFun/todo/releases/latest/download/yunle-todo.dmg')
      expect(byText('下载最新 APK')?.getAttribute('href')).toBe('https://github.com/YunLeFun/todo/releases/latest/download/yunle-todo.apk')
      expect(byText('GitHub Releases')?.getAttribute('href')).toBe(DEFAULT_GITHUB_RELEASES_URL)

      expect(document.body.querySelector('[data-platform="macos"]')).not.toBeNull()
      expect(document.body.querySelector('[data-platform="desktop-pwa"]')).not.toBeNull()
      expect(document.body.textContent ?? '').toContain('桌面端 PWA（浏览器安装）')

      for (const link of links) {
        expect(link.getAttribute('target')).toBe('_blank')
        expect(link.getAttribute('rel')).toBe('noopener noreferrer')
      }
    }
    finally {
      cleanup()
    }
  })

  it.each([true, false])('renders Windows MSIX and GitHub links with Store configured: %s', async (hasStore) => {
    const windowsStoreUrl = 'https://apps.microsoft.com/detail/9EXAMPLE01'
    const windowsMsixUrl = 'https://example.com/yuntodo-windows.msixbundle'
    setRuntimeConfigOverride({
      windowsStoreUrl: hasStore ? windowsStoreUrl : undefined,
      windowsMsixUrl,
    })

    const { cleanup } = mountDownloadsDialog()
    try {
      await nextTick()
      const card = document.body.querySelector('[data-platform="windows"]')!
      expect(card.querySelector('h3')?.textContent?.trim()).toBe('Windows 原生桌面端')
      expect(card.querySelector('svg')?.getAttribute('aria-hidden')).toBe('true')

      const links = [
        ...card.querySelectorAll('a'),
      ]
      const byText = (label: string) => links.find(link => link.textContent?.trim() === label)
      const store = byText('Microsoft Store')
      const msix = byText('下载 MSIX 安装包')
      const releases = byText('GitHub Releases')
      if (hasStore) {
        expect(store?.getAttribute('href')).toBe(windowsStoreUrl)
        expect(store?.classList.contains('bg-brand')).toBe(true)
      }
      else {
        expect(store).toBeUndefined()
      }
      expect(msix?.getAttribute('href')).toBe(windowsMsixUrl)
      expect(msix?.classList.contains(hasStore ? 'border' : 'bg-brand')).toBe(true)
      expect(releases?.getAttribute('href')).toBe(DEFAULT_GITHUB_RELEASES_URL)
      expect(releases?.classList.contains('border')).toBe(true)

      for (const link of links) {
        expect(link.getAttribute('target')).toBe('_blank')
        expect(link.getAttribute('rel')).toBe('noopener noreferrer')
      }
    }
    finally {
      cleanup()
    }
  })

  it('recommends Windows native on Windows and links to the architecture choices on the official download page', async () => {
    vi.spyOn(window.navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 (Windows NT 10.0; Win64; x64)')

    const { cleanup } = mountDownloadsDialog()
    try {
      await nextTick()
      const windows = document.body.querySelector('[data-platform="windows"]')!
      const desktopPwa = document.body.querySelector('[data-platform="desktop-pwa"]')!
      expect(windows.textContent).toContain('当前设备推荐')
      expect(windows.classList.contains('border-brand/50')).toBe(true)
      expect(desktopPwa.textContent).not.toContain('当前设备推荐')
      expect(desktopPwa.classList.contains('border-brand/50')).toBe(false)

      const links = windows.querySelectorAll('a')
      expect(links).toHaveLength(2)
      expect(links[0]?.textContent).toContain('x64 / ARM64')
      expect(links[0]?.getAttribute('href')).toBe('https://www.yunle.fun/apps/todo#downloads')
      expect(links[0]?.classList.contains('bg-brand')).toBe(true)
      expect(links[1]?.getAttribute('href')).toBe(DEFAULT_GITHUB_RELEASES_URL)
    }
    finally {
      cleanup()
    }
  })

  it('shows a Windows fallback hint when download links are hidden', async () => {
    vi.stubEnv('VITE_TODO_GITHUB_RELEASES_URL', '')

    const { cleanup } = mountDownloadsDialog()
    try {
      await nextTick()
      const card = document.body.querySelector('[data-platform="windows"]')!
      expect(card.querySelector('a')).toBeNull()
      expect(card.textContent).toContain('Windows 原生客户端下载暂未开放')
    }
    finally {
      cleanup()
    }
  })

  it('triggers beforeinstallprompt when available on desktop PWA card', async () => {
    vi.spyOn(window.navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 (X11; Linux x86_64)')
    const { cleanup } = mountDownloadsDialog()
    try {
      await nextTick()
      const desktopPwa = document.body.querySelector('[data-platform="desktop-pwa"]')!
      expect(desktopPwa.textContent).toContain('当前设备推荐')
      expect(desktopPwa.classList.contains('border-brand/50')).toBe(true)
      let prompted = false
      const event = new Event('beforeinstallprompt') as Event & {
        prompt: () => Promise<void>
        userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>
      }
      event.prompt = async () => {
        prompted = true
      }
      event.userChoice = Promise.resolve({ outcome: 'accepted' })

      window.dispatchEvent(event)
      await nextTick()

      const installBtn = [
        ...desktopPwa.querySelectorAll('button'),
      ].find(btn => btn.textContent?.includes('安装为桌面应用（PWA）'))
      expect(installBtn).toBeDefined()
      installBtn!.click()
      await nextTick()
      await Promise.resolve()
      expect(prompted).toBe(true)
    }
    finally {
      cleanup()
    }
  })
})
