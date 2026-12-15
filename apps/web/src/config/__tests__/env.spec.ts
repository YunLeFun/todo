import { afterEach, describe, expect, it, vi } from 'vitest'
import { createLocalGroupStorage } from '@/features/todos/group-storage'
import edgeoneConfig from '../../../../../edgeone.json'
import {
  DEFAULT_AUTH_ORIGIN,
  DEFAULT_DOCS_URL,
  DEFAULT_GITHUB_RELEASES_URL,
  DEFAULT_GITHUB_REPO_URL,
  DEFAULT_IOS_TESTFLIGHT_URL,
  DEFAULT_LANDING_URL,
  DEFAULT_MEMBERSHIP_URL,
  getDeploymentId,
  getDeploymentStorageSuffix,
  getTodoClientDownloadsConfig,
  getTodoConfig,
  setRuntimeConfigOverride,
} from '../env'

describe('todo env & runtime config', () => {
  afterEach(() => {
    setRuntimeConfigOverride(null)
    vi.unstubAllEnvs()
  })

  it('derives resource from overridden apiOrigin when resource is omitted and includes clientId in deploymentId', () => {
    setRuntimeConfigOverride({
      authOrigin: 'https://todo.home.arpa',
      apiOrigin: 'https://todo.home.arpa',
      clientId: 'todo-web-custom',
    })

    const cfg = getTodoConfig()
    expect(cfg.authOrigin).toBe('https://todo.home.arpa')
    expect(cfg.apiOrigin).toBe('https://todo.home.arpa')
    expect(cfg.resource).toBe('https://todo.home.arpa')
    expect(getDeploymentId(cfg)).toBe('https://todo.home.arpa|https://todo.home.arpa|todo-web-custom|https://todo.home.arpa')
    expect(getDeploymentStorageSuffix(cfg)).not.toBe(
      getDeploymentStorageSuffix({ ...cfg, clientId: 'todo-web' }),
    )
  })

  it('sanitizes invalid runtime protocols and falls back to defaults', () => {
    setRuntimeConfigOverride({
      authOrigin: 'javascript:alert(1)',
      apiOrigin: 'ftp://example.com',
      resource: 'https://custom-resource.example',
    })

    const cfg = getTodoConfig()
    expect(cfg.authOrigin).toBe(DEFAULT_AUTH_ORIGIN)
    expect(cfg.resource).toBe('https://custom-resource.example')
  })

  it('subscribes to cross-tab storage events using custom deployment prefix', () => {
    const prevDescriptor = Object.getOwnPropertyDescriptor(window, 'localStorage')
    const mockStorage = {} as Storage
    Object.defineProperty(window, 'localStorage', {
      value: mockStorage,
      configurable: true,
    })

    const prefix = 'yunlefun-todo-deadbeef:groups:'
    const storage = createLocalGroupStorage(prefix)
    const listener = vi.fn()
    const unsubscribe = storage.subscribe?.(listener)
    try {
      window.dispatchEvent(new StorageEvent('storage', {
        storageArea: mockStorage,
        key: `${prefix}uid-custom`,
      }))
      window.dispatchEvent(new StorageEvent('storage', {
        storageArea: mockStorage,
        key: 'yunlefun-todo:groups:uid-official',
      }))

      expect(listener).toHaveBeenCalledTimes(1)
      expect(listener).toHaveBeenCalledWith('uid-custom')
    }
    finally {
      unsubscribe?.()
      if (prevDescriptor)
        Object.defineProperty(window, 'localStorage', prevDescriptor)
    }
  })

  it('resolves default client download links, applies runtime overrides, and rejects unsafe URLs', () => {
    const defaults = getTodoClientDownloadsConfig()
    expect(defaults).toEqual({
      landingUrl: DEFAULT_LANDING_URL,
      docsUrl: DEFAULT_DOCS_URL,
      githubRepoUrl: DEFAULT_GITHUB_REPO_URL,
      githubReleasesUrl: DEFAULT_GITHUB_RELEASES_URL,
      iosAppStoreUrl: null,
      iosTestFlightUrl: DEFAULT_IOS_TESTFLIGHT_URL,
      macosAppStoreUrl: null,
      macosDmgUrl: null,
      windowsStoreUrl: null,
      windowsMsixUrl: null,
      androidApkUrl: null,
      membershipUrl: DEFAULT_MEMBERSHIP_URL,
    })

    setRuntimeConfigOverride({
      iosAppStoreUrl: 'https://apps.apple.com/app/id1234567890',
      iosTestFlightUrl: 'https://testflight.apple.com/join/demo',
      macosAppStoreUrl: 'https://apps.apple.com/app/id2345678901',
      macosDmgUrl: 'https://github.com/YunLeFun/todo/releases/latest/download/yunle-todo.dmg',
      androidApkUrl: 'https://github.com/YunLeFun/todo/releases/latest/download/yunle-todo.apk',
      landingUrl: 'javascript:alert(1)',
      docsUrl: 'data:text/html,hi',
    })

    const overridden = getTodoClientDownloadsConfig()
    expect(overridden.iosAppStoreUrl).toBe('https://apps.apple.com/app/id1234567890')
    expect(overridden.iosTestFlightUrl).toBe('https://testflight.apple.com/join/demo')
    expect(overridden.macosAppStoreUrl).toBe('https://apps.apple.com/app/id2345678901')
    expect(overridden.macosDmgUrl).toBe('https://github.com/YunLeFun/todo/releases/latest/download/yunle-todo.dmg')
    expect(overridden.androidApkUrl).toBe('https://github.com/YunLeFun/todo/releases/latest/download/yunle-todo.apk')
    expect(overridden.landingUrl).toBe(DEFAULT_LANDING_URL)
    expect(overridden.docsUrl).toBe(DEFAULT_DOCS_URL)
    expect(overridden.membershipUrl).toBe(DEFAULT_MEMBERSHIP_URL)

    // Non-official apiOrigin omits membershipUrl unless explicitly provided
    setRuntimeConfigOverride({
      apiOrigin: 'https://todo.home.arpa',
    })
    expect(getTodoClientDownloadsConfig().membershipUrl).toBeNull()
  })

  it('resolves Windows download URLs from the environment and prefers valid runtime overrides', () => {
    const windowsStoreUrl = 'https://apps.microsoft.com/detail/9EXAMPLE01'
    const windowsMsixUrl = 'https://example.com/yuntodo-windows.msixbundle'
    vi.stubEnv('VITE_TODO_WINDOWS_STORE_URL', windowsStoreUrl)
    vi.stubEnv('VITE_TODO_WINDOWS_MSIX_URL', windowsMsixUrl)

    expect(getTodoClientDownloadsConfig()).toMatchObject({ windowsStoreUrl, windowsMsixUrl })

    const override = {
      windowsStoreUrl: 'https://apps.microsoft.com/detail/9EXAMPLE02',
      windowsMsixUrl: 'https://example.com/yuntodo-windows-x64.msix',
    }
    setRuntimeConfigOverride(override)
    expect(getTodoClientDownloadsConfig()).toMatchObject(override)

    setRuntimeConfigOverride({ windowsStoreUrl: 'javascript:alert(1)', windowsMsixUrl: 'file:///package.msix' })
    expect(getTodoClientDownloadsConfig()).toMatchObject({ windowsStoreUrl, windowsMsixUrl })
  })

  it('hides Windows download links when the environment values are blank', () => {
    vi.stubEnv('VITE_TODO_WINDOWS_STORE_URL', '')
    vi.stubEnv('VITE_TODO_WINDOWS_MSIX_URL', '  ')

    expect(getTodoClientDownloadsConfig()).toMatchObject({ windowsStoreUrl: null, windowsMsixUrl: null })
  })

  it('configures EdgeOne catch-all SPA fallback and privacy headers for callbacks and shared invites', () => {
    expect(edgeoneConfig.rewrites).toEqual([
      { source: '/*', destination: '/index.html' },
    ])

    const expectedPrivacyHeaders = [
      { key: 'Cache-Control', value: 'no-store' },
      { key: 'Referrer-Policy', value: 'no-referrer' },
      { key: 'X-Robots-Tag', value: 'noindex, nofollow, noarchive' },
    ]
    for (const source of ['/auth/callback*', '/import/microsoft/callback*', '/join*']) {
      const rule = edgeoneConfig.headers.find(entry => entry.source === source)
      expect(rule?.headers).toEqual(expectedPrivacyHeaders)
    }
  })
})
