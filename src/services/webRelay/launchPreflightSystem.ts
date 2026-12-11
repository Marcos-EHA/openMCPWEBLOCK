/**
 * Sensores reales de la verificación previa de lanzamientos (proyecto «autodiagnósticos», fase A).
 *
 * launchPreflight.ts es el motor puro y no sabe nada del sistema; este archivo le entrega los datos
 * de verdad: Chrome, memoria, puertos, perfiles, la extensión SuperAssistant y el historial.
 *
 * Reglas, las mismas del motor:
 *  - SOLO LECTURA. No abre Chrome ni cambia nada del proyecto. Lo más que hace es ocupar un instante
 *    un puerto local para ver si está libre, y lo suelta enseguida. Excepción heredada que no es de
 *    este archivo: leer el registro de cuentas lo crea con su cuenta por defecto si aún no existe.
 *  - Cada sensor puede fallar o tardar: el motor lo corta por tiempo y lo convierte en un aviso.
 *  - Una sola consulta de procesos de Chrome por revisión, compartida por todas las cuentas.
 *
 * Varias comprobaciones copian a propósito lógica del lanzamiento real (marcadas con «Refleja»):
 * si el lanzamiento cambia, el sensor correspondiente debe cambiar con él.
 */
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import {
  workspaceInstanceLaunchHistoryStore,
  type WorkspaceInstanceLaunchEvent,
} from '../webUI/WorkspaceInstanceLaunchHistoryStore.js'
import { USEAI_COMPACT_EXTENSION_MARKER } from './ChromeCDP.js'
import {
  classifyMasterPortError,
  formatAgo,
  originOfUrl,
  parseExcludedPortRanges,
  runLaunchPreflight,
  type PreflightNetworkQuery,
  type PreflightNetworkState,
  type PreflightReachability,
  type LaunchPreflightReport,
  type LaunchPreflightRequest,
  type PortRange,
  type PreflightChromeState,
  type PreflightExtensionState,
  type PreflightOptions,
  type PreflightPortState,
  type PreflightProbes,
  type PreflightProfileState,
  type PreflightSource,
} from './launchPreflight.js'
import {
  SA_VERSION_DEFAULT,
  getSAExtensionCatalogRoot,
  getSAExtensionVersion,
  manifestSupportsArenaDirectChat,
} from './SAExtensionCatalog.js'
import { getChromeProfileProcessIds } from './session/ChromeProfileRegistry.js'
import {
  getMasterSessionProfilePath,
  getMasterSessionSource,
  type MasterSessionSource,
} from './session/MasterSessionRegistry.js'
import { findActiveMasterPort, findChromePath } from './session/SessionBroker.js'
import { getMCPPort } from '../mcpServer/mcpPort.js'

const execFileAsync = promisify(execFile)
const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url))

/** Archivos cuya presencia indica que el perfil de Chrome ya se usó antes. */
const PROFILE_USAGE_MARKERS: readonly (readonly string[])[] = [
  ['Default', 'Preferences'],
  ['Default', 'Network', 'Cookies'],
  ['Default', 'Cookies'],
  ['Local State'],
]

/** Misma consulta que ChromeProfileRegistry.listChromeProcesses (privada): solo ventanas principales. */
const CHROME_PROCESS_QUERY = [
  `$ErrorActionPreference='Stop'`,
  `$p=Get-CimInstance Win32_Process -Filter "Name = 'chrome.exe'" | Where-Object { !$_.CommandLine -or $_.CommandLine -notmatch '--type=' } | Select-Object @{Name='processId';Expression={$_.ProcessId}}, @{Name='commandLine';Expression={$_.CommandLine}}`,
  `if ($null -eq $p) { '[]' } else { ConvertTo-Json -InputObject @($p) -Compress }`,
].join('; ')

export type LoopbackPortProbe = 'free' | 'in-use' | 'unknown'

export interface LaunchHistoryReader {
  list(instanceId: string, limit?: number): Promise<WorkspaceInstanceLaunchEvent[]>
}

