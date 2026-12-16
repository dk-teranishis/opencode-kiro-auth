import { buildUrl, KIRO_CONSTANTS, resolveAccountRegion } from '../constants'
import { kiroHeaders } from './http-headers'
import * as logger from './logger'
import { KiroAuthDetails, ManagedAccount } from './types'

export interface QuotaInfo {
  plan?: string
  planType?: string
  overageStatus?: 'ENABLED' | 'DISABLED'
  overageRate?: number
  overageCap?: number
  currentOverages?: number
  unit?: string
  resetAt?: number
}

export interface UsageResult {
  usedCount: number
  limitCount: number
  email?: string
  quota: QuotaInfo
}

export function usageNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
}

function usageLabel(value: unknown): string | undefined {
  return typeof value === 'string' && /^[\p{L}\p{N} _()+.-]{1,80}$/u.test(value) ? value : undefined
}

export async function fetchUsageLimits(auth: KiroAuthDetails): Promise<UsageResult> {
  const region = resolveAccountRegion(auth, logger.warn)
  // Try different parameter combinations
  const attempts: Array<{ resourceType?: string; origin?: string }> = [
    { resourceType: 'AGENTIC_REQUEST', origin: 'AI_EDITOR' },
    { origin: 'AI_EDITOR' },
    { resourceType: 'CONVERSATION', origin: 'AI_EDITOR' },
    {}
  ]

  let lastError: Error | null = null

  for (const [index, params] of attempts.entries()) {
    const url = new URL(buildUrl(KIRO_CONSTANTS.USAGE_LIMITS_URL, region))
    url.searchParams.set('isEmailRequired', 'true')
    if (params.origin) url.searchParams.set('origin', params.origin)
    if (params.resourceType) url.searchParams.set('resourceType', params.resourceType)
    if (auth.profileArn) url.searchParams.set('profileArn', auth.profileArn)

    try {
      const res = await fetch(url.toString(), {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${auth.access}`,
          'Content-Type': 'application/json',
          ...kiroHeaders(auth.profileArn),
          'amz-sdk-request': 'attempt=1; max=1'
        }
      })

      if (!res.ok) {
        const body = await res.text().catch(() => '')
        const requestId =
          res.headers.get('x-amzn-requestid') ||
          res.headers.get('x-amzn-request-id') ||
          res.headers.get('x-amz-request-id') ||
          ''
        const errType =
          res.headers.get('x-amzn-errortype') || res.headers.get('x-amzn-error-type') || ''

        const msg =
          body && body.length > 0
            ? `${body.slice(0, 2000)}${body.length > 2000 ? '…' : ''}`
            : `HTTP ${res.status}`
        const errorMessage = `Status: ${res.status}${errType ? ` (${errType})` : ''}${
          requestId ? ` [${requestId}]` : ''
        }: ${msg}`

        // Only chain to the next param combo for FEATURE_NOT_SUPPORTED.
        // Other failures (429, 401, 5xx, network) bubble up so the caller's
        // retry/backoff handles them, instead of hitting the API 4x per call.
        if (body.includes('FEATURE_NOT_SUPPORTED') && index < attempts.length - 1) {
          lastError = new Error(errorMessage)
          continue
        }

        throw new Error(errorMessage)
      }

      const data: any = await res.json()
      const breakdown: any[] = Array.isArray(data?.usageBreakdownList)
        ? data.usageBreakdownList.filter((item: unknown) => item && typeof item === 'object')
        : []
      let usedCount = 0,
        limitCount = 0
      for (const resource of breakdown) {
        for (const s of [resource, resource.freeTrialInfo]) {
          // The dashboard uses exact fractional credits when the API supplies them.
          usedCount +=
            usageNumber(s?.currentUsageWithPrecision) ?? usageNumber(s?.currentUsage) ?? 0
          limitCount += usageNumber(s?.usageLimitWithPrecision) ?? usageNumber(s?.usageLimit) ?? 0
        }
      }
      const primary =
        breakdown.find((s) => s.resourceType === 'CREDIT' || s.displayName === 'Credit') ??
        breakdown[0]
      const reset = usageNumber(primary?.nextDateReset) ?? usageNumber(data?.nextDateReset)
      const status = data?.overageConfiguration?.overageStatus
      return {
        usedCount,
        limitCount,
        email: typeof data?.userInfo?.email === 'string' ? data.userInfo.email : undefined,
        quota: {
          plan: usageLabel(data?.subscriptionInfo?.subscriptionTitle),
          planType: usageLabel(data?.subscriptionInfo?.type),
          overageStatus: status === 'ENABLED' || status === 'DISABLED' ? status : undefined,
          overageRate: usageNumber(primary?.overageRate),
          overageCap:
            usageNumber(primary?.overageCapWithPrecision) ?? usageNumber(primary?.overageCap),
          currentOverages:
            usageNumber(primary?.currentOveragesWithPrecision) ??
            usageNumber(primary?.currentOverages),
          unit: usageLabel(primary?.displayNamePlural ?? primary?.displayName),
          resetAt: reset === undefined ? undefined : usageNumber(reset * 1000)
        }
      }
    } catch (e) {
      // Network errors bubble up — don't try the next param combo.
      throw e instanceof Error ? e : new Error(String(e))
    }
  }

  throw lastError || new Error('All getUsageLimits attempts failed')
}

// Credits come back fractional (e.g. 70.45); round for display and derive the
// percentage in one place so the startup summary and the high-usage warning agree.
export function summarizeUsage(
  usedCount: number,
  limitCount: number
): { used: number; limit: number; pct: number } {
  const used = Number(usedCount.toFixed(2))
  const limit = Number(limitCount.toFixed(2))
  const pct = limit > 0 ? Math.round((used / limit) * 100) : 0
  return { used, limit, pct }
}

export function updateAccountQuota(
  account: ManagedAccount,
  usage: Partial<UsageResult>,
  accountManager?: {
    updateUsage(id: string, meta: Pick<UsageResult, 'usedCount' | 'limitCount' | 'email'>): void
  }
): void {
  const meta = {
    usedCount: usage.usedCount || 0,
    limitCount: usage.limitCount || 0,
    email: usage.email
  }
  account.usedCount = meta.usedCount
  account.limitCount = meta.limitCount
  if (usage.email) account.email = usage.email
  if (accountManager) accountManager.updateUsage(account.id, meta)
}
