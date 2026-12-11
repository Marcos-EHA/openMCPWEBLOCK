/**
 * Sondeo de la sesion de arena.ai de una Master abierta.
 *
 * La lectura de cookies se inyecta (readCookies), asi que este modulo no hace
 * red ni toca disco por si solo. Clasifica con classifyArenaSessionCookies y
 * solo devuelve 'anonymous', 'account' o 'unknown'; nunca devuelve ni registra
 * el contenido de las cookies. Cualquier fallo, tiempo agotado o dato raro
 * termina en 'unknown', para que quien lo use deje el estado como estaba.
 */
import {
  classifyArenaSessionCookies,
  type ArenaCookieLike,
  type ArenaSessionKind,
} from './ArenaSessionKind.js'

export const ARENA_SESSION_PROBE_TIMEOUT_MS = 1_500

// En cache, una sesion anonima dura poco para que el aviso desaparezca pronto
// despues de iniciar sesion, y un fallo se reintenta rapido.
const CACHE_TTL_MS: Record<ArenaSessionKind, number> = {
  anonymous: 10_000,
  account: 30_000,
  unknown: 5_000,
}

export interface ArenaSessionProbeOptions {
  readCookies: (port: number, timeoutMs: number) => Promise<readonly ArenaCookieLike[]>
  now?: () => number
  timeoutMs?: number
}

export type ArenaSessionProbe = (port: number) => Promise<ArenaSessionKind>

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('arena session probe timed out')), timeoutMs)
    promise.then(
      value => {
        clearTimeout(timer)
        resolve(value)
      },
      error => {
        clearTimeout(timer)
        reject(error)
      },
    )
  })
}

export function createArenaSessionProbe(options: ArenaSessionProbeOptions): ArenaSessionProbe {
  const now = options.now ?? Date.now
  const timeoutMs = options.timeoutMs ?? ARENA_SESSION_PROBE_TIMEOUT_MS
  const cache = new Map<number, { kind: ArenaSessionKind; expiresAt: number }>()
  const pending = new Map<number, Promise<ArenaSessionKind>>()

  async function read(port: number): Promise<ArenaSessionKind> {
    try {
      const cookies = await withTimeout(
        Promise.resolve().then(() => options.readCookies(port, timeoutMs)),
        timeoutMs,
      )
      return classifyArenaSessionCookies(cookies)
    } catch {
      return 'unknown'
    }
  }

  return function probeArenaSessionKind(port: number): Promise<ArenaSessionKind> {
    const cached = cache.get(port)
    if (cached && cached.expiresAt > now()) return Promise.resolve(cached.kind)
    const running = pending.get(port)
    if (running) return running
    const started = read(port)
      .then(kind => {
        cache.set(port, { kind, expiresAt: now() + CACHE_TTL_MS[kind] })
        return kind
      })
      .finally(() => {
        pending.delete(port)
      })
    pending.set(port, started)
    return started
  }
}
