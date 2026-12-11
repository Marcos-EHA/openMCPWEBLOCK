/**
 * ApiKeyStore — Secure in-memory store for API keys.
 *
 * Keys are stored in memory only, never written to disk by this module.
 * The user provides keys through the TUI/CLI, and they persist only
 * for the lifetime of the process.
 *
 * Keys can also be loaded from environment variables or .env files.
 */

import { readFileSync } from 'fs'
import { resolve } from 'path'

const keys = new Map<string, string>()

/**
 * Environment variable names to check for each provider.
 * Checked in order; first non-empty value wins.
 */
const ENV_MAPPINGS: Record<string, string[]> = {
  'openai': ['OPENAI_API_KEY'],
  'anthropic': ['ANTHROPIC_API_KEY'],
  'gemini-api': ['GEMINI_API_KEY', 'CENTINELA_API_KEY'],
  'deepseek': ['DEEPSEEK_API_KEY'],
  'grok': ['XAI_API_KEY', 'GROK_API_KEY'],
  'openrouter': ['OPENROUTER_API_KEY'],
  'mistral': ['MISTRAL_API_KEY'],
}

export function setApiKey(providerId: string, apiKey: string): void {
  if (!apiKey.trim()) {
    keys.delete(providerId)
    return
  }
  keys.set(providerId, apiKey.trim())
}

export function getApiKey(providerId: string): string | undefined {
  // 1. In-memory store (set by user)
  const stored = keys.get(providerId)
  if (stored) return stored

  // 2. Environment variables
  const envNames = ENV_MAPPINGS[providerId]
  if (envNames) {
    for (const envName of envNames) {
      const value = process.env[envName]
      if (value?.trim()) return value.trim()
    }
  }

  return undefined
}

export function hasApiKey(providerId: string): boolean {
  return getApiKey(providerId) !== undefined
}

export function clearApiKey(providerId: string): void {
  keys.delete(providerId)
}

export function listConfiguredProviders(): string[] {
  const configured = new Set<string>()
  Array.from(keys.keys()).forEach(id => configured.add(id))
  for (const [id, envNames] of Object.entries(ENV_MAPPINGS)) {
    for (const envName of envNames) {
      if (process.env[envName]?.trim()) {
        configured.add(id)
        break
      }
    }
  }
  return Array.from(configured)
}

/**
 * Load API keys from a .env file.
 * Only reads keys for known providers; ignores everything else.
 */
export function loadApiKeysFromEnv(projectDir: string): number {
  let contents: string
  try {
    contents = readFileSync(resolve(projectDir, '.env'), 'utf8')
  } catch {
    return 0
  }

  let loaded = 0
  const allEnvNames = new Map<string, string>()
  for (const [providerId, envNames] of Object.entries(ENV_MAPPINGS)) {
    for (const envName of envNames) {
      allEnvNames.set(envName, providerId)
    }
  }

  for (const line of contents.split(/\r?\n/)) {
    const match = line.match(
      /^\s*(?:export\s+)?([A-Z_][A-Z0-9_]*)\s*=\s*(.*?)\s*$/,
    )
    if (!match) continue
    const envName = match[1]!
    const value = (match[2] ?? '').replace(/^(['"])(.*)\\1$/, '$2').trim()
    if (!value) continue

    const providerId = allEnvNames.get(envName)
    if (providerId && !keys.has(providerId)) {
      keys.set(providerId, value)
      loaded++
    }
  }

  return loaded
}
