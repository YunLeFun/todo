import type {
  SharedInviteMeta,
  SharedListRole,
  SharedListSummary,
  SharedMemberPreview,
  SharedMemberView,
  SharedTaskRecord,
  SharedTaskValue,
} from '../shared/types.js'

export interface RawSharedListRow {
  id: string
  owner_uid: string
  title: string
  list_revision: string | number
  allow_collaborator_delete?: number | boolean
  group_tags_json?: string | null
  created_at: string
  updated_at: string
  deleted_at: string | null
  attempt_id?: string | null
}

export interface RawSharedListInventoryRow extends RawSharedListRow {
  role: string
  is_admin?: number
  membership_instance_id: string
  active_task_count: number | string
  completed_task_count: number | string
  member_count: number | string
}

export interface RawSharedMemberRow {
  list_id: string
  uid: string
  membership_instance_id: string
  role: string
  is_admin?: number
  joined_at: string
  removed_at: string | null
  updated_at: string
  display_name?: string | null
  avatar_url?: string | null
}

export interface RawSharedInviteRow {
  id: string
  list_id: string
  token_hash: string
  created_by_uid: string
  max_uses: number
  use_count: number
  expires_at: string
  revoked_at: string | null
  created_at: string
  last_attempt_id?: string | null
  list_deleted_at?: string | null
}

export interface RawSharedTaskRow {
  list_id: string
  id: string
  version: number
  value_json: string | null
  created_by_uid: string
  updated_by_uid: string
  completed_by_uid: string | null
  completed_at: string | null
  last_activity_at?: string | null
  created_at: string
  updated_at: string
  deleted_at: string | null
  attempt_id?: string | null
}

export interface RawSharedMutationRow {
  list_id: string
  actor_uid: string
  membership_instance_id: string
  mutation_id: string
  task_id: string
  request_hash: string
  response_json: string
  created_at: string
}

export function mapSharedTaskRow(row: RawSharedTaskRow): SharedTaskRecord {
  return {
    id: row.id,
    version: Number(row.version),
    value: row.value_json
      ? (JSON.parse(row.value_json) as SharedTaskValue)
      : null,
    createdByUid: row.created_by_uid,
    updatedByUid: row.updated_by_uid,
    completedByUid: row.completed_by_uid ?? null,
    completedAt: row.completed_at ?? null,
    lastActivityAt: row.last_activity_at ?? row.updated_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    deletedAt: row.deleted_at ?? null,
  }
}

export function mapSharedInviteRow(row: RawSharedInviteRow): SharedInviteMeta {
  return {
    id: row.id,
    expiresAt: row.expires_at,
    maxUses: Number(row.max_uses),
    useCount: Number(row.use_count),
    createdAt: row.created_at,
  }
}

export function parseGroupTagsJson(raw: string | null | undefined): string[] {
  if (!raw || !raw.trim())
    return []
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed))
      return []
    return parsed.filter((item): item is string => typeof item === 'string')
  }
  catch {
    return []
  }
}

export function mapSharedListInventoryRow(
  row: RawSharedListInventoryRow,
  membersPreview: SharedMemberPreview[],
): SharedListSummary {
  return {
    id: row.id,
    title: row.title,
    ownerUid: row.owner_uid,
    role: row.role === 'owner'
      ? 'owner'
      : 'editor',
    isAdmin: Boolean(row.is_admin),
    membershipInstanceId: row.membership_instance_id,
    listRevision: String(row.list_revision),
    allowCollaboratorDelete: Boolean(row.allow_collaborator_delete),
    groupTags: parseGroupTagsJson(row.group_tags_json),
    activeTaskCount: Number(row.active_task_count ?? 0),
    completedTaskCount: Number(row.completed_task_count ?? 0),
    memberCount: Number(row.member_count ?? 0),
    membersPreview,
    updatedAt: row.updated_at,
  }
}

export function isSharedStorageMissingError(error: unknown): boolean {
  const msg = error instanceof Error
    ? error.message
    : String(error)
  return /no such table:\s*(?:main\.)?shared_(?:user_profiles|lists|list_members|list_invites|tasks|mutations)|no such column:.*(?:group_tags_json|is_admin)/i.test(msg)
}

