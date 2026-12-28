import type { AddressInfo } from 'node:net'
import { generateKeyPairSync, randomUUID } from 'node:crypto'
import { SignJWT } from 'jose'
import { expect, it, vi } from 'vitest'
import { createSimulationServer, simulationVerifier } from '../simulation-control.js'

const product = 'todo'
const { publicKey, privateKey } = generateKeyPairSync('ed25519')
const now = Math.floor(Date.now() / 1000)
const subject = `ylf_test_${'f'.repeat(32)}`
const requestId = randomUUID()
const operationId = randomUUID()

function sign(changes = {}) {
  return new SignJWT({
    action: 'inspect',
    requestId,
    operationId,
    label: 'ylf_test_studio_1',
    sub: subject,
    jti: randomUUID(),
    iss: 'urn:yunlefun:admin:simulations',
    aud: `urn:yunlefun:simulation:${product}`,
    iat: now,
    exp: now + 30,
    ...changes,
  }).setProtectedHeader({ alg: 'EdDSA', typ: 'ylf-simulation+jwt', kid: '2196c9789364ed3d' }).sign(privateKey)
}

it('accepts only one short-lived, audience-bound action for a simulated identity', async () => {
  const verify = simulationVerifier(product, publicKey)
  const token = `Bearer ${await sign()}`
  expect(await verify(token)).toEqual({
    uid: subject,
    requestId,
    operationId,
    action: 'inspect',
    label: 'ylf_test_studio_1',
  })
  await expect(verify(token)).rejects.toThrow()
  await expect(simulationVerifier(product)(token)).rejects.toThrow()
  for (const change of [
    { action: 'any' },
    { action: 'remove' },
    { iss: 'wrong' },
    { aud: 'wrong' },
    { exp: now + 31 },
    { sub: 'ordinary' },
    { requestId: undefined },
    { label: 'wrong' },
    { operationId: 'bad' },
    { iat: now - 90, exp: now - 60 },
    {
      aud: [`urn:yunlefun:simulation:${product}`, 'extra'],
    },
  ]) {
    await expect(verify(`Bearer ${await sign(change)}`)).rejects.toThrow()
  }
  expect((await verify(`Bearer ${await sign({ action: 'purge' })}`)).action).toBe('purge')
})

it('keeps unauthenticated, malformed and body-based commands out of the store', async () => {
  const run = vi.fn()
  const server = createSimulationServer(product, run)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  try {
    const target = `${url}/internal/simulated-login`
    const health = await fetch(`${url}/healthz`)
    expect(await health.json()).toEqual({ service: product, version: 1 })
    expect((await fetch(target)).status).toBe(404)
    expect((await fetch(target, { method: 'POST', body: '{}' })).status).toBe(404)
    const denied = await fetch(target, {
      method: 'POST',
      headers: { authorization: `Bearer ${await sign()}` },
    })
    expect(denied.status).toBe(401)
    expect(denied.headers.has('access-control-allow-origin')).toBe(false)
    expect(denied.headers.get('cache-control')).toBe('no-store')
    expect(run).not.toHaveBeenCalled()
  }
  finally {
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
})
