import type { Effort } from './config/schema.js'
import { THINKING_BUDGETS } from './effort.js'
import type { ModelCatalog } from './model-catalog.js'
import { resolveKiroModel } from './models.js'
import { getRequestFieldsProfile } from './request-fields-profile.js'

type Modalities = {
  input: Array<'text' | 'image' | 'pdf'>
  output: ['text']
}

const TEXT_ONLY: Modalities = { input: ['text'], output: ['text'] }
const TEXT_IMAGE: Modalities = { input: ['text', 'image'], output: ['text'] }
const MULTIMODAL: Modalities = { input: ['text', 'image', 'pdf'], output: ['text'] }

const CONTEXT_200K = { context: 200000, output: 64000 }
const CONTEXT_1M = { context: 1000000, output: 64000 }

interface ModelSpec {
  /** Display name, without the credit multiplier suffix. */
  name: string
  /** Kiro credit multiplier, rendered into the display name. */
  rate: string
  limit: { context: number; output: number }
  modalities: Modalities
  /**
   * `companion` emits a `-thinking` model alongside the base entry. `native`
   * marks the base model itself as reasoning-capable (used by GPT-5.6).
   */
  effort?: 'companion' | 'native'
}

/**
 * Models Kiro exposes, keyed by the OpenCode-facing model ID. Claude reasoning
 * uses `output_config.effort`; GPT-5.6 reasoning uses `reasoning.effort`.
 */
const MODEL_SPECS: Record<string, ModelSpec> = {
  auto: { name: 'Auto', rate: '1.0x', limit: CONTEXT_200K, modalities: MULTIMODAL },

  // Claude Sonnet
  'claude-sonnet-4': {
    name: 'Claude Sonnet 4.0',
    rate: '1.3x',
    limit: CONTEXT_200K,
    modalities: MULTIMODAL
  },
  'claude-sonnet-4-5': {
    name: 'Claude Sonnet 4.5',
    rate: '1.3x',
    limit: CONTEXT_200K,
    modalities: MULTIMODAL,
    effort: 'companion'
  },
  'claude-sonnet-4-6': {
    name: 'Claude Sonnet 4.6',
    rate: '1.3x',
    limit: CONTEXT_1M,
    modalities: MULTIMODAL,
    effort: 'companion'
  },
  'claude-sonnet-5': {
    name: 'Claude Sonnet 5',
    rate: '1.3x',
    limit: CONTEXT_1M,
    modalities: MULTIMODAL,
    effort: 'companion'
  },
  'claude-sonnet-5-5': {
    name: 'Claude Sonnet 5.5',
    rate: '1.3x',
    limit: { context: 1000000, output: 128000 },
    modalities: MULTIMODAL,
    effort: 'companion'
  },

  // Claude Haiku
  'claude-haiku-4-5': {
    name: 'Claude Haiku 4.5',
    rate: '0.4x',
    limit: CONTEXT_200K,
    modalities: TEXT_IMAGE
  },
  'claude-haiku-5-5': {
    name: 'Claude Haiku 5.5',
    rate: '0.3x',
    limit: CONTEXT_1M,
    modalities: TEXT_IMAGE
  },

  // Claude Opus
  'claude-opus-4-5': {
    name: 'Claude Opus 4.5',
    rate: '2.2x',
    limit: CONTEXT_200K,
    modalities: MULTIMODAL,
    effort: 'companion'
  },
  'claude-opus-4-6': {
    name: 'Claude Opus 4.6',
    rate: '2.2x',
    limit: CONTEXT_1M,
    modalities: MULTIMODAL,
    effort: 'companion'
  },
  'claude-opus-4-7': {
    name: 'Claude Opus 4.7',
    rate: '2.2x',
    limit: CONTEXT_1M,
    modalities: MULTIMODAL,
    effort: 'companion'
  },
  'claude-opus-4-8': {
    name: 'Claude Opus 4.8',
    rate: '2.2x',
    limit: CONTEXT_1M,
    modalities: MULTIMODAL,
    effort: 'companion'
  },
  'claude-opus-5': {
    name: 'Claude Opus 5',
    rate: '2.2x',
    limit: CONTEXT_1M,
    modalities: MULTIMODAL,
    effort: 'companion'
  },
  'claude-opus-5-5': {
    name: 'Claude Opus 5.5',
    rate: '2x',
    limit: CONTEXT_1M,
    modalities: MULTIMODAL,
    effort: 'companion'
  },
  'claude-fable-5-1': {
    name: 'Claude Fable 5.1',
    rate: '6x',
    limit: CONTEXT_1M,
    modalities: MULTIMODAL,
    effort: 'companion'
  },
  'claude-fable-5-2': {
    name: 'Claude Fable 5.2',
    rate: '6x',
    limit: CONTEXT_1M,
    modalities: MULTIMODAL,
    effort: 'companion'
  },
  // OpenAI GPT-5.6
  'gpt-5.6-sol': {
    name: 'GPT-5.6 Sol',
    rate: '4.4x',
    limit: { context: 272000, output: 64000 },
    modalities: TEXT_ONLY,
    effort: 'native'
  },
  'gpt-5.6-terra': {
    name: 'GPT-5.6 Terra',
    rate: '2.2x',
    limit: { context: 272000, output: 64000 },
    modalities: TEXT_ONLY,
    effort: 'native'
  },
  'gpt-5.6-luna': {
    name: 'GPT-5.6 Luna',
    rate: '1.1x',
    limit: { context: 272000, output: 64000 },
    modalities: TEXT_ONLY,
    effort: 'native'
  },
  'gpt-6-luna': {
    name: 'GPT 6 Luna',
    rate: '0.2x',
    limit: CONTEXT_1M,
    modalities: TEXT_IMAGE,
    effort: 'native'
  },
  'gpt-6.2-astra': {
    name: 'GPT 6.2 Astra',
    rate: '7.2x',
    limit: CONTEXT_1M,
    modalities: TEXT_IMAGE,
    effort: 'native'
  },
  'amazon-ergo': {
    name: 'Amazon Ergo',
    rate: '1.2x',
    limit: CONTEXT_1M,
    modalities: TEXT_ONLY
  },

  // Open weight models
  'deepseek-3.2': {
    name: 'DeepSeek 3.2',
    rate: '0.25x',
    limit: { context: 128000, output: 64000 },
    modalities: TEXT_ONLY
  },
  'glm-5': { name: 'GLM-5', rate: '0.5x', limit: CONTEXT_200K, modalities: TEXT_ONLY },
  'minimax-m2.5': {
    name: 'MiniMax M2.5',
    rate: '0.25x',
    limit: { context: 196000, output: 64000 },
    modalities: TEXT_ONLY
  },
  'minimax-m2.1': {
    name: 'MiniMax M2.1',
    rate: '0.15x',
    limit: { context: 196000, output: 64000 },
    modalities: TEXT_ONLY
  },
  'qwen3-coder-next': {
    name: 'Qwen3 Coder Next',
    rate: '0.05x',
    limit: { context: 256000, output: 64000 },
    modalities: TEXT_ONLY
  },
  'kimi-k3': {
    name: 'Kimi K3',
    rate: '2.4x',
    limit: { context: 1000000, output: 131072 },
    modalities: TEXT_IMAGE
  }
}

