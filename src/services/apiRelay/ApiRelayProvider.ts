/**
 * ApiRelayProvider — Direct API-based relay, no Chrome needed.
 *
 * This is the API-native counterpart to WebRelayProvider. Instead of:
 *   Chrome → CDP → SA extension → web UI → DOM scraping → response
 *
 * It does:
 *   HTTP request → API → streamed response → done
 *
 * Benefits:
 *   - No Chrome process (saves 500MB+ RAM per instance)
 *   - No DOM observers or MutationObservers (zero memory leaks)
 *   - No extension installation or CDP connections
 *   - No "page not responding" issues
 *   - Faster response times (no DOM rendering overhead)
 *   - Reliable streaming (SSE/chunked transfer, not DOM polling)
 *   - Native tool/function calling support
 *   - Proper token counting and usage tracking
 *
 * Limitations:
 *   - Requires API keys (some services are paid)
 *   - No access to free-tier web interfaces
 *   - Some platforms don't have public APIs
 */

import type {
  ApiCompletionRequest,
  ApiCompletionResponse,
  ApiMessage,
  ApiToolCall,
  ApiToolDefinition,
} from './ApiProviderRegistry.js'
import { getApiProvider } from './ApiProviderRegistry.js'
import { getApiKey } from './ApiKeyStore.js'
import { randomUUID } from 'crypto'

// ─── Types ──────────────────────────────────────────────────────────

export type ApiInstanceStatus = 'created' | 'ready' | 'busy' | 'error' | 'stopped'

export interface ApiInstance {
  instanceId: string
  providerId: string
  model: string
  agentId?: string
  status: ApiInstanceStatus
  /** Conversation history for this instance */
  messages: ApiMessage[]
  /** System prompt, set once at creation */
  systemPrompt?: string
  /** Accumulated token usage */
  usage: {
    promptTokens: number
    completionTokens: number
    totalTokens: number
    requestCount: number
  }
  createdAt: number
  lastActiveAt: number
}

export interface ApiRelayResponse {
  content: string
  model: string
  finishReason: string
  toolCalls?: ApiToolCall[]
  usage?: ApiCompletionResponse['usage']
}

// ─── Instance Registry ──────────────────────────────────────────────

const instances = new Map<string, ApiInstance>()
const agentToInstance = new Map<string, string>()

export function createApiInstance(
  providerId: string,
  options?: {
    model?: string
    agentId?: string
    systemPrompt?: string
  },
): ApiInstance {
  const provider = getApiProvider(providerId)
  if (!provider) {
    throw new Error(
      `Proveedor API "${providerId}" no registrado. ` +
      'Usa /mcp api-providers para ver los disponibles.',
    )
  }

  const apiKey = getApiKey(providerId)
  if (!apiKey) {
    throw new Error(
      `No hay API key configurada para "${provider.config.name}". ` +
      `Configura la variable de entorno correspondiente o usa /mcp api-key set ${providerId} <key>.`,
    )
  }

  // Reuse existing instance for same agent+provider
  if (options?.agentId) {
    const existingId = agentToInstance.get(options.agentId)
    if (existingId) {
      const existing = instances.get(existingId)
      if (existing && existing.providerId === providerId && existing.status !== 'stopped') {
        return existing
      }
    }
  }

  const instanceId = `api-${randomUUID()}`
  const model = options?.model ?? provider.config.defaultModel

  const messages: ApiMessage[] = []
  if (options?.systemPrompt) {
    messages.push({ role: 'system', content: options.systemPrompt })
  }

  const instance: ApiInstance = {
    instanceId,
    providerId,
    model,
    agentId: options?.agentId,
    status: 'ready',
    messages,
    systemPrompt: options?.systemPrompt,
    usage: {
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      requestCount: 0,
    },
    createdAt: Date.now(),
    lastActiveAt: Date.now(),
  }

  instances.set(instanceId, instance)
  if (options?.agentId) {
    agentToInstance.set(options.agentId, instanceId)
  }

  console.log(
    `[ApiRelay] Created instance ${instanceId} ` +
    `(${provider.config.name}, model: ${model})`,
  )

  return instance
}

// ─── Core: Send Prompt ──────────────────────────────────────────────

/**
 * Send a prompt to an API instance and get the response.
 * This is the main entry point — equivalent to sendWebPrompt() in WebRelayProvider.
 */
