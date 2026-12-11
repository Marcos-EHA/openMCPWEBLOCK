/**
 * HeadlessWebProvider — Orchestrates headless web clients.
 *
 * This is the integration layer that connects:
 *   1. SessionBroker (cookie capture from Master Session Chrome)
 *   2. HeadlessWebClient adapters (Claude, Arena, etc.)
 *   3. WebRelayCoordinator (task orchestration)
 *
 * The core idea: the Master Session Chrome is used ONLY for login.
 * All conversation traffic goes through direct HTTP — no Chrome process needed.
 *
 * Compared to WebRelayProvider (which needs one Chrome per agent instance),
 * this module uses zero Chrome processes for conversations. The savings are:
 *   - ~500MB RAM per eliminated Chrome
 *   - Zero DOM observers / MutationObservers
 *   - Zero extension overhead
 *   - No "page not responding" issues
 *   - Faster response times (no DOM rendering)
 */

import {
  registerHeadlessAdapter,
  getHeadlessAdapter,
  hasHeadlessAdapter,
  listHeadlessAdapters,
} from './HeadlessWebClient.js'
import type { HeadlessResponse } from './HeadlessWebClient.js'
import { createClaudeHeadlessClient } from './adapters/ClaudeHeadlessClient.js'
import { createArenaHeadlessClient } from './adapters/ArenaHeadlessClient.js'
import { createQwenHeadlessClient } from './adapters/QwenHeadlessClient.js'
import { createDeepSeekHeadlessClient } from './adapters/DeepSeekHeadlessClient.js'
import type { SessionCookieParam } from '../webRelay/session/SessionBroker.js'

// ─── State ──────────────────────────────────────────────────────────

let initialized = false

/** Cached cookies per platform, refreshed from Master Session */
const cookieCache = new Map<string, {
  cookies: SessionCookieParam[]
  capturedAt: number
}>()

/** Max age for cached cookies (5 minutes) */
const COOKIE_CACHE_TTL_MS = 5 * 60 * 1000

/** Platforms that need localStorage token extraction (not just cookies) */
const PLATFORMS_NEEDING_LOCALSTORAGE = new Set(['qwen', 'deepseek'])

// ─── Initialization ─────────────────────────────────────────────────

export function initHeadlessWeb(): void {
  if (initialized) return
  initialized = true

  registerHeadlessAdapter(createClaudeHeadlessClient())
  registerHeadlessAdapter(createArenaHeadlessClient())
  registerHeadlessAdapter(createQwenHeadlessClient())
  registerHeadlessAdapter(createDeepSeekHeadlessClient())

  console.log(
    `[HeadlessWeb] Initialized: ${listHeadlessAdapters().length} adapters ` +
    `(${listHeadlessAdapters().join(', ')})`,
  )
}

// ─── Cookie Management ──────────────────────────────────────────────

/**
 * Get cookies for a platform. Priority:
 *   1. In-memory cache (fast, 5 min TTL)
 *   2. SessionStore on disk (encrypted, persisted from previous capture)
 *   3. Chrome's cookie database on disk (NO Chrome process needed)
 *   4. CDP from running Master Session (last resort, needs Chrome)
 *
 * Sources 2 and 3 require ZERO running processes.
 */
