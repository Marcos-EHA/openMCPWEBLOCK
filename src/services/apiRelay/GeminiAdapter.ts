/**
 * GeminiAdapter — Native Gemini API adapter (uses Google's own format,
 * not OpenAI-compatible).
 *
 * Uses the Gemini API v1beta generateContent endpoint directly.
 * Supports streaming via SSE and function calling.
 */

import type {
  ApiProviderAdapter,
  ApiProviderConfig,
  ApiCompletionRequest,
  ApiCompletionResponse,
  ApiStreamChunk,
  ApiToolCall,
} from './ApiProviderRegistry.js'

const GEMINI_API_BASE = 'https://generativelanguage.googleapis.com/v1beta'

export function createGeminiAdapter(): ApiProviderAdapter {
  const config: ApiProviderConfig = {
    providerId: 'gemini-api',
    name: 'Google Gemini',
    baseUrl: GEMINI_API_BASE,
    defaultModel: 'gemini-2.5-flash',
    models: [
      'gemini-3.8-flash',
      'gemini-2.5-flash',
      'gemini-2.5-flash-lite',
      'gemini-2.5-pro',
    ],
    supportsStreaming: true,
    supportsToolCalling: true,
    maxTokens: 8192,
    requestTimeoutMs: 180_000,
  }

  function convertToGeminiMessages(
    messages: ApiCompletionRequest['messages'],
  ): { systemInstruction?: any; contents: any[] } {
    let systemInstruction: any = undefined
    const contents: any[] = []

    for (const msg of messages) {
      if (msg.role === 'system') {
        systemInstruction = { parts: [{ text: msg.content }] }
        continue
      }
      if (msg.role === 'tool') {
        contents.push({
          role: 'user',
          parts: [{
            functionResponse: {
              name: msg.name ?? 'unknown',
              response: { result: msg.content },
            },
          }],
        })
        continue
      }
      if (msg.role === 'assistant') {
        const parts: any[] = []
        if (msg.content) parts.push({ text: msg.content })
        if (msg.tool_calls) {
          for (const tc of msg.tool_calls) {
            let args: Record<string, unknown> = {}
            try {
              args = JSON.parse(tc.function.arguments)
            } catch { /* keep empty */ }
            parts.push({
              functionCall: {
                name: tc.function.name,
                args,
              },
            })
          }
        }
        if (parts.length > 0) {
          contents.push({ role: 'model', parts })
        }
        continue
      }
      // user
      contents.push({
        role: 'user',
        parts: [{ text: msg.content }],
      })
    }
    return { systemInstruction, contents }
  }

  function convertTools(tools?: ApiCompletionRequest['tools']): any[] | undefined {
    if (!tools?.length) return undefined
    return [{
      functionDeclarations: tools.map(t => ({
        name: t.function.name,
        description: t.function.description,
        parameters: t.function.parameters,
      })),
    }]
  }

  const adapter: ApiProviderAdapter = {
    config,

    async complete(
      request: ApiCompletionRequest,
      apiKey: string,
    ): Promise<ApiCompletionResponse> {
      const model = request.model ?? config.defaultModel
      const { systemInstruction, contents } = convertToGeminiMessages(request.messages)
      const url = `${GEMINI_API_BASE}/models/${model}:generateContent?key=${apiKey}`

      const body: Record<string, unknown> = {
        contents,
        generationConfig: {
          temperature: request.temperature ?? 0.7,
          maxOutputTokens: request.maxTokens ?? config.maxTokens,
        },
      }
      if (systemInstruction) body.systemInstruction = systemInstruction
      const tools = convertTools(request.tools)
      if (tools) body.tools = tools

      const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(config.requestTimeoutMs),
      })
      if (!response.ok) {
        const text = await response.text().catch(() => '')
        throw new Error(`Gemini API error ${response.status}: ${text.slice(0, 500)}`)
      }

      const data = await response.json() as any
      const parts = data.candidates?.[0]?.content?.parts ?? []
      const textParts = parts.filter((p: any) => p.text)
      const functionCalls = parts.filter((p: any) => p.functionCall)

      const toolCalls: ApiToolCall[] | undefined = functionCalls.length > 0
        ? functionCalls.map((p: any, i: number) => ({
          id: `call_${i}`,
          type: 'function' as const,
          function: {
            name: p.functionCall.name,
            arguments: JSON.stringify(p.functionCall.args ?? {}),
          },
        }))
        : undefined

      const usage = data.usageMetadata
      return {
        content: textParts.map((p: any) => p.text).join(''),
        model,
        finishReason: toolCalls?.length ? 'tool_calls' : 'stop',
        toolCalls,
        usage: usage
          ? {
            promptTokens: usage.promptTokenCount ?? 0,
            completionTokens: usage.candidatesTokenCount ?? 0,
            totalTokens: usage.totalTokenCount ?? 0,
          }
          : undefined,
      }
    },

    async *stream(
      request: ApiCompletionRequest,
      apiKey: string,
    ): AsyncIterable<ApiStreamChunk> {
      const model = request.model ?? config.defaultModel
      const { systemInstruction, contents } = convertToGeminiMessages(request.messages)
      const url = `${GEMINI_API_BASE}/models/${model}:streamGenerateContent?key=${apiKey}&alt=sse`

      const body: Record<string, unknown> = {
        contents,
        generationConfig: {
          temperature: request.temperature ?? 0.7,
          maxOutputTokens: request.maxTokens ?? config.maxTokens,
        },
      }
      if (systemInstruction) body.systemInstruction = systemInstruction
      const tools = convertTools(request.tools)
      if (tools) body.tools = tools

      const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(config.requestTimeoutMs),
      })
      if (!response.ok) {
        const text = await response.text().catch(() => '')
        throw new Error(`Gemini API error ${response.status}: ${text.slice(0, 500)}`)
      }
      if (!response.body) {
        throw new Error('Gemini API returned no stream body')
      }

      const reader = response.body.getReader()
      const decoder = new TextDecoder()
      let buffer = ''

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

            let chunk: any
            try {
              chunk = JSON.parse(payload)
            } catch {
              continue
            }

            const parts = chunk.candidates?.[0]?.content?.parts ?? []
            for (const part of parts) {
              if (part.text) {
                yield { delta: part.text, done: false }
              }
              if (part.functionCall) {
                yield {
                  delta: '',
                  done: false,
                  toolCalls: [{
                    id: `call_${Date.now()}`,
                    type: 'function' as const,
                    function: {
                      name: part.functionCall.name,
                      arguments: JSON.stringify(part.functionCall.args ?? {}),
                    },
                  }],
                }
              }
            }
          }
        }
        yield { delta: '', done: true }
      } finally {
        reader.releaseLock()
      }
    },

    async healthCheck(apiKey: string): Promise<{ ok: boolean; reason?: string }> {
      try {
        const response = await fetch(
          `${GEMINI_API_BASE}/models?key=${apiKey}`,
          { signal: AbortSignal.timeout(10_000) },
        )
        if (response.ok) return { ok: true }
        if (response.status === 400 || response.status === 403) {
          return { ok: false, reason: 'API key inválida o sin permisos' }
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
