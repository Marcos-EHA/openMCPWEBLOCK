/**
 * BrowserCapture — Extract session data from the user's OWN browser.
 *
 * NO new Chrome is launched. Instead, this connects to:
 *   1. An already-running Chrome with --remote-debugging-port (user's daily browser)
 *   2. OR an already-running Master Session Chrome (if it exists)
 *
 * After capture, cookies are saved to the SessionStore on disk.
 * The browser connection is used ONLY during capture, then released.
 *
 * For users who don't run Chrome with debug port:
 *   - They can restart Chrome once with the flag
 *   - Or paste cookies manually via /mcp headless-login manual <platform>
 */

import type { SessionCookieParam } from '../webRelay/session/SessionBroker.js'
import {
  saveSession,
  estimateCookieExpiry,
  type StoredSession,
} from './SessionStore.js'

// ─── Platform → URL mapping ─────────────────────────────────────────

const PLATFORM_URLS: Record<string, { domains: string[]; pageFilter: string }> = {
  claude: {
    domains: ['https://claude.ai'],
    pageFilter: 'claude.ai',
  },
  chatgpt: {
    domains: ['https://chatgpt.com', 'https://openai.com', 'https://auth.openai.com'],
    pageFilter: 'chatgpt.com',
  },
  deepseek: {
    domains: ['https://chat.deepseek.com'],
    pageFilter: 'deepseek.com',
  },
  qwen: {
    domains: ['https://chat.qwen.ai', 'https://qwen.ai'],
    pageFilter: 'qwen.ai',
  },
  arena: {
    domains: ['https://arena.ai'],
    pageFilter: 'arena.ai',
  },
  gemini: {
    domains: ['https://gemini.google.com'],
    pageFilter: 'gemini.google.com',
  },
  grok: {
    domains: ['https://grok.com', 'https://x.com'],
    pageFilter: 'grok.com',
  },
  perplexity: {
    domains: ['https://www.perplexity.ai'],
    pageFilter: 'perplexity.ai',
  },
}

// ─── localStorage keys to capture per platform ──────────────────────

const PLATFORM_LOCALSTORAGE_KEYS: Record<string, string[]> = {
  qwen: ['token'],
  deepseek: ['token', 'userToken'],
}

// ─── Common debug ports to try ──────────────────────────────────────

const COMMON_DEBUG_PORTS = [9222, 9229, 9227, 9226, 9225, 9224, 9223]

// ─── CDP helpers (inline to avoid circular deps) ────────────────────

async function tryConnectCDP(port: number): Promise<boolean> {
  try {
    const resp = await fetch(`http://127.0.0.1:${port}/json/version`, {
      signal: AbortSignal.timeout(2000),
    })
    return resp.ok
  } catch {
    return false
  }
}

async function findDebugPort(): Promise<number | null> {
  for (const port of COMMON_DEBUG_PORTS) {
    if (await tryConnectCDP(port)) return port
  }
  return null
}

interface CDPPage {
  id: string
  type: string
  url: string
  title: string
  webSocketDebuggerUrl?: string
}

async function getCDPPages(port: number): Promise<CDPPage[]> {
  const resp = await fetch(`http://127.0.0.1:${port}/json`, {
    signal: AbortSignal.timeout(5000),
  })
  return resp.json() as Promise<CDPPage[]>
}

async function sendCDP<T>(wsUrl: string, method: string, params: Record<string, unknown> = {}): Promise<T> {
  const { WebSocket } = await import('ws')
  return new Promise<T>((resolve, reject) => {
    const ws = new WebSocket(wsUrl)
    const timer = setTimeout(() => {
      ws.close()
      reject(new Error(`CDP ${method} timed out`))
    }, 10000)

    ws.on('open', () => {
      ws.send(JSON.stringify({ id: 1, method, params }))
    })
    ws.on('message', (data: Buffer | string) => {
      const parsed = JSON.parse(data.toString())
      if (parsed.id === 1) {
        clearTimeout(timer)
        ws.close()
        if (parsed.error) reject(new Error(parsed.error.message))
        else resolve(parsed.result as T)
      }
    })
    ws.on('error', (err: Error) => {
      clearTimeout(timer)
      reject(err)
    })
  })
}

// ─── Public: Capture from running browser ───────────────────────────

export interface CaptureResult {
  session: StoredSession
  port: number
  pageUrl: string
}

/**
 * Capture session cookies from the user's already-running browser.
 * Does NOT launch any new process.
 *
 * Steps:
 *   1. Find a Chrome with debug port open (user's browser)
 *   2. Find a tab with the target platform open
 *   3. Extract cookies via CDP Network.getCookies
 *   4. Extract localStorage tokens if needed
 *   5. Save to SessionStore on disk
 *   6. Disconnect from Chrome
 */
