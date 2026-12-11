/**
 * ApiProviderRegistry — Registry of API-based AI providers.
 *
 * Each provider knows how to:
 *   1. Send a prompt and get a streamed/complete response
 *   2. Handle tool/function calls if the API supports them
 *   3. Manage conversation history (multi-turn)
 *   4. Report its own health/availability
 *
 * This replaces the Chrome → CDP → SA extension → web UI pipeline
 * with a direct HTTP/SSE connection to the provider's API.
 *
 * No Chrome process. No extension. No DOM. No memory leaks.
 */

export interface ApiProviderConfig {
  /** Provider ID matching webPlatforms.ts where possible */
  providerId: string
  /** Human-readable name */
  name: string
  /** API base URL */
  baseUrl: string
  /** Default model to use */
  defaultModel: string
  /** Available models */
  models: string[]
  /** Whether this provider supports streaming (SSE) */
  supportsStreaming: boolean
  /** Whether this provider supports function/tool calling */
  supportsToolCalling: boolean
  /** Max tokens per request (provider-imposed) */
  maxTokens: number
  /** Request timeout in ms */
  requestTimeoutMs: number
}

export interface ApiMessage {
  role: 'system' | 'user' | 'assistant' | 'tool'
  content: string
  name?: string
  tool_call_id?: string
  tool_calls?: ApiToolCall[]
}

export interface ApiToolCall {
  id: string
  type: 'function'
  function: {
    name: string
    arguments: string
  }
}

export interface ApiToolDefinition {
  type: 'function'
  function: {
    name: string
    description: string
    parameters: Record<string, unknown>
  }
}

export interface ApiCompletionRequest {
  messages: ApiMessage[]
  model?: string
  tools?: ApiToolDefinition[]
  temperature?: number
  maxTokens?: number
  stream?: boolean
}

export interface ApiCompletionResponse {
  content: string
  model: string
  finishReason: 'stop' | 'tool_calls' | 'length' | 'error'
  toolCalls?: ApiToolCall[]
  usage?: {
    promptTokens: number
    completionTokens: number
    totalTokens: number
  }
}

export interface ApiStreamChunk {
  delta: string
  done: boolean
  toolCalls?: ApiToolCall[]
}

/**
 * Base interface that every API provider adapter must implement.
 */
export interface ApiProviderAdapter {
  readonly config: ApiProviderConfig

  /**
   * Send a completion request and get the full response.
   * This is the non-streaming path.
   */
  complete(
    request: ApiCompletionRequest,
    apiKey: string,
  ): Promise<ApiCompletionResponse>

  /**
   * Send a completion request and stream chunks back.
   * Returns an async iterable of chunks.
   */
  stream(
    request: ApiCompletionRequest,
    apiKey: string,
  ): AsyncIterable<ApiStreamChunk>

  /**
   * Check if the provider is reachable and the API key is valid.
   */
  healthCheck(apiKey: string): Promise<{ ok: boolean; reason?: string }>
}

// ─── Provider Registry ──────────────────────────────────────────────

const providers = new Map<string, ApiProviderAdapter>()

export function registerApiProvider(adapter: ApiProviderAdapter): void {
  providers.set(adapter.config.providerId, adapter)
}

export function getApiProvider(providerId: string): ApiProviderAdapter | undefined {
  return providers.get(providerId)
}

export function listApiProviders(): ApiProviderAdapter[] {
  return Array.from(providers.values())
}

export function listApiProviderIds(): string[] {
  return Array.from(providers.keys())
}

export function isApiProviderAvailable(providerId: string): boolean {
  return providers.has(providerId)
}
