import type { MembershipAuthorityProtocol } from '@yunlefun/auth/server'
import type { MembershipCheckStatus } from './types.js'
import {
  createMembershipAuthorityClient,
  YLF_MEMBERSHIP_AUTHORITY_CONTRACT,
  YLF_MEMBERSHIP_AUTHORITY_HEADER,
  YLF_STORAGE_MEMBERSHIP_CONTRACT,
  YLF_STORAGE_MEMBERSHIP_HEADER,
} from '@yunlefun/auth/server'

export const MEMBERSHIP_AUTHORITY_CONTRACT = YLF_MEMBERSHIP_AUTHORITY_CONTRACT
export const MEMBERSHIP_AUTHORITY_HEADER = YLF_MEMBERSHIP_AUTHORITY_HEADER
export const STORAGE_MEMBERSHIP_CONTRACT = YLF_STORAGE_MEMBERSHIP_CONTRACT
export const STORAGE_MEMBERSHIP_HEADER = YLF_STORAGE_MEMBERSHIP_HEADER

export type { MembershipAuthorityProtocol }

export interface MembershipAuthorityOptions {
  url: string
  secret: string
  protocol?: MembershipAuthorityProtocol
  expectedAuthority?: string
  fetchImpl?: typeof fetch
  now?: () => number
}

export type StorageMembershipAuthorityOptions = MembershipAuthorityOptions

/**
 * Create an HTTP client for YunLeFun's canonical `membership-authority/v1` and legacy
 * `file-quota-membership/v1` membership authority endpoints via `@yunlefun/auth/server`.
 */
export function createMembershipAuthorityChecker(
  options: MembershipAuthorityOptions,
): (uid: string) => Promise<MembershipCheckStatus> {
  const client = createMembershipAuthorityClient({
    url: options.url,
    secret: options.secret,
    protocol: options.protocol,
    expectedAuthority: options.expectedAuthority,
    cacheTtlMs: 0,
    fetch: options.fetchImpl,
    now: options.now,
  })

  return async (uid: string): Promise<MembershipCheckStatus> => {
    const result = await client.resolve(uid)
    return result.status
  }
}

export const createStorageMembershipAuthorityChecker = createMembershipAuthorityChecker
