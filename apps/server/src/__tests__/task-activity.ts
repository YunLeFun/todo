import type { TodoStore } from '../todo/store.js'
import type { TodoTaskValue } from '../todo/types.js'
import { expect } from 'vitest'

// Exercise identical mutations against SQLite, D1 and the PostgreSQL procedures.
export async function verifyTaskActivity(store: TodoStore) {
  const uid = 'activity-clock-user'
  const id = crypto.randomUUID()
  const listId = crypto.randomUUID()
  const old = '2022-11-22T09:00:00.000Z'
  const organized = '2024-01-01T08:00:00.000Z'
  const base: TodoTaskValue = {
    title: 'Old task',
    status: 'notStarted',
    checklistItems: [
      { displayName: 'Print', isChecked: false },
    ],
  }
  await store.importBatch(uid, [
    {
      id: listId,
      kind: 'list',
      mutationId: crypto.randomUUID(),
      value: { title: 'Trips' },
      listId: null,
      requestHash: 'list',
    },
    {
      id,
      kind: 'task',
      mutationId: crypto.randomUUID(),
      value: base,
      listId: null,
      requestHash: 'task',
      createdAt: old,
      lastActivityAt: old,
      updatedAt: organized,
    },
  ], true)
  const preciseId = crypto.randomUUID()
  await store.importBatch(uid, [
    {
      id: preciseId,
      kind: 'task',
      mutationId: crypto.randomUUID(),
      value: base,
      listId: null,
      requestHash: 'precision',
      createdAt: '2022-11-22T09:00:00Z',
      lastActivityAt: '2022-11-22T09:00:00.123Z',
      updatedAt: organized,
    },
  ], true)
  const initial = await store.syncPage(uid, '0', 10)
  expect(initial.records.find(r => r.id === preciseId)?.lastActivityAt).toBe('2022-11-22T09:00:00.123Z')
  expect(initial.records.find(r => r.id === id)).toMatchObject({ updatedAt: organized, lastActivityAt: old })
  const mutate = (version: number, value: TodoTaskValue, mutationId = crypto.randomUUID()) => store.applyMutation(uid, {
    id,
    kind: 'task',
    value,
    mutationId,
    version,
    requestHash: mutationId,
    removeGroup: false,
    preserveGroupWhenOmitted: false,
    listId: value.listId ?? null,
  })
  const move: TodoTaskValue = {
    ...base,
    listId,
    tags: ['Blue'],
    sortOrder: 5,
    myDayDate: '2026-12-28',
    dueDateTime: { dateTime: '2026-12-29' },
    reminderDateTime: { dateTime: '2026-12-29T09:00:00Z' },
    recurrence: {
      pattern: { type: 'daily' },
    },
    importance: 'normal',
    body: { content: '', contentType: 'text' },
    linkedResources: [],
    checklistItems: [
      { isChecked: false, displayName: 'Print' },
    ],
  }
  const key = crypto.randomUUID()
  const moved = await mutate(1, move, key)
  expect(moved).toMatchObject({
    status: 'ok',
    replayed: false,
    record: { version: 2, lastActivityAt: old },
  })
  if (moved.status !== 'ok')
    throw new Error('move failed')
  expect(await mutate(1, move, key)).toMatchObject({
    status: 'ok',
    replayed: true,
    record: moved.record,
  })
  expect(moved.record.updatedAt).not.toBe(organized)
  expect((await store.syncPage(uid, initial.cursor, 10)).records).toEqual([moved.record])
  expect(await mutate(1, move)).toMatchObject({
    status: 'conflict',
    record: { lastActivityAt: old },
  })
  const mixed = {
    ...move,
    tags: ['Purple'],
    checklistItems: [
      { isChecked: true, displayName: 'Print' },
    ],
  }
  const checked = await mutate(2, mixed)
  if (checked.status !== 'ok')
    throw new Error('checklist update failed')
  expect(checked.record.lastActivityAt).toBe(checked.record.updatedAt)
  expect(checked.record.lastActivityAt).not.toBe(old)
  expect(await mutate(1, move, key)).toMatchObject({
    status: 'ok',
    record: moved.record,
    replayed: true,
  })
  const again = await mutate(3, { ...mixed, listId: undefined, tags: [] })
  expect(again).toMatchObject({
    status: 'ok',
    record: { lastActivityAt: checked.record.lastActivityAt },
  })
  expect((await store.exportLiveRecords(uid)).find(r => r.id === id)?.lastActivityAt).toBe(checked.record.lastActivityAt)
  // Legacy rows have no explicit last_activity_at. Their first organizational
  // write must freeze the old updated_at before writing the new one.
  const variants: TodoTaskValue[] = [
    {
      ...base,
      tags: ['Archived'],
      listId,
    },
    { ...base, title: 'Renamed' },
    { ...base, body: 'Note' },
    { ...base, status: 'inProgress' },
    { ...base, importance: 'high' },
    {
      ...base,
      linkedResources: [
        { webUrl: 'https://example.com/' },
      ],
    },
  ]
  const legacy = variants.map(() => ({
    id: crypto.randomUUID(),
    kind: 'task' as const,
    mutationId: crypto.randomUUID(),
    value: base,
    listId: null,
    requestHash: crypto.randomUUID(),
    updatedAt: old,
  }))
  await store.importBatch(uid, legacy, true)
  for (const [index, incoming] of variants.entries()) {
    const mutationId = crypto.randomUUID()
    const change = await store.applyMutation(uid, {
      id: legacy[index]!.id,
      mutationId,
      kind: 'task',
      version: 1,
      value: incoming,
      listId: incoming.listId ?? null,
      requestHash: mutationId,
      removeGroup: false,
      preserveGroupWhenOmitted: false,
    })
    if (change.status !== 'ok')
      throw new Error(`legacy activity case ${index} failed`)
    expect(change.record.updatedAt).not.toBe(old)
    expect(change.record.lastActivityAt).toBe(index === 0
      ? old
      : change.record.updatedAt)
  }
}