export interface SystemPreflightOptions {
  /** Carpeta del proyecto. Por defecto, la carpeta de trabajo del proceso. */
  cwd?: string
  /** Historial de lanzamientos. Por defecto, el mismo que usa el Workspace. */
  historyStore?: LaunchHistoryReader
  /** Cuentas con un lanzamiento en curso ahora mismo (lo aporta la ruta del servidor). */
  sourcesBeingLaunched?: () => Promise<string[]>
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

// ─── Plataformas ─────────────────────────────────────────────────────────────

/**
 * Refleja SessionBroker.getWebPlatformUrl (privada). La función real manda cualquier otra
 * plataforma a ChatGPT sin avisar; aquí devuelve `undefined` para que el motor lo señale.
 */
export function platformPageUrl(platformId: string): string | undefined {
  switch (platformId) {
    case 'chatgpt':
      return 'https://chatgpt.com/'
    case 'claude':
      return 'https://claude.ai/'
    case 'zai':
      return 'https://chat.z.ai/'
    case 'chatx':
      return 'https://chatx.ai/es/gpt'
    case 'kimi':
      return 'https://www.kimi.ai/'
    case 'arena':
      return 'https://arena.ai/text/direct?model_a=max'
    case 'useai':
      return 'https://use.ai/es'
    default:
      return undefined
  }
}

// ─── Perfil ──────────────────────────────────────────────────────────────────

export function inspectProfileDirectory(profilePath: string): PreflightProfileState {
  const stat = fs.statSync(profilePath, { throwIfNoEntry: false })
  const exists = Boolean(stat?.isDirectory())
  const hasSavedData =
    exists && PROFILE_USAGE_MARKERS.some(parts => fs.existsSync(path.join(profilePath, ...parts)))
  return { path: profilePath, exists, hasSavedData }
}

// ─── Extensión SuperAssistant ────────────────────────────────────────────────

function readManifest(file: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(file, 'utf8'))
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

function contentScriptMatches(manifest: Record<string, unknown> | null): string[] {
  const scripts = manifest?.content_scripts
  if (!Array.isArray(scripts)) return []
  return scripts.flatMap(script =>
    script && typeof script === 'object' && Array.isArray((script as { matches?: unknown }).matches)
      ? (script as { matches: string[] }).matches
      : [],
  )
}

/** Refleja ChromeCDP.hasUseAICompactComposerSupport (privada). */
export function manifestSupportsUseAI(manifest: Record<string, unknown> | null): boolean {
  if (manifest?.version_name !== USEAI_COMPACT_EXTENSION_MARKER) return false
  return contentScriptMatches(manifest).includes('*://use.ai/*')
}

function describeManifest(manifest: Record<string, unknown> | null): string {
  const rawName = typeof manifest?.name === 'string' ? manifest.name.trim() : ''
  const name = rawName && !rawName.startsWith('__MSG_') ? rawName : 'SuperAssistant'
  const version = typeof manifest?.version === 'string' && manifest.version ? ` ${manifest.version}` : ''
  return `${name}${version}`
}

/** Una build sirve para la plataforma si trae su parte de la extensión (Arena y Use AI la exigen). */
export function judgeExtensionBuild(
  label: string,
  manifest: Record<string, unknown> | null,
  platformId: string | undefined,
): PreflightExtensionState {
  if (platformId === 'arena' && !manifestSupportsArenaDirectChat(manifest)) {
    return {
      state: 'unsupported',
      label,
      detail: 'Esta build de la extensión no incluye el script de Arena Direct Chat.',
    }
  }
  if (platformId === 'useai' && !manifestSupportsUseAI(manifest)) {
    return {
      state: 'unsupported',
      label,
      detail: 'Esta build de la extensión no incluye el compositor compacto actual de Use AI.',
    }
  }
  return { state: 'ready', label }
}

/**
 * Refleja la parte local de ChromeCDP.findSASourcePath (privada): variable OPENMCP_SA_PATH y las
 * carpetas de compilación del proyecto. No mira la copia instalada en el Chrome normal.
 */
export function resolveLocalSABuildDir(
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
  moduleDir: string = MODULE_DIR,
): string | null {
  const envPath = env.OPENMCP_SA_PATH
  if (envPath && fs.existsSync(path.join(envPath, 'manifest.json'))) return envPath
  const candidates = [
    path.join(cwd, 'chrome-extension', 'source', 'dist'),
    path.resolve(moduleDir, '..', '..', '..', 'chrome-extension', 'source', 'dist'),
    path.join(cwd, 'chrome-extension', 'dist'),
    path.resolve(moduleDir, '..', '..', '..', 'chrome-extension', 'dist'),
    path.join(cwd, '..', 'MCP-SuperAssistant', 'dist'),
    path.join(cwd, 'MCP-SuperAssistant', 'dist'),
    path.join(moduleDir, '..', '..', '..', '..', 'MCP-SuperAssistant', 'dist'),
  ]
  for (const candidate of candidates) {
    if (fs.existsSync(path.join(candidate, 'manifest.json'))) return candidate
  }
  return null
}

/** La build global: la que se carga cuando la cuenta no tiene una versión congelada fijada. */
export function describeGlobalSABuild(
  platformId: string | undefined,
  cwd: string,
  now: number,
  env: NodeJS.ProcessEnv = process.env,
  moduleDir: string = MODULE_DIR,
): PreflightExtensionState {
  const dir = resolveLocalSABuildDir(cwd, env, moduleDir)
  if (!dir) {
    return {
      state: 'unknown',
      label: 'sin build local',
      detail:
        'No encuentro una build local de SuperAssistant (carpeta chrome-extension/source/dist). ' +
        'Si no hay otra, el lanzamiento intentaría usar la copia instalada en tu Chrome normal; ' +
        'esa copia no la reviso para no tocar nada.',
    }
  }
  const manifestFile = path.join(dir, 'manifest.json')
  const manifest = readManifest(manifestFile)
  if (!manifest) {
    return { state: 'unknown', label: dir, detail: `No pude leer el manifest.json de la build local (${dir}).` }
  }
  const builtAt = fs.statSync(manifestFile, { throwIfNoEntry: false })?.mtimeMs
  const when = builtAt === undefined ? '' : `, compilada ${formatAgo(now - builtAt)}`
  const verdict = judgeExtensionBuild(`Build local «${describeManifest(manifest)}»${when}`, manifest, platformId)
  if (verdict.state !== 'unsupported') return verdict
  return {
    ...verdict,
    detail: `${verdict.detail ?? ''} Se arregla compilándola de nuevo (pnpm --dir chrome-extension/source base-build).`.trim(),
  }
}

/** Una versión congelada fijada a la cuenta: nunca se sustituye por otra (igual que el lanzamiento). */
export function describePinnedSABuild(
  versionId: string,
  platformId: string | undefined,
  now: number,
  catalogRoot?: string,
): PreflightExtensionState {
  const version = getSAExtensionVersion(versionId, catalogRoot)
  if (!version) {
    return {
      state: 'missing',
      label: versionId,
      detail:
        `La versión congelada «${versionId}» no existe o está incompleta en ` +
        `${path.resolve(catalogRoot ?? getSAExtensionCatalogRoot())}. No se usará otra en su lugar.`,
    }
  }
  const manifest = readManifest(path.join(version.dir, 'manifest.json'))
  const builtAt = version.sourceBuiltAt ? Date.parse(version.sourceBuiltAt) : Number.NaN
  const when = Number.isFinite(builtAt) ? `, compilada ${formatAgo(now - builtAt)}` : ''
  return judgeExtensionBuild(`Versión congelada «${version.label}»${when}`, manifest, platformId)
}

// ─── Chrome, puertos y procesos ──────────────────────────────────────────────

function findOnPath(names: readonly string[], env: NodeJS.ProcessEnv = process.env): string | null {
  const pathValue = env.PATH ?? env.Path ?? ''
  for (const rawDir of pathValue.split(path.delimiter)) {
    const dir = rawDir.replace(/^"|"$/g, '')
    if (!dir) continue
    for (const name of names) {
      const candidate = path.join(dir, name)
      if (fs.existsSync(candidate)) return candidate
    }
  }
  return null
}

/** Usa el mismo buscador que el lanzamiento (CHROME_PATH y las rutas habituales) y mira también el PATH. */
function locateChrome(): PreflightChromeState {
  const candidate = findChromePath()
  if (path.isAbsolute(candidate) && fs.existsSync(candidate)) return { found: true, path: candidate }
  const names = process.platform === 'win32' ? ['chrome.exe'] : ['google-chrome', 'chromium', 'chrome']
  const onPath = findOnPath(names)
  return onPath ? { found: true, path: onPath } : { found: false, path: candidate }
}

async function readReservedPortRanges(): Promise<PortRange[]> {
  if (process.platform !== 'win32') return []
  const { stdout } = await execFileAsync(
    'netsh',
    ['int', 'ipv4', 'show', 'excludedportrange', 'protocol=tcp'],
    { encoding: 'utf8', timeout: 6_000, windowsHide: true },
  )
  return parseExcludedPortRanges(stdout)
}

async function queryChromeProcesses(): Promise<unknown> {
  const { stdout } = await execFileAsync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', CHROME_PROCESS_QUERY],
    { encoding: 'utf8', timeout: 10_000, windowsHide: true, maxBuffer: 8 * 1024 * 1024 },
  )
  return JSON.parse(stdout.trim() || '[]') as unknown
}

