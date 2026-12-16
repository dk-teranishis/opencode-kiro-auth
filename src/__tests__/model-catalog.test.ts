import { expect, spyOn, test } from 'bun:test'
import { createModelCatalog, parseModelCatalog } from '../plugin/model-catalog.js'
import { buildModelRequestFields } from '../plugin/model-request-fields.js'
import { getRequestFieldsProfile } from '../plugin/request-fields-profile.js'
import type { KiroAuthDetails } from '../plugin/types.js'

const auth: KiroAuthDetails = {
  access: 'test-token',
  refresh: 'test-refresh',
  expires: Number.MAX_SAFE_INTEGER,
  authMethod: 'idc',
  region: 'us-east-1',
  profileArn: 'arn:aws:codewhisperer:us-west-2:123456789012:profile/test'
}

const catalogPayload = {
  models: [
    null,
    {
      modelId: 'claude-fable-5.2',
      supportedInputTypes: ['TEXT', 'IMAGE', 'unknown'],
      tokenLimits: { maxInputTokens: 986000, maxOutputTokens: 64000 },
      additionalModelRequestFieldsSchema: {
        properties: {
          output_config: { properties: { effort: { enum: ['max', 'medium', 'high'] } } },
          thinking: { properties: { type: { enum: ['adaptive', 'disabled'] } } },
          max_tokens: { type: 'integer', minimum: 1024, maximum: 128000 }
        }
      },
      promptCaching: {
        minimumTokensPerCacheCheckpoint: 1024,
        maximumCacheCheckpointsPerRequest: 4
      }
    }
  ]
}

test('reads catalog effort, token bounds, modalities and prompt caching', () => {
  const caps = parseModelCatalog(catalogPayload).get('claude-fable-5.2')
  expect(caps).toEqual({
    maxInputTokens: 986000,
    maxOutputTokens: 64000,
    inputTypes: ['text', 'image'],
    supportsRequestFields: true,
    efforts: ['max', 'medium', 'high'],
    effortChannel: 'output_config',
    thinkingOffChannel: 'disabled',
    maxTokens: { minimum: 1024, maximum: 64000 },
    promptCaching: {
      supported: true,
      minimumTokensPerCheckpoint: 1024,
      maximumCheckpointsPerRequest: 4
    }
  })
  const profile = getRequestFieldsProfile('claude-fable-5.2', caps)
  expect(profile.levels).toEqual(['medium', 'high', 'max'])
  expect(profile.resolveEffort('low')).toBe('medium')
  expect(profile.resolveEffort('xhigh')).toBe('high')
  expect(buildModelRequestFields(profile, profile.resolveEffort('xhigh'), false, 100000)).toEqual({
    output_config: { effort: 'high' },
    max_tokens: 64000
  })
  expect(buildModelRequestFields(profile, undefined, true, 8)).toEqual({
    thinking: { type: 'disabled' },
    output_config: { effort: 'high' },
    max_tokens: 1024
  })
})

test('uses the advertised effort channel and emits neither off nor token limits guessed from metadata', () => {
  const catalog = parseModelCatalog({
    models: [
      {
        modelId: 'claude-sonnet-5.5',
        tokenLimits: { maxOutputTokens: 128000 },
        additionalModelRequestFieldsSchema: {
          properties: {
            reasoning: { properties: { effort: { enum: ['low', 'high'] } } },
            thinking: { properties: { type: { enum: ['between_tools'] } } }
          }
        }
      },
      { modelId: 'claude-opus-5.5' },
      { modelId: 'claude-sonnet-4.6', additionalModelRequestFieldsSchema: false }
    ]
  })
  const sonnet = getRequestFieldsProfile('claude-sonnet-5.5', catalog.get('claude-sonnet-5.5'))
  expect(buildModelRequestFields(sonnet, 'high', false, 2048)).toEqual({
    reasoning: { effort: 'high' }
  })
  expect(buildModelRequestFields(sonnet, undefined, true, 2048)).toBeUndefined()
  const opus = getRequestFieldsProfile('claude-opus-5.5', catalog.get('claude-opus-5.5'))
  expect(buildModelRequestFields(opus, 'high')).toEqual({ output_config: { effort: 'high' } })
  const disabled = getRequestFieldsProfile('claude-sonnet-4.6', catalog.get('claude-sonnet-4.6'))
  expect(buildModelRequestFields(disabled, 'high')).toBeUndefined()
})