export async function captureFromBrowser(
  platformId: string,
  debugPort?: number,
): Promise<CaptureResult> {
  const platformConfig = PLATFORM_URLS[platformId]
  if (!platformConfig) {
    throw new Error(
      `Plataforma "${platformId}" no soportada para headless. ` +
      `Disponibles: ${Object.keys(PLATFORM_URLS).join(', ')}`,
    )
  }

  // 1. Find debug port
  const port = debugPort ?? await findDebugPort()
  if (!port) {
    throw new Error(
      'No se encontró ningún Chrome con puerto de depuración abierto.\n' +
      'Opciones:\n' +
      '  1. Cierra Chrome completamente y ábrelo con: chrome.exe --remote-debugging-port=9222\n' +
      '  2. O usa /mcp headless-login manual <plataforma> para pegar cookies manualmente\n' +
      '  3. O abre una Master Session con /mcp master-session open',
    )
  }

  // 2. Find a tab with the platform open
  const pages = await getCDPPages(port)
  const platformPage = pages.find(
    p => p.type === 'page' && p.url.includes(platformConfig.pageFilter),
  )
  if (!platformPage?.webSocketDebuggerUrl) {
    throw new Error(
      `No se encontró una pestaña abierta de ${platformId} en Chrome (puerto ${port}).\n` +
      `Abre ${platformConfig.domains[0]} en tu navegador, inicia sesión, y vuelve a intentar.`,
    )
  }

  // 3. Extract cookies
  await sendCDP(platformPage.webSocketDebuggerUrl, 'Network.enable')
  const cookieResult = await sendCDP<{ cookies: SessionCookieParam[] }>(
    platformPage.webSocketDebuggerUrl,
    'Network.getCookies',
    { urls: platformConfig.domains },
  )
  const cookies = cookieResult?.cookies ?? []

  if (cookies.length === 0) {
    throw new Error(
      `No se capturaron cookies de ${platformId}. ¿Estás logueado en ${platformConfig.domains[0]}?`,
    )
  }

  // 4. Extract localStorage tokens if needed
  const tokens: Record<string, string> = {}
  const localStorageKeys = PLATFORM_LOCALSTORAGE_KEYS[platformId]
  if (localStorageKeys) {
    for (const key of localStorageKeys) {
      try {
        const result = await sendCDP<{ result?: { value?: string } }>(
          platformPage.webSocketDebuggerUrl,
          'Runtime.evaluate',
          { expression: `localStorage.getItem("${key}")`, returnByValue: true },
        )
        if (result?.result?.value) {
          tokens[key] = result.result.value
        }
      } catch {
        // Non-critical — continue
      }
    }
  }

  // 5. Build session and save to disk
  const session: StoredSession = {
    platformId,
    cookies,
    tokens,
    capturedAt: Date.now(),
    expiresAt: estimateCookieExpiry(cookies, platformId),
    capturedFrom: `cdp:${port}`,
  }

  saveSession(session)

  console.log(
    `[BrowserCapture] Captured ${platformId} session from port ${port}: ` +
    `${cookies.length} cookies, ${Object.keys(tokens).length} tokens. ` +
    `Expires: ${new Date(session.expiresAt).toLocaleString()}`,
  )

  return {
    session,
    port,
    pageUrl: platformPage.url,
  }
}

/**
 * Save a session from manually provided cookies (pasted by user).
 * For users who can't run Chrome with --remote-debugging-port.
 */
export function captureFromManualCookies(
  platformId: string,
  cookieString: string,
  extraTokens?: Record<string, string>,
): StoredSession {
  // Parse "name=value; name2=value2" format
  const cookies: SessionCookieParam[] = cookieString
    .split(';')
    .map(s => s.trim())
    .filter(Boolean)
    .map(pair => {
      const eqIdx = pair.indexOf('=')
      if (eqIdx < 0) return null
      return {
        name: pair.slice(0, eqIdx).trim(),
        value: pair.slice(eqIdx + 1).trim(),
        domain: PLATFORM_URLS[platformId]?.pageFilter ?? platformId,
        path: '/',
        httpOnly: false,
        secure: true,
      } as SessionCookieParam
    })
    .filter((c): c is SessionCookieParam => c !== null)

  if (cookies.length === 0) {
    throw new Error('No se pudieron parsear cookies. Formato esperado: name=value; name2=value2')
  }

  const session: StoredSession = {
    platformId,
    cookies,
    tokens: extraTokens ?? {},
    capturedAt: Date.now(),
    expiresAt: Date.now() + 24 * 60 * 60 * 1000, // 24h default for manual
    capturedFrom: 'manual',
  }

  saveSession(session)
  return session
}

/**
 * Detect if there's any Chrome with debug port accessible.
 */
export async function detectBrowser(): Promise<{
  found: boolean
  port?: number
  pages?: Array<{ url: string; title: string }>
}> {
  const port = await findDebugPort()
  if (!port) return { found: false }

  try {
    const pages = await getCDPPages(port)
    return {
      found: true,
      port,
      pages: pages
        .filter(p => p.type === 'page')
        .map(p => ({ url: p.url, title: p.title })),
    }
  } catch {
    return { found: true, port }
  }
}
