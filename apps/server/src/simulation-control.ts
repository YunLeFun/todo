import type { KeyObject } from 'node:crypto'
import { Buffer } from 'node:buffer'
import { createPublicKey } from 'node:crypto'
import { createServer } from 'node:http'
import { jwtVerify } from 'jose'

// Admin keeps the matching private key off the product servers. This public
// key is dedicated to simulated identities and is not an OAuth verification key.
const publicKey = createPublicKey({
  format: 'der',
  type: 'spki',
  key: Buffer.from('MCowBQYDK2VwAyEAzcJW66OTrNUoNWvURXCdZ5r8xo3Zbs4LDAFmdwIOyNM=', 'base64'),
})
const uuid = /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/
const labelPattern = /^ylf_test_(?:[a-z][a-z\d_]{1,31}|(?:[a-z][a-z\d-]{0,39}_)?[1-9]\d{0,8})$/
const subjectPattern = /^(?:ylf_)?test_[a-f\d]{32}$/

type Product = 'auth' | 'advjs' | 'todo' | 'bot'
export interface SimulationCommand {
  uid: string
  label: string
  requestId: string
  operationId: string
  action: 'inspect' | 'remove' | 'purge'
}

export interface SimulationStatus {
  state: 'active' | 'removed' | 'ready' | 'purged' | 'blocked'
  reason?: string
  availableAt?: number
  clients?: string[]
  records?: number
}

// One verifier per listener. A retry requires a new nonce. Database transitions
// are additionally bound to the grant and remain idempotent across restarts.
export function simulationVerifier(service: Product, key: KeyObject = publicKey) {
  const seen = new Map<string, number>()
  return async (authorization: string): Promise<SimulationCommand> => {
    if (authorization.length > 2048 || !authorization.startsWith('Bearer '))
      throw new Error('Invalid command')
    const { payload: claims, protectedHeader } = await jwtVerify(authorization.slice(7), key, {
      algorithms: ['EdDSA'],
      typ: 'ylf-simulation+jwt',
      issuer: 'urn:yunlefun:admin:simulations',
      audience: `urn:yunlefun:simulation:${service}`,
      maxTokenAge: 30,
      requiredClaims: ['exp', 'iat', 'sub', 'jti'],
    })
    const { sub, label, jti, requestId, operationId, action, exp, iat } = claims
    const now = Math.floor(Date.now() / 1000)
    if (protectedHeader.kid !== '2196c9789364ed3d' || typeof claims.aud !== 'string'
      || typeof exp !== 'number' || typeof iat !== 'number' || !Number.isSafeInteger(iat)
      || !Number.isSafeInteger(exp) || exp <= iat || exp - iat > 30
      || typeof sub !== 'string' || !subjectPattern.test(sub)
      || typeof label !== 'string' || !labelPattern.test(label)
      || typeof requestId !== 'string' || !uuid.test(requestId)
      || typeof operationId !== 'string' || !uuid.test(operationId)
      || typeof jti !== 'string' || !uuid.test(jti)
      || !(action === 'inspect' || action === 'purge' || (action === 'remove' && service === 'auth'))) {
      throw new Error('Invalid scope')
    }
    for (const [nonce, until] of seen) {
      if (until <= now)
        seen.delete(nonce)
    }
    if (seen.has(jti) || seen.size >= 4096)
      throw new Error('Duplicate command')
    seen.set(jti, exp)
    return {
      uid: sub,
      label,
      requestId,
      operationId,
      action,
    }
  }
}

/** Unpublished container port. Do not mount this listener on the public router. */
export function createSimulationServer(service: Product, run: (command: SimulationCommand) => Promise<SimulationStatus>) {
  const verify = simulationVerifier(service)
  return createServer({ requestTimeout: 10000, headersTimeout: 5000, maxHeaderSize: 4096 }, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('Content-Type', 'application/json')
    if (req.method === 'GET' && req.url === '/healthz') {
      res.end(JSON.stringify({ service, version: 1 }))
      return
    }
    if (req.method !== 'POST' || req.url !== '/internal/simulated-login'
      || req.headers['transfer-encoding'] || (req.headers['content-length'] ?? '0') !== '0') {
      res.writeHead(404).end()
      return
    }
    const command = await verify(req.headers.authorization ?? '').catch(() => null)
    if (!command) {
      res.writeHead(401).end()
      return
    }
    try {
      const { operationId, action } = command
      const result = await run(command)
      res.end(JSON.stringify({ service, operationId, action, result }))
    }
    catch {
      // Never serialize SQL, authorization headers or account details.
      res.writeHead(503).end()
    }
  })
}
