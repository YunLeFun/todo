import { describe, expect, it } from 'vitest'
import { parseListTitle } from '../list-title'

describe('parseListTitle', () => {
  it('extracts a leading pictographic emoji with or without whitespace', () => {
    expect(parseListTitle('🛒 周末采购')).toEqual({
      emoji: '🛒',
      label: '周末采购',
    })
    expect(parseListTitle('🛒周末采购')).toEqual({
      emoji: '🛒',
      label: '周末采购',
    })
    expect(parseListTitle('  🚀   发布清单  ')).toEqual({
      emoji: '🚀',
      label: '发布清单',
    })
  })

  it('supports variation selectors, skin-tone modifiers, ZWJ sequences, and flags', () => {
    expect(parseListTitle('☀️ 每日习惯')).toEqual({
      emoji: '☀️',
      label: '每日习惯',
    })
    expect(parseListTitle('👍🏽 待反馈')).toEqual({
      emoji: '👍🏽',
      label: '待反馈',
    })
    expect(parseListTitle('👨‍👩‍👧‍👦 家庭计划')).toEqual({
      emoji: '👨‍👩‍👧‍👦',
      label: '家庭计划',
    })
    expect(parseListTitle('🏳️‍🌈 创意灵感')).toEqual({
      emoji: '🏳️‍🌈',
      label: '创意灵感',
    })
    expect(parseListTitle('🇨🇳 国内旅行')).toEqual({
      emoji: '🇨🇳',
      label: '国内旅行',
    })
  })

  it('does not swallow leading digits or plain text prefixes', () => {
    expect(parseListTitle('2026 年度目标')).toEqual({
      emoji: null,
      label: '2026 年度目标',
    })
    expect(parseListTitle('1. 买菜')).toEqual({
      emoji: null,
      label: '1. 买菜',
    })
    expect(parseListTitle('#工作')).toEqual({
      emoji: null,
      label: '#工作',
    })
    expect(parseListTitle('开源社区')).toEqual({
      emoji: null,
      label: '开源社区',
    })
  })

  it('keeps non-leading emoji intact in label', () => {
    expect(parseListTitle('周末 🛒 采购')).toEqual({
      emoji: null,
      label: '周末 🛒 采购',
    })
  })

  it('falls back to original text when stripping emoji leaves empty label', () => {
    expect(parseListTitle('🛒')).toEqual({
      emoji: null,
      label: '🛒',
    })
    expect(parseListTitle('🛒   ')).toEqual({
      emoji: null,
      label: '🛒',
    })
    expect(parseListTitle('🇨🇳')).toEqual({
      emoji: null,
      label: '🇨🇳',
    })
    expect(parseListTitle('👨‍👩‍👧‍👦')).toEqual({
      emoji: null,
      label: '👨‍👩‍👧‍👦',
    })
    expect(parseListTitle('')).toEqual({
      emoji: null,
      label: '',
    })
    expect(parseListTitle('   ')).toEqual({
      emoji: null,
      label: '',
    })
  })
})
