/**
 * OpenAI-Compatible Provider — Works with OpenAI, DeepSeek, Grok (x.ai),
 * OpenRouter, and any other API following the OpenAI chat completions format.
 *
 * One adapter, many providers. The only differences are:
 *   - baseUrl
 *   - available models
 *   - API key
 *
 * This is by far the most common API format in the industry.
 */

import type {
  ApiProviderAdapter,
  ApiProviderConfig,
  ApiCompletionRequest,
  ApiCompletionResponse,
  ApiStreamChunk,
  ApiToolCall,
} from './ApiProviderRegistry.js'

interface OpenAICompatibleOptions {
  providerId: string
  name: string
  baseUrl: string
  defaultModel: string
  models: string[]
  supportsToolCalling?: boolean
  maxTokens?: number
  requestTimeoutMs?: number
  /** Custom headers to send with every request */
  extraHeaders?: Record<string, string>
}

export function createOpenAICompatibleAdapter(
  options: OpenAICompatibleOptions,
): ApiProviderAdapter {
  const config: ApiProviderConfig = {
    providerId: options.providerId,
    name: options.name,
    baseUrl: options.baseUrl.replace(/\/+$/, ''),
    defaultModel: options.defaultModel,
    models: options.models,
    supportsStreaming: true,
    supportsToolCalling: options.supportsToolCalling ?? true,
    maxTokens: options.maxTokens ?? 4096,
    requestTimeoutMs: options.requestTimeoutMs ?? 180_000,
  }

  function buildHeaders(apiKey: string): Record<string, string> {
    return {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${apiKey}`,
      ...(options.extraHeaders ?? {}),
    }
  }

  function buildRequestBody(request: ApiCompletionRequest): Record<string, unknown> {
    const body: Record<string, unknown> = {
      model: request.model ?? config.defaultModel,
      messages: request.messages.map(msg => {
        const m: Record<string, unknown> = {
          role: msg.role,
          content: msg.content,
        }
        if (msg.name) m.name = msg.name
        if (msg.tool_call_id) m.tool_call_id = msg.tool_call_id
        if (msg.tool_calls) m.tool_calls = msg.tool_calls
        return m
      }),
      temperature: request.temperature ?? 0.7,
      max_tokens: request.maxTokens ?? config.maxTokens,
    }
    if (request.tools?.length) {
      body.tools = request.tools
    }
    if (request.stream) {
      body.stream = true
    }
    return body
  }

  function parseResponse(data: Record<string, unknown>): ApiCompletionResponse {
    const choice = (data.choices as any[])?.[0]
    if (!choice) {
      throw new Error(`${config.name} API returned no choices`)
    }
    const message = choice.message ?? {}
    const toolCalls: ApiToolCall[] | undefined = message.tool_calls?.map(
      (tc: any) => ({
        id: tc.id,
        type: 'function' as const,
        function: {
          name: tc.function.name,
          arguments: tc.function.arguments,
        },
      }),
    )
    const usage = data.usage as
      | { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number }
      | undefined
    return {
      content: message.content ?? '',
      model: (data.model as string) ?? config.defaultModel,
      finishReason: choice.finish_reason === 'tool_calls'
        ? 'tool_calls'
        : choice.finish_reason === 'length'
          ? 'length'
          : toolCalls?.length
            ? 'tool_calls'
            : 'stop',
      toolCalls,
      usage: usage
        ? {
          promptTokens: usage.prompt_tokens ?? 0,
          completionTokens: usage.completion_tokens ?? 0,
          totalTokens: usage.total_tokens ?? 0,
        }
        : undefined,
    }
  }

  const adapter: ApiProviderAdapter = {
    config,

    async complete(
      request: ApiCompletionRequest,
      apiKey: string,
    ): Promise<ApiCompletionResponse> {
      const body = buildRequestBody({ ...request, stream: false })
      const response = await fetch(`${config.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: buildHeaders(apiKey),
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(config.requestTimeoutMs),
      })
      if (!response.ok) {
        const text = await response.text().catch(() => '')
        throw new Error(
          `${config.name} API error ${response.status}: ${text.slice(0, 500)}`,
        )
      }
      const data = await response.json()
      return parseResponse(data as Record<string, unknown>)
    },

    async *stream(
      request: ApiCompletionRequest,
      apiKey: string,
    ): AsyncIterable<ApiStreamChunk> {
      const body = buildRequestBody({ ...request, stream: true })
      const response = await fetch(`${config.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: buildHeaders(apiKey),
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(config.requestTimeoutMs),
      })
      if (!response.ok) {
        const text = await response.text().catch(() => '')
        throw new Error(
          `${config.name} API error ${response.status}: ${text.slice(0, 500)}`,
        )
      }
      if (!response.body) {
        throw new Error(`${config.name} API returned no stream body`)
      }

      const reader = response.body.getReader()
      const decoder = new TextDecoder()
      let buffer = ''
      const accumulatedToolCalls = new Map<number, {
        id: string
        name: string
        arguments: string
      }>()

      try {
        while (true) {
          const { done, value } = await reader.read()
          if (done) break

          buffer += decoder.decode(value, { stream: true })
          const lines = buffer.split('\n')
          buffer = lines.pop() ?? ''

          for (const line of lines) {
            const trimmed = line.trim()
            if (!trimmed || !trimmed.startsWith('data: ')) continue
            const payload = trimmed.slice(6)
            if (payload === '[DONE]') {
              // Emit final tool calls if any accumulated
              if (accumulatedToolCalls.size > 0) {
                const toolCalls: ApiToolCall[] = Array.from(
                  accumulatedToolCalls.values(),
                ).map(tc => ({
                  id: tc.id,
                  type: 'function' as const,
                  function: {
                    name: tc.name,
                    arguments: tc.arguments,
                  },
                }))
                yield { delta: '', done: true, toolCalls }
              } else {
                yield { delta: '', done: true }
              }
              return
            }

            let chunk: any
            try {
              chunk = JSON.parse(payload)
            } catch {
              continue
            }

            const delta = chunk.choices?.[0]?.delta
            if (!delta) continue

            // Accumulate tool call deltas
            if (delta.tool_calls) {
              for (const tc of delta.tool_calls) {
                const index = tc.index ?? 0
                const existing = accumulatedToolCalls.get(index)
                if (existing) {
                  if (tc.function?.arguments) {
                    existing.arguments += tc.function.arguments
                  }
                } else {
                  accumulatedToolCalls.set(index, {
                    id: tc.id ?? `call_${index}`,
                    name: tc.function?.name ?? '',
                    arguments: tc.function?.arguments ?? '',
                  })
                }
              }
            }

            const text = delta.content ?? ''
            if (text) {
              yield { delta: text, done: false }
            }
          }
        }
      } finally {
        reader.releaseLock()
      }
    },

    async healthCheck(apiKey: string): Promise<{ ok: boolean; reason?: string }> {
      try {
        const response = await fetch(`${config.baseUrl}/models`, {
          method: 'GET',
          headers: buildHeaders(apiKey),
          signal: AbortSignal.timeout(10_000),
        })
        if (response.ok) return { ok: true }
        if (response.status === 401) {
          return { ok: false, reason: 'API key inválida o expirada' }
        }
        return { ok: false, reason: `HTTP ${response.status}` }
      } catch (error) {
        return {
          ok: false,
          reason: error instanceof Error ? error.message : String(error),
        }
      }
    },
  }

  return adapter
}
