/**
 * ArenaHeadlessClient — Direct HTTP client for Arena.ai web interface.
 *
 * Arena.ai is interesting because:
 *   - The web interface doesn't require login for basic direct chat
 *   - It uses standard fetch() calls to its own backend
 *   - Responses stream via SSE
 *   - The Direct Chat mode (arena.ai/text/direct) allows model selection
 *
 * The web frontend makes calls to internal endpoints that we replicate here.
 */

import type { SessionCookieParam } from '../../webRelay/session/SessionBroker.js'
import type { HeadlessWebClientAdapter, HeadlessResponse } from '../HeadlessWebClient.js'
import {
  cookiesToHeaderString,
  buildBrowserHeaders,
} from '../HeadlessWebClient.js'
import { randomUUID } from 'crypto'

const ARENA_BASE = 'https://arena.ai'
const REQUEST_TIMEOUT_MS = 180_000

export function createArenaHeadlessClient(): HeadlessWebClientAdapter {
  const adapter: HeadlessWebClientAdapter = {
    platformId: 'arena',

    validateSession(cookies: SessionCookieParam[]): { valid: boolean; reason?: string } {
      // Arena doesn't strictly require cookies for basic direct chat,
      // but having session cookies gives access to model selection and history
      return { valid: true }
    },

    async sendPrompt(
      prompt: string,
      cookies: SessionCookieParam[],
      options?: {
        conversationId?: string
        model?: string
        onStreamChunk?: (chunk: string) => void
      },
    ): Promise<HeadlessResponse> {
      const model = options?.model ?? 'max'
      const conversationId = options?.conversationId ?? randomUUID()

      // Arena's web frontend uses a POST to create/continue conversations
      // The exact endpoint shape depends on whether it's Direct Chat or Battle mode
      const response = await fetch(`${ARENA_BASE}/api/chat/direct`, {
        method: 'POST',
        headers: {
          ...buildBrowserHeaders({
            'Accept': 'text/event-stream',
            'Origin': ARENA_BASE,
            'Referer': `${ARENA_BASE}/text/direct?model_a=${model}`,
          }),
          'Content-Type': 'application/json',
          'Cookie': cookiesToHeaderString(cookies),
        },
        body: JSON.stringify({
          message: prompt,
          model_a: model,
          conversation_id: conversationId,
        }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      })

      if (!response.ok) {
        if (response.status === 429) {
          throw new Error(
            'Arena: límite de mensajes alcanzado. Espera antes de continuar.',
          )
        }
        const text = await response.text().catch(() => '')
        throw new Error(
          `Arena: error (HTTP ${response.status}): ${text.slice(0, 300)}`,
        )
      }

      // Parse SSE stream
      if (!response.body) {
        throw new Error('Arena: respuesta sin body para streaming')
      }

      let fullContent = ''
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
            if (!trimmed) continue

            if (trimmed.startsWith('data: ')) {
              const payload = trimmed.slice(6).trim()
              if (!payload || payload === '[DONE]') continue

              try {
                const event = JSON.parse(payload) as Record<string, unknown>
                // Arena streams content in various formats depending on the endpoint
                const content = event.content ?? event.text ?? event.delta ?? ''
                if (typeof content === 'string' && content) {
                  fullContent += content
                  options?.onStreamChunk?.(content)
                }
                // Handle choices format (OpenAI-compatible)
                if (Array.isArray(event.choices)) {
                  const delta = (event.choices as any[])[0]?.delta?.content ??
                    (event.choices as any[])[0]?.message?.content
                  if (typeof delta === 'string' && delta) {
                    fullContent += delta
                    options?.onStreamChunk?.(delta)
                  }
                }
              } catch {
                // Plain text SSE data
                if (payload !== '[DONE]') {
                  fullContent += payload
                  options?.onStreamChunk?.(payload)
                }
              }
            }
          }
        }
      } finally {
        reader.releaseLock()
      }

      console.log(
        `[HeadlessWeb:Arena] Response received: ${fullContent.length} chars, ` +
        `model: ${model}`,
      )

      return {
        content: fullContent,
        conversationId,
        model,
      }
    },
  }

  return adapter
}
