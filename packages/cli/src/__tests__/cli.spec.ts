import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { runCli } from '../cli.js'
import { BindingStore, buildProfileKey, FileCredentialStore } from '../storage.js'

const tempDirs: string[] = []
function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ylf-todo-cli-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0)
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

const LIST_ID = '11111111-1111-4111-8111-111111111111'
const MEMBER_ID = '22222222-2222-4222-8222-222222222222'

describe('ylf-todo CLI', () => {
  it('filters tasks case-insensitively with #saier normalization and blocks writes to untrusted repo bindings', async () => {
    const dir = makeTempDir()
    const repoDir = join(dir, 'saier')
    mkdirSync(repoDir, { recursive: true })
    writeFileSync(join(repoDir, '.yunle-todo.json'), JSON.stringify({ sharedListId: LIST_ID, tag: '#saier' }))

    const store = new FileCredentialStore({
      filePath: join(dir, 'creds.json'),
      lockPath: join(dir, 'creds.lock'),
    })
    const bindingStore = new BindingStore({
      filePath: join(dir, 'bindings.json'),
      lockPath: join(dir, 'bindings.lock'),
    })
    const key = buildProfileKey('https://auth.yunle.fun', 'https://todo-api.yunle.fun', 'todo-cli')
    await store.set(key, {
      sessionId: 'sess-1',
      uid: 'u1',
      accessToken: 'valid-at',
      refreshToken: 'valid-rt',
      expiresAt: Date.now() + 300_000,
      scope: 'openid offline_access todos:read todos:write',
      issuer: 'https://auth.yunle.fun/api/auth',
      authOrigin: 'https://auth.yunle.fun',
      apiOrigin: 'https://todo-api.yunle.fun',
      clientId: 'todo-cli',
    })

    const mockFetch: typeof fetch = async () => new Response(JSON.stringify({
      list: {
        id: LIST_ID,
        title: '一起做项目!',
        ownerUid: 'u1',
        role: 'owner',
        membershipInstanceId: MEMBER_ID,
        listRevision: '1',
        allowCollaboratorDelete: false,
        groupTags: ['saier'],
        updatedAt: '2026-12-23T00:00:00.000Z',
      },
      members: [],
      tasks: [
        {
          id: 'aaaaaaaa-0000-4000-8000-000000000001',
          version: 1,
          value: {
            title: '给 saier 加水印',
            status: 'notStarted',
            tags: ['Saier'],
          },
          createdByUid: 'u1',
          updatedByUid: 'u1',
          completedByUid: null,
          completedAt: null,
          createdAt: '2026-12-23T00:00:00.000Z',
          updatedAt: '2026-12-23T00:00:00.000Z',
          deletedAt: null,
          canDelete: true,
        },
        {
          id: 'bbbbbbbb-0000-4000-8000-000000000002',
          version: 1,
          value: {
            title: '双人成行桌游',
            status: 'notStarted',
            tags: ['双人成行'],
          },
          createdByUid: 'u1',
          updatedByUid: 'u1',
          completedByUid: null,
          completedAt: null,
          createdAt: '2026-12-23T00:00:00.000Z',
          updatedAt: '2026-12-23T00:00:00.000Z',
          deletedAt: null,
          canDelete: true,
        },
      ],
    }), {
      status: 200,
      headers: { 'Yunle-Todo-Subject': 'u1' },
    })

    const out: string[] = []
    const err: string[] = []

    // Write must fail on untrusted repo config.
    const writeCode = await runCli({
      argv: ['add', '测试'],
      cwd: repoDir,
      env: { ...process.env, YLF_TODO_CONFIG_DIR: dir },
      store,
      bindingStore,
      fetchImpl: mockFetch,
      stdout: s => out.push(s),
      stderr: s => err.push(s),
    })
    expect(writeCode).toBe(1)
    expect(err.join('\n')).toContain('untrusted_repo_binding')

    // Read with --trust-repo succeeds and filters #saier -> Saier.
    out.length = 0
    err.length = 0
    const readCode = await runCli({
      argv: ['tasks', '--trust-repo', '--json'],
      cwd: repoDir,
      env: { ...process.env, YLF_TODO_CONFIG_DIR: dir },
      store,
      bindingStore,
      fetchImpl: mockFetch,
      stdout: s => out.push(s),
      stderr: s => err.push(s),
    })
    expect(readCode).toBe(0)
    const parsed = JSON.parse(out.join('\n')) as { tasks: Array<{ value: { title: string } }> }
    expect(parsed.tasks.map(t => t.value.title)).toEqual(['给 saier 加水印'])
  })

  it('preserves user-customized SKILL.md on skill --install unless --force is passed', async () => {
    const fakeHome = makeTempDir()
    const skillDir = join(fakeHome, '.agents', 'skills', 'ylf-todo')
    const skillFile = join(skillDir, 'SKILL.md')
    mkdirSync(skillDir, { recursive: true })
    writeFileSync(skillFile, '# My custom skill\n', 'utf8')

    const err: string[] = []
    const code = await runCli({
      argv: ['skill', '--install'],
      env: { ...process.env, HOME: fakeHome },
      stderr: s => err.push(s),
    })
    expect(code).toBe(1)
    expect(err.join('\n')).toContain('skill_already_exists')
    expect(readFileSync(skillFile, 'utf8')).toBe('# My custom skill\n')
  })

  it('returns structured JSON error on malformed arguments and keeps add --mutation-id payloads deterministic', async () => {
    const err: string[] = []
    const code = await runCli({
      argv: ['tasks', '--json', '--status'],
      stderr: s => err.push(s),
    })
    expect(code).toBe(1)
    const parsedErr = JSON.parse(err.join('\n')) as { error: string }
    expect(parsedErr.error).toBe('invalid_args')

    const dir = makeTempDir()
    const store = new FileCredentialStore({
      filePath: join(dir, 'creds.json'),
      lockPath: join(dir, 'creds.lock'),
    })
    const bindingStore = new BindingStore({
      filePath: join(dir, 'bindings.json'),
      lockPath: join(dir, 'bindings.lock'),
    })
    const key = buildProfileKey('https://auth.yunle.fun', 'https://todo-api.yunle.fun', 'todo-cli')
    await store.set(key, {
      sessionId: 'sess-1',
      uid: 'u1',
      accessToken: 'valid-at',
      refreshToken: 'valid-rt',
      expiresAt: Date.now() + 300_000,
      scope: 'openid offline_access todos:read todos:write',
      issuer: 'https://auth.yunle.fun/api/auth',
      authOrigin: 'https://auth.yunle.fun',
      apiOrigin: 'https://todo-api.yunle.fun',
      clientId: 'todo-cli',
    })
    const bodies: string[] = []
    const mockFetch: typeof fetch = async (url, init) => {
      if (String(url).includes('/snapshot')) {
        return new Response(JSON.stringify({
          list: {
            id: LIST_ID,
            title: '一起做项目!',
            ownerUid: 'u1',
            role: 'owner',
            membershipInstanceId: MEMBER_ID,
            listRevision: '1',
            allowCollaboratorDelete: false,
            groupTags: [],
            updatedAt: '2026-12-23T00:00:00.000Z',
          },
          members: [],
          tasks: [],
        }), { status: 200 })
      }
      bodies.push(String(init?.body))
      return new Response(JSON.stringify({
        task: {
          id: 'aaaaaaaa-0000-4000-8000-000000000099',
          version: 1,
          value: { title: '幂等测试', status: 'notStarted' },
          createdByUid: 'u1',
          updatedByUid: 'u1',
          completedByUid: null,
          completedAt: null,
          createdAt: '2026-12-23T00:00:00.000Z',
          updatedAt: '2026-12-23T00:00:00.000Z',
          deletedAt: null,
        },
        listRevision: '2',
      }), { status: 200 })
    }
    const args = [
      'add',
      '幂等测试',
      '--list',
      LIST_ID,
      '--mutation-id',
      '33333333-3333-4333-8333-333333333333',
      '--step',
      '第一步',
      '--link',
      'https://example.com',
    ]
    expect(await runCli({
      argv: args,
      cwd: dir,
      env: { ...process.env, YLF_TODO_CONFIG_DIR: dir },
      store,
      bindingStore,
      fetchImpl: mockFetch,
      stdout: () => {},
    })).toBe(0)
    expect(await runCli({
      argv: args,
      cwd: dir,
      env: { ...process.env, YLF_TODO_CONFIG_DIR: dir },
      store,
      bindingStore,
      fetchImpl: mockFetch,
      stdout: () => {},
    })).toBe(0)
    expect(bodies).toHaveLength(2)
    expect(bodies[0]).toBe(bodies[1])
  })
})
