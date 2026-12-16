import { afterEach, expect, mock, test } from 'bun:test'
import { TokenRefresher } from '../core/auth/token-refresher'
import { encodeRefreshToken } from '../kiro/auth'
import { refreshAccessToken } from '../plugin/token'
import type { KiroAuthDetails, ManagedAccount } from '../plugin/types'

const originalFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = originalFetch
})

function fixture() {
  const account: ManagedAccount = {
    id: 'account',
    email: 'test@example.com',
    authMethod: 'idc',
    region: 'eu-central-1',
    oidcRegion: 'us-west-2',
    clientId: 'client',
    clientSecret: 'secret',
    accessToken: 'expired',
    refreshToken: 'refresh',
    expiresAt: 1,
    isHealthy: true,
    failCount: 0,
    rateLimitResetTime: 0
  }
  const auth: KiroAuthDetails = {
    authMethod: 'idc',
    region: account.region,
    oidcRegion: account.oidcRegion,
    access: account.accessToken,
    expires: account.expiresAt,
    refresh: encodeRefreshToken(account)
  }
  const updateFromAuth = mock((acc: ManagedAccount, updated: KiroAuthDetails) => {
    acc.accessToken = updated.access
    acc.expiresAt = updated.expires
  })
  const markUnhealthy = mock((acc: ManagedAccount, reason: string) => {
    acc.isHealthy = false
    acc.unhealthyReason = reason
  })
  const manager = { updateFromAuth, markUnhealthy }
  const repo = {
    invalidateCache() {},
    async findAll() {
      return []
    }
  }
  const config = {
    token_expiry_buffer_ms: 120_000,
    auto_sync_kiro_cli: false,
    account_selection_strategy: 'sticky'
  } as const
  const makeRefresher = () =>
    new TokenRefresher(config, manager as any, async () => {}, repo as any)
  return { account, auth, makeRefresher, updateFromAuth, markUnhealthy }
}

test('startup and request refreshes share one OIDC exchange against the session region', async () => {
  const { account, auth, makeRefresher, updateFromAuth } = fixture()
  const send = mock(async (_url: string) => Response.json({ accessToken: 'renewed' }))
  globalThis.fetch = send as any

  const [proactive, forced] = await Promise.all([
    makeRefresher().refreshIfNeeded(account, auth, () => {}),
    makeRefresher().forceRefresh(account, auth)
  ])
  expect(proactive).toMatchObject({ account: { accessToken: 'renewed' }, shouldContinue: false })
  expect(forced).toBe('refreshed')
  expect(send).toHaveBeenCalledTimes(1)
  expect(send.mock.calls[0]?.[0]).toBe('https://oidc.us-west-2.amazonaws.com/token')
  expect(updateFromAuth).toHaveBeenCalledTimes(1)
})

test('an invalid_request refresh rejection marks the credential as permanently dead', async () => {
  const { account, auth, makeRefresher, markUnhealthy } = fixture()
  globalThis.fetch = mock(async () =>
    Response.json({ error: 'invalid_request' }, { status: 400 })
  ) as any

  expect(await makeRefresher().forceRefresh(account, auth)).toBe('rejected')
  expect(markUnhealthy).toHaveBeenCalledWith(account, 'InvalidTokenException: invalid_request')
})

test('a dropped connection is retried without damaging account health', async () => {
  const { account, auth, makeRefresher, markUnhealthy } = fixture()
  const send = mock(async () => {
    throw new TypeError('socket disconnected')
  })
  globalThis.fetch = send as any

  expect(await makeRefresher().forceRefresh(account, auth)).toBe('transient')
  expect(send).toHaveBeenCalledTimes(3)
  expect(markUnhealthy).not.toHaveBeenCalled()
  expect(account.isHealthy).toBe(true)
})

test('desktop refresh uses the fixed us-east-1 host for a European account', async () => {
  const { auth } = fixture()
  const send = mock(async (_url: string) => Response.json({ accessToken: 'renewed' }))
  globalThis.fetch = send as any

  await refreshAccessToken({ ...auth, authMethod: 'desktop', refresh: 'desktop-refresh|desktop' })
  expect(send.mock.calls[0]?.[0]).toBe('https://prod.us-east-1.auth.desktop.kiro.dev/refreshToken')
})
