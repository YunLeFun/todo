import type { WebBuildInfo } from './src/config/app-version'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { normalizeWebVersion, resolveWebBuildInfo } from './src/config/app-version'

function parseSemverTuple(version: string): { core: [number, number, number], prerelease: string | null } | null {
  const stripped = version.replace(/^(?:web-)?v/i, '')
  const dashIndex = stripped.indexOf('-')
  const coreText = dashIndex === -1
    ? stripped
    : stripped.slice(0, dashIndex)
  const prerelease = dashIndex === -1
    ? null
    : stripped.slice(dashIndex + 1)
  const parts = coreText.split('.')
  if (parts.length !== 3)
    return null
  const major = Number.parseInt(parts[0]!, 10)
  const minor = Number.parseInt(parts[1]!, 10)
  const patch = Number.parseInt(parts[2]!, 10)
  if (!Number.isFinite(major) || !Number.isFinite(minor) || !Number.isFinite(patch))
    return null
  return {
    core: [major, minor, patch],
    prerelease,
  }
}

function compareWebTagsDesc(a: string, b: string): number {
  const parsedA = parseSemverTuple(a)
  const parsedB = parseSemverTuple(b)
  if (!parsedA && !parsedB)
    return b.localeCompare(a)
  if (!parsedA)
    return 1
  if (!parsedB)
    return -1
  for (let i = 0; i < 3; i += 1) {
    if (parsedA.core[i] !== parsedB.core[i])
      return parsedB.core[i]! - parsedA.core[i]!
  }
  if (parsedA.prerelease === null && parsedB.prerelease !== null)
    return -1
  if (parsedA.prerelease !== null && parsedB.prerelease === null)
    return 1
  return (parsedB.prerelease ?? '').localeCompare(parsedA.prerelease ?? '')
}

function readGitTagAtHead(cwd: string): string | null {
  try {
    const raw = execFileSync(
      'git',
      [
        'tag',
        '--points-at',
        'HEAD',
        '--list',
        'web-v*',
      ],
      {
        cwd,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 2_000,
      },
    )
    const tags = raw
      .split(/\r?\n/)
      .map(line => line.trim())
      .filter(tag => normalizeWebVersion(tag) !== null)
      .sort(compareWebTagsDesc)
    return tags[0] ?? null
  }
  catch {
    return null
  }
}

function readGitShortSha(cwd: string): string | null {
  try {
    const raw = execFileSync(
      'git',
      ['rev-parse', '--short=7', 'HEAD'],
      {
        cwd,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 2_000,
      },
    )
    return raw.trim() || null
  }
  catch {
    return null
  }
}

function readTextSafe(filePath: string): string | null {
  try {
    return readFileSync(filePath, 'utf8')
  }
  catch {
    return null
  }
}

function readPackageVersion(webDir: string): string | null {
  const raw = readTextSafe(path.resolve(webDir, 'package.json'))
  if (!raw)
    return null
  try {
    const parsed = JSON.parse(raw) as { version?: unknown }
    return typeof parsed.version === 'string'
      ? parsed.version
      : null
  }
  catch {
    return null
  }
}

export function collectWebBuildInfo(
  webDir: string,
  env: Record<string, string | undefined> = process.env,
): WebBuildInfo {
  const envVersion = env.VITE_APP_VERSION
  const gitTag = envVersion
    ? null
    : readGitTagAtHead(webDir)
  const changelogContent = readTextSafe(path.resolve(webDir, '../../CHANGELOG.md'))
  const packageVersion = readPackageVersion(webDir)
  const envSha = env.VITE_APP_COMMIT_SHA || env.GITHUB_SHA || env.EDGEONE_GIT_COMMIT_SHA
  const gitSha = envSha
    ? null
    : readGitShortSha(webDir)
  return resolveWebBuildInfo({
    envVersion,
    gitTag,
    changelogContent,
    packageVersion,
    envSha,
    gitSha,
  })
}