export function subtractDaysIso(nowIso: string, days: number): string {
  const baseMs = Date.parse(nowIso)
  const effectiveMs = Number.isFinite(baseMs)
    ? baseMs
    : Date.now()
  return new Date(effectiveMs - days * 86_400_000).toISOString()
}

export function parseKnownRevisionList(knownRevision: string | null | undefined): { any: boolean, tags: string[] } {
  if (!knownRevision)
    return { any: false, tags: [] }
  const trimmed = knownRevision.trim()
  if (trimmed === '*')
    return { any: true, tags: [] }
  const tags = trimmed
    .split(',')
    .map(part => part.trim())
    .filter(part => /^\d{1,20}$/.test(part))
  return {
    any: false,
    tags: [
      ...new Set(tags),
    ],
  }
}

export function matchesKnownRevision(revisionStr: string, knownRevision: string | null | undefined): boolean {
  const parsed = parseKnownRevisionList(knownRevision)
  if (parsed.any)
    return true
  return parsed.tags.includes(revisionStr)
}

export function mapPreviewMembers(
  rows: Array<{ list_id: string, uid: string, role: string, display_name: string | null, avatar_url?: string | null }>,
): Map<string, SharedMemberPreview[]> {
  const byList = new Map<string, SharedMemberPreview[]>()
  for (const row of rows) {
    let arr = byList.get(row.list_id)
    if (!arr) {
      arr = []
      byList.set(row.list_id, arr)
    }
    if (arr.length < 5) {
      arr.push({
        uid: row.uid,
        displayName: row.display_name?.trim() || '协作者',
        avatarUrl: row.avatar_url?.trim() || null,
        role: (row.role === 'owner'
          ? 'owner'
          : 'editor') as SharedListRole,
      })
    }
  }
  return byList
}

export interface ExtraSharedProfileRow {
  displayName: string
  avatarUrl: string | null
}

export function buildSnapshotMembers(
  neededUids: Set<string>,
  memberMap: Map<string, RawSharedMemberRow>,
  extraProfiles: Map<string, ExtraSharedProfileRow>,
): SharedMemberView[] {
  const rank = (m: SharedMemberView) => (m.active && m.role === 'owner'
    ? 0
    : m.active
      ? 1
      : 2)

  return [...neededUids]
    .map((candidateUid): SharedMemberView => {
      const m = memberMap.get(candidateUid)
      const active = Boolean(m && m.removed_at === null)
      const extra = extraProfiles.get(candidateUid)
      const displayName = m?.display_name?.trim() || extra?.displayName.trim() || '协作者'
      const avatarUrl = m?.avatar_url?.trim() || extra?.avatarUrl?.trim() || null
      const role: SharedListRole | null = active
        ? (m!.role === 'owner'
            ? 'owner'
            : 'editor')
        : null
      return {
        uid: candidateUid,
        isAdmin: active && Boolean(m?.is_admin),
        displayName,
        avatarUrl,
        role,
        active,
        joinedAt: active
          ? m!.joined_at
          : null,
      }
    })
    .sort((a, b) => {
      const diff = rank(a) - rank(b)
      if (diff !== 0)
        return diff
      if (a.joinedAt && b.joinedAt && a.joinedAt !== b.joinedAt) {
        return a.joinedAt < b.joinedAt
          ? -1
          : 1
      }
      return a.uid.localeCompare(b.uid)
    })
}

export function hasExplicitSharedTags(value: SharedTaskValue): boolean {
  return Object.hasOwn(value, 'tags') && value.tags !== undefined
}

/**
 * Resolve stored shared task value:
 * - explicit `tags: []` clears and omits the key
 * - explicit non-empty `tags` sets the array
 * - omitted `tags` preserves existing non-empty `tags` on update
 */
export function resolveEffectiveSharedTaskValue(
  inputValue: SharedTaskValue,
  prevTags?: unknown,
): SharedTaskValue {
  const copy: SharedTaskValue = { ...inputValue }
  if (hasExplicitSharedTags(inputValue)) {
    if (!inputValue.tags || inputValue.tags.length === 0)
      delete copy.tags
    return copy
  }

  if (Array.isArray(prevTags) && prevTags.length > 0)
    copy.tags = prevTags.filter((item): item is string => typeof item === 'string')
  else
    delete copy.tags
  return copy
}
