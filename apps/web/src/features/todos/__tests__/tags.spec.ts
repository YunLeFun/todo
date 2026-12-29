import { createPinia, setActivePinia } from 'pinia'
import { describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, watchSyncEffect } from 'vue'
import {
  activateTagColors,
  applyTagAutocomplete,
  detectTrailingTagQuery,
  getTagAutocompleteCandidates,
  getTagColorStyle,
  groupTasksByTag,
  MAX_PERSONAL_IMPORT_TAGS,
  MAX_SHARED_GROUP_TAGS,
  MAX_TASK_TAGS,
  normalizeGroupTags,
  normalizeTags,
  parseQuickAddTags,
  readTaskValueTags,
  selectedTagColor,
  setTagColor,
} from '@/features/sync'
import { useTodoStore } from '../store'
import TagColorMenu from '../TagColorMenu.vue'
import TaskRowShell from '../TaskRowShell.vue'

describe('tags', () => {
  it('updates only the affected color and skips redundant storage writes', () => {
    activateTagColors('test', 'scoped-updates')
    const write = vi.spyOn(Storage.prototype, 'setItem')
    const render = vi.fn(() => getTagColorStyle('Work').index)
    const stop = watchSyncEffect(() => {
      render()
    })
    try {
      setTagColor('Home', 3)
      expect(render).toHaveBeenCalledTimes(1)
      setTagColor('WORK', 0)
      setTagColor('work', 0)
      expect(render).toHaveBeenCalledTimes(2)
      expect(render).toHaveLastReturnedWith(0)
      setTagColor('work', -1)
      setTagColor('work', -1)
      expect(render).toHaveBeenCalledTimes(3)
      expect(write).toHaveBeenCalledTimes(3)
    }
    finally {
      stop()
      write.mockRestore()
      setTagColor('Home', -1)
      setTagColor('Work', -1)
    }
  })

  it('keeps list and inspector dots in sync when switching colors and accounts', async () => {
    activateTagColors('test', 'tag-menu')
    const container = document.createElement('div')
    const remove = vi.fn()
    const app = createApp(() => [
      h(TaskRowShell, {
        taskId: '1',
        title: 'Demo',
        completed: false,
        important: false,
        selected: true,
        tags: ['advjs'],
      }),
      h(TagColorMenu, { tag: 'ADVJS', onRemove: remove }),
      h(TagColorMenu, { tag: '绿色类别' }),
    ])
    try {
      app.mount(container)
      const select = container.querySelector('select')!
      expect(container.querySelectorAll('select')).toHaveLength(1)
      expect(container.querySelectorAll('.bg-amber-500')).toHaveLength(2)
      select.value = '5'
      select.dispatchEvent(new Event('change'))
      await nextTick()
      expect(container.querySelectorAll('.bg-violet-500')).toHaveLength(2)
      activateTagColors('test', 'another-account')
      await nextTick()
      expect(select.value).toBe('-1')
      expect(container.querySelectorAll('.bg-amber-500')).toHaveLength(2)
      activateTagColors('test', 'tag-menu')
      await nextTick()
      expect(select.value).toBe('5')
      select.value = '-1'
      select.dispatchEvent(new Event('change'))
      await nextTick()
      expect(container.querySelectorAll('.bg-amber-500')).toHaveLength(2)
      expect(remove).not.toHaveBeenCalled()
      container.querySelector<HTMLButtonElement>('button[aria-label="移除标签 ADVJS"]')!.click()
      expect(remove).toHaveBeenCalledWith('ADVJS')
    }
    finally {
      app.unmount()
      activateTagColors('test', 'tag-menu')
      setTagColor('advjs', -1)
    }
  })

  it('persists color per account and restores automatic colors without changing tag identity', () => {
    activateTagColors('test', 'a')
    const automatic = getTagColorStyle('Work').index
    const chosen = (automatic + 1) % 6
    setTagColor('Work', chosen)
    expect(getTagColorStyle('WORK').index).toBe(chosen)
    expect(selectedTagColor('#Work')).toBe(-1)
    activateTagColors('test', 'b')
    expect(selectedTagColor('Work')).toBe(-1)
    activateTagColors('test', 'a')
    expect(selectedTagColor('Work')).toBe(chosen)
    setTagColor('work', -1)
    activateTagColors('test', 'a')
    expect(getTagColorStyle('Work').index).toBe(automatic)
    expect(selectedTagColor('Work')).toBe(-1)
  })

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
    const normalized = normalizeTags(raw)
    expect(normalized).toEqual([
      '工作',
      'Work',
      'a'.repeat(32),
      '采购',
    ])

    const tooMany = Array.from({ length: 25 }, (_, i) => `tag-${i + 1}`)
    expect(normalizeTags(tooMany)).toHaveLength(MAX_TASK_TAGS)
    expect(normalizeTags(tooMany, { maxItems: MAX_PERSONAL_IMPORT_TAGS })).toHaveLength(MAX_PERSONAL_IMPORT_TAGS)
  })

  it('filters, searches, updates, cleans empty key, migrates legacy backup categories, and resets on account switch', async () => {
    setActivePinia(createPinia())
    const store = useTodoStore()
    await store.switchPartition(null)

    await store.createTask({
      title: '准备周报',
      tags: [' 工作 ', 'Urgent', '工作'],
    })
    await store.createTask({
      title: '买牛奶',
      tags: ['生活'],
    })
    expect(store.availableTags).toEqual(['工作', '生活', 'Urgent'])

    store.selectedTag = 'urgent'
    expect(store.activeTasks.map(t => t.value.title)).toEqual(['准备周报'])

    store.selectedTag = null
    store.searchQuery = '生活'
    expect(store.activeTasks.map(t => t.value.title)).toEqual(['买牛奶'])

    store.searchQuery = ''
    const reportTask = store.tasks.find(t => t.value.title === '准备周报')!
    await store.updateTask(reportTask.id, {
      tags: ['汇报', '  ', '汇报'],
    })
    const updated = store.tasks.find(t => t.id === reportTask.id)!
    expect(updated.value.tags).toEqual(['汇报'])

    await store.updateTask(reportTask.id, { tags: [] })
    const cleared = store.tasks.find(t => t.id === reportTask.id)!
    expect('tags' in cleared.value).toBe(false)

    // Backup import rejects non-string array entries while migrating legacy `categories` -> `tags`
    const badBackup = JSON.stringify({
      format: 'yunlefun/todo-backup',
      records: [
        {
          id: 't-bad',
          kind: 'task',
          value: {
            title: '坏标签',
            status: 'notStarted',
            tags: [123],
          },
        },
      ],
    })
    await expect(store.importBackupJson(badBackup)).rejects.toThrow(/格式无效/)

    const legacyBackup = JSON.stringify({
      format: 'yunlefun/todo-backup',
      records: [
        {
          id: 't-good',
          kind: 'task',
          value: {
            title: '导入历史标签',
            status: 'notStarted',
            categories: [' Work ', 'work'],
          },
        },
      ],
    })
    const goodRes = await store.importBackupJson(legacyBackup)
    expect(goodRes.importedTasks).toBe(1)
    const migratedTask = store.tasks.find(t => t.id === 't-good')!
    expect(migratedTask.value.tags).toEqual([' Work ', 'work'])
    expect('categories' in migratedTask.value).toBe(false)

    // readTaskValueTags reads legacy local cache `categories` when `tags` is absent
    expect(readTaskValueTags({
      categories: ['历史缓存'],
    })).toEqual(['历史缓存'])

    // Backup import treats `tags: null` as cleared/omitted (matching server protocol & OpenAPI)
    const nullTagBackup = JSON.stringify({
      format: 'yunlefun/todo-backup',
      records: [
        {
          id: 't-null-tag',
          kind: 'task',
          value: {
            title: '空标签字段',
            status: 'notStarted',
            tags: null,
          },
        },
      ],
    })
    const nullTagRes = await store.importBackupJson(nullTagBackup)
    expect(nullTagRes.importedTasks).toBe(1)
    expect('tags' in (store.tasks.find(t => t.id === 't-null-tag')?.value ?? {})).toBe(false)

    // Object.prototype key names never crash tag styling
    expect(getTagColorStyle('constructor')).toHaveProperty('pill')
    expect(getTagColorStyle('toString')).toHaveProperty('pill')
    expect(getTagColorStyle('__proto__')).toHaveProperty('pill')

    store.selectedTag = '生活'
    await store.switchPartition(null)
    expect(store.selectedTag).toBeNull()
  })

  it('parses inline #tags with URL/empty-title safety, autocompletes, and groups tasks with pinned groupTags', () => {
    expect(parseQuickAddTags('Fix crash #iOS #后端')).toEqual({
      title: 'Fix crash',
      tags: ['iOS', '后端'],
    })
    // Fullwidth hash + preset filter tag merged without duplicate
    expect(parseQuickAddTags('准备发布 ＃iOS #Release', ['ios'])).toEqual({
      title: '准备发布',
      tags: ['ios', 'Release'],
    })
    // Ignores URL fragment and C# non-leading hashes
    expect(parseQuickAddTags('Check https://a.com#x and C# notes #Dev')).toEqual({
      title: 'Check https://a.com#x and C# notes',
      tags: ['Dev'],
    })
    // Guard: if stripping leaves empty title, keep trimmed raw string and extract 0 inline tags
    expect(parseQuickAddTags('  #工作  ', ['P0'])).toEqual({
      title: '#工作',
      tags: ['P0'],
    })

    // Trailing #query autocomplete detection + replacement
    expect(detectTrailingTagQuery('Task #io')).toEqual({
      query: 'io',
      rangeStart: 5,
      rangeEnd: 8,
    })
    expect(detectTrailingTagQuery('Check https://a.com#io')).toBeNull()
    expect(getTagAutocompleteCandidates({
      query: 'io',
      groupTags: ['Android', 'iOS'],
      existingTags: ['iOS', 'ios-ci', 'Work'],
      excludeTags: ['Android'],
    })).toEqual(['iOS', 'ios-ci'])
    expect(applyTagAutocomplete('Task #io', 'iOS')).toBe('Task #iOS ')

    // normalizeGroupTags caps at MAX_SHARED_GROUP_TAGS and deduplicates case-insensitively
    expect(normalizeGroupTags([' P0 ', 'p0', 'Frontend']).length).toBe(2)
    expect(normalizeGroupTags(Array.from({ length: 60 }, (_, i) => `t${i}`)).length).toBe(MAX_SHARED_GROUP_TAGS)

    const ordered = [
      '蓝色类别',
      'Z',
      'A',
      '红色类别',
      'Pinned',
      '红色类别',
    ]
    const groups = groupTasksByTag(ordered.map((tag, index) => ({ tag, index })), item => [item.tag], {
      groupTags: ['Pinned'],
    })
    expect(groups.map(group => group.label)).toEqual(['Pinned', '红色类别', '蓝色类别', 'A', 'Z'])
    expect(groups[1]!.items.map(item => item.index)).toEqual([3, 5])

    // Single-appearance grouping obeys groupTags order, renders 0-task pinned group when all+no-search, and buckets uncategorized last
    const items = [
      {
        id: '1',
        tags: ['Work', 'iOS'],
      },
      {
        id: '2',
        tags: ['Frontend'],
      },
      { id: '3', tags: [] as string[] },
    ]
    const buckets = groupTasksByTag(items, item => item.tags, {
      groupTags: ['iOS', 'P1'],
      tagFilter: { kind: 'all' },
      searchQuery: '',
    })
    expect(buckets.map(b => ({
      label: b.label,
      isPinned: b.isPinned,
      isUncategorized: b.isUncategorized,
      ids: b.items.map(i => i.id),
    }))).toEqual([
      {
        label: 'iOS',
        isPinned: true,
        isUncategorized: false,
        ids: ['1'],
      },
      {
        label: 'P1',
        isPinned: true,
        isUncategorized: false,
        ids: [],
      },
      {
        label: 'Frontend',
        isPinned: false,
        isUncategorized: false,
        ids: ['2'],
      },
      {
        label: '未分类',
        isPinned: false,
        isUncategorized: true,
        ids: ['3'],
      },
    ])
  })
})
