/**
 * DiskCookieReader — Read cookies directly from Chrome's disk storage.
 *
 * NO Chrome process needed. NO CDP. NO debug ports.
 * Just reads the SQLite cookie database that Chrome already has on disk.
 *
 * The user just needs to be logged into the AI platforms in their
 * regular Chrome browser. We read the cookies from the file system.
 *
 * Chrome encrypts cookies with AES-256-GCM, and the key is protected
 * with Windows DPAPI. Since we're running as the same Windows user,
 * DPAPI lets us decrypt it.
 *
 * Flow:
 *   1. Read Chrome's Local State → get os_crypt.encrypted_key
 *   2. Decrypt the key with Windows DPAPI (via PowerShell)
 *   3. Open Chrome's Cookies SQLite DB (via Bun's built-in sqlite)
 *   4. Query for cookies matching the target platform domain
 *   5. Decrypt each cookie value with AES-256-GCM
 *
 * Works with Chrome closed. Works with Chrome open (copies DB first).
 */

import fs from 'fs'
import path from 'path'
import os from 'os'
import { execSync } from 'child_process'
import { createDecipheriv } from 'crypto'
import type { SessionCookieParam } from '../webRelay/session/SessionBroker.js'

// ─── Chrome Profile Paths ───────────────────────────────────────────

function getChromeUserDataDir(): string {
  return path.join(
    process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'),
    'Google', 'Chrome', 'User Data',
  )
}

function getMasterSessionsDir(): string {
  return path.join(
    process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'),
    'openMCPWEBLOCK', 'master-sessions',
  )
}

function getLocalStatePath(source?: { type: 'chrome' } | { type: 'master'; id: string }): string {
  if (source?.type === 'master') {
    return path.join(getMasterSessionsDir(), source.id, 'Local State')
  }
  return path.join(getChromeUserDataDir(), 'Local State')
}

function getCookieDbPath(
  profile = 'Default',
  source?: { type: 'chrome' } | { type: 'master'; id: string },
): string {
  if (source?.type === 'master') {
    return path.join(getMasterSessionsDir(), source.id, profile, 'Network', 'Cookies')
  }
  return path.join(getChromeUserDataDir(), profile, 'Network', 'Cookies')
}

function getLocalStoragePath(
  profile = 'Default',
  source?: { type: 'chrome' } | { type: 'master'; id: string },
): string {
  if (source?.type === 'master') {
    return path.join(getMasterSessionsDir(), source.id, profile, 'Local Storage', 'leveldb')
  }
  return path.join(getChromeUserDataDir(), profile, 'Local Storage', 'leveldb')
}

// ─── Platform domain mapping ────────────────────────────────────────

const PLATFORM_DOMAINS: Record<string, string[]> = {
  claude:     ['claude.ai'],
  chatgpt:    ['chatgpt.com', 'openai.com', 'auth.openai.com'],
  deepseek:   ['chat.deepseek.com', 'deepseek.com'],
  qwen:       ['chat.qwen.ai', 'qwen.ai'],
  arena:      ['arena.ai'],
  gemini:     ['gemini.google.com', 'google.com'],
  grok:       ['grok.com', 'x.com'],
  perplexity: ['perplexity.ai'],
}

// ─── DPAPI Decryption (Windows) ─────────────────────────────────────

// Cache master keys per source to avoid repeated DPAPI calls
const masterKeyCache = new Map<string, Buffer>()

/**
 * Extract and decrypt Chrome's master encryption key via Windows DPAPI.
 * Each Chrome profile (user or master session) has its own key.
 */
function getMasterKey(source?: { type: 'chrome' } | { type: 'master'; id: string }): Buffer {
  const cacheKey = source?.type === 'master' ? `master:${source.id}` : 'chrome'
  const cached = masterKeyCache.get(cacheKey)
  if (cached) return cached

  const lsPath = getLocalStatePath(source)
  if (!fs.existsSync(lsPath)) {
    throw new Error(
      `No se encontró Local State en ${lsPath}.\n` +
      (source?.type === 'master'
        ? `¿Existe la Master Session "${source.id}"?`
        : '¿Tienes Google Chrome instalado?'),
    )
  }

  const localState = JSON.parse(fs.readFileSync(lsPath, 'utf8'))
  const encryptedKeyB64 = localState?.os_crypt?.encrypted_key
  if (!encryptedKeyB64) {
    throw new Error('No se encontró os_crypt.encrypted_key en Local State.')
  }

  // Base64 decode → strip "DPAPI" prefix (5 bytes)
  const encryptedKey = Buffer.from(encryptedKeyB64, 'base64')
  if (encryptedKey.slice(0, 5).toString('utf8') !== 'DPAPI') {
    throw new Error('Formato de clave de Chrome no reconocido (no empieza con DPAPI).')
  }
  const dpapiBlob = encryptedKey.slice(5)

  // Decrypt with Windows DPAPI via PowerShell
  // [System.Security.Cryptography.ProtectedData]::Unprotect works because
  // we're the same Windows user who encrypted it.
  const dpapiB64 = dpapiBlob.toString('base64')
  const psScript = `
    Add-Type -AssemblyName System.Security
    $encrypted = [Convert]::FromBase64String('${dpapiB64}')
    $decrypted = [System.Security.Cryptography.ProtectedData]::Unprotect(
      $encrypted, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser
    )
    [Convert]::ToBase64String($decrypted)
  `.trim()

  try {
    const result = execSync(
      `powershell -NoProfile -NonInteractive -Command "${psScript.replace(/"/g, '\\"').replace(/\n/g, '; ')}"`,
      { encoding: 'utf8', timeout: 10000 },
    ).trim()

    masterKeyCache.set(cacheKey, Buffer.from(result, 'base64'))
    return masterKeyCache.get(cacheKey)!
  } catch (err) {
    throw new Error(
      'No se pudo descifrar la clave maestra de Chrome con DPAPI.\n' +
      `Error: ${err instanceof Error ? err.message : String(err)}`,
    )
  }
}