/**
 * Intenta abrir el puerto en 127.0.0.1 solo un instante, para ver si otro programa ya lo usa.
 * Es la misma dirección que usa Chrome para su puerto de control. Si el puerto está libre se
 * suelta de inmediato; nunca deja un oyente abierto.
 */
export function probeLoopbackPort(port: number, timeoutMs = 2_000): Promise<LoopbackPortProbe> {
  return new Promise<LoopbackPortProbe>(resolve => {
    const server = net.createServer()
    server.unref()
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      try {
        server.close()
      } catch {
        // ya estaba cerrado
      }
      resolve('unknown')
    }, timeoutMs)
    server.once('error', (error: NodeJS.ErrnoException) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(error.code === 'EADDRINUSE' ? 'in-use' : 'unknown')
    })
    server.listen({ port, host: '127.0.0.1' }, () => {
      if (settled) {
        server.close()
        return
      }
      settled = true
      clearTimeout(timer)
      server.close(() => resolve('free'))
    })
  })
}

/**
 * Estado del puerto de control de una cuenta. Se apoya en findActiveMasterPort, la misma función
 * que decide en el lanzamiento real si se reutiliza una ventana o si hay un choque.
 */
async function masterPortState(source: PreflightSource): Promise<PreflightPortState> {
  let active: number | null
  try {
    active = await findActiveMasterPort(source.id)
  } catch (error) {
    const message = errorMessage(error)
    return { state: classifyMasterPortError(message), message }
  }
  if (active !== null) return { state: 'reusable' }
  // Nadie responde como Chrome en ese puerto. Puede que lo ocupe otro programa que no habla CDP.
  const occupancy = await confirmPortInUse(source.debugPort)
  if (!occupancy.inUse) return { state: 'free' }
  const who = occupancy.owner ? `: ${occupancy.owner}` : ''
  if (occupancy.firm) {
    // Un programa concreto tiene el puerto: el lanzamiento fallaría.
    return {
      state: 'conflict',
      message: `El puerto ${source.debugPort} (127.0.0.1) lo tiene otro programa${who}. No responde como Chrome con control remoto.`,
    }
  }
  // Ocupado en dos comprobaciones seguidas, pero sin un programa concreto detrás (restos de una conexión
  // que se cierra, o no se pudo averiguar): puede ser pasajero, así que solo es una duda y no un error.
  return {
    state: 'unverified',
    message: `El puerto ${source.debugPort} (127.0.0.1) parece ocupado${who || ', pero no encontré qué programa lo tiene'}. Puede ser pasajero.`,
  }
}

