/**
 * ClaudeHeadlessClient — Direct HTTP client for Claude.ai web interface.
 *
 * Claude has the cleanest internal API of all platforms:
 *   - Auth: sessionKey cookie
 *   - Endpoint: POST /api/organizations/{org}/chat_conversations/{conv}/completion
 *   - Response: Server-Sent Events (SSE)
 *   - No proof-of-work, no Turnstile, no CAPTCHA
 *
 * This replaces the entire Chrome → CDP → SA → DOM pipeline with
 * a single HTTP POST request.
 */

import type { SessionCookieParam } from '../../webRelay/session/SessionBroker.js'
import type { HeadlessWebClientAdapter, HeadlessResponse } from '../HeadlessWebClient.js'
import {
  cookiesToHeaderString,
  findCookie,
  buildBrowserHeaders,
} from '../HeadlessWebClient.js'
import { randomUUID } from 'crypto'

const CLAUDE_BASE = 'https://claude.ai'
const REQUEST_TIMEOUT_MS = 180_000

interface ClaudeOrganization {
  uuid: string
  name: string
}

interface ClaudeSSEEvent {
  type: string
  message?: {
    id?: string
    content?: Array<{ type: string; text?: string }>
    model?: string
  }
  index?: number
  content_block?: { type: string; text?: string }
  delta?: { type: string; text?: string }
}

async function fetchClaudeOrganization(
  cookies: SessionCookieParam[],
): Promise<ClaudeOrganization> {
  const response = await fetch(`${CLAUDE_BASE}/api/organizations`, {
    method: 'GET',
    headers: {
      ...buildBrowserHeaders(),
      'Content-Type': 'application/json',
      'Cookie': cookiesToHeaderString(cookies),
    },
    signal: AbortSignal.timeout(15_000),
  })

  if (!response.ok) {
    if (response.status === 401 || response.status === 403) {
      throw new Error(
        'Claude sessionKey expirada o inválida. ' +
        'Vuelve a iniciar sesión en la Master Session de Claude.',
      )
    }
    throw new Error(`Claude /api/organizations devolvió HTTP ${response.status}`)
  }

  const orgs = await response.json() as ClaudeOrganization[]
  if (!orgs.length) {
    throw new Error('No se encontró ninguna organización en la cuenta de Claude.')
  }
  return orgs[0]!
}

async function createClaudeConversation(
  cookies: SessionCookieParam[],
  orgId: string,
  model?: string,
): Promise<string> {
  const response = await fetch(
    `${CLAUDE_BASE}/api/organizations/${orgId}/chat_conversations`,
    {
      method: 'POST',
      headers: {
        ...buildBrowserHeaders(),
        'Content-Type': 'application/json',
        'Cookie': cookiesToHeaderString(cookies),
      },
      body: JSON.stringify({
        uuid: randomUUID(),
        name: '',
        model: model ?? 'claude-sonnet-4-20250514',
      }),
      signal: AbortSignal.timeout(15_000),
    },
  )

  if (!response.ok) {
    const text = await response.text().catch(() => '')
    throw new Error(
      `Claude: no se pudo crear conversación (HTTP ${response.status}): ${text.slice(0, 300)}`,
    )
  }

  const data = await response.json() as { uuid?: string }
  if (!data.uuid) {
    throw new Error('Claude: la respuesta de crear conversación no incluye UUID.')
  }
  return data.uuid
}

export function createClaudeHeadlessClient(): HeadlessWebClientAdapter {
  // Cache organization ID per session
  let cachedOrgId: string | null = null
  let cachedOrgExpiry = 0

  const adapter: HeadlessWebClientAdapter = {
    platformId: 'claude',

    validateSession(cookies: SessionCookieParam[]): { valid: boolean; reason?: string } {
      const sessionKey = findCookie(cookies, 'sessionKey')
      if (!sessionKey?.value) {
        return { valid: false, reason: 'No se encontró la cookie sessionKey de Claude' }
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
      // Validate session
      const validation = this.validateSession(cookies)
      if (!validation.valid) {
        throw new Error(validation.reason ?? 'Sesión de Claude inválida')
      }

      // Get organization ID (cached for 5 minutes)
      if (!cachedOrgId || Date.now() > cachedOrgExpiry) {
        const org = await fetchClaudeOrganization(cookies)
        cachedOrgId = org.uuid
        cachedOrgExpiry = Date.now() + 5 * 60 * 1000
      }
      const orgId = cachedOrgId

      // Create or reuse conversation
      const conversationId = options?.conversationId ??
        await createClaudeConversation(cookies, orgId, options?.model)

      // Send the message via SSE
      const response = await fetch(
        `${CLAUDE_BASE}/api/organizations/${orgId}/chat_conversations/${conversationId}/completion`,
        {
          method: 'POST',
          headers: {
            ...buildBrowserHeaders({
              'Accept': 'text/event-stream',
            }),
            'Content-Type': 'application/json',
            'Cookie': cookiesToHeaderString(cookies),
          },
          body: JSON.stringify({
            prompt,
            timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
            model: options?.model ?? 'claude-sonnet-4-20250514',
            attachments: [],
          }),
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        },
      )

      if (!response.ok) {
        if (response.status === 401 || response.status === 403) {
          cachedOrgId = null // Invalidate cache
          throw new Error(
            'Claude: sesión expirada o sin permisos. ' +
            'Vuelve a iniciar sesión en la Master Session.',
          )
        }
        if (response.status === 429) {
          throw new Error(
            'Claude: límite de mensajes alcanzado. ' +
            'Espera antes de enviar otro mensaje.',
          )
        }
        const text = await response.text().catch(() => '')
        throw new Error(
          `Claude: error en completion (HTTP ${response.status}): ${text.slice(0, 300)}`,
        )
      }

      // Parse SSE stream
      if (!response.body) {
        throw new Error('Claude: respuesta sin body para streaming')
      }

      let fullContent = ''
      let messageId: string | undefined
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
            if (!trimmed || !trimmed.startsWith('data: ')) continue
            const payload = trimmed.slice(6).trim()
            if (!payload || payload === '[DONE]') continue

            let event: ClaudeSSEEvent
            try {
              event = JSON.parse(payload) as ClaudeSSEEvent
            } catch {
              continue
            }

            // Claude streams content_block_delta events with text chunks
            if (event.type === 'content_block_delta' && event.delta?.text) {
              fullContent += event.delta.text
              options?.onStreamChunk?.(event.delta.text)
            }

            // Message start gives us the model and message ID
            if (event.type === 'message_start' && event.message) {
              messageId = event.message.id
              modelUsed = event.message.model
            }

            // Content block start (for first content block)
            if (event.type === 'content_block_start' && event.content_block?.text) {
              fullContent += event.content_block.text
              options?.onStreamChunk?.(event.content_block.text)
            }
          }
        }
      } finally {
        reader.releaseLock()
      }

      if (!fullContent.trim()) {
        throw new Error('Claude: la respuesta está vacía')
      }

      console.log(
        `[HeadlessWeb:Claude] Response received: ${fullContent.length} chars, ` +
        `conversation: ${conversationId}`,
      )

      return {
        content: fullContent,
        conversationId,
        messageId,
        model: modelUsed,
      }
    },
  }

  return adapter
}
