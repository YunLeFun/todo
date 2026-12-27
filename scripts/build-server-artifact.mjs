import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { isBuiltin } from 'node:module'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import ts from 'typescript'

const rootDir = path.resolve(fileURLToPath(new URL('..', import.meta.url)))
const serverDir = path.join(rootDir, 'apps', 'server')
const targetDir = path.join(serverDir, '.docker-artifact')
const deployLock = path.join(serverDir, 'deploy', 'package-lock.json')
const registry = 'https://registry.npmjs.org/'

/**
 * Extract the npm package name from a module specifier, or return null for
 * relative paths and Node.js built-in modules.
 */
export function extractPackageName(specifier) {
  if (!specifier || typeof specifier !== 'string')
    return null
  if (
    specifier.startsWith('./')
    || specifier.startsWith('../')
    || specifier.startsWith('/')
    || specifier.startsWith('node:')
    || isBuiltin(specifier)
  ) {
    return null
  }
  if (specifier.startsWith('@')) {
    const parts = specifier.split('/')
    return parts.length >= 2
      ? `${parts[0]}/${parts[1]}`
      : specifier
  }
  const [pkgName] = specifier.split('/')
  return pkgName || null
}

function collectSourceFiles(dir, files = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === '__tests__' || entry.name === 'node_modules')
      continue
    const fullPath = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      collectSourceFiles(fullPath, files)
      continue
    }
    if (!entry.isFile())
      continue
    if (!/\.(?:[cm]?js|ts)$/.test(entry.name))
      continue
    if (/\.(?:spec|test)\.[cm]?[jt]s$/.test(entry.name) || entry.name.endsWith('.d.ts'))
      continue
    files.push(fullPath)
  }
  return files
}

function getScriptKind(filePath) {
  if (filePath.endsWith('.ts'))
    return ts.ScriptKind.TS
  return ts.ScriptKind.JS
}

/**
 * Recursively scan JS/TS files under `dir` (excluding tests) and collect all
 * external npm package imports mapped to the relative file paths importing them.
 */
export function collectExternalPackageImports(dir) {
  const importsByPkg = new Map()
  const files = collectSourceFiles(dir)

  const recordSpecifier = (specifier, relPath) => {
    const pkg = extractPackageName(specifier)
    if (!pkg)
      return
    let callers = importsByPkg.get(pkg)
    if (!callers) {
      callers = new Set()
      importsByPkg.set(pkg, callers)
    }
    callers.add(relPath)
  }

  for (const filePath of files) {
    const relPath = path.relative(dir, filePath)
    const content = readFileSync(filePath, 'utf8')
    const sourceFile = ts.createSourceFile(filePath, content, ts.ScriptTarget.ESNext, true, getScriptKind(filePath))

    const visit = (node) => {
      if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
        recordSpecifier(node.moduleSpecifier.text, relPath)
      }
      else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
        recordSpecifier(node.moduleSpecifier.text, relPath)
      }
      else if (
        ts.isCallExpression(node)
        && node.expression.kind === ts.SyntaxKind.ImportKeyword
        && node.arguments.length > 0
        && ts.isStringLiteral(node.arguments[0])
      ) {
        recordSpecifier(node.arguments[0].text, relPath)
      }
      ts.forEachChild(node, visit)
    }
    visit(sourceFile)
  }

  return importsByPkg
}

/**
 * Ensure every external package imported under `distDir` is present in `dependencies`
 * with a concrete resolved version (not workspace/file/link protocols).
 */
export function verifyArtifactRuntimeDependencies(distDir, dependencies) {
  const importsByPkg = collectExternalPackageImports(distDir)
  const missing = []
  for (const [pkg, callers] of importsByPkg.entries()) {
    if (!Object.hasOwn(dependencies, pkg))
      missing.push(`${pkg} (imported by ${[...callers].sort().join(', ')})`)
  }
  if (missing.length > 0) {
    throw new Error(`Artifact runtime dependency audit failed: missing from package.json dependencies: ${missing.sort().join('; ')}`)
  }

  const invalidVersions = []
  for (const [pkg, version] of Object.entries(dependencies)) {
    const trimmed = typeof version === 'string'
      ? version.trim()
      : ''
    if (
      !trimmed
      || trimmed.startsWith('workspace:')
      || trimmed.startsWith('file:')
      || trimmed.startsWith('link:')
    ) {
      invalidVersions.push(`${pkg}=${String(version)}`)
    }
  }
  if (invalidVersions.length > 0) {
    throw new Error(`Artifact runtime dependency audit failed: non-concrete dependency versions: ${invalidVersions.sort().join(', ')}`)
  }
}

