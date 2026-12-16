const TEMPLATE_MISMATCH = 'Compaction summary did not match the required template'
const SAFE_IDENTIFIER = /^[A-Za-z0-9._:@/-]{1,160}$/

function asRecord(value) {
  return typeof value === 'object' && value !== null ? value : undefined
}

function safeIdentifier(value) {
  return typeof value === 'string' && SAFE_IDENTIFIER.test(value) ? value : undefined
}

function safeInteger(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

/**
 * Reduces an OpenCode compaction message to operational metadata only.
 * Prompt text, summary text, recent-context text, identifiers, timestamps, and
 * raw error messages are deliberately excluded from the returned object.
 */
export function classifyCompactionMessage(message) {
  const source = asRecord(message)
  if (source?.type !== 'compaction') return undefined

  const status = source.status
  if (status !== 'running' && status !== 'completed' && status !== 'failed') return undefined

  const result = {
    status,
    reason: source.reason === 'auto' || source.reason === 'manual' ? source.reason : undefined,
    hasRequiredSections: status === 'completed' ? true : undefined
  }

  const model = asRecord(source.model)
  const providerID = safeIdentifier(model?.providerID)
  const modelID = safeIdentifier(model?.id)
  if (providerID !== undefined || modelID !== undefined) {
    result.model = {
      ...(providerID === undefined ? {} : { providerID }),
      ...(modelID === undefined ? {} : { id: modelID })
    }
  }

  const tokens = asRecord(source.tokens)
  const tokenMetadata = Object.fromEntries(
    ['input', 'output', 'reasoning', 'cache']
      .map((key) => [key, safeInteger(tokens?.[key])])
      .filter(([, value]) => value !== undefined)
  )
  if (Object.keys(tokenMetadata).length > 0) result.tokens = tokenMetadata

  if (status === 'failed') {
    const error = asRecord(source.error)
    const errorType = safeIdentifier(error?.type)
    const errorStatus = safeInteger(error?.status)
    result.error = {
      ...(errorType === undefined ? {} : { type: errorType }),
      ...(errorStatus === undefined ? {} : { status: errorStatus })
    }
    result.templateMismatch = typeof error?.message === 'string' && error.message.includes(TEMPLATE_MISMATCH)
  }

  return result
}
