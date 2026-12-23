import type { TodoRecord } from '../todo/types.js'

export const MAX_ATTACHMENT_UPLOAD_BYTES = 10 * 1024 * 1024
export const MAX_ATTACHMENTS_PER_TASK = 20
export const MAX_ATTACHMENT_IMAGE_DIMENSION = 16_384
export const ATTACHMENT_RESERVATION_TTL_MS = 15 * 60 * 1000
export const DEFAULT_ATTACHMENT_USER_QUOTA_BYTES = 100 * 1024 * 1024
export const DEFAULT_ATTACHMENT_MEMBER_QUOTA_BYTES = 1024 * 1024 * 1024

export const ALLOWED_ATTACHMENT_CONTENT_TYPES: Readonly<Record<string, string>> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/heic': 'heic',
  'image/gif': 'gif',
}

export type StoredAttachmentStatus = 'reserved' | 'committed' | 'deleted' | 'expired'

export interface TodoCloudAttachmentMeta {
  id: string
  name: string
  contentType: string
  size: number
  sha256: string
  width?: number
  height?: number
  createdAt?: string
}

export interface StoredAttachmentRecord {
  uid: string
  id: string
  taskId: string
  mutationId: string
  status: StoredAttachmentStatus
  name: string
  contentType: string
  sizeBytes: number
  sha256: string
  width: number | null
  height: number | null
  objectKey: string
  stagingKey: string | null
  reservationExpiresAt: string | null
  createdAt: string
  committedAt: string | null
  deletedAt: string | null
  cosDeletedAt: string | null
  updatedAt: string
  taskDeleted?: boolean
}

export interface AttachmentUsageSummary {
  usedBytes: number
  reservedBytes: number
}

export interface AttachmentQuotaSnapshot {
  quotaBytes: number
  usedBytes: number
  reservedBytes: number
  availableBytes: number
  isOverQuota: boolean
  membershipActive: boolean
}

export interface PendingCosDeleteItem {
  id: string
  objectKey: string
  stagingKey: string | null
}

export interface ReserveAttachmentInput {
  id: string
  taskId: string
  mutationId: string
  name: string
  contentType: string
  sizeBytes: number
  sha256: string
  width: number | null
  height: number | null
  objectKey: string
  stagingKey: string | null
  reservationExpiresAt: string
}

export type ReserveAttachmentResult
  = | { status: 'reserved', attachment: StoredAttachmentRecord, deduped: boolean }
    | {
      status: 'conflict'
      error:
        | 'task_not_found'
        | 'attachment_limit_exceeded'
        | 'quota_exceeded'
        | 'mutation_reused'
        | 'already_committed'
        | 'reservation_expired'
    }

export type CommitAttachmentResult
  = | { status: 'ok', attachment: TodoCloudAttachmentMeta, record: TodoRecord, deduped: boolean }
    | {
      status: 'conflict'
      error:
        | 'not_found'
        | 'task_not_found'
        | 'attachment_limit_exceeded'
        | 'mutation_reused'
        | 'reservation_expired'
        | 'payload_too_large'
    }

export type DeleteAttachmentResult
  = | {
    status: 'ok'
    record: TodoRecord
    deletedObjectKey: string | null
    deletedStagingKey?: string | null
  }
  | { status: 'conflict', error: 'not_found' | 'task_not_found' | 'payload_too_large' }

export interface TodoAttachmentStore {
  getAttachmentUsage: (uid: string, nowIso?: string) => Promise<AttachmentUsageSummary>
  reserveAttachment: (
    uid: string,
    input: ReserveAttachmentInput,
    quotaLimitBytes: number,
    nowIso?: string,
  ) => Promise<ReserveAttachmentResult>
  getAttachment: (uid: string, attachmentId: string) => Promise<StoredAttachmentRecord | null>
  commitAttachment: (
    uid: string,
    taskId: string,
    attachmentId: string,
    mutationId: string,
    nowIso?: string,
    verifiedDims?: { width: number, height: number },
    options?: { preserveTaskUpdatedAt?: boolean },
  ) => Promise<CommitAttachmentResult>
  deleteAttachment: (
    uid: string,
    taskId: string,
    attachmentId: string,
    nowIso?: string,
  ) => Promise<DeleteAttachmentResult>
  releaseReservedAttachment?: (
    uid: string,
    taskId: string,
    attachmentId: string,
    mutationId: string,
    nowIso?: string,
  ) => Promise<{ released: boolean, objectKey: string | null }>
  markTaskAttachmentsDeleted: (uid: string, taskId: string, nowIso?: string) => Promise<PendingCosDeleteItem[]>
  listPendingCosDeletes?: (uid: string, limit?: number, nowIso?: string) => Promise<PendingCosDeleteItem[]>
  markAttachmentCosDeleted?: (uid: string, attachmentId: string, nowIso?: string) => Promise<void>
}

