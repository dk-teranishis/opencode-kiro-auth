import { mkdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { getUserConfigPath } from './config'
import { writeAtomicJson } from './config/atomic-json'
import * as logger from './logger'
import { peekOpenCodeInsights, refreshOpenCodeInsights } from './opencode-insights'
import { kiroDb } from './storage/sqlite'
import { DAY_MS, type UsageStore } from './storage/usage-store'
import type { ManagedAccount } from './types'
import { summarizeUsage } from './usage'

const WINDOW_DAYS = 7
const HEARTBEAT_MS = 60_000
const require = createRequire(import.meta.url)
const pluginVersion = (() => {
  for (const path of ['../../package.json', '../../../package.json']) {
    try {
      const { name, version } = require(path)
      if (name === '@zhafron/opencode-kiro-auth' && typeof version === 'string') return version
    } catch {}
  }
  return 'unknown'
})()

export function buildUsageSnapshot(
  accounts: readonly ManagedAccount[],
  store: UsageStore,
  now: number,
  insights = peekOpenCodeInsights()
) {
  const quotas = store.getQuotas()
  const { meteredSince, sessionRows, sessionsTotal, burn } = store.readWindow(now)
  type SessionAccount = Omit<(typeof sessionRows)[number], 'sessionId'>
  const grouped = new Map<string, SessionAccount[]>()
  for (const { sessionId, ...account } of sessionRows) {
    const list = grouped.get(sessionId)
    if (list) list.push(account)
    else grouped.set(sessionId, [account])
  }
  return {
    version: 1,
    schema: 2,
    writtenAt: now,
    pluginVersion,
    pluginInstances: store.getInstances(now),
    accounts: accounts.map((account) => {
      const quota = quotas.get(account.id)
      const { used, limit, pct } = summarizeUsage(
        quota?.used ?? account.usedCount ?? 0,
        quota?.limit ?? account.limitCount ?? 0
      )
      const resetAt = quota?.info.resetAt
      return {
        id: account.id,
        email: account.email,
        region: account.region,
        used,
        limit,
        pct,
        plan: quota?.info.plan,
        planType: quota?.info.planType,
        overageStatus: quota?.info.overageStatus,
        overageRate: quota?.info.overageRate,
        overageCap: quota?.info.overageCap,
        currentOverages: quota?.info.currentOverages,
        unit: quota?.info.unit,
        resetAt,
        daysUntilReset:
          resetAt === undefined ? undefined : Math.max(0, Math.ceil((resetAt - now) / DAY_MS)),
        isHealthy: account.isHealthy,
        updatedAt: quota?.updatedAt ?? account.lastSync ?? 0
      }
    }),
    sessions: [...grouped].map(([sessionId, accounts]) => ({
      sessionId,
      requests: accounts.reduce((n, a) => n + a.requests, 0),
      estCredits: accounts.reduce((n, a) => n + a.estCredits, 0),
      firstUsed: Math.min(...accounts.map((a) => a.firstUsed)),
      lastUsed: Math.max(...accounts.map((a) => a.lastUsed)),
      accounts,
      ...insights?.sessions.get(sessionId)
    })),
    sessionsTotal,
    creditsSource: 'metered',
    meteredSince,
    burn: burn.map(({ creditsSince, counterDelta, counterSince, ...row }) => ({
      ...row,
      windowDays: WINDOW_DAYS,
      creditsSince: creditsSince ?? undefined,
      counterDelta: counterDelta && counterDelta > 0 ? counterDelta : undefined,
      counterSince: counterDelta && counterDelta > 0 ? counterSince : undefined
    })),
    ...(insights && {
      tokens: { windowDays: WINDOW_DAYS, ...insights.window.tokens },
      tools: {
        windowDays: WINDOW_DAYS,
        totalCalls: insights.window.toolCalls,
        items: insights.window.tools
      }
    })
  }
}

let lastHeartbeat = 0

export function writeUsageSnapshot(
  getAccounts: () => readonly ManagedAccount[],
  refreshInsights = true,
  source = import.meta.url
): void {
  const now = Date.now()
  try {
    if (now - lastHeartbeat >= HEARTBEAT_MS) {
      kiroDb.usage.heartbeat(pluginVersion, source, now)
      lastHeartbeat = now
    }
    const dir = dirname(getUserConfigPath())
    mkdirSync(dir, { recursive: true })
    writeAtomicJson(
      join(dir, 'kiro-usage.json'),
      buildUsageSnapshot(getAccounts(), kiroDb.usage, now)
    )
  } catch (error) {
    logger.warn('Usage snapshot write failed (non-fatal)', { error: String(error) })
  }
  if (refreshInsights) {
    void refreshOpenCodeInsights(now, now - WINDOW_DAYS * DAY_MS)
      .then((changed) => {
        if (changed) writeUsageSnapshot(getAccounts, false, source)
      })
      .catch((error) =>
        logger.debug('OpenCode session insights refresh failed', { error: String(error) })
      )
  }
}
