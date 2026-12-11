/**
 * ArenaSessionProbe.test.ts
 *
 * Pruebas del sondeo de sesion de arena con cookies inventadas, reloj falso y
 * sin red ni perfiles. Ningun valor de este archivo es un token real.
 *
 * Run: bun test src/services/webRelay/session/ArenaSessionProbe.test.ts
 */
import { describe, expect, test } from 'bun:test'
import type { ArenaCookieLike } from './ArenaSessionKind.js'
import {
  ARENA_SESSION_PROBE_TIMEOUT_MS,
  createArenaSessionProbe,
} from './ArenaSessionProbe.js'

function toBase64Url(text: string): string {
  return Buffer.from(text, 'utf8')
    .toString('base64')
    .split('+').join('-')
    .split('/').join('_')
    .split('=').join('')
}

function sessionCookies(isAnonymous: boolean, marker = 'valor-inventado'): ArenaCookieLike[] {
  const payload = {
    access_token: marker,
    token_type: 'bearer',
    user: { id: 'usuario-inventado', is_anonymous: isAnonymous },
  }
  return [{ name: 'arena-auth-prod-v1', value: 'base64-' + toBase64Url(JSON.stringify(payload)) }]
}

function fakeClock(start = 1_000_000) {
  let current = start
  return {
    now: () => current,
    advance: (ms: number) => {
      current += ms
    },
  }
}

// Lector inventado: entrega las respuestas en orden y repite la ultima.
function scriptedReader(responses: Array<readonly ArenaCookieLike[] | Error>) {
  const calls: Array<{ port: number; timeoutMs: number }> = []
  const readCookies = async (port: number, timeoutMs: number): Promise<readonly ArenaCookieLike[]> => {
    calls.push({ port, timeoutMs })
    const next = responses[Math.min(calls.length - 1, responses.length - 1)]
    if (next instanceof Error) throw next
    return next
  }
  return { calls, readCookies }
}

describe('createArenaSessionProbe', () => {
  test('clasifica una sesion anonima y una sesion con cuenta', async () => {
    const anonymous = createArenaSessionProbe({ readCookies: async () => sessionCookies(true) })
    const account = createArenaSessionProbe({ readCookies: async () => sessionCookies(false) })
    expect(await anonymous(9425)).toBe('anonymous')
    expect(await account(9425)).toBe('account')
  })

  test('pasa el puerto y el limite de 1,5 s por defecto al lector', async () => {
    const reader = scriptedReader([sessionCookies(false)])
    const probe = createArenaSessionProbe({ readCookies: reader.readCookies })
    await probe(9431)
    expect(ARENA_SESSION_PROBE_TIMEOUT_MS).toBe(1_500)
    expect(reader.calls).toEqual([{ port: 9431, timeoutMs: 1_500 }])
  })

  test('una sesion con cuenta se guarda 30 s y despues se vuelve a leer', async () => {
    const clock = fakeClock()
    const reader = scriptedReader([sessionCookies(false)])
    const probe = createArenaSessionProbe({ readCookies: reader.readCookies, now: clock.now })
    expect(await probe(9425)).toBe('account')
    clock.advance(29_999)
    expect(await probe(9425)).toBe('account')
    expect(reader.calls.length).toBe(1)
    clock.advance(1)
    expect(await probe(9425)).toBe('account')
    expect(reader.calls.length).toBe(2)
  })

  test('una sesion anonima se guarda 10 s y el aviso desaparece al iniciar sesion', async () => {
    const clock = fakeClock()
    const reader = scriptedReader([sessionCookies(true), sessionCookies(false)])
    const probe = createArenaSessionProbe({ readCookies: reader.readCookies, now: clock.now })
    expect(await probe(9425)).toBe('anonymous')
    clock.advance(9_999)
    expect(await probe(9425)).toBe('anonymous')
    expect(reader.calls.length).toBe(1)
    clock.advance(1)
    expect(await probe(9425)).toBe('account')
    expect(reader.calls.length).toBe(2)
  })

  test('un fallo de lectura da unknown, se guarda 5 s y despues se reintenta', async () => {
    const clock = fakeClock()
    const reader = scriptedReader([new Error('fallo inventado'), sessionCookies(false)])
    const probe = createArenaSessionProbe({ readCookies: reader.readCookies, now: clock.now })
    expect(await probe(9425)).toBe('unknown')
    clock.advance(4_999)
    expect(await probe(9425)).toBe('unknown')
    expect(reader.calls.length).toBe(1)
    clock.advance(1)
    expect(await probe(9425)).toBe('account')
    expect(reader.calls.length).toBe(2)
  })

  test('un lector que se cuelga termina en unknown al agotarse el tiempo', async () => {
    const probe = createArenaSessionProbe({
      readCookies: () => new Promise<readonly ArenaCookieLike[]>(() => {}),
      timeoutMs: 20,
    })
    expect(await probe(9425)).toBe('unknown')
  })

  test('un lector que lanza de forma sincrona tambien da unknown', async () => {
    const probe = createArenaSessionProbe({
      readCookies: () => {
        throw new Error('fallo sincrono inventado')
      },
    })
    expect(await probe(9425)).toBe('unknown')
  })

  test('dos consultas simultaneas al mismo puerto comparten una sola lectura', async () => {
    const reader = scriptedReader([sessionCookies(false)])
    const probe = createArenaSessionProbe({ readCookies: reader.readCookies })
    const [first, second] = await Promise.all([probe(9425), probe(9425)])
    expect(first).toBe('account')
    expect(second).toBe('account')
    expect(reader.calls.length).toBe(1)
  })

  test('cada puerto tiene su propia cache', async () => {
    const probe = createArenaSessionProbe({
      readCookies: async port => sessionCookies(port === 9425),
    })
    expect(await probe(9425)).toBe('anonymous')
    expect(await probe(9426)).toBe('account')
    expect(await probe(9425)).toBe('anonymous')
  })

  test('cookies que no son de sesion de arena dan unknown', async () => {
    const probe = createArenaSessionProbe({
      readCookies: async () => [{ name: 'cf_clearance', value: 'valor-inventado' }],
    })
    expect(await probe(9425)).toBe('unknown')
  })

  test('el resultado y la consola nunca contienen valores de cookies', async () => {
    const marker = 'marcador-secreto-inventado'
    const secretCookies = sessionCookies(true, marker)
    const secretValue = secretCookies[0]!.value
    const logged: string[] = []
    const original = { log: console.log, warn: console.warn, error: console.error }
    const capture = (...args: unknown[]) => {
      logged.push(args.map(String).join(' | '))
    }
    console.log = capture
    console.warn = capture
    console.error = capture
    let results: string[] = []
    try {
      const okProbe = createArenaSessionProbe({ readCookies: async () => secretCookies })
      const failingProbe = createArenaSessionProbe({
        readCookies: async () => {
          throw new Error(marker + ' ' + secretValue)
        },
      })
      results = [await okProbe(9425), await failingProbe(9426)]
    } finally {
      console.log = original.log
      console.warn = original.warn
      console.error = original.error
    }
    expect(results).toEqual(['anonymous', 'unknown'])
    expect(JSON.stringify(results)).not.toContain(marker)
    expect(logged.join(' | ')).not.toContain(marker)
    expect(logged.join(' | ')).not.toContain(secretValue)
  })
})
