import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

const START_MARKER = '// <smart-add-topics:start>'
const END_MARKER = '// <smart-add-topics:end>'

const rootDir = path.resolve(fileURLToPath(new URL('..', import.meta.url)))
const sourcePath = path.join(rootDir, 'shared', 'smart-add-routing.json')

function escapeTsString(value) {
  return `'${value.replace(/\\/g, '\\\\').replace(/'/g, '\\\'')}'`
}

function escapeDoubleQuoted(value) {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
}

function formatTsTopics(topics) {
  const rows = topics.map((group) => {
    const singleLine = `  [${group.map(escapeTsString).join(', ')}],`
    if (group.length >= 4 && singleLine.length > 40) {
      const items = group.map(item => `    ${escapeTsString(item)},`)
      return ['  [', ...items, '  ],'].join('\n')
    }
    return singleLine
  })
  return [
    'export const TOPICS: readonly (readonly string[])[] = [',
    ...rows,
    ']',
  ].join('\n')
}

function formatSwiftTopics(topics) {
  const rows = topics.map(group => `        [${group.map(escapeDoubleQuoted).join(', ')}],`)
  return [
    '    static let topics: [[String]] = [',
    ...rows,
    '    ]',
  ].join('\n')
}

function formatKotlinTopics(topics) {
  const rows = topics.map(group => `        listOf(${group.map(escapeDoubleQuoted).join(', ')}),`)
  return [
    '    val topics: List<List<String>> = listOf(',
    ...rows,
    '    )',
  ].join('\n')
}

function formatCSharpTopics(topics) {
  const rows = topics.map(group => `        [${group.map(escapeDoubleQuoted).join(', ')}],`)
  return [
    '    public static readonly string[][] Topics =',
    '    [',
    ...rows,
    '    ];',
  ].join('\n')
}

const TARGETS = [
  {
    file: 'apps/web/src/features/todos/add-routing.ts',
    indent: '',
    format: formatTsTopics,
  },
  {
    file: 'apps/ios/Shared/Models/SmartAddRouting.swift',
    indent: '    ',
    format: formatSwiftTopics,
  },
  {
    file: 'apps/android/app/src/main/java/fun/yunle/todo/data/model/SmartAddRouting.kt',
    indent: '    ',
    format: formatKotlinTopics,
  },
  {
    file: 'apps/windows/YunleTodo.Core/Models/SmartAddRouting.cs',
    indent: '    ',
    format: formatCSharpTopics,
  },
]

function loadTopics() {
  const raw = JSON.parse(readFileSync(sourcePath, 'utf8'))
  if (!raw || !Array.isArray(raw.topics) || raw.topics.length === 0)
    throw new Error(`Invalid topics array in ${path.relative(rootDir, sourcePath)}`)

  return raw.topics.map((group) => {
    if (!Array.isArray(group) || group.length === 0 || group.some(item => typeof item !== 'string' || !item.trim()))
      throw new Error(`Invalid topic group in ${path.relative(rootDir, sourcePath)}`)
    return group.map(item => item.trim().toLowerCase())
  })
}

function replaceMarkedSection(content, filePath, replacementBlock) {
  const startIdx = content.indexOf(START_MARKER)
  if (startIdx === -1)
    throw new Error(`Missing ${START_MARKER} in ${filePath}`)
  const endIdx = content.indexOf(END_MARKER, startIdx + START_MARKER.length)
  if (endIdx === -1)
    throw new Error(`Missing ${END_MARKER} in ${filePath}`)

  const lineStart = content.lastIndexOf('\n', startIdx) + 1
  const lineEnd = content.indexOf('\n', endIdx)
  const afterEnd = lineEnd === -1
    ? content.length
    : lineEnd

  const indent = content.slice(lineStart, startIdx)
  const nextSection = `${indent}${START_MARKER}\n${replacementBlock}\n${indent}${END_MARKER}`
  return `${content.slice(0, lineStart)}${nextSection}${content.slice(afterEnd)}`
}

const args = process.argv.slice(2)
const mode = args.includes('--write')
  ? 'write'
  : 'check'
if (args.some(arg => arg !== '--write' && arg !== '--check')) {
  console.error('Usage: node scripts/sync-smart-add-routing.mjs [--check | --write]')
  process.exit(1)
}

const topics = loadTopics()
const outOfSync = []

for (const target of TARGETS) {
  const absPath = path.join(rootDir, target.file)
  const current = readFileSync(absPath, 'utf8')
  const updated = replaceMarkedSection(current, target.file, target.format(topics))
  if (current !== updated) {
    if (mode === 'write') {
      writeFileSync(absPath, updated, 'utf8')
      process.stdout.write(`Updated ${target.file}\n`)
    }
    else {
      outOfSync.push(target.file)
    }
  }
}

if (mode === 'check' && outOfSync.length > 0) {
  console.error('Smart-add routing topics are out of sync with shared/smart-add-routing.json:')
  for (const file of outOfSync)
    console.error(`  - ${file}`)
  console.error('Run: node scripts/sync-smart-add-routing.mjs --write')
  process.exit(1)
}

if (mode === 'check')
  process.stdout.write(`Verified smart-add routing topics across ${TARGETS.length} targets.\n`)
