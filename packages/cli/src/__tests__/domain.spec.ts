import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { describe, expect, it } from 'vitest'

function collectRelativeImports(entryFile: string, visited = new Set<string>()): string[] {
  const resolved = path.resolve(entryFile)
  if (visited.has(resolved))
    return []
  visited.add(resolved)
  const text = readFileSync(resolved, 'utf8')
  const specifiers: string[] = []
  const re = /\bfrom\s+['"]([^'"]+)['"]|\bimport\s+['"]([^'"]+)['"]/g
  for (let match = re.exec(text); match !== null; match = re.exec(text))
    specifiers.push(match[1] ?? match[2])

  const found = [resolved]
  for (const spec of specifiers) {
    if (spec.startsWith('node:') || (!spec.startsWith('./') && !spec.startsWith('../'))) {
      expect(spec).not.toMatch(/^node:fs(?:\/|$)|^fs$/)
      continue
    }
    const target = path.resolve(path.dirname(resolved), spec)
    expect(path.basename(target)).not.toMatch(/^(?:storage|oauth|cli|client|adapter)\.js$/)
    if (existsSync(target))
      found.push(...collectRelativeImports(target, visited))
  }
  return found
}

describe('FS-free @yunlefun/todo/domain entrypoint', () => {
  it('exposes ./domain in package.json with zero transitive node:fs or CLI storage imports', async () => {
    const pkgPath = fileURLToPath(new URL('../../package.json', import.meta.url))
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { exports: Record<string, { default: string, types: string }> }
    expect(pkg.exports['./domain']).toEqual({
      types: './dist/domain.d.ts',
      default: './dist/domain.js',
    })

    const distEntry = fileURLToPath(new URL('../../dist/domain.js', import.meta.url))
    const visited = collectRelativeImports(distEntry)
    expect(visited.length).toBeGreaterThanOrEqual(4)

    const mod = await import(pathToFileURL(distEntry).href) as typeof import('../domain.js')
    expect(mod.deterministicUuid('yunle-todo-bot-step-v1:12345678-1234-4234-8234-1234567890ab:0:第一步')).toBe('b0dda07f-0014-5e80-a338-72aeaddee8fe')
    expect(mod.deterministicUuid('hello-world-seed')).toBe('b3f75180-bd84-58cc-95ba-085efc91139b')
    expect(mod.deterministicUuid('yunle-todo:中文:🚀')).toBe('f54a1820-723e-58f1-b8ed-0647d4adf172')
    expect(mod.normalizeTags(['#Saier', 'saier', 'AI'])).toEqual(['Saier', 'AI'])
    expect(mod.normalizePersonalTags(['#ylf-todo', 'AI', 'ai'])).toEqual(['ylf-todo', 'AI'])
    expect(mod.validateDateKey('2026-12-29')).toBe('2026-12-29')
    expect(mod.appendNote('原备注', '补充')).toEqual({
      content: '原备注\n\n补充',
      contentType: 'text',
    })
  })
})
