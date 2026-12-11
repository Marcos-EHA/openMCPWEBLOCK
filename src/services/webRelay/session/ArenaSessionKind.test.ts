/**
 * ArenaSessionKind.test.ts
 *
 * Pruebas de classifyArenaSessionCookies. Todos los valores son sinteticos:
 * ningun token ni cookie real aparece en este archivo.
 *
 * Run: bun test src/services/webRelay/session/ArenaSessionKind.test.ts
 */

import { describe, expect, test } from 'bun:test'
import { classifyArenaSessionCookies } from './ArenaSessionKind.js'

function toBase64Url(session: unknown): string {
  return Buffer.from(JSON.stringify(session), 'utf8')
    .toString('base64')
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/, '')
}

function sessionValue(session: unknown): string {
  return 'base64-' + toBase64Url(session)
}

function splitInChunks(value: string, size: number): string[] {
  const chunks: string[] = []
  for (let start = 0; start < value.length; start += size) {
    chunks.push(value.slice(start, start + size))
  }
  return chunks
}

const anonymousSession = { access_token: 'fake', user: { is_anonymous: true } }
const accountSession = {
  access_token: 'fake',
  user: { is_anonymous: false, email: 'persona@example.test' },
}

describe('classifyArenaSessionCookies', () => {
  test('una cookie con usuario anonimo se clasifica como anonymous', () => {
    expect(classifyArenaSessionCookies([
      { name: 'arena-auth-prod-v1', value: sessionValue(anonymousSession) },
    ])).toBe('anonymous')
  })

  test('una cookie con usuario de cuenta se clasifica como account', () => {
    expect(classifyArenaSessionCookies([
      { name: 'arena-auth-prod-v1', value: sessionValue(accountSession) },
    ])).toBe('account')
  })

  test('une los trozos .0 y .1 aunque lleguen en orden inverso', () => {
    const value = sessionValue(accountSession)
    const half = Math.ceil(value.length / 2)
    expect(classifyArenaSessionCookies([
      { name: 'arena-auth-prod-v1.1', value: value.slice(half) },
      { name: 'arena-auth-prod-v1.0', value: value.slice(0, half) },
    ])).toBe('account')
  })

  test('ordena los trozos por numero y no por texto (.10 va despues de .2)', () => {
    const value = sessionValue({ ...accountSession, padding: 'x'.repeat(400) })
    const chunks = splitInChunks(value, 30)
    expect(chunks.length).toBeGreaterThan(11)
    const cookies = chunks
      .map((chunk, index) => ({ name: 'arena-auth-prod-v1.' + index, value: chunk }))
      .reverse()
    expect(classifyArenaSessionCookies(cookies)).toBe('account')
  })

  test('acepta el valor codificado como URI', () => {
    const standard = Buffer.from(JSON.stringify(accountSession), 'utf8').toString('base64')
    const value = encodeURIComponent('base64-' + standard)
    expect(classifyArenaSessionCookies([
      { name: 'arena-auth-prod-v1', value },
    ])).toBe('account')
  })

  test('acepta el valor sin el prefijo base64-', () => {
    expect(classifyArenaSessionCookies([
      { name: 'arena-auth-prod-v1', value: toBase64Url(anonymousSession) },
    ])).toBe('anonymous')
  })

  test('ignora las cookies que no son de sesion de arena', () => {
    expect(classifyArenaSessionCookies([
      { name: 'sidebar_state', value: 'basura' },
      { name: 'arena-auth-prod-v1-otra', value: 'basura' },
      { name: 'arena-auth-prod-v1', value: sessionValue(anonymousSession) },
    ])).toBe('anonymous')
  })

  test('sin cookies de sesion devuelve unknown', () => {
    expect(classifyArenaSessionCookies([])).toBe('unknown')
    expect(classifyArenaSessionCookies([{ name: '__cf_bm', value: 'x' }])).toBe('unknown')
  })

  test('un valor ilegible devuelve unknown sin lanzar error', () => {
    const values = ['', 'base64-', '%E0%A4%A', 'no es base64 ni json', sessionValue('texto')]
    for (const value of values) {
      expect(classifyArenaSessionCookies([
        { name: 'arena-auth-prod-v1', value },
      ])).toBe('unknown')
    }
  })

  test('sin el campo is_anonymous o con otro tipo devuelve unknown', () => {
    const sessions = [null, {}, { user: {} }, { user: null }, { user: { is_anonymous: 'true' } }]
    for (const session of sessions) {
      expect(classifyArenaSessionCookies([
        { name: 'arena-auth-prod-v1', value: sessionValue(session) },
      ])).toBe('unknown')
    }
  })

  test('el resultado nunca contiene valores de la cookie', () => {
    const result = classifyArenaSessionCookies([
      {
        name: 'arena-auth-prod-v1',
        value: sessionValue({ access_token: 'TOKEN-DE-PRUEBA', user: { is_anonymous: false } }),
      },
    ])
    expect(['anonymous', 'account', 'unknown']).toContain(result)
    expect(result).not.toContain('TOKEN-DE-PRUEBA')
  })
})