// ─── Cookie Value Decryption ────────────────────────────────────────

/**
 * Decrypt a Chrome cookie value (v10/v20 AES-256-GCM format).
 */
function decryptCookieValue(
  encryptedValue: Buffer,
  source?: { type: 'chrome' } | { type: 'master'; id: string },
): string {
  if (encryptedValue.length === 0) return ''

  // Check for v10/v20 prefix (Chrome 80+)
  const prefix = encryptedValue.slice(0, 3).toString('utf8')
  if (prefix !== 'v10' && prefix !== 'v20') {
    // Older unencrypted format or unknown
    return encryptedValue.toString('utf8')
  }

  const masterKey = getMasterKey(source)

  // v10/v20: 3-byte prefix + 12-byte nonce + ciphertext + 16-byte GCM tag
  const nonce = encryptedValue.slice(3, 3 + 12)
  const ciphertextWithTag = encryptedValue.slice(3 + 12)

  // Last 16 bytes are the GCM auth tag
  const tagStart = ciphertextWithTag.length - 16
  const ciphertext = ciphertextWithTag.slice(0, tagStart)
  const tag = ciphertextWithTag.slice(tagStart)

  const decipher = createDecipheriv('aes-256-gcm', masterKey, nonce)
  decipher.setAuthTag(tag)

  const decrypted = Buffer.concat([
    decipher.update(ciphertext),
    decipher.final(),
  ])

  // Chrome M127+ prepends a 32-byte SHA-256(host_key) domain-binding hash
  // to the decrypted value. Strip it to get the actual cookie value.
  if (decrypted.length > 32) {
    return decrypted.subarray(32).toString('utf8')
  }
  return decrypted.toString('utf8')
}

// ─── SQLite Cookie Reading ──────────────────────────────────────────

/**
 * Read cookies for a platform directly from Chrome's SQLite database.
 *
 * If Chrome is running, the DB might be locked — we copy it first.
 */
export function readCookiesFromDisk(
  platformId: string,
  profile = 'Default',
  source?: { type: 'chrome' } | { type: 'master'; id: string },
): SessionCookieParam[] {
  const domains = PLATFORM_DOMAINS[platformId]
  if (!domains) {
    throw new Error(
      `Plataforma "${platformId}" no soportada. ` +
      `Disponibles: ${Object.keys(PLATFORM_DOMAINS).join(', ')}`,
    )
  }

  const dbPath = getCookieDbPath(profile, source)
  if (!fs.existsSync(dbPath)) {
    throw new Error(
      `No se encontró la base de datos de cookies en ${dbPath}.\n` +
      (source?.type === 'master'
        ? `¿Existe la Master Session "${source.id}" con perfil "${profile}"?`
        : `Perfil "${profile}" no existe. ¿Tienes Chrome instalado?`),
    )
  }

  // Copy the DB to a temp file in case Chrome has it locked
  const tmpDir = os.tmpdir()
  const tmpDb = path.join(tmpDir, `omcpwb_cookies_${Date.now()}.db`)
  fs.copyFileSync(dbPath, tmpDb)

  // Also copy WAL and SHM if they exist (SQLite journal files)
  const walPath = dbPath + '-wal'
  const shmPath = dbPath + '-shm'
  if (fs.existsSync(walPath)) fs.copyFileSync(walPath, tmpDb + '-wal')
  if (fs.existsSync(shmPath)) fs.copyFileSync(shmPath, tmpDb + '-shm')

  try {
    // Use Bun's built-in SQLite
    // Dynamic import since it's a Bun-specific module
    const { Database } = require('bun:sqlite') as typeof import('bun:sqlite')
    const db = new Database(tmpDb, { readonly: true })

    // Build WHERE clause for domain matching
    const domainConditions = domains
      .map(d => `host_key LIKE '%${d}'`)
      .join(' OR ')

    const query = `
      SELECT name, encrypted_value, host_key, path, 
             is_httponly, is_secure, expires_utc, samesite
      FROM cookies 
      WHERE ${domainConditions}
      ORDER BY host_key, name
    `

    const rows = db.prepare(query).all() as Array<{
      name: string
      encrypted_value: Buffer
      host_key: string
      path: string
      is_httponly: number
      is_secure: number
      expires_utc: number
      samesite: number
    }>

    db.close()

    const cookies: SessionCookieParam[] = []
    for (const row of rows) {
      try {
        const value = decryptCookieValue(
          Buffer.isBuffer(row.encrypted_value)
            ? row.encrypted_value
            : Buffer.from(row.encrypted_value as any),
          source,
        )
        if (!value) continue

        // Chrome stores expires_utc as microseconds since 1601-01-01
        // Convert to Unix seconds
        const CHROME_EPOCH_OFFSET = 11644473600n
        const expiresSec = row.expires_utc > 0
          ? Number(BigInt(row.expires_utc) / 1000000n - CHROME_EPOCH_OFFSET)
          : 0

        cookies.push({
          name: row.name,
          value,
          domain: row.host_key,
          path: row.path,
          httpOnly: row.is_httponly === 1,
          secure: row.is_secure === 1,
          ...(expiresSec > 0 ? { expires: expiresSec } : {}),
        })
      } catch (decryptErr) {
        // Skip cookies that fail to decrypt (might be from another profile)
        continue
      }
    }

    return cookies
  } finally {
    // Cleanup temp files
    try { fs.unlinkSync(tmpDb) } catch {}
    try { fs.unlinkSync(tmpDb + '-wal') } catch {}
    try { fs.unlinkSync(tmpDb + '-shm') } catch {}
  }
}

