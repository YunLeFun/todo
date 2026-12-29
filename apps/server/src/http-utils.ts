import type { Context } from 'hono'

const textDecoder = new TextDecoder()

/**
 * Safely retrieve Cloudflare Workers `executionCtx.waitUntil` when running inside Workers.
 */
export function tryGetWaitUntil(c: Context): ((promise: Promise<unknown>) => void) | undefined {
  try {
    const execCtx = c.executionCtx
    if (execCtx && typeof execCtx.waitUntil === 'function')
      return promise => execCtx.waitUntil(promise)
  }
  catch {
    // c.executionCtx throws outside Cloudflare Workers runtime
  }
  return undefined
}

export class BodyTooLargeError extends Error {
  readonly status = 413 as const
  readonly code = 'payload_too_large'

  constructor(message = '请求体超出大小限制') {
    super(message)
    this.name = 'BodyTooLargeError'
  }
}

export class InvalidBodyEncodingError extends Error {
  readonly status = 400 as const
  readonly code = 'invalid_encoding'

  constructor(message = '请求体压缩编码无效或不受支持') {
    super(message)
    this.name = 'InvalidBodyEncodingError'
  }
}

/**
 * Read a Request body incrementally up to `maxBytes` (with gzip/deflate decoding) without buffering unbounded payloads.
 */
export async function readTextWithLimit(request: Request, maxBytes: number): Promise<string> {
  const encoding = (request.headers.get('content-encoding') || '').trim().toLowerCase()
  if (encoding && encoding !== 'identity' && encoding !== 'gzip' && encoding !== 'deflate')
    throw new InvalidBodyEncodingError(`不支持的 Content-Encoding: ${encoding}`)

  if (!encoding || encoding === 'identity') {
    const contentLength = request.headers.get('content-length')
    if (contentLength) {
      const declared = Number.parseInt(contentLength, 10)
      if (Number.isFinite(declared) && declared > maxBytes) {
        await request.body?.cancel()
        throw new BodyTooLargeError()
      }
    }
  }

  if (!request.body)
    return ''

  let stream: ReadableStream<Uint8Array> = request.body
  const compressed = encoding === 'gzip' || encoding === 'deflate'
  if (compressed) {
    try {
      stream = request.body.pipeThrough(
        new DecompressionStream(encoding) as unknown as ReadableWritablePair<Uint8Array, Uint8Array>,
      )
    }
    catch {
      await request.body.cancel().catch(() => undefined)
      throw new InvalidBodyEncodingError()
    }
  }

  const reader = stream.getReader()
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
        await reader.cancel()
        throw new BodyTooLargeError()
      }
      chunks.push(value)
    }
  }
  catch (error) {
    if (error instanceof BodyTooLargeError)
      throw error
    if (compressed)
      throw new InvalidBodyEncodingError()
    throw error
  }
  finally {
    reader.releaseLock()
  }

  if (chunks.length === 0)
    return ''
  if (chunks.length === 1)
    return textDecoder.decode(chunks[0])

  const combined = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    combined.set(chunk, offset)
    offset += chunk.byteLength
  }
  return textDecoder.decode(combined)
}

/**
 * Parse a URL-encoded form body safely with a hard streaming byte ceiling.
 */
export async function parseUrlEncodedBodyWithLimit(request: Request, maxBytes = 16 * 1024): Promise<Record<string, string>> {
  const raw = await readTextWithLimit(request, maxBytes)
  const params = new URLSearchParams(raw)
  const out: Record<string, string> = {}
  for (const [key, value] of params.entries())
    out[key] = value
  return out
}