test('uses the built-in profiles after discovery failure and backs off refused accounts', async () => {
  const fetchSpy = spyOn(globalThis, 'fetch').mockResolvedValue(
    new Response('Profile ARN required', { status: 400 })
  )
  const rows = new Map<string, { models: string; attempted_at: number; ttl_ms: number }>()
  const catalog = createModelCatalog({
    getModelCatalog: (key) => rows.get(key),
    setModelCatalog: (key, models, ttl_ms) =>
      rows.set(key, { models, ttl_ms, attempted_at: Date.now() })
  })
  try {
    expect(await catalog.refresh(auth, 'refused')).toBeUndefined()
    expect(await catalog.refresh(auth, 'refused')).toBeUndefined()
    expect(fetchSpy).toHaveBeenCalledTimes(1)
    expect([...rows.values()][0]?.ttl_ms).toBe(24 * 60 * 60_000)
    const fallback = getRequestFieldsProfile(
      'claude-sonnet-4.6',
      catalog.get(auth, 'refused')?.get('claude-sonnet-4.6')
    )
    expect(fallback.resolveEffort('xhigh')).toBe('max')
    expect(buildModelRequestFields(fallback, 'low', false, 20000)).toEqual({
      output_config: { effort: 'low' }
    })
    for (const payload of ['{bad json', '{"models":[]}']) {
      fetchSpy.mockResolvedValueOnce(new Response(payload))
      expect(await catalog.refresh(auth, payload)).toBeUndefined()
      expect(catalog.get(auth, payload)).toBeUndefined()
    }
  } finally {
    fetchSpy.mockRestore()
  }
})

test('coalesces discovery, stores results per account and reuses them without an access token', async () => {
  const rows = new Map<string, { models: string; attempted_at: number; ttl_ms: number }>()
  const store = {
    getModelCatalog: (key: string) => rows.get(key),
    setModelCatalog: (key: string, models: string, ttl_ms: number) =>
      rows.set(key, { models, ttl_ms, attempted_at: Date.now() })
  }
  const catalog = createModelCatalog(store)
  const fetchSpy = spyOn(globalThis, 'fetch').mockResolvedValueOnce(Response.json(catalogPayload))
  try {
    const pending = catalog.refresh(auth, 'one')
    expect(catalog.refresh(auth, 'one')).toBe(pending)
    const models = await pending
    expect(models?.has('claude-fable-5.2')).toBe(true)
    expect(catalog.get(auth, 'two')).toBeUndefined()
    const offline = createModelCatalog(store)
    expect(await offline.refresh({ ...auth, access: '', expires: 0 }, 'one')).toEqual(models)
    expect(await offline.refresh({ ...auth, access: '', expires: 0 }, 'two')).toBeUndefined()
    expect(fetchSpy).toHaveBeenCalledTimes(1)
    const [url, init] = fetchSpy.mock.calls[0]!
    expect(String(url)).toStartWith('https://management.us-west-2.kiro.dev/?')
    expect(new URL(String(url)).searchParams.get('profileArn')).toBe(auth.profileArn!)
    expect(new Headers(init?.headers).get('x-amz-target')).toBe(
      'AmazonCodeWhispererService.ListAvailableModels'
    )
    expect(JSON.stringify([...rows])).not.toContain(auth.access)
  } finally {
    fetchSpy.mockRestore()
  }
})