/**
 * Read localStorage tokens from Chrome's LevelDB storage.
 * These are NOT encrypted with DPAPI — they're stored as plain key-value pairs.
 */
export function readLocalStorageFromDisk(
  platformId: string,
  profile = 'Default',
  source?: { type: 'chrome' } | { type: 'master'; id: string },
): Record<string, string> {
  const keysToExtract = (
    platformId === 'qwen' ? ['token'] :
    platformId === 'deepseek' ? ['token', 'userToken'] :
    []
  )
  if (keysToExtract.length === 0) return {}

  const lsDir = getLocalStoragePath(profile, source)
  if (!fs.existsSync(lsDir)) return {}

  // LevelDB is complex to parse. Use a simpler approach:
  // Scan .log and .ldb files for the key patterns as raw strings.
  // This is a heuristic but works for simple string values like JWTs.
  const tokens: Record<string, string> = {}

  try {
    const files = fs.readdirSync(lsDir).filter(f => f.endsWith('.log') || f.endsWith('.ldb'))
    
    for (const file of files) {
      const content = fs.readFileSync(path.join(lsDir, file))
      const text = content.toString('utf8')

      for (const key of keysToExtract) {
        if (tokens[key]) continue // Already found

        // Look for JWT tokens (start with eyJ) near the key name
        const keyIdx = text.indexOf(key)
        if (keyIdx < 0) continue

        // Search for JWT-like token near the key
        const searchArea = text.slice(keyIdx, keyIdx + 5000)
        const jwtMatch = searchArea.match(/eyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/)
        if (jwtMatch) {
          tokens[key] = jwtMatch[0]
        }
      }
    }
  } catch {
    // LevelDB parsing is best-effort
  }

  return tokens
}

/**
 * Full capture: cookies + localStorage tokens from Chrome's disk.
 * No Chrome process needed.
 */
export function captureSessionFromDisk(
  platformId: string,
  profile = 'Default',
  source?: { type: 'chrome' } | { type: 'master'; id: string },
): { cookies: SessionCookieParam[]; tokens: Record<string, string> } {
  const cookies = readCookiesFromDisk(platformId, profile, source)
  const tokens = readLocalStorageFromDisk(platformId, profile, source)
  return { cookies, tokens }
}

/**
 * List available Master Sessions on disk.
 */
export function listMasterSessions(): Array<{ id: string; hasLocalState: boolean; hasCookies: boolean }> {
  const msDir = getMasterSessionsDir()
  if (!fs.existsSync(msDir)) return []

  const sessions: Array<{ id: string; hasLocalState: boolean; hasCookies: boolean }> = []
  const entries = fs.readdirSync(msDir, { withFileTypes: true })

  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const sessionDir = path.join(msDir, entry.name)
    sessions.push({
      id: entry.name,
      hasLocalState: fs.existsSync(path.join(sessionDir, 'Local State')),
      hasCookies: fs.existsSync(path.join(sessionDir, 'Default', 'Network', 'Cookies')),
    })
  }

  return sessions
}

/**
 * List Chrome profiles available on disk.
 */
export function listChromeProfiles(): string[] {
  const userDataDir = getChromeUserDataDir()
  if (!fs.existsSync(userDataDir)) return []

  const profiles: string[] = []
  const entries = fs.readdirSync(userDataDir, { withFileTypes: true })
  
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    // Check if this directory has a Cookies file (= is a Chrome profile)
    const cookiesPath = path.join(userDataDir, entry.name, 'Network', 'Cookies')
    const legacyPath = path.join(userDataDir, entry.name, 'Cookies')
    if (fs.existsSync(cookiesPath) || fs.existsSync(legacyPath)) {
      profiles.push(entry.name)
    }
  }

  return profiles
}
