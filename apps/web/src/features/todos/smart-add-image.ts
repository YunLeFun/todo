export const MAX_SOURCE_IMAGE_BYTES = 20 * 1024 * 1024
export const CLIENT_MAX_IMAGE_BYTES = 1_048_576
export const MIN_SERVER_IMAGE_BYTES = 65_536
export const MAX_SOURCE_DIMENSION = 12_000
export const MAX_SOURCE_PIXELS = 64_000_000
export const TARGET_MAX_EDGE = 1536

const IMAGE_EXTENSION_RE = /\.(?:jpe?g|png|webp|gif|bmp|heic|heif|avif)$/i

export interface PreparedSmartAddImage {
  dataUrl: string
  previewUrl: string
  name: string
  width: number
  height: number
  sizeBytes: number
}

interface DecodedRasterSource {
  source: CanvasImageSource
  width: number
  height: number
  release: () => void
}

interface ResizeAttempt {
  maxEdge: number
  qualities: readonly number[]
}

const ATTEMPT_LADDER: readonly ResizeAttempt[] = [
  {
    maxEdge: TARGET_MAX_EDGE,
    qualities: [0.85, 0.72, 0.58],
  },
  {
    maxEdge: 1024,
    qualities: [0.7],
  },
  {
    maxEdge: 768,
    qualities: [0.6],
  },
]

export function resolveEffectiveImageLimit(serverMaxBytes?: number): number {
  if (typeof serverMaxBytes === 'number' && Number.isSafeInteger(serverMaxBytes) && serverMaxBytes >= MIN_SERVER_IMAGE_BYTES)
    return Math.min(CLIENT_MAX_IMAGE_BYTES, serverMaxBytes)
  return CLIENT_MAX_IMAGE_BYTES
}

export function extractImageFileFromTransfer(
  items?: DataTransferItemList | null,
  files?: FileList | null,
): File | null {
  if (items) {
    for (let i = 0; i < items.length; i++) {
      const item = items[i]
      if (item?.kind !== 'file')
        continue
      const file = item.getAsFile()
      if (file && isLikelyImageFile(file, item.type))
        return file
    }
  }
  if (files) {
    for (let i = 0; i < files.length; i++) {
      const file = files[i]
      if (file && isLikelyImageFile(file, file.type))
        return file
    }
  }
  return null
}

function isLikelyImageFile(file: File, declaredType?: string): boolean {
  const mime = (declaredType || file.type || '').toLowerCase()
  if (mime.startsWith('image/'))
    return true
  return Boolean(file.name && IMAGE_EXTENSION_RE.test(file.name))
}

async function decodeImageSource(blob: Blob): Promise<DecodedRasterSource> {
  if (typeof createImageBitmap === 'function') {
    try {
      const bitmap = await createImageBitmap(blob, { imageOrientation: 'from-image' })
      return {
        source: bitmap,
        width: bitmap.width,
        height: bitmap.height,
        release: () => bitmap.close(),
      }
    }
    catch {
      // Fall back to HTMLImageElement for formats/environments where createImageBitmap rejects options.
    }
  }

  const objectUrl = URL.createObjectURL(blob)
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const element = new Image()
      element.onload = () => resolve(element)
      element.onerror = () => reject(new Error('无法解码所选图片，请更换为常见的 JPG、PNG 或 WebP 格式'))
      element.src = objectUrl
    })
    return {
      source: img,
      width: img.naturalWidth || img.width,
      height: img.naturalHeight || img.height,
      release: () => URL.revokeObjectURL(objectUrl),
    }
  }
  catch (error) {
    URL.revokeObjectURL(objectUrl)
    throw error
  }
}

async function encodeCanvasToJpeg(
  canvas: HTMLCanvasElement,
  quality: number,
): Promise<{ blob: Blob, bytes: Uint8Array }> {
  const blob = await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(
      result => (result
        ? resolve(result)
        : reject(new Error('图片编码失败，请重试'))),
      'image/jpeg',
      quality,
    )
  })
  const buffer = await blob.arrayBuffer()
  return {
    blob,
    bytes: new Uint8Array(buffer),
  }
}