export async function sendApiPrompt(
  prompt: string,
  providerId: string,
  options?: {
    instanceId?: string
    agentId?: string
    model?: string
    tools?: ApiToolDefinition[]
    systemPrompt?: string
    maxToolRounds?: number
    /** If true, start a fresh conversation (no history) */
    freshConversation?: boolean
    onStreamChunk?: (chunk: string) => void
  },
): Promise<string> {
  // Get or create instance
  let instance: ApiInstance | undefined
  if (options?.instanceId) {
    instance = instances.get(options.instanceId)
    if (!instance) {
      throw new Error(`Instancia API "${options.instanceId}" no encontrada.`)
    }
  } else if (options?.agentId) {
    const existingId = agentToInstance.get(options.agentId)
    instance = existingId ? instances.get(existingId) : undefined
  }

  if (!instance || instance.providerId !== providerId) {
    instance = createApiInstance(providerId, {
      model: options?.model,
      agentId: options?.agentId,
      systemPrompt: options?.systemPrompt,
    })
  }

  const provider = getApiProvider(providerId)
  if (!provider) {
    throw new Error(`Proveedor API "${providerId}" no registrado.`)
  }

  const apiKey = getApiKey(providerId)
  if (!apiKey) {
    throw new Error(`No hay API key para "${provider.config.name}".`)
  }

  // Fresh conversation resets history
  if (options?.freshConversation) {
    instance.messages = instance.systemPrompt
      ? [{ role: 'system', content: instance.systemPrompt }]
      : []
  }

  // Add user message
  instance.messages.push({ role: 'user', content: prompt })
  instance.status = 'busy'
  instance.lastActiveAt = Date.now()

  const maxToolRounds = options?.maxToolRounds ?? 5

  try {
    let response: ApiCompletionResponse

    // Tool-call loop
    for (let round = 0; round <= maxToolRounds; round++) {
      const request: ApiCompletionRequest = {
        messages: instance.messages,
        model: instance.model,
        tools: options?.tools,
        temperature: 0.7,
        maxTokens: provider.config.maxTokens,
      }

      if (options?.onStreamChunk) {
        // Streaming path
        let fullContent = ''
        let toolCalls: ApiToolCall[] | undefined
        for await (const chunk of provider.stream(request, apiKey)) {
          if (chunk.delta) {
            fullContent += chunk.delta
            options.onStreamChunk(chunk.delta)
          }
          if (chunk.toolCalls) {
            toolCalls = chunk.toolCalls
          }
        }
        response = {
          content: fullContent,
          model: instance.model,
          finishReason: toolCalls?.length ? 'tool_calls' : 'stop',
          toolCalls,
        }
      } else {
        // Non-streaming path
        response = await provider.complete(request, apiKey)
      }

      // Track usage
      if (response.usage) {
        instance.usage.promptTokens += response.usage.promptTokens
        instance.usage.completionTokens += response.usage.completionTokens
        instance.usage.totalTokens += response.usage.totalTokens
      }
      instance.usage.requestCount++

      // Add assistant response to history
      const assistantMessage: ApiMessage = {
        role: 'assistant',
        content: response.content,
      }
      if (response.toolCalls?.length) {
        assistantMessage.tool_calls = response.toolCalls
      }
      instance.messages.push(assistantMessage)

      // If no tool calls, we're done
      if (response.finishReason !== 'tool_calls' || !response.toolCalls?.length) {
        instance.status = 'ready'
        instance.lastActiveAt = Date.now()
        return response.content
      }

      // Execute tool calls — for now just return the tool call info
      // The caller (WebRelayCoordinator/WebToolBridge) handles actual execution
      // TODO: Integrate with existing tool execution pipeline
      console.log(
        `[ApiRelay] Instance ${instance.instanceId} requested ${response.toolCalls.length} tool call(s) — ` +
        'tool execution in API mode is pending integration.',
      )

      // For now, return the content + tool call info as text
      const toolCallSummary = response.toolCalls.map(tc => {
        try {
          const args = JSON.parse(tc.function.arguments)
          return `<function_call name="${tc.function.name}">${JSON.stringify(args, null, 2)}</function_call>`
        } catch {
          return `<function_call name="${tc.function.name}">${tc.function.arguments}</function_call>`
        }
      }).join('\n')

      instance.status = 'ready'
      instance.lastActiveAt = Date.now()
      return response.content
        ? `${response.content}\n\n${toolCallSummary}`
        : toolCallSummary
    }

    // Max tool rounds exceeded
    instance.status = 'ready'
    return '(máximo de rounds de herramientas alcanzado)'
  } catch (error) {
    instance.status = 'error'
    throw error
  }
}

// ─── Instance Management ────────────────────────────────────────────

export function getApiInstance(instanceId: string): ApiInstance | undefined {
  return instances.get(instanceId)
}

export function getApiInstanceForAgent(agentId: string): ApiInstance | undefined {
  const instanceId = agentToInstance.get(agentId)
  return instanceId ? instances.get(instanceId) : undefined
}

export function listApiInstances(): ApiInstance[] {
  return Array.from(instances.values())
}

export function releaseApiInstance(instanceId: string): void {
  const instance = instances.get(instanceId)
  if (!instance) return

  if (instance.agentId && agentToInstance.get(instance.agentId) === instanceId) {
    agentToInstance.delete(instance.agentId)
  }
  instance.status = 'stopped'
  instances.delete(instanceId)
  console.log(`[ApiRelay] Released instance ${instanceId}`)
}

export function clearApiInstanceHistory(instanceId: string): void {
  const instance = instances.get(instanceId)
  if (!instance) return
  instance.messages = instance.systemPrompt
    ? [{ role: 'system', content: instance.systemPrompt }]
    : []
  console.log(`[ApiRelay] Cleared conversation history for ${instanceId}`)
}

export function getApiInstanceStats(): {
  total: number
  ready: number
  busy: number
  error: number
  totalTokens: number
  totalRequests: number
} {
  let ready = 0
  let busy = 0
  let error = 0
  let totalTokens = 0
  let totalRequests = 0

  for (const instance of Array.from(instances.values())) {
    if (instance.status === 'ready') ready++
    else if (instance.status === 'busy') busy++
    else if (instance.status === 'error') error++
    totalTokens += instance.usage.totalTokens
    totalRequests += instance.usage.requestCount
  }

  return {
    total: instances.size,
    ready,
    busy,
    error,
    totalTokens,
    totalRequests,
  }
}
