import { writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildOpenApiSpec } from '../apps/server/src/openapi.ts'

const rootDir = path.resolve(fileURLToPath(new URL('..', import.meta.url)))
const targetPath = path.join(rootDir, 'docs', 'openapi.json')

const spec = buildOpenApiSpec({
  serverUrl: 'https://todo-api.yunle.fun',
  authOrigin: 'https://auth.yunle.fun',
})

writeFileSync(targetPath, `${JSON.stringify(spec, null, 2)}\n`, 'utf8')
console.warn(`Generated ${path.relative(rootDir, targetPath)}`)
