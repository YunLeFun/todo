import { describe, expect, it } from 'vitest'
import { matchesTopic, suggestList } from '../add-routing'

describe('local draft routing', () => {
  const lists = [
    { id: 'a', title: '工作' },
    { id: 'b', title: '购物' },
  ]
  it('routes unique matches only', () => {
    expect(suggestList('买牛奶', lists)).toBe('b')
    expect(suggestList('提交季度报告', lists)).toBe('a')
    expect(suggestList('买开会用的水', lists)).toBe('')
    expect(suggestList('散步', lists)).toBe('')
    expect(suggestList('工作', [
      ...lists,
      { id: 'c', title: '工作' },
    ])).toBe('')
    expect(matchesTopic('修复 iOS 闪退', 'Bug')).toBe(true)
  })
})
