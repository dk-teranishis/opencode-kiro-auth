import { GenerateAssistantResponseCommand } from '@aws/codewhisperer-streaming-client'
import type { AccountRepository } from '../../infrastructure/database/account-repository'
import type { AccountManager } from '../../plugin/accounts'
import type { KiroConfig } from '../../plugin/config'
import { isPermanentError } from '../../plugin/health'
import { kiroHeaders } from '../../plugin/http-headers'
import * as logger from '../../plugin/logger'
import { transformToSdkRequest, type PreparedSdkRequest } from '../../plugin/request'
import { acquireSdkClient, createSdkClient } from '../../plugin/sdk-client'
import { createCreditMeter } from '../../plugin/streaming/credit-meter'
import { idleWatchdogOptions } from '../../plugin/streaming/idle-watchdog'
import { syncFromKiroCli } from '../../plugin/sync/kiro-cli'
import type { KiroAuthDetails, ManagedAccount } from '../../plugin/types'
import { AccountSelector } from '../account/account-selector'
import { UsageTracker } from '../account/usage-tracker'
import { TokenRefresher } from '../auth/token-refresher'
import { ErrorHandler } from './error-handler'
import { resolveKiroUrl } from './kiro-url'
import { ResponseHandler, TransientStreamError } from './response-handler'
import { RetryStrategy } from './retry-strategy'

type ToastFunction = (message: string, variant: 'info' | 'warning' | 'success' | 'error') => void

const REAUTH_FAILURE_COOLDOWN_MS = 60000
const SIGN_IN_REQUIRED = 'Kiro: your session has expired. Sign in to Kiro again and retry.'
let rewriteLogged = false

function errorResponse(status: number, message: string, code?: string): Response {
  return Response.json(
    {
      error: { message, type: code ? 'invalid_request_error' : 'kiro_error', ...(code && { code }) }
    },
    { status }
  )
}

export class RequestHandler {
  private accountSelector: AccountSelector
  private tokenRefresher: TokenRefresher
  private errorHandler: ErrorHandler
  private responseHandler: ResponseHandler
  private usageTracker: UsageTracker
  private retryStrategy: RetryStrategy
  private reauthInFlight: Promise<boolean> | null = null
  private lastFailedReauthAt = 0
  private overCapConversations = new Map<string, number>()
  private static kiroRequestQueue: Promise<void> = Promise.resolve()

  constructor(
    private accountManager: AccountManager,
    private config: KiroConfig,
    private repository: AccountRepository,
    private reauthenticate?: () => Promise<boolean>
  ) {
    this.accountSelector = new AccountSelector(accountManager, config, syncFromKiroCli, repository)
    this.tokenRefresher = new TokenRefresher(config, accountManager, syncFromKiroCli, repository)
    this.errorHandler = new ErrorHandler(config, accountManager, repository)
    this.responseHandler = new ResponseHandler(idleWatchdogOptions(config.stream_idle_timeout_ms))
    this.usageTracker = new UsageTracker(config, accountManager, repository)
    this.retryStrategy = new RetryStrategy(config)
  }

  async handle(
    input: RequestInfo | URL,
    init: RequestInit | undefined,
    showToast: ToastFunction,
    sessionId?: string
  ): Promise<Response> {
    const incoming = input instanceof Request ? input.url : String(input)
    const url = resolveKiroUrl(incoming)

    if (!url) {
      return fetch(input, init)
    }
    if (url !== incoming && !rewriteLogged) {
      rewriteLogged = true
      logger.log(
        `[URL] request URL was rewritten; using ${new URL(url).host} (arrived via ${new URL(incoming).host})`
      )
    }

    let body: any
    try {
      const raw =
        typeof init?.body === 'string'
          ? init.body
          : init?.body != null || input instanceof Request
            ? await new Request(input, init).text()
            : ''
      body = raw ? JSON.parse(raw) : {}
    } catch {
      return errorResponse(400, 'Kiro: expected a JSON request body')
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return errorResponse(400, 'Kiro: expected a JSON request object')
    }
    const headers = new Headers(
      init?.headers ?? (input instanceof Request ? input.headers : undefined)
    )
    const session = sessionId || headers.get('x-opencode-session') || undefined
    const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined)

