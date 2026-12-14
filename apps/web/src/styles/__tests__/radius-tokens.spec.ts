import { readdirSync, readFileSync } from 'node:fs'
import { relative, resolve } from 'node:path'
import { presetYunlefun } from '@yunlefun/ui/unocss'
import { describe, expect, it } from 'vitest'

const srcRoot = resolve(import.meta.dirname, '../..')

function collectSourceFiles(dir: string): string[] {
  const files: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = resolve(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name !== '__tests__')
        files.push(...collectSourceFiles(fullPath))
      continue
    }
    if (
      (entry.name.endsWith('.vue') || entry.name.endsWith('.ts'))
      && !entry.name.endsWith('.spec.ts')
      && !entry.name.endsWith('.test.ts')
    ) {
      files.push(fullPath)
    }
  }
  return files
}

describe('web radius token consistency', () => {
  it('uses only registered rounded-ylf tokens and avoids hardcoded or bare rounded classes', () => {
    const presetTheme = presetYunlefun().theme as {
      radius?: Record<string, string>
      borderRadius?: Record<string, string>
    }
    const radiusTokens = presetTheme.radius ?? presetTheme.borderRadius ?? {}
    const allowedYlfRadiusClasses = new Set(
      Object.keys(radiusTokens).map(key => `rounded-${key}`),
    )

    const violations: string[] = []
    for (const filePath of collectSourceFiles(srcRoot)) {
      const content = readFileSync(filePath, 'utf8')
      const relPath = relative(srcRoot, filePath)

      for (const match of content.matchAll(/\brounded-ylf(?:-[a-z0-9-]+)?\b/g)) {
        if (!allowedYlfRadiusClasses.has(match[0]))
          violations.push(`${relPath}: invalid token "${match[0]}"`)
      }

      for (const match of content.matchAll(/\brounded-\[[^\]]+\]/g)) {
        violations.push(`${relPath}: arbitrary radius "${match[0]}"`)
      }

      for (const attrMatch of content.matchAll(/\b:?class="([^"]+)"/g)) {
        for (const token of attrMatch[1].split(/[\s'"`?:,()[\]{}]+/)) {
          if (token === 'rounded' || token.endsWith(':rounded'))
            violations.push(`${relPath}: bare "${token}" class`)
        }
      }
    }

    expect(violations).toEqual([])
  })
})
