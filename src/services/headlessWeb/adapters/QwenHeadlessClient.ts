/**
 * QwenHeadlessClient — Direct HTTP client for chat.qwen.ai web interface.
 *
 * Qwen is one of the easiest platforms for headless access:
 *   - Auth: JWT token stored in localStorage (captured via CDP)
 *   - Endpoint: POST to internal chat completions
 *   - Format: OpenAI-compatible messages array
 *   - Response: SSE stream with delta content
 *   - No proof-of-work, no CAPTCHA
 *
 * The JWT is extracted from the Master Session via CDP Runtime.evaluate
 * of `localStorage.getItem("token")`.
 */

import type { SessionCookieParam } from '../../webRelay/session/SessionBroker.js'
import type { HeadlessWebClientAdapter, HeadlessResponse } from '../HeadlessWebClient.js'
import {
  cookiesToHeaderString,
  findCookie,
  buildBrowserHeaders,
} from '../HeadlessWebClient.js'
import { randomUUID } from 'crypto'

const QWEN_BASE = 'https://chat.qwen.ai'
const REQUEST_TIMEOUT_MS = 180_000

interface QwenSSEDelta {
  choices?: Array<{
    delta?: { content?: string; role?: string }
    finish_reason?: string | null
  }>
  id?: string
  model?: string
}

/**
 * Extract the JWT token from Qwen's cookies or from a special
 * "qwen_token" cookie that we capture via CDP localStorage extraction.
 *
 * The SessionBroker captures cookies from the page, but the Qwen JWT
 * lives in localStorage, not cookies. We use a synthetic cookie named
 * "qwen_jwt_token" that the enhanced cookie capture injects.
 * Alternatively, we look for the `token` cookie if the user's session
 * stores it there.
 */
function extractQwenToken(cookies: SessionCookieParam[]): string | null {
  // Check for synthetic token cookie injected by enhanced capture
  const syntheticToken = findCookie(cookies, 'qwen_jwt_token')
  if (syntheticToken?.value) return syntheticToken.value

  // Check for standard token cookie
  const tokenCookie = findCookie(cookies, 'token')
  if (tokenCookie?.value) return tokenCookie.value

  // Check for authorization cookie
  const authCookie = findCookie(cookies, 'ctoken')
  if (authCookie?.value) return authCookie.value

  return null
}

export function createQwenHeadlessClient(): HeadlessWebClientAdapter {
  const adapter: HeadlessWebClientAdapter = {
    platformId: 'qwen',

    validateSession(cookies: SessionCookieParam[]): { valid: boolean; reason?: string } {
      const token = extractQwenToken(cookies)
      if (!token) {
        return {
          valid: false,
          reason:
            'No se encontró el token JWT de Qwen. ' +
            'Abre la Master Session de Qwen e inicia sesión.',
        }
      }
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
      const token = extractQwenToken(cookies)
      if (!token) {
        throw new Error('No se encontró el token JWT de Qwen.')
      }

      const model = options?.model ?? 'qwen-max-latest'
      const conversationId = options?.conversationId ?? randomUUID()

      // Qwen uses an OpenAI-compatible internal format
      const response = await fetch(`${QWEN_BASE}/api/v1/chat/completions`, {
        method: 'POST',
        headers: {
          ...buildBrowserHeaders({
            'Accept': 'text/event-stream',
            'Origin': QWEN_BASE,
            'Referer': `${QWEN_BASE}/`,
          }),
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${token}`,
          'Cookie': cookiesToHeaderString(cookies),
        },
        body: JSON.stringify({
          model,
          messages: [
            {
              role: 'user',
              content: prompt,
            },
          ],
          stream: true,
          chat_id: conversationId,
          enable_thinking: false,
          enable_search: false,
        }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      })

      if (!response.ok) {
        if (response.status === 401 || response.status === 403) {
          throw new Error(
            'Qwen: sesión expirada o inválida. ' +
            'Vuelve a iniciar sesión en la Master Session de Qwen.',
          )
        }
        if (response.status === 429) {
          throw new Error(
            'Qwen: límite de mensajes alcanzado. Espera antes de continuar.',
          )
        }
        const text = await response.text().catch(() => '')
        throw new Error(
          `Qwen: error (HTTP ${response.status}): ${text.slice(0, 300)}`,
        )
      }

      if (!response.body) {
        throw new Error('Qwen: respuesta sin body para streaming')
      }

      let fullContent = ''
      let modelUsed: string | undefined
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
                const event = JSON.parse(payload) as QwenSSEDelta
                if (event.model) modelUsed = event.model

                if (event.choices && event.choices.length > 0) {
                  const delta = event.choices[0]?.delta?.content
                  if (typeof delta === 'string' && delta) {
                    fullContent += delta
                    options?.onStreamChunk?.(delta)
                  }
                }
              } catch {
                // Skip malformed JSON lines
              }
            }
          }
        }
      } finally {
        reader.releaseLock()
      }

      console.log(
        `[HeadlessWeb:Qwen] Response received: ${fullContent.length} chars, ` +
        `model: ${modelUsed ?? model}`,
      )

      return {
        content: fullContent,
        conversationId,
        model: modelUsed ?? model,
      }
    },
  }

  return adapter
}
