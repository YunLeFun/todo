import { describe, expect, it } from 'vitest'
import {
  formatWebVersionDisplay,
  normalizeCommitSha,
  normalizeWebVersion,
  parseLatestWebVersionFromChangelog,
  resolveWebBuildInfo,
} from '../app-version'

describe('appVersion', () => {
  it('normalizes versions and commit SHAs', () => {
    expect(normalizeWebVersion('0.1.14')).toBe('v0.1.14')
    expect(normalizeWebVersion('v0.1.14')).toBe('v0.1.14')
    expect(normalizeWebVersion('web-v0.1.14-beta.1')).toBe('v0.1.14-beta.1')
    expect(normalizeWebVersion('invalid')).toBeNull()
    expect(normalizeWebVersion('')).toBeNull()

    expect(normalizeCommitSha('ABCDEF1234567890')).toBe('abcdef1')
    expect(normalizeCommitSha('14a00b4')).toBe('14a00b4')
    expect(normalizeCommitSha('short')).toBeNull()
    expect(normalizeCommitSha('zzzzzzz')).toBeNull()
  })

  it('parses latest web-v heading from combined and standalone CHANGELOG entries', () => {
    expect(parseLatestWebVersionFromChangelog(
      '# 更新日志\n\n## Android v0.1.17 · web-v0.1.14 · windows-v0.3.11\n\n- 更新',
    )).toBe('v0.1.14')

    expect(parseLatestWebVersionFromChangelog(
      '# 更新日志\n\n## web-v0.1.11 (2026-12-30)\n\n- 更新',
    )).toBe('v0.1.11')

    expect(parseLatestWebVersionFromChangelog(
      '# 更新日志\n\n## Android v0.1.12\n\n- 仅安卓',
    )).toBeNull()

    expect(parseLatestWebVersionFromChangelog(
      '## web-v0.2.0-rc.1 (2026-12-31)\n',
    )).toBe('v0.2.0-rc.1')
  })

  it('resolves build info with strict priority order', () => {
    expect(resolveWebBuildInfo({
      envVersion: 'web-v1.2.3',
      gitTag: 'web-v1.1.0',
      changelogContent: '## web-v1.0.0\n',
      packageVersion: '0.1.0',
      envSha: 'AABBCCDDEEFF0011',
      gitSha: '1122334',
    })).toEqual({
      version: 'v1.2.3',
      commitSha: 'aabbccd',
    })

    expect(resolveWebBuildInfo({
      envVersion: '',
      gitTag: 'web-v0.1.15',
      changelogContent: '## web-v0.1.14\n',
      packageVersion: '0.1.0',
      envSha: '',
      gitSha: '14a00b4',
    })).toEqual({
      version: 'v0.1.15',
      commitSha: '14a00b4',
    })

    expect(resolveWebBuildInfo({
      changelogContent: '## Android v0.1.17 · web-v0.1.14\n',
      packageVersion: '0.1.0',
    })).toEqual({
      version: 'v0.1.14',
      commitSha: '',
    })

    expect(resolveWebBuildInfo({
      packageVersion: '0.1.0',
    })).toEqual({
      version: 'v0.1.0',
      commitSha: '',
    })

    expect(resolveWebBuildInfo({})).toEqual({
      version: 'v0.0.0',
      commitSha: '',
    })
  })

  it('formats display text for all version and SHA combinations', () => {
    expect(formatWebVersionDisplay('v0.1.14', '14a00b4')).toBe('v0.1.14 (14a00b4)')
    expect(formatWebVersionDisplay('v0.1.14', null)).toBe('v0.1.14')
    expect(formatWebVersionDisplay(null, '14a00b4')).toBe('14a00b4')
    expect(formatWebVersionDisplay(null, null)).toBe('dev')
  })
})