function uint8ArrayToBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000
  const chunks: string[] = []
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, Math.min(i + chunkSize, bytes.length))
    chunks.push(String.fromCharCode(...slice))
  }
  return btoa(chunks.join(''))
}

function computeTargetDimensions(width: number, height: number, maxEdge: number): { width: number, height: number } {
  const longest = Math.max(width, height)
  if (longest <= maxEdge)
    return { width, height }
  const scale = maxEdge / longest
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  }
}

export async function compressImageForSmartAdd(
  file: Blob,
  options: { maxBytes?: number, filename?: string } = {},
): Promise<PreparedSmartAddImage> {
  if (!file || file.size <= 0)
    throw new Error('所选图片为空，请重新选择')
  if (file.size > MAX_SOURCE_IMAGE_BYTES)
    throw new Error('原图大小不能超过 20 MB')
  if (file instanceof File && !isLikelyImageFile(file))
    throw new Error('仅支持图片文件（JPG / PNG / WebP 等）')
  if (!(file instanceof File) && file.type && !file.type.toLowerCase().startsWith('image/'))
    throw new Error('仅支持图片文件（JPG / PNG / WebP 等）')

  const effectiveMaxBytes = resolveEffectiveImageLimit(options.maxBytes)
  const preferredMaxBytes = Math.floor(effectiveMaxBytes * 0.9)
  const decoded = await decodeImageSource(file)

  const canvas = document.createElement('canvas')
  try {
    const { width: srcWidth, height: srcHeight } = decoded
    if (!Number.isFinite(srcWidth) || !Number.isFinite(srcHeight) || srcWidth < 1 || srcHeight < 1)
      throw new Error('图片尺寸无效')
    if (srcWidth > MAX_SOURCE_DIMENSION || srcHeight > MAX_SOURCE_DIMENSION || srcWidth * srcHeight > MAX_SOURCE_PIXELS)
      throw new Error('图片分辨率过高，请裁切后再试')

    const ctx = canvas.getContext('2d')
    if (!ctx)
      throw new Error('当前浏览器不支持图片处理')

    let bestCandidate: { blob: Blob, bytes: Uint8Array, width: number, height: number } | null = null

    for (const step of ATTEMPT_LADDER) {
      const target = computeTargetDimensions(srcWidth, srcHeight, step.maxEdge)
      canvas.width = target.width
      canvas.height = target.height
      // Flatten transparent PNG/WebP alpha channels onto solid white before JPEG encoding.
      ctx.fillStyle = '#FFFFFF'
      ctx.fillRect(0, 0, target.width, target.height)
      ctx.drawImage(decoded.source, 0, 0, target.width, target.height)

      for (const quality of step.qualities) {
        const encoded = await encodeCanvasToJpeg(canvas, quality)
        if (!bestCandidate || encoded.bytes.byteLength < bestCandidate.bytes.byteLength) {
          bestCandidate = {
            blob: encoded.blob,
            bytes: encoded.bytes,
            width: target.width,
            height: target.height,
          }
        }
        if (encoded.bytes.byteLength <= preferredMaxBytes) {
          return finalizePreparedImage(bestCandidate, options.filename ?? (file instanceof File
            ? file.name
            : 'image.jpg'))
        }
      }
    }

    if (bestCandidate && bestCandidate.bytes.byteLength <= effectiveMaxBytes) {
      return finalizePreparedImage(bestCandidate, options.filename ?? (file instanceof File
        ? file.name
        : 'image.jpg'))
    }

    throw new Error('图片压缩后仍超出上传限制，请裁剪或更换较小的图片')
  }
  finally {
    decoded.release()
    canvas.width = 0
    canvas.height = 0
  }
}

function finalizePreparedImage(
  candidate: { blob: Blob, bytes: Uint8Array, width: number, height: number },
  name: string,
): PreparedSmartAddImage {
  const dataUrl = `data:image/jpeg;base64,${uint8ArrayToBase64(candidate.bytes)}`
  const previewUrl = typeof URL.createObjectURL === 'function'
    ? URL.createObjectURL(candidate.blob)
    : dataUrl
  return {
    dataUrl,
    previewUrl,
    name: name || 'image.jpg',
    width: candidate.width,
    height: candidate.height,
    sizeBytes: candidate.bytes.byteLength,
  }
}
