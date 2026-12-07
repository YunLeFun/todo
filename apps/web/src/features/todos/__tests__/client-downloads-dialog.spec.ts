import { afterEach, describe, expect, it } from 'vitest'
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
      expect(byText('下载最新 APK')?.getAttribute('href')).toBe('https://github.com/YunLeFun/todo/releases/latest/download/yunle-todo.apk')
      expect(byText('GitHub Releases')?.getAttribute('href')).toBe(DEFAULT_GITHUB_RELEASES_URL)

      for (const link of links) {
        expect(link.getAttribute('target')).toBe('_blank')
        expect(link.getAttribute('rel')).toBe('noopener noreferrer')
      }
    }
    finally {
      cleanup()
    }
  })
})