const ATTACHMENT_ID_RE = /^[\w.-]{8,128}$/
const SHA256_HEX_RE = /^[a-f0-9]{64}$/
const HEIC_BRANDS = new Set([
  'heic',
  'heix',
  'hevc',
  'hevx',
  'mif1',
  'msf1',
])

export function normalizeAttachmentContentType(raw: unknown): string | null {
  if (typeof raw !== 'string')
    return null
  const clean = raw.split(';')[0]?.trim().toLowerCase() ?? ''
  return Object.hasOwn(ALLOWED_ATTACHMENT_CONTENT_TYPES, clean)
    ? clean
    : null
}

export function extensionForAttachmentContentType(contentType: string): string | null {
  return Object.hasOwn(ALLOWED_ATTACHMENT_CONTENT_TYPES, contentType)
    ? ALLOWED_ATTACHMENT_CONTENT_TYPES[contentType]
    : null
}

/**
 * Inspect image file magic bytes to confirm actual MIME format instead of trusting client declarations.
 */
export function detectImageContentType(bytes: Uint8Array): string | null {
  if (bytes.byteLength >= 8
    && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4E && bytes[3] === 0x47
    && bytes[4] === 0x0D && bytes[5] === 0x0A && bytes[6] === 0x1A && bytes[7] === 0x0A) {
    return 'image/png'
  }
  if (bytes.byteLength >= 3 && bytes[0] === 0xFF && bytes[1] === 0xD8 && bytes[2] === 0xFF)
    return 'image/jpeg'
  if (bytes.byteLength >= 6
    && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38
    && (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61) {
    return 'image/gif'
  }
  if (bytes.byteLength >= 12
    && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
    && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) {
    return 'image/webp'
  }
  if (bytes.byteLength >= 12
    && bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70) {
    const brand = String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11]).toLowerCase()
    if (HEIC_BRANDS.has(brand))
      return 'image/heic'
  }
  return null
}

function readUint16BE(bytes: Uint8Array, offset: number): number {
  return (bytes[offset] << 8) | bytes[offset + 1]
}

function readUint16LE(bytes: Uint8Array, offset: number): number {
  return bytes[offset] | (bytes[offset + 1] << 8)
}

function readUint32BE(bytes: Uint8Array, offset: number): number {
  return ((bytes[offset] * 0x1000000) + ((bytes[offset + 1] << 16) | (bytes[offset + 2] << 8) | bytes[offset + 3])) >>> 0
}

/**
 * Extract pixel dimensions from PNG, GIF, WebP, or JPEG headers when present.
 */