/** Reject accidental dependency drift and lockfiles pointing to developer-local mirrors. */
export function verifyDeploymentLock(lock, dependencies) {
  const packages = lock?.packages
  if (lock?.lockfileVersion !== 3 || !isDeepStrictEqual(packages?.['']?.dependencies, dependencies)
    || Object.entries(dependencies).some(([name, version]) => packages[`node_modules/${name}`]?.version !== version)) {
    throw new Error('Server deployment lock is stale. Run pnpm server:artifact:lock and review the diff.')
  }

  for (const [name, pkg] of Object.entries(packages)) {
    if (name && (!pkg.resolved?.startsWith(registry) || !pkg.integrity?.startsWith('sha512-')))
      throw new Error(`Unexpected deployment package source or integrity for ${name}`)
  }
}

function includeDeploymentLock(dependencies, refresh) {
  const output = path.join(targetDir, 'package-lock.json')
  if (existsSync(deployLock))
    cpSync(deployLock, output)
  if (refresh) {
    execFileSync('npm', [
      'install',
      '--package-lock-only',
      '--ignore-scripts',
      '--no-audit',
      '--no-fund',
      `--registry=${registry}`,
      '--replace-registry-host=never',
    ], { cwd: targetDir, stdio: 'inherit' })
  }
  if (!existsSync(output))
    throw new Error('Missing server deployment lock. Run pnpm server:artifact:lock.')
  verifyDeploymentLock(JSON.parse(readFileSync(output, 'utf8')), dependencies)
  if (refresh) {
    mkdirSync(path.dirname(deployLock), { recursive: true })
    cpSync(output, deployLock)
  }
}

/** Build the standalone Docker deployment artifact without resolving npm versions at release time. */
export function buildServerArtifact({ skipBuild = false, skipLockfile = false, refreshLockfile = false } = {}) {
  if (skipLockfile && refreshLockfile)
    throw new Error('Cannot skip and refresh the deployment lock in the same build.')
  const nodeVersion = readFileSync(path.join(rootDir, '.node-version'), 'utf8').trim() || '24'

  if (!skipBuild)
    execFileSync('pnpm', ['-C', serverDir, 'build'], { cwd: rootDir, stdio: 'inherit' })

  if (existsSync(targetDir))
    rmSync(targetDir, { recursive: true, force: true })
  mkdirSync(targetDir, { recursive: true })

  try {
    cpSync(path.join(serverDir, 'dist'), path.join(targetDir, 'dist'), { recursive: true })
    cpSync(path.join(serverDir, 'migrations'), path.join(targetDir, 'migrations'), { recursive: true })

    const serverPkg = JSON.parse(readFileSync(path.join(serverDir, 'package.json'), 'utf8'))
    const runtimeDeps = Object.keys(serverPkg.dependencies ?? {}).sort()
    const dependencies = Object.fromEntries(
      runtimeDeps.map((pkg) => {
        const pkgJsonPath = path.join(serverDir, 'node_modules', ...pkg.split('/'), 'package.json')
        const pkgMeta = JSON.parse(readFileSync(pkgJsonPath, 'utf8'))
        return [pkg, pkgMeta.version]
      }),
    )

    verifyArtifactRuntimeDependencies(path.join(targetDir, 'dist'), dependencies)

    writeFileSync(
      path.join(targetDir, 'package.json'),
      `${JSON.stringify({
        name: 'yunlefun-todo',
        type: 'module',
        private: true,
        version: '1.0.0',
        dependencies,
      }, null, 2)}\n`,
    )

    writeFileSync(
      path.join(targetDir, 'Dockerfile'),
      `FROM node:${nodeVersion}-alpine
WORKDIR /app
ENV NODE_ENV=production
ENV PORT=9000
ENV AUTH_MODE=external
ENV REQUIRE_DATABASE_URL=true
ENV EXPECTED_AUTH_ISSUER=https://auth.yunle.fun/api/auth
COPY package*.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund --registry=${registry} --replace-registry-host=never
COPY dist ./dist
COPY migrations ./migrations
RUN chown -R node:node /app
USER node
RUN node dist/entry-node.js --check
EXPOSE 9000
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \\
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 9000) + '/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"
CMD ["node", "dist/entry-node.js"]
`,
    )

    if (!skipLockfile)
      includeDeploymentLock(dependencies, refreshLockfile)
  }
  catch (error) {
    rmSync(targetDir, { recursive: true, force: true })
    throw error
  }

  return targetDir
}

const isDirectEntry = process.argv[1]
  && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url

if (isDirectEntry) {
  const skipLockfile = process.argv.includes('--skip-lockfile')
  const skipBuild = process.argv.includes('--skip-build')
  const refreshLockfile = process.argv.includes('--refresh-lockfile')
  const outDir = buildServerArtifact({ skipBuild, skipLockfile, refreshLockfile })
  process.stdout.write(`${outDir}\n`)
}
