import { DEFAULT_PRIVACY_POLICY_URL, OFFICIAL_WECHAT_ACCOUNT } from '@yunlefun/support-client/catalog'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApp, nextTick } from 'vue'
import {
  DEFAULT_GITHUB_REPO_URL,
  DEFAULT_LANDING_URL,
  setRuntimeConfigOverride,
} from '@/config/env'
import AboutDialog from '../AboutDialog.vue'

function mountAboutDialog() {
  const container = document.body.appendChild(document.createElement('div'))
  const app = createApp(AboutDialog, {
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

describe('aboutDialog', () => {
  afterEach(() => {
    setRuntimeConfigOverride(null)
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
  })

  it('renders works (excluding todo), social links, privacy policy, and safe external link attributes', async () => {
    const { cleanup } = mountAboutDialog()
    try {
      await nextTick()
      const text = document.body.textContent ?? ''
      expect(text).toContain('关于云待办')
      expect(text).toContain('云乐坊作品')
      expect(text).toContain('社交媒体')
      expect(text).toContain('云乐坊')
      expect(text).toContain('云食册')
      expect(text).toContain('云生')
      expect(text).toContain('微信公众号')
      expect(text).toContain(OFFICIAL_WECHAT_ACCOUNT)

      const links = [
        ...document.body.querySelectorAll('a'),
      ]
      const hrefs = links.map(link => link.getAttribute('href'))
      expect(hrefs).toContain(DEFAULT_LANDING_URL)
      expect(hrefs).toContain('https://support.yunle.fun/contact?product=todo&source=todo-web')
      expect(hrefs).toContain(DEFAULT_PRIVACY_POLICY_URL)
      expect(hrefs).toContain(DEFAULT_GITHUB_REPO_URL)
      expect(hrefs).toContain('https://apps.yunle.fun')
      expect(hrefs).toContain('https://cook.yunle.fun')
      expect(hrefs).toContain('https://life.yunle.fun')
      expect(hrefs).not.toContain('https://todo.yunle.fun')
      expect(hrefs).toContain('https://github.com/yunlefun')
      expect(hrefs).toContain('https://x.com/yunlefun')
      expect(hrefs).toContain('https://space.bilibili.com/yunlefun')
      expect(hrefs).toContain('https://www.yunle.fun')

      for (const link of links) {
        expect(link.getAttribute('target')).toBe('_blank')
        expect(link.getAttribute('rel')).toBe('noopener noreferrer')
      }

      for (const id of ['yunlefun', 'cook', 'life']) {
        const img = document.body.querySelector(`[data-testid="support.apps.${id}"] img`)
        expect(img).not.toBeNull()
        expect(img?.getAttribute('src')?.startsWith('data:image/png;base64,')).toBe(true)
      }
      expect(document.body.querySelector('[data-testid="support.apps.todo"]')).toBeNull()

      expect(document.body.querySelector('[data-testid="support.wechat-official.copy"] svg')).not.toBeNull()
      for (const id of ['github', 'x', 'bilibili', 'website']) {
        expect(document.body.querySelector(`[data-testid="support.social.${id}"] svg`)).not.toBeNull()
      }
    }
    finally {
      cleanup()
    }
  })

  it('copies official WeChat account name and shows confirmation notice', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    })

    const { cleanup } = mountAboutDialog()
    try {
      await nextTick()
      const buttons = [
        ...document.body.querySelectorAll('button'),
      ]
      const wechatBtn = buttons.find(btn => btn.textContent?.includes('微信公众号'))
      expect(wechatBtn).toBeDefined()

      wechatBtn!.click()
      await nextTick()
      await Promise.resolve()
      await nextTick()

      expect(writeText).toHaveBeenCalledWith(OFFICIAL_WECHAT_ACCOUNT)
      expect(document.body.textContent ?? '').toContain(`已复制「${OFFICIAL_WECHAT_ACCOUNT}」，可在微信中搜索关注。`)
    }
    finally {
      cleanup()
    }
  })

  it('displays resolved version and copies version string on click', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    })

    const first = mountAboutDialog()
    try {
      await nextTick()
      const versionEl = document.body.querySelector('[data-testid="about-app-version"]')
      expect(versionEl?.textContent?.trim()).toMatch(/^v\d+\.\d+\.\d+/)
    }
    finally {
      first.cleanup()
    }

    vi.stubEnv('VITE_APP_VERSION', 'web-v0.1.15')
    vi.stubEnv('VITE_APP_COMMIT_SHA', 'ABCDEF123456')

    const second = mountAboutDialog()
    try {
      await nextTick()
      const versionEl = document.body.querySelector('[data-testid="about-app-version"]')
      expect(versionEl?.textContent?.trim()).toBe('v0.1.15 (abcdef1)')

      const versionRow = document.body.querySelector('[data-testid="about-version-row"]') as HTMLButtonElement | null
      expect(versionRow).not.toBeNull()
      versionRow!.click()
      await nextTick()
      await Promise.resolve()

      expect(writeText).toHaveBeenCalledWith('v0.1.15 (abcdef1)')
    }
    finally {
      second.cleanup()
    }
  })
})
