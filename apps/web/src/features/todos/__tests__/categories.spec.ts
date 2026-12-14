import { createPinia, setActivePinia } from 'pinia'
import { describe, expect, it } from 'vitest'
import { getCategoryColorStyle, MAX_PERSONAL_IMPORT_CATEGORIES, MAX_TASK_CATEGORIES, normalizeCategories } from '@/features/sync'
import { useTodoStore } from '../store'

describe('categories / tags', () => {
  it('normalizes whitespace, deduplicates case-insensitively, clamps length and max count', () => {
    const longTag = 'a'.repeat(40)
    const raw = [
      '  工作 ',
      '',
      '   ',
      'Work',
      'work',
      longTag,
      '采购',
    ]
    const normalized = normalizeCategories(raw)
    expect(normalized).toEqual([
      '工作',
      'Work',
      'a'.repeat(32),
      '采购',
    ])

    const tooMany = Array.from({ length: 25 }, (_, i) => `tag-${i + 1}`)
    expect(normalizeCategories(tooMany)).toHaveLength(MAX_TASK_CATEGORIES)
    expect(normalizeCategories(tooMany, { maxItems: MAX_PERSONAL_IMPORT_CATEGORIES })).toHaveLength(MAX_PERSONAL_IMPORT_CATEGORIES)
  })

  it('filters, searches, updates, cleans empty key, and resets on account switch', async () => {
    setActivePinia(createPinia())
    const store = useTodoStore()
    await store.switchPartition(null)

    await store.createTask({
      title: '准备周报',
      categories: [' 工作 ', 'Urgent', '工作'],
    })
    await store.createTask({
      title: '买牛奶',
      categories: ['生活'],
    })
    expect(store.availableCategories).toEqual(['工作', '生活', 'Urgent'])

    store.selectedCategory = 'urgent'
    expect(store.activeTasks.map(t => t.value.title)).toEqual(['准备周报'])

    store.selectedCategory = null
    store.searchQuery = '生活'
    expect(store.activeTasks.map(t => t.value.title)).toEqual(['买牛奶'])

    store.searchQuery = ''
    const reportTask = store.tasks.find(t => t.value.title === '准备周报')!
    await store.updateTask(reportTask.id, {
      categories: ['汇报', '  ', '汇报'],
    })
    const updated = store.tasks.find(t => t.id === reportTask.id)!
    expect(updated.value.categories).toEqual(['汇报'])

    await store.updateTask(reportTask.id, { categories: [] })
    const cleared = store.tasks.find(t => t.id === reportTask.id)!
    expect('categories' in cleared.value).toBe(false)

    // Backup import rejects non-string array entries while preserving valid raw category strings verbatim
    const badBackup = JSON.stringify({
      format: 'yunlefun/todo-backup',
      records: [
        {
          id: 't-bad',
          kind: 'task',
          value: {
            title: '坏标签',
            status: 'notStarted',
            categories: [123],
          },
        },
      ],
    })
    await expect(store.importBackupJson(badBackup)).rejects.toThrow(/格式无效/)

    const goodBackup = JSON.stringify({
      format: 'yunlefun/todo-backup',
      records: [
        {
          id: 't-good',
          kind: 'task',
          value: {
            title: '导入标签',
            status: 'notStarted',
            categories: [' Work ', 'work'],
          },
        },
      ],
    })
    const goodRes = await store.importBackupJson(goodBackup)
    expect(goodRes.importedTasks).toBe(1)
    expect(store.tasks.find(t => t.id === 't-good')?.value.categories).toEqual([' Work ', 'work'])

    // Backup import treats `categories: null` as cleared/omitted (matching server protocol & OpenAPI)
    const nullCatBackup = JSON.stringify({
      format: 'yunlefun/todo-backup',
      records: [
        {
          id: 't-null-cat',
          kind: 'task',
          value: {
            title: '空标签字段',
            status: 'notStarted',
            categories: null,
          },
        },
      ],
    })
    const nullCatRes = await store.importBackupJson(nullCatBackup)
    expect(nullCatRes.importedTasks).toBe(1)
    expect('categories' in (store.tasks.find(t => t.id === 't-null-cat')?.value ?? {})).toBe(false)

    // Object.prototype key names never crash category styling
    expect(getCategoryColorStyle('constructor')).toHaveProperty('pill')
    expect(getCategoryColorStyle('toString')).toHaveProperty('pill')
    expect(getCategoryColorStyle('__proto__')).toHaveProperty('pill')

    store.selectedCategory = '生活'
    await store.switchPartition(null)
    expect(store.selectedCategory).toBeNull()
  })
})
