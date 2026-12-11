/**
 * LocalStorageCapture — Extracts auth tokens from localStorage via CDP.
 *
 * Some platforms (Qwen, DeepSeek) store their auth tokens in
 * localStorage rather than cookies. This module extracts them
 * via CDP Runtime.evaluate on the Master Session page and
 * returns them as synthetic "cookie" entries that the headless
 * adapters can consume through the standard cookie pipeline.
 *
 * Usage: call enhanceCookiesWithTokens() after getMasterCookies()
 * to add any localStorage-based tokens as synthetic cookies.
 */

import type { SessionCookieParam } from '../webRelay/session/SessionBroker.js'

/**
 * Map of platformId → localStorage keys to extract and the synthetic cookie name to use.
 */
const PLATFORM_TOKEN_MAP: Record<string, Array<{ storageKey: string; cookieName: string }>> = {
  qwen: [
    { storageKey: 'token', cookieName: 'qwen_jwt_token' },
  ],
  deepseek: [
    { storageKey: 'token', cookieName: 'deepseek_jwt_token' },
    { storageKey: 'userToken', cookieName: 'deepseek_jwt_token' },
  ],
}

/**
 * Extract localStorage tokens from a Master Session page via CDP
 * and return them as synthetic SessionCookieParam entries.
 */
export async function extractLocalStorageTokens(
  platformId: string,
  masterPort: number,
  sourceId?: string,
): Promise<SessionCookieParam[]> {
  const tokenConfigs = PLATFORM_TOKEN_MAP[platformId]
  if (!tokenConfigs || tokenConfigs.length === 0) {
    return []
  }

  // Dynamic import to avoid circular dependency
  const { getPageWsUrl, sendCdpCommand } = await import(
    '../webRelay/session/SessionBroker.js'
  )

  const urlFilterMap: Record<string, string> = {
    qwen: 'qwen.ai',
    deepseek: 'deepseek.com',
  }
  const urlFilter = urlFilterMap[platformId]
  if (!urlFilter) return []

  try {
    const wsUrl = await getPageWsUrl(masterPort, urlFilter)
    const syntheticCookies: SessionCookieParam[] = []

    for (const config of tokenConfigs) {
      try {
        const result = await sendCdpCommand<{
          result?: { value?: string; type?: string }
        }>(
          wsUrl,
          'Runtime.evaluate',
          {
            expression: `localStorage.getItem("${config.storageKey}")`,
            returnByValue: true,
          },
          5000,
        )

        const tokenValue = result?.result?.value
        if (tokenValue && typeof tokenValue === 'string' && tokenValue.length > 10) {
          // Only add if we don't already have this synthetic cookie
          if (!syntheticCookies.some(c => c.name === config.cookieName)) {
            syntheticCookies.push({
              name: config.cookieName,
              value: tokenValue,
              domain: urlFilter,
              path: '/',
              httpOnly: false,
              secure: true,
            })
          }
        }
      } catch (err) {
        console.warn(
          `[LocalStorageCapture] Failed to extract "${config.storageKey}" ` +
          `for ${platformId}: ${err instanceof Error ? err.message : String(err)}`,
        )
      }
    }

    return syntheticCookies
  } catch (err) {
    console.warn(
      `[LocalStorageCapture] Failed to connect to Master Session ` +
      `for ${platformId}: ${err instanceof Error ? err.message : String(err)}`,
    )
    return []
  }
}

/**
 * Enhance a cookie array with localStorage-based tokens.
 * Appends synthetic cookies for platforms that need them.
 */
export async function enhanceCookiesWithTokens(
  cookies: SessionCookieParam[],
  platformId: string,
  masterPort: number,
  sourceId?: string,
): Promise<SessionCookieParam[]> {
  const tokenCookies = await extractLocalStorageTokens(platformId, masterPort, sourceId)
  if (tokenCookies.length === 0) return cookies
  return [...cookies, ...tokenCookies]
}
