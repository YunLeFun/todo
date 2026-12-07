export interface CosAttachmentClientOptions {
  bucket: string
  region: string
  secretId: string
  secretKey: string
  sessionToken?: string
  publicHost?: string
  fetchImpl?: typeof fetch
  now?: () => number
}

export interface CosPresignedUpload {
  uploadUrl: string
  method: 'PUT'
  headers: Record<string, string>
  expiresAt: string
}

export interface CosPresignedDownload {
  url: string
  expiresAt: string
}

export type CosHeadObjectResult
  = | { exists: false }
    | { exists: true, sizeBytes: number, contentType: string | null, etag: string | null }

export interface CosAttachmentClient {
  readonly bucket: string
  readonly region: string
  presignPutObject: (input: {
    key: string
    contentType: string
    sizeBytes: number
    ttlSeconds?: number
    nowMs?: number
  }) => Promise<CosPresignedUpload>
  presignGetObject: (input: {
    key: string
    ttlSeconds?: number
    nowMs?: number
  }) => Promise<CosPresignedDownload>
  headObject: (key: string) => Promise<CosHeadObjectResult>
  getObject: (key: string, maxBytes: number) => Promise<Uint8Array | null>
  putObject: (input: {
    key: string
    contentType: string
    body: Uint8Array
  }) => Promise<void>
  deleteObject: (key: string) => Promise<void>
}

const textEncoder = new TextEncoder()

export function camSafeUrlEncode(input: string): string {
  return encodeURIComponent(input)
    .replace(/!/g, '%21')
    .replace(/\*/g, '%2A')
    .replace(/\(/g, '%28')
    .replace(/\)/g, '%29')
    .replace(/'/g, '%27')
}

export function assertSafeCosKey(rawKey: string): string {
  if (typeof rawKey !== 'string')
    throw new TypeError('COS 对象键必须是字符串')
  if (!rawKey || rawKey.startsWith('/') || rawKey.endsWith('/') || rawKey.includes('//') || rawKey.includes('\\'))
    throw new Error('COS 对象键格式无效')
  for (let i = 0; i < rawKey.length; i += 1) {
    const code = rawKey.charCodeAt(i)
    if (code < 32 || code === 127)
      throw new Error('COS 对象键包含非法控制字符')
  }
  const segments = rawKey.split('/')
  for (const segment of segments) {
    if (!segment || segment === '.' || segment === '..')
      throw new Error('COS 对象键不能包含空段或相对路径段')
  }
  return rawKey
}

function encodeCosPathname(safeKey: string): string {
  return `/${safeKey.split('/').map(seg => camSafeUrlEncode(seg)).join('/')}`
}

function bytesToHex(bytes: ArrayBuffer | Uint8Array): string {
  const view = bytes instanceof Uint8Array
    ? bytes
    : new Uint8Array(bytes)
  return [...view].map(b => b.toString(16).padStart(2, '0')).join('')
}

async function sha1Hex(input: string): Promise<string> {
  const raw = textEncoder.encode(input)
  const copy = new Uint8Array(raw.byteLength)
  copy.set(raw)
  const digest = await crypto.subtle.digest('SHA-1', copy)
  return bytesToHex(digest)
}

async function hmacSha1Hex(secret: string, message: string): Promise<string> {
  const keyRaw = textEncoder.encode(secret)
  const keyCopy = new Uint8Array(keyRaw.byteLength)
  keyCopy.set(keyRaw)
  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    keyCopy,
    { name: 'HMAC', hash: 'SHA-1' },
    false,
    ['sign'],
  )
  const msgRaw = textEncoder.encode(message)
  const msgCopy = new Uint8Array(msgRaw.byteLength)
  msgCopy.set(msgRaw)
  const sig = await crypto.subtle.sign('HMAC', cryptoKey, msgCopy)
  return bytesToHex(sig)
}

