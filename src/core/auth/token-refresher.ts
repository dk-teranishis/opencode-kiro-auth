import type { AccountRepository } from '../../infrastructure/database/account-repository'
import { accessTokenExpired, decodeRefreshToken } from '../../kiro/auth'
import type { AccountManager } from '../../plugin/accounts'
import { KiroTokenRefreshError } from '../../plugin/errors'
import { isPermanentError } from '../../plugin/health'
import * as logger from '../../plugin/logger'
import { refreshAccessToken } from '../../plugin/token'
import type { KiroAuthDetails, ManagedAccount } from '../../plugin/types'

type ToastFunction = (message: string, variant: 'info' | 'warning' | 'success' | 'error') => void

interface TokenRefresherConfig {
  token_expiry_buffer_ms: number
  auto_sync_kiro_cli: boolean
  account_selection_strategy: 'sticky' | 'round-robin' | 'lowest-usage'
}

type RefreshExchange = { auth: KiroAuthDetails } | { error: unknown }
export type ForceRefreshOutcome = 'refreshed' | 'unchanged' | 'transient' | 'rejected'

function isRetryable(error: unknown): boolean {
  const code = error instanceof KiroTokenRefreshError ? error.code : undefined
  return !!code && /^(NETWORK_ERROR|HTTP_(408|429|5\d\d))$/.test(code)
}

function rejectedCredentialReason(error: unknown): string | undefined {
  if (!(error instanceof KiroTokenRefreshError) || isRetryable(error)) return
  if (isPermanentError(error.code)) return error.code
  if (isPermanentError(error.message)) return error.message
  // IDC calls a dead refresh token "invalid_request", including when only text is returned.
  if (
    (typeof error.code === 'string' && /(^|#)invalid_request$/i.test(error.code)) ||
    /^Refresh failed:\s*invalid request[.!]?$/i.test(error.message)
  )
    return 'InvalidTokenException: invalid_request'
}

export class TokenRefresher {
  private static inFlightByAccount = new Map<string, Promise<RefreshExchange>>()

  constructor(
    private config: TokenRefresherConfig,
    private accountManager: AccountManager,
    private syncFromKiroCli: () => Promise<void>,
    private repository: AccountRepository
  ) {}

  async refreshIfNeeded(
    account: ManagedAccount,
    auth: KiroAuthDetails,
    showToast: ToastFunction
  ): Promise<{ account: ManagedAccount; shouldContinue: boolean }> {
    if (!accessTokenExpired(auth, this.config.token_expiry_buffer_ms)) {
      return { account, shouldContinue: false }
    }

    const exchange = await this.refresh(account, auth)
    if ('auth' in exchange) {
      this.applyRefresh(account, exchange.auth)
      return { account, shouldContinue: false }
    }
    if (isRetryable(exchange.error)) {
      showToast(
        'Kiro sign-in could not be refreshed — the service is temporarily unavailable. Retrying.',
        'warning'
      )
      return { account, shouldContinue: true }
    }
    if (this.disableRejectedAccount(account, exchange.error)) {
      return { account, shouldContinue: true }
    }
    throw exchange.error
  }

  async forceRefresh(account: ManagedAccount, auth: KiroAuthDetails): Promise<ForceRefreshOutcome> {
    const exchange = await this.refresh(account, auth)
    if ('auth' in exchange) {
      this.applyRefresh(account, exchange.auth)
      return exchange.auth.access === auth.access ? 'unchanged' : 'refreshed'
    }
    if (isRetryable(exchange.error)) return 'transient'
    return this.disableRejectedAccount(account, exchange.error) ? 'rejected' : 'unchanged'
  }

  private refresh(account: ManagedAccount, auth: KiroAuthDetails): Promise<RefreshExchange> {
    const existing = TokenRefresher.inFlightByAccount.get(account.id)
    if (existing) return existing

    const inFlight = this.exchange(account, auth).finally(() => {
      TokenRefresher.inFlightByAccount.delete(account.id)
    })
    TokenRefresher.inFlightByAccount.set(account.id, inFlight)
    return inFlight
  }

  private applyRefresh(account: ManagedAccount, auth: KiroAuthDetails): void {
    if (
      account.accessToken !== auth.access ||
      account.expiresAt !== auth.expires ||
      account.refreshToken !== decodeRefreshToken(auth.refresh).refreshToken
    ) {
      this.accountManager.updateFromAuth(account, auth)
    }
    this.repository.invalidateCache()
  }

  private disableRejectedAccount(account: ManagedAccount, error: unknown): boolean {
    const reason = rejectedCredentialReason(error)
    if (!reason) return false
    if (account.isHealthy || account.unhealthyReason !== reason) {
      this.accountManager.markUnhealthy(account, reason)
      this.repository.invalidateCache()
    }
    return true
  }

  private async exchange(account: ManagedAccount, auth: KiroAuthDetails): Promise<RefreshExchange> {
    if (
      account.accessToken !== auth.access &&
      !accessTokenExpired(this.accountManager.toAuthDetails(account))
    ) {
      return { auth: this.accountManager.toAuthDetails(account) }
    }

    let error: unknown
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        return { auth: await refreshAccessToken(auth) }
      } catch (e) {
        error = e
        if (!isRetryable(e) || attempt === 2) break
        await new Promise((resolve) => setTimeout(resolve, 100 * 2 ** attempt))
      }
    }

    try {
      if (this.config.auto_sync_kiro_cli) await this.syncFromKiroCli()
      this.repository.invalidateCache()
      const synced = (await this.repository.findAll()).find(
        (a: ManagedAccount) => a.id === account.id
      )
      if (synced?.isHealthy) {
        const recovered = this.accountManager.toAuthDetails(synced)
        if (
          recovered.access !== auth.access &&
          !accessTokenExpired(recovered, this.config.token_expiry_buffer_ms)
        ) {
          logger.debug('Recovered newer Kiro credentials from disk')
          return { auth: recovered }
        }
        if (recovered.refresh !== auth.refresh || recovered.oidcRegion !== auth.oidcRegion) {
          // The old token/host failed; don't condemn a replacement not yet tried.
          return { auth: await refreshAccessToken(recovered) }
        }
      }
    } catch (e) {
      logger.warn('Kiro credential recovery failed; leaving account healthy', e)
      return {
        error:
          e instanceof KiroTokenRefreshError
            ? e
            : new KiroTokenRefreshError('Could not check saved credentials', 'NETWORK_ERROR')
      }
    }
    return { error }
  }
}
