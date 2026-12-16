import * as crypto from 'crypto'
import * as os from 'os'
import { buildUrl, extractRegionFromArn, KIRO_CONSTANTS } from '../constants.js'
import {
  buildHistory,
  extractToolNamesFromHistory,
  historyHasToolCalling,
  type WireMessage
} from '../infrastructure/transformers/history-builder.js'
import {
  getContentText,
  mergeAdjacentMessages
} from '../infrastructure/transformers/message-transformer.js'
import {
  convertToolsToCodeWhisperer,
  createToolNameRegistry,
  deduplicateToolResults
} from '../infrastructure/transformers/tool-transformer.js'
import { attachParts } from './document-handler.js'
import { EFFORT_LEVELS, getEffectiveEffort, THINKING_BUDGETS } from './effort.js'
import { kiroHeaders } from './http-headers.js'
import { extractTextFromParts, type KiroImage } from './image-handler.js'
import { modelCatalog } from './model-catalog.js'
import { buildModelRequestFields, type ModelRequestFields } from './model-request-fields.js'
import { resolveKiroModel } from './models.js'
import { getRequestFieldsProfile } from './request-fields-profile.js'
import { finalizeHistory, wireJson, type PayloadOverflow } from './request-integrity.js'
import type {
  CodeWhispererRequest,
  Effort,
  KiroAuthDetails,
  PreparedRequest,
  SdkPreparedRequest
} from './types'

interface RequestConfig {
  effort?: Effort
  autoEffortMapping?: boolean
  maxPayloadBytes?: number
  sessionId?: string
  catalogAccountId?: string
}

export type PreparedSdkRequest = SdkPreparedRequest & {
  conversationKey: string
  overflow?: PayloadOverflow
  additionalModelRequestFields?: ModelRequestFields
}

const recentImages = new Map<string, { count: number; images: KiroImage[] }>()

function restoreRecentImages(
  sessionId: string,
  count: number,
  history: WireMessage[],
  current: NonNullable<WireMessage['userInputMessage']>
): void {
  const images =
    current.images ??
    history.findLast((turn) => turn.userInputMessage?.images?.length)?.userInputMessage?.images
  if (images?.length) {
    recentImages.delete(sessionId)
    if (recentImages.size >= 20) recentImages.delete(recentImages.keys().next().value!)
    recentImages.set(sessionId, { count, images })
    return
  }
  const previous = recentImages.get(sessionId)
  if (!previous) return
  if (count >= previous.count && count - previous.count <= 6) current.images = previous.images
  else recentImages.delete(sessionId)
}

type ToastFunction = (message: string, variant: 'info' | 'warning' | 'success' | 'error') => void

