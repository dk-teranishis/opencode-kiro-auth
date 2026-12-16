import { CodeWhispererStreamingClient } from '@aws/codewhisperer-streaming-client'
import { afterAll, describe, expect, mock, spyOn, test } from 'bun:test'
import { clearSdkClientCache } from '../plugin/sdk-client.js'

let sendCalls = 0
let apiResponseLogCalls = 0
let sdkErrorMessage = 'The bearer token included in the request is invalid'
let sdkErrorName = 'ForbiddenException'
let sdkHttpStatus = 403
let sdkReply: ((attempt: number, command: any) => Promise<any>) | undefined

mock.module('../plugin/logger.js', () => ({
  debug: () => {},
  error: () => {},
  getTimestamp: () => '2026-07-22T00:00:00.000Z',
  log: () => {},
  logApiError: () => {},
  logApiRequest: () => {},
  logApiResponse: () => {
    apiResponseLogCalls++
  },
  warn: () => {}
}))

const sendSpy = spyOn(CodeWhispererStreamingClient.prototype, 'send').mockImplementation(
  async (command: any) => {
    sendCalls++
    if (sdkReply) return sdkReply(sendCalls, command)
    const error: any = new Error(sdkErrorMessage)
    error.name = sdkErrorName
    error.$metadata = { httpStatusCode: sdkHttpStatus }
    throw error
  }
)

const { RequestHandler } = await import('../core/request/request-handler.js')
const { modelCatalog } = await import('../plugin/model-catalog.js')
const catalogSpy = spyOn(modelCatalog, 'refresh').mockResolvedValue(undefined)

afterAll(() => {
  clearSdkClientCache()
  sendSpy.mockRestore()
  catalogSpy.mockRestore()
})

function createHarness() {
  clearSdkClientCache()
  sendCalls = 0
  sdkReply = undefined
  apiResponseLogCalls = 0

  const account: any = {
    id: 'account-1',
    email: 'user@example.com',
    authMethod: 'idc',
    region: 'us-east-1',
    refreshToken: 'refresh-token',
    accessToken: 'stale-access-token',
    expiresAt: Date.now() + 60_000,
    isHealthy: true,
    failCount: 0,
    usedCount: 0,
    limitCount: 0
  }

  const accountManager: any = {
    getAccounts: () => [account],
    getAccountCount: () => 1,
    toAuthDetails: (selected: any) => ({
      access: selected.accessToken,
      refresh: selected.refreshToken,
      expires: selected.expiresAt,
      authMethod: selected.authMethod,
      region: selected.region,
      email: selected.email
    })
  }

  const repository: any = {
    batchSave: async () => {},
    save: async () => {},
    invalidateCache: () => {},
    findAll: async () => [account]
  }

  const config: any = {
    max_request_iterations: 5,
    request_timeout_ms: 5_000,
    rate_limit_max_retries: 2,
    rate_limit_retry_delay_ms: 1,
    token_expiry_buffer_ms: 0,
    auto_sync_kiro_cli: false,
    account_selection_strategy: 'sticky',
    enable_log_api_request: true
  }

  const handler: any = new RequestHandler(accountManager, config, repository)
  let forceRefreshCalls = 0
  let selectionCalls = 0

  handler.accountSelector = {
    selectHealthyAccount: async () => {
      selectionCalls++
      return account
    }
  }
  handler.tokenRefresher = {
    refreshIfNeeded: async (selected: any) => ({ account: selected, shouldContinue: false }),
    forceRefresh: async () => {
      forceRefreshCalls++
      return 'refreshed'
    }
  }
  const prepareSdkRequest = handler.prepareSdkRequest.bind(handler)
  handler.prepareSdkRequest = () => ({
    region: 'us-east-1',
    effort: undefined,
    conversationState: {},
    profileArn: undefined,
    conversationId: 'conversation-1',
    streaming: false,
    effectiveModel: 'claude-sonnet-4-5'
  })

  return {
    handler,
    config,
    account,
    prepareSdkRequest,
    getForceRefreshCalls: () => forceRefreshCalls,
    getSelectionCalls: () => selectionCalls
  }
}

function request(handler: any) {
  return handler.handle(
    'https://q.us-east-1.amazonaws.com/models/claude-sonnet-4-5',
    { body: '{}' },
    () => {}
  )
}

