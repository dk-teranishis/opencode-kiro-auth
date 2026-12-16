import { execFile } from 'node:child_process'
import { existsSync, readdirSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { join } from 'node:path'
import * as logger from './logger'
import { DAY_MS } from './storage/usage-store'
import { usageNumber } from './usage'

const require = createRequire(import.meta.url)
const CACHE_MS = 60_000
let resolvedPath: Promise<string | undefined> | undefined
let cache: { path: string; at: number; value: OpenCodeInsights | undefined } | undefined

type ReadOnlyDatabase = {
  prepare(sql: string): { all(...args: number[]): unknown[] }
  exec(sql: string): void
  close(): void
}

function dataDirFallback(): string | undefined {
  const dir = join(process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share'), 'opencode')
  const usual = join(dir, 'opencode.db')
  if (existsSync(usual)) return usual
  try {
    return readdirSync(dir)
      .filter((name) => /^opencode.*\.db$/.test(name))
      .map((name) => join(dir, name))
      .map((path) => ({ path, time: statSync(path).mtimeMs }))
      .sort((a, b) => b.time - a.time)[0]?.path
  } catch {
    return undefined
  }
}

function resolveOpenCodeDb(): Promise<string | undefined> {
  if (process.env.OPENCODE_DB) return Promise.resolve(process.env.OPENCODE_DB)
  if (process.env.NODE_ENV === 'test') return Promise.resolve(undefined)
  resolvedPath ??= new Promise((resolve) => {
    execFile(
      'opencode',
      ['debug', 'paths'],
      {
        timeout: 3000,
        windowsHide: true,
        shell: process.platform === 'win32'
      },
      (error, stdout) => {
        const path = !error && /^db\s+(.+?)\s*$/m.exec(stdout)?.[1]
        resolve(path || dataDirFallback())
      }
    )
  })
  return resolvedPath
}

function emptyTokens() {
  return {
    uncachedInputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reportedRequests: 0
  }
}

function emptyTotals() {
  return {
    tokens: emptyTokens(),
    tools: new Map<string, number>(),
    turns: { toolUse: 0, answer: 0, error: 0 }
  }
}

function summarize({ tokens, tools, turns }: ReturnType<typeof emptyTotals>) {
  const items = [...tools]
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))
  return { tokens, tools: items, toolCalls: items.reduce((n, item) => n + item.count, 0), turns }
}

export interface OpenCodeInsights {
  sessions: Map<string, ReturnType<typeof summarize>>
  window: ReturnType<typeof summarize>
}

function toolNames(value: string): string[] {
  return (JSON.parse(value) as unknown[]).filter(
    (name): name is string => typeof name === 'string' && /^[a-z0-9_.:-]{1,128}$/i.test(name)
  )
}

export function readOpenCodeInsights(path: string, since: number): OpenCodeInsights | undefined {
  let db: ReadOnlyDatabase | undefined
  try {
    db = process.versions.bun
      ? new (require('bun:sqlite').Database)(path, { readonly: true })
      : new (require('node:sqlite').DatabaseSync)(path, { readOnly: true })
    if (!db) return
    db.exec('PRAGMA busy_timeout = 1000')
    const parents = new Map(
      (
        db
          .prepare(
            `
      SELECT id, parent_id AS parent FROM session_v2 WHERE parent_id IS NOT NULL
    `
          )
          .all() as Array<{ id: string; parent: string }>
      ).map(({ id, parent }) => [id, parent])
    )
    const hasParts =
      db
        .prepare(
          `
      SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'session_part'
    `
        )
        .all().length > 0
    const parts = hasParts
      ? `NULLIF((
      SELECT json_group_array(json_extract(p.data, '$.name'))
      FROM session_part p WHERE p.message_id = m.id AND p.type = 'tool'
    ), '[]'),`
      : 'NULL,'
    const rows = db
      .prepare(
        `
      SELECT m.session_id AS sessionId, m.time_created AS created,
        json_extract(m.data, '$.finish') AS finish,
        json_type(m.data, '$.tokens') = 'object' AS reported,
        json_extract(m.data, '$.tokens.input') AS input,
        json_extract(m.data, '$.tokens.output') AS output,
        json_extract(m.data, '$.tokens.cache.read') AS cacheRead,
        json_extract(m.data, '$.tokens.cache.write') AS cacheWrite,
        COALESCE(${parts} (
          SELECT json_group_array(json_extract(p.value, '$.name'))
          FROM json_each(m.data, '$.content') p
          WHERE json_extract(p.value, '$.type') = 'tool'
        )) AS tools
      FROM session_message m WHERE m.type = 'assistant' AND m.time_created >= ?
        AND json_extract(m.data, '$.model.providerID') = 'kiro'
    `
      )
      .all(since - DAY_MS) as Array<{
      sessionId: string
      created: number
      finish: string | null
      reported: number
      input: unknown
      output: unknown
      cacheRead: unknown
      cacheWrite: unknown
      tools: string
    }>
    const window = emptyTotals()
    const sessions = new Map<string, ReturnType<typeof emptyTotals>>()
    for (const row of rows) {
      const tools = toolNames(row.tools)
      const add = (total: ReturnType<typeof emptyTotals>) => {
        if (row.reported) {
          total.tokens.uncachedInputTokens += usageNumber(row.input) ?? 0
          total.tokens.outputTokens += usageNumber(row.output) ?? 0
          total.tokens.cacheReadTokens += usageNumber(row.cacheRead) ?? 0
          total.tokens.cacheWriteTokens += usageNumber(row.cacheWrite) ?? 0
          total.tokens.reportedRequests++
        }
        for (const tool of tools) total.tools.set(tool, (total.tools.get(tool) ?? 0) + 1)
        if (row.finish === 'tool-calls') total.turns.toolUse++
        if (row.finish === 'stop') total.turns.answer++
        if (row.finish === 'error') total.turns.error++
      }
      if (row.created >= since) add(window)
      let id: string | undefined = row.sessionId
      const seen = new Set<string>()
      while (id && !seen.has(id)) {
        seen.add(id)
        const total = sessions.get(id) ?? emptyTotals()
        add(total)
        sessions.set(id, total)
        id = parents.get(id)
      }
    }
    return {
      sessions: new Map([...sessions].map(([id, total]) => [id, summarize(total)])),
      window: summarize(window)
    }
  } catch (error) {
    logger.debug('OpenCode session insights unavailable', { error: String(error) })
    return undefined
  } finally {
    try {
      db?.close()
    } catch {}
  }
}

export function peekOpenCodeInsights(): OpenCodeInsights | undefined {
  return cache?.value
}

export async function refreshOpenCodeInsights(now: number, since: number): Promise<boolean> {
  const path = await resolveOpenCodeDb()
  if (!path) return false
  if (cache?.path === path && now - cache.at < CACHE_MS) return false
  const value = readOpenCodeInsights(path, since)
  const changed = value !== undefined || cache?.value !== undefined
  cache = { path, at: now, value }
  return changed
}