/**
 * Build the thinking variants a model supports.
 *
 * Levels come from the model's own effort capabilities, so xhigh only appears on
 * models that accept it and the budgets stay in step with budgetToEffort.
 */
function buildVariants(levels: readonly Effort[]): Record<string, unknown> {
  const variants: Record<string, unknown> = {}

  for (const level of levels) {
    variants[level] = { thinkingConfig: { thinkingBudget: THINKING_BUDGETS[level] } }
  }

  return variants
}

/**
 * Model registry advertised to OpenCode.
 *
 * `-thinking` entries carry `reasoning` and `interleaved`. Both are required:
 * `reasoning` declares the capability, and `interleaved.field` tells OpenCode
 * that reasoning arrives in the non-standard `reasoning_content` delta this
 * plugin emits (see streaming/openai-converter.ts). Without them OpenCode
 * silently drops every reasoning chunk and no thinking block is rendered.
 */
export function buildModelRegistry(catalog?: ModelCatalog): Record<string, unknown> {
  const models: Record<string, unknown> = {}

  for (const [modelID, spec] of Object.entries(MODEL_SPECS)) {
    const kiroModel = resolveKiroModel(modelID)
    const caps = catalog?.get(kiroModel)
    const profile = getRequestFieldsProfile(kiroModel, caps)
    const input = caps?.inputTypes?.length ? [...caps.inputTypes] : spec.modalities.input
    // The catalog can omit PDF even when Kiro accepts it via DocumentBlock.
    if (spec.modalities.input.includes('pdf') && !input.includes('pdf')) input.push('pdf')
    const base: Record<string, unknown> = {
      name: `${spec.name} (${spec.rate})`,
      limit: {
        context: caps?.maxInputTokens ?? spec.limit.context,
        output: caps?.maxOutputTokens ?? spec.limit.output
      },
      modalities: { input, output: spec.modalities.output }
    }

    if (!profile.levels.length && spec.effort !== 'companion') {
      models[modelID] = base
      continue
    }

    const reasoning = {
      reasoning: true,
      interleaved: { field: 'reasoning_content' },
      variants: buildVariants(profile.acceptsBlock ? profile.levels : [])
    }

    if (spec.effort !== 'companion') {
      models[modelID] = { ...base, ...reasoning }
      continue
    }

    models[modelID] = base
    models[`${modelID}-thinking`] = {
      ...base,
      name: `${spec.name} Thinking (${spec.rate})`,
      ...reasoning
    }
  }

  return models
}
