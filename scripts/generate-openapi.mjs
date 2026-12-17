import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { buildOpenApiSpec } from '../apps/server/src/openapi.ts'

const rootDir = path.resolve(fileURLToPath(new URL('..', import.meta.url)))
const targetPath = path.join(rootDir, 'docs', 'openapi.json')
const checkMode = process.argv.includes('--check')

const spec = buildOpenApiSpec({
  serverUrl: 'https://todo-api.yunle.fun',
  authOrigin: 'https://auth.yunle.fun',
})
const expected = `${JSON.stringify(spec, null, 2)}\n`

if (checkMode) {
  const actual = existsSync(targetPath)
    ? readFileSync(targetPath, 'utf8')
    : null
  if (actual !== expected) {
    console.error('docs/openapi.json is out of date. Run "pnpm docs:openapi" to regenerate.')
    process.exit(1)
  }
  console.warn('docs/openapi.json is up to date.')
  process.exit(0)
}

writeFileSync(targetPath, expected, 'utf8')
console.warn(`Generated ${path.relative(rootDir, targetPath)}`)
