/**
 * Verificación previa al lanzamiento de instancias (proyecto «autodiagnósticos», fase A).
 *
 * Contesta, ANTES de abrir nada: «¿va a funcionar este lanzamiento?». Revisa Chrome, memoria,
 * puertos, perfiles, la extensión SuperAssistant y el historial de cada cuenta.
 *
 * Reglas de diseño (no romperlas al ampliar):
 *  1. SOLO LECTURA. No abre Chrome, no escribe archivos, no cambia registros. Todo lo que toca el
 *     sistema entra por `PreflightProbes`, así el motor se prueba con datos inventados.
 *  2. NUNCA BLOQUEA NI LANZA EXCEPCIONES. Un sensor que falla o tarda demasiado se convierte en un
 *     aviso («no pude comprobar X»); un fallo interno, en un aviso general. El veredicto es
 *     consultivo: la interfaz decide qué hacer con él.
 *  3. Mensajes para quien no programa: qué pasa, por qué importa y qué hacer. El dato técnico
 *     va aparte, en `technical`.
 *
 * No confundir con src/utils/preflightChecks.tsx (revisión de arranque de la CLI, sin relación).
 * Los sensores reales viven en launchPreflightSystem.ts.
 */
import {
  APPROX_PROCESS_MEMORY_BYTES,
  MIN_FREE_MEMORY_RESERVE_BYTES,
  assessLaunchMemory,
} from './launchPolicy.js'

// ─── Contrato público ────────────────────────────────────────────────────────

export type PreflightLevel = 'ok' | 'warning' | 'error'

/** ready: nada que objetar · caution: se puede, con avisos · blocked: fallará o conviene arreglarlo antes. */
export type PreflightVerdict = 'ready' | 'caution' | 'blocked'

export type PreflightTarget = 'relay' | 'master' | 'local' | 'profile-master'

export interface PreflightCheck {
  /** Identificador estable por tipo de revisión (por ejemplo master.port). */
  id: string
  /** 'general' o el id de la cuenta Master revisada. */
  subject: string
  level: PreflightLevel
  /** Titular corto, en lenguaje llano. */
  title: string
  /** Qué ocurre y por qué importa. */
  detail: string
  /** Qué hacer (solo en avisos y errores). */
  action?: string
  /** Dato técnico crudo, para quien quiera verlo. */
  technical?: string
}

export interface PreflightSourceSummary {
  id: string
  name: string
  verdict: PreflightVerdict
  /** true si este lanzamiento abriría un Chrome nuevo para la cuenta (cuenta para la memoria). */
  willOpenNewChrome: boolean
}

export interface LaunchPreflightRequest {
  target: PreflightTarget
  /** Mismo campo que usa POST /api/launch. */
  masterSessionSourceIds?: string[]
  /** Por defecto true, igual que el lanzamiento real. */
  prepareSuperAssistant?: boolean
  /** Plataforma de los Relay (solo target relay). */
  platformId?: string
  /** Nº de ventanas a abrir (solo target relay; por defecto 1). */
  instanceCount?: number
}

export interface LaunchPreflightReport {
  generatedAt: number
  durationMs: number
  target: PreflightTarget
  verdict: PreflightVerdict
  /** Una frase para la cabecera del panel. */
  summary: string
  counts: Record<PreflightLevel, number>
  /** Una entrada por cuenta Master revisada (vacío en los demás tipos de lanzamiento). */
  sources: PreflightSourceSummary[]
  /** Errores primero, luego avisos, luego lo que está bien. */
  checks: PreflightCheck[]
}

// ─── Sensores: todo lo que el motor necesita saber del sistema ───────────────

export interface PreflightSource {
  id: string
  name: string
  debugPort: number
  platformId: string
  /** Versión congelada de SuperAssistant fijada a la cuenta; sin ella se usa la build global. */
  extensionVersion?: string
}

export type PreflightPortState =
  /** Nadie usa el puerto. */
  | { state: 'free' }
  /** Ya hay un Chrome con el perfil correcto: el lanzamiento lo reutilizaría. */
  | { state: 'reusable' }
  /** Otro Chrome u otro programa ocupa el puerto: el lanzamiento fallaría. */
  | { state: 'conflict'; message: string }
  /** El puerto responde pero no se pudo comprobar de quién es. */
  | { state: 'unverified'; message: string }

export interface PreflightProfileState {
  path: string
  exists: boolean
  /** Hay archivos de uso previo. No prueba que la sesión siga iniciada. */
  hasSavedData: boolean
}

export interface PreflightExtensionQuery {
  extensionVersion?: string
  platformId?: string
}

export interface PreflightExtensionState {
  /** ready: se puede cargar · missing: no hay build · unsupported: no incluye la plataforma · unknown: no se pudo confirmar. */
  state: 'ready' | 'missing' | 'unsupported' | 'unknown'
  /** Qué build se cargaría (nombre, versión, fecha). */
  label: string
  detail?: string
}

export interface PreflightLaunchEvent {
  status: string
  detail: string
  timestamp: number
}

export interface PreflightChromeState {
  found: boolean
  path: string
}

export interface PortRange {
  start: number
  end: number
}

