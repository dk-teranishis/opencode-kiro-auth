import type { Effort } from './config/schema.js'
import type { ModelCapabilities } from './model-catalog.js'

export type EffortSchemaPath = 'output_config' | 'reasoning'
export const EFFORT_LEVELS: readonly Effort[] = ['low', 'medium', 'high', 'xhigh', 'max']

const GPT_56 = new Set(['gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna'])
const GPT_6 = new Set(['gpt-6-luna', 'gpt-6.2-astra'])
const XHIGH_CLAUDE = new Set([
  'claude-opus-4.7',
  'claude-opus-4.8',
  'claude-opus-5',
  'claude-opus-5.5',
  'claude-sonnet-5',
  'claude-sonnet-5-1m',
  'claude-sonnet-5.5',
  'claude-fable-5.2'
])
const OTHER_CLAUDE = new Set([
  'claude-opus-4.5',
  'claude-opus-4.6',
  'claude-opus-4.6-1m',
  'claude-sonnet-4.5',
  'claude-sonnet-4.5-1m',
  'claude-sonnet-4.6',
  'claude-sonnet-4.6-1m',
  // shortcut: Fable 5.1's enum is unconfirmed, replace this fallback with the live schema.
  'claude-fable-5.1'
])

export function getRequestFieldsProfile(model: string, catalog?: ModelCapabilities) {
  const gpt56 = GPT_56.has(model)
  const gpt = gpt56 || GPT_6.has(model)
  const catalogEfforts = catalog?.effortChannel && catalog.efforts
  const levels = catalogEfforts
    ? EFFORT_LEVELS.filter((level) => catalogEfforts.includes(level))
    : gpt56
      ? EFFORT_LEVELS.filter((level) => level !== 'max')
      : gpt || XHIGH_CLAUDE.has(model)
        ? EFFORT_LEVELS
        : OTHER_CLAUDE.has(model)
          ? EFFORT_LEVELS.filter((level) => level !== 'xhigh')
          : []

  return {
    channel: catalog?.effortChannel ?? (gpt ? 'reasoning' : 'output_config'),
    levels,
    acceptsBlock: catalog?.supportsRequestFields !== false,
    offChannel:
      model === 'gpt-6.2-astra'
        ? undefined
        : catalog
          ? catalog.thinkingOffChannel
          : gpt
            ? 'none'
            : undefined,
    maxTokens: catalog?.maxTokens,
    resolveEffort(requested: Effort): Effort | undefined {
      if (levels.includes(requested)) return requested
      // Keep the local xhigh-to-max rule only for the built-in Claude ladders.
      if (!catalogEfforts && requested === 'xhigh' && levels.includes('max')) return 'max'
      return (
        levels.findLast(
          (level) => EFFORT_LEVELS.indexOf(level) < EFFORT_LEVELS.indexOf(requested)
        ) ?? levels[0]
      )
    }
  }
}

export type RequestFieldsProfile = ReturnType<typeof getRequestFieldsProfile>
