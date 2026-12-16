import type Libsql from 'libsql'
import type { QuotaInfo, UsageResult } from '../usage'

export const DAY_MS = 86_400_000
const WINDOW_MS = 7 * DAY_MS
const INSTANCE_TTL_MS = 120_000

export interface QuotaReading {
  used: number
  limit: number
  updatedAt: number
  info: QuotaInfo
}

export class UsageStore {
  constructor(private db: Libsql.Database) {}

  saveQuota(accountId: string, usage: UsageResult, info: QuotaInfo, at = Date.now()): void {
    this.db
      .transaction(() => {
        this.db
          .prepare(
            `
        INSERT INTO account_usage_quota (account_id, used, quota_limit, updated_at, info)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT (account_id) DO UPDATE SET
          used = excluded.used, quota_limit = excluded.quota_limit, updated_at = excluded.updated_at,
          info = json_patch(account_usage_quota.info, excluded.info)
        WHERE excluded.updated_at >= account_usage_quota.updated_at
      `
          )
          .run(accountId, usage.usedCount, usage.limitCount, at, JSON.stringify(info))
        this.db
          .prepare(
            `
        INSERT OR REPLACE INTO panel_usage_readings
        SELECT ?, ?, ? WHERE (SELECT used FROM panel_usage_readings
          WHERE account_id = ? ORDER BY at DESC LIMIT 1) IS NOT ?
      `
          )
          .run(accountId, at, usage.usedCount, accountId, usage.usedCount)
        this.db.prepare('DELETE FROM panel_usage_readings WHERE at < ?').run(at - 8 * DAY_MS)
      })
      .immediate()
  }

  getQuotas(): Map<string, QuotaReading> {
    const rows = this.db
      .prepare(
        `
      SELECT account_id AS accountId, used, quota_limit AS "limit", updated_at AS updatedAt, info
      FROM account_usage_quota
    `
      )
      .all() as Array<Omit<QuotaReading, 'info'> & { accountId: string; info: string }>
    const quotas = new Map<string, QuotaReading>()
    for (const { accountId, info, ...reading } of rows) {
      try {
        quotas.set(accountId, { ...reading, info: JSON.parse(info) })
      } catch {
        // A corrupt optional reading should not hide the other accounts.
      }
    }
    return quotas
  }

  recordResponse(
    sessionId: string | undefined,
    accountId: string,
    credits: number,
    at = Date.now()
  ): void {
    this.db
      .transaction(() => {
        this.db
          .prepare(
            `
        INSERT INTO panel_usage_events (session_id, account_id, at, credits) VALUES (?, ?, ?, ?)
      `
          )
          .run(sessionId ?? null, accountId, at, credits)
        this.db.prepare('DELETE FROM panel_usage_events WHERE at < ?').run(at - WINDOW_MS)
      })
      .immediate()
  }

  readWindow(now: number) {
    const since = now - WINDOW_MS
    return this.db.transaction(() => {
      const meteredSince = (
        this.db
          .prepare(
            `
        SELECT value FROM panel_usage_meta WHERE key = 'metered_since'
      `
          )
          .get() as { value: number }
      ).value
      const { count: sessionsTotal } = this.db
        .prepare(
          `
        SELECT COUNT(DISTINCT session_id) AS count FROM panel_usage_events WHERE at >= ?
      `
        )
        .get(since) as { count: number }
      const sessionRows = this.db
        .prepare(
          `
        WITH recent AS (
          SELECT session_id FROM panel_usage_events
          WHERE at >= ? AND session_id IS NOT NULL GROUP BY session_id
          ORDER BY MAX(at) DESC, session_id LIMIT 50
        )
        SELECT e.session_id AS sessionId, e.account_id AS accountId, COUNT(*) AS requests,
          SUM(e.credits) AS estCredits, MIN(e.at) AS firstUsed, MAX(e.at) AS lastUsed
        FROM panel_usage_events e JOIN recent ON recent.session_id = e.session_id WHERE e.at >= ?
        GROUP BY e.session_id, e.account_id ORDER BY lastUsed DESC, sessionId, accountId
      `
        )
        .all(since, since) as Array<{
        sessionId: string
        accountId: string
        requests: number
        estCredits: number
        firstUsed: number
        lastUsed: number
      }>
      const burn = this.db
        .prepare(
          `
        WITH readings AS (
          SELECT account_id, at, used - LAG(used) OVER (PARTITION BY account_id ORDER BY at) AS delta
          FROM panel_usage_readings WHERE at >= ?
        ), counters AS (
          SELECT account_id, SUM(MAX(0, COALESCE(delta, 0))) AS counterDelta, MIN(at) AS counterSince
          FROM readings GROUP BY account_id
        ), events AS (
          SELECT account_id, SUM(credits) AS credits, COUNT(*) AS requests, MIN(at) AS earliestUsed
          FROM panel_usage_events WHERE at >= ? GROUP BY account_id
        )
        SELECT account_id AS accountId, COALESCE(credits, 0) AS credits,
          COALESCE(requests, 0) AS requests, COALESCE(earliestUsed, counterSince) AS earliestUsed,
          earliestUsed AS creditsSince, counterDelta, counterSince
        FROM events LEFT JOIN counters USING (account_id)
        UNION ALL
        SELECT account_id, 0, 0, counterSince, NULL, counterDelta, counterSince
        FROM counters WHERE counterDelta > 0 AND account_id NOT IN (SELECT account_id FROM events)
      `
        )
        .all(since, since) as Array<{
        accountId: string
        credits: number
        requests: number
        earliestUsed: number
        creditsSince: number | null
        counterDelta: number | null
        counterSince: number | null
      }>
      return { meteredSince, sessionsTotal, sessionRows, burn }
    })()
  }

  heartbeat(version: string, source: string, now: number): void {
    this.db
      .transaction(() => {
        this.db
          .prepare(
            `
        INSERT INTO panel_plugin_instances VALUES (?, ?, ?, ?)
        ON CONFLICT (pid) DO UPDATE SET version = excluded.version, source = excluded.source,
          last_seen = excluded.last_seen
      `
          )
          .run(process.pid, version, source, now)
        this.db
          .prepare('DELETE FROM panel_plugin_instances WHERE last_seen < ?')
          .run(now - INSTANCE_TTL_MS)
      })
      .immediate()
  }

  getInstances(now: number) {
    const rows = this.db
      .prepare(
        `
      SELECT pid, version, source, last_seen AS lastSeen
      FROM panel_plugin_instances WHERE last_seen >= ? ORDER BY last_seen DESC
    `
      )
      .all(now - INSTANCE_TTL_MS) as Array<{
      pid: number
      version: string
      source: string
      lastSeen: number
    }>
    return rows
      .filter(({ pid }) => {
        if (pid <= 0) return false
        try {
          process.kill(pid, 0)
          return true
        } catch (error) {
          return (error as NodeJS.ErrnoException).code !== 'ESRCH'
        }
      })
      .map((row) => ({ ...row, self: row.pid === process.pid }))
  }
}
