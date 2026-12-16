import type { Effort } from './config/schema'
import { EFFORT_LEVELS, getRequestFieldsProfile } from './request-fields-profile.js'

export { EFFORT_LEVELS }

/**
 * Reference thinking budget for each effort level. The values also define the
 * inclusive bands used by budgetToEffort, keeping advertised variants and wire
 * effort values in sync.
 */
export const THINKING_BUDGETS: Readonly<Record<Effort, number>> = {
  low: 16384,
  medium: 32768,
  high: 65536,
  xhigh: 98304,
  max: 128000
}

export function supportsEffort(kiroModel: string): boolean {
  return getRequestFieldsProfile(kiroModel).levels.length > 0
}

export function supportsXHighEffort(kiroModel: string): boolean {
  return getRequestFieldsProfile(kiroModel).levels.includes('xhigh')
}

export function resolveEffort(kiroModel: string, requested: Effort): Effort | undefined {
  return getRequestFieldsProfile(kiroModel).resolveEffort(requested)
}

/** Map an OpenCode thinking budget to a valid Kiro effort level. */
export function budgetToEffort(
  budget: number,
  kiroModel: string,
  profile = getRequestFieldsProfile(kiroModel)
): Effort | undefined {
  const effort = EFFORT_LEVELS.find((level) => budget <= THINKING_BUDGETS[level]) ?? 'max'
  return profile.resolveEffort(effort)
}

/**
 * Resolve effort by priority: explicit config, mapped thinking budget, medium
 * fallback, or no field when reasoning is not enabled.
 */
export function getEffectiveEffort(
  kiroModel: string,
  thinking: boolean,
  budget: number,
  configEffort?: Effort,
  autoEffortMapping = true,
  profile = getRequestFieldsProfile(kiroModel)
): Effort | undefined {
  if (configEffort) return profile.resolveEffort(configEffort)
  if (!thinking) return undefined
  if (autoEffortMapping) return budgetToEffort(budget, kiroModel, profile)
  return profile.resolveEffort('medium')
}