export function detectImageDimensions(bytes: Uint8Array, contentType: string): { width: number, height: number } | null {
  if (contentType === 'image/png' && bytes.byteLength >= 33) {
    // Full IHDR chunk (length 13, "IHDR", 13-byte IHDR body including depth/color/compression/filter/interlace, 4-byte CRC)
    if (
      bytes[8] !== 0x00 || bytes[9] !== 0x00 || bytes[10] !== 0x00 || bytes[11] !== 0x0D
      || bytes[12] !== 0x49 || bytes[13] !== 0x48 || bytes[14] !== 0x44 || bytes[15] !== 0x52
    ) {
      return null
    }
    const width = readUint32BE(bytes, 16)
    const height = readUint32BE(bytes, 20)
    const bitDepth = bytes[24]
    const colorType = bytes[25]
    const compression = bytes[26]
    const filter = bytes[27]
    const interlace = bytes[28]
    const validDepths = [1, 2, 4, 8, 16]
    const validColors = [0, 2, 3, 4, 6]
    if (
      width <= 0 || height <= 0
      || !validDepths.includes(bitDepth)
      || !validColors.includes(colorType)
      || compression !== 0
      || filter !== 0
      || (interlace !== 0 && interlace !== 1)
    ) {
      return null
    }
    return { width, height }
  }
  if (contentType === 'image/gif' && bytes.byteLength >= 10) {
    const width = readUint16LE(bytes, 6)
    const height = readUint16LE(bytes, 8)
    return width > 0 && height > 0
      ? { width, height }
      : null
  }
  if (contentType === 'image/webp' && bytes.byteLength >= 30) {
    const tag = String.fromCharCode(bytes[12], bytes[13], bytes[14], bytes[15])
    if (tag === 'VP8 ' && bytes.byteLength >= 30) {
      const width = readUint16LE(bytes, 26) & 0x3FFF
      const height = readUint16LE(bytes, 28) & 0x3FFF
      return width > 0 && height > 0
        ? { width, height }
        : null
    }
    if (tag === 'VP8L' && bytes.byteLength >= 25) {
      const b0 = bytes[21]
      const b1 = bytes[22]
      const b2 = bytes[23]
      const b3 = bytes[24]
      const width = 1 + (b0 | ((b1 & 0x3F) << 8))
      const height = 1 + (((b1 & 0xC0) >> 6) | (b2 << 2) | ((b3 & 0x0F) << 10))
      return width > 0 && height > 0
        ? { width, height }
        : null
    }
    if (tag === 'VP8X' && bytes.byteLength >= 30) {
      const width = 1 + (bytes[24] | (bytes[25] << 8) | (bytes[26] << 16))
      const height = 1 + (bytes[27] | (bytes[28] << 8) | (bytes[29] << 16))
      return width > 0 && height > 0
        ? { width, height }
        : null
    }
  }
  if (contentType === 'image/jpeg' && bytes.byteLength >= 4) {
    let offset = 2
    while (offset + 4 < bytes.byteLength) {
      if (bytes[offset] !== 0xFF)
        break
      while (offset < bytes.byteLength && bytes[offset] === 0xFF)
        offset += 1
      if (offset >= bytes.byteLength)
        break
      const marker = bytes[offset]
      offset += 1
      if (marker === 0xD8 || marker === 0xD9 || marker === 0x00 || (marker >= 0xD0 && marker <= 0xD7))
        continue
      if (offset + 2 > bytes.byteLength)
        break
      const segLen = readUint16BE(bytes, offset)
      if (segLen < 2 || offset + segLen > bytes.byteLength)
        break
      const isSof = (marker >= 0xC0 && marker <= 0xCF) && marker !== 0xC4 && marker !== 0xC8 && marker !== 0xCC
      if (isSof && segLen >= 7) {
        const height = readUint16BE(bytes, offset + 3)
        const width = readUint16BE(bytes, offset + 5)
        return width > 0 && height > 0
          ? { width, height }
          : null
      }
      offset += segLen
    }
  }
  if (contentType === 'image/heic' && bytes.byteLength >= 12) {
    return detectIsomIspeDimensions(bytes, 0, bytes.byteLength, 0)
  }
  return null
}

function detectIsomIspeDimensions(
  bytes: Uint8Array,
  start: number,
  end: number,
  depth: number,
): { width: number, height: number } | null {
  if (depth > 6)
    return null
  let offset = start
  while (offset + 8 <= end) {
    const rawSize = readUint32BE(bytes, offset)
    const boxType = String.fromCharCode(
      bytes[offset + 4],
      bytes[offset + 5],
      bytes[offset + 6],
      bytes[offset + 7],
    )
    let headerSize = 8
    let boxSize = rawSize
    if (rawSize === 1) {
      if (offset + 16 > end)
        break
      const hi = readUint32BE(bytes, offset + 8)
      const lo = readUint32BE(bytes, offset + 12)
      if (hi > 0)
        break
      boxSize = lo
      headerSize = 16
    }
    else if (rawSize === 0) {
      boxSize = end - offset
    }
    if (boxSize < headerSize || offset + boxSize > end)
      break
    const payloadStart = offset + headerSize
    const boxEnd = offset + boxSize
    if (boxType === 'meta' && payloadStart + 4 <= boxEnd) {
      const metaResolved = resolveHeicMetaDimensions(bytes, payloadStart + 4, boxEnd)
      if (metaResolved)
        return metaResolved
    }
    offset = boxEnd
  }
  return null
}

function readIsoBoxHeader(bytes: Uint8Array, offset: number, end: number): {
  type: string
  payloadStart: number
  boxEnd: number
} | null {
  if (offset + 8 > end)
    return null
  const rawSize = readUint32BE(bytes, offset)
  const type = String.fromCharCode(bytes[offset + 4], bytes[offset + 5], bytes[offset + 6], bytes[offset + 7])
  let headerSize = 8
  let boxSize = rawSize
  if (rawSize === 1) {
    if (offset + 16 > end)
      return null
    const hi = readUint32BE(bytes, offset + 8)
    const lo = readUint32BE(bytes, offset + 12)
    if (hi > 0)
      return null
    boxSize = lo
    headerSize = 16
  }
  else if (rawSize === 0) {
    boxSize = end - offset
  }
  if (boxSize < headerSize || offset + boxSize > end)
    return null
  return {
    type,
    payloadStart: offset + headerSize,
    boxEnd: offset + boxSize,
  }
}

