import { restoreToolName } from '../../infrastructure/transformers/tool-transformer.js'
import { isTransientStreamError } from '../../plugin/health.js'
import * as logger from '../../plugin/logger.js'
import { parseEventStream } from '../../plugin/response'
import {
  guardStreamIdle,
  StreamIdleError,
  type IdleWatchdogOptions
} from '../../plugin/streaming/idle-watchdog.js'
import { transformKiroStream } from '../../plugin/streaming/index.js'
import { transformSdkStream } from '../../plugin/streaming/sdk-stream-transformer.js'
import type { ToolNameMap } from '../../plugin/types.js'

const STREAM_KEEPALIVE_MS = 15_000

interface AccumulatedToolCall {
  toolUseId: string
  name?: string
  input: string
}

export class TransientStreamError extends Error {
  override readonly name = 'TransientStreamError'
}

async function* inspectSdkEvents(events: AsyncIterable<any>): AsyncGenerator<any> {
  for await (const event of events) {
    if (event.error) {
      throw Object.assign(new Error(event.error.message || 'Kiro stream internal error'), {
        name: event.error.name || 'InternalServerException'
      })
    }
    yield event
  }
}

export class ResponseHandler {
  constructor(private idle?: IdleWatchdogOptions) {}

  async handleSuccess(
    response: Response,
    model: string,
    conversationId: string,
    streaming: boolean,
    toolNameMap?: ToolNameMap
  ): Promise<Response> {
    if (streaming) {
      return this.handleStreaming(response, model, conversationId, toolNameMap)
    }
    return this.handleNonStreaming(response, model, conversationId, toolNameMap)
  }

  async handleSdkSuccess(
    sdkResponse: any,
    model: string,
    conversationId: string,
    streaming: boolean,
    toolNameMap?: ToolNameMap,
    requestStartedAt?: number,
    onStreamEnd?: () => void
  ): Promise<Response> {
    try {
      const eventStream = sdkResponse.generateAssistantResponseResponse
      if (eventStream) {
        sdkResponse = {
          ...sdkResponse,
          generateAssistantResponseResponse: inspectSdkEvents(
            this.idle
              ? guardStreamIdle(eventStream, {
                  ...this.idle,
                  onSoft: (ms) => logger.warn('Kiro SDK stream idle', { model, conversationId, ms })
                })
              : eventStream
          )
        }
      }
      if (streaming) {
        return await this.handleSdkStreaming(
          sdkResponse,
          model,
          conversationId,
          toolNameMap,
          requestStartedAt,
          onStreamEnd
        )
      }
      const response = await this.handleSdkNonStreaming(
        sdkResponse,
        model,
        conversationId,
        toolNameMap
      )
      onStreamEnd?.()
      return response
    } catch (err) {
      onStreamEnd?.()
      const message = err instanceof Error ? err.message : String(err)
      const reason = err instanceof Error ? `${err.name}: ${message}` : message
      if (err instanceof StreamIdleError || isTransientStreamError(reason)) {
        throw new TransientStreamError(message)
      }
      throw err
    }
  }

  private async handleStreaming(
    response: Response,
    model: string,
    conversationId: string,
    toolNameMap?: ToolNameMap
  ): Promise<Response> {
    return this.createStreamingResponse(
      transformKiroStream(response, model, conversationId, toolNameMap)[Symbol.asyncIterator](),
      model,
      'HTTP'
    )
  }

  private createStreamingResponse(
    stream: AsyncIterator<any>,
    model: string,
    source: string,
    requestStartedAt?: number,
    first?: IteratorResult<any>,
    onStreamEnd?: () => void
  ): Response {
    let chunks = 0
    let finished = false
    let cancelled = false
    const encoder = new TextEncoder()
    return new Response(
      new ReadableStream(
        {
          async pull(c) {
            const keepalive = setInterval(() => {
              try {
                // SSE comments are ignored by OpenAI-compatible consumers while
                // keeping the OpenCode response stream active during model silence.
                c.enqueue(encoder.encode(': keepalive\n\n'))
              } catch {
                // The consumer has already closed the response stream.
              }
            }, STREAM_KEEPALIVE_MS)
            try {
              const next = first ?? (await stream.next())
              first = undefined
              if (cancelled) return
              if (!next.done) {
                const e = next.value
                chunks++
                if (chunks === 1 && requestStartedAt !== undefined) {
                  logger.log(`Kiro ${source} first converted stream chunk received`, {
                    model,
                    latencyMs: Date.now() - requestStartedAt
                  })
                }
                finished ||= Boolean(e.choices?.[0]?.finish_reason)
                c.enqueue(encoder.encode(`data: ${JSON.stringify(e)}\n\n`))
                return
              }
              logger.log(`Kiro ${source} stream completed`, {
                model,
                chunks,
                finished,
                ...(requestStartedAt === undefined
                  ? {}
                  : { durationMs: Date.now() - requestStartedAt })
              })
              c.enqueue(encoder.encode('data: [DONE]\n\n'))
              c.close()
              onStreamEnd?.()
            } catch (err) {
              if (cancelled) return
              logger.error(
                `Kiro ${source} stream failed`,
                err instanceof Error ? err : new Error(String(err))
              )
              c.error(err)
              onStreamEnd?.()
            } finally {
              clearInterval(keepalive)
            }
          },
          cancel() {
            cancelled = true
            void stream.return?.().catch(() => {})
            onStreamEnd?.()
          }
        },
        { highWaterMark: 0 }
      ),
      { headers: { 'Content-Type': 'text/event-stream' } }
    )
  }