export interface PreflightProbes {
  now(): number
  freeMemoryBytes(): number
  platformUrl(platformId: string): string | undefined
  chrome(): Promise<PreflightChromeState>
  /** Rangos de puertos que Windows tiene apartados (Hyper-V, WSL, Docker...). */
  reservedPortRanges(): Promise<PortRange[]>
  /** Falla si la cuenta no existe en el registro. */
  masterSource(sourceId: string): Promise<PreflightSource>
  port(source: PreflightSource): Promise<PreflightPortState>
  profile(source: PreflightSource): Promise<PreflightProfileState>
  /** PID de ventanas de Chrome que usan esa carpeta de perfil. */
  chromeProcessesUsingProfile(profilePath: string): Promise<number[]>
  extension(query: PreflightExtensionQuery): Promise<PreflightExtensionState>
  /** Eventos del más reciente al más antiguo. */
  launchHistory(instanceId: string, limit: number): Promise<PreflightLaunchEvent[]>
  /** Opcional: ids de cuentas con un lanzamiento en curso ahora mismo. */
  sourcesBeingLaunched?(): Promise<string[]>
  /**
   * Opcional: conectividad antes de abrir nada (servidor MCP local y páginas de las plataformas).
   * Si el sensor no existe, la revisión de red simplemente no se hace.
   */
  network?(query: PreflightNetworkQuery): Promise<PreflightNetworkState>
}

/** Resultado de comprobar si se puede llegar a un destino concreto. */
export interface PreflightReachability {
  /** reachable: respondió · unreachable: no se pudo llegar · unknown: no se pudo comprobar con fiabilidad. */
  state: 'reachable' | 'unreachable' | 'unknown'
  latencyMs?: number
  /** Motivo técnico breve. Nunca debe incluir rutas, parámetros ni credenciales. */
  detail?: string
}

export interface PreflightNetworkQuery {
  /** Páginas de plataforma que se abrirían. Solo importa su origen (esquema + dominio). */
  platformUrls: string[]
}

export interface PreflightNetworkState {
  /** Servidor MCP local (127.0.0.1) al que se conectará la extensión. */
  mcpServer: PreflightReachability
  /** Una entrada por origen de plataforma consultado. */
  platforms: Array<PreflightReachability & { origin: string }>
}

export interface PreflightOptions {
  /** Tiempo máximo por sensor antes de darlo por «no comprobado». Por defecto 12 s. */
  probeTimeoutMs?: number
}

// ─── Constantes ──────────────────────────────────────────────────────────────

const DEFAULT_PROBE_TIMEOUT_MS = 12_000
/** Cuántas cuentas se revisan a la vez (cada una puede lanzar consultas al sistema). */
export const PREFLIGHT_SOURCE_CONCURRENCY = 4
const HISTORY_LOOKBACK = 5
const IN_PROGRESS_STATUSES = new Set(['starting', 'preparing', 'restarting'])
const IN_PROGRESS_FRESH_MS = 3 * 60_000
const GIB = 1024 ** 3
const LEVEL_RANK: Record<PreflightLevel, number> = { error: 0, warning: 1, ok: 2 }

// ─── Ayudas puras (exportadas para las pruebas y para los sensores reales) ───

/** Lee la salida de `netsh int ipv4 show excludedportrange protocol=tcp` (inglés o español). */
export function parseExcludedPortRanges(output: string): PortRange[] {
  const ranges: PortRange[] = []
  for (const line of output.split(/\r?\n/)) {
    const match = line.match(/^\s*(\d{1,5})\s+(\d{1,5})\s*\*?\s*$/)
    if (!match) continue
    const start = Number(match[1])
    const end = Number(match[2])
    if (start >= 1 && end >= start && end <= 65535) ranges.push({ start, end })
  }
  return ranges
}

export function findReservedPortRange(port: number, ranges: readonly PortRange[]): PortRange | null {
  return ranges.find(range => port >= range.start && port <= range.end) ?? null
}

/**
 * `findActiveMasterPort` (SessionBroker) lanza dos tipos de error: el puerto lo sirve un Chrome con
 * OTRO perfil (choque seguro) o no se pudo comprobar de quién es (duda).
 */
export function classifyMasterPortError(message: string): 'conflict' | 'unverified' {
  return message.includes('does not use the registered profile') ? 'conflict' : 'unverified'
}

export function formatAgo(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000))
  if (seconds < 45) return 'hace unos segundos'
  const minutes = Math.round(seconds / 60)
  if (minutes < 60) return `hace ${minutes} min`
  const hours = Math.round(minutes / 60)
  if (hours < 24) return `hace ${hours} h`
  const days = Math.round(hours / 24)
  return days === 1 ? 'hace 1 día' : `hace ${days} días`
}

// ─── Utilidades internas ─────────────────────────────────────────────────────

type Guarded<T> = { ok: true; value: T } | { ok: false; reason: string }

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function shorten(text: string, max = 240): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat
}

function formatGiB(bytes: number): string {
  return (bytes / GIB).toFixed(1).replace('.', ',')
}

function safeNow(probes: PreflightProbes): number {
  try {
    const value = probes.now()
    return Number.isFinite(value) ? value : Date.now()
  } catch {
    return Date.now()
  }
}

