const weekdays = '日一二三四五六'

// Treat the caller's local calendar date as a date-only value, independent of server TZ.
export function taskCalendar(today: string) {
  const start = new Date(today)
  const offset = (days: number) => new Date(start.getTime() + days * 86400000).toISOString().slice(0, 10)
  const upcoming = Array.from({ length: 7 }, (_, i) => [
    `周${weekdays[(start.getUTCDay() + i) % 7]}`,
    offset(i),
  ] as const)
  const dates = new Map<string, string>([
    ...upcoming,
    ['今天', today],
    ['今晚', today],
    ['今早', today],
    [
      '明天',
      offset(1),
    ],
    [
      '明早',
      offset(1),
    ],
    [
      '明晚',
      offset(1),
    ],
    [
      '后天',
      offset(2),
    ],
  ])
  return {
    hint: `今天是 ${today}。未来七天（含今天）：${upcoming.map(pair => pair.join('=')).join('，')}。逐项独立判断，未指定哪一周的星期取最近一次。今晚是今天，明早和明晚是明天。每项有 time 必须有 date；无日期的独立事项不要沿用前一项的日期或时间。`,
    // Only recover an omitted date from a unique, unambiguous clause for this exact title.
    recover(text: string, title: string) {
      const matches = text.split(/[，,。；;、\n]/).map(part => part.trim()).filter(part => part.endsWith(title))
      if (matches.length !== 1)
        return ''
      const prefix = matches[0]!.slice(0, -title.length).trim()
      const match = /^(周[一二三四五六日天]|星期[一二三四五六日天]|今天|今晚|今早|明天|明早|明晚|后天)\s*(?:上午|下午|中午|晚上|早上|凌晨)?(?:[零一二两三四五六七八九十\d]{1,3}点(?:半|[零一二三四五六七八九十\d]{1,3}分?)?|\d{1,2}[:：]\d{2})?$/.exec(prefix)
      return match
        ? dates.get(match[1]!.replace('星期', '周').replace('周天', '周日')) ?? ''
        : ''
    },
  }
}
