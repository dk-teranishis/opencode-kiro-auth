import { expect, spyOn, test } from 'bun:test'
import { modelCatalog, parseModelCatalog } from '../plugin/model-catalog.js'
import { wireJson } from '../plugin/request-integrity.js'
import { transformToCodeWhisperer, transformToSdkRequest } from '../plugin/request.js'
import type { KiroAuthDetails } from '../plugin/types.js'

const model = 'claude-sonnet-4-5'
const auth: KiroAuthDetails = {
  access: 'token',
  refresh: 'refresh',
  expires: Number.MAX_SAFE_INTEGER,
  authMethod: 'idc',
  region: 'us-east-1'
}
const user = (content: unknown) => ({ role: 'user', content })
const assistant = (content: unknown) => ({ role: 'assistant', content })
const tool = (tool_call_id: string) => ({ role: 'tool', tool_call_id, content: tool_call_id })
const call = (id: string) => ({ id, function: { name: 'lookup', arguments: '{}' } })
const png = { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,iVBORw0KGgo=' } }
const pdf = {
  type: 'file',
  file: { filename: 'a + b.pdf', file_data: 'data:application/pdf;base64,JVBERg==' }
}
const prep = (messages: unknown[], config?: { maxPayloadBytes?: number; sessionId?: string }) =>
  transformToSdkRequest({ messages }, model, auth, false, undefined, undefined, config)

test('builds native GPT fields from explicit variants without leaking unsupported Astra off', () => {
  const body = { messages: [user('hello')], reasoning_effort: 'xhigh', max_tokens: 2048 }
  const astra = transformToSdkRequest(body, 'gpt-6.2-astra', auth)
  expect(astra.additionalModelRequestFields).toEqual({ reasoning: { effort: 'xhigh' } })
  expect(astra.conversationState.currentMessage.userInputMessage?.content).not.toContain(
    '<thinking_mode>'
  )
  const off = { ...body, reasoning_effort: 'none' }
  expect(
    transformToSdkRequest(off, 'gpt-6.2-astra', auth).additionalModelRequestFields
  ).toBeUndefined()
  expect(transformToSdkRequest(off, 'gpt-6-luna', auth).additionalModelRequestFields).toEqual({
    reasoning: { effort: 'none' }
  })
})

test('uses only the selected account catalog when preparing request fields', () => {
  const catalog = parseModelCatalog({
    models: [
      {
        modelId: 'claude-fable-5.2',
        additionalModelRequestFieldsSchema: {
          properties: {
            reasoning: { properties: { effort: { enum: ['low', 'high', 'max'] } } },
            max_tokens: { type: 'integer', maximum: 10240 }
          }
        }
      }
    ]
  })
  const get = spyOn(modelCatalog, 'get').mockImplementation((_, id) =>
    id === 'selected' ? catalog : undefined
  )
  const refresh = spyOn(modelCatalog, 'refresh').mockResolvedValue(undefined)
  const body = {
    messages: [user('hello')],
    reasoning_effort: 'xhigh',
    max_completion_tokens: 20000
  }
  const prepare = (catalogAccountId: string) =>
    transformToSdkRequest(body, 'claude-fable-5-2-thinking', auth, true, undefined, undefined, {
      catalogAccountId
    })
  try {
    expect(prepare('selected').additionalModelRequestFields).toEqual({
      reasoning: { effort: 'high' },
      max_tokens: 10240
    })
    expect(prepare('other').additionalModelRequestFields).toEqual({
      output_config: { effort: 'xhigh' }
    })
    expect(refresh).toHaveBeenCalledWith(auth, 'selected')
    expect(refresh).toHaveBeenCalledWith(auth, 'other')
  } finally {
    get.mockRestore()
    refresh.mockRestore()
  }
})

test('drops orphan calls and results without mutating the input or losing valid parallel results', () => {
  const input = [
    user([{ type: 'text', text: 'one' }]),
    user([{ type: 'text', text: 'two' }]),
    { ...assistant(null), tool_calls: [call('left'), call('orphan-use')] },
    { ...assistant(null), tool_calls: [call('right')] },
    tool('orphan-result'),
    tool('left'),
    tool('right'),
    user('continue')
  ]
  const original = structuredClone(input)
  const state = prep(input).conversationState
  expect(input).toEqual(original)
  const history = state.history!
  expect(history.map((turn) => Boolean(turn.userInputMessage))).toEqual([true, false, true, false])
  expect(history[1]?.assistantResponseMessage?.toolUses?.map((use) => use.toolUseId)).toEqual([
    'left',
    'right'
  ])
  expect(
    history[2]?.userInputMessage?.userInputMessageContext?.toolResults?.map(
      (result) => result.toolUseId
    )
  ).toEqual(['left', 'right'])
  expect(
    prep([tool('unpaired-current')]).conversationState.currentMessage.userInputMessage
      ?.userInputMessageContext?.toolResults
  ).toBeUndefined()
})

test('keeps captionless image and PDF in their historical turn without duplicating them', () => {
  const input = [user([png, pdf, pdf]), assistant('I see them.'), user('Check them again.')]
  const state = prep(input, { sessionId: 'attachment-turn' }).conversationState
  const historyMessage = state.history?.[0]?.userInputMessage
  expect(historyMessage?.content).toBe('(empty)')
  expect(historyMessage?.images?.[0]?.format).toBe('png')
  expect(historyMessage).toMatchObject({
    documents: [
      { name: 'a b', format: 'pdf' },
      { name: 'a b (2)', format: 'pdf' }
    ]
  })
  expect(state.currentMessage.userInputMessage?.images).toBeUndefined()
  expect(state.currentMessage.userInputMessage).not.toHaveProperty('documents')

  const raw = transformToCodeWhisperer('', { messages: [user([pdf])] }, model, auth)
  expect(
    JSON.parse(String(raw.init.body)).conversationState.currentMessage.userInputMessage.documents[0]
      .source.bytes
  ).toBe('JVBERg==')
  expect(new Headers(raw.init.headers).get('x-amzn-codewhisperer-optout')).toBe('true')
})

test('uses a short carry-forward window on raw history growth but clears after compaction', () => {
  const sessionId = 'compaction-clears-image'
  prep([user('first'), assistant('ok'), user([png])], { sessionId })
  const followUp = prep(
    [user('first'), assistant('ok'), user('now'), assistant('ok'), user('review')],
    { sessionId }
  )
  expect(followUp.conversationState.currentMessage.userInputMessage?.images).toHaveLength(1)
  const compacted = prep([user('compacted')], { sessionId })
  expect(compacted.conversationState.currentMessage.userInputMessage?.images).toBeUndefined()
})

test('sizes a UTF-8 payload with base64 binaries and trims old text before attachments', () => {
  const messages = [
    user([png]),
    assistant('recorded'),
    user('表'.repeat(600)),
    assistant('too old'),
    user('current')
  ]
  const large = prep(messages)
  const bytes = Buffer.byteLength(wireJson({ conversationState: large.conversationState }))
  const trimmed = prep(messages, { maxPayloadBytes: 700 })
  expect(trimmed.overflow).toEqual({ bytes, cap: 700, tooLarge: false })
  expect(trimmed.conversationState.history).toHaveLength(2)
  expect(trimmed.conversationState.history?.[0]?.userInputMessage?.images).toHaveLength(1)
  expect(
    Buffer.byteLength(wireJson({ conversationState: trimmed.conversationState }))
  ).toBeLessThanOrEqual(700)
  expect(prep([user('表'.repeat(600))], { maxPayloadBytes: 700 }).overflow?.tooLarge).toBe(true)
})
