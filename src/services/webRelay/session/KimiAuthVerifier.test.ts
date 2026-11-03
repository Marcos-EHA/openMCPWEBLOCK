import { describe, expect, test } from 'bun:test'
import type { SessionCookieParam } from './SessionBroker.js'
import {
  classifyKimiAuth,
  hasActiveKimiAuthCookie,
} from './KimiAuthVerifier.js'

describe('Kimi Master Session verification', () => {
  test('only accepts active auth-like cookies on kimi.ai, never csrf or unrelated hosts', () => {
    const cookie = (name: string, domain: string, expires = 0): SessionCookieParam => ({
      name,
      value: 'redacted-test-value',
      domain,
      path: '/',
      secure: true,
      httpOnly: true,
      expires,
    })

    expect(hasActiveKimiAuthCookie([cookie('session_id', '.kimi.ai')])).toBe(true)
    expect(hasActiveKimiAuthCookie([cookie('csrf-token', '.kimi.ai')])).toBe(false)
    expect(hasActiveKimiAuthCookie([cookie('session_id', 'kimi.ai.attacker.example')])).toBe(false)
    expect(hasActiveKimiAuthCookie([cookie(
      'access_token',
      '.kimi.ai',
      Math.floor(Date.now() / 1000) - 60,
    )])).toBe(false)
  })

  test('requires the Kimi page, no visible login controls, an auth cookie, and a composer', () => {
    const dom = {
      isKimiPage: true,
      hasLoginElements: false,
      hasComposer: true,
    }
    expect(classifyKimiAuth(true, dom).status).toBe('authenticated')
    expect(classifyKimiAuth(true, { ...dom, hasLoginElements: true }).status).toBe('loginRequired')
    expect(classifyKimiAuth(false, dom).status).toBe('unverified')
    expect(classifyKimiAuth(true, { ...dom, hasComposer: false }).status).toBe('unverified')
    expect(classifyKimiAuth(true, { ...dom, isKimiPage: false }).status).toBe('unverified')
  })
})