/** Ejecuta un sensor con tiempo máximo; nunca lanza ni se queda colgado. */
function guarded<T>(run: () => Promise<T>, timeoutMs: number): Promise<Guarded<T>> {
  return new Promise<Guarded<T>>(resolve => {
    let done = false
    const timer = setTimeout(() => {
      settle({ ok: false, reason: `la comprobación tardó más de ${Math.max(1, Math.round(timeoutMs / 1000))} s` })
    }, timeoutMs)
    function settle(result: Guarded<T>): void {
      if (done) return
      done = true
      clearTimeout(timer)
      resolve(result)
    }
    try {
      run().then(
        value => settle({ ok: true, value }),
        error => settle({ ok: false, reason: errorMessage(error) }),
      )
    } catch (error) {
      settle({ ok: false, reason: errorMessage(error) })
    }
  })
}

/** Como Promise.all sobre una lista, pero con un máximo de tareas a la vez. */
function mapLimit<T, R>(items: readonly T[], limit: number, work: (item: T) => Promise<R>): Promise<R[]> {
  return new Promise<R[]>((resolve, reject) => {
    const results: R[] = new Array<R>(items.length)
    if (items.length === 0) {
      resolve(results)
      return
    }
    let cursor = 0
    let finished = 0
    const next = (): void => {
      if (cursor >= items.length) return
      const index = cursor
      cursor += 1
      work(items[index] as T).then(value => {
        results[index] = value
        finished += 1
        if (finished === items.length) resolve(results)
        else next()
      }, reject)
    }
    for (let started = 0; started < Math.min(limit, items.length); started += 1) next()
  })
}

function normalizeIds(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const seen = new Set<string>()
  for (const item of value) {
    if (typeof item === 'string' && item.trim()) seen.add(item.trim())
  }
  return [...seen]
}

function makeCheck(
  level: PreflightLevel,
  id: string,
  subject: string,
  title: string,
  detail: string,
  extra: { action?: string; technical?: string } = {},
): PreflightCheck {
  const check: PreflightCheck = { id, subject, level, title, detail }
  if (extra.action) check.action = extra.action
  if (extra.technical) check.technical = shorten(extra.technical)
  return check
}

function couldNotCheck(id: string, subject: string, what: string, reason: string): PreflightCheck {
  return makeCheck(
    'warning',
    id,
    subject,
    `No pude comprobar ${what}`,
    'La revisión no terminó, así que no sé si hay un problema aquí. El lanzamiento no se bloquea por esto.',
    { technical: reason },
  )
}

// ─── Revisiones sueltas ──────────────────────────────────────────────────────

function chromeCheck(chrome: Guarded<PreflightChromeState>): PreflightCheck {
  const id = 'general.chrome'
  if (!chrome.ok) return couldNotCheck(id, 'general', 'si Google Chrome está instalado', chrome.reason)
  if (chrome.value.found) {
    return makeCheck('ok', id, 'general', 'Google Chrome encontrado', 'Es el programa que abre cada ventana de cuenta.', {
      technical: chrome.value.path,
    })
  }
  return makeCheck(
    'error',
    id,
    'general',
    'No encuentro Google Chrome',
    'Sin Chrome no se puede abrir ninguna ventana, así que el lanzamiento no puede funcionar.',
    {
      action: 'Instala Google Chrome o indica su ubicación en la variable CHROME_PATH.',
      technical: `Última ruta probada: ${chrome.value.path}`,
    },
  )
}

function memoryCheck(probes: PreflightProbes, newChromeCount: number): PreflightCheck {
  const id = 'general.memory'
  if (newChromeCount <= 0) {
    return makeCheck('ok', id, 'general', 'No se abrirá ninguna ventana nueva', 'No hace falta memoria extra para este lanzamiento.')
  }
  try {
    const free = probes.freeMemoryBytes()
    const assessment = assessLaunchMemory(free, newChromeCount)
    const windows = newChromeCount === 1 ? '1 ventana' : `${newChromeCount} ventanas`
    const numbers =
      `Se necesitan unos ${formatGiB(assessment.requiredFreeBytes)} GB libres ` +
      `(cada ventana de Chrome ocupa cerca de ${formatGiB(APPROX_PROCESS_MEMORY_BYTES)} GB y se deja ` +
      `${formatGiB(MIN_FREE_MEMORY_RESERVE_BYTES)} GB de reserva) y ahora hay ${formatGiB(free)} GB.`
    if (assessment.lowMemory) {
      return makeCheck(
        'warning',
        id,
        'general',
        `Memoria justa para abrir ${windows}`,
        `${numbers} Con tan poca memoria el equipo puede ponerse lento o Chrome cerrarse solo.`,
        { action: 'Cierra programas que no uses o abre menos cuentas a la vez.' },
      )
    }
    return makeCheck('ok', id, 'general', 'Memoria suficiente', numbers)
  } catch (error) {
    return couldNotCheck(id, 'general', 'la memoria disponible', errorMessage(error))
  }
}

