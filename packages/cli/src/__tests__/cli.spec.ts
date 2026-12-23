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
      if (u.endsWith('/v1/todos/export')) {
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
      if (u.endsWith('/v1/todos/export')) {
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
})
