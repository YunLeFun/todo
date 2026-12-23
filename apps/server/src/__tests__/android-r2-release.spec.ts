import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  buildAwsCliEnv,
  generateAndroidManifests,
  ImmutabilityError,
  IMMUTABLE_CACHE_CONTROL,
  POINTER_CACHE_CONTROL,
  publishAndroidReleaseToS3,
  validateR2Config,
// @ts-expect-error -- untyped ESM release script under repo root scripts/
} from '../../../../scripts/publish-android-r2.mjs'

interface StoredObject {
  body: Buffer
  contentType: string
  cacheControl: string
  etag: string
}

function createMemoryS3() {
  const objects = new Map<string, StoredObject>()
  const puts: Array<{
    key: string
    cacheControl: string
    contentType: string
    ifMatch?: string
    ifNoneMatch?: string
  }> = []
  let seq = 0

  const nextEtag = () => {
    seq += 1
    return `"etag-${seq}"`
  }

  return {
    objects,
    puts,
    adapter: {
      async headObject(key: string) {
        const obj = objects.get(key)
        if (!obj)
          return null
        return {
          key,
          etag: obj.etag,
          contentLength: obj.body.length,
        }
      },
      async getObjectSha256(key: string) {
        const obj = objects.get(key)
        if (!obj)
          return null
        return createHash('sha256').update(obj.body).digest('hex')
      },
      async getObjectWithEtag(key: string) {
        const obj = objects.get(key)
        if (!obj)
          return null
        return {
          body: obj.body.toString('utf8'),
          etag: obj.etag,
        }
      },
      async putObject(params: {
        key: string
        filePath?: string
        body?: string | Uint8Array
        contentType: string
        cacheControl: string
        ifMatch?: string
        ifNoneMatch?: string
      }) {
        const existing = objects.get(params.key)
        if (params.ifNoneMatch === '*' && existing)
          throw new ImmutabilityError(`412 PreconditionFailed for ${params.key}`)
        if (params.ifMatch !== undefined && existing?.etag !== params.ifMatch)
          throw new ImmutabilityError(`412 ETag mismatch for ${params.key}`)

        const data = params.filePath
          ? await readFile(params.filePath)
          : Buffer.from(params.body ?? '')

        objects.set(params.key, {
          body: data,
          contentType: params.contentType,
          cacheControl: params.cacheControl,
          etag: nextEtag(),
        })
        puts.push({
          key: params.key,
          cacheControl: params.cacheControl,
          contentType: params.contentType,
          ifMatch: params.ifMatch,
          ifNoneMatch: params.ifNoneMatch,
        })
      },
    },
  }
}

function createHeadFetch(
  memoryS3: ReturnType<typeof createMemoryS3>,
  options: {
    overrideStatus?: (url: string) => number | undefined
    overrideLength?: (url: string) => string | null | undefined
  } = {},
) {
  const calls: Array<{ url: string, acceptEncoding: string | null }> = []
  const fetchImpl = async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    const headers = new Headers(init?.headers)
    calls.push({
      url,
      acceptEncoding: headers.get('accept-encoding'),
    })
    const key = new URL(url).pathname.replace(/^\/+/, '')
    const statusOverride = options.overrideStatus?.(url)
    if (statusOverride !== undefined)
      return new Response(null, { status: statusOverride })

    const obj = memoryS3.objects.get(key)
    if (!obj)
      return new Response(null, { status: 404 })

    const lengthOverride = options.overrideLength?.(url)
    const resHeaders = new Headers()
    if (lengthOverride === undefined)
      resHeaders.set('content-length', String(obj.body.length))
    else if (lengthOverride !== null)
      resHeaders.set('content-length', lengthOverride)
    return new Response(null, { status: 200, headers: resHeaders })
  }
  return { calls, fetchImpl: fetchImpl as typeof fetch }
}

const tempDirs: string[] = []

