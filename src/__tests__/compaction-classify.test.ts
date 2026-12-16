import { describe, expect, test } from 'bun:test'
import { classifyCompactionMessage } from '../../scripts/compaction-classify.mjs'

describe('compaction observation classifier', () => {
  test('keeps only completed compaction metadata and never the summary bodies', () => {
    const result = classifyCompactionMessage({
      type: 'compaction',
      id: 'msg-private-id',
      time: { created: 1 },
      status: 'completed',
      reason: 'manual',
      model: { providerID: 'kiro', id: 'gpt-5.6-terra' },
      tokens: { input: 10, output: 20, reasoning: 30, cache: 40 },
      summary: 'never persist this summary',
      recent: 'never persist this context'
    })

    expect(result).toEqual({
      status: 'completed',
      reason: 'manual',
      hasRequiredSections: true,
      model: { providerID: 'kiro', id: 'gpt-5.6-terra' },
      tokens: { input: 10, output: 20, reasoning: 30, cache: 40 }
    })
    expect(JSON.stringify(result)).not.toContain('never persist')
    expect(JSON.stringify(result)).not.toContain('msg-private-id')
  })

  test('reduces a template failure to error type and a boolean without retaining its message', () => {
    const result = classifyCompactionMessage({
      type: 'compaction',
      id: 'msg-private-id',
      status: 'failed',
      reason: 'auto',
      error: {
        type: 'ProviderError',
        status: 500,
        message: 'Compaction summary did not match the required template: private model text'
      }
    })

    expect(result).toEqual({
      status: 'failed',
      reason: 'auto',
      hasRequiredSections: undefined,
      error: { type: 'ProviderError', status: 500 },
      templateMismatch: true
    })
    expect(JSON.stringify(result)).not.toContain('private model text')
  })

  test('does not classify non-compaction messages or untrusted identifiers', () => {
    expect(classifyCompactionMessage({ type: 'assistant', status: 'completed' })).toBeUndefined()
    expect(
      classifyCompactionMessage({
        type: 'compaction',
        status: 'completed',
        model: { providerID: 'provider with spaces', id: 'model\ntext' }
      })
    ).toEqual({ status: 'completed', reason: undefined, hasRequiredSections: true })
  })
})