function buildCodeWhispererRequest(
  body: any,
  model: string,
  auth: KiroAuthDetails,
  think = false,
  budget = 20000,
  resolved = resolveKiroModel(model),
  nativeReasoning = getRequestFieldsProfile(resolved).channel === 'reasoning'
) {
  const req = typeof body === 'string' ? JSON.parse(body) : body
  const { messages, tools, system } = req
  const convId = crypto.randomUUID()
  if (!Array.isArray(messages) || messages.length === 0) throw new Error('No messages')
  const systemMsgs = messages.filter((m: any) => m.role === 'system')
  const otherMsgs = messages.filter((m: any) => m.role !== 'system')
  let sys = typeof system === 'string' ? system : getContentText({ content: system })
  if (systemMsgs.length > 0) {
    const extractedSystem = systemMsgs.map((m: any) => getContentText(m)).join('\n\n')
    sys = sys ? `${sys}\n\n${extractedSystem}` : extractedSystem
  }
  if (think && !nativeReasoning) {
    const pfx = `<thinking_mode>enabled</thinking_mode><max_thinking_length>${budget}</max_thinking_length>`
    sys = sys.includes('<thinking_mode>') ? sys : sys ? `${pfx}\n${sys}` : pfx
  }
  const msgs = mergeAdjacentMessages(otherMsgs)
  const lastMsg = msgs[msgs.length - 1]
  if (lastMsg && lastMsg.role === 'assistant' && getContentText(lastMsg) === '{') msgs.pop()
  const normalizedTools = Array.isArray(tools) ? tools : []
  const toolNameRegistry = createToolNameRegistry(normalizedTools)
  const cwTools = convertToolsToCodeWhisperer(normalizedTools, toolNameRegistry)
  const history = buildHistory(msgs, resolved, !nativeReasoning)

  const curMsg = msgs[msgs.length - 1]
  if (!curMsg) throw new Error('Empty')

  const isRealUserMsg =
    curMsg.role === 'user' &&
    !(Array.isArray(curMsg.content) && curMsg.content.some((p: any) => p.type === 'tool_result'))

  if (isRealUserMsg && msgs.length >= 2) {
    const prevMsg = msgs[msgs.length - 2]
    if (prevMsg?.role === 'assistant') {
      const lastHistEntry = history[history.length - 1]
      const historyEndsWithUser = lastHistEntry?.userInputMessage
      if (historyEndsWithUser) {
        let prevText = ''
        if (Array.isArray(prevMsg.content)) {
          for (const p of prevMsg.content) {
            if (p.type === 'text') prevText += p.text || ''
          }
        } else prevText = getContentText(prevMsg)
        if (prevText) {
          history.push({ assistantResponseMessage: { content: prevText } })
        }
      }
    }
  }

  let curContent = ''
  const curTrs: any[] = []

  if (curMsg.role === 'assistant') {
    const arm: any = { content: '' }
    let th = ''
    if (Array.isArray(curMsg.content)) {
      for (const p of curMsg.content) {
        if (p.type === 'text') arm.content += p.text || ''
        else if (p.type === 'thinking' && !nativeReasoning) th += p.thinking || p.text || ''
        else if (p.type === 'tool_use') {
          if (!arm.toolUses) arm.toolUses = []
          arm.toolUses.push({ input: p.input, name: p.name, toolUseId: p.id })
        }
      }
    } else arm.content = getContentText(curMsg)
    if ((curMsg as any).tool_calls && Array.isArray((curMsg as any).tool_calls)) {
      if (!arm.toolUses) arm.toolUses = []
      for (const tc of (curMsg as any).tool_calls) {
        arm.toolUses.push({
          input:
            typeof tc.function?.arguments === 'string'
              ? JSON.parse(tc.function.arguments)
              : tc.function?.arguments,
          name: tc.function?.name,
          toolUseId: tc.id
        })
      }
    }
    if (th)
      arm.content = arm.content
        ? `<thinking>${th}</thinking>\n\n${arm.content}`
        : `<thinking>${th}</thinking>`

    if (arm.content || arm.toolUses) {
      history.push({ assistantResponseMessage: arm })
    }
    curContent = '[system: conversation continues]'
  } else {
    const prev = history[history.length - 1]
    if (prev && !prev.assistantResponseMessage)
      history.push({ assistantResponseMessage: { content: '[system: conversation continues]' } })
    if (curMsg.role === 'tool') {
      if (curMsg.tool_results) {
        for (const tr of curMsg.tool_results)
          curTrs.push({
            content: [{ text: getContentText(tr) }],
            status: 'success',
            toolUseId: tr.tool_call_id
          })
      } else {
        curTrs.push({
          content: [{ text: getContentText(curMsg) }],
          status: 'success',
          toolUseId: curMsg.tool_call_id
        })
      }
    } else if (Array.isArray(curMsg.content)) {
      curContent = extractTextFromParts(curMsg.content)

      for (const p of curMsg.content) {
        if (p.type === 'tool_result') {
          curTrs.push({
            content: [{ text: getContentText(p.content || p) }],
            status: 'success',
            toolUseId: p.tool_use_id
          })
        }
      }
    } else curContent = getContentText(curMsg)
  }
  const uim: NonNullable<WireMessage['userInputMessage']> = {
    content: curContent,
    modelId: resolved,
    origin: KIRO_CONSTANTS.ORIGIN_AI_EDITOR
  }
  if (curMsg.role === 'user' && Array.isArray(curMsg.content)) attachParts(uim, curMsg.content)
  if (curTrs.length || cwTools.length) {
    uim.userInputMessageContext = {
      ...(curTrs.length && { toolResults: deduplicateToolResults(curTrs) }),
      ...(cwTools.length && { tools: cwTools })
    }
  }
  const request: CodeWhispererRequest = {
    conversationState: {
      chatTriggerType: KIRO_CONSTANTS.CHAT_TRIGGER_TYPE_MANUAL,
      conversationId: convId,
      currentMessage: { userInputMessage: uim },
      history
    }
  }
  if (auth.profileArn) request.profileArn = auth.profileArn

  // CodeWhisperer returns the names it received. Rewrite historical tool calls with the
  // same per-request registry used by current tool specifications so replay stays valid.
  for (const entry of history) {
    for (const toolUse of entry.assistantResponseMessage?.toolUses || []) {
      if (typeof toolUse.name === 'string' && toolUse.name.length > 0) {
        toolUse.name = toolNameRegistry.toWire(toolUse.name)
      }
    }
  }
  if (uim) {
    const hasToolsInHistory = historyHasToolCalling(history)
    if (hasToolsInHistory) {
      const toolNamesInHistory = extractToolNamesFromHistory(history)
      if (toolNamesInHistory.size > 0) {
        const existingTools = uim.userInputMessageContext?.tools || []
        const existingToolNames = new Set(
          existingTools.map((t: any) => t.toolSpecification?.name).filter(Boolean)
        )
        const missingToolNames = Array.from(toolNamesInHistory).filter(
          (name) => !existingToolNames.has(name)
        )
        if (missingToolNames.length > 0) {
          const placeholderTools = missingToolNames.map((name) => ({
            toolSpecification: {
              name,
              description: 'Tool',
              inputSchema: { json: { type: 'object', properties: {} } }
            }
          }))
          if (!uim.userInputMessageContext) uim.userInputMessageContext = {}
          uim.userInputMessageContext.tools = [...existingTools, ...placeholderTools]
        }
      }
    }
  }

  return {
    request,
    resolved,
    convId,
    toolNameMap: toolNameRegistry.toOriginalMap(),
    system: sys,
    history,
    current: uim,
    incomingCount: messages.length,
    prompt: getContentText(otherMsgs.findLast((m: any) => m.role === 'user'))
  }
}

