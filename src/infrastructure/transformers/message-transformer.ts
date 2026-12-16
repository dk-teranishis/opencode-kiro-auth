import type { CodeWhispererMessage } from '../../plugin/types'

export function sanitizeHistory(history: CodeWhispererMessage[]): CodeWhispererMessage[] {
  const result: CodeWhispererMessage[] = []
  for (let i = 0; i < history.length; i++) {
    const m = history[i]
    if (!m) continue
    if (m.assistantResponseMessage?.toolUses) {
      const next = history[i + 1]
      if (next?.userInputMessage?.userInputMessageContext?.toolResults) {
        result.push(m)
      }
    } else if (m.userInputMessage?.userInputMessageContext?.toolResults) {
      const prev = result[result.length - 1]
      if (prev?.assistantResponseMessage?.toolUses) {
        result.push(m)
      }
    } else {
      result.push(m)
    }
  }

  while (result.length > 0) {
    const first = result[0]
    if (first?.userInputMessage && !first.userInputMessage.userInputMessageContext?.toolResults)
      break
    result.shift()
  }
  if (result.length === 0) return []

  while (result.length > 0 && result[result.length - 1]?.assistantResponseMessage) {
    result.pop()
  }

  return result
}

export function mergeAdjacentMessages(msgs: any[]): any[] {
  const merged: any[] = []
  for (const m of msgs) {
    const last = merged[merged.length - 1]
    if (last && m.role === last.role) {
      if (m.role === 'tool') {
        last.tool_results ??= [{ content: last.content, tool_call_id: last.tool_call_id }]
        last.tool_results.push(
          ...(m.tool_results ?? [{ content: m.content, tool_call_id: m.tool_call_id }])
        )
      } else {
        if (Array.isArray(last.content) && Array.isArray(m.content)) last.content.push(...m.content)
        else if (typeof last.content === 'string' && typeof m.content === 'string')
          last.content += '\n' + m.content
        else if (Array.isArray(last.content) && typeof m.content === 'string')
          last.content.push({ type: 'text', text: m.content })
        else if (typeof last.content === 'string' && Array.isArray(m.content))
          last.content = [{ type: 'text', text: last.content }, ...m.content]
        else if (last.content == null)
          last.content = Array.isArray(m.content) ? [...m.content] : m.content
        if (m.tool_calls) {
          if (!last.tool_calls) last.tool_calls = []
          last.tool_calls.push(...m.tool_calls)
        }
      }
    } else {
      // The next merge must not append to arrays the host still owns.
      merged.push({
        ...m,
        ...(Array.isArray(m.content) && { content: [...m.content] }),
        ...(Array.isArray(m.tool_calls) && { tool_calls: [...m.tool_calls] }),
        ...(Array.isArray(m.tool_results) && { tool_results: [...m.tool_results] })
      })
    }
  }
  return merged
}

export function getContentText(m: any): string {
  if (!m) return ''
  if (typeof m === 'string') return m
  if (typeof m.content === 'string') return m.content
  if (Array.isArray(m.content))
    return m.content
      .filter((p: any) => p.type === 'text')
      .map((p: any) => p.text || '')
      .join('')
  return m.text || ''
}