/** Una conexión con el puerto local indicado, tal como la ve `netstat -ano`. */
export interface NetstatOwner {
  state: string
  pid: number
}

/** Lee la salida de `netstat -ano -p tcp` y devuelve las conexiones cuyo puerto local es `port`. */
export function parseNetstatOwners(output: string, port: number): NetstatOwner[] {
  const owners: NetstatOwner[] = []
  for (const line of output.split(/\r?\n/)) {
    const match = line.match(/^\s*TCP\s+\S+:(\d+)\s+\S+\s+(\S+)\s+(\d+)\s*$/i)
    if (match && Number(match[1]) === port) owners.push({ state: match[2] as string, pid: Number(match[3]) })
  }
  return owners
}

async function processNameOf(pid: number): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], {
      encoding: 'utf8',
      timeout: 4_000,
      windowsHide: true,
    })
    return stdout.match(/^"([^"]+)"/m)?.[1]
  } catch {
    return undefined
  }
}

async function readNetstatOutput(): Promise<string> {
  if (process.platform !== 'win32') return ''
  const { stdout } = await execFileAsync('netstat', ['-ano', '-p', 'tcp'], {
    encoding: 'utf8',
    timeout: 5_000,
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
  })
  return stdout
}

/** Quién tiene un puerto, en una frase corta, y si es un programa concreto o solo restos de una conexión. */
export interface PortOwnerInfo {
  text: string
  /** true si algún proceso real (PID mayor que 0) tiene el puerto; false si solo quedan restos de conexiones cerradas. */
  firm: boolean
}

