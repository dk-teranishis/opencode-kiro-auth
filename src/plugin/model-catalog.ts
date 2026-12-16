import { KIRO_CONSTANTS, resolveAccountRegion } from '../constants.js'
import { kiroHeaders } from './http-headers.js'
import type { EffortSchemaPath } from './request-fields-profile.js'
import { kiroDb, type KiroDatabase } from './storage/sqlite.js'
import type { KiroAuthDetails } from './types.js'

export interface ModelCapabilities {
  maxInputTokens?: number
  maxOutputTokens?: number
  inputTypes?: Array<'text' | 'image' | 'pdf'>
  effortChannel?: EffortSchemaPath
  efforts?: string[]
  supportsRequestFields: boolean
  thinkingOffChannel?: 'disabled' | 'none'
  maxTokens?: { minimum?: number; maximum?: number }
  promptCaching?: {
    supported: boolean
    minimumTokensPerCheckpoint?: number
    maximumCheckpointsPerRequest?: number
  }
}

export type ModelCatalog = ReadonlyMap<string, ModelCapabilities>

const CATALOG_VERSION = 1
const TTL_MS = 30 * 60_000
const RETRY_MS = 5 * 60_000
const REFUSAL_MS = 24 * 60 * 60_000

function positiveInteger(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined
}

function stringList(value: unknown): string[] | undefined {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : undefined
}

export function parseModelCatalog(payload: unknown): ModelCatalog {
  const entries = (payload as { models?: unknown } | null)?.models
  const catalog = new Map<string, ModelCapabilities>()
  if (!Array.isArray(entries)) return catalog

  for (const entry of entries) {
    const id = entry?.modelId ?? entry?.modelName ?? entry?.id
    if (typeof id !== 'string' || !id.trim()) continue
    const schema = entry.additionalModelRequestFieldsSchema
    const properties = schema?.properties
    const outputEfforts = stringList(properties?.output_config?.properties?.effort?.enum)
    const reasoningEfforts = stringList(properties?.reasoning?.properties?.effort?.enum)
    const efforts = outputEfforts?.length ? outputEfforts : reasoningEfforts
    const thinkingTypes = stringList(properties?.thinking?.properties?.type?.enum)
    const maxOutputTokens = positiveInteger(entry.tokenLimits?.maxOutputTokens)
    const caps: ModelCapabilities = {
      maxInputTokens: positiveInteger(entry.tokenLimits?.maxInputTokens),
      maxOutputTokens,
      inputTypes: stringList(entry.supportedInputTypes)
        ?.map((type) => type.toLowerCase())
        .filter(
          (type): type is 'text' | 'image' | 'pdf' =>
            type === 'text' || type === 'image' || type === 'pdf'
        ),
      supportsRequestFields: schema !== false
    }
    if (efforts?.length) {
      caps.efforts = efforts
      caps.effortChannel = outputEfforts?.length ? 'output_config' : 'reasoning'
    }
    if (thinkingTypes?.includes('disabled')) caps.thinkingOffChannel = 'disabled'
    else if (caps.effortChannel === 'reasoning' && reasoningEfforts?.includes('none')) {
      caps.thinkingOffChannel = 'none'
    }

    const maxTokens = properties?.max_tokens
    if (
      maxTokens === true ||
      (maxTokens && typeof maxTokens === 'object' && !Array.isArray(maxTokens))
    ) {
      const minimum = positiveInteger(maxTokens.minimum)
      const schemaMax = positiveInteger(maxTokens.maximum)
      const maximum =
        schemaMax === undefined || maxOutputTokens === undefined
          ? (schemaMax ?? maxOutputTokens)
          : Math.min(schemaMax, maxOutputTokens)
      if (minimum === undefined || maximum === undefined || minimum <= maximum) {
        caps.maxTokens = { minimum, maximum }
      }
    }

    const caching = entry.promptCaching
    const minimum = positiveInteger(caching?.minimumTokensPerCacheCheckpoint)
    const maximum = positiveInteger(caching?.maximumCacheCheckpointsPerRequest)
    if (typeof caching?.supportsPromptCaching === 'boolean' || minimum || maximum) {
      caps.promptCaching = {
        supported: caching.supportsPromptCaching !== false,
        minimumTokensPerCheckpoint: minimum,
        maximumCheckpointsPerRequest: maximum
      }
    }
    catalog.set(id, caps)
  }
  return catalog
}

