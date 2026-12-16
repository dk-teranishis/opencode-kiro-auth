import { MODEL_MAPPING, SUPPORTED_MODELS, isLongContextModel } from '../constants'

export function resolveKiroModel(model: string): string {
  const resolved = MODEL_MAPPING[model]
  if (!resolved) {
    throw new Error(`Unsupported model: ${model}. Supported models: ${SUPPORTED_MODELS.join(', ')}`)
  }
  return resolved
}

const GPT_272K_MODELS = new Set(['gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna'])
const NEW_1M_MODELS = new Set([
  'claude-sonnet-5.5',
  'claude-fable-5.1',
  'claude-fable-5.2',
  'gpt-6-luna',
  'gpt-6.2-astra',
  'amazon-ergo',
  'kimi-k3'
])

export function getContextWindowSize(model: string): number {
  if (GPT_272K_MODELS.has(model)) return 272000
  return isLongContextModel(model) || NEW_1M_MODELS.has(MODEL_MAPPING[model] ?? model)
    ? 1000000
    : 200000
}
