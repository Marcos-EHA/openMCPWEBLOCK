/**
 * UnifiedPromptRouter — Routes prompts to the best available backend:
 *   1. Headless Web Client (direct HTTP, no Chrome — free, lightweight)
 *   2. API providers (apiRelay, requires API keys — paid, reliable)
 *   3. Web Relay (Chrome/CDP — heavy, but universal)
 *
 * Priority: headless > api > chrome
 *
 * Headless mode replicates browser HTTP requests using captured session
 * cookies from the Master Session. No Chrome process needed.
 * Eliminates ~500MB RAM per agent instance, all DOM overhead, and
 * "page not responding" issues.
 */

import {
  initApiRelay,
  getApiProvider,
  hasApiKey,
  sendApiPrompt,
  listApiProviders,
  listConfiguredProviders,
  getApiInstanceStats,
} from '../apiRelay/index.js'

/**
 * Mapping from webPlatforms.ts IDs to API provider IDs.
 * Not all web platforms have API equivalents.
 */
const PLATFORM_TO_API_PROVIDER: Record<string, string> = {
  'chatgpt': 'openai',
  'gemini': 'gemini-api',
  'aistudio': 'gemini-api',
  'claude': 'anthropic',
  'deepseek': 'deepseek',
  'grok': 'grok',
}

/**
 * Platforms that are web-only (no API available).
 * These always go through headless or Chrome/CDP.
 */
const WEB_ONLY_PLATFORMS = new Set([
  'arena',
  'perplexity',
  'kimi',
  'qwen',
  'chathub',
  'chatx',
  'zai',
])

export type PromptRoutingMode = 'auto' | 'api' | 'web' | 'headless'

export interface PromptRouteDecision {
  backend: 'headless' | 'api' | 'web'
  providerId: string
  reason: string
}

let apiRelayInitialized = false

/**
 * Ensure the API Relay system is initialized.
 */
export function ensureApiRelayReady(projectDir: string = process.cwd()): void {
  if (!apiRelayInitialized) {
    initApiRelay(projectDir)
    apiRelayInitialized = true
  }
}

/**
 * Decide how to route a prompt based on platformId and configuration.
 *
 * Priority order:
 *   1. headless (free, no Chrome, direct HTTP with session cookies)
 *   2. api (paid, no Chrome, official API keys)
 *   3. web/Chrome (heavy, universal, any platform)
 */
export function decidePromptRoute(
  platformId: string,
  mode: PromptRoutingMode = 'auto',
): PromptRouteDecision {
  // Explicit web mode — always Chrome
  if (mode === 'web') {
    return {
      backend: 'web',
      providerId: platformId,
      reason: 'Modo web explícito: usando Chrome/CDP',
    }
  }

  // Explicit headless mode
  if (mode === 'headless') {
    return {
      backend: 'headless',
      providerId: platformId,
      reason: 'Modo headless explícito: HTTP directo sin Chrome',
    }
  }

  // AUTO mode — try headless first, then API, then Chrome

  // Check if headless adapter is available for this platform
  // We lazily check to avoid importing headlessWeb when not needed
  const headlessPlatforms = new Set(['claude', 'arena', 'qwen', 'deepseek'])
  if (headlessPlatforms.has(platformId)) {
    return {
      backend: 'headless',
      providerId: platformId,
      reason: `Headless HTTP directo para ${platformId} (sin Chrome, sin API key)`,
    }
  }

  // Web-only platforms without headless adapter — check API, then Chrome
  if (WEB_ONLY_PLATFORMS.has(platformId) && !headlessPlatforms.has(platformId)) {
    return {
      backend: 'web',
      providerId: platformId,
      reason: `${platformId} no tiene adaptador headless ni API: usando Chrome/CDP`,
    }
  }

  // Check if we have an API provider for this platform
  const apiProviderId = PLATFORM_TO_API_PROVIDER[platformId]
  if (!apiProviderId) {
    return {
      backend: 'web',
      providerId: platformId,
      reason: `No hay adaptador API ni headless para ${platformId}: usando Chrome/CDP`,
    }
  }

  // Check if API key is available
  if (!hasApiKey(apiProviderId)) {
    if (mode === 'api') {
      throw new Error(
        `Modo API explícito pero no hay API key para ${apiProviderId}. ` +
        `Configura la variable de entorno correspondiente.`,
      )
    }
    return {
      backend: 'web',
      providerId: platformId,
      reason: `Sin API key para ${apiProviderId}: fallback a Chrome/CDP`,
    }
  }

  // Check if provider is registered
  const provider = getApiProvider(apiProviderId)
  if (!provider) {
    return {
      backend: 'web',
      providerId: platformId,
      reason: `Proveedor ${apiProviderId} no registrado: fallback a Chrome/CDP`,
    }
  }

  // API is available and configured — use it
  return {
    backend: 'api',
    providerId: apiProviderId,
    reason: `API directa via ${provider.config.name} (sin Chrome)`,
  }
}

