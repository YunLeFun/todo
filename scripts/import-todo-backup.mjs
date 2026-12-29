import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import process from 'node:process'
import { pathToFileURL } from 'node:url'

const microsoftFormat = 'yunlefun/microsoft-todo-backup'
const nativeFormat = 'yunlefun/todo-backup'
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const statuses = new Set([
  'notStarted',
  'inProgress',
  'completed',
  'waitingOnOthers',
  'deferred',
])

function stripUnsafeCharacters(str) {
  let out = ''
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i)
    if (code === 0)
      continue
    if (code >= 0xD800 && code <= 0xDBFF) {
      const next = i + 1 < str.length
        ? str.charCodeAt(i + 1)
        : 0
      if (next >= 0xDC00 && next <= 0xDFFF) {
        out += str[i] + str[i + 1]
        i += 1
      }
      continue
    }
    if (code >= 0xDC00 && code <= 0xDFFF)
      continue
    out += str[i]
  }
  return out
}

function normalizeImportedTags(raw, maxItems = 20, maxCodePoints = 64) {
  if (!Array.isArray(raw))
    return []
  const result = []
  const seen = new Set()
  for (const item of raw) {
    if (typeof item !== 'string')
      continue
    const clean = stripUnsafeCharacters(item)
      .normalize('NFC')
      .replace(/[\r\n\t]+/g, ' ')
      .replace(/^[\s#＃]+/, '')
      .trim()
    if (!clean)
      continue
    const points = [...clean]
    const truncated = points.length > maxCodePoints
      ? points.slice(0, maxCodePoints).join('').trimEnd()
      : clean
    if (!truncated)
      continue
    const key = truncated.toLowerCase()
    if (seen.has(key))
      continue
    seen.add(key)
    result.push(truncated)
    if (result.length >= maxItems)
      break
  }
  return result
}

function stableId(input) {
  const hash = createHash('sha256').update(JSON.stringify(input)).digest('hex').slice(0, 32)
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-8${hash.slice(13, 16)}-a${hash.slice(17, 20)}-${hash.slice(20)}`
}

function canonical(value) {
  if (Array.isArray(value))
    return value.map(canonical)
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map(key => [
      key,
      canonical(value[key]),
    ]))
  }
  return value
}

function normalizeBackupTimestamp(raw) {
  if (typeof raw !== 'string')
    return null
  const trimmed = raw.trim()
  if (!trimmed)
    return null
  const match = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}:\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:?\d{2})?$/i.exec(trimmed)
  if (!match)
    return null
  const frac = match[3]
    ? `.${match[3].slice(0, 3).padEnd(3, '0')}`
    : ''
  const tz = match[4] || 'Z'
  const ms = Date.parse(`${match[1]}T${match[2]}${frac}${tz}`)
  if (!Number.isFinite(ms))
    return null
  return new Date(ms).toISOString()
}

function sameOptionalTimestamp(a, b) {
  if (a === undefined)
    return true
  const normA = normalizeBackupTimestamp(a)
  const normB = normalizeBackupTimestamp(b)
  return normA === normB
}

export function verifyImport(mutations, destination) {
  if (destination?.format !== nativeFormat || destination.version !== 1 || !Array.isArray(destination.records))
    throw new Error('Todo API returned an invalid destination backup')

  const records = new Map(destination.records.map(record => [record.id, record]))
  if (records.size !== destination.records.length)
    throw new Error('Todo API returned duplicate record IDs')

  let lists = 0
  let tasks = 0
  let completed = 0
  let missing = 0
  let mismatched = 0
  for (const mutation of mutations) {
    const record = records.get(mutation.id)
    if (!record) {
      missing++
      continue
    }
    if (record.kind !== mutation.kind || record.deletedAt
      || JSON.stringify(canonical(record.value)) !== JSON.stringify(canonical(mutation.value))
      || !sameOptionalTimestamp(mutation.createdAt, record.createdAt)
      || !sameOptionalTimestamp(mutation.updatedAt, record.updatedAt)
      || !sameOptionalTimestamp(mutation.lastActivityAt, record.lastActivityAt ?? record.updatedAt)) {
      mismatched++
      continue
    }
    if (record.kind === 'list') {
      lists++
    }
    else {
      tasks++
      completed += Number(record.value.status === 'completed')
    }
  }
  return {
    lists,
    tasks,
    completed,
    missing,
    mismatched,
  }
}

function parseChecklistCreatedSortKey(raw) {
  if (typeof raw !== 'string')
    return null
  const trimmed = raw.trim()
  if (!trimmed)
    return null
  const epochMs = Date.parse(trimmed)
  if (!Number.isFinite(epochMs))
    return null
  const fracMatch = /\.(\d+)/.exec(trimmed)
  const frac = fracMatch
    ? fracMatch[1].padEnd(7, '0')
    : '0000000'
  const subMs = Number.parseInt(frac.slice(3, 7), 10)
  return {
    epochMs,
    subMs: Number.isFinite(subMs)
      ? subMs
      : 0,
  }
}

function sortMicrosoftChecklistItems(items) {
  return items
    .map((item, originalIndex) => ({
      item,
      originalIndex,
      sortKey: parseChecklistCreatedSortKey(item?.createdDateTime),
    }))
    .sort((a, b) => {
      if (a.sortKey && b.sortKey) {
        if (a.sortKey.epochMs !== b.sortKey.epochMs)
          return a.sortKey.epochMs - b.sortKey.epochMs
        if (a.sortKey.subMs !== b.sortKey.subMs)
          return a.sortKey.subMs - b.sortKey.subMs
        return a.originalIndex - b.originalIndex
      }
      if (a.sortKey && !b.sortKey)
        return -1
      if (!a.sortKey && b.sortKey)
        return 1
      return a.originalIndex - b.originalIndex
    })
    .map(({ item }) => item)
}

function importMicrosoft(backup) {
  if (!Array.isArray(backup.lists))
    throw new TypeError('Backup has no Microsoft task lists')

  const records = []
  let attachmentsInSource = 0
  for (const list of backup.lists) {
    if (typeof list?.id !== 'string' || !list.id || !Array.isArray(list.tasks))
      throw new Error('Backup has an invalid Microsoft task list')
    const listId = stableId([microsoftFormat, 'list', list.id])
    records.push({
      id: listId,
      kind: 'list',
      value: { title: list.displayName },
    })

    for (const task of list.tasks) {
      if (typeof task?.id !== 'string' || !task.id)
        throw new Error('Backup has an invalid Microsoft task')
      attachmentsInSource += task.attachments?.length ?? 0
      const normalizedTags = normalizeImportedTags(task.categories)
      const taskValue = {
        title: task.title,
        status: task.status,
        listId,
        body: task.body,
        dueDateTime: task.dueDateTime,
        completedDateTime: task.completedDateTime,
        startDateTime: task.startDateTime,
        importance: task.importance,
        ...(normalizedTags.length
          ? { tags: normalizedTags }
          : {}),
        recurrence: task.recurrence,
        isReminderOn: task.isReminderOn,
        reminderDateTime: task.reminderDateTime,
        checklistItems: Array.isArray(task.checklistItems)
          ? sortMicrosoftChecklistItems(task.checklistItems)
          : task.checklistItems,
        linkedResources: task.linkedResources,
      }
      const createdAt = normalizeBackupTimestamp(task.createdDateTime)
      const updatedAt = normalizeBackupTimestamp(task.lastModifiedDateTime) ?? createdAt
      records.push({
        id: stableId([
          microsoftFormat,
          'task',
          list.id,
          task.id,
        ]),
        kind: 'task',
        value: taskValue,
        ...(createdAt
          ? { createdAt }
          : {}),
        ...(updatedAt
          ? { updatedAt }
          : {}),
      })
    }
  }
  return { records, attachmentsInSource }
}

function isValidListGroup(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    return false
  const keys = Object.keys(value)
  if (keys.length !== 2 || !keys.includes('id') || !keys.includes('name'))
    return false
  if (typeof value.id !== 'string' || typeof value.name !== 'string')
    return false
  return Boolean(value.id.trim() && value.name.trim())
    && [...value.id].length <= 128 && [...value.name].length <= 512
}

function isValidListValue(value) {
  for (const key of Object.keys(value)) {
    if (key !== 'title' && key !== 'group')
      return false
  }
  if ('group' in value && !isValidListGroup(value.group))
    return false
  return true
}

export function makeImport(backup) {
  if (backup?.version !== 1 || ![microsoftFormat, nativeFormat].includes(backup.format))
    throw new Error('Unsupported todo backup format')

  const { records, attachmentsInSource } = backup.format === microsoftFormat
    ? importMicrosoft(backup)
    : { records: backup.records, attachmentsInSource: 0 }
  if (!Array.isArray(records))
    throw new TypeError('Backup has no records')

  const seen = new Set()
  const listIds = new Set(records.filter(record => record?.kind === 'list' && typeof record.id === 'string').map(record => record.id.toLowerCase()))
  const mutations = records.map((record, index) => {
    const value = record?.value
    const listId = record?.kind === 'task'
      ? (typeof value?.listId === 'string'
          ? value.listId.toLowerCase()
          : value?.listId)
      : undefined
    if (!record || typeof record.id !== 'string' || !uuid.test(record.id) || seen.has(record.id.toLowerCase())
      || !['list', 'task'].includes(record.kind) || typeof value?.title !== 'string'
      || !value.title.trim() || [
      ...value.title.trim(),
    ].length > 512
    || (record.kind === 'list' && !isValidListValue(value))
    || (record.kind === 'task' && (!statuses.has(value.status) || (listId != null && !listIds.has(listId))))
    || Buffer.byteLength(JSON.stringify(value)) > 60_000) {
      throw new Error(`Backup record ${index + 1} cannot be imported. The source file is intact.`)
    }
    const id = record.id.toLowerCase()
    let normalized = record.kind === 'task' && listId !== value.listId
      ? { ...value, listId }
      : value
    if (record.kind === 'task' && 'categories' in normalized) {
      const { categories: legacyCategories, ...rest } = normalized
      normalized = normalized.tags === undefined && Array.isArray(legacyCategories)
        ? { ...rest, tags: legacyCategories }
        : rest
    }
    seen.add(id)
    const createdAt = normalizeBackupTimestamp(record.createdAt)
    const updatedAt = normalizeBackupTimestamp(record.updatedAt)
    const lastActivityAt = record.kind === 'task'
      ? normalizeBackupTimestamp(record.lastActivityAt)
      : null
    return {
      mutationId: stableId([backup.format, id, normalized]),
      id,
      kind: record.kind,
      version: 0,
      value: normalized,
      ...(createdAt !== null
        ? { createdAt }
        : {}),
      ...(lastActivityAt !== null
        ? { lastActivityAt }
        : {}),
      ...(updatedAt !== null
        ? { updatedAt }
        : {}),
    }
  })
  return {
    mutations: mutations.sort((left, right) => left.kind.localeCompare(right.kind)),
    lists: listIds.size,
    tasks: mutations.length - listIds.size,
    attachmentsInSource,
  }
}

const importStatuses = new Set([
  'ready',
  'created',
  'existing',
  'conflict',
  'deleted',
  'missing_list',
])

function* importBatches(mutations) {
  const lists = new Map(mutations.filter(record => record.kind === 'list').map(record => [record.id, record]))
  const groups = new Map([
    ...lists.keys(),
  ].map(id => [id, []]))
  groups.set(null, [])
  for (const mutation of mutations) {
    if (mutation.kind === 'task')
      groups.get(mutation.value.listId ?? null).push(mutation)
  }

  for (const [id, children] of groups) {
    const parent = lists.get(id)
    const parentBytes = parent
      ? Buffer.byteLength(JSON.stringify(parent)) + 1
      : 0
    let batch = parent
      ? [parent]
      : []
    let bytes = parentBytes
    for (const task of children) {
      const taskBytes = Buffer.byteLength(JSON.stringify(task)) + 1
      if (batch.length === 50 || bytes + taskBytes > 85_000) {
        yield batch
        batch = parent
          ? [parent]
          : []
        bytes = parentBytes
      }
      batch.push(task)
      bytes += taskBytes
    }
    if (batch.length)
      yield batch
  }
}

async function main() {
  const [file, endpoint, operation] = process.argv.slice(2)
  if (!file)
    throw new Error('Usage: node scripts/import-todo-backup.mjs <backup.json> [api-origin] [--preview|--verify-only]')
  if (operation && !['--preview', '--verify-only'].includes(operation))
    throw new Error('Unknown todo import operation')

  const { mutations, ...summary } = makeImport(JSON.parse(readFileSync(file, 'utf8')))
  if (!endpoint) {
    process.stdout.write(`${JSON.stringify({ mode: 'preview', ...summary })}\n`)
    return
  }

  const origin = new URL(endpoint)
  if (origin.href !== `${origin.origin}/` || origin.username || origin.password
    || (origin.protocol !== 'https:' && !(origin.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(origin.hostname)))) {
    throw new Error('Use an HTTPS API origin or a local development server')
  }
  const accessToken = readFileSync(0, 'utf8').trim()
  if (!/^[\w.~+/-]{16,8192}={0,2}$/.test(accessToken))
    throw new Error('Pass the YunLeFun access token on standard input')

  const action = operation ? 'preview' : 'apply'
  const results = new Map()
  for (const batch of importBatches(mutations)) {
    const response = await fetch(`${origin.origin}/v1/todos/import/${action}`, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(30_000),
      body: JSON.stringify({ mutations: batch }),
    })
    if (!response.ok)
      throw new Error(`Import stopped with HTTP ${response.status} after ${results.size} checked records. Re-running is safe.`)
    const { items } = await response.json()
    const pending = new Set(batch.map(record => record.id.toLowerCase()))
    if (!Array.isArray(items) || items.length !== pending.size)
      throw new Error('Todo API returned an incomplete import batch')
    for (const item of items) {
      if (!pending.delete(item?.id) || !importStatuses.has(item.status))
        throw new Error('Todo API returned an invalid import result')
      if (!results.has(item.id))
        results.set(item.id, item.status)
    }
  }
  const statuses = [
    ...results.values(),
  ]
  const created = statuses.filter(status => status === 'created').length
  const existing = statuses.filter(status => status === 'existing').length
  const skippedDeleted = statuses.filter(status => status === 'deleted').length
  const ready = statuses.filter(status => status === 'ready').length
  const conflicts = statuses.filter(status => status === 'conflict' || status === 'missing_list').length
  const counts = {
    ...summary,
    imported: created + existing,
    created,
    existing,
    skippedDeleted,
    ready,
    conflicts,
  }
  if (operation === '--preview') {
    process.stdout.write(`${JSON.stringify({ mode: 'preview', ...counts })}\n`)
    return
  }

  const exported = await fetch(`${origin.origin}/v1/todos/export`, {
    headers: { Authorization: `Bearer ${accessToken}` },
    redirect: 'error',
    signal: AbortSignal.timeout(30_000),
  })
  if (!exported.ok)
    throw new Error(`Destination verification returned HTTP ${exported.status}`)
  const expected = mutations.filter(record => results.get(record.id.toLowerCase()) !== 'deleted')
  const verification = verifyImport(expected, await exported.json())
  process.stdout.write(`${JSON.stringify({
    mode: operation === '--verify-only'
      ? 'verify'
      : 'apply',
    ...counts,
    verification,
  })}\n`)
  if (conflicts || verification.missing || verification.mismatched)
    process.exitCode = 2
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    process.stderr.write(`${error.message}\n`)
    process.exitCode = 1
  })
}
