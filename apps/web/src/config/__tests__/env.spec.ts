import { afterEach, describe, expect, it, vi } from 'vitest'
import { createLocalGroupStorage } from '@/features/todos/group-storage'
import {
  DEFAULT_AUTH_ORIGIN,
  getDeploymentId,
  getDeploymentStorageSuffix,
  getTodoConfig,
  setRuntimeConfigOverride,
} from '../env'

describe('todo env & runtime config', () => {
  afterEach(() => {
    setRuntimeConfigOverride(null)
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
})