/** Quién tiene el puerto ahora mismo (solo Windows; `undefined` si no hay nadie o no se pudo averiguar). */
export async function describePortOwner(
  port: number,
  readNetstat: () => Promise<string> = readNetstatOutput,
  nameOf: (pid: number) => Promise<string | undefined> = processNameOf,
): Promise<PortOwnerInfo | undefined> {
  try {
    const owners = parseNetstatOwners(await readNetstat(), port)
    if (owners.length === 0) return undefined
    const parts: string[] = []
    for (const owner of owners.slice(0, 3)) {
      if (owner.pid <= 0) {
        parts.push(`${owner.state} (resto de una conexión que ya se cerró)`)
        continue
      }
      const name = await nameOf(owner.pid)
      parts.push(`${owner.state}, PID ${owner.pid}${name ? ` (${name})` : ''}`)
    }
    return { text: parts.join('; '), firm: owners.some(owner => owner.pid > 0) }
  } catch {
    return undefined
  }
}

export interface PortConflictDeps {
  probe(port: number): Promise<LoopbackPortProbe>
  describeOwner(port: number): Promise<PortOwnerInfo | undefined>
  wait(ms: number): Promise<void>
}

const DEFAULT_PORT_CONFLICT_DEPS: PortConflictDeps = {
  probe: port => probeLoopbackPort(port),
  describeOwner: port => describePortOwner(port),
  wait: ms => new Promise<void>(resolve => setTimeout(resolve, ms)),
}

export interface PortOccupancy {
  inUse: boolean
  /** Quién lo tiene, si se averiguó. */
  owner?: string
  /** true solo si hay un programa concreto detrás; false si son restos de una conexión que se cierra o no se averiguó. */
  firm: boolean
}

/**
 * Un puerto solo se da por ocupado si lo está en DOS comprobaciones separadas por un instante: así un
 * uso pasajero no se convierte en un falso error. Si se confirma, se averigua quién lo tiene y si es
 * un programa concreto («firme») o solo restos de una conexión que se cierra.
 */
