import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
// @ts-expect-error -- untyped ESM build script under repo root scripts/
import { buildServerArtifact, collectExternalPackageImports, verifyArtifactRuntimeDependencies, verifyDeploymentLock } from '../../../../scripts/build-server-artifact.mjs'
import { runNodeBootCheck } from '../entry-node.js'

const testDir = path.dirname(fileURLToPath(import.meta.url))
const serverDir = path.resolve(testDir, '../..')

describe('artifact packaging and runtime boot check', () => {
  it('passes runNodeBootCheck() in external mode without opening a socket', async () => {
    await expect(runNodeBootCheck()).resolves.toBeUndefined()
  })

  it('declares every external package imported by production server source in apps/server/package.json', () => {
    const serverPkg = JSON.parse(readFileSync(path.join(serverDir, 'package.json'), 'utf8')) as {
      dependencies?: Record<string, string>
    }
    const declaredDeps = serverPkg.dependencies ?? {}
    const importsByPkg = collectExternalPackageImports(path.join(serverDir, 'src')) as Map<string, Set<string>>

    const undeclared: string[] = []
    for (const [pkg, files] of importsByPkg.entries()) {
      if (!Object.hasOwn(declaredDeps, pkg))
        undeclared.push(`${pkg} (${[...files].sort().join(', ')})`)
    }

    expect(undeclared).toEqual([])
  })

  it('fails verifyArtifactRuntimeDependencies when a compiled file imports an undeclared package', () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'todo-artifact-audit-'))
    try {
      writeFileSync(
        path.join(tmpDir, 'broken.js'),
        'import { verify } from \'@yunlefun/missing-dep\'\nexport { verify }\n',
        'utf8',
      )

      expect(() => verifyArtifactRuntimeDependencies(tmpDir, { hono: '4.13.23' })).toThrow(/@yunlefun\/missing-dep/)
    }
    finally {
      rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it('rejects stale direct dependencies and mirror URLs in the deployment lock', () => {
    const lock = JSON.parse(readFileSync(path.join(serverDir, 'deploy', 'package-lock.json'), 'utf8'))
    const deps = lock.packages[''].dependencies
    expect(() => verifyDeploymentLock(lock, { ...deps, hono: '0.0.1' })).toThrow('server:artifact:lock')
    const pkg = lock.packages['node_modules/@yunlefun/auth']
    pkg.resolved = 'https://example.org/pkg.tgz'
    expect(() => verifyDeploymentLock(lock, deps)).toThrow('source or integrity')
    pkg.resolved = 'https://registry.npmjs.org/package.tgz'
    delete pkg.integrity
    expect(() => verifyDeploymentLock(lock, deps)).toThrow('source or integrity')
  })

  it('builds server Docker artifact with unified yunlefun-todo name, complete runtime deps, and Docker boot check', () => {
    const artifactDir = buildServerArtifact() as string
    const pkg = JSON.parse(readFileSync(path.join(artifactDir, 'package.json'), 'utf8')) as {
      name: string
      dependencies: Record<string, string>
    }
    const dockerfile = readFileSync(path.join(artifactDir, 'Dockerfile'), 'utf8')

    expect(path.basename(artifactDir)).toBe('.docker-artifact')
    expect(pkg.name).toBe('yunlefun-todo')
    expect(Object.keys(pkg.dependencies).sort()).toEqual([
      '@hono/node-server',
      '@yunlefun/auth',
      'hono',
      'jose',
      'openai',
      'pg',
    ])
    expect(dockerfile).toContain('USER node\nRUN node dist/entry-node.js --check\n')
    const locked = JSON.parse(readFileSync(path.join(artifactDir, 'package-lock.json'), 'utf8'))
    expect(locked.packages[''].dependencies).toEqual(pkg.dependencies)
    expect(locked.packages['node_modules/@yunlefun/auth'].version).toBe(pkg.dependencies['@yunlefun/auth'])
    expect(dockerfile).toContain('npm ci --omit=dev --ignore-scripts')
    expect(dockerfile).toContain('--registry=https://registry.npmjs.org/')
    expect(readFileSync(path.join(artifactDir, 'package-lock.json'), 'utf8')).toEqual(
      readFileSync(path.join(serverDir, 'deploy', 'package-lock.json'), 'utf8'),
    )
  }, 120_000)
})
