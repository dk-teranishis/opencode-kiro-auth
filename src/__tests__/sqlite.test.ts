import { expect, test } from 'bun:test'
import Database from 'libsql'
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { KiroDatabase } from '../plugin/storage/sqlite'
import type { ManagedAccount } from '../plugin/types'

function withDbPath(run: (path: string) => void | Promise<void>) {
  const scratch = '.agent/tmp'
  mkdirSync(scratch, { recursive: true })
  const dir = mkdtempSync(join(scratch, 'kiro-sqlite-'))
  return Promise.resolve()
    .then(() => run(join(dir, 'kiro.db')))
    .finally(() => {
      rmSync(dir, { recursive: true, force: true })
    })
}

function account(id: string): ManagedAccount {
  return {
    id,
    email: `${id}@example.com`,
    authMethod: 'desktop',
    region: 'us-east-1',
    accessToken: `${id}-access`,
    refreshToken: `${id}-refresh`,
    expiresAt: 99_000,
    isHealthy: true,
    failCount: 0,
    rateLimitResetTime: 0,
    usedCount: 12,
    limitCount: 100,
    lastSync: 0
  }
}

test('usage and token writes change only their own fields and account', () =>
  withDbPath(async (path) => {
    const db = new KiroDatabase(path)
    try {
      const original = account('one')
      await db.batchUpsertAccounts([original, account('two')])
      const untouched = db.getAccounts().find((row) => row.id === 'two')
      db.updateAccountUsage('one', { usedCount: 2, limitCount: 50 })
      db.updateAccountTokens({
        ...original,
        accessToken: 'new-access',
        refreshToken: 'new-refresh'
      })
      expect(db.getAccounts().find((row) => row.id === 'one')).toMatchObject({
        access_token: 'new-access',
        refresh_token: 'new-refresh',
        used_count: 2,
        limit_count: 50,
        last_sync: 0
      })
      expect(db.getAccounts().find((row) => row.id === 'two')).toEqual(untouched)
    } finally {
      db.close()
    }
  }))

test('the usage cooldown survives closing its owner and expires after five minutes', () =>
  withDbPath((path) => {
    const owner = new KiroDatabase(path)
    try {
      expect(owner.acquireUsageSyncLock()).toBe(true)
    } finally {
      owner.close()
    }
    const next = new KiroDatabase(path)
    const clock = Date.now
    try {
      expect(next.acquireUsageSyncLock()).toBe(false)
      Date.now = () => clock() + 5 * 60_000
      expect(next.acquireUsageSyncLock()).toBe(true)
    } finally {
      Date.now = clock
      next.close()
    }
  }))

test('a legacy migration waits for a concurrent writer instead of failing its first write', () =>
  withDbPath(async (path) => {
    const writer = new Database(path)
    writer.pragma('journal_mode = WAL')
    writer.exec(
      'CREATE TABLE accounts (id TEXT, email TEXT, refresh_token TEXT, last_used INTEGER, expires_at INTEGER, region TEXT)'
    )
    writer.exec('BEGIN IMMEDIATE')
    try {
      const child = Bun.spawn(
        [
          process.execPath,
          '-e',
          `
        import Database from 'libsql'
        import { runMigrations } from './src/plugin/storage/migrations.ts'
        const db = new Database(process.env.TEST_DB_PATH)
        db.pragma('busy_timeout = 2000')
        process.stdout.write('ready\\n')
        runMigrations(db)
        db.close()
      `
        ],
        {
          env: { ...process.env, TEST_DB_PATH: path },
          stdout: 'pipe',
          stderr: 'inherit'
        }
      )
      const reader = child.stdout.getReader()
      try {
        expect(new TextDecoder().decode((await reader.read()).value)).toContain('ready')
        await Bun.sleep(100)
      } finally {
        writer.exec('COMMIT')
        reader.releaseLock()
      }
      expect(await child.exited).toBe(0)
      expect(writer.prepare('PRAGMA table_info(accounts)').all()).toContainEqual(
        expect.objectContaining({ name: 'oidc_region' })
      )
    } finally {
      writer.close()
    }
  }))

test.skipIf(process.platform === 'win32')(
  'restricts an existing credential DB and truncates its WAL on close',
  () =>
    withDbPath((path) => {
      writeFileSync(path, '', { mode: 0o644 })
      const db = new KiroDatabase(path)
      const idleConnection = new Database(path)
      try {
        try {
          expect(db.acquireUsageSyncLock()).toBe(true)
          for (const file of [path, `${path}-wal`, `${path}-shm`]) {
            expect(statSync(file).mode & 0o777).toBe(0o600)
          }
          expect(statSync(`${path}-wal`).size).toBeGreaterThan(0)
        } finally {
          db.close()
        }
        expect(statSync(`${path}-wal`).size).toBe(0)
      } finally {
        idleConnection.close()
      }
    })
)