function portCheck(source: PreflightSource, port: Guarded<PreflightPortState>): PreflightCheck {
  const id = 'master.port'
  const number = source.debugPort
  if (!port.ok) return couldNotCheck(id, source.id, `el puerto ${number}`, port.reason)
  const state = port.value
  switch (state.state) {
    case 'free':
      return makeCheck('ok', id, source.id, `Puerto ${number} libre`, 'Nadie lo está usando: Chrome podrá abrir esta cuenta sin choques.')
    case 'reusable':
      return makeCheck(
        'ok',
        id,
        source.id,
        'La cuenta ya está abierta',
        `Ya hay una ventana de Chrome con el perfil correcto en el puerto ${number}. Se reutilizará en lugar de abrir otra.`,
      )
    case 'conflict':
      return makeCheck(
        'error',
        id,
        source.id,
        `El puerto ${number} está ocupado`,
        'Hay otra ventana de Chrome (con un perfil distinto) u otro programa usando el puerto que esta cuenta necesita. Mientras siga así, la cuenta no se podrá abrir.',
        {
          action: `Cierra esa ventana de Chrome y vuelve a intentarlo; si no es Chrome, cierra el programa que usa el puerto ${number}.`,
          technical: state.message,
        },
      )
    case 'unverified':
      return makeCheck(
        'warning',
        id,
        source.id,
        `No pude confirmar quién usa el puerto ${number}`,
        'El puerto responde, pero no logré comprobar a qué perfil pertenece. Si es de otra ventana, el lanzamiento fallará.',
        {
          action: 'Si el lanzamiento falla, cierra las ventanas de Chrome de esta cuenta y reintenta.',
          technical: state.message,
        },
      )
    default:
      return couldNotCheck(id, source.id, `el puerto ${number}`, 'respuesta inesperada del sensor')
  }
}

function reservedPortCheck(source: PreflightSource, range: PortRange): PreflightCheck {
  return makeCheck(
    'error',
    'master.port-reserved',
    source.id,
    `Windows reservó el puerto ${source.debugPort}`,
    `Windows apartó los puertos ${range.start}–${range.end} para otros usos (por ejemplo Hyper-V, WSL o Docker). Chrome no podrá usar este puerto y el lanzamiento fallará.`,
    { action: 'Cambia el puerto de esta cuenta a uno fuera de ese rango (pídeselo a Claude).' },
  )
}

function profileInUseCheck(source: PreflightSource, users: Guarded<number[]>): PreflightCheck {
  const id = 'master.profile-in-use'
  if (!users.ok) return couldNotCheck(id, source.id, 'si otra ventana usa el perfil', users.reason)
  const pids = Array.isArray(users.value) ? users.value : []
  if (pids.length === 0) {
    return makeCheck('ok', id, source.id, 'Ninguna otra ventana usa el perfil', 'Chrome podrá abrirlo sin conflictos.')
  }
  const who = pids.length === 1
    ? `Una ventana de Chrome (proceso ${pids[0]})`
    : `Varias ventanas de Chrome (procesos ${pids.join(', ')})`
  return makeCheck(
    'error',
    id,
    source.id,
    'El perfil de esta cuenta ya está en uso',
    `${who} tiene abierto el perfil de esta cuenta sin el puerto de control ${source.debugPort}. ` +
      'Si se lanza ahora, Chrome se uniría a esa ventana y el puerto nunca se abriría: el lanzamiento fallaría tras unos 20 segundos.',
    {
      action: 'Cierra por completo esas ventanas de Chrome (si no se ven, termínalas desde el Administrador de tareas) y vuelve a lanzar.',
      technical: `PID: ${pids.join(', ')}`,
    },
  )
}

function profileCheck(source: PreflightSource, profile: Guarded<PreflightProfileState>): PreflightCheck {
  const id = 'master.profile'
  if (!profile.ok) return couldNotCheck(id, source.id, 'la carpeta del perfil', profile.reason)
  const state = profile.value
  if (!state.exists) {
    return makeCheck(
      'warning',
      id,
      source.id,
      'La cuenta todavía no tiene perfil',
      `Es la primera vez que se abre: Chrome creará un perfil vacío y tendrás que iniciar sesión a mano en ${source.platformId}.`,
      { action: 'Cuando la ventana se abra, inicia sesión y espera a que cargue la página.', technical: state.path },
    )
  }
  if (!state.hasSavedData) {
    return makeCheck(
      'warning',
      id,
      source.id,
      'El perfil de la cuenta está vacío',
      `La carpeta existe pero no tiene datos de uso: lo más probable es que haya que iniciar sesión a mano en ${source.platformId}.`,
      { action: 'Cuando la ventana se abra, inicia sesión y espera a que cargue la página.', technical: state.path },
    )
  }
  return makeCheck(
    'ok',
    id,
    source.id,
    'Perfil con datos guardados',
    'La cuenta ya se usó antes. No puedo saber si la sesión sigue iniciada hasta abrirla.',
    { technical: state.path },
  )
}

