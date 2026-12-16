import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { readOpenCodeInsights } from '../plugin/opencode-insights'
import { quotaSuffix } from '../plugin/quota-suffix'
import { KiroDatabase } from '../plugin/storage/sqlite'
import { DAY_MS } from '../plugin/storage/usage-store'
import { createCreditMeter } from '../plugin/streaming/credit-meter'
import type { ManagedAccount } from '../plugin/types'
import { buildUsageSnapshot } from '../plugin/usage-snapshot'

function account(id: string): ManagedAccount {
  return {
    id,
    email: `${id}@example.com`,
    region: 'us-east-1',
    authMethod: 'idc',
    accessToken: 'secret-access',
    refreshToken: 'secret-refresh',
    expiresAt: 0,
    rateLimitResetTime: 0,
    isHealthy: true,
    failCount: 0,
    lastUsed: 0,
    usedCount: 999,
    limitCount: 10
  }
}

test('snapshot includes plan/reset, all-account burn and capped per-account sessions, not secrets', () => {
  const db = new KiroDatabase(':memory:')
  try {
    const now = Date.now()
    const usage = db.usage
    const resetAt = now + DAY_MS
    usage.heartbeat('2.0.0', 'file:///plugin.js', now)
    usage.saveQuota(
      'a',
      { usedCount: 9, limitCount: 10, quota: {} },
      {
        plan: 'Kiro Pro',
        overageStatus: 'ENABLED',
        overageRate: 0.04,
        resetAt
      },
      now - 3
    )
    usage.saveQuota(
      'a',
      { usedCount: 10.5, limitCount: 10, quota: {} },
      { currentOverages: 0.5 },
      now
    )
    usage.recordResponse('old', 'a', 9, now - 8 * DAY_MS)
    for (let i = 0; i < 51; i++) usage.recordResponse(`session-${i}`, 'a', 0.25, now - 51 + i)
    usage.recordResponse('session-50', 'b', 1.5, now)
    usage.recordResponse(undefined, 'b', 2, now)
    const accounts = [account('a'), account('b')]
    const snapshot = buildUsageSnapshot(accounts, usage, now)
    expect(snapshot).toMatchObject({
      version: 1,
      schema: 2,
      writtenAt: now,
      pluginVersion: '2.0.0',
      creditsSource: 'metered',
      pluginInstances: [{ pid: process.pid, self: true, version: '2.0.0', lastSeen: now }],
      sessionsTotal: 51,
      accounts: [
        {
          id: 'a',
          used: 10.5,
          limit: 10,
          pct: 105,
          plan: 'Kiro Pro',
          overageStatus: 'ENABLED',
          overageRate: 0.04,
          currentOverages: 0.5,
          resetAt,
          daysUntilReset: 1,
          updatedAt: now
        },
        { id: 'b', used: 999, limit: 10 }
      ]
    })
    expect(snapshot.meteredSince).toBeGreaterThan(0)
    expect(snapshot.sessions).toHaveLength(50)
    expect(snapshot.sessions[0]).toMatchObject({
      sessionId: 'session-50',
      requests: 2,
      estCredits: 1.75,
      accounts: [
        { accountId: 'b', requests: 1, estCredits: 1.5 },
        { accountId: 'a', requests: 1, estCredits: 0.25 }
      ]
    })
    expect(snapshot.burn).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          accountId: 'a',
          credits: 12.75,
          requests: 51,
          counterDelta: 1.5
        }),
        expect.objectContaining({ accountId: 'b', credits: 3.5, requests: 2 })
      ])
    )
    expect(JSON.stringify(snapshot)).not.toContain('secret-')
    expect(quotaSuffix(accounts, usage.getQuotas())).toBe(' · 105%')
  } finally {
    db.close()
  }
})

test('collects fractional AWS meter frames and finalizes a response exactly once', async () => {
  async function* frames() {
    yield { text: 'some content' }
    yield { meteringEvent: { usage: 0.25 } }
    yield { meteringEvent: {} }
    yield { meteringEvent: { usage: Infinity } }
    yield { meteringEvent: { usage: -1 } }
    yield { meteringEvent: { usage: 0.5 } }
  }
  const measured: number[] = []
  const meter = createCreditMeter((credits) => measured.push(credits))
  const seen = await Array.fromAsync(meter.observe(frames()))
  meter.finish()
  meter.finish()
  expect(seen).toHaveLength(6)
  expect(measured).toEqual([0.75])
})

test('summarizes only Kiro token counts and tool names from the read-only host DB', () => {
  mkdirSync('.agent/tmp', { recursive: true })
  const dir = mkdtempSync('.agent/tmp/usage-insights-')
  try {
    const path = join(dir, 'opencode.db')
    const db = new Database(path)
    db.exec(`
      CREATE TABLE session_v2 (id TEXT, parent_id TEXT);
      CREATE TABLE session_message (id TEXT, session_id TEXT, type TEXT, time_created INTEGER, data TEXT);
      CREATE TABLE session_part (message_id TEXT, type TEXT, data TEXT);
      INSERT INTO session_v2 VALUES ('root', NULL), ('child', 'root');
      INSERT INTO session_message VALUES
        ('m1','child','assistant',100,'{"model":{"providerID":"kiro"},"finish":"tool-calls","tokens":{"input":9,"output":10,"cache":{"read":2,"write":3}},"content":[{"type":"tool","name":"ignored"}]}'),
        ('m2','root','assistant',200,'{"model":{"providerID":"kiro"},"finish":"stop","content":[{"type":"tool","name":"grep"}]}'),
        ('m3','root','assistant',200,'{"model":{"providerID":"other"},"tokens":{"input":999}}');
      INSERT INTO session_part VALUES ('m1','tool','{"name":"read","input":"secret-credential"}');
    `)
    db.close()
    const insights = readOpenCodeInsights(path, 50)
    expect(insights?.sessions.get('root')).toEqual({
      tokens: {
        uncachedInputTokens: 9,
        outputTokens: 10,
        cacheReadTokens: 2,
        cacheWriteTokens: 3,
        reportedRequests: 1
      },
      tools: [
        { name: 'grep', count: 1 },
        { name: 'read', count: 1 }
      ],
      toolCalls: 2,
      turns: { toolUse: 1, answer: 1, error: 0 }
    })
    expect(insights?.window.toolCalls).toBe(2)
    expect(JSON.stringify(insights?.window)).not.toContain('secret-credential')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
