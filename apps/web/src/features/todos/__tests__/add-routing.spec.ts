import { describe, expect, it } from 'vitest'
import {
  containsToken,
  encodePersonalTarget,
  encodeSharedTarget,
  formatPartialSaveError,
  matchesTopic,
  normalizeCombinedTags,
  parseDirectDraftTitles,
  parseDraftTarget,
  suggestList,
  suggestTags,
} from '../add-routing'

describe('local draft routing', () => {
  const lists = [
    { id: 'a', title: '工作' },
    { id: 'b', title: '购物' },
  ]

  it('guards empty inputs and enforces ASCII word boundaries', () => {
    expect(matchesTopic('', '工作')).toBe(false)
    expect(matchesTopic('   ', '工作')).toBe(false)
    expect(matchesTopic('买牛奶', '  ')).toBe(false)

    expect(containsToken('build app', 'UI')).toBe(false)
    expect(matchesTopic('build app', 'UI')).toBe(false)
    expect(containsToken('优化UI界面', 'UI')).toBe(true)

    expect(containsToken('curious task', 'iOS')).toBe(false)
    expect(matchesTopic('curious task', 'iOS')).toBe(false)
    expect(containsToken('修复iOS闪退', 'iOS')).toBe(true)
    expect(matchesTopic('修复iOS闪退', 'Bug')).toBe(true)
  })

  it('routes unique personal list matches only', () => {
    expect(suggestList('买牛奶', lists)).toBe('b')
    expect(suggestList('提交季度报告', lists)).toBe('a')
    expect(suggestList('买开会用的水', lists)).toBe('')
    expect(suggestList('散步', lists)).toBe('')
    expect(suggestList('工作', [
      ...lists,
      { id: 'c', title: '工作' },
    ])).toBe('')
  })

  it('suggests up to 2 tags without duplicating explicit tags and preserves preset first', () => {
    const candidates = [
      'iOS',
      'Bug',
      '性能',
      '测试',
      '这是一个超过三十二个字符的超长标签名称需要被本地规则直接跳过以免溢出',
    ]
    expect(suggestTags(
      '修复iOS闪退并优化性能 #Bug',
      candidates,
      ['Bug'],
      '客户端',
    )).toEqual(['客户端', 'iOS', '性能'])

    expect(suggestTags('修复iOS闪退 #iOS', candidates, ['ios'], 'iOS')).toEqual(['Bug'])
    expect(suggestTags('这是一个超过三十二个字符的超长标签名称需要被本地规则直接跳过以免溢出', candidates)).toEqual([])
  })

  it('normalizes combined tags with explicit priority and max 10 limit', () => {
    const explicit = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h']
    const inherited = ['A', 'i', 'j', 'k']
    expect(normalizeCombinedTags(explicit, inherited)).toEqual([
      'a',
      'b',
      'c',
      'd',
      'e',
      'f',
      'g',
      'h',
      'i',
      'j',
    ])
  })

  it('encodes and parses targets and formats partial save errors', () => {
    expect(parseDraftTarget(encodePersonalTarget())).toEqual({ kind: 'inbox' })
    expect(parseDraftTarget(encodePersonalTarget('work'))).toEqual({ kind: 'personal', listId: 'work' })
    expect(parseDraftTarget(encodeSharedTarget('team', 'm-1'))).toEqual({
      kind: 'shared',
      listId: 'team',
      membershipInstanceId: 'm-1',
    })
    expect(formatPartialSaveError(0, 2, '网络异常')).toBe('网络异常')
    expect(formatPartialSaveError(1, 2, '网络异常')).toBe('已保存前 1 条待办，剩余 2 条未保存：网络异常')
  })

  it('parses direct draft titles by non-empty lines with limits', () => {
    expect(parseDirectDraftTitles('  \n\t\r\n  ')).toEqual({
      ok: false,
      reason: 'empty',
      message: '请输入待办内容',
    })
    expect(parseDirectDraftTitles('买牛奶')).toEqual({
      ok: true,
      titles: ['买牛奶'],
    })
    expect(parseDirectDraftTitles('  买牛奶 \r\n\r\n取快递\r周报\n  ')).toEqual({
      ok: true,
      titles: ['买牛奶', '取快递', '周报'],
    })

    const twentyLines = Array.from({ length: 20 }, (_, i) => `待办 ${i + 1}`).join('\n')
    expect(parseDirectDraftTitles(twentyLines)).toEqual({
      ok: true,
      titles: Array.from({ length: 20 }, (_, i) => `待办 ${i + 1}`),
    })

    const twentyOneLines = Array.from({ length: 21 }, (_, i) => `待办 ${i + 1}`).join('\n')
    expect(parseDirectDraftTitles(twentyOneLines)).toMatchObject({
      ok: false,
      reason: 'too_many_lines',
    })

    const exact200 = '字'.repeat(200)
    expect(parseDirectDraftTitles(exact200)).toEqual({
      ok: true,
      titles: [exact200],
    })

    const over200 = '字'.repeat(201)
    expect(parseDirectDraftTitles(over200)).toMatchObject({
      ok: false,
      reason: 'line_too_long',
    })
  })
})