export async function confirmPortInUse(
  port: number,
  deps: PortConflictDeps = DEFAULT_PORT_CONFLICT_DEPS,
  recheckDelayMs = 300,
): Promise<PortOccupancy> {
  if ((await deps.probe(port)) !== 'in-use') return { inUse: false, firm: false }
  await deps.wait(recheckDelayMs)
  if ((await deps.probe(port)) !== 'in-use') return { inUse: false, firm: false }
  const info = await deps.describeOwner(port).catch(() => undefined)
  return info ? { inUse: true, owner: info.text, firm: info.firm } : { inUse: true, firm: false }
}

// ─── Red ─────────────────────────────────────────────────────────────────────

export interface NetworkProbeDeps {
  fetchImpl(url: string, init: RequestInit): Promise<Response>
  /** Puerto del servidor MCP local. Puede lanzar si MCP_PORT es inválido: se convierte en «no comprobado». */
  mcpPort(): number
  /** Tiempo máximo por destino. */
  timeoutMs: number
}

const DEFAULT_NETWORK_PROBE_TIMEOUT_MS = 5_000
/** Tope de destinos por revisión: nunca se lanzan decenas de peticiones. */
const MAX_NETWORK_ORIGINS = 8

const DEFAULT_NETWORK_PROBE_DEPS: NetworkProbeDeps = {
  fetchImpl: (url, init) => fetch(url, init),
  mcpPort: () => getMCPPort(),
  timeoutMs: DEFAULT_NETWORK_PROBE_TIMEOUT_MS,
}

/** Motivo breve y seguro: un código de error o una frase fija. Nunca la URL ni el mensaje original. */
function describeFetchFailure(error: unknown): string {
  const name = error instanceof Error ? error.name : ''
  if (name === 'AbortError' || name === 'TimeoutError') return 'tiempo de espera agotado'
  const direct = (error as { code?: unknown } | null)?.code
  const nested = (error as { cause?: { code?: unknown } } | null)?.cause?.code
  const code = typeof direct === 'string' ? direct : nested
  return typeof code === 'string' && /^[A-Z0-9_]{3,40}$/.test(code) ? code : 'fallo de red'
}

/** Pide la URL con tiempo máximo. Nunca lanza: devuelve el estado y el tiempo de respuesta. */
async function requestWithin(
  url: string,
  method: 'GET' | 'HEAD',
  deps: NetworkProbeDeps,
): Promise<{ status: number } | { failure: string }> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), deps.timeoutMs)
  try {
    const response = await deps.fetchImpl(url, { method, redirect: 'manual', signal: controller.signal })
    return { status: response.status }
  } catch (error) {
    return { failure: describeFetchFailure(error) }
  } finally {
    clearTimeout(timer)
  }
}

async function probeLocalMcpServer(deps: NetworkProbeDeps): Promise<PreflightReachability> {
  let port: number
  try {
    port = deps.mcpPort()
  } catch {
    return { state: 'unknown', detail: 'la variable MCP_PORT no es válida' }
  }
  const startedAt = performance.now()
  const result = await requestWithin(`http://127.0.0.1:${port}/status`, 'GET', deps)
  const latencyMs = Math.round(performance.now() - startedAt)
  if ('failure' in result) return { state: 'unreachable', latencyMs, detail: `puerto ${port}: ${result.failure}` }
  if (result.status >= 200 && result.status < 300) return { state: 'reachable', latencyMs, detail: `puerto ${port}` }
  // Algo responde en ese puerto pero no como el servidor esperado: no es una prueba firme de caída.
  return { state: 'unknown', latencyMs, detail: `puerto ${port}: HTTP ${result.status}` }
}

async function probePlatformOrigin(origin: string, deps: NetworkProbeDeps): Promise<PreflightReachability & { origin: string }> {
  const startedAt = performance.now()
  const result = await requestWithin(`${origin}/`, 'HEAD', deps)
  const latencyMs = Math.round(performance.now() - startedAt)
  // Cualquier respuesta HTTP (aunque sea 403, 404 o una redirección) prueba que hay camino hasta el sitio.
  if ('failure' in result) return { origin, state: 'unreachable', latencyMs, detail: result.failure }
  return { origin, state: 'reachable', latencyMs, detail: `HTTP ${result.status}` }
}