function resolveHeicMetaDimensions(
  bytes: Uint8Array,
  start: number,
  end: number,
): { width: number, height: number } | null {
  let primaryItemId: number | null = null
  const ipcoIspeByIndex = new Map<number, { width: number, height: number }>()
  let firstIspe: { width: number, height: number } | null = null
  const itemProperties = new Map<number, number[]>()

  let offset = start
  while (offset + 8 <= end) {
    const box = readIsoBoxHeader(bytes, offset, end)
    if (!box)
      break
    const { type, payloadStart, boxEnd } = box
    if (type === 'pitm' && boxEnd - payloadStart >= 6) {
      const version = bytes[payloadStart]
      primaryItemId = version === 0
        ? readUint16BE(bytes, payloadStart + 4)
        : (boxEnd - payloadStart >= 8
            ? readUint32BE(bytes, payloadStart + 4)
            : null)
    }
    else if (type === 'iprp') {
      let innerOffset = payloadStart
      while (innerOffset + 8 <= boxEnd) {
        const inner = readIsoBoxHeader(bytes, innerOffset, boxEnd)
        if (!inner)
          break
        if (inner.type === 'ipco') {
          let propIdx = 1
          let propOffset = inner.payloadStart
          while (propOffset + 8 <= inner.boxEnd) {
            const prop = readIsoBoxHeader(bytes, propOffset, inner.boxEnd)
            if (!prop)
              break
            if (prop.type === 'ispe' && prop.boxEnd - prop.payloadStart >= 12) {
              const width = readUint32BE(bytes, prop.payloadStart + 4)
              const height = readUint32BE(bytes, prop.payloadStart + 8)
              if (width > 0 && height > 0) {
                const dims = { width, height }
                ipcoIspeByIndex.set(propIdx, dims)
                if (!firstIspe)
                  firstIspe = dims
              }
            }
            propIdx += 1
            propOffset = prop.boxEnd
          }
        }
        else if (inner.type === 'ipma' && inner.boxEnd - inner.payloadStart >= 8) {
          const version = bytes[inner.payloadStart]
          const flags = (bytes[inner.payloadStart + 1] << 16)
            | (bytes[inner.payloadStart + 2] << 8)
            | bytes[inner.payloadStart + 3]
          const entryCount = readUint32BE(bytes, inner.payloadStart + 4)
          let p = inner.payloadStart + 8
          for (let e = 0; e < entryCount && p < inner.boxEnd; e += 1) {
            let itemId: number
            if (version < 1) {
              if (p + 2 > inner.boxEnd)
                break
              itemId = readUint16BE(bytes, p)
              p += 2
            }
            else {
              if (p + 4 > inner.boxEnd)
                break
              itemId = readUint32BE(bytes, p)
              p += 4
            }
            if (p + 1 > inner.boxEnd)
              break
            const assocCount = bytes[p]
            p += 1
            const indices: number[] = []
            const twoByteAssoc = (flags & 1) !== 0
            for (let a = 0; a < assocCount; a += 1) {
              if (twoByteAssoc) {
                if (p + 2 > inner.boxEnd)
                  break
                const raw = readUint16BE(bytes, p)
                indices.push(raw & 0x7FFF)
                p += 2
              }
              else {
                if (p + 1 > inner.boxEnd)
                  break
                indices.push(bytes[p] & 0x7F)
                p += 1
              }
            }
            itemProperties.set(itemId, indices)
          }
        }
        innerOffset = inner.boxEnd
      }
    }
    offset = boxEnd
  }

  if (primaryItemId !== null) {
    const primaryProps = itemProperties.get(primaryItemId)
    if (primaryProps) {
      for (const propIdx of primaryProps) {
        const dims = ipcoIspeByIndex.get(propIdx)
        if (dims)
          return dims
      }
    }
  }
  return primaryItemId === null && itemProperties.size === 0
    ? firstIspe
    : null
}

export function isValidAttachmentId(value: unknown): value is string {
  if (typeof value !== 'string')
    return false
  const trimmed = value.trim()
  if (!trimmed || trimmed === '.' || trimmed === '..')
    return false
  return ATTACHMENT_ID_RE.test(trimmed)
}

export function isValidSha256Hex(value: unknown): value is string {
  if (typeof value !== 'string')
    return false
  return SHA256_HEX_RE.test(value.trim().toLowerCase())
}

export function sanitizeAttachmentFilename(raw: unknown, contentType: string): string {
  const ext = extensionForAttachmentContentType(contentType) ?? 'png'
  const text = typeof raw === 'string'
    ? raw
        .replace(/\\/g, '/')
        .split('/')
        .pop()
        ?.trim()
    : ''
  const withoutControls = text
    ? Array.from(text).filter(ch => ch.charCodeAt(0) >= 32 && ch.charCodeAt(0) !== 127).join('')
    : ''
  const clean = withoutControls
    .replace(/[\\/:*?"<>|]+/g, '_')
    .trim()
  if (!clean || clean === '.' || clean === '..')
    return `attachment.${ext}`
  return clean.slice(0, 160)
}