function extensionCheck(
  id: string,
  subject: string,
  platformId: string | undefined,
  extension: Guarded<PreflightExtensionState>,
  alreadyOpen: boolean,
): PreflightCheck {
  if (!extension.ok) return couldNotCheck(id, subject, 'la extensión SuperAssistant', extension.reason)
  const state = extension.value
  const platform = platformId ?? 'esta plataforma'
  // Con la ventana ya abierta puede que la extensión esté cargada: el fallo baja a aviso.
  const failLevel: PreflightLevel = alreadyOpen ? 'warning' : 'error'
  const openNote = alreadyOpen ? ' Si la ventana ya tiene la extensión cargada, no pasa nada.' : ''
  switch (state.state) {
    case 'ready':
      return makeCheck('ok', id, subject, 'Extensión SuperAssistant lista', state.label)
    case 'missing':
      return makeCheck(
        failLevel,
        id,
        subject,
        'No hay extensión SuperAssistant para cargar',
        `${state.detail ?? 'No encuentro una versión compilada de la extensión.'} Sin ella el lanzamiento terminaría en error.${openNote}`,
        { action: 'Compila la extensión (pídeselo a Claude) o fija una versión congelada para esta cuenta.' },
      )
    case 'unsupported':
      return makeCheck(
        failLevel,
        id,
        subject,
        `La extensión no incluye soporte para ${platform}`,
        `${state.detail ?? `La versión de la extensión que se cargaría no trae la parte necesaria para ${platform}.`} El lanzamiento terminaría en error.${openNote}`,
        { action: 'Recompila la extensión o elige otra versión congelada para esta cuenta.' },
      )
    case 'unknown':
      return makeCheck(
        'warning',
        id,
        subject,
        'No pude confirmar la extensión SuperAssistant',
        state.detail ?? 'No logré verificar qué versión de la extensión se cargará.',
        { technical: state.label },
      )
    default:
      return couldNotCheck(id, subject, 'la extensión SuperAssistant', 'respuesta inesperada del sensor')
  }
}

function historyCheck(source: PreflightSource, history: Guarded<PreflightLaunchEvent[]>, now: number): PreflightCheck | null {
  const id = 'master.history'
  if (!history.ok) return couldNotCheck(id, source.id, 'el historial de lanzamientos', history.reason)
  const events = Array.isArray(history.value) ? history.value : []
  const last = events[0]
  if (!last) return null
  const ago = formatAgo(now - last.timestamp)
  if (last.status === 'ready') {
    return makeCheck('ok', id, source.id, 'El último lanzamiento salió bien', `Quedó registrado ${ago}.`)
  }
  if (last.status === 'stopped') {
    return makeCheck('ok', id, source.id, 'La instancia se detuvo la última vez', `Quedó registrado ${ago}.`)
  }
  if (last.status === 'failed') {
    let streak = 0
    for (const event of events) {
      if (event.status !== 'failed') break
      streak += 1
    }
    return makeCheck(
      'warning',
      id,
      source.id,
      streak >= 2 ? `Los últimos ${streak} lanzamientos fallaron` : 'El último lanzamiento falló',
      `El más reciente quedó registrado ${ago}. Puede que el problema ya esté resuelto: las demás revisiones muestran cómo está todo ahora.`,
      {
        action: 'Si las demás revisiones salen bien, intenta lanzar; si vuelve a fallar, el motivo quedará en el historial.',
        technical: last.detail,
      },
    )
  }
  if (last.status === 'unknown') {
    return makeCheck(
      'warning',
      id,
      source.id,
      'El último lanzamiento no se pudo confirmar',
      `Quedó registrado ${ago} sin confirmación de que terminara bien.`,
      { action: 'Revisa si ya hay una ventana abierta de esta cuenta antes de lanzar de nuevo.', technical: last.detail },
    )
  }
  if (IN_PROGRESS_STATUSES.has(last.status)) {
    if (now - last.timestamp < IN_PROGRESS_FRESH_MS) {
      return makeCheck(
        'warning',
        id,
        source.id,
        'Ya hay un lanzamiento en curso',
        `Se inició ${ago} y todavía no terminó. Si lanzas otra vez ahora, puede chocar con ese.`,
        { action: 'Espera a que termine o revisa su estado en el historial.', technical: last.detail },
      )
    }
    return makeCheck(
      'warning',
      id,
      source.id,
      'Un lanzamiento anterior quedó a medias',
      `Se inició ${ago} y nunca se confirmó que terminara (puede que Chrome se abriera igual, o que algo se cortara).`,
      { action: 'Revisa si ya hay una ventana abierta de esta cuenta antes de lanzar de nuevo.', technical: last.detail },
    )
  }
  return null
}

// ─── Revisión de una cuenta Master ───────────────────────────────────────────

interface RunEnv {
  probes: PreflightProbes
  timeoutMs: number
  prepareSuperAssistant: boolean
  reservedRanges: PortRange[]
  now: number
}

interface SourceOutcome {
  summary: PreflightSourceSummary
  checks: PreflightCheck[]
  /** Solo uso interno (no sale en el informe): plataforma de la cuenta, para la revisión de red. */
  platformId?: string
}

function verdictOf(checks: readonly PreflightCheck[]): PreflightVerdict {
  if (checks.some(check => check.level === 'error')) return 'blocked'
  if (checks.some(check => check.level === 'warning')) return 'caution'
  return 'ready'
}