/**
 * Sensor de red previo al lanzamiento: ¿responde el servidor MCP local y se llega a las plataformas?
 * Solo hace peticiones de lectura (GET /status local y HEAD a cada origen). Nunca lanza.
 */
export async function probeNetworkReachability(
  query: PreflightNetworkQuery,
  deps: NetworkProbeDeps = DEFAULT_NETWORK_PROBE_DEPS,
): Promise<PreflightNetworkState> {
  const rawUrls = Array.isArray(query?.platformUrls) ? query.platformUrls : []
  const origins: string[] = []
  for (const url of rawUrls) {
    const origin = originOfUrl(typeof url === 'string' ? url : undefined)
    if (origin && !origins.includes(origin)) origins.push(origin)
    if (origins.length >= MAX_NETWORK_ORIGINS) break
  }
  const [mcpServer, platforms] = await Promise.all([
    probeLocalMcpServer(deps),
    Promise.all(origins.map(origin => probePlatformOrigin(origin, deps))),
  ])
  return { mcpServer, platforms }
}

function toPreflightSource(source: MasterSessionSource): PreflightSource {
  const result: PreflightSource = {
    id: source.id,
    name: source.name,
    debugPort: source.debugPort,
    platformId: source.platformId,
  }
  if (source.extensionVersion) result.extensionVersion = source.extensionVersion
  return result
}

// ─── Ensamblado ──────────────────────────────────────────────────────────────

/** Crea los sensores reales. Una instancia por revisión: guarda en memoria la lista de procesos. */
export function createSystemPreflightProbes(options: SystemPreflightOptions = {}): PreflightProbes {
  const cwd = options.cwd ?? process.cwd()
  const historyStore: LaunchHistoryReader = options.historyStore ?? workspaceInstanceLaunchHistoryStore
  let chromeProcesses: Promise<unknown> | undefined
  const listChromeProcessesOnce = (): Promise<unknown> => (chromeProcesses ??= queryChromeProcesses())

  const probes: PreflightProbes = {
    now: () => Date.now(),
    freeMemoryBytes: () => os.freemem(),
    platformUrl: platformPageUrl,
    chrome: async () => locateChrome(),
    reservedPortRanges: () => readReservedPortRanges(),
    masterSource: async sourceId => toPreflightSource(getMasterSessionSource(sourceId)),
    port: source => masterPortState(source),
    profile: async source =>
      inspectProfileDirectory(getMasterSessionProfilePath(getMasterSessionSource(source.id))),
    chromeProcessesUsingProfile: async profilePath =>
      process.platform === 'win32'
        ? getChromeProfileProcessIds(await listChromeProcessesOnce(), profilePath)
        : [],
    extension: async query => {
      const pinned = query.extensionVersion?.trim()
      return pinned && pinned !== SA_VERSION_DEFAULT
        ? describePinnedSABuild(pinned, query.platformId, Date.now())
        : describeGlobalSABuild(query.platformId, cwd, Date.now())
    },
    launchHistory: async (instanceId, limit) => {
      const events = await historyStore.list(instanceId, limit)
      return events.map(event => ({ status: event.status, detail: event.detail, timestamp: event.timestamp }))
    },
    network: query => probeNetworkReachability(query),
  }
  if (options.sourcesBeingLaunched) probes.sourcesBeingLaunched = options.sourcesBeingLaunched
  return probes
}

/** Atajo para la ruta del servidor: motor + sensores reales. Nunca lanza. */
export function runSystemLaunchPreflight(
  request: LaunchPreflightRequest,
  options: SystemPreflightOptions & PreflightOptions = {},
): Promise<LaunchPreflightReport> {
  const { probeTimeoutMs, ...systemOptions } = options
  return runLaunchPreflight(
    request,
    createSystemPreflightProbes(systemOptions),
    probeTimeoutMs === undefined ? {} : { probeTimeoutMs },
  )
}