function normalizeHost(rawHost: string | undefined, bucket: string, region: string): string {
  const trimmed = rawHost?.trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '')
  if (trimmed)
    return trimmed.toLowerCase()
  return `${bucket}.cos.${region}.myqcloud.com`.toLowerCase()
}

function buildCanonicalPairs(entries: Array<[string, string]>): { keys: string[], encoded: string } {
  const normalized = entries
    .map(([key, value]) => [
      key.toLowerCase(),
      value,
    ] as [string, string])
    .sort(([a], [b]) => (a < b
      ? -1
      : a > b
        ? 1
        : 0))
  const keys = normalized.map(([key]) => key)
  const encoded = normalized
    .map(([key, value]) => `${camSafeUrlEncode(key)}=${camSafeUrlEncode(value)}`)
    .join('&')
  return { keys, encoded }
}

async function signCosRequest(input: {
  method: string
  key: string
  secretId: string
  secretKey: string
  headers: Record<string, string>
  query?: Record<string, string>
  startSec: number
  endSec: number
}): Promise<{
  wirePathname: string
  signTime: string
  keyTime: string
  headerList: string
  urlParamList: string
  signature: string
}> {
  const safeKey = assertSafeCosKey(input.key)
  // Tencent COS V5 signs the decoded UriPathname (`/${safeKey}`) while wire URL segments are percent-encoded.
  const signPathname = `/${safeKey}`
  const wirePathname = encodeCosPathname(safeKey)
  const keyTime = `${input.startSec};${input.endSec}`
  const signKey = await hmacSha1Hex(input.secretKey, keyTime)

  const headerPairs = buildCanonicalPairs(Object.entries(input.headers))
  const queryPairs = buildCanonicalPairs(Object.entries(input.query ?? {}))

  const httpString = [
    input.method.toLowerCase(),
    signPathname,
    queryPairs.encoded,
    headerPairs.encoded,
    '',
  ].join('\n')

  const httpStringHash = await sha1Hex(httpString)
  const stringToSign = [
    'sha1',
    keyTime,
    httpStringHash,
    '',
  ].join('\n')
  const signature = await hmacSha1Hex(signKey, stringToSign)

  return {
    wirePathname,
    signTime: keyTime,
    keyTime,
    headerList: headerPairs.keys.join(';'),
    urlParamList: queryPairs.keys.join(';'),
    signature,
  }
}

export class CosRequestError extends Error {
  readonly status: number

  constructor(status: number, message: string) {
    super(message)
    this.name = 'CosRequestError'
    this.status = status
  }
}

async function readStreamWithLimit(body: ReadableStream<Uint8Array>, maxBytes: number): Promise<Uint8Array> {
  const reader = body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done)
        break
      if (!value || value.byteLength === 0)
        continue
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined)
        throw new CosRequestError(413, 'COS 对象体积超出上限')
      }
      chunks.push(value)
    }
  }
  finally {
    reader.releaseLock()
  }

  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return out
}

/**
 * Create a pure Web Crypto COS V5 client compatible with both Cloudflare Workers and Node.js.
 */
