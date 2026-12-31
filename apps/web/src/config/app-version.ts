const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9a-z.-]+)?$/i
const COMMIT_SHA_RE = /^[0-9a-f]{7,40}$/i
const CHANGELOG_WEB_VERSION_RE = /\bweb-v(\d+\.\d+\.\d+(?:-[0-9a-z.-]+)?)\b/i

export interface WebBuildInfoInput {
  envVersion?: string | null
  gitTag?: string | null
  changelogContent?: string | null
  packageVersion?: string | null
  envSha?: string | null
  gitSha?: string | null
}

export interface WebBuildInfo {
  version: string
  commitSha: string
}

export interface WebAppVersionInfo {
  version: string | null
  commitSha: string | null
  display: string
}

export function normalizeWebVersion(raw?: string | null): string | null {
  if (typeof raw !== 'string')
    return null
  const trimmed = raw.trim()
  if (!trimmed)
    return null
  const stripped = trimmed.replace(/^(?:web-)?v/i, '')
  if (!SEMVER_RE.test(stripped))
    return null
  return `v${stripped}`
}

export function normalizeCommitSha(raw?: string | null): string | null {
  if (typeof raw !== 'string')
    return null
  const trimmed = raw.trim()
  if (!COMMIT_SHA_RE.test(trimmed))
    return null
  return trimmed.slice(0, 7).toLowerCase()
}

export function parseLatestWebVersionFromChangelog(changelog?: string | null): string | null {
  if (typeof changelog !== 'string' || !changelog)
    return null
  for (const line of changelog.split(/\r?\n/)) {
    if (!/^##\s/.test(line))
      continue
    const match = CHANGELOG_WEB_VERSION_RE.exec(line)
    if (!match?.[1])
      continue
    const normalized = normalizeWebVersion(match[1])
    if (normalized)
      return normalized
  }
  return null
}

export function resolveWebBuildInfo(input: WebBuildInfoInput): WebBuildInfo {
  const version
    = normalizeWebVersion(input.envVersion)
      ?? normalizeWebVersion(input.gitTag)
      ?? parseLatestWebVersionFromChangelog(input.changelogContent)
      ?? normalizeWebVersion(input.packageVersion)
      ?? 'v0.0.0'
  const commitSha
    = normalizeCommitSha(input.envSha)
      ?? normalizeCommitSha(input.gitSha)
      ?? ''
  return { version, commitSha }
}

export function formatWebVersionDisplay(
  version: string | null,
  commitSha: string | null,
): string {
  if (version && commitSha)
    return `${version} (${commitSha})`
  if (version)
    return version
  if (commitSha)
    return commitSha
  return 'dev'
}

export function getWebAppVersionInfo(override?: {
  version?: string | null
  commitSha?: string | null
}): WebAppVersionInfo {
  const rawVersion
    = override?.version !== undefined
      ? override.version
      : (import.meta.env.VITE_APP_VERSION
        || (typeof __TODO_WEB_VERSION__ === 'string'
          ? __TODO_WEB_VERSION__
          : ''))
  const rawSha
    = override?.commitSha !== undefined
      ? override.commitSha
      : (import.meta.env.VITE_APP_COMMIT_SHA
        || (typeof __TODO_WEB_COMMIT_SHA__ === 'string'
          ? __TODO_WEB_COMMIT_SHA__
          : ''))
  const version = normalizeWebVersion(rawVersion)
  const commitSha = normalizeCommitSha(rawSha)
  return {
    version,
    commitSha,
    display: formatWebVersionDisplay(version, commitSha),
  }
}
