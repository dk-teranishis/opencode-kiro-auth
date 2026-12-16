import type Libsql from 'libsql'
import Database from 'libsql'
import { chmodSync, closeSync, mkdirSync, openSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import type { ManagedAccount } from '../types'
import { deduplicateAccounts, mergeAccounts, withDatabaseLock } from './locked-operations'
import { runMigrations } from './migrations'
import { UsageStore } from './usage-store'

function getBaseDir(): string {
  const p = process.platform
  if (p === 'win32')
    return join(process.env.APPDATA || join(homedir(), 'AppData', 'Roaming'), 'opencode')
  return join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'opencode')
}

export const DB_PATH = join(getBaseDir(), 'kiro.db')

function restrictPermissions(path: string): void {
  try {
    chmodSync(path, 0o600)
  } catch {
    // Sidecars may not exist, and some filesystems don't support POSIX modes.
  }
}

export class KiroDatabase {
  private db: Libsql.Database
  private path: string
  readonly usage: UsageStore

  constructor(path: string = DB_PATH) {
    this.path = path
    if (path !== ':memory:') {
      mkdirSync(dirname(path), { recursive: true })
      closeSync(openSync(path, 'a', 0o600))
      restrictPermissions(path)
    }
    this.db = new Database(path)
    this.usage = new UsageStore(this.db)
    try {
      this.db.pragma('busy_timeout = 5000')
      this.init()
    } catch (error) {
      this.db.close()
      throw error
    } finally {
      if (path !== ':memory:') {
        restrictPermissions(`${path}-wal`)
        restrictPermissions(`${path}-shm`)
      }
    }
  }
  private init() {
    this.db.pragma('journal_mode = WAL')
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS accounts (
        id TEXT PRIMARY KEY, email TEXT NOT NULL, auth_method TEXT NOT NULL,
        region TEXT NOT NULL, oidc_region TEXT, client_id TEXT, client_secret TEXT, profile_arn TEXT,
        start_url TEXT,
        refresh_token TEXT NOT NULL, access_token TEXT NOT NULL, expires_at INTEGER NOT NULL,
        rate_limit_reset INTEGER DEFAULT 0, is_healthy INTEGER DEFAULT 1, unhealthy_reason TEXT,
        recovery_time INTEGER, fail_count INTEGER DEFAULT 0, last_used INTEGER DEFAULT 0,
        used_count INTEGER DEFAULT 0, limit_count INTEGER DEFAULT 0, last_sync INTEGER DEFAULT 0
      )
    `)
    runMigrations(this.db)
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS usage_sync_gate (
        id INTEGER PRIMARY KEY CHECK (id = 1), acquired_at INTEGER NOT NULL
      )
    `)
  }

  acquireUsageSyncLock(): boolean {
    const now = Date.now()
    // This is a cooldown, not a mutex: process exit must not give it up early.
    return (
      this.db
        .prepare(
          `
        INSERT INTO usage_sync_gate (id, acquired_at) VALUES (1, ?)
        ON CONFLICT(id) DO UPDATE SET acquired_at = excluded.acquired_at
        WHERE usage_sync_gate.acquired_at <= ?
      `
        )
        .run(now, now - 5 * 60_000).changes > 0
    )
  }

  getAccounts(): any[] {
    return this.db.prepare('SELECT * FROM accounts').all()
  }

  private upsertAccountInternal(acc: any) {
    this.db
      .prepare(
        `
      INSERT INTO accounts (
        id, email, auth_method, region, oidc_region, client_id, client_secret,
        profile_arn, start_url, refresh_token, access_token, expires_at, rate_limit_reset,
        is_healthy, unhealthy_reason, recovery_time, fail_count, last_used,
        used_count, limit_count, last_sync
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        id=excluded.id, email=excluded.email, auth_method=excluded.auth_method,
        region=excluded.region, oidc_region=excluded.oidc_region, client_id=excluded.client_id, client_secret=excluded.client_secret,
        profile_arn=excluded.profile_arn, start_url=excluded.start_url, refresh_token=excluded.refresh_token,
        access_token=excluded.access_token, expires_at=excluded.expires_at,
        rate_limit_reset=excluded.rate_limit_reset, is_healthy=excluded.is_healthy,
        unhealthy_reason=excluded.unhealthy_reason, recovery_time=excluded.recovery_time,
        fail_count=excluded.fail_count, last_used=excluded.last_used,
        used_count=excluded.used_count, limit_count=excluded.limit_count, last_sync=excluded.last_sync
    `
      )
      .run(
        acc.id,
        acc.email,
        acc.authMethod,
        acc.region,
        acc.oidcRegion || null,
        acc.clientId || null,
        acc.clientSecret || null,
        acc.profileArn || null,
        acc.startUrl || null,
        acc.refreshToken,
        acc.accessToken,
        acc.expiresAt,
        acc.rateLimitResetTime || 0,
        acc.isHealthy ? 1 : 0,
        acc.unhealthyReason || null,
        acc.recoveryTime || null,
        acc.failCount || 0,
        acc.lastUsed || 0,
        acc.usedCount || 0,
        acc.limitCount || 0,
        acc.lastSync || 0
      )
  }

  async upsertAccount(acc: ManagedAccount): Promise<void> {
    await this.batchUpsertAccounts([acc])
  }

  async batchUpsertAccounts(accounts: ManagedAccount[]): Promise<void> {
    await withDatabaseLock(this.path, async () => {
      this.db
        .transaction(() => {
          const existing = this.getAccounts().map(this.rowToAccount)
          for (const account of deduplicateAccounts(mergeAccounts(existing, accounts))) {
            this.upsertAccountInternal(account)
          }
        })
        .immediate()
    })
  }

  updateAccountTokens(account: ManagedAccount): void {
    this.db
      .prepare(
        `
        UPDATE accounts SET access_token = ?, refresh_token = ?, expires_at = ?,
          last_used = MAX(COALESCE(last_used, 0), ?), email = ?,
          profile_arn = ?, oidc_region = ?, region = ?, client_id = ?, client_secret = ?,
          is_healthy = 1, fail_count = 0, unhealthy_reason = NULL, recovery_time = NULL
        WHERE id = ?
      `
      )
      .run(
        account.accessToken,
        account.refreshToken,
        account.expiresAt,
        account.lastUsed ?? 0,
        account.email,
        account.profileArn ?? null,
        account.oidcRegion ?? null,
        account.region,
        account.clientId ?? null,
        account.clientSecret ?? null,
        account.id
      )
  }

  updateAccountUsage(
    id: string,
    { usedCount, limitCount, email }: { usedCount: number; limitCount: number; email?: string }
  ): void {
    // last_sync denotes CLI-managed accounts; quota refresh must not set it.
    this.db
      .prepare(
        `
        UPDATE accounts SET used_count = ?, limit_count = ?,
          email = COALESCE(?, email) WHERE id = ?
      `
      )
      .run(usedCount, limitCount, email || null, id)
  }

  updateAccountOidcRegion(id: string, refreshToken: string, oidcRegion: string): void {
    this.db
      .prepare('UPDATE accounts SET oidc_region = ? WHERE id = ? AND refresh_token = ?')
      .run(oidcRegion, id, refreshToken)
  }

  async deleteAccount(id: string): Promise<void> {
    await withDatabaseLock(this.path, async () => {
      this.db.prepare('DELETE FROM accounts WHERE id = ?').run(id)
    })
  }

  async markAccountsUnhealthy(ids: string[], reason: string): Promise<void> {
    if (ids.length === 0) return

    await withDatabaseLock(this.path, async () => {
      const now = Date.now()

      this.db
        .transaction(() => {
          const stmt = this.db.prepare(
            `
            UPDATE accounts
            SET is_healthy = 0,
                unhealthy_reason = ?,
                recovery_time = NULL,
                fail_count = 10,
                rate_limit_reset = 0,
                last_sync = ?
            WHERE id = ?
          `
          )

          for (const id of ids) {
            stmt.run(reason, now, id)
          }
        })
        .immediate()
    })
  }

  async cleanupTestAndStaleAccounts(staleDays = 30): Promise<number> {
    const cutoffMs = Date.now() - staleDays * 24 * 60 * 60 * 1000
    return withDatabaseLock(this.path, async () => {
      const before = (this.db.prepare('SELECT COUNT(*) AS n FROM accounts').get() as { n: number })
        .n
      this.db
        .prepare(
          `DELETE FROM accounts
           WHERE email = 'test@example.com'
              OR email LIKE 'placeholder-%@awsapps.local'
              OR (is_healthy = 0
                  AND unhealthy_reason IN ('Account Suspended', 'ExpiredTokenException')
                  AND (recovery_time IS NULL OR recovery_time < ?))`
        )
        .run(cutoffMs)
      const after = (this.db.prepare('SELECT COUNT(*) AS n FROM accounts').get() as { n: number }).n
      return before - after
    })
  }

  async deleteStaleIdcDuplicates(
    canonicalId: string,
    email: string,
    profileArn: string
  ): Promise<void> {
    await withDatabaseLock(this.path, async () => {
      this.db
        .prepare(
          `DELETE FROM accounts
           WHERE auth_method = 'idc'
             AND email = ?
             AND profile_arn = ?
             AND id != ?`
        )
        .run(email, profileArn, canonicalId)
      // Also clean up placeholder rows for the same profileArn.
      this.db
        .prepare(
          `DELETE FROM accounts
           WHERE auth_method = 'idc'
             AND profile_arn = ?
             AND email LIKE 'placeholder-%'
             AND id != ?`
        )
        .run(profileArn, canonicalId)
    })
  }

  private rowToAccount(row: any): ManagedAccount {
    return {
      id: row.id,
      email: row.email,
      authMethod: row.auth_method,
      region: row.region,
      oidcRegion: row.oidc_region || undefined,
      clientId: row.client_id,
      clientSecret: row.client_secret,
      profileArn: row.profile_arn,
      startUrl: row.start_url || undefined,
      refreshToken: row.refresh_token,
      accessToken: row.access_token,
      expiresAt: row.expires_at,
      rateLimitResetTime: row.rate_limit_reset,
      isHealthy: row.is_healthy === 1,
      unhealthyReason: row.unhealthy_reason,
      recoveryTime: row.recovery_time,
      failCount: row.fail_count,
      lastUsed: row.last_used,
      usedCount: row.used_count,
      limitCount: row.limit_count,
      lastSync: row.last_sync
    }
  }

  checkpoint(): void {
    try {
      // A sibling reader may hold the WAL; cleanup must not wait for it.
      this.db.pragma('busy_timeout = 0')
      try {
        this.db.pragma('wal_checkpoint(TRUNCATE)')
      } finally {
        this.db.pragma('busy_timeout = 5000')
      }
    } catch {
      // The next idle connection can reclaim it.
    }
  }

  getModelCatalog(key: string) {
    this.db.pragma('busy_timeout = 0')
    try {
      return this.db
        .prepare('SELECT models, attempted_at, ttl_ms FROM model_catalog WHERE key = ?')
        .get(key) as { models: string; attempted_at: number; ttl_ms: number } | undefined
    } finally {
      this.db.pragma('busy_timeout = 5000')
    }
  }

  setModelCatalog(key: string, models: string, ttlMs: number): void {
    // Best-effort cache writes should not stall inference behind a sibling writer.
    this.db.pragma('busy_timeout = 0')
    try {
      this.db
        .prepare(
          `INSERT INTO model_catalog (key, models, attempted_at, ttl_ms) VALUES (?, ?, ?, ?)
           ON CONFLICT(key) DO UPDATE SET models = excluded.models,
             attempted_at = excluded.attempted_at, ttl_ms = excluded.ttl_ms`
        )
        .run(key, models, Date.now(), ttlMs)
    } finally {
      this.db.pragma('busy_timeout = 5000')
    }
  }

  close(): void {
    this.checkpoint()
    this.db.close()
  }
}

export function createDatabase(path?: string): KiroDatabase {
  return new KiroDatabase(path)
}

export const kiroDb = new KiroDatabase()