/**
 * Send a prompt using the best available backend.
 *
 * Priority: headless > api > chrome
 *
 * This is the unified entry point that replaces direct calls to
 * sendWebPrompt() when the caller doesn't care about the backend.
 */
export async function sendUnifiedPrompt(
  prompt: string,
  platformId: string,
  options?: {
    agentId?: string
    mode?: PromptRoutingMode
    model?: string
    systemPrompt?: string
    sourceId?: string
    conversationId?: string
    onStreamChunk?: (chunk: string) => void
  },
): Promise<{ response: string; backend: 'headless' | 'api' | 'web'; providerId: string }> {
  ensureApiRelayReady()

  const route = decidePromptRoute(platformId, options?.mode)

  // Headless backend — direct HTTP with session cookies
  if (route.backend === 'headless') {
    try {
      const { sendHeadlessPrompt, initHeadlessWeb } = await import('../headlessWeb/index.js')
      initHeadlessWeb()
      const result = await sendHeadlessPrompt(prompt, platformId, {
        sourceId: options?.sourceId,
        conversationId: options?.conversationId,
        model: options?.model,
        onStreamChunk: options?.onStreamChunk,
      })
      return { response: result.content, backend: 'headless', providerId: platformId }
    } catch (err) {
      // Headless failed — report the error, do NOT silently fall back
      // The user chose headless to avoid Chrome and API keys
      const msg = err instanceof Error ? err.message : String(err)
      throw new Error(
        `[Headless] Error en ${platformId}: ${msg}\n` +
        `Si las cookies expiraron, usa /mcp headless-refresh para recapturarlas.`,
      )
    }
  }

  // API backend
  if (route.backend === 'api') {
    try {
      const response = await sendApiPrompt(prompt, route.providerId, {
        agentId: options?.agentId,
        model: options?.model,
        systemPrompt: options?.systemPrompt,
        onStreamChunk: options?.onStreamChunk,
      })
      return { response, backend: 'api', providerId: route.providerId }
    } catch (err) {
      // API failed — fallback to Chrome
      const msg = err instanceof Error ? err.message : String(err)
      console.warn(`[UnifiedRouter] API failed for ${route.providerId}: ${msg}`)
      const { sendWebPrompt } = await import('../webRelay/WebRelayProvider.js')
      const response = await sendWebPrompt(prompt, platformId, options?.agentId)
      return { response, backend: 'web', providerId: platformId }
    }
  }

  // Web/Chrome backend — dynamic import to avoid circular deps
  const { sendWebPrompt } = await import('../webRelay/WebRelayProvider.js')
  const response = await sendWebPrompt(prompt, platformId, options?.agentId)
  return { response, backend: 'web', providerId: platformId }
}

/**
 * Get a summary of what's available and configured.
 */
export function getRoutingStatus(): {
  headlessPlatforms: string[]
  apiProviders: Array<{ id: string; name: string; configured: boolean }>
  webOnlyPlatforms: string[]
  apiInstanceStats: ReturnType<typeof getApiInstanceStats>
  configuredProviders: string[]
} {
  ensureApiRelayReady()

  const providers = listApiProviders()
  const configured = new Set(listConfiguredProviders())
  const headlessPlatforms = ['claude', 'arena', 'qwen', 'deepseek']

  return {
    headlessPlatforms,
    apiProviders: providers.map(p => ({
      id: p.config.providerId,
      name: p.config.name,
      configured: configured.has(p.config.providerId),
    })),
    webOnlyPlatforms: Array.from(WEB_ONLY_PLATFORMS),
    apiInstanceStats: getApiInstanceStats(),
    configuredProviders: Array.from(configured),
  }
}