async function makeFixture(versionName: string, versionCode: number, apkContent = 'signed-apk-bytes') {
  const dir = await mkdtemp(join(tmpdir(), 'android-r2-test-'))
  tempDirs.push(dir)
  const tag = `v${versionName}`
  const assetsDir = join(dir, 'release-assets')
  const r2MetaDir = join(dir, 'r2-meta')
  const gradlePath = join(dir, 'build.gradle.kts')

  await writeFile(gradlePath, `android { defaultConfig { versionCode = ${versionCode}\n versionName = "${versionName}" } }\n`, 'utf8')
  const { mkdir } = await import('node:fs/promises')
  await mkdir(assetsDir, { recursive: true })
  await writeFile(join(assetsDir, `yunle-todo-${tag}.apk`), apkContent, 'utf8')
  await writeFile(join(assetsDir, 'yunle-todo.apk'), apkContent, 'utf8')

  const generated = await generateAndroidManifests({
    gradlePath,
    assetsDir,
    r2MetaDir,
    tag,
    repo: 'YunLeFun/todo',
    publishedAt: '2026-12-23T10:00:00.000Z',
    notes: `release ${tag}`,
  })
  return {
    dir,
    assetsDir,
    r2MetaDir,
    gradlePath,
    tag,
    generated,
  }
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

describe('publish-android-r2', () => {
  it('buildAwsCliEnv sets R2-compatible defaults and preserves region override', () => {
    const defaults = buildAwsCliEnv({})
    expect(defaults.AWS_DEFAULT_REGION).toBe('auto')
    expect(defaults.AWS_REQUEST_CHECKSUM_CALCULATION).toBe('when_required')
    expect(defaults.AWS_RESPONSE_CHECKSUM_VALIDATION).toBe('when_required')

    const custom = buildAwsCliEnv({ AWS_DEFAULT_REGION: 'ap-guangzhou' }, 'us-east-1')
    expect(custom.AWS_DEFAULT_REGION).toBe('us-east-1')
  })

  it('validateR2Config handles complete, partial, required, live-channel and 404 fallback cases', async () => {
    const fullEnv = {
      RELEASE_S3_ENDPOINT: 'https://account.r2.cloudflarestorage.com',
      RELEASE_S3_BUCKET: 'yunle-releases',
      RELEASE_S3_ACCESS_KEY_ID: 'key-id',
      RELEASE_S3_SECRET_ACCESS_KEY: 'secret',
    }
    expect(await validateR2Config({ tag: 'v0.1.7', env: fullEnv })).toEqual({ r2Enabled: true })

    await expect(validateR2Config({
      tag: 'v0.1.7',
      env: { RELEASE_S3_BUCKET: 'yunle-releases' },
    })).rejects.toThrow(/Incomplete R2\/S3/)

    await expect(validateR2Config({
      tag: 'v0.1.7',
      env: { RELEASE_REQUIRE_R2: 'true' },
    })).rejects.toThrow(/RELEASE_REQUIRE_R2=true/)

    await expect(validateR2Config({
      tag: 'v0.1.7',
      env: {},
      fetchImpl: (async () => new Response(null, { status: 200 })) as typeof fetch,
    })).rejects.toThrow(/already live/)

    const fallback = await validateR2Config({
      tag: 'v0.1.7',
      env: {},
      fetchImpl: (async () => new Response(null, { status: 404 })) as typeof fetch,
    })
    expect(fallback).toEqual({ r2Enabled: false })
  })

  it('generateAndroidManifests writes GitHub archive manifest and R2 metadata', async () => {
    const fx = await makeFixture('0.1.7', 8, 'apk-v7')
    const ghManifest = JSON.parse(await readFile(fx.generated.archiveManifestPath, 'utf8'))
    expect(ghManifest.apkUrl).toBe('https://github.com/YunLeFun/todo/releases/download/v0.1.7/yunle-todo-v0.1.7.apk')
    expect(ghManifest.fallbackUrl).toBe('https://github.com/YunLeFun/todo/releases/download/v0.1.7/yunle-todo.apk')
    expect(ghManifest.versionCode).toBe(8)

    const r2Manifest = JSON.parse(await readFile(fx.generated.r2ManifestPath!, 'utf8'))
    expect(r2Manifest.apkUrl).toBe('https://dl.yunle.fun/todo/v0.1.7/yunle-todo-v0.1.7.apk')
    expect(r2Manifest.fallbackUrl).toBe('https://github.com/YunLeFun/todo/releases/download/v0.1.7/yunle-todo-v0.1.7.apk')

    const sums = await readFile(fx.generated.r2ChecksumsPath!, 'utf8')
    expect(sums).toBe(`${fx.generated.sha256}  yunle-todo-v0.1.7.apk\n`)

    await expect(generateAndroidManifests({
      gradlePath: fx.gradlePath,
      assetsDir: fx.assetsDir,
      tag: 'v0.1.9',
      repo: 'YunLeFun/todo',
    })).rejects.toThrow(/does not match/)
  })

  it('publishes immutable objects, verifies HEAD with identity encoding, promotes monotonically, and enforces immutability', async () => {
    const memory = createMemoryS3()
    const head = createHeadFetch(memory)
    const fx7 = await makeFixture('0.1.7', 8, 'apk-bytes-v0.1.7')

    // 1. First publish creates immutable artifacts + snapshot + pointer
    const created = await publishAndroidReleaseToS3({
      assetsDir: fx7.assetsDir,
      manifestPath: fx7.generated.r2ManifestPath!,
      checksumsPath: fx7.generated.r2ChecksumsPath!,
      tag: 'v0.1.7',
      s3: memory.adapter,
      fetchImpl: head.fetchImpl,
      verifyDelayMs: 0,
    })
    expect(created.promoted).toBe(true)
    expect(created.reason).toBe('created')
    expect(created.pointerKey).toBe('todo/android-latest.json')

    expect(memory.puts.map(p => [p.key, p.cacheControl, p.ifNoneMatch])).toEqual([
      ['todo/v0.1.7/yunle-todo-v0.1.7.apk', IMMUTABLE_CACHE_CONTROL, '*'],
      ['todo/v0.1.7/SHA256SUMS.txt', IMMUTABLE_CACHE_CONTROL, '*'],
      ['todo/v0.1.7/android-latest.json', IMMUTABLE_CACHE_CONTROL, '*'],
      ['todo/android-latest.json', POINTER_CACHE_CONTROL, '*'],
    ])
    expect(head.calls).toHaveLength(3)
    expect(head.calls.every(c => c.acceptEncoding === 'identity')).toBe(true)

    // 2. Idempotent retry skips uploads and keeps pointer unchanged
    const retry = await publishAndroidReleaseToS3({
      assetsDir: fx7.assetsDir,
      manifestPath: fx7.generated.r2ManifestPath!,
      checksumsPath: fx7.generated.r2ChecksumsPath!,
      tag: 'v0.1.7',
      s3: memory.adapter,
      fetchImpl: head.fetchImpl,
      verifyDelayMs: 0,
    })
    expect(retry.promoted).toBe(false)
    expect(retry.reason).toBe('already-current')
    expect(retry.skippedKeys).toHaveLength(3)

    // 3. Tampered APK on existing tag fails with ImmutabilityError
    const fx7Tampered = await makeFixture('0.1.7', 8, 'TAMPERED-apk-bytes')
    await expect(publishAndroidReleaseToS3({
      assetsDir: fx7Tampered.assetsDir,
      manifestPath: fx7Tampered.generated.r2ManifestPath!,
      checksumsPath: fx7Tampered.generated.r2ChecksumsPath!,
      tag: 'v0.1.7',
      s3: memory.adapter,
      fetchImpl: head.fetchImpl,
      verifyDelayMs: 0,
    })).rejects.toThrow(ImmutabilityError)

    // 4. HEAD verification failure blocks pointer promotion
    const fx8 = await makeFixture('0.1.8', 9, 'apk-bytes-v0.1.8')
    const badHead = createHeadFetch(memory, {
      overrideLength: url => url.endsWith('SHA256SUMS.txt')
        ? null
        : undefined,
    })
    await expect(publishAndroidReleaseToS3({
      assetsDir: fx8.assetsDir,
      manifestPath: fx8.generated.r2ManifestPath!,
      checksumsPath: fx8.generated.r2ChecksumsPath!,
      tag: 'v0.1.8',
      s3: memory.adapter,
      fetchImpl: badHead.fetchImpl,
      maxVerifyAttempts: 1,
      verifyDelayMs: 0,
    })).rejects.toThrow(/Content-Length/)
    expect(JSON.parse(memory.objects.get('todo/android-latest.json')!.body.toString('utf8')).tag).toBe('v0.1.7')

    // 5. Healthy HEAD promotes v0.1.7 -> v0.1.8 with If-Match
    const prevEtag = memory.objects.get('todo/android-latest.json')!.etag
    const upgraded = await publishAndroidReleaseToS3({
      assetsDir: fx8.assetsDir,
      manifestPath: fx8.generated.r2ManifestPath!,
      checksumsPath: fx8.generated.r2ChecksumsPath!,
      tag: 'v0.1.8',
      s3: memory.adapter,
      fetchImpl: head.fetchImpl,
      verifyDelayMs: 0,
    })
    expect(upgraded.promoted).toBe(true)
    expect(upgraded.reason).toBe('upgraded')
    const lastPut = memory.puts.at(-1)!
    expect(lastPut.key).toBe('todo/android-latest.json')
    expect(lastPut.ifMatch).toBe(prevEtag)

    // 6. Older tag refuses downgrade
    const fx6 = await makeFixture('0.1.6', 7, 'apk-bytes-v0.1.6')
    const stale = await publishAndroidReleaseToS3({
      assetsDir: fx6.assetsDir,
      manifestPath: fx6.generated.r2ManifestPath!,
      checksumsPath: fx6.generated.r2ChecksumsPath!,
      tag: 'v0.1.6',
      s3: memory.adapter,
      fetchImpl: head.fetchImpl,
      verifyDelayMs: 0,
    })
    expect(stale.promoted).toBe(false)
    expect(stale.reason).toBe('stale-version')
    expect(JSON.parse(memory.objects.get('todo/android-latest.json')!.body.toString('utf8')).tag).toBe('v0.1.8')
  })
})