async function checkMasterSource(sourceId: string, env: RunEnv): Promise<SourceOutcome> {
  const { probes, timeoutMs } = env
  const found = await guarded(() => probes.masterSource(sourceId), timeoutMs)
  if (!found.ok) {
    return {
      summary: { id: sourceId, name: sourceId, verdict: 'blocked', willOpenNewChrome: false },
      checks: [
        makeCheck(
          'error',
          'master.registered',
          sourceId,
          `No encuentro la cuenta «${sourceId}»`,
          'La cuenta no aparece en el registro de cuentas Master, así que no tiene perfil ni puerto asignados.',
          { action: 'Elige otra cuenta de la lista o créala de nuevo desde el Workspace.', technical: found.reason },
        ),
      ],
    }
  }
  const source = found.value
  const beingLaunched = probes.sourcesBeingLaunched?.bind(probes)
  const [port, profile, extension, history, launching] = await Promise.all([
    guarded(() => probes.port(source), timeoutMs),
    guarded(() => probes.profile(source), timeoutMs),
    env.prepareSuperAssistant
      ? guarded(() => probes.extension({ extensionVersion: source.extensionVersion, platformId: source.platformId }), timeoutMs)
      : Promise.resolve(null),
    guarded(() => probes.launchHistory(`master-session:${source.id}`, HISTORY_LOOKBACK), timeoutMs),
    beingLaunched ? guarded(() => beingLaunched(), timeoutMs) : Promise.resolve(null),
  ])

  const checks: PreflightCheck[] = []

  let platformUrl: string | undefined
  try {
    platformUrl = probes.platformUrl(source.platformId)
  } catch {
    platformUrl = undefined
  }
  checks.push(
    platformUrl
      ? makeCheck('ok', 'master.platform', source.id, `Plataforma «${source.platformId}» reconocida`, `La cuenta abrirá ${platformUrl}.`)
      : makeCheck(
        'error',
        'master.platform',
        source.id,
        `Plataforma «${source.platformId}» no soportada`,
        'El lanzamiento no sabe a qué página ir con esta cuenta, así que terminaría en error.',
        { action: 'Corrige la plataforma de la cuenta en el Workspace.' },
      ),
  )

  checks.push(portCheck(source, port))
  const portState = port.ok ? port.value.state : null
  const willOpenNewChrome = portState === null || portState === 'free'

  if (portState === 'free') {
    const reserved = findReservedPortRange(source.debugPort, env.reservedRanges)
    if (reserved) checks.push(reservedPortCheck(source, reserved))
  }

  // Un Chrome ya abierto con este perfil pero SIN el puerto de control haría que el lanzamiento
  // se una a esa ventana y el puerto jamás se abra. Solo importa si el puerto está libre.
  if (portState === 'free' && profile.ok && profile.value.exists) {
    const profilePath = profile.value.path
    const users = await guarded(() => probes.chromeProcessesUsingProfile(profilePath), timeoutMs)
    checks.push(profileInUseCheck(source, users))
  }

  checks.push(profileCheck(source, profile))

  if (extension) {
    checks.push(extensionCheck('master.extension', source.id, source.platformId, extension, portState === 'reusable'))
  }

  const historyItem = historyCheck(source, history, env.now)
  if (historyItem) checks.push(historyItem)

  if (launching?.ok && Array.isArray(launching.value) && launching.value.includes(source.id)) {
    checks.push(
      makeCheck(
        'warning',
        'master.launch-running',
        source.id,
        'Ya se está lanzando esta cuenta',
        'Hay un lanzamiento de esta misma cuenta en marcha ahora mismo. Lanzar otra vez puede chocar con ese.',
        { action: 'Espera a que termine antes de volver a lanzar.' },
      ),
    )
  }

  return {
    summary: { id: source.id, name: source.name, verdict: verdictOf(checks), willOpenNewChrome },
    checks,
    platformId: source.platformId,
  }
}

/** Un fallo inesperado en una cuenta no debe tumbar la revisión de las demás. */
async function checkMasterSourceSafely(sourceId: string, env: RunEnv): Promise<SourceOutcome> {
  try {
    return await checkMasterSource(sourceId, env)
  } catch (error) {
    return {
      summary: { id: sourceId, name: sourceId, verdict: 'caution', willOpenNewChrome: true },
      checks: [
        makeCheck(
          'warning',
          'master.internal',
          sourceId,
          `No pude revisar la cuenta «${sourceId}» por completo`,
          'Una de las revisiones falló por dentro. No es un problema de la cuenta y el lanzamiento no se bloquea por esto.',
          { technical: errorMessage(error) },
        ),
      ],
    }
  }
}

// ─── Motor ───────────────────────────────────────────────────────────────────

// ─── Revisión de red (opcional: solo si existe el sensor `network`) ──────────

/** Por encima de este tiempo de respuesta, la plataforma se considera lenta. */
const SLOW_PLATFORM_MS = 3_000

/** Solo esquema + dominio: nunca rutas, parámetros ni credenciales. */
export function originOfUrl(url: string | undefined): string | null {
  if (!url) return null
  try {
    const parsed = new URL(url)
    return parsed.protocol === 'https:' || parsed.protocol === 'http:' ? parsed.origin : null
  } catch {
    return null
  }
}

export function uniqueOrigins(urls: readonly (string | undefined)[]): string[] {
  const seen = new Set<string>()
  for (const url of urls) {
    const origin = originOfUrl(url)
    if (origin) seen.add(origin)
  }
  return [...seen]
}

function hostOfOrigin(origin: string): string {
  try {
    return new URL(origin).host
  } catch {
    return origin
  }
}

function reachabilityTechnical(item: PreflightReachability): string {
  const parts: string[] = [item.state]
  if (typeof item.latencyMs === 'number' && Number.isFinite(item.latencyMs)) parts.push(`${Math.round(item.latencyMs)} ms`)
  if (item.detail) parts.push(item.detail)
  return parts.join(' · ')
}

