import type { PatchReceipt } from '../todo/store.js'

export function patchReceiptQuery(uid: string, mutationId: string, shared?: { listId: string, membershipInstanceId: string }) {
  if (!shared) {
    return {
      sql: 'SELECT request_hash, response_json FROM todo_mutations WHERE uid = ? AND mutation_id = ?',
      args: [uid, mutationId],
    }
  }
  return {
    sql: `SELECT m.request_hash, m.response_json FROM shared_mutations m
          JOIN shared_list_members a ON a.list_id = m.list_id AND a.uid = m.actor_uid
            AND a.membership_instance_id = m.membership_instance_id AND a.removed_at IS NULL
          JOIN shared_lists l ON l.id = m.list_id AND l.deleted_at IS NULL
          WHERE m.actor_uid = ? AND m.mutation_id = ? AND m.list_id = ? AND m.membership_instance_id = ?`,
    args: [
      uid,
      mutationId,
      shared.listId,
      shared.membershipInstanceId,
    ],
  }
}

export function decodePatchReceipt(row: unknown, hash: string, shared: boolean): PatchReceipt {
  if (!row)
    return {}
  const receipt = row as { request_hash: string, response_json: string }
  if (receipt.request_hash !== hash)
    return { reused: true }
  const data = JSON.parse(receipt.response_json)
  return shared
    ? data
    : { record: data }
}
