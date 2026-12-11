/**
 * apiRelay/index.ts — Entry point for the API Relay system.
 *
 * Registers all built-in providers and exports the unified API.
 *
 * Usage:
 *   import { initApiRelay, sendApiPrompt } from './services/apiRelay/index.js'
 *   await initApiRelay(process.cwd())
 *   const response = await sendApiPrompt('Hello', 'openai')
 */

import { registerApiProvider, listApiProviders } from './ApiProviderRegistry.js'
import { createOpenAICompatibleAdapter } from './OpenAICompatibleAdapter.js'
import { createGeminiAdapter } from './GeminiAdapter.js'
import { loadApiKeysFromEnv, listConfiguredProviders } from './ApiKeyStore.js'

let initialized = false

/**
 * Initialize the API Relay system:
 *   1. Register all built-in provider adapters
 *   2. Load API keys from environment / .env
 */
export function initApiRelay(projectDir: string = process.cwd()): void {
  if (initialized) return
  initialized = true

  // ─── Register OpenAI ──────────────────────────────────────
  registerApiProvider(createOpenAICompatibleAdapter({
    providerId: 'openai',
    name: 'OpenAI',
    baseUrl: 'https://api.openai.com/v1',
    defaultModel: 'gpt-4o',
    models: [
      'gpt-4o',
      'gpt-4o-mini',
      'gpt-4.1',
      'gpt-4.1-mini',
      'gpt-4.1-nano',
      'o3',
      'o4-mini',
    ],
  }))

  // ─── Register Anthropic (OpenAI-compatible via messages endpoint) ──
  registerApiProvider(createOpenAICompatibleAdapter({
    providerId: 'anthropic',
    name: 'Anthropic Claude',
    baseUrl: 'https://api.anthropic.com/v1',
    defaultModel: 'claude-sonnet-4-20250514',
    models: [
      'claude-sonnet-4-20250514',
      'claude-opus-4-20250514',
      'claude-3-5-haiku-20241022',
    ],
    extraHeaders: {
      'anthropic-version': '2023-06-01',
    },
  }))

  // ─── Register DeepSeek ────────────────────────────────────
  registerApiProvider(createOpenAICompatibleAdapter({
    providerId: 'deepseek',
    name: 'DeepSeek',
    baseUrl: 'https://api.deepseek.com/v1',
    defaultModel: 'deepseek-chat',
    models: [
      'deepseek-chat',
      'deepseek-reasoner',
    ],
  }))

  // ─── Register Grok (x.ai) ────────────────────────────────
  registerApiProvider(createOpenAICompatibleAdapter({
    providerId: 'grok',
    name: 'Grok (xAI)',
    baseUrl: 'https://api.x.ai/v1',
    defaultModel: 'grok-3',
    models: [
      'grok-3',
      'grok-3-mini',
      'grok-2',
    ],
  }))

  // ─── Register Mistral ─────────────────────────────────────
  registerApiProvider(createOpenAICompatibleAdapter({
    providerId: 'mistral',
    name: 'Mistral AI',
    baseUrl: 'https://api.mistral.ai/v1',
    defaultModel: 'mistral-large-latest',
    models: [
      'mistral-large-latest',
      'mistral-medium-latest',
      'mistral-small-latest',
      'codestral-latest',
    ],
  }))

  // ─── Register OpenRouter (API aggregator) ─────────────────
  registerApiProvider(createOpenAICompatibleAdapter({
    providerId: 'openrouter',
    name: 'OpenRouter',
    baseUrl: 'https://openrouter.ai/api/v1',
    defaultModel: 'google/gemini-2.5-flash',
    models: [
      'google/gemini-2.5-flash',
      'google/gemini-2.5-pro',
      'anthropic/claude-sonnet-4',
      'openai/gpt-4o',
      'deepseek/deepseek-chat',
      'meta-llama/llama-4-maverick',
    ],
    extraHeaders: {
      'HTTP-Referer': 'https://github.com/openMCPWEBLOCK',
      'X-Title': 'openMCPWEBLOCK',
    },
  }))

  // ─── Register Gemini (native format) ──────────────────────
  registerApiProvider(createGeminiAdapter())

  // ─── Load API keys from .env ──────────────────────────────
  const loaded = loadApiKeysFromEnv(projectDir)
  const providers = listApiProviders()
  const configured = listConfiguredProviders()

  console.log(
    `[ApiRelay] Initialized: ${providers.length} providers registered, ` +
    `${loaded} keys loaded from .env, ${configured.length} providers configured`,
  )
}

// Re-export everything consumers need
export {
  registerApiProvider,
  getApiProvider,
  listApiProviders,
  listApiProviderIds,
  isApiProviderAvailable,
} from './ApiProviderRegistry.js'

export type {
  ApiProviderAdapter,
  ApiProviderConfig,
  ApiCompletionRequest,
  ApiCompletionResponse,
  ApiStreamChunk,
  ApiMessage,
  ApiToolCall,
  ApiToolDefinition,
} from './ApiProviderRegistry.js'

export {
  setApiKey,
  getApiKey,
  hasApiKey,
  clearApiKey,
  listConfiguredProviders,
  loadApiKeysFromEnv,
} from './ApiKeyStore.js'

export {
  createApiInstance,
  sendApiPrompt,
  getApiInstance,
  getApiInstanceForAgent,
  listApiInstances,
  releaseApiInstance,
  clearApiInstanceHistory,
  getApiInstanceStats,
} from './ApiRelayProvider.js'

export type {
  ApiInstance,
  ApiInstanceStatus,
  ApiRelayResponse,
} from './ApiRelayProvider.js'

export { createOpenAICompatibleAdapter } from './OpenAICompatibleAdapter.js'
export { createGeminiAdapter } from './GeminiAdapter.js'

export {
  ensureApiRelayReady,
  decidePromptRoute,
  sendUnifiedPrompt,
  getRoutingStatus,
} from './UnifiedPromptRouter.js'

export type {
  PromptRoutingMode,
  PromptRouteDecision,
} from './UnifiedPromptRouter.js'
