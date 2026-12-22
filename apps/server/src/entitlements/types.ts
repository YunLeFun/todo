export const DEFAULT_FREE_MAX_TASKS = 2000
export const DEFAULT_DOT_FREE_MANUAL_PUSH_COOLDOWN_SECONDS = 60

export type EntitlementTier = 'self_hosted' | 'member' | 'free'
export type MembershipCheckStatus = 'not_applicable' | 'active' | 'inactive' | 'unavailable'

export interface TodoUsageSummary {
  activeTasks: number
  totalLiveTasks: number
  totalLiveLists: number
}

export interface ResolvedUserEntitlements {
  tier: EntitlementTier
  membershipActive: boolean
  membershipStatus: MembershipCheckStatus
  limits: {
    maxTasks: number | null
  }
  features: {
    microsoftManagedSync: boolean
    microsoftAttachmentImport: boolean
    dotAutoPush: boolean
    dotManualPush: boolean
    dotManualPushCooldownSeconds: number
  }
}

export interface TodoEntitlementsSnapshot extends ResolvedUserEntitlements {
  smartAddPoints?: {
    maxMicroPoints: number
    authorized: boolean
  }
  smartAddImage?: {
    enabled: boolean
    maxImageBytes: number
  }
  usage: TodoUsageSummary
  attachments: {
    enabled: boolean
    maxUploadBytes: number
    maxPerTask: number
    quotaUnavailable?: boolean
    quota: {
      quotaBytes: number
      usedBytes: number
      todoUsedBytes: number
      externalUsedBytes: number
      reservedBytes: number
      availableBytes: number
      isOverQuota: boolean
    } | null
  }
}

export interface EntitlementResolveOptions {
  bypassCache?: boolean
}

export interface EntitlementResolver {
  resolve: (uid: string, clientId: string, options?: EntitlementResolveOptions) => Promise<ResolvedUserEntitlements>
  recordMembershipHint: (uid: string, membershipActive: boolean | undefined) => void
  clearMembershipHint: (uid: string) => void
}
