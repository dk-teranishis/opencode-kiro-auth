interface UnifiedImage {
  mediaType: string
  data: string
}

const MAX_KIRO_IMAGES = 4
const MAX_KIRO_IMAGE_BYTES = 3_750_000
const IMAGE_FORMATS = new Set(['gif', 'jpeg', 'png', 'webp'])

export interface KiroImage {
  format: string
  source: { bytes: Uint8Array }
}

export function parseAttachmentDataUrl(url: unknown): UnifiedImage | undefined {
  if (typeof url !== 'string') return
  const match = /^data:([^;,]*)(?:;[^,]*)?;base64,/i.exec(url)
  if (match && match[0].length < url.length) {
    return { mediaType: match[1]!.toLowerCase(), data: url.slice(match[0].length) }
  }
}

export function decodeAttachment(data: string): Uint8Array | undefined {
  try {
    return Uint8Array.from(atob(data), (char) => char.charCodeAt(0))
  } catch {
    return undefined
  }
}

function imageFormat(bytes: Uint8Array): string | undefined {
  const starts = (...signature: number[]) => signature.every((byte, index) => bytes[index] === byte)
  if (starts(0x89, 0x50, 0x4e, 0x47)) return 'png'
  if (starts(0xff, 0xd8, 0xff)) return 'jpeg'
  if (starts(0x47, 0x49, 0x46)) return 'gif'
  if (
    starts(0x52, 0x49, 0x46, 0x46) &&
    [0x57, 0x45, 0x42, 0x50].every((b, i) => bytes[i + 8] === b)
  ) {
    return 'webp'
  }
}

export function extractAllImages(content: any): UnifiedImage[] {
  if (!Array.isArray(content)) return []
  return content.flatMap((part) => {
    if (
      part?.type === 'image' &&
      part.source?.type === 'base64' &&
      typeof part.source.data === 'string'
    ) {
      return [{ mediaType: part.source.media_type ?? 'image/jpeg', data: part.source.data }]
    }
    if (part?.type === 'image_url') {
      const parsed = parseAttachmentDataUrl(part.image_url?.url)
      if (parsed) return [parsed]
    }
    return []
  })
}

export function convertImagesToKiroFormat(input: UnifiedImage[]): {
  images: KiroImage[]
  omitted: number
} {
  const images: KiroImage[] = []
  let totalBytes = 0
  for (const image of input) {
    if (images.length >= MAX_KIRO_IMAGES) break
    const bytes = decodeAttachment(image.data)
    if (!bytes?.length || totalBytes + bytes.length > MAX_KIRO_IMAGE_BYTES) continue
    const declared = /^image\/([^;\s]+)/i.exec(image.mediaType)?.[1]?.toLowerCase()
    const format = imageFormat(bytes) ?? (declared === 'jpg' ? 'jpeg' : declared)
    if (!format || !IMAGE_FORMATS.has(format)) continue
    images.push({ format, source: { bytes } })
    totalBytes += bytes.length
  }
  return { images, omitted: input.length - images.length }
}

export function extractTextFromParts(parts: any[]): string {
  return parts
    .map((part) => (part?.type === 'text' && typeof part.text === 'string' ? part.text : ''))
    .join('')
}