function mcpServerCheck(item: PreflightReachability): PreflightCheck {
  const id = 'general.network.mcp'
  switch (item?.state) {
    case 'reachable':
      return makeCheck('ok', id, 'general', 'El servidor MCP local responde', 'La extensión podrá conectarse para ejecutar herramientas.', {
        technical: reachabilityTechnical(item),
      })
    case 'unreachable':
      return makeCheck(
        'warning',
        id,
        'general',
        'El servidor MCP local no responde',
        'La extensión SuperAssistant se conecta a este servidor para ejecutar herramientas. Si no responde, la ventana se abrirá pero no podrá usar las herramientas MCP.',
        { action: 'Comprueba que openMCP siga en marcha y vuelve a revisar.', technical: reachabilityTechnical(item) },
      )
    default:
      return couldNotCheck(id, 'general', 'el servidor MCP local', item?.detail ?? 'sin respuesta fiable del sensor')
  }
}

function platformReachabilityCheck(item: PreflightReachability & { origin: string }): PreflightCheck {
  const id = 'general.network.platform'
  const host = hostOfOrigin(String(item?.origin ?? ''))
  switch (item?.state) {
    case 'reachable': {
      const slow = typeof item.latencyMs === 'number' && item.latencyMs > SLOW_PLATFORM_MS
      if (slow) {
        return makeCheck(
          'warning',
          id,
          'general',
          `Conexión lenta con ${host}`,
          `La plataforma respondió, pero tardó más de ${Math.round(SLOW_PLATFORM_MS / 1000)} s. La página puede cargar muy despacio o la sesión tardar en estar lista.`,
          { action: 'Si la ventana no carga, revisa tu conexión (Wi-Fi, VPN o proxy).', technical: reachabilityTechnical(item) },
        )
      }
      return makeCheck('ok', id, 'general', `${host} responde`, 'Desde este equipo se puede llegar a la plataforma.', {
        technical: reachabilityTechnical(item),
      })
    }
    case 'unreachable':
      return makeCheck(
        'warning',
        id,
        'general',
        `No llego a ${host}`,
        'Desde este equipo no se pudo conectar con la plataforma. La ventana se abrirá, pero es probable que la página no cargue. No lo doy por error seguro: una VPN o un proxy pueden bloquear esta comprobación.',
        { action: 'Revisa tu conexión a Internet, la VPN o el proxy y vuelve a revisar.', technical: reachabilityTechnical(item) },
      )
    default:
      return couldNotCheck(id, 'general', `la conexión con ${host}`, item?.detail ?? 'sin respuesta fiable del sensor')
  }
}

/** Convierte la respuesta del sensor de red en revisiones. Nunca lanza. */
export function networkChecks(network: Guarded<PreflightNetworkState>): PreflightCheck[] {
  if (!network.ok) {
    return [couldNotCheck('general.network', 'general', 'la conexión a Internet y al servidor MCP local', network.reason)]
  }
  const state = network.value
  const checks: PreflightCheck[] = [mcpServerCheck(state?.mcpServer)]
  const platforms = Array.isArray(state?.platforms) ? state.platforms : []
  for (const item of platforms) checks.push(platformReachabilityCheck(item))
  return checks
}

function scopeNote(text: string): PreflightCheck {
  return makeCheck('ok', 'general.scope', 'general', 'Alcance de esta revisión', text)
}

function positiveInteger(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : null
}

interface Collected {
  checks: PreflightCheck[]
  sources: PreflightSourceSummary[]
}

async function collectChecks(
  request: LaunchPreflightRequest,
  probes: PreflightProbes,
  options: PreflightOptions,
): Promise<Collected> {
  const timeoutMs = options.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS
  const prepareSuperAssistant = request.prepareSuperAssistant !== false
  const checks: PreflightCheck[] = []
  const sources: PreflightSourceSummary[] = []
  let newChromeCount = 0
  let memoryApplies = false
  /** Plataformas que abriría este lanzamiento (para la revisión de red opcional). */
  const platformIds: string[] = []

  const usesChrome = request.target === 'master' || request.target === 'relay' || request.target === 'profile-master'
  const [chrome, ranges] = await Promise.all([
    usesChrome ? guarded(() => probes.chrome(), timeoutMs) : Promise.resolve(null),
    request.target === 'master' ? guarded(() => probes.reservedPortRanges(), timeoutMs) : Promise.resolve(null),
  ])
  if (chrome) checks.push(chromeCheck(chrome))

  if (request.target === 'master') {
    const ids = normalizeIds(request.masterSessionSourceIds)
    if (ids.length === 0) {
      checks.push(
        makeCheck(
          'error',
          'general.selection',
          'general',
          'No elegiste ninguna cuenta',
          'Para revisar un lanzamiento Master hace falta marcar al menos una cuenta.',
          { action: 'Marca la cuenta que quieres abrir y vuelve a revisar.' },
        ),
      )
    } else {
      const env: RunEnv = {
        probes,
        timeoutMs,
        prepareSuperAssistant,
        // Si el sensor de puertos reservados falla se ignora: es una ayuda extra, no una garantía.
        reservedRanges: ranges?.ok && Array.isArray(ranges.value) ? ranges.value : [],
        now: safeNow(probes),
      }
      const outcomes = await mapLimit(ids, PREFLIGHT_SOURCE_CONCURRENCY, id => checkMasterSourceSafely(id, env))
      for (const outcome of outcomes) {
        checks.push(...outcome.checks)
        sources.push(outcome.summary)
        if (outcome.platformId) platformIds.push(outcome.platformId)
      }
      newChromeCount = sources.filter(item => item.willOpenNewChrome).length
      memoryApplies = true
    }
  } else if (request.target === 'relay') {
    newChromeCount = positiveInteger(request.instanceCount) ?? 1
    memoryApplies = true
    if (typeof request.platformId === 'string' && request.platformId.trim()) platformIds.push(request.platformId.trim())
    if (prepareSuperAssistant) {
      const extension = await guarded(() => probes.extension({ platformId: request.platformId }), timeoutMs)
      checks.push(extensionCheck('relay.extension', 'general', request.platformId, extension, false))
    }
    checks.push(scopeNote('Para los Relay reviso Chrome, memoria y la extensión. Las revisiones por cuenta (puerto, perfil, historial) no aplican a este tipo.'))
  } else if (request.target === 'profile-master') {
    newChromeCount = 1
    memoryApplies = true
    checks.push(scopeNote('Para el Perfil Maestro de navegador solo reviso Chrome y la memoria.'))
  } else {
    checks.push(scopeNote('Todavía no reviso este tipo de lanzamiento: solo las cuentas Master y los Relay.'))
  }

  if (memoryApplies && typeof probes.network === 'function') {
    const runNetwork = probes.network.bind(probes)
    const platformUrls = uniqueOrigins(
      platformIds.map(id => {
        try {
          return probes.platformUrl(id)
        } catch {
          return undefined
        }
      }),
    )
    const network = await guarded(() => runNetwork({ platformUrls }), timeoutMs)
    checks.push(...networkChecks(network))
  }

  if (memoryApplies) checks.push(memoryCheck(probes, newChromeCount))
  return { checks, sources }
}