  private async handleSdkStreaming(
    sdkResponse: any,
    model: string,
    conversationId: string,
    toolNameMap?: ToolNameMap,
    requestStartedAt?: number,
    onStreamEnd?: () => void
  ): Promise<Response> {
    const stream = transformSdkStream(
      sdkResponse,
      model,
      conversationId,
      toolNameMap,
      requestStartedAt
    )
    // Keep the first read inside the retry boundary; never replay after output.
    return this.createStreamingResponse(
      stream,
      model,
      'SDK',
      requestStartedAt,
      await stream.next(),
      onStreamEnd
    )
  }

  private async handleNonStreaming(
    response: Response,
    model: string,
    conversationId: string,
    toolNameMap?: ToolNameMap
  ): Promise<Response> {
    const text = await response.text()
    const p = parseEventStream(text, model)
    const oai: any = {
      id: conversationId,
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model,
      choices: [
        {
          index: 0,
          message: { role: 'assistant', content: p.content },
          finish_reason: p.stopReason === 'tool_use' ? 'tool_calls' : 'stop'
        }
      ],
      usage: {
        prompt_tokens: p.inputTokens || 0,
        completion_tokens: p.outputTokens || 0,
        total_tokens: (p.inputTokens || 0) + (p.outputTokens || 0)
      }
    }

    if (p.toolCalls.length > 0) {
      oai.choices[0].message.tool_calls = p.toolCalls.map((tc) => ({
        id: tc.toolUseId,
        type: 'function',
        function: {
          name: restoreToolName(tc.name, toolNameMap),
          arguments: typeof tc.input === 'string' ? tc.input : JSON.stringify(tc.input)
        }
      }))
    }

    return new Response(JSON.stringify(oai), {
      headers: { 'Content-Type': 'application/json' }
    })
  }

  private async handleSdkNonStreaming(
    sdkResponse: any,
    model: string,
    conversationId: string,
    toolNameMap?: ToolNameMap
  ): Promise<Response> {
    // For non-streaming SDK responses, collect all events
    let content = ''
    const toolCallFragments = new Map<string, AccumulatedToolCall>()
    const toolCallOrder: string[] = []
    let inputTokens = 0
    let outputTokens = 0

    const eventStream = sdkResponse.generateAssistantResponseResponse
    if (eventStream) {
      for await (const event of eventStream) {
        if (event.assistantResponseEvent?.content) {
          content += event.assistantResponseEvent.content
        }
        if (event.toolUseEvent) {
          const fragment = event.toolUseEvent
          const toolUseId = fragment.toolUseId
          if (typeof toolUseId === 'string' && toolUseId.length > 0) {
            let accumulated = toolCallFragments.get(toolUseId)
            if (!accumulated) {
              accumulated = { toolUseId, input: '' }
              toolCallFragments.set(toolUseId, accumulated)
              toolCallOrder.push(toolUseId)
            }
            if (typeof fragment.name === 'string' && fragment.name.length > 0) {
              accumulated.name = fragment.name
            }
            if (fragment.input !== undefined) {
              accumulated.input +=
                typeof fragment.input === 'string'
                  ? fragment.input
                  : (JSON.stringify(fragment.input) ?? '')
            }
          }
        }
        if (event.metadataEvent?.tokenUsage) {
          inputTokens = event.metadataEvent.tokenUsage.inputTokens || 0
          outputTokens = event.metadataEvent.tokenUsage.outputTokens || 0
        }
      }
    }

    const toolCalls = toolCallOrder
      .map((toolUseId) => toolCallFragments.get(toolUseId))
      .filter(
        (toolCall): toolCall is AccumulatedToolCall & { name: string } =>
          typeof toolCall?.name === 'string'
      )

    const oai: any = {
      id: conversationId,
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model,
      choices: [
        {
          index: 0,
          message: { role: 'assistant', content },
          finish_reason: toolCalls.length > 0 ? 'tool_calls' : 'stop'
        }
      ],
      usage: {
        prompt_tokens: inputTokens,
        completion_tokens: outputTokens,
        total_tokens: inputTokens + outputTokens
      }
    }

    if (toolCalls.length > 0) {
      oai.choices[0].message.tool_calls = toolCalls.map((tc) => ({
        id: tc.toolUseId,
        type: 'function',
        function: {
          name: restoreToolName(tc.name, toolNameMap),
          arguments: typeof tc.input === 'string' ? tc.input : JSON.stringify(tc.input)
        }
      }))
    }

    return new Response(JSON.stringify(oai), {
      headers: { 'Content-Type': 'application/json' }
    })
  }
}