describe('RequestHandler SDK error recovery', () => {
  test('forces one refresh, retries once, then applies permanent bearer failure handling', async () => {
    sdkErrorMessage = 'The bearer token included in the request is invalid'
    sdkErrorName = 'ForbiddenException'
    sdkHttpStatus = 403
    const { handler, getForceRefreshCalls } = createHarness()

    const response = await request(handler)
    expect(response.status).toBe(403)
    expect(await response.json()).toEqual({
      error: { message: `Kiro: ${sdkErrorMessage}`, type: 'kiro_error' }
    })

    expect(sendCalls).toBe(2)
    expect(getForceRefreshCalls()).toBe(1)
    expect(apiResponseLogCalls).toBe(2)
  })

  test('returns a context-length response for SDK input overflow', async () => {
    sdkErrorMessage = 'Input is too long for this model'
    sdkErrorName = 'ValidationException'
    sdkHttpStatus = 400
    const { handler, getForceRefreshCalls } = createHarness()

    const response = await request(handler)

    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({
      error: {
        message: 'input is too long for requested model',
        type: 'invalid_request_error',
        code: 'context_length_exceeded'
      }
    })
    expect(sendCalls).toBe(1)
    expect(getForceRefreshCalls()).toBe(0)
  })

  test('starts sign-in when the only refresh token is rejected', async () => {
    sdkErrorMessage = 'The bearer token included in the request is invalid'
    sdkErrorName = 'ForbiddenException'
    sdkHttpStatus = 403
    const { handler, account } = createHarness()
    const signIn = mock(async () => false)
    handler.reauthenticate = signIn
    handler.tokenRefresher.forceRefresh = async () => {
      account.isHealthy = false
      account.unhealthyReason = 'InvalidTokenException: invalid_request'
      return 'rejected'
    }

    const response = await request(handler)
    expect(response.status).toBe(401)
    expect((await response.json()).error.message).toContain('Sign in to Kiro again')
    expect(signIn).toHaveBeenCalledTimes(1)
    expect(sendCalls).toBe(1)
  })

  test('retries a pre-output error and HTTP 503 on the same account and conversation', async () => {
    const { handler, account, getSelectionCalls } = createHarness()
    handler.sleep = async () => {}
    const existingPrepare = handler.prepareSdkRequest
    handler.prepareSdkRequest = () => ({
      ...existingPrepare(),
      streaming: true,
      conversationState: { conversationId: `conversation-${getSelectionCalls()}` }
    })
    const ids: string[] = []
    sdkReply = async (attempt, command) => {
      ids.push(command.input.conversationState.conversationId)
      if (attempt === 2) {
        throw Object.assign(new Error('Service unavailable'), {
          $metadata: { httpStatusCode: 503 }
        })
      }
      return {
        generateAssistantResponseResponse: (async function* () {
          if (attempt === 1) yield { error: { message: 'MODEL_TEMPORARILY_UNAVAILABLE' } }
          else yield { assistantResponseEvent: { content: 'The stream recovered.' } }
        })()
      }
    }
    const response = await request(handler)
    expect(response.status).toBe(200)
    expect(await response.text()).toContain('[DONE]')
    expect(ids).toEqual(['conversation-1', 'conversation-1', 'conversation-1'])
    expect(getSelectionCalls()).toBe(1)
    expect(account.failCount).toBe(0)
  })

  test('books streamed credits once for the account that served the host session', async () => {
    const { handler, config, account } = createHarness()
    config.usage_tracking_enabled = true
    const prepare = handler.prepareSdkRequest
    handler.prepareSdkRequest = () => ({ ...prepare(), streaming: true })
    const recordResponse = mock(() => {})
    handler.usageTracker = { syncUsage: () => {}, recordResponse }
    sdkReply = async () => ({
      generateAssistantResponseResponse: (async function* () {
        yield { assistantResponseEvent: { content: 'Response' } }
        yield { meteringEvent: { usage: 0.25 } }
        yield { meteringEvent: { usage: 1.5 } }
      })()
    })
    const response = await handler.handle(
      'https://q.us-east-1.amazonaws.com/models/claude-sonnet-4-5',
      { body: '{}' },
      () => {},
      'session-meter-test'
    )
    expect(recordResponse).not.toHaveBeenCalled()
    expect(await response.text()).toContain('[DONE]')
    expect(recordResponse).toHaveBeenCalledTimes(1)
    expect(recordResponse).toHaveBeenCalledWith(
      'session-meter-test',
      account.id,
      1.75,
      expect.any(Number)
    )
  })

  test('hands the first payload overflow to host compaction, then sends a trimmed request', async () => {
    const { handler, config, prepareSdkRequest } = createHarness()
    config.max_payload_bytes = 600
    handler.prepareSdkRequest = prepareSdkRequest
    sdkReply = async (_attempt, command) => {
      expect(command.input.conversationState.history).toBeUndefined()
      return { generateAssistantResponseResponse: (async function* () {})() }
    }
    const body = JSON.stringify({
      messages: [
        { role: 'user', content: 'é'.repeat(400) },
        { role: 'assistant', content: 'older response' },
        { role: 'user', content: 'current request' }
      ]
    })
    const send = () =>
      handler.handle(
        'https://q.us-east-1.amazonaws.com/chat/completions',
        { body },
        () => {},
        'payload-test'
      )
    const first = await send()
    expect(first.status).toBe(400)
    expect((await first.json()).error).toMatchObject({
      code: 'context_length_exceeded',
      message: expect.stringContaining('prompt is too long')
    })
    expect(sendCalls).toBe(0)
    const second = await send()
    expect(second.status).toBe(200)
    await second.text()
    expect(sendCalls).toBe(1)
  })
})
