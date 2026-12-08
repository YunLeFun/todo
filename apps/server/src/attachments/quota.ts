import {
  DEFAULT_ATTACHMENT_MEMBER_QUOTA_BYTES,
  DEFAULT_ATTACHMENT_USER_QUOTA_BYTES,
} from './types.js'

export interface ResolvedUserQuota {
  quotaBytes: number
  externalUsedBytes: number
  membershipActive: boolean
  source: 'fixed' | 'membership' | 'http'
}

export type AttachmentQuotaResolver = (uid: string, clientId: string) => Promise<ResolvedUserQuota>

export class AttachmentQuotaUnavailableError extends Error {
  constructor(message = '云盘配额服务暂不可用') {
    super(message)
    this.name = 'AttachmentQuotaUnavailableError'
  }
}

export interface CreateAttachmentQuotaResolverOptions {
  userQuotaBytes?: number
  memberQuotaBytes?: number
  quotaUrl?: string
  quotaSecret?: string
  resolveMembershipActive?: (uid: string, clientId: string) => Promise<boolean>
  fetchImpl?: typeof fetch
}

/**
 * Resolve per-user storage limits from either an external HTTP quota endpoint,
 * membership active state (e.g. 100 MiB standard vs 1 GiB member), or fixed quota defaults.
 */
export function createAttachmentQuotaResolver(
  options: CreateAttachmentQuotaResolverOptions = {},
): AttachmentQuotaResolver {
  const userQuotaBytes = Math.max(0, Math.floor(options.userQuotaBytes ?? DEFAULT_ATTACHMENT_USER_QUOTA_BYTES))
  const memberQuotaBytes = Math.max(userQuotaBytes, Math.floor(options.memberQuotaBytes ?? DEFAULT_ATTACHMENT_MEMBER_QUOTA_BYTES))
  const quotaUrl = options.quotaUrl?.trim() || ''
  const quotaSecret = options.quotaSecret?.trim() || ''
  const fetchImpl = options.fetchImpl ?? fetch

  if (Boolean(quotaUrl) !== Boolean(quotaSecret))
    throw new Error('TODO_ATTACHMENT_QUOTA_URL and TODO_ATTACHMENT_QUOTA_SECRET must be configured together')

  if (quotaUrl && quotaSecret) {
    return async (uid, clientId) => {
      let response: Response
      try {
        response = await fetchImpl(quotaUrl, {
          method: 'POST',
          redirect: 'error',
          signal: AbortSignal.timeout(5000),
          headers: {
            'Authorization': `Bearer ${quotaSecret}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ uid, clientId }),
        })
      }
      catch {
        throw new AttachmentQuotaUnavailableError()
      }
      if (!response.ok)
        throw new AttachmentQuotaUnavailableError()

      const data = await response.json().catch(() => null) as {
        uid?: unknown
        quotaBytes?: unknown
        externalUsedBytes?: unknown
        membershipActive?: unknown
      } | null
      if (!data || (data.uid !== undefined && data.uid !== uid))
        throw new AttachmentQuotaUnavailableError()

      if (typeof data.quotaBytes !== 'number' || !Number.isSafeInteger(data.quotaBytes) || data.quotaBytes < 0)
        throw new AttachmentQuotaUnavailableError()

      if (
        typeof data.externalUsedBytes !== 'number'
        || !Number.isSafeInteger(data.externalUsedBytes)
        || data.externalUsedBytes < 0
      ) {
        throw new AttachmentQuotaUnavailableError()
      }

      const membershipActive = data.membershipActive === true

      return {
        quotaBytes: data.quotaBytes,
        externalUsedBytes: data.externalUsedBytes,
        membershipActive,
        source: 'http',
      }
    }
  }

  if (options.resolveMembershipActive) {
    const checkMembership = options.resolveMembershipActive
    return async (uid, clientId) => {
      let membershipActive: boolean
      try {
        membershipActive = await checkMembership(uid, clientId)
      }
      catch {
        throw new AttachmentQuotaUnavailableError()
      }
      return {
        quotaBytes: membershipActive ? memberQuotaBytes : userQuotaBytes,
        externalUsedBytes: 0,
        membershipActive,
        source: 'membership',
      }
    }
  }

  return async () => ({
    quotaBytes: userQuotaBytes,
    externalUsedBytes: 0,
    membershipActive: false,
    source: 'fixed',
  })
}
