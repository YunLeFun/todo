import type { StoredSession } from '../types.js'
import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  BindingStore,
  buildKeychainSetCommand,
  buildProfileKey,
  FileCredentialStore,
  getKeychainLockDir,
  getRefreshLockPath,
  MacKeychainCredentialStore,
  normalizeGitRemoteUrl,
  PersonalSyncCacheStore,
  resolveBinding,
  withFileLock,
  writeRepoBindingFile,
} from '../storage.js'

const tempDirs: string[] = []
function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ylf-todo-storage-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0)
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

const sampleSession: StoredSession = {
  sessionId: '11111111-1111-4111-8111-111111111111',
  uid: 'user-abc',
  accessToken: 'super-secret-access-token-xyz',
  refreshToken: 'super-secret-refresh-token-999',
  expiresAt: Date.now() + 300_000,
  scope: 'openid offline_access todos:read todos:write',
  issuer: 'https://auth.yunle.fun/api/auth',
  authOrigin: 'https://auth.yunle.fun',
  apiOrigin: 'https://todo-api.yunle.fun',
  clientId: 'todo-cli',
}

describe('storage', () => {
  it('stores file credentials atomically with 0600 permissions', async () => {
    const dir = makeTempDir()
    const filePath = join(dir, 'credentials.json')
    const store = new FileCredentialStore({
      filePath,
      lockPath: join(dir, 'credentials.lock'),
    })
    await store.set('profile-1', sampleSession)
    expect(await store.get('profile-1')).toEqual(sampleSession)
    const mode = statSync(filePath).mode & 0o777
    expect(mode).toBe(0o600)
    await store.delete('profile-1')
    expect(await store.get('profile-1')).toBeNull()
  })

  it('never passes plaintext tokens in argv when writing macOS Keychain via security -i stdin', async () => {
    const calls: Array<{ args: string[], input?: string }> = []
    let saved = ''
    const store = new MacKeychainCredentialStore({
      service: 'fun.yunle.todo.cli.test',
      runSecurity: (args, opts) => {
        calls.push({ args, input: opts?.input })
        if (args[0] === '-i') {
          const match = opts?.input?.match(/-w\s+(\S+)/)
          saved = match?.[1] ?? ''
          return ''
        }
        if (args[0] === 'find-generic-password')
          return saved
        return ''
      },
    })

    await store.set('acct-1', sampleSession)
    expect(calls[0].args).toEqual(['-i'])
    expect(calls[0].args.join(' ')).not.toContain(sampleSession.accessToken)
    expect(calls[0].args.join(' ')).not.toContain(sampleSession.refreshToken)
    expect(calls[0].input).toBe(buildKeychainSetCommand('fun.yunle.todo.cli.test', 'acct-1', sampleSession))
    expect(await store.get('acct-1')).toEqual(sampleSession)
  })

  it('fails loudly instead of silently downgrading when macOS Keychain is locked', async () => {
    const store = new MacKeychainCredentialStore({
      runSecurity: () => {
        const err = new Error('KEYCHAIN_LOCKED') as Error & { code: string }
        err.code = 'KEYCHAIN_LOCKED'
        throw err
      },
    })
    await expect(store.set('acct-1', sampleSession)).rejects.toMatchObject({ code: 'keychain_locked' })
    expect(() => buildKeychainSetCommand('fun.yunle.todo.cli.test', 'acct-1', {
      ...sampleSession,
      accessToken: 'a'.repeat(3000),
      refreshToken: 'r'.repeat(1500),
    })).toThrow(/4095/)
  })

  it('serializes concurrent lock contenders across real child processes', async () => {
    const dir = makeTempDir()
    const lockPath = join(dir, 'shared.lock')
    const counterPath = join(dir, 'counter.txt')
    writeFileSync(counterPath, '0', 'utf8')

    const distStorageUrl = new URL('../../dist/storage.js', import.meta.url).href
    const workerCode = `
      import { readFileSync, writeFileSync } from 'node:fs'
      import { withFileLock } from ${JSON.stringify(distStorageUrl)}
      const [lockPath, counterPath] = process.argv.slice(1)
      for (let i = 0; i < 5; i++) {
        await withFileLock(lockPath, async () => {
          const val = Number(readFileSync(counterPath, 'utf8'))
          await new Promise(r => setTimeout(r, 10))
          writeFileSync(counterPath, String(val + 1), 'utf8')
        }, { retryDelayMs: 5 })
      }
    `
    const runWorker = () => new Promise<void>((resolve, reject) => {
      const child = spawn(process.execPath, [
        '--input-type=module',
        '-e',
        workerCode,
        lockPath,
        counterPath,
      ], {
        stdio: 'inherit',
      })
      child.on('exit', code => code === 0
        ? resolve()
        : reject(new Error(`worker exited ${code}`)))
    })

    const { existsSync } = await import('node:fs')
    const { fileURLToPath } = await import('node:url')
    expect(existsSync(fileURLToPath(distStorageUrl))).toBe(true)
    await Promise.all([
      runWorker(),
      runWorker(),
      runWorker(),
    ])
    expect(Number(readFileSync(counterPath, 'utf8'))).toBe(15)
  })

  it('marks repo .yunle-todo.json as untrusted and ignores auth/api origins inside it', async () => {
    const dir = makeTempDir()
    const repoDir = join(dir, 'repo')
    const subDir = join(repoDir, 'packages', 'app')
    const { mkdirSync } = await import('node:fs')
    mkdirSync(subDir, { recursive: true })
    const listId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    writeFileSync(join(repoDir, '.yunle-todo.json'), JSON.stringify({
      sharedListId: listId,
      tag: '#saier',
      authOrigin: 'https://evil.example',
      apiOrigin: 'https://evil.example',
    }))

    const bindingStore = new BindingStore({
      filePath: join(dir, 'bindings.json'),
      lockPath: join(dir, 'bindings.lock'),
    })
    const untrusted = await resolveBinding({
      cwd: subDir,
      bindingStore,
      apiOrigin: 'https://todo-api.yunle.fun',
      expectedUid: 'u1',
    })
    expect(untrusted).toEqual({
      source: 'repo-untrusted',
      directory: (await import('node:fs')).realpathSync(repoDir),
      sharedListId: listId,
      tag: 'saier',
    })

    // Once accepted locally, source becomes trusted and scoped to apiOrigin/uid.
    await bindingStore.set(repoDir, {
      sharedListId: listId,
      tag: 'saier',
      apiOrigin: 'https://todo-api.yunle.fun',
      authOrigin: 'https://auth.yunle.fun',
      expectedUid: 'u1',
      updatedAt: new Date().toISOString(),
    })
    const trusted = await resolveBinding({
      cwd: subDir,
      bindingStore,
      apiOrigin: 'https://todo-api.yunle.fun',
      expectedUid: 'u1',
    })
    expect(trusted?.source).toBe('local')
    const otherUser = await resolveBinding({
      cwd: subDir,
      bindingStore,
      apiOrigin: 'https://todo-api.yunle.fun',
      expectedUid: 'u2',
    })
    expect(otherUser?.source).toBe('repo-untrusted')
  })

  it('preserves repository directory permissions when writing .yunle-todo.json', async () => {
    const { chmodSync, mkdirSync } = await import('node:fs')
    const dir = makeTempDir()
    const repoDir = join(dir, 'public-repo')
    mkdirSync(repoDir, { mode: 0o755 })
    chmodSync(repoDir, 0o755)
    writeRepoBindingFile(repoDir, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'saier')
    expect(statSync(repoDir).mode & 0o777).toBe(0o755)
  })

  it('recovers from corrupt/empty stale lock files and shares Keychain lock namespace across config dirs', async () => {
    const { utimesSync } = await import('node:fs')
    const dir = makeTempDir()
    const lockPath = join(dir, 'corrupt.lock')
    writeFileSync(lockPath, '', 'utf8')
    const past = new Date(Date.now() - 10_000)
    utimesSync(lockPath, past, past)

    const result = await withFileLock(lockPath, () => 'recovered', { staleMs: 50, timeoutMs: 2_000, retryDelayMs: 10 })
    expect(result).toBe('recovered')

    const kc = new MacKeychainCredentialStore({ service: 'fun.yunle.todo.cli.test' })
    const p1 = getRefreshLockPath('prof', { YLF_TODO_CONFIG_DIR: '/tmp/dir-a' }, kc)
    const p2 = getRefreshLockPath('prof', { YLF_TODO_CONFIG_DIR: '/tmp/dir-b' }, kc)
    expect(p1).toBe(p2)
    expect(p1.startsWith(getKeychainLockDir('fun.yunle.todo.cli.test'))).toBe(true)
  })

  it('normalizes git remote URLs and resolves worktree/sibling bindings safely', async () => {
    expect(normalizeGitRemoteUrl('git@github.com:YunYouJun/saier.git')).toBe('github.com/yunyoujun/saier')
    expect(normalizeGitRemoteUrl('ssh://git@github.com/YunYouJun/saier.git/')).toBe('github.com/yunyoujun/saier')
    expect(normalizeGitRemoteUrl('https://user:token@github.com/YunYouJun/saier.git')).toBe('github.com/yunyoujun/saier')
    expect(normalizeGitRemoteUrl('http://gitlab.internal/team/app')).toBe('gitlab.internal/team/app')
    expect(normalizeGitRemoteUrl('/tmp/local-repo')).toBeNull()
    expect(normalizeGitRemoteUrl('file:///tmp/local-repo')).toBeNull()
    expect(normalizeGitRemoteUrl('C:\\work\\repo')).toBeNull()
    expect(normalizeGitRemoteUrl('')).toBeNull()

    const { mkdirSync, realpathSync } = await import('node:fs')
    const dir = makeTempDir()
    const mainDir = join(dir, 'saier')
    const worktreeDir = join(dir, 'saier-wt')
    const siblingDir = join(dir, 'saier-alt')
    mkdirSync(mainDir, { recursive: true })
    mkdirSync(worktreeDir, { recursive: true })
    mkdirSync(siblingDir, { recursive: true })

    const listA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const listB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    const bindingStore = new BindingStore({
      filePath: join(dir, 'bindings.json'),
      lockPath: join(dir, 'bindings.lock'),
    })

    await bindingStore.set(mainDir, {
      sharedListId: listA,
      sharedListTitle: '一起做项目！',
      tag: 'saier',
      gitRemote: 'github.com/yunyoujun/saier',
      apiOrigin: 'https://todo-api.yunle.fun',
      authOrigin: 'https://auth.yunle.fun',
      expectedUid: 'u1',
      updatedAt: new Date().toISOString(),
    })

    // Matches sibling/worktree via normalized remote when origin & uid match.
    const matched = await resolveBinding({
      cwd: worktreeDir,
      bindingStore,
      apiOrigin: 'https://todo-api.yunle.fun',
      expectedUid: 'u1',
      gitRemote: 'https://github.com/YunYouJun/saier.git',
    })
    expect(matched).toMatchObject({
      source: 'local-git-remote',
      directory: realpathSync(mainDir),
      sharedListId: listA,
      tag: 'saier',
      gitRemote: 'github.com/yunyoujun/saier',
    })

    // Ignores remote match for mismatched uid or apiOrigin.
    expect(await resolveBinding({
      cwd: worktreeDir,
      bindingStore,
      apiOrigin: 'https://todo-api.yunle.fun',
      expectedUid: 'u2',
      gitRemote: 'git@github.com:YunYouJun/saier.git',
    })).toBeNull()
    expect(await resolveBinding({
      cwd: worktreeDir,
      bindingStore,
      apiOrigin: 'https://other.example',
      expectedUid: 'u1',
      gitRemote: 'git@github.com:YunYouJun/saier.git',
    })).toBeNull()

    // Rejects conflicting multi-destination bindings for the same git remote.
    await bindingStore.set(siblingDir, {
      sharedListId: listB,
      tag: 'other',
      gitRemote: 'github.com/yunyoujun/saier',
      apiOrigin: 'https://todo-api.yunle.fun',
      authOrigin: 'https://auth.yunle.fun',
      expectedUid: 'u1',
      updatedAt: new Date().toISOString(),
    })
    await expect(resolveBinding({
      cwd: worktreeDir,
      bindingStore,
      apiOrigin: 'https://todo-api.yunle.fun',
      expectedUid: 'u1',
      gitRemote: 'git@github.com:YunYouJun/saier.git',
    })).rejects.toMatchObject({ status: 409, code: 'ambiguous_git_remote_binding' })
  })

  it('resolves personal list and inbox local bindings and detects cross-scope git-remote conflicts', async () => {
    const { mkdirSync, realpathSync } = await import('node:fs')
    const dir = makeTempDir()
    const personalDir = join(dir, 'personal-repo')
    const inboxDir = join(dir, 'inbox-repo')
    const wtDir = join(dir, 'personal-wt')
    const sharedDir = join(dir, 'shared-repo')
    mkdirSync(personalDir, { recursive: true })
    mkdirSync(inboxDir, { recursive: true })
    mkdirSync(wtDir, { recursive: true })
    mkdirSync(sharedDir, { recursive: true })

    const personalListId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
    const sharedListId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
    const bindingStore = new BindingStore({
      filePath: join(dir, 'bindings.json'),
      lockPath: join(dir, 'bindings.lock'),
    })

    await bindingStore.set(personalDir, {
      scope: 'personal',
      personalListId,
      personalListTitle: '个人开发',
      tag: 'cli',
      gitRemote: 'github.com/yunyoujun/demo',
      apiOrigin: 'https://todo-api.yunle.fun',
      authOrigin: 'https://auth.yunle.fun',
      expectedUid: 'u1',
      updatedAt: new Date().toISOString(),
    })

    await bindingStore.set(inboxDir, {
      scope: 'personal',
      personalListTitle: '收件箱',
      apiOrigin: 'https://todo-api.yunle.fun',
      authOrigin: 'https://auth.yunle.fun',
      expectedUid: 'u1',
      updatedAt: new Date().toISOString(),
    })

    const resolvedInbox = await resolveBinding({
      cwd: inboxDir,
      bindingStore,
      apiOrigin: 'https://todo-api.yunle.fun',
      expectedUid: 'u1',
    })
    expect(resolvedInbox).toMatchObject({
      scope: 'personal',
      source: 'local',
      inbox: true,
    })

    const matchedRemote = await resolveBinding({
      cwd: wtDir,
      bindingStore,
      apiOrigin: 'https://todo-api.yunle.fun',
      expectedUid: 'u1',
      gitRemote: 'https://github.com/YunYouJun/demo.git',
    })
    expect(matchedRemote).toMatchObject({
      scope: 'personal',
      source: 'local-git-remote',
      directory: realpathSync(personalDir),
      personalListId,
      tag: 'cli',
    })

    // Flag override for personal list and inbox
    expect(await resolveBinding({
      flagScope: 'personal',
      flagListId: personalListId,
    })).toEqual({
      scope: 'personal',
      source: 'flag',
      personalListId,
    })
    expect(await resolveBinding({
      flagInbox: true,
      flagTag: '#ideas',
    })).toEqual({
      scope: 'personal',
      source: 'flag',
      inbox: true,
      tag: 'ideas',
    })

    // Cross-scope conflict on same git remote must be rejected
    await bindingStore.set(sharedDir, {
      sharedListId,
      gitRemote: 'github.com/yunyoujun/demo',
      apiOrigin: 'https://todo-api.yunle.fun',
      authOrigin: 'https://auth.yunle.fun',
      expectedUid: 'u1',
      updatedAt: new Date().toISOString(),
    })
    await expect(resolveBinding({
      cwd: wtDir,
      bindingStore,
      apiOrigin: 'https://todo-api.yunle.fun',
      expectedUid: 'u1',
      gitRemote: 'git@github.com:YunYouJun/demo.git',
    })).rejects.toMatchObject({ status: 409, code: 'ambiguous_git_remote_binding' })
  })

  it('isolates PersonalSyncCacheStore by profile/uid/origin, tolerates corrupt JSON, and supports merge/delete', async () => {
    const dir = makeTempDir()
    const filePath = join(dir, 'personal-sync-cache.json')
    const store = new PersonalSyncCacheStore({ filePath })
    const key = buildProfileKey('https://auth.yunle.fun', 'https://todo-api.yunle.fun', 'todo-cli')

    writeFileSync(filePath, '{not-json', 'utf8')
    expect(await store.get(key, 'u1', 'https://todo-api.yunle.fun')).toBeNull()

    await store.set(key, {
      uid: 'u1',
      apiOrigin: 'https://todo-api.yunle.fun',
      cursor: '10',
      records: {
        't-1': {
          id: 't-1',
          kind: 'task',
          version: 1,
          value: { title: 'Initial', status: 'notStarted' },
          updatedAt: '2026-12-28T00:00:00.000Z',
          deletedAt: null,
        },
      },
      updatedAt: '2026-12-28T00:00:00.000Z',
    })

    expect(await store.get(key, 'u2', 'https://todo-api.yunle.fun')).toBeNull()
    expect(await store.get(key, 'u1', 'https://other.yunle.fun')).toBeNull()

    await store.mergeRecord(key, 'u1', 'https://todo-api.yunle.fun', {
      id: 't-2',
      kind: 'task',
      version: 1,
      value: { title: 'Merged', status: 'notStarted' },
      updatedAt: '2026-12-28T01:00:00.000Z',
      deletedAt: null,
    })
    const loaded = await store.get(key, 'u1', 'https://todo-api.yunle.fun')
    expect(loaded?.cursor).toBe('10')
    expect(Object.keys(loaded?.records ?? {}).sort()).toEqual(['t-1', 't-2'])

    await store.delete(key)
    expect(await store.get(key, 'u1', 'https://todo-api.yunle.fun')).toBeNull()
  })
})
