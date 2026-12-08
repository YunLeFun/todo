import type {
  EntitlementResolveOptions,
  EntitlementResolver,
  MembershipCheckStatus,
  ResolvedUserEntitlements,
} from './types.js'
import {
  DEFAULT_DOT_FREE_MANUAL_PUSH_COOLDOWN_SECONDS,
  DEFAULT_FREE_MAX_TASKS,
} from './types.js'

const DEFAULT_MEMBERSHIP_CACHE_TTL_MS = 2 * 60 * 1000
const DEFAULT_MEMBERSHIP_CACHE_MAX_ENTRIES = 1024

export interface CreateEntitlementResolverOptions {
  enforceMembership: boolean
  freeMaxTasks?: number
  dotFreeManualPushCooldownSeconds?: number
  resolveMembershipStatus?: (
    uid: string,
    clientId: string,
    options?: EntitlementResolveOptions,
  ) => Promise<MembershipCheckStatus>
  cacheTtlMs?: number
  now?: () => number
}

function buildSelfHostedEntitlements(): ResolvedUserEntitlements {
  return {
    tier: 'self_hosted',
    membershipActive: true,
    membershipStatus: 'not_applicable',
    limits: {
      maxTasks: null,
    },
    features: {
      microsoftManagedSync: true,
      microsoftAttachmentImport: true,
      dotAutoPush: true,
      dotManualPush: true,
      dotManualPushCooldownSeconds: 0,
    },
  }
}

function buildMemberEntitlements(): ResolvedUserEntitlements {
  return {
    tier: 'member',
    membershipActive: true,
    membershipStatus: 'active',
    limits: {
      maxTasks: null,
    },
    features: {
      microsoftManagedSync: true,
      microsoftAttachmentImport: true,
      dotAutoPush: true,
      dotManualPush: true,
      dotManualPushCooldownSeconds: 0,
    },
  }
}

function buildFreeEntitlements(
  status: 'inactive' | 'unavailable',
  freeMaxTasks: number,
  dotCooldownSeconds: number,
): ResolvedUserEntitlements {
  return {
    tier: 'free',
    membershipActive: false,
    membershipStatus: status,
    limits: {
      // Fail-open on the anti-abuse task cap when upstream membership cannot be confirmed.
      maxTasks: status === 'inactive' && freeMaxTasks > 0
        ? freeMaxTasks
        : null,
    },
    features: {
      microsoftManagedSync: false,
      microsoftAttachmentImport: false,
      dotAutoPush: false,
      dotManualPush: true,
      dotManualPushCooldownSeconds: dotCooldownSeconds,
    },
  }
}

/**
 * Create a unified per-user entitlement resolver with short-lived membership caching and explicit unavailable handling.
 */
export function createEntitlementResolver(
  options: CreateEntitlementResolverOptions,
): EntitlementResolver {
  const freeMaxTasks = Math.max(0, Math.floor(options.freeMaxTasks ?? DEFAULT_FREE_MAX_TASKS))
  const dotCooldownSeconds = Math.max(
    0,
    Math.floor(options.dotFreeManualPushCooldownSeconds ?? DEFAULT_DOT_FREE_MANUAL_PUSH_COOLDOWN_SECONDS),
  )
  const cacheTtlMs = Math.max(0, options.cacheTtlMs ?? DEFAULT_MEMBERSHIP_CACHE_TTL_MS)
  const nowFn = options.now ?? (() => Date.now())
  const membershipCache = new Map<string, { active: boolean, updatedAt: number }>()

  function recordMembershipHint(uid: string, membershipActive: boolean | undefined): void {
    if (!uid)
      return
    if (typeof membershipActive !== 'boolean') {
      membershipCache.delete(uid)
      return
    }
    if (!membershipCache.has(uid) && membershipCache.size >= DEFAULT_MEMBERSHIP_CACHE_MAX_ENTRIES) {
      const oldestKey = membershipCache.keys().next().value
      if (oldestKey)
        membershipCache.delete(oldestKey)
    }
    membershipCache.set(uid, {
      active: membershipActive,
      updatedAt: nowFn(),
    })
  }

  function clearMembershipHint(uid: string): void {
    membershipCache.delete(uid)
  }

  async function resolve(
    uid: string,
    clientId: string,
    resolveOptions: EntitlementResolveOptions = {},
  ): Promise<ResolvedUserEntitlements> {
    if (!options.enforceMembership)
      return buildSelfHostedEntitlements()

    const nowMs = nowFn()
    const bypassCache = resolveOptions.bypassCache === true
    if (bypassCache)
      membershipCache.delete(uid)

    if (!bypassCache && cacheTtlMs > 0) {
      const cached = membershipCache.get(uid)
      if (cached && (nowMs - cached.updatedAt) < cacheTtlMs) {
        return cached.active
          ? buildMemberEntitlements()
          : buildFreeEntitlements('inactive', freeMaxTasks, dotCooldownSeconds)
      }
      if (cached)
        membershipCache.delete(uid)
    }

    if (!options.resolveMembershipStatus)
      return buildFreeEntitlements('unavailable', freeMaxTasks, dotCooldownSeconds)

    let status: MembershipCheckStatus
    try {
      status = await options.resolveMembershipStatus(uid, clientId, resolveOptions)
    }
    catch {
      status = 'unavailable'
    }

    if (status === 'not_applicable')
      return buildSelfHostedEntitlements()

    if (status === 'active') {
      recordMembershipHint(uid, true)
      return buildMemberEntitlements()
    }

    if (status === 'inactive') {
      recordMembershipHint(uid, false)
      return buildFreeEntitlements('inactive', freeMaxTasks, dotCooldownSeconds)
    }

    return buildFreeEntitlements('unavailable', freeMaxTasks, dotCooldownSeconds)
  }

  return {
    resolve,
    recordMembershipHint,
    clearMembershipHint,
  }
}
