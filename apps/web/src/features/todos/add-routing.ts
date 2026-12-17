// Match locally so neither list names nor tag inventories leave the device.
const topics = [
  ['购物', '采购', '买', '超市'],
  [
    '工作',
    '开会',
    '会议',
    '周报',
    '月报',
    '季度报告',
    '汇报',
  ],
  ['运动', '健身', '跑步', '游泳', '训练'],
  ['Bug', '闪退', '崩溃', '修复'],
  ['学习', '复习', '背单词', '课程'],
]

export function matchesTopic(title: string, name: string) {
  const text = title.toLowerCase()
  return text.includes(name.toLowerCase()) || topics.some(words =>
    words.some(word => word.toLowerCase() === name.toLowerCase())
    && words.some(word => text.includes(word.toLowerCase())))
}

export function suggestList(title: string, lists: { id: string, title: string }[]) {
  const matches = lists.filter(list => matchesTopic(title, list.title))
  return matches.length === 1
    ? matches[0]!.id
    : ''
}
