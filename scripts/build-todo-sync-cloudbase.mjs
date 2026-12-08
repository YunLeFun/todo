import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

const rootDir = path.resolve(fileURLToPath(new URL('..', import.meta.url)))
const nodeVersion = readFileSync(path.join(rootDir, '.node-version'), 'utf8').trim() || '24'
const serverDir = path.join(rootDir, 'apps', 'server')
const targetDir = path.join(serverDir, '.cloudbase-artifact')

execFileSync('pnpm', ['-C', serverDir, 'build'], { cwd: rootDir, stdio: 'inherit' })

if (existsSync(targetDir))
  rmSync(targetDir, { recursive: true, force: true })
mkdirSync(targetDir, { recursive: true })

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

writeFileSync(
  path.join(targetDir, 'package.json'),
  `${JSON.stringify({
    name: 'yunlefun-todo-sync',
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
RUN npm ci --omit=dev --ignore-scripts
COPY dist ./dist
COPY migrations ./migrations
RUN chown -R node:node /app
USER node
EXPOSE 9000
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \\
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 9000) + '/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"
CMD ["node", "dist/entry-node.js"]
`,
)

execFileSync('npm', ['install', '--package-lock-only', '--ignore-scripts'], {
  cwd: targetDir,
  stdio: 'inherit',
})

process.stdout.write(`${targetDir}\n`)
