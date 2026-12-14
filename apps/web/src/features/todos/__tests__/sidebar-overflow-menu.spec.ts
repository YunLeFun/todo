import { expect, it } from 'vitest'
import { createApp, nextTick } from 'vue'
import SidebarOverflowMenu from '../SidebarOverflowMenu.vue'

it('opens menu, emits select, and dismisses on Escape or outside click', async () => {
  const selected: string[] = []
  const container = document.body.appendChild(document.createElement('div'))
  const outside = document.body.appendChild(document.createElement('button'))
  const app = createApp(SidebarOverflowMenu, {
    menuLabel: '清单更多操作',
    items: [
      { id: 'edit', label: '编辑清单', icon: 'i-lucide-pencil' },
      {
        id: 'delete',
        label: '删除清单',
        icon: 'i-lucide-trash-2',
        danger: true,
      },
    ],
    onSelect: (id: string) => selected.push(id),
  })

  try {
    app.mount(container)
    await nextTick()

    const trigger = container.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]')!
    expect(trigger).not.toBeNull()
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
    expect(document.body.querySelector('[role="menu"]')).toBeNull()

    trigger.click()
    await nextTick()
    expect(trigger.getAttribute('aria-expanded')).toBe('true')

    const items = [
      ...document.body.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'),
    ]
    expect(items.map(item => item.textContent?.trim())).toEqual(['编辑清单', '删除清单'])

    items[0]!.click()
    await nextTick()
    expect(selected).toEqual(['edit'])
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
    expect(document.body.querySelector('[role="menu"]')).toBeNull()

    // Reopen and dismiss via Escape restoring focus to trigger
    trigger.click()
    await nextTick()
    expect(document.body.querySelector('[role="menu"]')).not.toBeNull()
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    await nextTick()
    expect(document.body.querySelector('[role="menu"]')).toBeNull()
    expect(document.activeElement).toBe(trigger)

    // Reopen and dismiss via outside pointerdown/click
    trigger.click()
    await nextTick()
    expect(document.body.querySelector('[role="menu"]')).not.toBeNull()
    outside.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))
    outside.click()
    await nextTick()
    expect(document.body.querySelector('[role="menu"]')).toBeNull()
  }
  finally {
    app.unmount()
    container.remove()
    outside.remove()
  }
})