export async function getSessionCookies(
  platformId: string,
  sourceId?: string,
): Promise<SessionCookieParam[]> {
  // 1. Check in-memory cache
  const cached = cookieCache.get(platformId)
  if (cached && Date.now() - cached.capturedAt < COOKIE_CACHE_TTL_MS) {
    return cached.cookies
  }

  // 2. Check persistent SessionStore (saved from a previous capture)
  try {
    const { loadSession } = await import('./SessionStore.js')
    const stored = loadSession(platformId)
    if (stored) {
      // Merge cookies + synthetic token cookies
      let cookies = [...stored.cookies]
      for (const [key, value] of Object.entries(stored.tokens)) {
        cookies.push({
          name: `${platformId}_jwt_token`,
          value,
          domain: stored.cookies[0]?.domain ?? platformId,
          path: '/',
          httpOnly: false,
          secure: true,
        })
      }
      cookieCache.set(platformId, { cookies, capturedAt: Date.now() })
      console.log(`[HeadlessWeb] Loaded ${platformId} session from disk store`)
      return cookies
    }
  } catch (err) {
    console.warn(`[HeadlessWeb] SessionStore check failed: ${err instanceof Error ? err.message : String(err)}`)
  }

  // 3. Read directly from Chrome's cookie database (NO Chrome process needed)
  //    Try Master Sessions first (not locked), then user's Chrome profile
  try {
    const { captureSessionFromDisk, listMasterSessions } = await import('./DiskCookieReader.js')
    const { findMasterSessionSourceByPlatform } = await import('../webRelay/session/MasterSessionRegistry.js')

    // 3a. Try Master Session profiles (always accessible, not locked by Chrome)
    let diskResult: { cookies: SessionCookieParam[]; tokens: Record<string, string> } | null = null

    // If a sourceId was given, use that specific Master Session
    if (sourceId) {
      try {
        diskResult = captureSessionFromDisk(platformId, 'Default', { type: 'master', id: sourceId })
      } catch {}
    }

    // Otherwise, find a Master Session for this platform from the registry
    if (!diskResult || diskResult.cookies.length === 0) {
      try {
        const source = findMasterSessionSourceByPlatform(platformId as any)
        if (source) {
          diskResult = captureSessionFromDisk(platformId, 'Default', { type: 'master', id: source.id })
        }
      } catch {}
    }

    // 3b. Fallback: try ALL Master Sessions with cookies (brute-force scan)
    if (!diskResult || diskResult.cookies.length === 0) {
      const sessions = listMasterSessions().filter(s => s.hasCookies && s.hasLocalState)
      for (const session of sessions) {
        try {
          const result = captureSessionFromDisk(platformId, 'Default', { type: 'master', id: session.id })
          if (result.cookies.length > 0) {
            diskResult = result
            console.log(`[HeadlessWeb] Found ${platformId} cookies in Master Session "${session.id}"`)
            break
          }
        } catch {}
      }
    }

    // 3c. Try user's Chrome profile (may be locked if Chrome is running)
    if (!diskResult || diskResult.cookies.length === 0) {
      try {
        diskResult = captureSessionFromDisk(platformId)
      } catch (e) {
        console.warn(`[HeadlessWeb] User Chrome cookies not accessible: ${e instanceof Error ? e.message : String(e)}`)
      }
    }

    if (diskResult && diskResult.cookies.length > 0) {
      const { cookies: diskCookies, tokens } = diskResult
      // Save to SessionStore for future use
      const { saveSession, estimateCookieExpiry } = await import('./SessionStore.js')
      saveSession({
        platformId,
        cookies: diskCookies,
        tokens,
        capturedAt: Date.now(),
        expiresAt: estimateCookieExpiry(diskCookies, platformId),
        capturedFrom: 'disk',
      })

      // Add synthetic token cookies
      let allCookies = [...diskCookies]
      for (const [, value] of Object.entries(tokens)) {
        allCookies.push({
          name: `${platformId}_jwt_token`,
          value,
          domain: diskCookies[0]?.domain ?? platformId,
          path: '/',
          httpOnly: false,
          secure: true,
        })
      }

      cookieCache.set(platformId, { cookies: allCookies, capturedAt: Date.now() })
      console.log(`[HeadlessWeb] Read ${platformId} cookies from Chrome disk (${diskCookies.length} cookies)`)
      return allCookies
    }
  } catch (err) {
    console.warn(`[HeadlessWeb] Disk cookie read failed for ${platformId}: ${err instanceof Error ? err.message : String(err)}`)
  }

  // 4. Last resort: CDP from running Master Session (needs Chrome running)
  try {
    const { SessionBroker, findActiveMasterPort } = await import('../webRelay/session/SessionBroker.js')
    const { findMasterSessionSourceByPlatform } = await import('../webRelay/session/MasterSessionRegistry.js')
    const broker = SessionBroker.getInstance()

    let effectiveSourceId = sourceId
    if (!effectiveSourceId) {
      const source = findMasterSessionSourceByPlatform(platformId as any)
      if (source) effectiveSourceId = source.id
    }

    let cookies = await broker.getMasterCookies(undefined, effectiveSourceId)

    if (PLATFORMS_NEEDING_LOCALSTORAGE.has(platformId)) {
      try {
        const masterPort = await findActiveMasterPort(effectiveSourceId)
        if (masterPort) {
          const { enhanceCookiesWithTokens } = await import('./LocalStorageCapture.js')
          cookies = await enhanceCookiesWithTokens(cookies, platformId, masterPort, effectiveSourceId)
        }
      } catch {}
    }

    if (cookies.length > 0) {
      cookieCache.set(platformId, { cookies, capturedAt: Date.now() })
      return cookies
    }
  } catch (err) {
    console.warn(`[HeadlessWeb] CDP fallback failed for ${platformId}: ${err instanceof Error ? err.message : String(err)}`)
  }

  throw new Error(
    `No se encontraron credenciales para ${platformId}.\n` +
    `Asegúrate de estar logueado en ${platformId} en tu Chrome normal.\n` +
    `Si Chrome usa un perfil diferente a "Default", especifícalo con /mcp headless-profile <nombre>`,
  )
}