export function transformToCodeWhisperer(
  url: string,
  body: any,
  model: string,
  auth: KiroAuthDetails,
  think = false,
  budget = 20000
): PreparedRequest {
  const { request, resolved, convId, toolNameMap, history, current, system } =
    buildCodeWhispererRequest(body, model, auth, think, budget)
  finalizeHistory(request, history, current, system)
  const osP = os.platform(),
    osR = os.release(),
    nodeV = process.version.replace('v', '')
  const osN =
    osP === 'win32' ? `windows#${osR}` : osP === 'darwin' ? `macos#${osR}` : `${osP}#${osR}`
  const ua = `aws-sdk-js/3.738.0 ua/2.1 os/${osN} lang/js md/nodejs#${nodeV} api/codewhisperer#3.738.0 m/E KiroIDE`
  return {
    url: buildUrl(KIRO_CONSTANTS.BASE_URL, extractRegionFromArn(auth.profileArn) ?? auth.region),
    init: {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Authorization: `Bearer ${auth.access}`,
        'amz-sdk-invocation-id': crypto.randomUUID(),
        'amz-sdk-request': 'attempt=1; max=1',
        ...kiroHeaders(request.profileArn),
        'x-amz-user-agent': 'aws-sdk-js/3.738.0 KiroIDE',
        'user-agent': ua,
        Connection: 'close'
      },
      body: wireJson(request)
    },
    streaming: true,
    effectiveModel: resolved,
    conversationId: convId,
    toolNameMap
  }
}

export function transformToSdkRequest(
  body: any,
  model: string,
  auth: KiroAuthDetails,
  think = false,
  budget = 20000,
  _showToast?: ToastFunction,
  config?: RequestConfig
): PreparedSdkRequest {
  const resolved = resolveKiroModel(model)
  const accountId = config?.catalogAccountId
  const catalog = accountId ? modelCatalog.get(auth, accountId) : undefined
  if (accountId) void modelCatalog.refresh(auth, accountId)
  const profile = getRequestFieldsProfile(resolved, catalog?.get(resolved))
  const incoming = typeof body === 'string' ? JSON.parse(body) : body
  const requestedLevel = EFFORT_LEVELS.find((level) => level === incoming.reasoning_effort)
  const thinkingDisabled =
    incoming.reasoning_effort === 'off' || incoming.reasoning_effort === 'none'
  if (requestedLevel && profile.acceptsBlock && profile.levels.length) {
    think = true
    budget = THINKING_BUDGETS[requestedLevel]
  }
  if (thinkingDisabled) think = false

  const { request, convId, toolNameMap, history, current, system, incomingCount, prompt } =
    buildCodeWhispererRequest(
      incoming,
      model,
      auth,
      think,
      budget,
      resolved,
      profile.channel === 'reasoning'
    )

  const effort =
    !thinkingDisabled && profile.acceptsBlock
      ? getEffectiveEffort(
          resolved,
          think,
          budget,
          config?.effort,
          config?.autoEffortMapping ?? true,
          profile
        )
      : undefined

  const additionalModelRequestFields = buildModelRequestFields(
    profile,
    effort,
    thinkingDisabled,
    incoming.max_completion_tokens ?? incoming.max_tokens
  )
  if (config?.sessionId) restoreRecentImages(config.sessionId, incomingCount, history, current)
  const wireRequest = additionalModelRequestFields
    ? { ...request, additionalModelRequestFields }
    : request
  const overflow = finalizeHistory(wireRequest, history, current, system, config?.maxPayloadBytes)
  const conversationKey = config?.sessionId
    ? `session:${config.sessionId}`
    : `prompt:${crypto.createHash('sha256').update(model).update('\0').update(prompt).digest('hex')}`

  return {
    conversationState: request.conversationState,
    profileArn: request.profileArn,
    streaming: true,
    effectiveModel: resolved,
    conversationId: convId,
    region: extractRegionFromArn(auth.profileArn) ?? auth.region,
    toolNameMap,
    effort,
    additionalModelRequestFields,
    overflow,
    conversationKey
  }
}
