import {
  convertImagesToKiroFormat,
  decodeAttachment,
  extractAllImages,
  parseAttachmentDataUrl,
  type KiroImage
} from './image-handler.js'

const FORMATS: Record<string, string> = {
  'application/pdf': 'pdf',
  'text/csv': 'csv',
  'application/msword': 'doc',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'text/html': 'html',
  'text/markdown': 'md',
  'text/x-markdown': 'md',
  'text/plain': 'txt',
  'application/vnd.ms-excel': 'xls',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx'
}

export interface KiroDocument {
  name: string
  format: string
  source: { bytes: Uint8Array }
}

export function attachParts(
  message: { content: string; images?: KiroImage[]; documents?: KiroDocument[] },
  parts: any[]
): void {
  const images = convertImagesToKiroFormat(extractAllImages(parts))
  const documents = convertDocuments(parts)
  if (images.images.length) message.images = images.images
  if (documents.documents.length) message.documents = documents.documents
  if (images.omitted)
    message.content += `\n\n[${images.omitted} image(s) omitted due to API limits]`
  if (documents.omitted)
    message.content += `\n\n[${documents.omitted} document(s) omitted due to API limits]`
}

export function convertDocuments(parts: any[]): { documents: KiroDocument[]; omitted: number } {
  const documents: KiroDocument[] = []
  const names = new Set<string>()
  let omitted = 0
  for (const part of parts) {
    if (part?.type !== 'file' && part?.type !== 'document') continue
    const file = part.type === 'file'
    const data = file
      ? parseAttachmentDataUrl(part.file?.file_data ?? part.url)
      : part.source?.type === 'base64'
        ? { mediaType: part.source.media_type, data: part.source.data }
        : undefined
    const mime = part.mime || data?.mediaType
    const format =
      typeof mime === 'string' ? FORMATS[mime.split(';', 1)[0]!.trim().toLowerCase()] : undefined
    const bytes =
      format && documents.length < 5 && typeof data?.data === 'string'
        ? decodeAttachment(data.data)
        : undefined
    if (!format || !bytes?.length) {
      omitted++
      continue
    }
    const filename = part.file?.filename ?? part.filename ?? part.title ?? part.name
    const base =
      (typeof filename === 'string' ? filename : '')
        .replace(/\.[^.]+$/, '')
        .replace(/[^a-zA-Z0-9\-_()[\]]+/g, ' ')
        .trim()
        .slice(0, 190)
        .trimEnd() || 'document'
    let name = base
    for (let n = 2; names.has(name.toLowerCase()); n++) name = `${base} (${n})`
    names.add(name.toLowerCase())
    documents.push({ name, format, source: { bytes } })
  }
  return { documents, omitted }
}
