import { describe, expect, test } from 'bun:test'
import Database from 'libsql'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { mergeAccounts } from '../plugin/storage/locked-operations.js'
import { getStaleKiroCliAccountIds } from '../plugin/sync/stale-accounts.js'
import type { ManagedAccount } from '../plugin/types.js'

function account(overrides: Partial<ManagedAccount> = {}): ManagedAccount {
  return {
    id: 'account-id',
    email: 'user@example.com',
    authMethod: 'idc',
    region: 'us-east-1',
    clientId: 'client-current',
    clientSecret: 'secret',
    profileArn: 'arn:aws:codewhisperer:us-east-1:123:profile/current',
    refreshToken: 'refresh',
    accessToken: 'access',
    expiresAt: Date.now() + 3600000,
    rateLimitResetTime: 0,
    isHealthy: true,
    failCount: 0,
    ...overrides
  }
}

describe('Kiro CLI account sync', () => {
  test('keeps registration and profile regions separate and skips redundant quota reads', () => {
    const scratch = resolve('.agent/tmp')
    mkdirSync(scratch, { recursive: true })
    const root = mkdtempSync(join(scratch, 'kiro-cli-region-'))
    const path = join(root, 'cli.db')
    try {
      const cli = new Database(path)
      try {
        cli.exec('CREATE TABLE auth_kv (key TEXT, value TEXT)')
        const insert = cli.prepare('INSERT INTO auth_kv VALUES (?, ?)')
        insert.run(
          'device-registration',
          JSON.stringify({
            region: 'us-west-2',
            clientId: 'client',
            clientSecret: 'secret'
          })
        )
        insert.run(
          'kirocli:odic:token',
          JSON.stringify({
            region: 'us-east-1',
            access_token: 'access',
            refresh_token: 'refresh',
            profileArn: 'arn:aws:codewhisperer:eu-central-1:123:profile/test',
            expiresAt: Date.now() + 3600000
          })
        )
      } finally {
        cli.close()
      }

      const result = Bun.spawnSync(
        [
          process.execPath,
          '-e',
          `
        import { kiroDb } from './src/plugin/storage/sqlite.ts'
        import { syncFromKiroCli } from './src/plugin/sync/kiro-cli.ts'
        const hosts = []
        globalThis.fetch = async (url) => {
          hosts.push(new URL(url).hostname)
          return Response.json({ userInfo: { email: 'test@example.com' } })
        }
        await syncFromKiroCli()
        await syncFromKiroCli()
        const [{ region, oidc_region }] = kiroDb.getAccounts()
        console.log(JSON.stringify({ region, oidc_region, hosts }))
        kiroDb.close()
      `
        ],
        { env: { ...process.env, XDG_CONFIG_HOME: root, APPDATA: root, KIROCLI_DB_PATH: path } }
      )
      expect(result.stderr.toString()).toBe('')
      expect(result.exitCode).toBe(0)
      expect(JSON.parse(result.stdout.toString())).toEqual({
        region: 'eu-central-1',
        oidc_region: 'us-west-2',
        hosts: ['q.eu-central-1.amazonaws.com']
      })
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('healthy CLI credentials recover an account with a previous permanent refresh error', () => {
    const existing = account({
      isHealthy: false,
      failCount: 10,
      unhealthyReason: 'Refresh failed: HTTP_401',
      recoveryTime: Date.now() + 3600000,
      accessToken: 'stale-access'
    })

    const incoming = account({
      accessToken: 'fresh-access',
      isHealthy: true,
      failCount: 0,
      unhealthyReason: undefined,
      recoveryTime: undefined
    })

    const merged = mergeAccounts([existing], [incoming])[0]!

    expect(merged.isHealthy).toBe(true)
    expect(merged.failCount).toBe(0)
    expect(merged.unhealthyReason).toBeUndefined()
    expect(merged.recoveryTime).toBeUndefined()
    expect(merged.accessToken).toBe('fresh-access')
  })

  test('deactivates stale cached CLI account variants after a successful CLI import', () => {
    const synced = {
      id: 'current-id',
      email: 'user@example.com',
      authMethod: 'idc' as const,
      clientId: 'client-current',
      profileArn: 'arn:aws:codewhisperer:us-east-1:123:profile/current'
    }

    const staleSameProfile = {
      id: 'old-id',
      email: 'user@example.com',
      auth_method: 'idc',
      client_id: 'client-old',
      profile_arn: synced.profileArn,
      last_sync: Date.now() - 1000
    }
    const stalePreviouslySynced = {
      id: 'old-cli-synced-id',
      email: 'old@example.com',
      auth_method: 'idc',
      client_id: 'client-old-2',
      profile_arn: 'arn:aws:codewhisperer:us-east-1:123:profile/old',
      last_sync: Date.now() - 1000
    }
    const manualOtherAccount = {
      id: 'manual-id',
      email: 'other@example.com',
      auth_method: 'desktop',
      client_id: 'manual-client',
      profile_arn: 'arn:aws:codewhisperer:us-east-1:123:profile/manual',
      last_sync: 0
    }

    expect(
      getStaleKiroCliAccountIds(
        [synced, staleSameProfile, stalePreviouslySynced, manualOtherAccount],
        [synced]
      )
    ).toEqual(['old-id', 'old-cli-synced-id'])
  })
})
