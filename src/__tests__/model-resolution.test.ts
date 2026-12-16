import { describe, expect, test } from 'bun:test'
import { SUPPORTED_MODELS } from '../constants.js'
import { getContextWindowSize, resolveKiroModel } from '../plugin/models.js'

describe('resolveKiroModel', () => {
  test('resolves newly advertised model slugs', () => {
    expect(resolveKiroModel('auto')).toBe('auto')
    expect(resolveKiroModel('deepseek-3.2')).toBe('deepseek-3.2')
    expect(resolveKiroModel('minimax-m2.5')).toBe('minimax-m2.5')
    expect(resolveKiroModel('minimax-m2.1')).toBe('minimax-m2.1')
    expect(resolveKiroModel('qwen3-coder-next')).toBe('qwen3-coder-next')
    expect(resolveKiroModel('kimi-k3')).toBe('kimi-k3')
    expect(resolveKiroModel('amazon-ergo')).toBe('amazon-ergo')
    expect(resolveKiroModel('gpt-6-luna')).toBe('gpt-6-luna')
    expect(resolveKiroModel('gpt-6.2-astra')).toBe('gpt-6.2-astra')
  })

  test('keeps existing supported Claude slugs intact', () => {
    expect(resolveKiroModel('claude-sonnet-4-5')).toBe('claude-sonnet-4.5')
    expect(resolveKiroModel('claude-sonnet-4')).toBe('claude-sonnet-4')
    expect(resolveKiroModel('claude-opus-4-8')).toBe('claude-opus-4.8')
    expect(resolveKiroModel('claude-opus-4-8-thinking')).toBe('claude-opus-4.8')
  })

  test('resolves claude-sonnet-5 slugs', () => {
    expect(resolveKiroModel('claude-sonnet-5')).toBe('claude-sonnet-5')
    expect(resolveKiroModel('claude-sonnet-5-thinking')).toBe('claude-sonnet-5')
    expect(resolveKiroModel('claude-sonnet-5-1m')).toBe('claude-sonnet-5-1m')
    expect(resolveKiroModel('claude-sonnet-5-1m-thinking')).toBe('claude-sonnet-5-1m')
  })

  test('resolves 5.5 and Fable thinking companions to their base wire IDs', () => {
    for (const [id, wireId] of [
      ['claude-opus-5-5', 'claude-opus-5.5'],
      ['claude-sonnet-5-5', 'claude-sonnet-5.5'],
      ['claude-fable-5-1', 'claude-fable-5.1'],
      ['claude-fable-5-2', 'claude-fable-5.2']
    ] as const) {
      expect(resolveKiroModel(id)).toBe(wireId)
      expect(resolveKiroModel(`${id}-thinking`)).toBe(wireId)
    }
  })

  test('uses the built-in million-token window for the new model IDs and aliases', () => {
    expect(getContextWindowSize('gpt-6.2-astra')).toBe(1000000)
    expect(getContextWindowSize('claude-fable-5-2-thinking')).toBe(1000000)
    expect(getContextWindowSize('claude-sonnet-5.5')).toBe(1000000)
    expect(getContextWindowSize('gpt-5.6-luna')).toBe(272000)
  })

  test('rejects removed qwen3-coder-480b slug', () => {
    expect(() => resolveKiroModel('qwen3-coder-480b')).toThrow(
      'Unsupported model: qwen3-coder-480b'
    )
  })

  test('supported model list excludes removed qwen3-coder-480b slug', () => {
    expect(SUPPORTED_MODELS).not.toContain('qwen3-coder-480b')
  })

  test('rejects unknown slugs', () => {
    expect(() => resolveKiroModel('this-model-does-not-exist')).toThrow(
      'Unsupported model: this-model-does-not-exist'
    )
  })
})
