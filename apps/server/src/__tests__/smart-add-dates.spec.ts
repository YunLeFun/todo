import { expect, it } from 'vitest'
import { parseDrafts } from '../entitlements/smart-add.js'

async function readDraft(tasks: unknown[], text: string, today: string) {
  return parseDrafts(JSON.stringify({ tasks }), { text, today })
}

it('recovers independent dates in a multi-task draft without leaking a date to the next task', async () => {
  const tasks = [
    {
      title: '取快递',
      date: '',
      time: '10:00',
      important: false,
    },
    {
      title: '浇花',
      date: '',
      time: '20:00',
      important: false,
    },
    {
      title: '买牛奶',
      date: '',
      time: '',
      important: false,
    },
  ]
  const text = '周五上午十点取快递，今晚八点浇花，买牛奶'
  const result = await readDraft(tasks, text, '2026-12-22')
  expect(result).toEqual([
    { ...tasks[0], date: '2026-12-25' },
    { ...tasks[1], date: '2026-12-22' },
    tasks[2],
  ])
  expect(await readDraft(tasks, text, '2026-12-31')).toEqual([
    { ...tasks[0], date: '2027-01-01' },
    { ...tasks[1], date: '2026-12-31' },
    tasks[2],
  ])
})

it('rejects ambiguous dates and invalid values even when another task has a date', async () => {
  const draft = { title: '开会', date: '', time: '10:00' }
  for (const text of [
    '明天买菜，十点开会',
    '明天开会，后天开会',
    '每周五开会',
    '下周五开会',
  ])
    await expect(readDraft([draft], text, '2026-12-22')).rejects.toThrow()
  await expect(readDraft([
    { ...draft, time: '25:00' },
  ], '明天开会', '2026-12-22')).rejects.toThrow()
  await expect(readDraft([
    { ...draft, date: '2026-02-30' },
  ], '明天开会', '2026-12-22')).rejects.toThrow()
})
