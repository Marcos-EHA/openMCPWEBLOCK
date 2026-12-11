/**
 * HeadlessWebClient — Direct HTTP clients for AI web interfaces.
 *
 * These clients talk to the same backend endpoints the web UIs use,
 * but without launching Chrome. They use session cookies captured
 * from the Master Session via SessionBroker.getMasterCookies().
 *
 * Flow:
 *   1. User logs into Master Session (Chrome) — one time
 *   2. SessionBroker captures cookies via CDP
 *   3. HeadlessWebClient uses those cookies for HTTP requests
 *   4. No Chrome needed for conversations
 *
 * Each platform has a different internal API:
 *   - Claude: REST + SSE, sessionKey cookie
 *   - ChatGPT: REST + SSE, session-token cookie + Sentinel proof-of-work
 *   - Gemini: batchexecute RPC, Google session cookies
 *   - Arena: OpenAI-compatible, session-based
 *   - Grok: Internal RPC, X/Twitter SSO cookies
 */

import type { SessionCookieParam } from '../webRelay/session/SessionBroker.js'

// ─── Types ──────────────────────────────────────────────────────────

export interface HeadlessConversation {
  conversationId: string
  platformId: string
  organizationId?: string
  model?: string
  createdAt: number
}

export interface HeadlessResponse {
  content: string
  conversationId: string
  messageId?: string
  model?: string
}

export interface HeadlessWebClientAdapter {
  readonly platformId: string

  /**
   * Send a prompt and get the full response (waits for streaming to complete).
   */
  sendPrompt(
    prompt: string,
    cookies: SessionCookieParam[],
    options?: {
      conversationId?: string
      model?: string
      onStreamChunk?: (chunk: string) => void
    },
  ): Promise<HeadlessResponse>

  /**
   * Check if the cookies contain a valid session for this platform.
   */
  validateSession(cookies: SessionCookieParam[]): {
    valid: boolean
    reason?: string
  }
}

// ─── Cookie Helpers ─────────────────────────────────────────────────

export function cookiesToHeaderString(cookies: SessionCookieParam[]): string {
  return cookies
    .map(c => `${c.name}=${c.value}`)
    .join('; ')
}

export function findCookie(
  cookies: SessionCookieParam[],
  name: string,
): SessionCookieParam | undefined {
  return cookies.find(c => c.name === name)
}

export function buildBrowserHeaders(extra?: Record<string, string>): Record<string, string> {
  return {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    'Accept': 'text/event-stream, application/json',
    'Accept-Language': 'en-US,en;q=0.9,es;q=0.8',
    'Cache-Control': 'no-cache',
    'Pragma': 'no-cache',
    ...(extra ?? {}),
  }
}

// ─── SSE Stream Parser ──────────────────────────────────────────────

export async function consumeSSEStream(
  response: Response,
  onData: (data: string) => void,
): Promise<void> {
  if (!response.body) {
    throw new Error('Response has no body for SSE streaming')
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
        if (!trimmed) continue
        if (trimmed.startsWith('data: ')) {
          const payload = trimmed.slice(6)
          if (payload === '[DONE]') return
          onData(payload)
        }
      }
    }
  } finally {
    reader.releaseLock()
  }
}

// ─── Registry ───────────────────────────────────────────────────────

const adapters = new Map<string, HeadlessWebClientAdapter>()

export function registerHeadlessAdapter(adapter: HeadlessWebClientAdapter): void {
  adapters.set(adapter.platformId, adapter)
}

export function getHeadlessAdapter(platformId: string): HeadlessWebClientAdapter | undefined {
  return adapters.get(platformId)
}

export function listHeadlessAdapters(): string[] {
  return Array.from(adapters.keys())
}

export function hasHeadlessAdapter(platformId: string): boolean {
  return adapters.has(platformId)
}