    logger.log('Kiro request intercepted', {
      streaming: Boolean(body.stream),
      model: this.extractModel(url) || body.model
    })
    return this.enqueueKiroRequest(() =>
      this.handleKiroRequest(url, body, showToast, session, signal)
    )
  }

  private async enqueueKiroRequest<T>(run: () => Promise<T>): Promise<T> {
    const previous = RequestHandler.kiroRequestQueue
    let release!: () => void

    RequestHandler.kiroRequestQueue = new Promise((resolve) => {
      release = resolve
    })

    await previous.catch(() => {})

    try {
      return await run()
    } finally {
      release()
    }
  }

  private async handleKiroRequest(
    url: string,
    body: any,
    showToast: ToastFunction,
    sessionId?: string,
    signal?: AbortSignal
  ): Promise<Response> {
    const model =
      this.extractModel(url) ||
      (typeof body.model === 'string' && body.model) ||
      'claude-sonnet-4-5'
    logger.log('Kiro SDK request starting', { model, streaming: Boolean(body.stream) })
    const think =
      model.endsWith('-thinking') || !!body.providerOptions?.thinkingConfig || !!body.thinkingConfig
    const budget =
      body.providerOptions?.thinkingConfig?.thinkingBudget ||
      body.thinkingConfig?.thinkingBudget ||
      body.thinkingConfig?.budget_tokens ||
      20000

    let retry = 0
    let bearerRetried = false
    let consecutiveNullAccounts = 0
    let transientAttempt: { account: ManagedAccount; prepared: PreparedSdkRequest } | undefined
    const retryContext = this.retryStrategy.createContext()

    while (true) {
      signal?.throwIfAborted()
      const check = this.retryStrategy.shouldContinue(retryContext)
      if (!check.canContinue) {
        return errorResponse(504, check.error ?? 'Kiro request timeout')
      }

      if (this.allAccountsPermanentlyUnhealthy()) {
        const reauthed = await this.triggerReauth(showToast)
        if (!reauthed) return errorResponse(401, SIGN_IN_REQUIRED)
        continue
      }

      let acc: ManagedAccount | null
      try {
        acc =
          transientAttempt?.account ?? (await this.accountSelector.selectHealthyAccount(showToast))
      } catch (e) {
        if (!(e instanceof Error && e.message.includes('reauth required'))) throw e
        if (!(await this.triggerReauth(showToast))) return errorResponse(401, SIGN_IN_REQUIRED)
        continue
      }
      if (!acc) {
        consecutiveNullAccounts++
        const backoffDelay = Math.min(1000 * Math.pow(2, consecutiveNullAccounts - 1), 10000)
        await this.sleep(backoffDelay)
        continue
      }

      consecutiveNullAccounts = 0
      const authStartedAt = Date.now()
      const tokenResult = await this.tokenRefresher.refreshIfNeeded(
        acc,
        this.accountManager.toAuthDetails(acc),
        showToast
      )
      if (tokenResult.shouldContinue) {
        if (transientAttempt && isPermanentError(acc.unhealthyReason)) transientAttempt = undefined
        await this.sleep(500)
        continue
      }
      const auth = this.accountManager.toAuthDetails(tokenResult.account)
      const prepStartedAt = Date.now()

      let sdkPrep: PreparedSdkRequest
      try {
        sdkPrep =
          transientAttempt?.prepared ??
          this.prepareSdkRequest(
            body,
            model,
            auth,
            think,
            budget,
            showToast,
            sessionId,
            tokenResult.account.id
          )
      } catch (err) {
        return errorResponse(400, `Kiro: ${err instanceof Error ? err.message : String(err)}`)
      }
      transientAttempt = undefined
      const prepMs = Date.now() - prepStartedAt
      const refusal = this.askHostToCompact(sdkPrep)
      if (refusal) return refusal

      const apiTimestamp = this.config.enable_log_api_request ? logger.getTimestamp() : null
      if (apiTimestamp) {
        this.logSdkRequest(sdkPrep, acc, apiTimestamp)
      }
      let closeAttempt: (() => void) | undefined
      try {
        const client = createSdkClient(
          auth,
          sdkPrep.region,
          sdkPrep.additionalModelRequestFields,
          sessionId
        )
        const release = acquireSdkClient(client)
        const headersAbort = new AbortController()
        closeAttempt = () => {
          signal?.removeEventListener('abort', release)
          if (!headersAbort.signal.aborted) headersAbort.abort()
          release()
        }
        signal?.addEventListener('abort', release, { once: true })
        const command = new GenerateAssistantResponseCommand({
          conversationState: sdkPrep.conversationState as any,
          profileArn: sdkPrep.profileArn
        })
        if (this.config.trace) {
          logger.log('[PAYLOAD] Kiro SDK request', {
            model,
            bytes: Buffer.byteLength(JSON.stringify(command.input))
          })
        }

        const sdkRequestStartedAt = Date.now()
        const headerSignal = signal
          ? AbortSignal.any([signal, headersAbort.signal])
          : headersAbort.signal
        const timeout = setTimeout(
          () => headersAbort.abort(),
          Math.max(0, this.config.request_timeout_ms - (Date.now() - retryContext.startTime))
        )
        const sdkResponse = await client
          .send(command, { abortSignal: headerSignal })
          .finally(() => clearTimeout(timeout))
        const headersAt = Date.now()
        logger.log('Kiro SDK response headers received', {
          model,
          latencyMs: headersAt - sdkRequestStartedAt
        })

        if (apiTimestamp) {
          this.logSdkResponse(sdkPrep, apiTimestamp)
        }

        const events = sdkResponse.generateAssistantResponseResponse
        if (this.config.usage_tracking_enabled || this.config.trace) {
          const servedBy = tokenResult.account.id
          const meter = createCreditMeter((credits) => {
            if (this.config.trace) {
              logger.log('[CREDITS] Kiro SDK response', { model, credits })
              logger.log('[TIMING] Kiro SDK response consumed', {
                model,
                durationMs: Date.now() - sdkRequestStartedAt
              })
            }
            this.usageTracker.recordResponse(sessionId, servedBy, credits, headersAt)
          })
          if (events) sdkResponse.generateAssistantResponseResponse = meter.observe(events)
          const close = closeAttempt
          closeAttempt = () => {
            close()
            meter.finish()
          }
        }

        const response = await this.responseHandler.handleSdkSuccess(
          sdkResponse,
          model,
          sdkPrep.conversationId,
          sdkPrep.streaming,
          sdkPrep.toolNameMap,
          sdkRequestStartedAt,
          closeAttempt
        )
        if (this.config.trace) {
          logger.log('[TIMING] Kiro SDK response headers', {
            model,
            authMs: prepStartedAt - authStartedAt,
            prepMs,
            headersMs: headersAt - sdkRequestStartedAt,
            handoffMs: Date.now() - headersAt,
            attempts: sdkResponse.$metadata?.attempts,
            retryDelayMs: sdkResponse.$metadata?.totalRetryDelay
          })
        }
        this.handleSuccessfulRequest(acc)
        this.usageTracker.syncUsage(acc, auth)
        return response
      } catch (e: any) {
        closeAttempt?.()
        signal?.throwIfAborted()
        const httpStatus = e instanceof TransientStreamError ? 503 : e?.$metadata?.httpStatusCode

        if (httpStatus && apiTimestamp) {
          this.logSdkError(sdkPrep, e, acc, apiTimestamp)
        }

        if (httpStatus === 403 && !bearerRetried) {
          const msg = e?.message || ''
          if (
            msg.includes('bearer token included in the request is invalid') ||
            msg.includes('The bearer token included in the request is invalid')
          ) {
            bearerRetried = true
            logger.warn('403 bearer invalid on first attempt, forcing token refresh and retrying')
            const outcome = await this.tokenRefresher.forceRefresh(
              acc,
              this.accountManager.toAuthDetails(acc)
            )
            if (outcome === 'refreshed') {
              transientAttempt = { account: acc, prepared: sdkPrep }
              continue
            }
            if (outcome === 'transient') {
              return errorResponse(
                503,
                'Kiro: the sign-in service is temporarily unavailable; retry shortly.'
              )
            }
            if (outcome === 'unchanged') {
              return errorResponse(
                403,
                'Kiro: the bearer token was rejected and refreshing it returned no replacement.'
              )
            }
            // A rejected refresh has already disabled the account. Try another or start sign-in.
            continue
          }
        }

        if (httpStatus) {
          const mockResponse = new Response(
            JSON.stringify({ message: e.message, __type: e.name, reason: e.reason }),
            {
              status: httpStatus,
              statusText: 'Kiro Error',
              headers: { 'Content-Type': 'application/json' }
            }
          )

          const errorResult = await this.errorHandler.handle(
            e,
            mockResponse,
            acc,
            { retry, bearerRetried },
            showToast
          )

          if (errorResult.shouldRetry) {
            if (errorResult.newContext) {
              retry = errorResult.newContext.retry
              bearerRetried = errorResult.newContext.bearerRetried ?? bearerRetried
            }
            if (errorResult.forceRefresh) {
              await this.tokenRefresher.forceRefresh(acc, this.accountManager.toAuthDetails(acc))
            }
            if (errorResult.backoffMs !== undefined) {
              const started = Date.now()
              await this.sleep(errorResult.backoffMs)
              retryContext.startTime += Date.now() - started
              transientAttempt = { account: acc, prepared: sdkPrep }
            }
            continue
          }

          const errMsg = e?.message || `Kiro Error: ${httpStatus}`
          if (/input is too long/i.test(errMsg)) {
            return errorResponse(
              400,
              'input is too long for requested model',
              'context_length_exceeded'
            )
          }
          if (httpStatus === 402) {
            const counts = acc.limitCount ? ` (${acc.usedCount ?? 0}/${acc.limitCount})` : ''
            return errorResponse(
              402,
              `Kiro: usage limit reached${counts}. Add another account or wait for the monthly reset.`
            )
          }
          return errorResponse(httpStatus, `Kiro: ${errorResult.terminalReason || errMsg}`)
        }

        const networkResult = await this.errorHandler.handleNetworkError(e, { retry }, showToast)

        if (networkResult.shouldRetry) {
          if (networkResult.newContext) {
            retry = networkResult.newContext.retry
          }
          continue
        }

        if (e?.name === 'AbortError') return errorResponse(504, 'Kiro request timeout')
        return errorResponse(502, `Kiro: ${e instanceof Error ? e.message : String(e)}`)
      }
    }
  }

  private extractModel(url: string): string | null {
    return new URL(url).pathname.match(/\/models\/([^/:]+)/)?.[1] || null
  }

  private askHostToCompact(prep: PreparedSdkRequest): Response | undefined {
    const key = prep.conversationKey
    if (!prep.overflow) {
      if (key) this.overCapConversations.delete(key)
      return
    }
    const { bytes, cap, tooLarge } = prep.overflow
    if (tooLarge || !key || (this.overCapConversations.get(key) ?? 0) < Date.now()) {
      if (key) {
        if (this.overCapConversations.size >= 256) {
          const oldest = this.overCapConversations.keys().next().value
          if (oldest !== undefined) this.overCapConversations.delete(oldest)
        }
        this.overCapConversations.set(key, Date.now() + 30 * 60_000)
      }
      return errorResponse(
        400,
        `prompt is too long: ${bytes} bytes exceeds Kiro's ${cap} byte request size limit`,
        'context_length_exceeded'
      )
    }
  }

  private prepareSdkRequest(
    body: any,
    model: string,
    auth: KiroAuthDetails,
    think: boolean,
    budget: number,
    showToast?: ToastFunction,
    sessionId?: string,
    catalogAccountId?: string
  ): PreparedSdkRequest {
    return transformToSdkRequest(body, model, auth, think, budget, showToast, {
      effort: this.config.effort,
      autoEffortMapping: this.config.auto_effort_mapping,
      maxPayloadBytes: this.config.max_payload_bytes,
      sessionId,
      catalogAccountId
    })
  }

  private handleSuccessfulRequest(acc: ManagedAccount): void {
    if (acc.failCount && acc.failCount > 0) {
      if (!isPermanentError(acc.unhealthyReason)) {
        acc.failCount = 0
        acc.isHealthy = true
        delete acc.unhealthyReason
        delete acc.recoveryTime
        this.repository.save(acc).catch(() => {})
      }
    }
  }

  private logSdkRequest(prep: PreparedSdkRequest, acc: ManagedAccount, timestamp: string): void {
    const { additionalModelRequestFields } = prep

    logger.logApiRequest(
      {
        url: `https://q.${prep.region}.amazonaws.com/generateAssistantResponse`,
        method: 'POST',
        headers: kiroHeaders(prep.profileArn),
        body: {
          conversationState: {
            chatTriggerType: prep.conversationState.chatTriggerType,
            conversationId: prep.conversationState.conversationId,
            historyLength: (prep.conversationState as any).history?.length || 0,
            currentMessage: prep.conversationState.currentMessage
          },
          profileArn: prep.profileArn,
          ...(additionalModelRequestFields ? { additionalModelRequestFields } : {})
        },
        conversationId: prep.conversationId,
        model: prep.effectiveModel,
        email: acc.email
      },
      timestamp
    )
  }

  private logSdkResponse(prep: PreparedSdkRequest, timestamp: string): void {
    logger.logApiResponse(
      {
        status: 200,
        statusText: 'OK',
        headers: {},
        conversationId: prep.conversationId,
        model: prep.effectiveModel
      },
      timestamp
    )
  }

  private logSdkError(
    prep: PreparedSdkRequest,
    error: any,
    acc: ManagedAccount,
    apiTimestamp: string
  ): void {
    const status = error?.$metadata?.httpStatusCode || 0
    const rData = {
      status,
      statusText: error?.name || 'Error',
      headers: {},
      error: `Kiro Error: ${status} - ${error?.message || 'Unknown'}`,
      conversationId: prep.conversationId,
      model: prep.effectiveModel
    }
    if (!this.config.enable_log_api_request) {
      logger.logApiError(
        {
          url: `https://q.${prep.region}.amazonaws.com/generateAssistantResponse`,
          method: 'POST',
          headers: {},
          body: null,
          conversationId: prep.conversationId,
          model: prep.effectiveModel,
          email: acc.email
        },
        rData,
        logger.getTimestamp()
      )
    } else {
      logger.logApiResponse(rData, apiTimestamp)
    }
  }

  private async triggerReauth(showToast: ToastFunction): Promise<boolean> {
    if (!this.reauthenticate) return false

    const cooldownRemaining = REAUTH_FAILURE_COOLDOWN_MS - (Date.now() - this.lastFailedReauthAt)
    if (cooldownRemaining > 0) {
      showToast(
        'Recent re-authentication failed. Please complete authentication manually.',
        'error'
      )
      return false
    }

    if (this.reauthInFlight) {
      return this.reauthInFlight
    }

    this.reauthInFlight = this.performReauth(showToast)
    const success = await this.reauthInFlight.finally(() => {
      this.reauthInFlight = null
    })
    if (!success) this.lastFailedReauthAt = Date.now()
    return success
  }

  private async performReauth(showToast: ToastFunction): Promise<boolean> {
    const reauthenticate = this.reauthenticate
    if (!reauthenticate) return false

    try {
      showToast('Session expired. Re-authenticating...', 'warning')
      if (!(await reauthenticate())) return false

      this.repository.invalidateCache()
      const accounts = await this.repository.findAll()
      for (const acc of accounts) {
        this.accountManager.addAccount(acc)
      }

      if (!this.hasUsableAccount(accounts)) {
        logger.warn('Re-auth completed but no usable Kiro account was found')
        showToast('Re-authentication completed but no usable Kiro account was found.', 'error')
        return false
      }

      showToast('Re-authentication successful.', 'success')
      return true
    } catch (e) {
      logger.error('Re-auth failed', e instanceof Error ? e : new Error(String(e)))
      return false
    }
  }

  private hasUsableAccount(accounts: ManagedAccount[]): boolean {
    const now = Date.now()
    return accounts.some(
      (acc) => acc.isHealthy && acc.expiresAt > now && !isPermanentError(acc.unhealthyReason)
    )
  }

  private allAccountsPermanentlyUnhealthy(): boolean {
    const accounts = this.accountManager.getAccounts()
    if (accounts.length === 0) {
      return false
    }
    return accounts.every((acc) => !acc.isHealthy && isPermanentError(acc.unhealthyReason))
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms))
  }
}
