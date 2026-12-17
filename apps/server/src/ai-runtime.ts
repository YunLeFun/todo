const path = '/internal/v1/ai/generate'

export interface AiPointsConfig {
  secret: string
  maxMicroPoints: number
}

interface Generation {
  appId: string
  capability: string
  uid: string
  requestId: string
  input: Record<string, unknown>
  timeoutMs?: number
}

// This is a server-only protocol. Never spread HTTP request fields into the envelope.
export async function generate(fetchImpl: typeof fetch, config: AiPointsConfig, command: Generation) {
  const { appId, capability, uid, requestId, input, timeoutMs } = command
  const body = JSON.stringify({
    appId,
    capability,
    uid,
    requestId,
    input,
    timestamp: Date.now(),
    maxMicroPoints: config.maxMicroPoints,
  })
  const encoder = new TextEncoder()
  const key = await crypto.subtle.importKey('raw', encoder.encode(config.secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  const signature = await crypto.subtle.sign('HMAC', key, encoder.encode(`POST\n${path}\n${body}`))
  const hex = Array.from(new Uint8Array(signature), byte => byte.toString(16).padStart(2, '0')).join('')
  const response = await fetchImpl(`http://yunlefun-ai-runtime:3000${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-AI-Signature': hex },
    redirect: 'error',
    signal: AbortSignal.timeout(timeoutMs ?? 35000),
    body,
  })
  const status = response.status
  if (status === 402 || status === 409 || status === 422 || status === 429)
    return { status } as const
  if (!response.ok)
    throw new Error('runtime_unavailable')
  const { result, chargedMicroPoints, operationId } = await response.json() as Record<string, unknown>
  if (typeof chargedMicroPoints !== 'number' || !Number.isSafeInteger(chargedMicroPoints) || chargedMicroPoints < 0
    || chargedMicroPoints > config.maxMicroPoints || typeof operationId !== 'string' || !operationId) {
    throw new Error('invalid_receipt')
  }
  return {
    status: 200,
    result,
    chargedMicroPoints,
    operationId,
  } as const
}
