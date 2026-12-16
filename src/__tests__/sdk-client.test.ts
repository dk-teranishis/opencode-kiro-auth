import { GenerateAssistantResponseCommand } from '@aws/codewhisperer-streaming-client'
import { describe, expect, spyOn, test } from 'bun:test'
import { acquireSdkClient, clearSdkClientCache, createSdkClient } from '../plugin/sdk-client'
import type { KiroAuthDetails } from '../plugin/types'

function auth(): KiroAuthDetails {
  return {
    refresh: 'refresh-token',
    access: 'access-token',
    expires: Date.now() + 3600000,
    authMethod: 'idc',
    region: 'us-east-1',
    email: 'user@example.com'
  }
}

async function captureRequest(client: ReturnType<typeof createSdkClient>) {
  let capturedRequest: any

  client.middlewareStack.add(
    () => async (args: any) => {
      capturedRequest = args.request
      throw new Error('captured-request')
    },
    { step: 'finalizeRequest', name: 'captureRequest', priority: 'high' }
  )

  const command = new GenerateAssistantResponseCommand({
    conversationState: {
      chatTriggerType: 'MANUAL',
      conversationId: 'test-conversation',
      currentMessage: {
        userInputMessage: {
          content: 'hello',
          modelId: 'claude-opus-4.7',
          origin: 'AI_EDITOR'
        }
      }
    }
  })

  await client.send(command).catch((error) => {
    if (error.message !== 'captured-request') throw error
  })

  const bodyText =
    typeof capturedRequest.body === 'string'
      ? capturedRequest.body
      : Buffer.from(capturedRequest.body).toString('utf8')

  return {
    body: JSON.parse(bodyText),
    request: { headers: capturedRequest.headers, bodyText }
  }
}

describe('SDK client', () => {
  test('isolates sessions and defers destroying a replaced client until the last response ends', () => {
    clearSdkClientCache()
    const client = createSdkClient(auth(), 'us-east-1', undefined, 'one')
    const destroy = spyOn(client, 'destroy')
    const releaseFirst = acquireSdkClient(client)
    const releaseLast = acquireSdkClient(client)
    try {
      expect(createSdkClient(auth(), 'us-east-1', undefined, 'one')).toBe(client)
      expect(createSdkClient(auth(), 'us-east-1', undefined, 'two')).not.toBe(client)
      const rotatedAuth = { ...auth(), access: 'new-token' }
      expect(createSdkClient(rotatedAuth, 'us-east-1', undefined, 'one')).not.toBe(client)
      releaseFirst()
      releaseFirst()
      clearSdkClientCache()
      expect(destroy).not.toHaveBeenCalled()
      releaseLast()
      expect(destroy).toHaveBeenCalledTimes(1)
    } finally {
      releaseFirst()
      releaseLast()
      destroy.mockRestore()
      clearSdkClientCache()
    }
  })

  test('uses Kiro CLI-style standard SDK retries for throttling', async () => {
    clearSdkClientCache()

    const client = createSdkClient(auth(), 'us-east-1')

    expect(await client.config.maxAttempts()).toBe(3)
    const retryMode = client.config.retryMode
    expect(typeof retryMode === 'function' ? await retryMode() : retryMode).toBe('standard')

    clearSdkClientCache()
  })

  test('injects the complete model fields before content-length is computed', async () => {
    clearSdkClientCache()

    const fields = { output_config: { effort: 'max' }, max_tokens: 1024 } as const
    const client = createSdkClient(auth(), 'us-east-1', fields)
    const { body, request } = await captureRequest(client)

    expect(body.additionalModelRequestFields).toEqual(fields)
    expect(Number(request.headers['content-length'])).toBe(Buffer.byteLength(request.bodyText))

    clearSdkClientCache()
  })

  test('omits additionalModelRequestFields when no effort is set', async () => {
    clearSdkClientCache()

    const client = createSdkClient(auth(), 'us-east-1')
    const { body } = await captureRequest(client)

    expect(body.additionalModelRequestFields).toBeUndefined()

    clearSdkClientCache()
  })

  test('injects xhigh, the level that was previously unreachable', async () => {
    clearSdkClientCache()

    const client = createSdkClient(auth(), 'us-east-1', { output_config: { effort: 'xhigh' } })
    const { body, request } = await captureRequest(client)

    expect(body.additionalModelRequestFields.output_config.effort).toBe('xhigh')
    expect(Number(request.headers['content-length'])).toBe(Buffer.byteLength(request.bodyText))

    clearSdkClientCache()
  })

  test('does not reuse a cached client across different effort levels', () => {
    clearSdkClientCache()

    const max = createSdkClient(auth(), 'us-east-1', { output_config: { effort: 'max' } })
    const xhigh = createSdkClient(auth(), 'us-east-1', { output_config: { effort: 'xhigh' } })
    const maxAgain = createSdkClient(auth(), 'us-east-1', { output_config: { effort: 'max' } })

    expect(xhigh).not.toBe(max)
    expect(maxAgain).toBe(max)

    clearSdkClientCache()
  })
})
