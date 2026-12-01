import type { Component } from 'vue'
import { expect, it } from 'vitest'
import { createApp, nextTick } from 'vue'
import DeleteListDialog from '../DeleteListDialog.vue'
import UngroupDialog from '../UngroupDialog.vue'

const dialogs: Array<[string, Component, Record<string, unknown>]> = [
  [
    '确认删除',
    DeleteListDialog,
    { listTitle: '空清单' },
  ],
  [
    '确认解散',
    UngroupDialog,
    { groupName: '分组', memberCount: 1 },
  ],
]

it.each(dialogs)('%s confirms before closing clears the selected item', async (label, dialog, props) => {
  let selected: string | null = 'selected-item'
  const confirmed: Array<string | null> = []
  const container = document.body.appendChild(document.createElement('div'))
  const app = createApp(dialog, {
    ...props,
    'open': true,
    'onUpdate:open': (open: boolean) => {
      if (!open)
        selected = null
    },
    'onConfirm': () => confirmed.push(selected),
  })
  try {
    app.mount(container)
    await nextTick()
    const button = [
      ...document.body.querySelectorAll('button'),
    ].find(el => el.textContent?.trim() === label)
    expect(button).toBeDefined()
    button!.click()
    await nextTick()
    expect(confirmed).toEqual(['selected-item'])
  }
  finally {
    app.unmount()
    container.remove()
  }
})
