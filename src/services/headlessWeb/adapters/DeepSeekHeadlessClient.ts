/**
 * DeepSeekHeadlessClient — Direct HTTP client for chat.deepseek.com.
 *
 * DeepSeek uses:
 *   - Auth: JWT token from browser session (Authorization: Bearer)
 *   - Endpoint: POST https://chat.deepseek.com/api/v0/chat/completion
 *   - Response: SSE stream
 *   - PoW: DeepSeekHashV1 challenge (may be required intermittently)
 *
 * The JWT is extracted from the Master Session via CDP.
 * When PoW is required, the client attempts to solve it; if it fails,
 * the error indicates the user should retry via the Master Session.
 */

import type { SessionCookieParam } from '../../webRelay/session/SessionBroker.js'
import type { HeadlessWebClientAdapter, HeadlessResponse } from '../HeadlessWebClient.js'
import {
  cookiesToHeaderString,
  findCookie,
  buildBrowserHeaders,
} from '../HeadlessWebClient.js'
import { randomUUID } from 'crypto'

const DEEPSEEK_BASE = 'https://chat.deepseek.com'
const REQUEST_TIMEOUT_MS = 180_000

interface DeepSeekSSEEvent {
  choices?: Array<{
    delta?: { content?: string; role?: string; reasoning_content?: string }
    finish_reason?: string | null
  }>
  id?: string
  model?: string
}

/**
 * Extract DeepSeek auth token from cookies.
 * DeepSeek stores JWT in cookies (ds_session_id or via Authorization flow).
 */
function extractDeepSeekToken(cookies: SessionCookieParam[]): string | null {
  // Check for synthetic token from enhanced capture
  const syntheticToken = findCookie(cookies, 'deepseek_jwt_token')
  if (syntheticToken?.value) return syntheticToken.value

  // The ds_session_id or userToken cookie
  const sessionCookie = findCookie(cookies, 'ds_session_id')
  if (sessionCookie?.value) return sessionCookie.value

  // DeepSeek may also use a token cookie
  const tokenCookie = findCookie(cookies, 'token')
  if (tokenCookie?.value) return tokenCookie.value

  // Fallback: look for any JWT-like cookie (starts with eyJ)
  for (const c of cookies) {
    if (c.value && c.value.startsWith('eyJ') && c.value.length > 100) {
      return c.value
    }
  }

  return null
}

/**
 * Attempt to fetch any PoW challenge and compute it.
 * Returns the challenge headers to include in the request, or empty object if no challenge.
 */
