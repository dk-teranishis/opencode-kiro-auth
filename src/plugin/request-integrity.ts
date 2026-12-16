import { Buffer } from 'node:buffer'
import type { WireMessage } from '../infrastructure/transformers/history-builder.js'
import type { CodeWhispererRequest } from './types.js'

type UserMessage = NonNullable<WireMessage['userInputMessage']>
export type PayloadOverflow = { bytes: number; cap: number; tooLarge: boolean }

const CONTINUE = '[system: conversation continues]'

function hasAttachments(user?: UserMessage): boolean {
  return Boolean(user?.images?.length || user?.documents?.length)
}

/** The service checks tool IDs against the immediately adjacent turn, not the whole history. */
function repairHistory(history: WireMessage[], current: UserMessage): void {
  for (let i = 0; i <= history.length; i++) {
    const user = i === history.length ? current : history[i]?.userInputMessage
    const context = user?.userInputMessageContext
    if (!context?.toolResults) continue
    const ids = new Set(
      history[i - 1]?.assistantResponseMessage?.toolUses?.map((use) => use.toolUseId)
    )
    context.toolResults = context.toolResults.filter(
      (result) => result.toolUseId && ids.has(result.toolUseId)
    )
    if (!context.toolResults.length) delete context.toolResults
    if (!Object.keys(context).length) delete user!.userInputMessageContext
  }

  for (let i = 0; i < history.length; i++) {
    const assistant = history[i]?.assistantResponseMessage
    if (!assistant?.toolUses) continue
    const next = i + 1 === history.length ? current : history[i + 1]?.userInputMessage
    const ids = new Set(
      next?.userInputMessageContext?.toolResults?.map((result) => result.toolUseId)
    )
    assistant.toolUses = assistant.toolUses.filter((use) => ids.has(use.toolUseId))
    if (!assistant.toolUses.length) delete assistant.toolUses
  }

  let kept = 0
  for (const turn of history) {
    const user = turn.userInputMessage
    const assistant = turn.assistantResponseMessage
    if (
      user &&
      (user.content.trim() ||
        hasAttachments(user) ||
        user.userInputMessageContext?.toolResults?.length)
    ) {
      history[kept++] = turn
    } else if (assistant && (assistant.content.trim() || assistant.toolUses?.length)) {
      history[kept++] = turn
    }
  }
  history.length = kept
}

function alternate(history: WireMessage[], current: UserMessage): void {
  const assistantPlaceholder = () => ({ assistantResponseMessage: { content: CONTINUE } })
  const userPlaceholder = () => ({
    userInputMessage: { content: CONTINUE, origin: current.origin, modelId: current.modelId }
  })
  let expectUser = true
  for (let i = 0; i < history.length; i++) {
    const user = history[i]?.userInputMessage
    if (Boolean(user) !== expectUser) {
      history.splice(i++, 0, expectUser ? userPlaceholder() : assistantPlaceholder())
    }
    // An empty envelope causes Kiro to drop attachments and tool blocks.
    const message = user ?? history[i]?.assistantResponseMessage
    if (message && !message.content.trim()) message.content = '(empty)'
    expectUser = !user
  }
  if (!expectUser) history.push(assistantPlaceholder())
}

export function wireJson(value: unknown): string {
  return JSON.stringify(value, (_key, child) =>
    child instanceof Uint8Array ? Buffer.from(child).toString('base64') : child
  )
}

function wireSize(value: unknown): number {
  let base64 = 0
  const json = JSON.stringify(value, (_key, child) => {
    if (!(child instanceof Uint8Array)) return child
    base64 += Math.ceil(child.byteLength / 3) * 4
    return ''
  })
  return Buffer.byteLength(json) + base64
}

export function finalizeHistory(
  request: CodeWhispererRequest,
  history: WireMessage[],
  current: UserMessage,
  system: string,
  cap = 5_000_000
): PayloadOverflow | undefined {
  repairHistory(history, current)
  alternate(history, current)
  current.content = current.content.trim() ? current.content : CONTINUE

  const state = request.conversationState
  const prefix = system ? `${system}\n\n` : ''
  const original = current.content
  const fixed =
    wireSize({ ...request, conversationState: { ...state, history: undefined } }) +
    wireSize(prefix) -
    2
  const sizes = history.map((turn) => wireSize(turn) + 1)
  const historySize = sizes.reduce((sum, size) => sum + size, 0)
  const envelope = 12 // `,"history":[...]`, minus the last comma included in sizes
  const bytes = fixed + (historySize ? envelope + historySize : 0)
  let total = bytes
  let removedAttachments = 0
  let cut = 0

  const note = () =>
    removedAttachments
      ? `\n\n[${removedAttachments} attachment(s) from earlier in this conversation were removed to fit Kiro's request size limit; attachments on this message are unaffected]`
      : ''
  // Prefer removing text-only pairs before discarding an attachment and its turn.
  for (let i = 0; total > cap && i + 1 < sizes.length; i += 2) {
    if (hasAttachments(history[i]?.userInputMessage)) continue
    total -= sizes[i]! + sizes[i + 1]!
    sizes[i] = sizes[i + 1] = 0
    cut += 2
  }
  if (cut) {
    let kept = 0
    for (let i = 0; i < sizes.length; i++) {
      if (!sizes[i]) continue
      history[kept] = history[i]!
      sizes[kept++] = sizes[i]!
    }
    history.length = sizes.length = kept
  }
  let leading = 0
  while (leading < history.length && total + wireSize(note()) - 2 > cap) {
    const removed = history[leading]?.userInputMessage
    removedAttachments += (removed?.images?.length ?? 0) + (removed?.documents?.length ?? 0)
    total -= sizes[leading]! + sizes[leading + 1]!
    leading += 2
  }
  if (leading) history.splice(0, leading)
  if (cut || leading) repairHistory(history, current)
  alternate(history, current)
  current.content = original + note()
  const first = history[0]?.userInputMessage ?? current
  first.content = prefix + first.content
  if (!history.length) delete state.history
  if (removedAttachments && wireSize(request) > cap) {
    current.content = (first === current ? prefix : '') + original
  }
  const tooLarge = bytes > cap && wireSize(request) > cap
  return bytes > cap ? { bytes, cap, tooLarge } : undefined
}
