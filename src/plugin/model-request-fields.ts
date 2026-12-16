import type { Effort } from './config/schema.js'
import type { RequestFieldsProfile } from './request-fields-profile.js'

export interface ModelRequestFields {
  output_config?: { effort: Effort }
  reasoning?: { effort: Effort | 'none' }
  thinking?: { type: 'disabled' }
  max_tokens?: number
}

export function buildModelRequestFields(
  profile: RequestFieldsProfile,
  effort?: Effort,
  thinkingDisabled = false,
  maxTokens?: unknown
): ModelRequestFields | undefined {
  if (!profile.acceptsBlock) return undefined

  const fields: ModelRequestFields = {}
  if (thinkingDisabled) {
    if (profile.offChannel === 'disabled') {
      fields.thinking = { type: 'disabled' }
      // Kiro pairs Claude's off switch with a high effort ceiling.
      if (profile.channel === 'output_config' && profile.levels.includes('high')) {
        fields.output_config = { effort: 'high' }
      }
    }
    if (profile.offChannel === 'none') fields.reasoning = { effort: 'none' }
  } else if (effort) {
    fields[profile.channel] = { effort }
  }

  if (
    profile.maxTokens &&
    typeof maxTokens === 'number' &&
    Number.isSafeInteger(maxTokens) &&
    maxTokens > 0
  ) {
    const { minimum = 1, maximum = Infinity } = profile.maxTokens
    fields.max_tokens = Math.min(Math.max(maxTokens, minimum), maximum)
  }
  return Object.keys(fields).length > 0 ? fields : undefined
}