async function solveDeepSeekChallenge(
  cookies: SessionCookieParam[],
  token: string,
): Promise<Record<string, string>> {
  try {
    const challengeResp = await fetch(`${DEEPSEEK_BASE}/api/v0/chat/challenge`, {
      method: 'POST',
      headers: {
        ...buildBrowserHeaders(),
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${token}`,
        'Cookie': cookiesToHeaderString(cookies),
      },
      body: JSON.stringify({}),
      signal: AbortSignal.timeout(10_000),
    })

    if (!challengeResp.ok) {
      // No challenge endpoint or not required — continue without it
      return {}
    }

    const challenge = await challengeResp.json() as {
      challenge?: string
      salt?: string
      difficulty?: number
      algorithm?: string
    }

    if (!challenge.challenge || !challenge.difficulty) {
      return {}
    }

    // Simple PoW: find a nonce where SHA256(challenge + nonce) has N leading zeros
    // This is a simplified version — DeepSeek may use WASM-based hashing
    const { createHash } = await import('crypto')
    const target = '0'.repeat(challenge.difficulty)

    for (let nonce = 0; nonce < 10_000_000; nonce++) {
      const input = `${challenge.salt ?? ''}${challenge.challenge}${nonce}`
      const hash = createHash('sha256').update(input).digest('hex')
      if (hash.startsWith(target)) {
        return {
          'x-ds-pow-response': `${nonce}`,
          'x-ds-pow-challenge': challenge.challenge,
        }
      }
    }

    console.warn('[HeadlessWeb:DeepSeek] Could not solve PoW challenge within iteration limit')
    return {}
  } catch {
    // Challenge endpoint doesn't exist or failed — continue without it
    return {}
  }
}

export function createDeepSeekHeadlessClient(): HeadlessWebClientAdapter {
  const adapter: HeadlessWebClientAdapter = {
    platformId: 'deepseek',

    validateSession(cookies: SessionCookieParam[]): { valid: boolean; reason?: string } {
      const token = extractDeepSeekToken(cookies)
      if (!token) {
        return {
          valid: false,
          reason:
            'No se encontró el token de sesión de DeepSeek. ' +
            'Abre la Master Session de DeepSeek e inicia sesión.',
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
      const token = extractDeepSeekToken(cookies)
      if (!token) {
        throw new Error('No se encontró el token de sesión de DeepSeek.')
      }

      // Attempt to solve PoW challenge if needed
      const powHeaders = await solveDeepSeekChallenge(cookies, token)

      const chatSessionId = options?.conversationId ?? randomUUID()

      // DeepSeek uses an internal API format
      const response = await fetch(`${DEEPSEEK_BASE}/api/v0/chat/completion`, {
        method: 'POST',
        headers: {
          ...buildBrowserHeaders({
            'Accept': 'text/event-stream',
            'Origin': DEEPSEEK_BASE,
            'Referer': `${DEEPSEEK_BASE}/`,
          }),
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${token}`,
          'Cookie': cookiesToHeaderString(cookies),
          ...powHeaders,
        },
        body: JSON.stringify({
          chat_session_id: chatSessionId,
          prompt,
          parent_message_id: null,
          ref_file_ids: [],
          thinking_enabled: false,
          search_enabled: false,
        }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      })

      if (!response.ok) {
        if (response.status === 401 || response.status === 403) {
          throw new Error(
            'DeepSeek: sesión expirada. ' +
            'Vuelve a iniciar sesión en la Master Session de DeepSeek.',
          )
        }
        if (response.status === 429) {
          throw new Error(
            'DeepSeek: límite de mensajes alcanzado. Espera antes de continuar.',
          )
        }
        if (response.status === 412 || response.status === 428) {
          throw new Error(
            'DeepSeek: challenge de proof-of-work requerido y no pudo ser resuelto. ' +
            'Usa el modo Chrome para esta plataforma.',
          )
        }
        const text = await response.text().catch(() => '')
        throw new Error(
          `DeepSeek: error (HTTP ${response.status}): ${text.slice(0, 300)}`,
        )
      }

      if (!response.body) {
        throw new Error('DeepSeek: respuesta sin body para streaming')
      }

      let fullContent = ''
      let reasoningContent = ''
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
                const event = JSON.parse(payload) as DeepSeekSSEEvent
                if (event.model) modelUsed = event.model

                if (event.choices && event.choices.length > 0) {
                  const delta = event.choices[0]?.delta
                  if (delta?.content) {
                    fullContent += delta.content
                    options?.onStreamChunk?.(delta.content)
                  }
                  if (delta?.reasoning_content) {
                    reasoningContent += delta.reasoning_content
                  }
                }
              } catch {
                // Skip malformed JSON
              }
            }
          }
        }
      } finally {
        reader.releaseLock()
      }

      const totalContent = reasoningContent
        ? `<thinking>\n${reasoningContent}\n</thinking>\n\n${fullContent}`
        : fullContent

      console.log(
        `[HeadlessWeb:DeepSeek] Response received: ${fullContent.length} chars` +
        (reasoningContent ? ` + ${reasoningContent.length} reasoning chars` : '') +
        `, model: ${modelUsed ?? 'deepseek-chat'}`,
      )

      return {
        content: totalContent,
        conversationId: chatSessionId,
        model: modelUsed ?? 'deepseek-chat',
      }
    },
  }

  return adapter
}
