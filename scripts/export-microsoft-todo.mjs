import { createHash, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { link, mkdir, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import process from 'node:process'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'

const graphOrigin = 'https://graph.microsoft.com'
const listsPath = '/v1.0/me/todo/lists'

class GraphReadError extends Error {
  constructor(status, code) {
    super(`Microsoft Graph returned HTTP ${status}`)
    this.status = status
    this.code = code
  }
}

function isAttachmentAccessDenied(error) {
  return error instanceof GraphReadError && (error.status === 403
    || (error.status === 401 && String(error.code).toLowerCase() === 'accessdenied'))
}

export async function exportMicrosoftTodo(accessToken, fetchGraph = fetch) {
  async function read(relativeOrNextLink) {
    const url = new URL(relativeOrNextLink, graphOrigin)
    if (url.origin !== graphOrigin || url.username || url.password
      || (url.pathname !== listsPath && !url.pathname.startsWith(`${listsPath}/`))) {
      throw new Error('Microsoft Graph returned an unexpected To Do URL')
    }

    for (let attempt = 0; attempt < 4; attempt++) {
      const response = await fetchGraph(url, {
        method: 'GET',
        headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' },
        redirect: 'error',
        signal: AbortSignal.timeout(30_000),
      })
      if (response.ok)
        return response.json()
      if (attempt === 3 || (response.status !== 429 && response.status < 500)) {
        const error = await response.json().catch(() => null)
        throw new GraphReadError(response.status, error?.error?.code)
      }

      await response.body?.cancel()
      const retryAfter = response.headers.get('retry-after')
      const retryDelay = retryAfter && /^\d+$/.test(retryAfter)
        ? Number(retryAfter) * 1000
        : 1000 * 2 ** attempt
      if (retryDelay > 60_000)
        throw new Error('Microsoft Graph requested a retry in more than 60 seconds')
      await delay(retryDelay)
    }
  }

  async function readCollection(path) {
    const records = []
    const seen = new Set()
    let next = path
    while (next) {
      if (seen.has(next))
        throw new Error('Microsoft Graph returned a repeated page URL')
      seen.add(next)
      const page = await read(next)
      if (!Array.isArray(page?.value) || page.value.some(record => typeof record?.id !== 'string' || !record.id))
        throw new Error('Microsoft Graph returned an invalid To Do collection')
      records.push(...page.value)
      next = page['@odata.nextLink']
      if (next !== undefined && (typeof next !== 'string' || !next))
        throw new Error('Microsoft Graph returned an invalid next page URL')
    }
    if (new Set(records.map(record => record.id)).size !== records.length)
      throw new Error('Microsoft Graph returned duplicate IDs. Re-run the export.')
    return records
  }

  const attachmentOmissions = []

  async function readAttachments(task, taskPath, listId) {
    if (task.hasAttachments === false)
      return []

    let attachments
    try {
      attachments = await readCollection(`${taskPath}/attachments`)
    }
    catch (error) {
      if (!isAttachmentAccessDenied(error))
        throw error
      const expanded = await read(`${taskPath}?$expand=attachments`).catch((expandError) => {
        if (!isAttachmentAccessDenied(expandError))
          throw expandError
      })
      if (!Array.isArray(expanded?.attachments) || (task.hasAttachments === true && !expanded.attachments.length)) {
        attachmentOmissions.push({ listId, taskId: task.id, reason: 'attachment_list_access_denied' })
        return null
      }
      attachments = expanded.attachments
      if (expanded['attachments@odata.nextLink']) {
        try {
          attachments.push(...await readCollection(expanded['attachments@odata.nextLink']))
        }
        catch (pageError) {
          if (!isAttachmentAccessDenied(pageError))
            throw pageError
          attachmentOmissions.push({ listId, taskId: task.id, reason: 'attachment_page_access_denied' })
        }
      }
    }

    const files = []
    for (const attachment of attachments) {
      if (typeof attachment?.id !== 'string' || !attachment.id)
        throw new Error('Microsoft Graph returned an invalid attachment')
      try {
        const file = typeof attachment.contentBytes === 'string'
          ? attachment
          : await read(`${taskPath}/attachments/${encodeURIComponent(attachment.id)}`)
        if (file?.id !== attachment.id || typeof file.contentBytes !== 'string')
          throw new Error('Microsoft Graph did not return the complete attachment')
        files.push(file)
      }
      catch (error) {
        if (!isAttachmentAccessDenied(error))
          throw error
        attachmentOmissions.push({
          listId,
          taskId: task.id,
          attachmentId: attachment.id,
          reason: 'attachment_content_access_denied',
        })
        files.push(attachment)
      }
    }
    return files
  }

  const startedAt = new Date().toISOString()
  const lists = await readCollection(listsPath)
  for (const list of lists) {
    const path = `${listsPath}/${encodeURIComponent(list.id)}/tasks`
    list.tasks = await readCollection(path)
    for (const task of list.tasks) {
      const taskPath = `${path}/${encodeURIComponent(task.id)}`
      const [checklistItems, linkedResources, attachments] = await Promise.all([
        readCollection(`${taskPath}/checklistItems`),
        readCollection(`${taskPath}/linkedResources`),
        readAttachments(task, taskPath, list.id),
      ])
      task.checklistItems = checklistItems
      task.linkedResources = linkedResources
      task.attachments = attachments
    }
  }

  return {
    format: 'yunlefun/microsoft-todo-backup',
    version: 1,
    startedAt,
    exportedAt: new Date().toISOString(),
    lists,
    attachmentOmissions,
  }
}

async function main() {
  const accessToken = readFileSync(0, 'utf8').trim()
  if (!/^[\w.~+/-]{30,16384}={0,2}$/.test(accessToken))
    throw new Error('Pass a Microsoft Graph access token with Tasks.Read on standard input')

  const backup = await exportMicrosoftTodo(accessToken)
  const fileName = `${backup.exportedAt.replaceAll(':', '-')}.json`
  const backups = process.platform === 'darwin'
    ? join(homedir(), 'Library', 'Application Support', 'YunLeFun', 'Todo', 'Backups')
    : join(homedir(), '.local', 'share', 'yunlefun', 'todo', 'backups')
  const path = resolve(process.argv[2] ?? join(backups, 'Microsoft To Do', fileName))
  const serialized = `${JSON.stringify(backup, null, 2)}\n`
  const temporary = `${path}.${randomUUID()}.tmp`
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  await writeFile(temporary, serialized, { mode: 0o600, flag: 'wx' })
  try {
    await link(temporary, path)
  }
  finally {
    await unlink(temporary)
  }

  process.stdout.write(`${JSON.stringify({
    path,
    lists: backup.lists.length,
    tasks: backup.lists.reduce((count, list) => count + list.tasks.length, 0),
    attachmentOmissions: backup.attachmentOmissions.length,
    sha256: createHash('sha256').update(serialized).digest('hex'),
  })}\n`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    process.stderr.write(`${error.message}\n`)
    process.exitCode = 1
  })
}
