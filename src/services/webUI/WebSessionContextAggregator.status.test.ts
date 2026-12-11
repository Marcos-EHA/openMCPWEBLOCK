import { describe, expect, test } from 'bun:test'
import { isWebSessionUsable } from './WebSessionContextAggregator.js'

describe('Master Session availability', () => {
  test('allows Arena Direct Chat without claiming the account is authenticated', () => {
    const session = {
      active: true,
      authenticated: false,
      canConverse: true,
      platformId: 'arena',
    }

    expect(isWebSessionUsable(session)).toBe(true)
    expect(session.authenticated).toBe(false)
  })

  test('allows a ready Use AI composer without claiming the account is authenticated', () => {
    const session = {
      active: true,
      authenticated: false,
      canConverse: true,
      platformId: 'useai',
    }

    expect(isWebSessionUsable(session)).toBe(true)
    expect(session.authenticated).toBe(false)
  })

  test('does not treat an unavailable Arena composer as an authenticated session', () => {
    expect(isWebSessionUsable({
      active: true,
      authenticated: false,
      canConverse: false,
      platformId: 'arena',
    })).toBe(false)
  })

  test('does not allow a Use AI Master when its composer is unavailable', () => {
    expect(isWebSessionUsable({
      active: true,
      authenticated: false,
      canConverse: false,
      platformId: 'useai',
    })).toBe(false)
  })

  test('continues to require authentication for other platform sessions', () => {
    expect(isWebSessionUsable({
      active: true,
      authenticated: true,
      platformId: 'claude',
    })).toBe(true)
    expect(isWebSessionUsable({
      active: true,
      authenticated: false,
      canConverse: true,
      platformId: 'claude',
    })).toBe(false)
  })
})
