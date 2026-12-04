const textDecoder = new TextDecoder()

export class BodyTooLargeError extends Error {
  readonly status = 413 as const
  readonly code = 'payload_too_large'

  constructor(message = '请求体超出大小限制') {
    super(message)
    this.name = 'BodyTooLargeError'
  }
}

/**
 * Read a Request body incrementally up to `maxBytes` without buffering unbounded payloads.
 */
export async function readTextWithLimit(request: Request, maxBytes: number): Promise<string> {
  const contentLength = request.headers.get('content-length')
  if (contentLength) {
    const declared = Number.parseInt(contentLength, 10)
    if (Number.isFinite(declared) && declared > maxBytes) {
      await request.body?.cancel()
      throw new BodyTooLargeError()
    }
  }

  if (!request.body)
    return ''

  const reader = request.body.getReader()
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
