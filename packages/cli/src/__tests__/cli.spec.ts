import type { PersonalTaskRecord } from '../types.js'
import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { runCli } from '../cli.js'
import { BindingStore, buildProfileKey, FileCredentialStore } from '../storage.js'
import { formatLocalDateKey } from '../validation.js'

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

  it('supports shared task deletion, blocks delete on untrusted repo bindings, and fails on canDelete: false', async () => {
    const dir = makeTempDir()
    const repoDir = join(dir, 'saier')
    mkdirSync(repoDir, { recursive: true })
    writeFileSync(join(repoDir, '.yunle-todo.json'), JSON.stringify({ sharedListId: LIST_ID }))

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

    const sentMutations: Array<Record<string, unknown>> = []
    let canDeleteFlag = true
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
          tasks: [
            {
              id: 'aaaaaaaa-0000-4000-8000-000000000001',
              version: 3,
              value: { title: '待删任务', status: 'notStarted' },
              createdByUid: 'u1',
              updatedByUid: 'u1',
              completedByUid: null,
              completedAt: null,
              createdAt: '2026-12-23T00:00:00.000Z',
              updatedAt: '2026-12-23T00:00:00.000Z',
              deletedAt: null,
              canDelete: canDeleteFlag,
            },
          ],
        }), { status: 200 })
      }
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>
      sentMutations.push(body)
      return new Response(JSON.stringify({
        task: {
          id: body.taskId,
          version: 4,
          value: null,
          createdByUid: 'u1',
          updatedByUid: 'u1',
          completedByUid: null,
          completedAt: null,
          createdAt: '2026-12-23T00:00:00.000Z',
          updatedAt: '2026-12-23T00:01:00.000Z',
          deletedAt: '2026-12-23T00:01:00.000Z',
        },
        listRevision: '2',
      }), { status: 200 })
    }

    // Must block delete/rm on untrusted repo config
    const err: string[] = []
    expect(await runCli({
      argv: ['delete', 'aaaaaaaa'],
      cwd: repoDir,
      env: { ...process.env, YLF_TODO_CONFIG_DIR: dir },
      store,
      bindingStore,
      fetchImpl: mockFetch,
      stderr: s => err.push(s),
    })).toBe(1)
    expect(err.join('\n')).toContain('untrusted_repo_binding')

    // Rejects when canDelete is false
    err.length = 0
    canDeleteFlag = false
    expect(await runCli({
      argv: [
        'delete',
        'aaaaaaaa',
        '--list',
        LIST_ID,
      ],
      cwd: repoDir,
      env: { ...process.env, YLF_TODO_CONFIG_DIR: dir },
      store,
      bindingStore,
      fetchImpl: mockFetch,
      stderr: s => err.push(s),
    })).toBe(1)
    expect(err.join('\n')).toContain('forbidden_delete')

    // Succeeds via rm alias when allowed
    canDeleteFlag = true
    const out: string[] = []
    expect(await runCli({
      argv: [
        'rm',
        'aaaaaaaa',
        '--list',
        LIST_ID,
        '--json',
      ],
      cwd: repoDir,
      env: { ...process.env, YLF_TODO_CONFIG_DIR: dir },
      store,
      bindingStore,
      fetchImpl: mockFetch,
      stdout: s => out.push(s),
    })).toBe(0)
    expect(sentMutations).toHaveLength(1)
    expect(sentMutations[0].value).toBeNull()
    expect(sentMutations[0].expectedVersion).toBe(3)
    expect(JSON.parse(out.join('\n')).deletedTask.value.title).toBe('待删任务')
  })

  it('supports combined lists, personal list create/rename/delete, inbox bind, and personal task CRUD', async () => {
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

    const personalListId = 'cccccccc-0000-4000-8000-000000000001'
    const records: Array<Record<string, unknown>> = [
      {
        id: personalListId,
        kind: 'list',
        version: 1,
        value: { title: '个人开发' },
        updatedAt: '2026-12-23T00:00:00.000Z',
        deletedAt: null,
      },
    ]

    let sharedUnavailable = true
    const mockFetch: typeof fetch = async (url, init) => {
      const u = String(url)
      if (u.endsWith('/v1/shared-lists') && init?.method === 'GET') {
        if (sharedUnavailable)
          return new Response(JSON.stringify({ error: 'shared_lists_unavailable' }), { status: 503 })
        return new Response(JSON.stringify({ lists: [] }), { status: 200 })
      }
      if (u.endsWith('/v1/shared-lists') && init?.method === 'POST') {
        const body = JSON.parse(String(init.body)) as { title: string }
        return new Response(JSON.stringify({
          list: {
            id: LIST_ID,
            title: body.title,
            ownerUid: 'u1',
            role: 'owner',
            membershipInstanceId: MEMBER_ID,
            listRevision: '1',
            allowCollaboratorDelete: false,
            groupTags: [],
            activeTaskCount: 0,
            completedTaskCount: 0,
            memberCount: 1,
            membersPreview: [],
            updatedAt: '2026-12-23T00:00:00.000Z',
          },
        }), { status: 201 })
      }
      if (u.endsWith('/v1/todos/export') || u.includes('/v1/todos/sync')) {
        return new Response(JSON.stringify({
          format: 'yunlefun/todo-backup',
          version: 1,
          exportedAt: '2026-12-23T00:00:00.000Z',
          records,
        }), { status: 200 })
      }
      if (u.endsWith('/v1/todos/mutations')) {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>
        const nextRecord = {
          id: body.id,
          kind: body.kind,
          version: Number(body.version) + 1,
          value: body.value,
          updatedAt: '2026-12-23T00:05:00.000Z',
          deletedAt: body.value === null
            ? '2026-12-23T00:05:00.000Z'
            : null,
        }
        const idx = records.findIndex(r => r.id === body.id)
        if (idx >= 0)
          records[idx] = nextRecord
        else
          records.push(nextRecord)
        return new Response(JSON.stringify({ record: nextRecord }), { status: 200 })
      }
      return new Response('{}', { status: 404 })
    }

    const out: string[] = []
    const err: string[] = []
    const env = { ...process.env, YLF_TODO_CONFIG_DIR: dir }

    // Combined lists gracefully falls back when shared lists return 503
    expect(await runCli({
      argv: ['lists', '--json'],
      cwd: dir,
      env,
      store,
      bindingStore,
      fetchImpl: mockFetch,
      stdout: s => out.push(s),
      stderr: s => err.push(s),
    })).toBe(0)
    const listsJson = JSON.parse(out.join('\n')) as { lists: unknown[], personalLists: Array<{ title: string }> }
    expect(listsJson.lists).toEqual([])
    expect(listsJson.personalLists.map(l => l.title)).toEqual(['个人开发'])

    // Create personal list (default) and shared list (--shared)
    out.length = 0
    sharedUnavailable = false
    expect(await runCli({
      argv: ['list', 'create', '读书计划', '--json'],
      cwd: dir,
      env,
      store,
      bindingStore,
      fetchImpl: mockFetch,
      stdout: s => out.push(s),
    })).toBe(0)
    const createdPersonal = JSON.parse(out.join('\n')) as { scope: string, record: { id: string, value: { title: string } } }
    expect(createdPersonal.scope).toBe('personal')
    expect(createdPersonal.record.value.title).toBe('读书计划')

    out.length = 0
    expect(await runCli({
      argv: [
        'list',
        'create',
        '团队项目',
        '--shared',
        '--json',
      ],
      cwd: dir,
      env,
      store,
      bindingStore,
      fetchImpl: mockFetch,
      stdout: s => out.push(s),
    })).toBe(0)
    expect(JSON.parse(out.join('\n')).scope).toBe('shared')

    // Reject --repo on personal bind
    err.length = 0
    expect(await runCli({
      argv: ['bind', '--inbox', '--repo'],
      cwd: dir,
      env,
      store,
      bindingStore,
      fetchImpl: mockFetch,
      stderr: s => err.push(s),
    })).toBe(1)
    expect(err.join('\n')).toContain('invalid_args')

    // Bind personal list and run full add -> tasks -> step -> done -> delete flow
    expect(await runCli({
      argv: [
        'bind',
        personalListId,
        '--personal',
        '--no-git-remote',
      ],
      cwd: dir,
      env,
      store,
      bindingStore,
      fetchImpl: mockFetch,
      stdout: () => {},
    })).toBe(0)

    out.length = 0
    expect(await runCli({
      argv: [
        'add',
        '写 CLI 文档',
        '--step',
        '补充示例',
        '--json',
      ],
      cwd: dir,
      env,
      store,
      bindingStore,
      fetchImpl: mockFetch,
      stdout: s => out.push(s),
    })).toBe(0)
    const addedTask = JSON.parse(out.join('\n')) as { record: { id: string, value: { listId: string, checklistItems: Array<{ displayName: string }> } } }
    expect(addedTask.record.value.listId).toBe(personalListId)

    out.length = 0
    expect(await runCli({
      argv: ['tasks', '--json'],
      cwd: dir,
      env,
      store,
      bindingStore,
      fetchImpl: mockFetch,
      stdout: s => out.push(s),
    })).toBe(0)
    expect(JSON.parse(out.join('\n')).tasks).toHaveLength(1)

    const taskPrefix = addedTask.record.id.slice(0, 8)
    expect(await runCli({
      argv: ['step', taskPrefix, 'check', '1'],
      cwd: dir,
      env,
      store,
      bindingStore,
      fetchImpl: mockFetch,
      stdout: () => {},
    })).toBe(0)
    expect(await runCli({
      argv: ['done', taskPrefix],
      cwd: dir,
      env,
      store,
      bindingStore,
      fetchImpl: mockFetch,
      stdout: () => {},
    })).toBe(0)
    expect(await runCli({
      argv: ['delete', taskPrefix],
      cwd: dir,
      env,
      store,
      bindingStore,
      fetchImpl: mockFetch,
      stdout: () => {},
    })).toBe(0)

    out.length = 0
    expect(await runCli({
      argv: ['tasks', '--all', '--json'],
      cwd: dir,
      env,
      store,
      bindingStore,
      fetchImpl: mockFetch,
      stdout: s => out.push(s),
    })).toBe(0)
    expect(JSON.parse(out.join('\n')).tasks).toHaveLength(0)

    // Rename & delete the newly created personal list
    expect(await runCli({
      argv: [
        'list',
        'rename',
        createdPersonal.record.id.slice(0, 8),
        '年度书单',
        '--personal',
      ],
      cwd: dir,
      env,
      store,
      bindingStore,
      fetchImpl: mockFetch,
      stdout: () => {},
    })).toBe(0)
    expect(await runCli({
      argv: [
        'list',
        'delete',
        createdPersonal.record.id.slice(0, 8),
        '--personal',
      ],
      cwd: dir,
      env,
      store,
      bindingStore,
      fetchImpl: mockFetch,
      stdout: () => {},
    })).toBe(0)
  })

  it('rejects cross-scope UUID ambiguity, supports list share --preview/partial failure, and manages invites safely', async () => {
    const dir = makeTempDir()
    const repoDir = join(dir, 'untrusted-repo')
    mkdirSync(repoDir, { recursive: true })
    writeFileSync(join(repoDir, '.yunle-todo.json'), JSON.stringify({ sharedListId: LIST_ID }))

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

    const sharedInviteId = '99999999-9999-4999-8999-999999999999'
    let mutateCount = 0
    let inviteCreateCount = 0
    const mockFetch: typeof fetch = async (url, init) => {
      const u = String(url)
      if (u.endsWith('/v1/shared-lists') && init?.method === 'GET') {
        return new Response(JSON.stringify({
          lists: [
            {
              id: LIST_ID,
              title: '同名共享',
              ownerUid: 'u1',
              role: 'owner',
              membershipInstanceId: MEMBER_ID,
              listRevision: '1',
              allowCollaboratorDelete: false,
              groupTags: [],
              activeTaskCount: 0,
              completedTaskCount: 0,
              memberCount: 1,
              membersPreview: [],
              updatedAt: '2026-12-24T00:00:00.000Z',
            },
          ],
        }), { status: 200 })
      }
      if (u.endsWith('/v1/shared-lists') && init?.method === 'POST') {
        const body = JSON.parse(String(init.body)) as { id?: string, title: string }
        return new Response(JSON.stringify({
          list: {
            id: body.id ?? '88888888-8888-4888-8888-888888888888',
            title: body.title,
            ownerUid: 'u1',
            role: 'owner',
            membershipInstanceId: MEMBER_ID,
            listRevision: '1',
            allowCollaboratorDelete: false,
            groupTags: [],
            activeTaskCount: 0,
            completedTaskCount: 0,
            memberCount: 1,
            membersPreview: [],
            updatedAt: '2026-12-24T00:00:00.000Z',
          },
        }), { status: 201 })
      }
      if (u.includes('/v1/shared-lists/') && u.endsWith('/mutations')) {
        mutateCount += 1
        if (mutateCount === 2)
          return new Response(JSON.stringify({ error: 'service_unavailable', message: 'boom' }), { status: 503 })
        const body = JSON.parse(String(init?.body)) as { taskId: string, value: Record<string, unknown> }
        return new Response(JSON.stringify({
          task: {
            id: body.taskId,
            version: 1,
            value: body.value,
            createdByUid: 'u1',
            updatedByUid: 'u1',
            completedByUid: null,
            completedAt: null,
            createdAt: '2026-12-24T00:00:00.000Z',
            updatedAt: '2026-12-24T00:00:00.000Z',
            deletedAt: null,
          },
          listRevision: '2',
        }), { status: 200 })
      }
      if (u.endsWith(`/v1/shared-lists/${LIST_ID}/invites`) && init?.method === 'POST') {
        inviteCreateCount += 1
        return new Response(JSON.stringify({
          invite: {
            id: sharedInviteId,
            expiresAt: '2026-12-31T00:00:00.000Z',
            maxUses: 10,
            useCount: 0,
            createdAt: '2026-12-24T00:00:00.000Z',
          },
          token: 'AbCdEfGhIjKlMnOpQrStUvWx',
        }), { status: 201 })
      }
      if (u.endsWith(`/v1/shared-lists/${LIST_ID}/invites`) && init?.method === 'GET') {
        return new Response(JSON.stringify({
          invites: [
            {
              id: sharedInviteId,
              expiresAt: '2026-12-31T00:00:00.000Z',
              maxUses: 10,
              useCount: 0,
              createdAt: '2026-12-24T00:00:00.000Z',
            },
          ],
        }), { status: 200 })
      }
      if (u.endsWith(`/v1/shared-lists/${LIST_ID}/invites/${sharedInviteId}`) && init?.method === 'DELETE')
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      if (u.endsWith('/v1/todos/export') || u.includes('/v1/todos/sync')) {
        return new Response(JSON.stringify({
          format: 'yunlefun/todo-backup',
          version: 1,
          exportedAt: '2026-12-24T00:00:00.000Z',
          records: [
            {
              id: LIST_ID,
              kind: 'list',
              version: 1,
              value: { title: '同名个人' },
              updatedAt: '2026-12-24T00:00:00.000Z',
              deletedAt: null,
            },
            {
              id: 'aaaa1111-0000-4000-8000-000000000001',
              kind: 'task',
              version: 1,
              value: { title: '任务 1', status: 'inProgress', listId: LIST_ID },
              updatedAt: '2026-12-24T00:00:00.000Z',
              deletedAt: null,
            },
            {
              id: 'aaaa2222-0000-4000-8000-000000000002',
              kind: 'task',
              version: 1,
              value: { title: '任务 2', status: 'waitingOnOthers', listId: LIST_ID },
              updatedAt: '2026-12-24T00:00:00.000Z',
              deletedAt: null,
            },
          ],
        }), { status: 200 })
      }
      return new Response('{}', { status: 404 })
    }

    const env = { ...process.env, YLF_TODO_CONFIG_DIR: dir }
    const out: string[] = []
    const err: string[] = []

    expect(await runCli({
      argv: ['list', 'rename', LIST_ID, '新名'],
      cwd: dir,
      env,
      store,
      bindingStore,
      fetchImpl: mockFetch,
      stderr: s => err.push(s),
    })).toBe(1)
    expect(err.join('\n')).toContain('ambiguous_list_id')
    err.length = 0
    expect(await runCli({
      argv: ['list', 'delete', LIST_ID],
      cwd: dir,
      env,
      store,
      bindingStore,
      fetchImpl: mockFetch,
      stderr: s => err.push(s),
    })).toBe(1)
    expect(err.join('\n')).toContain('ambiguous_list_id')
    err.length = 0
    expect(await runCli({
      argv: ['bind', LIST_ID],
      cwd: dir,
      env,
      store,
      bindingStore,
      fetchImpl: mockFetch,
      stderr: s => err.push(s),
    })).toBe(1)
    expect(err.join('\n')).toContain('ambiguous_list_id')

    out.length = 0
    expect(await runCli({
      argv: [
        'list',
        'share',
        LIST_ID,
        '--preview',
        '--json',
      ],
      cwd: dir,
      env,
      store,
      bindingStore,
      fetchImpl: mockFetch,
      stdout: s => out.push(s),
    })).toBe(0)
    const previewJson = JSON.parse(out.join('\n')) as { preview: boolean, includedCount: number, sourcePreserved: boolean }
    expect(previewJson.preview).toBe(true)
    expect(previewJson.includedCount).toBe(2)
    expect(previewJson.sourcePreserved).toBe(true)
    expect(mutateCount).toBe(0)
    expect(inviteCreateCount).toBe(0)

    out.length = 0
    expect(await runCli({
      argv: ['list', 'share', LIST_ID, '--json'],
      cwd: dir,
      env,
      store,
      bindingStore,
      fetchImpl: mockFetch,
      stdout: s => out.push(s),
    })).toBe(1)
    const shareJson = JSON.parse(out.join('\n')) as { sourcePreserved: boolean, succeededCount: number, failedCount: number }
    expect(shareJson.sourcePreserved).toBe(true)
    expect(shareJson.succeededCount).toBe(1)
    expect(shareJson.failedCount).toBe(1)
    expect(inviteCreateCount).toBe(0)

    err.length = 0
    expect(await runCli({
      argv: ['invite', 'create'],
      cwd: repoDir,
      env,
      store,
      bindingStore,
      fetchImpl: mockFetch,
      stderr: s => err.push(s),
    })).toBe(1)
    expect(err.join('\n')).toContain('untrusted_repo_binding')

    out.length = 0
    expect(await runCli({
      argv: [
        'invite',
        'create',
        LIST_ID,
        '--expires-hours',
        '24',
        '--max-uses',
        '10',
        '--json',
      ],
      cwd: dir,
      env,
      store,
      bindingStore,
      fetchImpl: mockFetch,
      stdout: s => out.push(s),
    })).toBe(0)
    expect(JSON.parse(out.join('\n')).joinUrl).toBe('https://todo.yunle.fun/join#token=AbCdEfGhIjKlMnOpQrStUvWx')
    expect(await runCli({
      argv: ['invite', 'list', LIST_ID, '--json'],
      cwd: dir,
      env,
      store,
      bindingStore,
      fetchImpl: mockFetch,
      stdout: () => {},
    })).toBe(0)
    expect(await runCli({
      argv: [
        'invite',
        'revoke',
        LIST_ID,
        sharedInviteId,
        '--json',
      ],
      cwd: dir,
      env,
      store,
      bindingStore,
      fetchImpl: mockFetch,
      stdout: () => {},
    })).toBe(0)
  })

  it('supports bindings, cross-scope compact tasks/search with filters, move, my-day, and atomic batch step updates', async () => {
    const dir = makeTempDir()
    const repoDir = join(dir, 'saier')
    mkdirSync(repoDir, { recursive: true })
    const env = { ...process.env, YLF_TODO_CONFIG_DIR: dir }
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
      sessionId: 'sess-ai',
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

    const personalListId = '11111111-1111-4111-8111-0000000000a1'
    const otherPersonalListId = '22222222-2222-4222-8222-0000000000b2'
    const sharedListId = '33333333-3333-4333-8333-0000000000c3'
    const memberId = '44444444-4444-4444-8444-0000000000d4'
    const taskInboxId = '55555551-5555-4555-8555-000000000001'
    const taskProjectId = '55555552-5555-4555-8555-000000000002'
    const taskSharedId = '55555553-5555-4555-8555-000000000003'
    const todayKey = formatLocalDateKey()
    const nowIso = new Date().toISOString()
    const oldIso = '2026-01-01T00:00:00.000Z'

    await bindingStore.set(repoDir, {
      sharedListId,
      sharedListTitle: '一起做项目',
      tag: 'saier',
      apiOrigin: 'https://todo-api.yunle.fun',
      authOrigin: 'https://auth.yunle.fun',
      expectedUid: 'u1',
      updatedAt: nowIso,
    })

    const personalTasks: PersonalTaskRecord[] = [
      {
        id: taskInboxId,
        kind: 'task',
        version: 1,
        value: {
          title: '整理 saier 灵感',
          status: 'notStarted',
          importance: 'high',
          myDayDate: todayKey,
          dueDateTime: { dateTime: todayKey },
          body: {
            content: '这是一段非常长的备注 '.repeat(20),
            contentType: 'text',
          },
          checklistItems: [
            { id: 'st-1', displayName: '拆分需求', isChecked: false },
            { id: 'st-2', displayName: '补充链接', isChecked: false },
          ],
          linkedResources: [
            { webUrl: 'https://example.com', displayName: '设计稿' },
          ],
        },
        createdAt: nowIso,
        updatedAt: nowIso,
        deletedAt: null,
      },
      {
        id: taskProjectId,
        kind: 'task',
        version: 1,
        value: {
          title: '归档旧笔记',
          status: 'notStarted',
          importance: 'normal',
          listId: personalListId,
        },
        createdAt: oldIso,
        updatedAt: oldIso,
        deletedAt: null,
      },
    ]

    const sharedTasks = [
      {
        id: taskSharedId,
        version: 1,
        value: {
          title: 'saier 水印插件',
          status: 'waitingOnOthers' as const,
          importance: 'normal' as const,
          tags: ['saier'],
          assigneeUid: 'u1',
          checklistItems: [
            { id: 'sh-1', displayName: '实现导出', isChecked: false },
            { id: 'sh-2', displayName: '加单测', isChecked: false },
          ],
        },
        createdByUid: 'u1',
        updatedByUid: 'u1',
        completedByUid: null,
        completedAt: null,
        createdAt: nowIso,
        updatedAt: nowIso,
        deletedAt: null,
        canDelete: true,
      },
    ]

    let sharedUnavailable = false
    const personalMutations: Array<Record<string, unknown>> = []
    const sharedMutations: Array<Record<string, unknown>> = []

    const mockFetch: typeof fetch = async (input, init) => {
      const url = new URL(String(input))
      if (url.pathname === '/v1/todos/export' || url.pathname === '/v1/todos/sync') {
        return new Response(JSON.stringify({
          records: [
            {
              id: personalListId,
              kind: 'list',
              version: 1,
              value: { title: '项目' },
              updatedAt: nowIso,
              deletedAt: null,
            },
            {
              id: otherPersonalListId,
              kind: 'list',
              version: 1,
              value: { title: '灵感池' },
              updatedAt: nowIso,
              deletedAt: null,
            },
            ...personalTasks,
          ],
          cursor: '1',
          hasMore: false,
        }), {
          status: 200,
          headers: { 'Yunle-Todo-Subject': 'u1' },
        })
      }
      if (url.pathname === '/v1/todos/mutations' && init?.method === 'POST') {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>
        personalMutations.push(body)
        const idx = personalTasks.findIndex(t => t.id === body.id)
        if (idx >= 0) {
          personalTasks[idx] = {
            ...personalTasks[idx],
            version: personalTasks[idx].version + 1,
            value: body.value as typeof personalTasks[number]['value'],
          }
          return new Response(JSON.stringify({ record: personalTasks[idx] }), {
            status: 200,
            headers: { 'Yunle-Todo-Subject': 'u1' },
          })
        }
        const created: PersonalTaskRecord = {
          id: body.id as string,
          kind: 'task',
          version: 1,
          value: body.value as PersonalTaskRecord['value'],
          createdAt: nowIso,
          updatedAt: nowIso,
          deletedAt: null,
        }
        personalTasks.push(created)
        return new Response(JSON.stringify({ record: created }), {
          status: 200,
          headers: { 'Yunle-Todo-Subject': 'u1' },
        })
      }
      if (url.pathname === '/v1/shared-lists') {
        if (sharedUnavailable) {
          return new Response(JSON.stringify({ error: 'shared_lists_unavailable', message: 'unavailable' }), {
            status: 503,
            headers: { 'Yunle-Todo-Subject': 'u1' },
          })
        }
        return new Response(JSON.stringify({
          lists: [
            {
              id: sharedListId,
              title: '一起做项目',
              ownerUid: 'u1',
              role: 'owner',
              membershipInstanceId: memberId,
              listRevision: '1',
              allowCollaboratorDelete: false,
              groupTags: ['saier'],
              activeTaskCount: 1,
              completedTaskCount: 0,
              memberCount: 1,
              membersPreview: [],
              updatedAt: nowIso,
            },
          ],
        }), {
          status: 200,
          headers: { 'Yunle-Todo-Subject': 'u1' },
        })
      }
      if (url.pathname === `/v1/shared-lists/${sharedListId}/snapshot`) {
        return new Response(JSON.stringify({
          list: {
            id: sharedListId,
            title: '一起做项目',
            ownerUid: 'u1',
            role: 'owner',
            membershipInstanceId: memberId,
            listRevision: '1',
            allowCollaboratorDelete: false,
            groupTags: ['saier'],
            updatedAt: nowIso,
          },
          members: [],
          tasks: sharedTasks,
        }), {
          status: 200,
          headers: { 'Yunle-Todo-Subject': 'u1' },
        })
      }
      if (url.pathname === `/v1/shared-lists/${sharedListId}/mutations` && init?.method === 'POST') {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>
        sharedMutations.push(body)
        sharedTasks[0] = {
          ...sharedTasks[0],
          version: sharedTasks[0].version + 1,
          value: body.value as typeof sharedTasks[0]['value'],
        }
        return new Response(JSON.stringify({ task: sharedTasks[0], listRevision: '2' }), {
          status: 200,
          headers: { 'Yunle-Todo-Subject': 'u1' },
        })
      }
      return new Response('not found', { status: 404 })
    }

    const out: string[] = []
    const err: string[] = []

    // 1. bindings --json (pure local read)
    expect(await runCli({
      argv: ['bindings', '--json'],
      cwd: repoDir,
      env,
      store,
      bindingStore,
      stdout: s => out.push(s),
      stderr: s => err.push(s),
    })).toBe(0)
    const bindingsJson = JSON.parse(out.join('\n')) as {
      currentBinding: { source: string, sharedListId: string }
      bindings: Array<{ directory: string, sharedListId: string }>
    }
    expect(bindingsJson.currentBinding.source).toBe('local')
    expect(bindingsJson.currentBinding.sharedListId).toBe(sharedListId)
    expect(bindingsJson.bindings).toHaveLength(1)

    // 2. tasks --all-scopes --compact --sort updated --limit 2 --json
    out.length = 0
    expect(await runCli({
      argv: [
        'tasks',
        '--all-scopes',
        '--compact',
        '--sort',
        'updated',
        '--limit',
        '2',
        '--json',
      ],
      cwd: dir,
      env,
      store,
      bindingStore,
      fetchImpl: mockFetch,
      stdout: s => out.push(s),
    })).toBe(0)
    const compactAll = JSON.parse(out.join('\n')) as {
      scope: string
      totalCount: number
      returnedCount: number
      truncated: boolean
      tasks: Array<{ id: string, scope: string, notePreview?: string, hasNote: boolean, stepProgress?: string }>
    }
    expect(compactAll.scope).toBe('all')
    expect(compactAll.totalCount).toBe(3)
    expect(compactAll.returnedCount).toBe(2)
    expect(compactAll.truncated).toBe(true)
    const inboxCompact = compactAll.tasks.find(t => t.id === taskInboxId)
    expect(inboxCompact?.hasNote).toBe(true)
    expect(inboxCompact?.notePreview?.endsWith('…')).toBe(true)
    expect(inboxCompact?.stepProgress).toBe('0/2')

    // 3. search across all scopes with compact output + graceful 503 degradation
    out.length = 0
    expect(await runCli({
      argv: [
        'search',
        'saier',
        '--compact',
        '--json',
      ],
      cwd: dir,
      env,
      store,
      bindingStore,
      fetchImpl: mockFetch,
      stdout: s => out.push(s),
    })).toBe(0)
    const searchRes = JSON.parse(out.join('\n')) as { totalCount: number, tasks: Array<{ id: string }> }
    expect(searchRes.totalCount).toBe(2)

    sharedUnavailable = true
    out.length = 0
    expect(await runCli({
      argv: [
        'tasks',
        '--all-scopes',
        '--compact',
        '--json',
      ],
      cwd: dir,
      env,
      store,
      bindingStore,
      fetchImpl: mockFetch,
      stdout: s => out.push(s),
    })).toBe(0)
    const degradedRes = JSON.parse(out.join('\n')) as { sharedUnavailable?: boolean, totalCount: number }
    expect(degradedRes.sharedUnavailable).toBe(true)
    expect(degradedRes.totalCount).toBe(2)
    sharedUnavailable = false

    // 4. filter flags: --my-day, --important, --due-before, --updated-since
    out.length = 0
    expect(await runCli({
      argv: [
        'tasks',
        '--personal',
        '--my-day',
        '--important',
        '--due-before',
        'today',
        '--updated-since',
        '24h',
        '--compact',
        '--json',
      ],
      cwd: dir,
      env,
      store,
      bindingStore,
      fetchImpl: mockFetch,
      stdout: s => out.push(s),
    })).toBe(0)
    const filteredPersonal = JSON.parse(out.join('\n')) as { totalCount: number, tasks: Array<{ id: string }> }
    expect(filteredPersonal.totalCount).toBe(1)
    expect(filteredPersonal.tasks[0].id).toBe(taskInboxId)

    // 5. move personal task inbox -> list, list -> inbox; shared task move rejected
    out.length = 0
    expect(await runCli({
      argv: [
        'move',
        taskInboxId.slice(0, 8),
        '--inbox',
        '--to',
        otherPersonalListId.slice(0, 8),
        '--json',
      ],
      cwd: dir,
      env,
      store,
      bindingStore,
      fetchImpl: mockFetch,
      stdout: s => out.push(s),
    })).toBe(0)
    const moveRes = JSON.parse(out.join('\n')) as { targetListId: string, targetListTitle: string }
    expect(moveRes.targetListId).toBe(otherPersonalListId)
    expect(moveRes.targetListTitle).toBe('灵感池')

    out.length = 0
    expect(await runCli({
      argv: [
        'move',
        taskInboxId.slice(0, 8),
        '--personal',
        '--to-inbox',
        '--json',
      ],
      cwd: dir,
      env,
      store,
      bindingStore,
      fetchImpl: mockFetch,
      stdout: s => out.push(s),
    })).toBe(0)
    expect(JSON.parse(out.join('\n')).targetListId).toBeNull()

    err.length = 0
    expect(await runCli({
      argv: [
        'move',
        taskSharedId.slice(0, 8),
        '--to-inbox',
        '--json',
      ],
      cwd: repoDir,
      env,
      store,
      bindingStore,
      fetchImpl: mockFetch,
      stderr: s => err.push(s),
    })).toBe(1)
    expect(err.join('\n')).toContain('unsupported_for_shared')

    // 6. add & update with --my-day / --no-my-day / --my-day-date and atomic steps
    out.length = 0
    expect(await runCli({
      argv: [
        'add',
        '今日新任务',
        '--inbox',
        '--my-day',
        '--json',
      ],
      cwd: dir,
      env,
      store,
      bindingStore,
      fetchImpl: mockFetch,
      stdout: s => out.push(s),
    })).toBe(0)
    const createdRec = JSON.parse(out.join('\n')).record as { value: { myDayDate?: string } }
    expect(createdRec.value.myDayDate).toBe(todayKey)

    const mutCountBefore = personalMutations.length
    expect(await runCli({
      argv: [
        'update',
        taskInboxId.slice(0, 8),
        '--inbox',
        '--no-my-day',
        '--step-check',
        '1,2',
        '--step-add',
        '回归验收',
        '--json',
      ],
      cwd: dir,
      env,
      store,
      bindingStore,
      fetchImpl: mockFetch,
      stdout: () => {},
    })).toBe(0)
    expect(personalMutations.length).toBe(mutCountBefore + 1)
    const updatedVal = personalMutations[personalMutations.length - 1].value as {
      myDayDate?: string
      checklistItems: Array<{ displayName: string, isChecked: boolean }>
    }
    expect(updatedVal.myDayDate).toBeUndefined()
    expect(updatedVal.checklistItems.map(s => s.isChecked)).toEqual([true, true, false])

    // 7. step remove all MUST be rejected; wait --step-check all works atomically on shared task
    err.length = 0
    expect(await runCli({
      argv: [
        'step',
        taskSharedId.slice(0, 8),
        'remove',
        'all',
        '--json',
      ],
      cwd: repoDir,
      env,
      store,
      bindingStore,
      fetchImpl: mockFetch,
      stderr: s => err.push(s),
    })).toBe(1)
    expect(err.join('\n')).toContain('invalid_step')

    const sharedMutBefore = sharedMutations.length
    expect(await runCli({
      argv: [
        'wait',
        taskSharedId.slice(0, 8),
        '--step-check',
        'all',
        '--note-append',
        '全部就绪',
        '--json',
      ],
      cwd: repoDir,
      env,
      store,
      bindingStore,
      fetchImpl: mockFetch,
      stdout: () => {},
    })).toBe(0)
    expect(sharedMutations.length).toBe(sharedMutBefore + 1)
    const sharedVal = sharedMutations[sharedMutations.length - 1].value as {
      status: string
      checklistItems: Array<{ isChecked: boolean }>
    }
    expect(sharedVal.status).toBe('waitingOnOthers')
    expect(sharedVal.checklistItems.every(s => s.isChecked)).toBe(true)

    // 8. step check 1 2 (space-separated) works in a single mutation
    const mutBeforeSpace = personalMutations.length
    expect(await runCli({
      argv: [
        'step',
        taskInboxId.slice(0, 8),
        'uncheck',
        '1',
        '2',
        '--inbox',
        '--json',
      ],
      cwd: dir,
      env,
      store,
      bindingStore,
      fetchImpl: mockFetch,
      stdout: () => {},
    })).toBe(0)
    expect(personalMutations.length).toBe(mutBeforeSpace + 1)
    const uncheckedVal = personalMutations[personalMutations.length - 1].value as {
      checklistItems: Array<{ isChecked: boolean }>
    }
    expect(uncheckedVal.checklistItems.map(s => s.isChecked)).toEqual([false, false, false])
  })

  it('covers Round-2 review fixes, cross-scope show, brief, attachments, and note-file/stdin', async () => {
    const dir = makeTempDir()
    const unboundDir = join(dir, 'unbound')
    const repoDir = join(dir, 'bound-other')
    mkdirSync(unboundDir, { recursive: true })
    mkdirSync(repoDir, { recursive: true })
    const env = { ...process.env, YLF_TODO_CONFIG_DIR: dir }
    const store = new FileCredentialStore({
      filePath: join(dir, 'creds.json'),
      lockPath: join(dir, 'creds.lock'),
    })
    const bindingStore = new BindingStore({
      filePath: join(dir, 'bindings.json'),
      lockPath: join(dir, 'bindings.lock'),
    })
    const key = buildProfileKey('https://auth.yunle.fun', 'https://todo-api.yunle.fun', 'todo-cli')
    const now = new Date()
    const todayKey = formatLocalDateKey(now)
    const nowIso = now.toISOString()

    // Seed binding for another account to confirm logged-out `bindings` does not leak it
    await bindingStore.set(repoDir, {
      sharedListId: LIST_ID,
      sharedListTitle: '别人清单',
      apiOrigin: 'https://todo-api.yunle.fun',
      authOrigin: 'https://auth.yunle.fun',
      expectedUid: 'other-user',
      updatedAt: nowIso,
    })

    const out: string[] = []
    const err: string[] = []
    expect(await runCli({
      argv: ['bindings', '--json'],
      cwd: repoDir,
      env,
      store,
      bindingStore,
      stdout: s => out.push(s),
      stderr: s => err.push(s),
    })).toBe(0)
    const loggedOutBindings = JSON.parse(out.join('\n')) as { currentUid: string | null, currentBinding: unknown, bindings: unknown[] }
    expect(loggedOutBindings.currentUid).toBeNull()
    expect(loggedOutBindings.currentBinding).toBeNull()
    expect(loggedOutBindings.bindings).toHaveLength(0)

    await store.set(key, {
      sessionId: 'sess-r2',
      uid: 'u1',
      accessToken: 'at',
      refreshToken: 'rt',
      expiresAt: Date.now() + 300_000,
      scope: 'openid offline_access todos:read todos:write',
      issuer: 'https://auth.yunle.fun/api/auth',
      authOrigin: 'https://auth.yunle.fun',
      apiOrigin: 'https://todo-api.yunle.fun',
      clientId: 'todo-cli',
    })

    const attBytes = new Uint8Array(Buffer.from('png-mock-data'))
    const attSha = createHash('sha256').update(attBytes).digest('hex')
    const sharedListA = '11111111-1111-4111-8111-0000000000aa'
    const sharedListB = '22222222-2222-4222-8222-0000000000bb'
    const collidingUuid = '99999999-9999-4999-8999-999999999999'
    const personalTaskId = '77777771-7777-4777-8777-000000000001'
    const overdueTaskId = '77777772-7777-4777-8777-000000000002'
    const completedTaskId = '77777773-7777-4777-8777-000000000003'
    const personalMutations: Array<Record<string, unknown>> = []
    let sharedSnapshot503 = false

    const personalTasks: PersonalTaskRecord[] = [
      {
        id: personalTaskId,
        kind: 'task',
        version: 1,
        value: {
          title: '带附件 HTML 笔记',
          status: 'notStarted',
          body: { content: '<p>R&amp;D 验收截图</p>', contentType: 'html' },
          checklistItems: [
            { id: '1,2', displayName: '字面逗号ID步骤', isChecked: false },
            { id: 'dup', displayName: '重复ID-1', isChecked: false },
            { id: 'dup', displayName: '重复ID-2', isChecked: false },
            { id: 'legacy', isChecked: false } as unknown as { id: string, displayName: string, isChecked: boolean },
          ],
          attachments: [
            {
              id: 'att_1234aaaa',
              name: '../shot.png',
              contentType: 'image/png',
              size: attBytes.byteLength,
              sha256: attSha,
            },
          ],
        },
        createdAt: nowIso,
        updatedAt: nowIso,
        deletedAt: null,
      },
      {
        id: overdueTaskId,
        kind: 'task',
        version: 1,
        value: {
          title: '逾期任务应出现在我的一天',
          status: 'inProgress',
          dueDateTime: { dateTime: '2026-01-01T00:00:00.000Z' },
        },
        createdAt: nowIso,
        updatedAt: nowIso,
        deletedAt: null,
      },
      {
        id: completedTaskId,
        kind: 'task',
        version: 1,
        value: {
          title: '已完成任务也能被 show 查到',
          status: 'completed',
        },
        createdAt: nowIso,
        updatedAt: nowIso,
        deletedAt: null,
      },
      {
        id: collidingUuid,
        kind: 'task',
        version: 1,
        value: { title: '个人侧冲突UUID', status: 'notStarted' },
        createdAt: nowIso,
        updatedAt: nowIso,
        deletedAt: null,
      },
    ]

    const mockFetch: typeof fetch = async (input, init) => {
      const url = new URL(String(input))
      if (url.pathname === '/v1/todos/export' || url.pathname === '/v1/todos/sync') {
        return new Response(JSON.stringify({
          records: personalTasks,
          cursor: '1',
          hasMore: false,
        }), {
          status: 200,
          headers: { 'Yunle-Todo-Subject': 'u1' },
        })
      }
      if (url.pathname === '/v1/todos/mutations' && init?.method === 'POST') {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>
        personalMutations.push(body)
        const idx = personalTasks.findIndex(t => t.id === body.id)
        if (idx >= 0) {
          personalTasks[idx] = {
            ...personalTasks[idx],
            version: personalTasks[idx].version + 1,
            value: body.value as PersonalTaskRecord['value'],
          }
          return new Response(JSON.stringify({ record: personalTasks[idx] }), {
            status: 200,
            headers: { 'Yunle-Todo-Subject': 'u1' },
          })
        }
        return new Response('not found', { status: 404 })
      }
      if (url.pathname === '/v1/todos/attachments/att_1234aaaa/download-url') {
        return new Response(JSON.stringify({
          url: 'https://cos.example.com/att_1234aaaa?q-signature=TOPSECRET',
          expiresAt: '2026-12-28T15:00:00.000Z',
        }), {
          status: 200,
          headers: { 'Yunle-Todo-Subject': 'u1' },
        })
      }
      if (url.hostname === 'cos.example.com') {
        return new Response(attBytes, { status: 200 })
      }
      if (url.pathname === '/v1/shared-lists') {
        return new Response(JSON.stringify({
          lists: [
            {
              id: sharedListA,
              title: '共享A',
              ownerUid: 'u1',
              role: 'owner',
              membershipInstanceId: MEMBER_ID,
              listRevision: '1',
              allowCollaboratorDelete: false,
              groupTags: [],
              activeTaskCount: 1,
              completedTaskCount: 0,
              memberCount: 1,
              membersPreview: [],
              updatedAt: nowIso,
            },
            {
              id: sharedListB,
              title: '共享B',
              ownerUid: 'u1',
              role: 'owner',
              membershipInstanceId: MEMBER_ID,
              listRevision: '1',
              allowCollaboratorDelete: false,
              groupTags: [],
              activeTaskCount: 1,
              completedTaskCount: 0,
              memberCount: 1,
              membersPreview: [],
              updatedAt: nowIso,
            },
          ],
        }), {
          status: 200,
          headers: { 'Yunle-Todo-Subject': 'u1' },
        })
      }
      if (url.pathname === `/v1/shared-lists/${sharedListA}/snapshot`) {
        if (sharedSnapshot503) {
          return new Response(JSON.stringify({ error: 'shared_storage_not_ready', message: 'not ready' }), {
            status: 503,
            headers: { 'Yunle-Todo-Subject': 'u1' },
          })
        }
        return new Response(JSON.stringify({
          list: {
            id: sharedListA,
            title: '共享A',
            ownerUid: 'u1',
            role: 'owner',
            membershipInstanceId: MEMBER_ID,
            listRevision: '1',
            allowCollaboratorDelete: false,
            groupTags: [],
            updatedAt: nowIso,
          },
          members: [],
          tasks: [
            {
              id: collidingUuid,
              version: 1,
              value: { title: '共享侧冲突UUID', status: 'notStarted' },
              createdByUid: 'u1',
              updatedByUid: 'u1',
              completedByUid: null,
              completedAt: null,
              createdAt: nowIso,
              updatedAt: nowIso,
              deletedAt: null,
              canDelete: true,
            },
          ],
        }), {
          status: 200,
          headers: { 'Yunle-Todo-Subject': 'u1' },
        })
      }
      if (url.pathname === `/v1/shared-lists/${sharedListB}/snapshot`) {
        return new Response(JSON.stringify({
          list: {
            id: sharedListB,
            title: '共享B',
            ownerUid: 'u1',
            role: 'owner',
            membershipInstanceId: MEMBER_ID,
            listRevision: '1',
            allowCollaboratorDelete: false,
            groupTags: [],
            updatedAt: nowIso,
          },
          members: [],
          tasks: [
            {
              id: '88888888-8888-4888-8888-000000000001',
              version: 1,
              value: {
                title: '共享关键词任务',
                status: 'waitingOnOthers',
                tags: ['ai'],
              },
              createdByUid: 'u1',
              updatedByUid: 'u1',
              completedByUid: null,
              completedAt: null,
              createdAt: nowIso,
              updatedAt: nowIso,
              deletedAt: null,
              canDelete: true,
            },
          ],
        }), {
          status: 200,
          headers: { 'Yunle-Todo-Subject': 'u1' },
        })
      }
      return new Response('not found', { status: 404 })
    }

    // 1. HTML search + legacy undefined step displayName must not crash
    out.length = 0
    expect(await runCli({
      argv: ['search', 'R&D', '--compact', '--json'],
      cwd: unboundDir,
      env,
      store,
      bindingStore,
      fetchImpl: mockFetch,
      stdout: s => out.push(s),
    })).toBe(0)
    const htmlSearch = JSON.parse(out.join('\n')) as { totalCount: number, tasks: Array<{ notePreview?: string, attachmentCount?: number }> }
    expect(htmlSearch.totalCount).toBe(1)
    expect(htmlSearch.tasks[0].notePreview).toContain('R&D')
    expect(htmlSearch.tasks[0].attachmentCount).toBe(1)

    // 2. search --shared works outside any bound directory
    out.length = 0
    expect(await runCli({
      argv: [
        'search',
        '共享关键词',
        '--shared',
        '--compact',
        '--json',
      ],
      cwd: unboundDir,
      env,
      store,
      bindingStore,
      fetchImpl: mockFetch,
      stdout: s => out.push(s),
    })).toBe(0)
    expect(JSON.parse(out.join('\n')).totalCount).toBe(1)

    // 3. My Day includes overdue unfinished personal task (default includeOverdue semantics)
    out.length = 0
    expect(await runCli({
      argv: [
        'tasks',
        '--personal',
        '--my-day',
        '--compact',
        '--json',
      ],
      cwd: unboundDir,
      env,
      store,
      bindingStore,
      fetchImpl: mockFetch,
      stdout: s => out.push(s),
    })).toBe(0)
    expect(JSON.parse(out.join('\n')).tasks.map((t: { id: string }) => t.id)).toContain(overdueTaskId)

    // 4. Cross-scope show: completed task found with original shape, duplicate FULL UUID throws 409
    out.length = 0
    expect(await runCli({
      argv: [
        'show',
        completedTaskId.slice(0, 8),
        '--json',
      ],
      cwd: unboundDir,
      env,
      store,
      bindingStore,
      fetchImpl: mockFetch,
      stdout: s => out.push(s),
    })).toBe(0)
    const showCompleted = JSON.parse(out.join('\n')) as { scope: string, task: { id: string } }
    expect(showCompleted.scope).toBe('personal')
    expect(showCompleted.task.id).toBe(completedTaskId)

    err.length = 0
    expect(await runCli({
      argv: ['show', collidingUuid, '--json'],
      cwd: unboundDir,
      env,
      store,
      bindingStore,
      fetchImpl: mockFetch,
      stderr: s => err.push(s),
    })).toBe(1)
    expect(err.join('\n')).toContain('ambiguous_task_id')

    // 5. Shared snapshot 503 degradation in brief & show (no false 404)
    sharedSnapshot503 = true
    out.length = 0
    expect(await runCli({
      argv: ['brief', '--limit', '1', '--json'],
      cwd: unboundDir,
      env,
      store,
      bindingStore,
      fetchImpl: mockFetch,
      stdout: s => out.push(s),
    })).toBe(0)
    const briefJson = JSON.parse(out.join('\n')) as {
      todayKey: string
      sharedUnavailable?: boolean
      counts: { activeTotal: number, overdue: number, waitingOnOthers: number }
      buckets: { overdue: unknown[] }
    }
    expect(briefJson.todayKey).toBe(todayKey)
    expect(briefJson.sharedUnavailable).toBe(true)
    expect(briefJson.counts.overdue).toBe(1)
    expect(briefJson.counts.waitingOnOthers).toBe(1)
    expect(briefJson.buckets.overdue).toHaveLength(1)

    err.length = 0
    expect(await runCli({
      argv: ['show', 'missing-id-xyz', '--json'],
      cwd: unboundDir,
      env,
      store,
      bindingStore,
      fetchImpl: mockFetch,
      stderr: s => err.push(s),
    })).toBe(1)
    expect(err.join('\n')).toContain('shared_lists_unavailable')
    sharedSnapshot503 = false

    // 6. attachments list + download (no presigned URL leakage) + shared rejected
    out.length = 0
    expect(await runCli({
      argv: [
        'attachments',
        personalTaskId.slice(0, 8),
        '--json',
      ],
      cwd: unboundDir,
      env,
      store,
      bindingStore,
      fetchImpl: mockFetch,
      stdout: s => out.push(s),
    })).toBe(0)
    expect(JSON.parse(out.join('\n')).attachments).toHaveLength(1)

    const downloadDir = join(dir, 'downloads')
    out.length = 0
    expect(await runCli({
      argv: [
        'attachments',
        personalTaskId.slice(0, 8),
        '1',
        '--download',
        '--out',
        downloadDir,
        '--json',
      ],
      cwd: unboundDir,
      env,
      store,
      bindingStore,
      fetchImpl: mockFetch,
      stdout: s => out.push(s),
    })).toBe(0)
    const rawOut = out.join('\n')
    expect(rawOut).not.toContain('TOPSECRET')
    const dlJson = JSON.parse(rawOut) as { downloaded: Array<{ savedPath: string }> }
    expect(readFileSync(dlJson.downloaded[0].savedPath)).toEqual(Buffer.from(attBytes))

    err.length = 0
    expect(await runCli({
      argv: ['attachments', '88888888', '--json'],
      cwd: unboundDir,
      env,
      store,
      bindingStore,
      fetchImpl: mockFetch,
      stderr: s => err.push(s),
    })).toBe(1)
    expect(err.join('\n')).toContain('unsupported_for_shared')

    // 7. Extra positionals, empty step selector, literal comma step ID, duplicate ID check all, note-file conflicts
    err.length = 0
    expect(await runCli({
      argv: [
        'done',
        personalTaskId.slice(0, 8),
        '--inbox',
        '--step-check',
        '1',
        '2',
        '3',
        '--json',
      ],
      cwd: unboundDir,
      env,
      store,
      bindingStore,
      fetchImpl: mockFetch,
      stderr: s => err.push(s),
    })).toBe(1)
    expect(err.join('\n')).toContain('invalid_args')

    err.length = 0
    expect(await runCli({
      argv: [
        'done',
        personalTaskId.slice(0, 8),
        '--inbox',
        '--step-check',
        '',
        '--json',
      ],
      cwd: unboundDir,
      env,
      store,
      bindingStore,
      fetchImpl: mockFetch,
      stderr: s => err.push(s),
    })).toBe(1)
    expect(err.join('\n')).toContain('invalid_step')

    err.length = 0
    expect(await runCli({
      argv: [
        'add',
        '幂等任务',
        '--inbox',
        '--my-day',
        '--mutation-id',
        'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        '--json',
      ],
      cwd: unboundDir,
      env,
      store,
      bindingStore,
      fetchImpl: mockFetch,
      stderr: s => err.push(s),
    })).toBe(1)
    expect(err.join('\n')).toContain('invalid_args')

    err.length = 0
    expect(await runCli({
      argv: [
        'update',
        personalTaskId.slice(0, 8),
        '--inbox',
        '--note-append-file',
        'a',
        '--note-replace-file',
        'b',
        '--json',
      ],
      cwd: unboundDir,
      env,
      store,
      bindingStore,
      fetchImpl: mockFetch,
      stderr: s => err.push(s),
    })).toBe(1)
    expect(err.join('\n')).toContain('invalid_args')

    // check all toggles BOTH duplicate-ID steps
    expect(await runCli({
      argv: [
        'step',
        personalTaskId.slice(0, 8),
        'check',
        'all',
        '--inbox',
        '--json',
      ],
      cwd: unboundDir,
      env,
      store,
      bindingStore,
      fetchImpl: mockFetch,
      stdout: () => {},
    })).toBe(0)
    const afterAll = personalTasks[0].value?.checklistItems ?? []
    expect(afterAll.every(s => s.isChecked)).toBe(true)

    // literal comma ID '1,2' removes ONLY that step, not steps 1 and 2
    expect(await runCli({
      argv: [
        'step',
        personalTaskId.slice(0, 8),
        'remove',
        '1,2',
        '--inbox',
        '--json',
      ],
      cwd: unboundDir,
      env,
      store,
      bindingStore,
      fetchImpl: mockFetch,
      stdout: () => {},
    })).toBe(0)
    const afterRemoveComma = personalTasks[0].value?.checklistItems ?? []
    expect(afterRemoveComma.map(s => s.displayName)).toEqual(['重复ID-1', '重复ID-2', undefined])

    // --note-append-file - reads multiline text from stdin
    expect(await runCli({
      argv: [
        'update',
        personalTaskId.slice(0, 8),
        '--inbox',
        '--note-append-file',
        '-',
        '--json',
      ],
      cwd: unboundDir,
      env,
      store,
      bindingStore,
      fetchImpl: mockFetch,
      stdin: '【进展】\n第一行\n第二行',
      stdout: () => {},
    })).toBe(0)
    expect((personalTasks[0].value?.body as { content: string }).content).toContain('【进展】\n第一行\n第二行')

    // Round-2 follow-up regressions:
    // a) --all-scopes rejected on write commands
    err.length = 0
    expect(await runCli({
      argv: [
        'delete',
        personalTaskId.slice(0, 8),
        '--all-scopes',
        '--json',
      ],
      cwd: unboundDir,
      env,
      store,
      bindingStore,
      fetchImpl: mockFetch,
      stderr: s => err.push(s),
    })).toBe(1)
    expect(err.join('\n')).toContain('invalid_args')

    // b) hashtag search '#ai' matches tag 'ai'
    out.length = 0
    expect(await runCli({
      argv: [
        'search',
        '#ai',
        '--compact',
        '--json',
      ],
      cwd: unboundDir,
      env,
      store,
      bindingStore,
      fetchImpl: mockFetch,
      stdout: s => out.push(s),
    })).toBe(0)
    expect(JSON.parse(out.join('\n')).totalCount).toBe(1)

    // c) partial snapshot 503 must NOT return a single personal match as unique
    sharedSnapshot503 = true
    err.length = 0
    expect(await runCli({
      argv: [
        'show',
        personalTaskId.slice(0, 8),
        '--json',
      ],
      cwd: unboundDir,
      env,
      store,
      bindingStore,
      fetchImpl: mockFetch,
      stderr: s => err.push(s),
    })).toBe(1)
    expect(err.join('\n')).toContain('shared_lists_unavailable')
    sharedSnapshot503 = false

    // d) attachments list respects selector (invalid selector -> 404)
    err.length = 0
    expect(await runCli({
      argv: [
        'attachments',
        personalTaskId.slice(0, 8),
        '99',
        '--json',
      ],
      cwd: unboundDir,
      env,
      store,
      bindingStore,
      fetchImpl: mockFetch,
      stderr: s => err.push(s),
    })).toBe(1)
    expect(err.join('\n')).toContain('attachment_not_found')

    // e) case-distinct step IDs ('abc' and 'ABC') are both toggled in one batch
    personalTasks[0].value!.checklistItems = [
      { id: 'abc', displayName: 'lower', isChecked: false },
      { id: 'ABC', displayName: 'upper', isChecked: false },
    ]
    expect(await runCli({
      argv: [
        'step',
        personalTaskId.slice(0, 8),
        'check',
        'abc',
        'ABC',
        '--inbox',
        '--json',
      ],
      cwd: unboundDir,
      env,
      store,
      bindingStore,
      fetchImpl: mockFetch,
      stdout: () => {},
    })).toBe(0)
    expect(personalTasks[0].value!.checklistItems.every(s => s.isChecked)).toBe(true)

    // f) relative --note-append-file resolves against CLI cwd override, not process.cwd()
    const noteFile = join(unboundDir, 'note.md')
    writeFileSync(noteFile, '来自 cwd 的说明', 'utf8')
    expect(await runCli({
      argv: [
        'update',
        personalTaskId.slice(0, 8),
        '--inbox',
        '--note-append-file',
        './note.md',
        '--json',
      ],
      cwd: unboundDir,
      env,
      store,
      bindingStore,
      fetchImpl: mockFetch,
      stdout: () => {},
    })).toBe(0)
    expect((personalTasks[0].value?.body as { content: string }).content).toContain('来自 cwd 的说明')

    // g) empty HTML body '<p><br></p>' yields hasNote: false and does not match 'br'
    personalTasks[0].value!.body = { content: '<p><br></p>', contentType: 'html' }
    out.length = 0
    expect(await runCli({
      argv: [
        'search',
        'br',
        '--personal',
        '--compact',
        '--json',
      ],
      cwd: unboundDir,
      env,
      store,
      bindingStore,
      fetchImpl: mockFetch,
      stdout: s => out.push(s),
    })).toBe(0)
    expect(JSON.parse(out.join('\n')).totalCount).toBe(0)

    // h) --my-day --all excludes historically completed overdue tasks, includes ones completed today
    personalTasks[1].value!.status = 'completed'
    personalTasks[1].value!.completedDateTime = { dateTime: '2026-01-02T00:00:00.0000000', timeZone: 'UTC' }
    out.length = 0
    expect(await runCli({
      argv: [
        'tasks',
        '--personal',
        '--my-day',
        '--all',
        '--compact',
        '--json',
      ],
      cwd: unboundDir,
      env,
      store,
      bindingStore,
      fetchImpl: mockFetch,
      stdout: s => out.push(s),
    })).toBe(0)
    expect(JSON.parse(out.join('\n')).tasks.map((t: { id: string }) => t.id)).not.toContain(overdueTaskId)

    personalTasks[1].value!.completedDateTime = { dateTime: nowIso, timeZone: 'UTC' }
    out.length = 0
    expect(await runCli({
      argv: [
        'tasks',
        '--personal',
        '--my-day',
        '--all',
        '--compact',
        '--json',
      ],
      cwd: unboundDir,
      env,
      store,
      bindingStore,
      fetchImpl: mockFetch,
      stdout: s => out.push(s),
    })).toBe(0)
    expect(JSON.parse(out.join('\n')).tasks.map((t: { id: string }) => t.id)).toContain(overdueTaskId)
  })

  it('supports reminder, recurrence, my-day, and batch steps on personal tasks and rejects them on shared tasks', async () => {
    const dir = makeTempDir()
    const env = { ...process.env, YLF_TODO_CONFIG_DIR: dir }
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

    const personalTaskId = '05b386c5-b213-8236-ad31-2e4812238c1a'
    const personalListId = 'a0e8fbd2-8525-8092-a471-ec12cbf64a2f'
    const sharedTaskId = 'bbbbbbbb-0000-4000-8000-000000000010'
    let personalVersion = 1
    let personalValue: Record<string, unknown> = {
      title: '吃药',
      status: 'notStarted',
      importance: 'high',
      listId: personalListId,
      myDayDate: '2026-12-28',
      isReminderOn: false,
      checklistItems: [],
      linkedResources: [],
      tags: [],
      body: { content: '', contentType: 'text' },
    }
    const createdValues: Array<Record<string, unknown>> = []

    const mockFetch: typeof fetch = async (url, init) => {
      const u = String(url)
      if (u.endsWith('/v1/todos/export') || u.includes('/v1/todos/sync')) {
        return new Response(JSON.stringify({
          cursor: '1',
          hasMore: false,
          records: [
            {
              id: personalListId,
              kind: 'list',
              version: 1,
              value: { title: '任务' },
              updatedAt: '2026-12-28T07:00:00.000Z',
              deletedAt: null,
            },
            {
              id: personalTaskId,
              kind: 'task',
              version: personalVersion,
              value: personalValue,
              updatedAt: '2026-12-28T07:00:00.000Z',
              deletedAt: null,
            },
          ],
        }), {
          status: 200,
          headers: { 'Yunle-Todo-Subject': 'u1' },
        })
      }
      if (u.endsWith('/v1/todos/mutations')) {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>
        createdValues.push(body.value as Record<string, unknown>)
        if (body.id === personalTaskId) {
          personalVersion = Number(body.version) + 1
          personalValue = body.value as Record<string, unknown>
        }
        return new Response(JSON.stringify({
          record: {
            id: body.id,
            kind: body.kind,
            version: Number(body.version) + 1,
            value: body.value,
            updatedAt: '2026-12-28T07:05:00.000Z',
            deletedAt: null,
          },
        }), {
          status: 200,
          headers: { 'Yunle-Todo-Subject': 'u1' },
        })
      }
      if (u.includes('/snapshot')) {
        return new Response(JSON.stringify({
          list: {
            id: LIST_ID,
            title: '共享清单',
            ownerUid: 'u1',
            role: 'owner',
            membershipInstanceId: MEMBER_ID,
            listRevision: '1',
            allowCollaboratorDelete: false,
            groupTags: [],
            updatedAt: '2026-12-28T07:00:00.000Z',
          },
          members: [],
          tasks: [
            {
              id: sharedTaskId,
              version: 1,
              value: { title: '共享任务', status: 'notStarted' },
              createdByUid: 'u1',
              updatedByUid: 'u1',
              completedByUid: null,
              completedAt: null,
              createdAt: '2026-12-28T07:00:00.000Z',
              updatedAt: '2026-12-28T07:00:00.000Z',
              deletedAt: null,
            },
          ],
        }), {
          status: 200,
          headers: { 'Yunle-Todo-Subject': 'u1' },
        })
      }
      return new Response('{}', { status: 404 })
    }

    const out: string[] = []
    const err: string[] = []

    // Update personal task with title, note, due, remind, repeat monthly:14, and batch steps
    expect(await runCli({
      argv: [
        'update',
        '05b386c5',
        '--personal',
        '--title',
        '吃伊曲康唑胶囊',
        '--note-append',
        '每月 14 号起连吃 7 天',
        '--due',
        '2027-01-14',
        '--remind',
        '2027-01-14T09:00',
        '--tz',
        'Asia/Shanghai',
        '--repeat',
        'monthly:14',
        '--step',
        '第 1 天',
        '--step',
        '第 2 天',
      ],
      cwd: dir,
      env,
      store,
      bindingStore,
      fetchImpl: mockFetch,
      stdout: s => out.push(s),
      stderr: s => err.push(s),
    })).toBe(0)
    expect(personalValue).toMatchObject({
      title: '吃伊曲康唑胶囊',
      body: { content: '每月 14 号起连吃 7 天', contentType: 'text' },
      dueDateTime: { dateTime: '2027-01-14T00:00:00.0000000', timeZone: 'UTC' },
      isReminderOn: true,
      reminderDateTime: { dateTime: '2027-01-14T09:00:00+08:00', timeZone: 'Asia/Shanghai' },
      recurrence: {
        pattern: { type: 'absoluteMonthly', interval: 1, dayOfMonth: 14 },
        range: { type: 'noEnd', startDate: '2027-01-14' },
      },
      myDayDate: '2026-12-28',
    })
    expect((personalValue.checklistItems as Array<{ displayName: string }>).map(s => s.displayName)).toEqual([
      '第 1 天',
      '第 2 天',
    ])

    // Show displays reminder, recurrence label, and my-day
    out.length = 0
    expect(await runCli({
      argv: ['show', '05b386c5', '--personal'],
      cwd: dir,
      env,
      store,
      bindingStore,
      fetchImpl: mockFetch,
      stdout: s => out.push(s),
      stderr: s => err.push(s),
    })).toBe(0)
    const detail = out.join('\n')
    expect(detail).toContain('提醒: 2027-01-14T09:00:00+08:00 (Asia/Shanghai)')
    expect(detail).toContain('重复: 每月 14 日')
    expect(detail).toContain('我的一天: 2026-12-28')

    // Update --repeat without --due reuses existing dueDateTime as anchor
    expect(await runCli({
      argv: [
        'update',
        '05b386c5',
        '--personal',
        '--repeat',
        'monthly',
      ],
      cwd: dir,
      env,
      store,
      bindingStore,
      fetchImpl: mockFetch,
      stdout: () => {},
      stderr: s => err.push(s),
    })).toBe(0)
    expect(personalValue.recurrence).toEqual({
      pattern: { type: 'absoluteMonthly', interval: 1, dayOfMonth: 14 },
      range: { type: 'noEnd', startDate: '2027-01-14' },
    })

    // Clear reminder, recurrence, and my-day
    expect(await runCli({
      argv: [
        'update',
        '05b386c5',
        '--personal',
        '--remind',
        'none',
        '--repeat',
        'none',
        '--no-my-day',
      ],
      cwd: dir,
      env,
      store,
      bindingStore,
      fetchImpl: mockFetch,
      stdout: () => {},
      stderr: s => err.push(s),
    })).toBe(0)
    expect(personalValue.isReminderOn).toBeUndefined()
    expect(personalValue.reminderDateTime).toBeUndefined()
    expect(personalValue.recurrence).toBeUndefined()
    expect(personalValue.myDayDate).toBeUndefined()

    // Add personal task with reminder, recurrence, and my-day
    expect(await runCli({
      argv: [
        'add',
        '复查',
        '--inbox',
        '--due',
        '2027-02-14',
        '--remind',
        '2027-02-14T10:30',
        '--tz',
        'Asia/Shanghai',
        '--repeat',
        'monthly:14',
        '--my-day-date',
        '2027-02-14',
      ],
      cwd: dir,
      env,
      store,
      bindingStore,
      fetchImpl: mockFetch,
      stdout: () => {},
      stderr: s => err.push(s),
    })).toBe(0)
    const addedVal = createdValues[createdValues.length - 1]
    expect(addedVal).toMatchObject({
      title: '复查',
      dueDateTime: { dateTime: '2027-02-14T00:00:00.0000000', timeZone: 'UTC' },
      isReminderOn: true,
      reminderDateTime: { dateTime: '2027-02-14T10:30:00+08:00', timeZone: 'Asia/Shanghai' },
      recurrence: {
        pattern: { type: 'absoluteMonthly', interval: 1, dayOfMonth: 14 },
        range: { type: 'noEnd', startDate: '2027-02-14' },
      },
      myDayDate: '2027-02-14',
    })

    // Reject personal-only options on shared list
    err.length = 0
    expect(await runCli({
      argv: [
        'update',
        sharedTaskId,
        '--list',
        LIST_ID,
        '--remind',
        '2027-01-14T09:00',
        '--json',
      ],
      cwd: dir,
      env,
      store,
      bindingStore,
      fetchImpl: mockFetch,
      stdout: () => {},
      stderr: s => err.push(s),
    })).toBe(1)
    expect(err.join('\n')).toContain('unsupported_shared_feature')

    err.length = 0
    expect(await runCli({
      argv: [
        'add',
        '共享测试',
        '--list',
        LIST_ID,
        '--repeat',
        'daily',
        '--json',
      ],
      cwd: dir,
      env,
      store,
      bindingStore,
      fetchImpl: mockFetch,
      stdout: () => {},
      stderr: s => err.push(s),
    })).toBe(1)
    expect(err.join('\n')).toContain('unsupported_shared_feature')
  })

  it('spawns next occurrence on personal done and supports --move-to while rejecting it on shared lists', async () => {
    const dir = makeTempDir()
    const env = { ...process.env, YLF_TODO_CONFIG_DIR: dir }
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

    const listA = 'a0e8fbd2-8525-8092-a471-ec12cbf64a2f'
    const listB = 'b0e8fbd2-8525-8092-a471-ec12cbf64a2f'
    const taskId = '05b386c5-b213-8236-ad31-2e4812238c1a'
    const sharedTaskId = 'bbbbbbbb-0000-4000-8000-000000000010'
    let records: Array<Record<string, unknown>> = [
      {
        id: listA,
        kind: 'list',
        version: 1,
        value: { title: '任务' },
        updatedAt: '2026-12-28T07:00:00.000Z',
        deletedAt: null,
      },
      {
        id: listB,
        kind: 'list',
        version: 1,
        value: { title: '健康管理' },
        updatedAt: '2026-12-28T07:00:00.000Z',
        deletedAt: null,
      },
      {
        id: taskId,
        kind: 'task',
        version: 1,
        value: {
          title: '吃伊曲康唑胶囊（中午 12:30）',
          status: 'notStarted',
          importance: 'high',
          listId: listA,
          dueDateTime: { dateTime: '2027-01-14T00:00:00.0000000', timeZone: 'UTC' },
          isReminderOn: true,
          reminderDateTime: { dateTime: '2027-01-14T12:30:00', timeZone: 'Asia/Shanghai' },
          recurrence: {
            pattern: { type: 'absoluteMonthly', interval: 1, dayOfMonth: 14 },
            range: { type: 'noEnd', startDate: '2027-01-14' },
          },
          checklistItems: [
            { id: 's1', displayName: '第 1 天', isChecked: true },
          ],
        },
        updatedAt: '2026-12-28T07:00:00.000Z',
        deletedAt: null,
      },
    ]

    const mockFetch: typeof fetch = async (url, init) => {
      const u = String(url)
      if (u.endsWith('/v1/todos/export') || u.includes('/v1/todos/sync')) {
        return new Response(JSON.stringify({
          records: records.filter(r => r.deletedAt === null),
        }), {
          status: 200,
          headers: { 'Yunle-Todo-Subject': 'u1' },
        })
      }
      if (u.includes('/v1/todos/sync')) {
        return new Response(JSON.stringify({
          records,
          cursor: '1',
          hasMore: false,
        }), {
          status: 200,
          headers: { 'Yunle-Todo-Subject': 'u1' },
        })
      }
      if (u.endsWith('/v1/todos/mutations')) {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>
        const saved = {
          id: body.id,
          kind: body.kind,
          version: Number(body.version) + 1,
          value: body.value,
          updatedAt: '2026-12-28T07:10:00.000Z',
          deletedAt: null,
        }
        records = records.filter(r => r.id !== saved.id).concat(saved)
        return new Response(JSON.stringify({ record: saved }), {
          status: 200,
          headers: { 'Yunle-Todo-Subject': 'u1' },
        })
      }
      if (u.includes('/snapshot')) {
        return new Response(JSON.stringify({
          list: {
            id: LIST_ID,
            title: '共享清单',
            ownerUid: 'u1',
            role: 'owner',
            membershipInstanceId: MEMBER_ID,
            listRevision: '1',
            allowCollaboratorDelete: false,
            groupTags: [],
            updatedAt: '2026-12-28T07:00:00.000Z',
          },
          members: [],
          tasks: [
            {
              id: sharedTaskId,
              version: 1,
              value: { title: '共享任务', status: 'notStarted' },
              createdByUid: 'u1',
              updatedByUid: 'u1',
              completedByUid: null,
              completedAt: null,
              createdAt: '2026-12-28T07:00:00.000Z',
              updatedAt: '2026-12-28T07:00:00.000Z',
              deletedAt: null,
            },
          ],
        }), {
          status: 200,
          headers: { 'Yunle-Todo-Subject': 'u1' },
        })
      }
      return new Response('{}', { status: 404 })
    }

    const out: string[] = []
    const err: string[] = []

    // Complete recurring personal task via `done`
    expect(await runCli({
      argv: ['done', '05b386c5', '--personal'],
      cwd: dir,
      env,
      store,
      bindingStore,
      fetchImpl: mockFetch,
      stdout: s => out.push(s),
      stderr: s => err.push(s),
    })).toBe(0)
    const doneOutput = out.join('\n')
    expect(doneOutput).toContain('已完成:')
    expect(doneOutput).toContain('已生成下一期重复待办:')
    expect(doneOutput).toContain('2027-02-14')

    const nextTask = records.find(r => r.kind === 'task' && r.id !== taskId) as { id: string, value: Record<string, unknown> }
    expect(nextTask).toBeTruthy()
    expect(nextTask.value.reminderDateTime).toEqual({
      dateTime: '2027-02-14T12:30:00+08:00',
      timeZone: 'Asia/Shanghai',
    })

    // Move nextTask to listB by prefix, then to inbox
    out.length = 0
    expect(await runCli({
      argv: [
        'update',
        nextTask.id.slice(0, 8),
        '--personal',
        '--move-to',
        'b0e8fbd2',
      ],
      cwd: dir,
      env,
      store,
      bindingStore,
      fetchImpl: mockFetch,
      stdout: s => out.push(s),
      stderr: s => err.push(s),
    })).toBe(0)
    expect((records.find(r => r.id === nextTask.id)?.value as Record<string, unknown>).listId).toBe(listB)

    expect(await runCli({
      argv: [
        'update',
        nextTask.id.slice(0, 8),
        '--personal',
        '--move-to',
        'inbox',
      ],
      cwd: dir,
      env,
      store,
      bindingStore,
      fetchImpl: mockFetch,
      stdout: () => {},
      stderr: s => err.push(s),
    })).toBe(0)
    expect((records.find(r => r.id === nextTask.id)?.value as Record<string, unknown>).listId).toBeUndefined()

    // Reject --move-to on shared list
    err.length = 0
    expect(await runCli({
      argv: [
        'update',
        sharedTaskId,
        '--list',
        LIST_ID,
        '--move-to',
        'inbox',
        '--json',
      ],
      cwd: dir,
      env,
      store,
      bindingStore,
      fetchImpl: mockFetch,
      stdout: () => {},
      stderr: s => err.push(s),
    })).toBe(1)
    expect(err.join('\n')).toContain('unsupported_for_shared')
  })

  it('persists initial due date for recurrence, guards mutation-id drift, and rejects unsupported command flags', async () => {
    const dir = makeTempDir()
    const env = { ...process.env, YLF_TODO_CONFIG_DIR: dir }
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

    const undatedId = '05b386c5-b213-8236-ad31-2e4812238c99'
    let records: Array<Record<string, unknown>> = [
      {
        id: undatedId,
        kind: 'task',
        version: 1,
        value: { title: '无截止日期任务', status: 'notStarted' },
        updatedAt: '2026-12-28T07:00:00.000Z',
        deletedAt: null,
      },
    ]

    const mockFetch: typeof fetch = async (url, init) => {
      const u = String(url)
      if (u.endsWith('/v1/todos/export') || u.includes('/v1/todos/sync')) {
        return new Response(JSON.stringify({ records, cursor: '1', hasMore: false }), {
          status: 200,
          headers: { 'Yunle-Todo-Subject': 'u1' },
        })
      }
      if (u.endsWith('/v1/todos/mutations')) {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>
        const saved = {
          id: body.id,
          kind: body.kind,
          version: Number(body.version) + 1,
          value: body.value,
          updatedAt: '2026-12-28T07:10:00.000Z',
          deletedAt: null,
        }
        records = records.filter(r => r.id !== saved.id).concat(saved)
        return new Response(JSON.stringify({ record: saved }), {
          status: 200,
          headers: { 'Yunle-Todo-Subject': 'u1' },
        })
      }
      return new Response('{}', { status: 404 })
    }

    const err: string[] = []

    // Unsupported flags on done / add must fail with invalid_args
    expect(await runCli({
      argv: [
        'done',
        undatedId,
        '--personal',
        '--repeat',
        'none',
        '--json',
      ],
      cwd: dir,
      env,
      store,
      bindingStore,
      fetchImpl: mockFetch,
      stdout: () => {},
      stderr: s => err.push(s),
    })).toBe(1)
    expect(err.join('\n')).toContain('invalid_args')

    err.length = 0
    expect(await runCli({
      argv: [
        'add',
        '测试',
        '--personal',
        '--move-to',
        'inbox',
        '--json',
      ],
      cwd: dir,
      env,
      store,
      bindingStore,
      fetchImpl: mockFetch,
      stdout: () => {},
      stderr: s => err.push(s),
    })).toBe(1)
    expect(err.join('\n')).toContain('invalid_args')

    // Explicit --mutation-id rejects clock-dependent --my-day and unanchored --repeat
    err.length = 0
    expect(await runCli({
      argv: [
        'add',
        '幂等今日',
        '--inbox',
        '--mutation-id',
        '33333333-3333-4333-8333-333333333333',
        '--my-day',
        '--json',
      ],
      cwd: dir,
      env,
      store,
      bindingStore,
      fetchImpl: mockFetch,
      stdout: () => {},
      stderr: s => err.push(s),
    })).toBe(1)
    expect(err.join('\n')).toContain('invalid_args')

    err.length = 0
    expect(await runCli({
      argv: [
        'add',
        '幂等重复',
        '--inbox',
        '--mutation-id',
        '33333333-3333-4333-8333-333333333333',
        '--repeat',
        'daily',
        '--json',
      ],
      cwd: dir,
      env,
      store,
      bindingStore,
      fetchImpl: mockFetch,
      stdout: () => {},
      stderr: s => err.push(s),
    })).toBe(1)
    expect(err.join('\n')).toContain('invalid_args')

    // add --repeat daily --repeat-count 2 without --due persists dueDateTime = startDate
    expect(await runCli({
      argv: [
        'add',
        '两次打卡',
        '--inbox',
        '--repeat',
        'daily',
        '--repeat-count',
        '2',
      ],
      cwd: dir,
      env,
      store,
      bindingStore,
      fetchImpl: mockFetch,
      stdout: () => {},
      stderr: s => err.push(s),
    })).toBe(0)
    const created = records.find(r => r.id !== undatedId) as { value: Record<string, unknown> }
    const createdRec = created.value.recurrence as { range: { startDate: string } }
    expect(created.value.dueDateTime).toEqual({
      dateTime: `${createdRec.range.startDate}T00:00:00.0000000`,
      timeZone: 'UTC',
    })

    // update undated task with --repeat daily persists dueDateTime = startDate
    expect(await runCli({
      argv: [
        'update',
        undatedId,
        '--personal',
        '--repeat',
        'daily',
        '--repeat-start',
        '2027-01-14',
      ],
      cwd: dir,
      env,
      store,
      bindingStore,
      fetchImpl: mockFetch,
      stdout: () => {},
      stderr: s => err.push(s),
    })).toBe(0)
    const updatedUndated = records.find(r => r.id === undatedId) as { value: Record<string, unknown> }
    expect(updatedUndated.value.dueDateTime).toEqual({
      dateTime: '2027-01-14T00:00:00.0000000',
      timeZone: 'UTC',
    })

    // update --repeat daily --due none must be rejected
    err.length = 0
    expect(await runCli({
      argv: [
        'update',
        undatedId,
        '--personal',
        '--repeat',
        'daily',
        '--due',
        'none',
        '--json',
      ],
      cwd: dir,
      env,
      store,
      bindingStore,
      fetchImpl: mockFetch,
      stdout: () => {},
      stderr: s => err.push(s),
    })).toBe(1)
    expect(err.join('\n')).toContain('invalid_args')

    // Explicit --mutation-id rejects host-timezone local --remind without --tz
    err.length = 0
    expect(await runCli({
      argv: [
        'add',
        '幂等提醒',
        '--inbox',
        '--mutation-id',
        '33333333-3333-4333-8333-333333333333',
        '--remind',
        '2027-01-14T09:00',
        '--json',
      ],
      cwd: dir,
      env,
      store,
      bindingStore,
      fetchImpl: mockFetch,
      stdout: () => {},
      stderr: s => err.push(s),
    })).toBe(1)
    expect(err.join('\n')).toContain('invalid_args')

    // update --repeat-start without --due validates against existing due date
    err.length = 0
    expect(await runCli({
      argv: [
        'update',
        undatedId,
        '--personal',
        '--repeat',
        'daily',
        '--repeat-start',
        '2027-02-01',
        '--json',
      ],
      cwd: dir,
      env,
      store,
      bindingStore,
      fetchImpl: mockFetch,
      stdout: () => {},
      stderr: s => err.push(s),
    })).toBe(1)
    expect(err.join('\n')).toContain('invalid_recurrence')
  })

  it('supports repeatable --remind on add/update/show with cap, clear, and deterministic --mutation-id IDs', async () => {
    const dir = makeTempDir()
    const env = { ...process.env, YLF_TODO_CONFIG_DIR: dir }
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

    let records: Array<Record<string, unknown>> = []
    const mutationBodies: Array<Record<string, unknown>> = []
    const mockFetch: typeof fetch = async (url, init) => {
      const u = String(url)
      if (u.endsWith('/v1/todos/export') || u.includes('/v1/todos/sync')) {
        return new Response(JSON.stringify({ records, cursor: '1', hasMore: false }), {
          status: 200,
          headers: { 'Yunle-Todo-Subject': 'u1' },
        })
      }
      if (u.endsWith('/v1/todos/mutations')) {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>
        mutationBodies.push(body)
        const saved = {
          id: body.id,
          kind: body.kind,
          version: Number(body.version) + 1,
          value: body.value,
          updatedAt: '2026-12-28T07:10:00.000Z',
          deletedAt: null,
        }
        records = records.filter(r => r.id !== saved.id).concat(saved)
        return new Response(JSON.stringify({ record: saved }), {
          status: 200,
          headers: { 'Yunle-Todo-Subject': 'u1' },
        })
      }
      return new Response('{}', { status: 404 })
    }

    const out: string[] = []
    const err: string[] = []
    const mutationId = '44444444-4444-4444-8444-444444444444'

    // Deterministic --mutation-id produces identical additionalReminders IDs across retries
    for (let i = 0; i < 2; i += 1) {
      expect(await runCli({
        argv: [
          'add',
          '双提醒吃药',
          '--inbox',
          '--mutation-id',
          mutationId,
          '--remind',
          '2027-01-14T18:30',
          '--remind',
          '2027-01-14T12:30',
          '--tz',
          'Asia/Shanghai',
          '--json',
        ],
        cwd: dir,
        env,
        store,
        bindingStore,
        fetchImpl: mockFetch,
        stdout: s => out.push(s),
        stderr: s => err.push(s),
      })).toBe(0)
    }
    expect(mutationBodies[0].value).toEqual(mutationBodies[1].value)
    const createdValue = mutationBodies[0].value as {
      reminderDateTime: { dateTime: string }
      additionalReminders: Array<{ id: string, dateTime: string }>
    }
    expect(createdValue.reminderDateTime.dateTime).toBe('2027-01-14T12:30:00+08:00')
    expect(createdValue.additionalReminders).toHaveLength(1)
    expect(createdValue.additionalReminders[0].dateTime).toBe('2027-01-14T18:30:00+08:00')
    const createdId = String(mutationBodies[0].id)

    // show prints primary and additional reminders
    out.length = 0
    expect(await runCli({
      argv: ['show', createdId, '--inbox'],
      cwd: dir,
      env,
      store,
      bindingStore,
      fetchImpl: mockFetch,
      stdout: s => out.push(s),
      stderr: s => err.push(s),
    })).toBe(0)
    expect(out.join('\n')).toContain('提醒: 2027-01-14T12:30:00+08:00')
    expect(out.join('\n')).toContain('附加提醒: 2027-01-14T18:30:00+08:00')

    // Reject > 5 reminders
    err.length = 0
    expect(await runCli({
      argv: [
        'add',
        '过多提醒',
        '--inbox',
        '--remind',
        '2027-01-14T08:00Z',
        '--remind',
        '2027-01-14T09:00Z',
        '--remind',
        '2027-01-14T10:00Z',
        '--remind',
        '2027-01-14T11:00Z',
        '--remind',
        '2027-01-14T12:00Z',
        '--remind',
        '2027-01-14T13:00Z',
        '--json',
      ],
      cwd: dir,
      env,
      store,
      bindingStore,
      fetchImpl: mockFetch,
      stdout: () => {},
      stderr: s => err.push(s),
    })).toBe(1)
    expect(err.join('\n')).toContain('invalid_reminder')

    // Reject mixing --remind none with another --remind
    err.length = 0
    expect(await runCli({
      argv: [
        'update',
        createdId,
        '--inbox',
        '--remind',
        'none',
        '--remind',
        '2027-01-14T09:00Z',
        '--json',
      ],
      cwd: dir,
      env,
      store,
      bindingStore,
      fetchImpl: mockFetch,
      stdout: () => {},
      stderr: s => err.push(s),
    })).toBe(1)
    expect(err.join('\n')).toContain('invalid_reminder')

    // Updating to a single --remind removes stale additionalReminders
    expect(await runCli({
      argv: [
        'update',
        createdId,
        '--inbox',
        '--remind',
        '2027-01-14T09:00Z',
      ],
      cwd: dir,
      env,
      store,
      bindingStore,
      fetchImpl: mockFetch,
      stdout: () => {},
      stderr: s => err.push(s),
    })).toBe(0)
    const afterSingle = records.find(r => r.id === createdId) as { value: Record<string, unknown> }
    expect(afterSingle.value.reminderDateTime).toEqual({ dateTime: '2027-01-14T09:00:00Z', timeZone: 'UTC' })
    expect(afterSingle.value.additionalReminders).toBeUndefined()

    // --remind none clears all reminders
    expect(await runCli({
      argv: [
        'update',
        createdId,
        '--inbox',
        '--remind',
        'none',
      ],
      cwd: dir,
      env,
      store,
      bindingStore,
      fetchImpl: mockFetch,
      stdout: () => {},
      stderr: s => err.push(s),
    })).toBe(0)
    const afterClear = records.find(r => r.id === createdId) as { value: Record<string, unknown> }
    expect(afterClear.value.isReminderOn).toBeUndefined()
    expect(afterClear.value.reminderDateTime).toBeUndefined()
    expect(afterClear.value.additionalReminders).toBeUndefined()
  })
})