function summarize(
  verdict: PreflightVerdict,
  counts: Record<PreflightLevel, number>,
  target: PreflightTarget,
  sourceCount: number,
): string {
  const warnings = counts.warning === 1 ? '1 aviso' : `${counts.warning} avisos`
  if (verdict === 'blocked') {
    const problems = counts.error === 1 ? 'Hay 1 problema' : `Hay ${counts.error} problemas`
    return `${problems} que conviene arreglar antes de lanzar.${counts.warning > 0 ? ` Además hay ${warnings}.` : ''}`
  }
  if (verdict === 'caution') return `Se puede lanzar, pero hay ${warnings} para revisar.`
  if (target === 'master') {
    return sourceCount === 1 ? 'Todo listo para abrir la cuenta.' : `Todo listo para abrir ${sourceCount} cuentas.`
  }
  return 'Todo listo para lanzar.'
}

function buildReport(
  target: PreflightTarget,
  collected: Collected,
  startedAt: number,
  finishedAt: number,
): LaunchPreflightReport {
  const ordered = collected.checks
    .map((check, index) => ({ check, index }))
    .sort((a, b) => LEVEL_RANK[a.check.level] - LEVEL_RANK[b.check.level] || a.index - b.index)
    .map(item => item.check)
  const counts: Record<PreflightLevel, number> = { ok: 0, warning: 0, error: 0 }
  for (const check of ordered) counts[check.level] += 1
  const verdict = verdictOf(ordered)
  return {
    generatedAt: startedAt,
    durationMs: Math.max(0, finishedAt - startedAt),
    target,
    verdict,
    summary: summarize(verdict, counts, target, collected.sources.length),
    counts,
    sources: collected.sources,
    checks: ordered,
  }
}

/**
 * Punto de entrada. Nunca lanza: lo peor que devuelve es un informe con un aviso general.
 */
export async function runLaunchPreflight(
  request: LaunchPreflightRequest,
  probes: PreflightProbes,
  options: PreflightOptions = {},
): Promise<LaunchPreflightReport> {
  const startedAt = safeNow(probes)
  let target: PreflightTarget = 'master'
  try {
    target = request.target
    const collected = await collectChecks(request, probes, options)
    return buildReport(target, collected, startedAt, safeNow(probes))
  } catch (error) {
    const internal = makeCheck(
      'warning',
      'general.internal',
      'general',
      'La verificación previa falló por dentro',
      'Algo inesperado impidió terminar las revisiones. No es un problema de tus cuentas y el lanzamiento no se bloquea por esto.',
      { technical: errorMessage(error) },
    )
    return buildReport(target, { checks: [internal], sources: [] }, startedAt, safeNow(probes))
  }
}

const VERDICT_LABEL: Record<PreflightVerdict, string> = {
  ready: 'LISTO',
  caution: 'CON AVISOS',
  blocked: 'CON PROBLEMAS',
}
const LEVEL_ICON: Record<PreflightLevel, string> = { ok: '✔', warning: '⚠', error: '✖' }

/** Versión en texto plano del informe (registros, consola, pruebas manuales). */
export function formatPreflightReport(report: LaunchPreflightReport): string {
  const lines = [`${VERDICT_LABEL[report.verdict]} · ${report.summary}`]
  for (const check of report.checks) {
    const owner = check.subject === 'general' ? '' : `[${check.subject}] `
    lines.push(`${LEVEL_ICON[check.level]} ${owner}${check.title}`)
    lines.push(`    ${check.detail}`)
    if (check.action) lines.push(`    → ${check.action}`)
  }
  return lines.join('\n')
}
