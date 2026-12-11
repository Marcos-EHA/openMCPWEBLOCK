/**
 * SessionStore — Persistent encrypted storage for captured session data.
 *
 * Captures cookies/tokens ONCE, encrypts them, saves to disk.
 * On subsequent uses, loads from disk — no Chrome needed.
 *
 * Only needs a browser connection when:
 *   - First time capture for a platform
 *   - Cookies expired and need refresh
 *
 * The browser connection can be the user's OWN Chrome
 * (already running with --remote-debugging-port), not a new Chrome.
 *
 * Storage location: %LOCALAPPDATA%/openMCPWEBLOCK/headless-sessions/
 * Encryption: AES-256-GCM with machine-derived key
 */

import fs from 'fs'
import path from 'path'
import os from 'os'
import { createCipheriv, createDecipheriv, randomBytes, createHash } from 'crypto'
import type { SessionCookieParam } from '../webRelay/session/SessionBroker.js'

// ─── Types ──────────────────────────────────────────────────────────

export interface StoredSession {
  platformId: string
  cookies: SessionCookieParam[]
  tokens: Record<string, string>   // localStorage tokens (JWT, etc.)
  capturedAt: number               // timestamp of capture
  expiresAt: number                // estimated expiry (cookies or manual)
  capturedFrom: string             // 'cdp:9222' | 'manual' | 'master-session:xxx'
}

interface SessionFileData {
  version: 1
  iv: string          // hex
  tag: string         // hex
  ciphertext: string  // hex
}

// ─── Encryption ─────────────────────────────────────────────────────

/**
 * Derive an encryption key from machine-specific data.
 * Not bulletproof security — but prevents casual reading of session files.
 * The cookies are already accessible to anyone who opens Chrome DevTools.
 */
function deriveKey(): Buffer {
  const material = [
    os.hostname(),
    os.userInfo().username,
    process.env.LOCALAPPDATA ?? os.homedir(),
    'openMCPWEBLOCK-headless-v1',
  ].join(':')
  return createHash('sha256').update(material).digest()
}

function encrypt(data: string): SessionFileData {
  const key = deriveKey()
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const encrypted = Buffer.concat([cipher.update(data, 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  return {
    version: 1,
    iv: iv.toString('hex'),
    tag: tag.toString('hex'),
    ciphertext: encrypted.toString('hex'),
  }
}

function decrypt(file: SessionFileData): string {
  const key = deriveKey()
  const iv = Buffer.from(file.iv, 'hex')
  const tag = Buffer.from(file.tag, 'hex')
  const ciphertext = Buffer.from(file.ciphertext, 'hex')
  const decipher = createDecipheriv('aes-256-gcm', key, iv)
  decipher.setAuthTag(tag)
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8')
}

// ─── Storage Paths ──────────────────────────────────────────────────

function getStoreDir(): string {
  const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local')
  return path.join(localAppData, 'openMCPWEBLOCK', 'headless-sessions')
}

function getSessionFilePath(platformId: string): string {
  return path.join(getStoreDir(), `${platformId}.session.json`)
}

// ─── Public API ─────────────────────────────────────────────────────

/**
 * Save a captured session to disk (encrypted).
 */
export function saveSession(session: StoredSession): void {
  const dir = getStoreDir()
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true })
  }
  const plaintext = JSON.stringify(session)
  const encrypted = encrypt(plaintext)
  fs.writeFileSync(
    getSessionFilePath(session.platformId),
    JSON.stringify(encrypted, null, 2),
    'utf8',
  )
  console.log(
    `[SessionStore] Saved session for ${session.platformId} ` +
    `(${session.cookies.length} cookies, ${Object.keys(session.tokens).length} tokens)`,
  )
}

/**
 * Load a saved session from disk.
 * Returns null if not found, expired, or corrupted.
 */
