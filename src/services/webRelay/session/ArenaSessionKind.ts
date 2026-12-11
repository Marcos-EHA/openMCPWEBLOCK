/**
 * Clasifica la sesion de arena.ai a partir de las cookies arena-auth-prod-v*.
 *
 * Funcion pura: no hace red, no escribe en disco y nunca devuelve ni registra
 * el contenido de las cookies. Solo dice si la sesion es anonima, de una cuenta
 * o si no se pudo determinar.
 */
export type ArenaSessionKind = 'anonymous' | 'account' | 'unknown'

export interface ArenaCookieLike {
  name: string
  value: string
}

const ARENA_AUTH_COOKIE = /^arena-auth-prod-v\d+(?:\.(\d+))?$/

function chunkIndex(name: string): number | null {
  const match = ARENA_AUTH_COOKIE.exec(name)
  if (!match) return null
  return match[1] === undefined ? 0 : Number(match[1])
}

export function classifyArenaSessionCookies(
  cookies: readonly ArenaCookieLike[],
): ArenaSessionKind {
  const chunks: Array<{ index: number; value: string }> = []
  for (const cookie of cookies) {
    const index = chunkIndex(cookie.name)
    if (index !== null) chunks.push({ index, value: cookie.value })
  }
  if (chunks.length === 0) return 'unknown'
  chunks.sort((left, right) => left.index - right.index)

  try {
    let raw = chunks.map(chunk => chunk.value).join('')
    try {
      raw = decodeURIComponent(raw)
    } catch {
      // Si no estaba codificada como URI se usa el valor tal cual.
    }
    if (raw.startsWith('base64-')) raw = raw.slice('base64-'.length)
    const decoded = Buffer.from(raw.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8')
    const session = JSON.parse(decoded) as { user?: { is_anonymous?: unknown } } | null
    const flag = session?.user?.is_anonymous
    if (flag === true) return 'anonymous'
    if (flag === false) return 'account'
    return 'unknown'
  } catch {
    return 'unknown'
  }
}
