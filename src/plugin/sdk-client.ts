import { CodeWhispererStreamingClient } from '@aws/codewhisperer-streaming-client'
import { KIRO_CONSTANTS, normalizeRegion, resolveAccountRegion } from '../constants.js'
import { kiroHeaders } from './http-headers.js'
import * as logger from './logger'
import type { ModelRequestFields } from './model-request-fields.js'
import type { KiroAuthDetails } from './types'

/**
 * Cache key includes model fields since the middleware captures them at client creation.
 */
interface ClientCacheEntry {
  client: CodeWhispererStreamingClient
  token: string
  inFlight: number
  retired: boolean
}

const clientCache = new Map<string, ClientCacheEntry>()
const entriesByClient = new WeakMap<CodeWhispererStreamingClient, ClientCacheEntry>()
const MAX_CACHED_CLIENTS = 32
const KIRO_CLI_MAX_ATTEMPTS = 3

export function acquireSdkClient(client: CodeWhispererStreamingClient): () => void {
  const entry = entriesByClient.get(client)
  if (!entry) return () => {}
  entry.inFlight++
  let released = false
  return () => {
    if (released) return
    released = true
    entry.inFlight--
    if (entry.retired && entry.inFlight === 0) entry.client.destroy()
  }
}

function retireClient(entry: ClientCacheEntry): void {
  entry.retired = true
  if (entry.inFlight === 0) entry.client.destroy()
}

export function createSdkClient(
  auth: KiroAuthDetails,
  requestedRegion: string,
  modelFields?: ModelRequestFields,
  sessionId?: string
): CodeWhispererStreamingClient {
  const region = resolveAccountRegion(
    { ...auth, region: auth.region || normalizeRegion(requestedRegion) },
    logger.warn
  )
  const cacheKey = JSON.stringify([region, auth.email, auth.profileArn, modelFields, sessionId])
  const cached = clientCache.get(cacheKey)

  if (cached?.token === auth.access) {
    clientCache.delete(cacheKey)
    clientCache.set(cacheKey, cached)
    return cached.client
  }

  const token = auth.access
  const client = new CodeWhispererStreamingClient({
    region,
    endpoint: `https://q.${region}.amazonaws.com`,
    token: () => Promise.resolve({ token }),
    maxAttempts: KIRO_CLI_MAX_ATTEMPTS,
    retryMode: 'standard',
    customUserAgent: [[KIRO_CONSTANTS.USER_AGENT]]
  })

  // Add Kiro-specific headers
  client.middlewareStack.add(
    (next: any) => async (args: any) => {
      Object.assign(args.request.headers, kiroHeaders(auth.profileArn))
      return next(args)
    },
    { step: 'build', name: 'addKiroHeaders' }
  )

  // The SDK omits this field from its generated serializer.
  if (modelFields) {
    client.middlewareStack.add(
      (next: any) => async (args: any) => {
        if (args.request?.body) {
          try {
            const body = JSON.parse(args.request.body)
            body.additionalModelRequestFields = modelFields
            args.request.body = JSON.stringify(body)
          } catch (error) {
            const detail = error instanceof Error ? error.message : String(error)
            throw new Error(`Failed to inject Kiro model request fields: ${detail}`)
          }
        }
        return next(args)
      },
      { step: 'build', name: 'addModelRequestFields', priority: 'high' }
    )
  }

  if (cached) {
    clientCache.delete(cacheKey)
    retireClient(cached)
  }
  const entry = { client, token, inFlight: 0, retired: false }
  clientCache.set(cacheKey, entry)
  entriesByClient.set(client, entry)
  if (clientCache.size > MAX_CACHED_CLIENTS) {
    const oldest = clientCache.keys().next().value!
    retireClient(clientCache.get(oldest)!)
    clientCache.delete(oldest)
  }
  return client
}

export function clearSdkClientCache(): void {
  for (const entry of clientCache.values()) {
    retireClient(entry)
  }
  clientCache.clear()
}