export function loadSession(platformId: string): StoredSession | null {
  const filePath = getSessionFilePath(platformId)
  if (!fs.existsSync(filePath)) {
    return null
  }

  try {
    const raw = fs.readFileSync(filePath, 'utf8')
    const file = JSON.parse(raw) as SessionFileData
    if (file.version !== 1) return null

    const plaintext = decrypt(file)
    const session = JSON.parse(plaintext) as StoredSession

    // Check if expired
    if (session.expiresAt > 0 && Date.now() > session.expiresAt) {
      console.log(
        `[SessionStore] Session for ${platformId} expired ` +
        `(expired ${new Date(session.expiresAt).toLocaleString()})`,
      )
      return null
    }

    return session
  } catch (err) {
    console.warn(
      `[SessionStore] Could not load session for ${platformId}: ` +
      `${err instanceof Error ? err.message : String(err)}`,
    )
    return null
  }
}

/**
 * Check if a valid (non-expired) session exists for a platform.
 */
export function hasValidSession(platformId: string): boolean {
  return loadSession(platformId) !== null
}

/**
 * Delete a stored session.
 */
export function deleteSession(platformId: string): boolean {
  const filePath = getSessionFilePath(platformId)
  if (fs.existsSync(filePath)) {
    fs.unlinkSync(filePath)
    return true
  }
  return false
}

/**
 * List all platforms with stored sessions and their status.
 */
export function listStoredSessions(): Array<{
  platformId: string
  capturedAt: number
  expiresAt: number
  expired: boolean
  capturedFrom: string
  cookieCount: number
  tokenCount: number
}> {
  const dir = getStoreDir()
  if (!fs.existsSync(dir)) return []

  const files = fs.readdirSync(dir).filter(f => f.endsWith('.session.json'))
  const results: ReturnType<typeof listStoredSessions> = []

  for (const file of files) {
    const platformId = file.replace('.session.json', '')
    try {
      const raw = fs.readFileSync(path.join(dir, file), 'utf8')
      const fileData = JSON.parse(raw) as SessionFileData
      const plaintext = decrypt(fileData)
      const session = JSON.parse(plaintext) as StoredSession
      results.push({
        platformId: session.platformId,
        capturedAt: session.capturedAt,
        expiresAt: session.expiresAt,
        expired: session.expiresAt > 0 && Date.now() > session.expiresAt,
        capturedFrom: session.capturedFrom,
        cookieCount: session.cookies.length,
        tokenCount: Object.keys(session.tokens).length,
      })
    } catch {
      results.push({
        platformId,
        capturedAt: 0,
        expiresAt: 0,
        expired: true,
        capturedFrom: 'corrupt',
        cookieCount: 0,
        tokenCount: 0,
      })
    }
  }

  return results
}

// ─── Cookie Expiry Estimation ───────────────────────────────────────

/**
 * Estimate when a set of cookies will expire.
 * Uses the earliest expiring session-critical cookie.
 */
export function estimateCookieExpiry(
  cookies: SessionCookieParam[],
  platformId: string,
): number {
  // Session-critical cookie names per platform
  const criticalCookies: Record<string, string[]> = {
    claude: ['sessionKey'],
    chatgpt: ['__Secure-next-auth.session-token'],
    deepseek: ['ds_session_id', 'token'],
    qwen: ['token', 'ctoken'],
    arena: [],   // Arena doesn't strictly need cookies
    gemini: ['__Secure-1PSID', '__Secure-3PSID'],
    grok: [],
    perplexity: ['__Secure-next-auth.session-token'],
  }

  const critical = criticalCookies[platformId] ?? []
  if (critical.length === 0) {
    // Default: 24 hours from now
    return Date.now() + 24 * 60 * 60 * 1000
  }

  let earliestExpiry = Infinity
  for (const cookie of cookies) {
    if (critical.includes(cookie.name) && cookie.expires && cookie.expires > 0) {
      // Cookie.expires is in seconds since epoch
      const expiryMs = cookie.expires * 1000
      if (expiryMs < earliestExpiry) {
        earliestExpiry = expiryMs
      }
    }
  }

  // If no expiry found, default to 24 hours
  if (earliestExpiry === Infinity) {
    return Date.now() + 24 * 60 * 60 * 1000
  }

  return earliestExpiry
}