export function createCosAttachmentClient(options: CosAttachmentClientOptions): CosAttachmentClient {
  const bucket = options.bucket.trim()
  const region = options.region.trim()
  const secretId = options.secretId.trim()
  const secretKey = options.secretKey.trim()
  const sessionToken = options.sessionToken?.trim() || ''
  if (!bucket || !region || !secretId || !secretKey)
    throw new Error('COS 配置不完整')

  const defaultHost = `${bucket}.cos.${region}.myqcloud.com`.toLowerCase()
  const publicHost = normalizeHost(options.publicHost, bucket, region)
  const fetchImpl = options.fetchImpl ?? fetch
  const nowFn = options.now ?? (() => Date.now())

  async function buildAuthorizationHeader(
    method: string,
    key: string,
    headers: Record<string, string>,
    ttlSeconds = 120,
  ): Promise<{
    url: string
    authorization: string
  }> {
    const startSec = Math.floor(nowFn() / 1000)
    const endSec = startSec + ttlSeconds
    const signed = await signCosRequest({
      method,
      key,
      secretId,
      secretKey,
      headers: { host: defaultHost, ...headers },
      startSec,
      endSec,
    })
    const authorization = [
      'q-sign-algorithm=sha1',
      `q-ak=${secretId}`,
      `q-sign-time=${signed.signTime}`,
      `q-key-time=${signed.keyTime}`,
      `q-header-list=${signed.headerList}`,
      `q-url-param-list=${signed.urlParamList}`,
      `q-signature=${signed.signature}`,
    ].join('&')
    return {
      url: `https://${defaultHost}${signed.wirePathname}`,
      authorization,
    }
  }

  return {
    bucket,
    region,

    async presignPutObject(input) {
      const ttlSeconds = Math.max(1, input.ttlSeconds ?? 300)
      const nowMs = input.nowMs ?? nowFn()
      const startSec = Math.floor(nowMs / 1000)
      const endSec = startSec + ttlSeconds
      const signHeaders: Record<string, string> = {
        'host': publicHost,
        'content-type': input.contentType,
        'content-length': String(input.sizeBytes),
        'x-cos-acl': 'private',
      }
      const query: Record<string, string> = {}
      if (sessionToken)
        query['x-cos-security-token'] = sessionToken

      const signed = await signCosRequest({
        method: 'PUT',
        key: input.key,
        secretId,
        secretKey,
        headers: signHeaders,
        query,
        startSec,
        endSec,
      })

      const url = new URL(`https://${publicHost}${signed.wirePathname}`)
      if (sessionToken)
        url.searchParams.set('x-cos-security-token', sessionToken)
      url.searchParams.set('q-sign-algorithm', 'sha1')
      url.searchParams.set('q-ak', secretId)
      url.searchParams.set('q-sign-time', signed.signTime)
      url.searchParams.set('q-key-time', signed.keyTime)
      url.searchParams.set('q-header-list', signed.headerList)
      url.searchParams.set('q-url-param-list', signed.urlParamList)
      url.searchParams.set('q-signature', signed.signature)

      return {
        uploadUrl: url.toString(),
        method: 'PUT',
        headers: {
          'Content-Type': input.contentType,
          'Content-Length': String(input.sizeBytes),
          'x-cos-acl': 'private',
        },
        expiresAt: new Date(endSec * 1000).toISOString(),
      }
    },

    async presignGetObject(input) {
      const ttlSeconds = Math.max(1, input.ttlSeconds ?? 300)
      const nowMs = input.nowMs ?? nowFn()
      const startSec = Math.floor(nowMs / 1000)
      const endSec = startSec + ttlSeconds
      const query: Record<string, string> = {
        'response-content-disposition': 'attachment',
      }
      if (sessionToken)
        query['x-cos-security-token'] = sessionToken

      const signed = await signCosRequest({
        method: 'GET',
        key: input.key,
        secretId,
        secretKey,
        headers: { host: publicHost },
        query,
        startSec,
        endSec,
      })

      const url = new URL(`https://${publicHost}${signed.wirePathname}`)
      url.searchParams.set('response-content-disposition', 'attachment')
      if (sessionToken)
        url.searchParams.set('x-cos-security-token', sessionToken)
      url.searchParams.set('q-sign-algorithm', 'sha1')
      url.searchParams.set('q-ak', secretId)
      url.searchParams.set('q-sign-time', signed.signTime)
      url.searchParams.set('q-key-time', signed.keyTime)
      url.searchParams.set('q-header-list', signed.headerList)
      url.searchParams.set('q-url-param-list', signed.urlParamList)
      url.searchParams.set('q-signature', signed.signature)

      return {
        url: url.toString(),
        expiresAt: new Date(endSec * 1000).toISOString(),
      }
    },

    async headObject(key) {
      const headers: Record<string, string> = {}
      if (sessionToken)
        headers['x-cos-security-token'] = sessionToken
      const { url, authorization } = await buildAuthorizationHeader('HEAD', key, headers)
      const response = await fetchImpl(url, {
        method: 'HEAD',
        redirect: 'error',
        signal: AbortSignal.timeout(10_000),
        headers: {
          ...headers,
          Authorization: authorization,
        },
      })
      if (response.status === 404)
        return { exists: false }
      if (!response.ok)
        throw new CosRequestError(response.status, `COS HEAD 请求失败: ${response.status}`)

      const rawLength = response.headers.get('content-length')
      const sizeBytes = rawLength
        ? Number.parseInt(rawLength, 10)
        : Number.NaN
      return {
        exists: true,
        sizeBytes: Number.isFinite(sizeBytes) && sizeBytes >= 0
          ? sizeBytes
          : 0,
        contentType: response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() ?? null,
        etag: response.headers.get('etag')?.trim() ?? null,
      }
    },

    async getObject(key, maxBytes) {
      const headers: Record<string, string> = {}
      if (sessionToken)
        headers['x-cos-security-token'] = sessionToken
      const { url, authorization } = await buildAuthorizationHeader('GET', key, headers)
      const response = await fetchImpl(url, {
        method: 'GET',
        redirect: 'error',
        signal: AbortSignal.timeout(20_000),
        headers: {
          ...headers,
          Authorization: authorization,
        },
      })
      if (response.status === 404)
        return null
      if (!response.ok)
        throw new CosRequestError(response.status, `COS GET 请求失败: ${response.status}`)

      const rawLength = response.headers.get('content-length')
      if (rawLength) {
        const declared = Number.parseInt(rawLength, 10)
        if (Number.isFinite(declared) && declared > maxBytes)
          throw new CosRequestError(413, 'COS 对象体积超出上限')
      }

      if (response.body)
        return await readStreamWithLimit(response.body, maxBytes)

      const buffer = await response.arrayBuffer()
      if (buffer.byteLength > maxBytes)
        throw new CosRequestError(413, 'COS 对象体积超出上限')
      return new Uint8Array(buffer)
    },

    async putObject(input) {
      const headers: Record<string, string> = {
        'content-type': input.contentType,
        'content-length': String(input.body.byteLength),
        'content-disposition': 'attachment',
        'x-cos-acl': 'private',
      }
      if (sessionToken)
        headers['x-cos-security-token'] = sessionToken
      const { url, authorization } = await buildAuthorizationHeader('PUT', input.key, headers)
      const copy = new Uint8Array(input.body.byteLength)
      copy.set(input.body)
      const response = await fetchImpl(url, {
        method: 'PUT',
        redirect: 'error',
        signal: AbortSignal.timeout(20_000),
        headers: {
          'Content-Type': input.contentType,
          'Content-Length': String(input.body.byteLength),
          'Content-Disposition': 'attachment',
          'x-cos-acl': 'private',
          ...(sessionToken
            ? { 'x-cos-security-token': sessionToken }
            : {}),
          'Authorization': authorization,
        },
        body: copy,
      })
      if (!response.ok)
        throw new CosRequestError(response.status, `COS PUT 请求失败: ${response.status}`)
      const bodyText = await response.text().catch(() => '')
      if (/<Error[\s>]/i.test(bodyText))
        throw new CosRequestError(502, 'COS PUT 响应返回 XML Error')
    },

    async deleteObject(key) {
      const headers: Record<string, string> = {}
      if (sessionToken)
        headers['x-cos-security-token'] = sessionToken
      const { url, authorization } = await buildAuthorizationHeader('DELETE', key, headers)
      const response = await fetchImpl(url, {
        method: 'DELETE',
        redirect: 'error',
        signal: AbortSignal.timeout(10_000),
        headers: {
          ...headers,
          Authorization: authorization,
        },
      })
      if (response.status === 404)
        return
      if (!response.ok)
        throw new CosRequestError(response.status, `COS DELETE 请求失败: ${response.status}`)
    },
  }
}