function catalogKey(auth: KiroAuthDetails, accountId: string): string {
  return JSON.stringify([CATALOG_VERSION, resolveAccountRegion(auth), accountId, auth.profileArn])
}

export function createModelCatalog(
  store: Pick<KiroDatabase, 'getModelCatalog' | 'setModelCatalog'>
) {
  const entries = new Map<string, { catalog?: ModelCatalog; until: number }>()
  const inFlight = new Map<string, Promise<ModelCatalog | undefined>>()

  function get(auth: KiroAuthDetails, accountId: string): ModelCatalog | undefined {
    const entry = entries.get(catalogKey(auth, accountId))
    return entry && entry.until > Date.now() ? entry.catalog : undefined
  }

  function refresh(auth: KiroAuthDetails, accountId: string): Promise<ModelCatalog | undefined> {
    const key = catalogKey(auth, accountId)
    const cached = entries.get(key)
    if (cached && cached.until > Date.now()) return Promise.resolve(cached.catalog)
    const pending = inFlight.get(key)
    if (pending) return pending

    const load = Promise.resolve()
      .then(async () => {
        try {
          const stored = store.getModelCatalog(key)
          if (stored && stored.attempted_at + stored.ttl_ms > Date.now()) {
            const models = new Map<string, ModelCapabilities>(JSON.parse(stored.models))
            const catalog = models.size > 0 ? models : undefined
            entries.set(key, { catalog, until: stored.attempted_at + stored.ttl_ms })
            return catalog
          }
        } catch {
          // A corrupt or busy cache must not stop discovery.
        }

        if (!auth.access || auth.expires <= Date.now()) return undefined

        let ttl = RETRY_MS
        let catalog: ModelCatalog | undefined
        try {
          const region = resolveAccountRegion(auth)
          const origin = KIRO_CONSTANTS.ORIGIN_AI_EDITOR
          const url = new URL(`https://management.${region}.kiro.dev/`)
          url.searchParams.set('origin', origin)
          if (auth.profileArn) url.searchParams.set('profileArn', auth.profileArn)
          const response = await fetch(url, {
            method: 'POST',
            redirect: 'error',
            signal: AbortSignal.timeout(3000),
            headers: {
              Authorization: `Bearer ${auth.access}`,
              'Content-Type': 'application/x-amz-json-1.0',
              'X-Amz-Target': 'AmazonCodeWhispererService.ListAvailableModels',
              ...kiroHeaders(auth.profileArn)
            },
            body: JSON.stringify({ origin, profileArn: auth.profileArn })
          })
          if (response.ok) {
            const models = parseModelCatalog(await response.json())
            if (models.size > 0) {
              catalog = models
              ttl = TTL_MS
            }
          } else if (
            response.status === 400 &&
            !/invalid token|token expired/i.test(await response.text())
          ) {
            ttl = REFUSAL_MS
          }
        } catch {
          // Do not log an upstream error that could include request credentials.
        }
        entries.set(key, { catalog, until: Date.now() + ttl })
        try {
          store.setModelCatalog(key, JSON.stringify(catalog ? [...catalog] : []), ttl)
        } catch {
          // The in-process cache is still usable.
        }
        return catalog
      })
      .finally(() => inFlight.delete(key))
    inFlight.set(key, load)
    return load
  }

  return { get, refresh }
}

export const modelCatalog = createModelCatalog(kiroDb)
