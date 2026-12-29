import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  appendNote,
  deterministicUuid,
  normalizePersonalTags,
  normalizeTags,
  validateDateKey,
} from '../domain.js'

describe('FS-free @yunlefun/todo/domain entrypoint', () => {
  it('re-exports pure helpers without importing storage, oauth, cli, client, or adapter', () => {
    const source = readFileSync(fileURLToPath(new URL('../domain.ts', import.meta.url)), 'utf8')
    expect(source).not.toMatch(/storage\.js|oauth\.js|cli\.js|client\.js|adapter\.js|node:fs/)
    for (const file of [
      '../domain.ts',
      '../validation.ts',
      '../schedule.ts',
      '../copy-projection.ts',
      '../types.ts',
    ]) {
      const text = readFileSync(fileURLToPath(new URL(file, import.meta.url)), 'utf8')
      expect(text).not.toMatch(/node:fs/)
    }

    expect(deterministicUuid('domain-check')).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    expect(normalizeTags(['#Saier', 'saier', 'AI'])).toEqual(['Saier', 'AI'])
    expect(normalizePersonalTags(['#ylf-todo', 'AI', 'ai'])).toEqual(['ylf-todo', 'AI'])
    expect(validateDateKey('2026-12-29')).toBe('2026-12-29')
    expect(appendNote('原备注', '补充')).toEqual({
      content: '原备注\n\n补充',
      contentType: 'text',
    })
  })
})