/**
 * Invalidate cached cookies for a platform (e.g., after session expiration).
 */
export function invalidateCookieCache(platformId?: string): void {
  if (platformId) {
    cookieCache.delete(platformId)
  } else {
    cookieCache.clear()
  }
}

// ─── Core: Send Prompt ──────────────────────────────────────────────

/**
 * Send a prompt via headless web client — no Chrome needed.
 *
 * This is the main entry point. It:
 *   1. Gets the appropriate headless adapter for the platform
 *   2. Retrieves session cookies from the Master Session
 *   3. Validates the session
 *   4. Sends the prompt via direct HTTP
 *   5. Returns the response
 */
export async function sendHeadlessPrompt(
  prompt: string,
  platformId: string,
  options?: {
    sourceId?: string
    conversationId?: string
    model?: string
    onStreamChunk?: (chunk: string) => void
  },
): Promise<HeadlessResponse> {
  initHeadlessWeb()

  const adapter = getHeadlessAdapter(platformId)
  if (!adapter) {
    throw new Error(
      `No hay cliente headless para "${platformId}". ` +
      `Plataformas disponibles: ${listHeadlessAdapters().join(', ')}`,
    )
  }

  // Get session cookies
  const cookies = await getSessionCookies(platformId, options?.sourceId)

  // Validate session
  const validation = adapter.validateSession(cookies)
  if (!validation.valid) {
    // Invalidate cache and retry once with fresh cookies
    invalidateCookieCache(platformId)
    const freshCookies = await getSessionCookies(platformId, options?.sourceId)
    const recheck = adapter.validateSession(freshCookies)
    if (!recheck.valid) {
      throw new Error(
        `Sesión de ${platformId} no válida: ${recheck.reason ?? 'cookies insuficientes'}. ` +
        `Abre la Master Session y vuelve a iniciar sesión en ${platformId}.`,
      )
    }
    // Use fresh cookies
    return adapter.sendPrompt(prompt, freshCookies, options)
  }

  try {
    return await adapter.sendPrompt(prompt, cookies, options)
  } catch (error) {
    // If it looks like a session error, invalidate cache
    const msg = error instanceof Error ? error.message : String(error)
    if (msg.includes('401') || msg.includes('403') || msg.includes('session') ||
      msg.includes('expirada') || msg.includes('login')) {
      invalidateCookieCache(platformId)
    }
    throw error
  }
}

// ─── Availability Check ─────────────────────────────────────────────

/**
 * Check which platforms are available for headless mode.
 * Returns availability per platform.
 */
export async function checkHeadlessAvailability(
  sourceId?: string,
): Promise<Array<{
  platformId: string
  hasAdapter: boolean
  hasSession: boolean
  reason?: string
}>> {
  initHeadlessWeb()

  const results: Array<{
    platformId: string
    hasAdapter: boolean
    hasSession: boolean
    reason?: string
  }> = []

  for (const platformId of listHeadlessAdapters()) {
    const adapter = getHeadlessAdapter(platformId)
    if (!adapter) {
      results.push({ platformId, hasAdapter: false, hasSession: false })
      continue
    }

    try {
      const cookies = await getSessionCookies(platformId, sourceId)
      const validation = adapter.validateSession(cookies)
      results.push({
        platformId,
        hasAdapter: true,
        hasSession: validation.valid,
        reason: validation.reason,
      })
    } catch (error) {
      results.push({
        platformId,
        hasAdapter: true,
        hasSession: false,
        reason: error instanceof Error ? error.message : String(error),
      })
    }
  }

  return results
}

// ─── Re-exports ─────────────────────────────────────────────────────

export {
  registerHeadlessAdapter,
  getHeadlessAdapter,
  hasHeadlessAdapter,
  listHeadlessAdapters,
} from './HeadlessWebClient.js'

export type {
  HeadlessConversation,
  HeadlessResponse,
  HeadlessWebClientAdapter,
} from './HeadlessWebClient.js'
