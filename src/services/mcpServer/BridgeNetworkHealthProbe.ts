/**
 * BridgeNetworkHealthProbe
 * ------------------------
 * Sonda de salud de red del lado del servidor para el puente MCP / Chrome CDP.
 *
 * Verifica desde el proceso local:
 *  1. Latencia y disponibilidad de `http://127.0.0.1:${mcpPort}/status`.
 *  2. Latencia y respuesta de `http://127.0.0.1:${debugPort}/json/version` y `/json/list`
 *     cuando hay `debugPort` disponible.
 *  3. Clasificación diagnóstica clara:
 *     `'internet_degraded' | 'mcp_server_unreachable' | 'cdp_port_unreachable' | 'service_worker_suspended' | 'healthy'`.
 *
 * Garantiza aislamiento total de fallos: nunca lanza excepciones no controladas.
 */

import { MCP_PORT } from './mcpPort.js'

export const DEFAULT_MCP_PORT = MCP_PORT

export type BridgeNetworkClassification =
  | 'internet_degraded'
  | 'mcp_server_unreachable'
  | 'cdp_port_unreachable'
  | 'service_worker_suspended'
  | 'healthy'

export type BridgeProbeSeverity = 'ok' | 'warning' | 'critical'

export interface CdpTargetSummary {
  id?: string
  type?: string
  title?: string
  url?: string
  webSocketDebuggerUrl?: string
  attached?: boolean
}

export interface McpStatusEndpointProbe {
  url: string
  port: number
  reachable: boolean
  statusCode: number | null
  latencyMs: number
  running: boolean
  connections: number | null
  tools: number | null
  error: string | null
}

export interface CdpEndpointProbe {
  attempted: boolean
  port: number | null
  reachable: boolean
  versionUrl: string | null
  listUrl: string | null
  versionStatusCode: number | null
  listStatusCode: number | null
  versionLatencyMs: number | null
  listLatencyMs: number | null
  latencyMs: number | null
  browser: string | null
  protocolVersion: string | null
  webSocketDebuggerUrl: string | null
  totalTargetsCount: number
  pageTargetsCount: number
  serviceWorkerTargetsCount: number
  extensionTargetsCount: number
  serviceWorkerActive: boolean
  error: string | null
}

export interface BridgeClientNetworkTelemetryHint {
  /** Estado navigator.onLine reportado por el content script */
  online?: boolean
  /** RTT estimado de navigator.connection en ms */
  rttMs?: number | null
  /** Tipo efectivo de red ('slow-2g', '2g', '3g', '4g') */
  effectiveType?: string
  /** Cantidad de recursos recientes fallidos hacia el host de la plataforma */
  failedResourceCount?: number
  /** Cantidad de recursos recientes lentos (>3000ms) */
  slowResourceCount?: number
  /** Latencia de ping content-script <-> Service Worker MV3 en ms */
  swPingMs?: number | null
  /** Indica si el ping al Service Worker expiró en timeout */
  swTimedOut?: boolean
  /** Indica si el contexto de la extensión fue invalidado */
  swContextInvalidated?: boolean
  /** Señal explícita de Service Worker suspendido */
  serviceWorkerSuspended?: boolean
  /** Señal explícita de Internet degradado */
  internetDegraded?: boolean
}

export interface BridgeNetworkHealthProbeOptions {
  /** Puerto local del servidor MCP (por defecto MCP_PORT = 3006) */
  mcpPort?: number
  /** Puerto opcional de depuración Chrome CDP */
  debugPort?: number | null
  /** Timeout por petición HTTP en milisegundos (por defecto 2500ms) */
  timeoutMs?: number
  /** Umbral de latencia (ms) a partir del cual el transporte se clasifica como degradado (por defecto 800ms) */
  degradedLatencyThresholdMs?: number
  /** Umbral de latencia de ping al SW (ms) que sugiere suspensión/despertar lento MV3 (por defecto 1200ms) */
  serviceWorkerSuspendLatencyMs?: number
  /** Telemetría opcional reportada desde la pestaña del navegador */
  telemetry?: BridgeClientNetworkTelemetryHint
  /** Alias opcional de telemetry para compatibilidad */
  internetHint?: BridgeClientNetworkTelemetryHint
  /** Permite inyectar una implementación de fetch personalizada en pruebas */
  fetchImpl?: typeof fetch
}

export interface BridgeNetworkRootCauseDiagnosis {
  classification: BridgeNetworkClassification
  confidence: number
  affectedLayer: 'mcp_local' | 'cdp_local' | 'mv3_service_worker' | 'internet_upstream' | 'none'
  explanation: string
  temporalTrend: 'stable' | 'degrading' | 'flapping' | 'recovering'
}

export interface BridgeProbeAnomalySignals {
  zombieServiceWorkerSuspected: boolean
  splitBrainLocalHost: boolean
  progressiveLatencyDegradation: boolean
  flappingTransport: boolean
}

export interface BridgeProbeHealOutcome {
  attempted: boolean
  actionsTaken: string[]
  previousClassification: BridgeNetworkClassification
  currentClassification: BridgeNetworkClassification
  newClassification: BridgeNetworkClassification
  recovered: boolean
  probe: BridgeNetworkHealthProbeResult
}

export interface BridgeNetworkHealthProbeResult {
  probedAt: string
  timestamp: number
  classification: BridgeNetworkClassification
  status: BridgeProbeSeverity
  healthy: boolean
  healthScore: number
  mcpLatencyMs: number
  cdpLatencyMs: number | null
  summary: string
  recommendations: string[]
  rootCause: BridgeNetworkRootCauseDiagnosis
  anomalySignals: BridgeProbeAnomalySignals
  anomalies: BridgeProbeAnomalySignals
  mcp: McpStatusEndpointProbe
  mcpServer: McpStatusEndpointProbe
  cdp: CdpEndpointProbe
  telemetrySummary: {
    online: boolean
    rttMs: number | null
    effectiveType: string
    failedResourceCount: number
    slowResourceCount: number
    swPingMs: number | null
  }
  heal: (overrideOptions?: Partial<BridgeNetworkHealthProbeOptions>) => Promise<BridgeProbeHealOutcome>
  mitigate: (
    overrideOptions?: Partial<BridgeNetworkHealthProbeOptions>,
  ) => Promise<BridgeProbeHealOutcome>
}

export type BridgeNetworkHealthProbeReport = BridgeNetworkHealthProbeResult

interface ProbeHistoryRecord {
  timestamp: number
  classification: BridgeNetworkClassification
  mcpLatencyMs: number
  cdpLatencyMs: number | null
  mcpConnections: number | null
}

const MAX_PROBE_HISTORY = 30
let probeHistory: ProbeHistoryRecord[] = []

export function getBridgeNetworkProbeHistory(): ReadonlyArray<ProbeHistoryRecord> {
  return [...probeHistory]
}

export function resetBridgeNetworkProbeHistory(): void {
  probeHistory = []
}

function nowMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now()
}

/**
 * Ejecuta un fetch con timeout seguro sin lanzar nunca excepciones no controladas.
 */
async function safeTimedFetchJson(
  url: string,
  timeoutMs: number,
  fetchFn: typeof fetch,
): Promise<{
  ok: boolean
  statusCode: number | null
  latencyMs: number
  data: unknown
  error: string | null
}> {
  const start = nowMs()
  const controller = new AbortController()
  const timer = setTimeout(() => {
    try {
      controller.abort(new Error(`Timeout after ${timeoutMs}ms`))
    } catch {
      // Ignore
    }
  }, Math.max(50, timeoutMs))

  try {
    const response = await fetchFn(url, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    })
    const latencyMs = Math.max(0, Math.round(nowMs() - start))
    const statusCode = typeof response.status === 'number' ? response.status : null

    if (!response.ok) {
      return {
        ok: false,
        statusCode,
        latencyMs,
        data: null,
        error: `HTTP ${statusCode ?? 'error'} from ${url}`,
      }
    }

    let data: unknown = null
    try {
      data = await response.json()
    } catch (parseErr) {
      return {
        ok: false,
        statusCode,
        latencyMs,
        data: null,
        error: `Invalid JSON from ${url}: ${parseErr instanceof Error ? parseErr.message : String(parseErr)}`,
      }
    }

    return {
      ok: true,
      statusCode,
      latencyMs,
      data,
      error: null,
    }
  } catch (err) {
    const latencyMs = Math.max(0, Math.round(nowMs() - start))
    const message = err instanceof Error ? err.message : String(err)
    return {
      ok: false,
      statusCode: null,
      latencyMs,
      data: null,
      error: message || `Unreachable endpoint ${url}`,
    }
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Sondea `http://127.0.0.1:${mcpPort}/status`.
 */
async function probeMcpStatusEndpoint(
  mcpPort: number,
  timeoutMs: number,
  fetchFn: typeof fetch,
): Promise<McpStatusEndpointProbe> {
  const url = `http://127.0.0.1:${mcpPort}/status`

  if (!Number.isInteger(mcpPort) || mcpPort <= 0 || mcpPort > 65535) {
    return {
      url,
      port: mcpPort,
      reachable: false,
      statusCode: null,
      latencyMs: 0,
      running: false,
      connections: null,
      tools: null,
      error: `Puerto MCP inválido: ${mcpPort}`,
    }
  }

  const res = await safeTimedFetchJson(url, timeoutMs, fetchFn)
  if (!res.ok || !res.data || typeof res.data !== 'object') {
    return {
      url,
      port: mcpPort,
      reachable: false,
      statusCode: res.statusCode,
      latencyMs: res.latencyMs,
      running: false,
      connections: null,
      tools: null,
      error: res.error || `Respuesta inválida de ${url}`,
    }
  }

  const payload = res.data as Record<string, unknown>
  const running = payload.running !== false && payload.status !== 'stopped'
  const connections =
    typeof payload.connections === 'number'
      ? payload.connections
      : typeof payload.activeConnections === 'number'
        ? payload.activeConnections
        : null
  const tools = typeof payload.tools === 'number' ? payload.tools : null

  return {
    url,
    port: mcpPort,
    reachable: running,
    statusCode: res.statusCode,
    latencyMs: res.latencyMs,
    running,
    connections,
    tools,
    error: running ? null : 'El servidor MCP respondió pero reporta running=false',
  }
}

/**
 * Sondea `http://127.0.0.1:${debugPort}/json/version` y `/json/list`.
 */
async function probeCdpEndpoints(
  debugPort: number | null | undefined,
  timeoutMs: number,
  fetchFn: typeof fetch,
): Promise<CdpEndpointProbe> {
  if (debugPort === null || debugPort === undefined) {
    return {
      attempted: false,
      port: null,
      reachable: false,
      versionUrl: null,
      listUrl: null,
      versionStatusCode: null,
      listStatusCode: null,
      versionLatencyMs: null,
      listLatencyMs: null,
      latencyMs: null,
      browser: null,
      protocolVersion: null,
      webSocketDebuggerUrl: null,
      totalTargetsCount: 0,
      pageTargetsCount: 0,
      serviceWorkerTargetsCount: 0,
      extensionTargetsCount: 0,
      serviceWorkerActive: false,
      error: null,
    }
  }

  const versionUrl = `http://127.0.0.1:${debugPort}/json/version`
  const listUrl = `http://127.0.0.1:${debugPort}/json/list`

  if (!Number.isInteger(debugPort) || debugPort <= 0 || debugPort > 65535) {
    return {
      attempted: true,
      port: debugPort,
      reachable: false,
      versionUrl,
      listUrl,
      versionStatusCode: null,
      listStatusCode: null,
      versionLatencyMs: null,
      listLatencyMs: null,
      latencyMs: 0,
      browser: null,
      protocolVersion: null,
      webSocketDebuggerUrl: null,
      totalTargetsCount: 0,
      pageTargetsCount: 0,
      serviceWorkerTargetsCount: 0,
      extensionTargetsCount: 0,
      serviceWorkerActive: false,
      error: `Puerto CDP inválido: ${debugPort}`,
    }
  }

  const [versionRes, listRes] = await Promise.all([
    safeTimedFetchJson(versionUrl, timeoutMs, fetchFn),
    safeTimedFetchJson(listUrl, timeoutMs, fetchFn),
  ])

  const combinedLatencyMs = Math.max(versionRes.latencyMs, listRes.latencyMs)

  if (!versionRes.ok || !listRes.ok) {
    const errors = [versionRes.error, listRes.error].filter(Boolean).join(' | ')
    return {
      attempted: true,
      port: debugPort,
      reachable: false,
      versionUrl,
      listUrl,
      versionStatusCode: versionRes.statusCode,
      listStatusCode: listRes.statusCode,
      versionLatencyMs: versionRes.latencyMs,
      listLatencyMs: listRes.latencyMs,
      latencyMs: combinedLatencyMs,
      browser: null,
      protocolVersion: null,
      webSocketDebuggerUrl: null,
      totalTargetsCount: 0,
      pageTargetsCount: 0,
      serviceWorkerTargetsCount: 0,
      extensionTargetsCount: 0,
      serviceWorkerActive: false,
      error: errors || `No se pudo conectar al puerto CDP ${debugPort}`,
    }
  }

  const versionObj =
    versionRes.data && typeof versionRes.data === 'object'
      ? (versionRes.data as Record<string, unknown>)
      : {}
  const targets: CdpTargetSummary[] = Array.isArray(listRes.data)
    ? (listRes.data as CdpTargetSummary[])
    : []

  let pageTargetsCount = 0
  let serviceWorkerTargetsCount = 0
  let extensionTargetsCount = 0

  for (const t of targets) {
    const type = String(t?.type || '').toLowerCase()
    const url = String(t?.url || '').toLowerCase()
    if (type === 'page') pageTargetsCount++
    if (type === 'service_worker') serviceWorkerTargetsCount++
    if (
      url.startsWith('chrome-extension://') ||
      type === 'service_worker' ||
      type === 'background_page'
    ) {
      extensionTargetsCount++
    }
  }

  return {
    attempted: true,
    port: debugPort,
    reachable: true,
    versionUrl,
    listUrl,
    versionStatusCode: versionRes.statusCode,
    listStatusCode: listRes.statusCode,
    versionLatencyMs: versionRes.latencyMs,
    listLatencyMs: listRes.latencyMs,
    latencyMs: combinedLatencyMs,
    browser: typeof versionObj.Browser === 'string' ? versionObj.Browser : null,
    protocolVersion:
      typeof versionObj['Protocol-Version'] === 'string' ? versionObj['Protocol-Version'] : null,
    webSocketDebuggerUrl:
      typeof versionObj.webSocketDebuggerUrl === 'string'
        ? versionObj.webSocketDebuggerUrl
        : null,
    totalTargetsCount: targets.length,
    pageTargetsCount,
    serviceWorkerTargetsCount,
    extensionTargetsCount,
    serviceWorkerActive: serviceWorkerTargetsCount > 0,
    error: null,
  }
}

/**
 * Analiza la correlación temporal comparando con las últimas muestras en memoria.
 */
function analyzeTemporalTrend(
  currentClassification: BridgeNetworkClassification,
  mcpLatencyMs: number,
): 'stable' | 'degrading' | 'flapping' | 'recovering' {
  if (probeHistory.length < 2) return 'stable'

  const recent = probeHistory.slice(-5)
  const classifications = [...recent.map(r => r.classification), currentClassification]
  let changes = 0
  for (let i = 1; i < classifications.length; i++) {
    if (classifications[i] !== classifications[i - 1]) changes++
  }
  if (changes >= 3) return 'flapping'

  const prevClassification = recent[recent.length - 1]!.classification
  if (prevClassification !== 'healthy' && currentClassification === 'healthy') {
    return 'recovering'
  }

  const avgPrevLatency = recent.reduce((acc, r) => acc + r.mcpLatencyMs, 0) / recent.length
  if (mcpLatencyMs > avgPrevLatency * 1.8 && mcpLatencyMs - avgPrevLatency > 150) {
    return 'degrading'
  }

  return 'stable'
}

function computeProbeHealthScore(
  classification: BridgeNetworkClassification,
  mcpLatencyMs: number,
  cdpLatencyMs: number | null,
): number {
  if (classification === 'mcp_server_unreachable') return 10
  if (classification === 'cdp_port_unreachable') return 25
  if (classification === 'service_worker_suspended') return 55
  if (classification === 'internet_degraded') return 60
  const maxLat = Math.max(mcpLatencyMs, cdpLatencyMs ?? 0)
  if (maxLat > 400) return 85
  if (maxLat > 150) return 94
  return 100
}

/**
 * Verifica desde el servidor local la salud y latencia del servidor MCP (`/status`),
 * del puerto Chrome CDP (`/json/version` y `/json/list`) y clasifica el estado diagnóstico
 * sin lanzar nunca excepciones no controladas.
 */
export async function probeBridgeNetworkHealth(
  options: BridgeNetworkHealthProbeOptions = {},
): Promise<BridgeNetworkHealthProbeResult> {
  const timestamp = Date.now()
  const probedAt = new Date(timestamp).toISOString()

  const createHealFn = (
    prevClass: BridgeNetworkClassification,
  ): ((overrideOptions?: Partial<BridgeNetworkHealthProbeOptions>) => Promise<BridgeProbeHealOutcome>) => {
    return async (overrideOptions = {}) => {
      const actionsTaken: string[] = []
      const mergedOptions: BridgeNetworkHealthProbeOptions = {
        ...options,
        ...overrideOptions,
      }
      const fetchFn = mergedOptions.fetchImpl ?? globalThis.fetch
      const mcpPort = mergedOptions.mcpPort ?? MCP_PORT
      const debugPort = mergedOptions.debugPort
      const timeoutMs = mergedOptions.timeoutMs ?? 2500

      if (prevClass === 'service_worker_suspended' && debugPort) {
        actionsTaken.push(
          `Sondeo no destructivo a CDP /json/list (puerto ${debugPort}) y MCP /status (puerto ${mcpPort}) para verificar reactivación del Service Worker MV3`,
        )
        await safeTimedFetchJson(`http://127.0.0.1:${debugPort}/json/list`, timeoutMs, fetchFn)
      } else if (prevClass === 'mcp_server_unreachable') {
        actionsTaken.push(`Re-verificación no destructiva de disponibilidad MCP en 127.0.0.1:${mcpPort}/status`)
      } else if (prevClass === 'cdp_port_unreachable' && debugPort) {
        actionsTaken.push(`Re-verificación no destructiva de puerto CDP en 127.0.0.1:${debugPort}/json/version`)
      } else {
        actionsTaken.push('Sondeo de validación de estabilidad de transporte MCP/CDP')
      }

      const refreshed = await probeBridgeNetworkHealth(mergedOptions)
      return {
        attempted: true,
        actionsTaken,
        previousClassification: prevClass,
        currentClassification: refreshed.classification,
        newClassification: refreshed.classification,
        recovered: prevClass !== 'healthy' && refreshed.classification === 'healthy',
        probe: refreshed,
      }
    }
  }

  try {
    const mcpPort = options.mcpPort ?? MCP_PORT
    const debugPort = options.debugPort
    const timeoutMs = options.timeoutMs ?? 2500
    const degradedLatencyThresholdMs = options.degradedLatencyThresholdMs ?? 800
    const swSuspendLatencyMs = options.serviceWorkerSuspendLatencyMs ?? 1200
    const fetchFn = options.fetchImpl ?? globalThis.fetch
    const hint: BridgeClientNetworkTelemetryHint = {
      ...(options.internetHint ?? {}),
      ...(options.telemetry ?? {}),
    }

    const [mcp, cdp] = await Promise.all([
      probeMcpStatusEndpoint(mcpPort, timeoutMs, fetchFn),
      probeCdpEndpoints(debugPort, timeoutMs, fetchFn),
    ])

    const online = hint.online !== false
    const rttMs = typeof hint.rttMs === 'number' && Number.isFinite(hint.rttMs) ? hint.rttMs : null
    const effectiveType = typeof hint.effectiveType === 'string' ? hint.effectiveType : 'unknown'
    const failedResourceCount = Math.max(0, Number(hint.failedResourceCount ?? 0))
    const slowResourceCount = Math.max(0, Number(hint.slowResourceCount ?? 0))
    const swPingMs =
      typeof hint.swPingMs === 'number' && Number.isFinite(hint.swPingMs) ? hint.swPingMs : null

    const swSuspendedByTelemetry = Boolean(
      hint.serviceWorkerSuspended === true ||
        hint.swTimedOut === true ||
        hint.swContextInvalidated === true ||
        (swPingMs !== null && swPingMs >= swSuspendLatencyMs),
    )

    const swSuspendedByCdpTargets = Boolean(
      cdp.attempted &&
        cdp.reachable &&
        !cdp.serviceWorkerActive &&
        (cdp.pageTargetsCount > 0 || cdp.extensionTargetsCount > 0 || mcp.connections === 0),
    )

    const isServiceWorkerSuspended = swSuspendedByTelemetry || swSuspendedByCdpTargets

    const isInternetDegradedByTelemetry = Boolean(
      !online ||
        hint.internetDegraded === true ||
        effectiveType === 'slow-2g' ||
        effectiveType === '2g' ||
        (rttMs !== null && rttMs >= 800) ||
        failedResourceCount > 0 ||
        slowResourceCount >= 2,
    )

    const isLatencyDegraded = Boolean(
      mcp.latencyMs >= degradedLatencyThresholdMs ||
        (cdp.attempted && cdp.latencyMs !== null && cdp.latencyMs >= degradedLatencyThresholdMs),
    )

    let classification: BridgeNetworkClassification = 'healthy'
    let status: BridgeProbeSeverity = 'ok'
    let confidence = 0.96
    let affectedLayer: BridgeNetworkRootCauseDiagnosis['affectedLayer'] = 'none'
    let explanation = ''
    const recommendations: string[] = []

    if (!mcp.reachable) {
      classification = 'mcp_server_unreachable'
      status = 'critical'
      confidence = 0.99
      affectedLayer = 'mcp_local'
      explanation = `El servidor MCP local en http://127.0.0.1:${mcpPort}/status no está disponible (${mcp.error || 'sin respuesta'}).`
      recommendations.push(
        `Verificar que el servidor MCP esté ejecutándose en 127.0.0.1:${mcpPort} y que ningún firewall local bloquee el puerto.`,
      )
    } else if (cdp.attempted && !cdp.reachable) {
      classification = 'cdp_port_unreachable'
      status = 'critical'
      confidence = 0.98
      affectedLayer = 'cdp_local'
      explanation = `El servidor MCP responde (${mcp.latencyMs}ms), pero el puerto Chrome CDP 127.0.0.1:${debugPort} es inalcanzable (${cdp.error || 'puerto cerrado'}).`
      recommendations.push(
        `Comprobar que la instancia de Chrome fue iniciada con --remote-debugging-port=${debugPort} y que el navegador no se haya cerrado.`,
      )
    } else if (isServiceWorkerSuspended) {
      classification = 'service_worker_suspended'
      status = 'warning'
      confidence = 0.93
      affectedLayer = 'mv3_service_worker'
      explanation = swSuspendedByTelemetry
        ? `El Service Worker MV3 de la extensión no responde o presenta latencia de despertar crítica (${swPingMs !== null ? `${swPingMs}ms` : 'timeout/suspendido'}).`
        : `Chrome CDP (${debugPort}) y MCP (${mcpPort}) responden, pero no hay ningún Service Worker MV3 activo en /json/list (${cdp.pageTargetsCount} pestaña(s) abiertas, conexiones MCP: ${mcp.connections ?? 'N/A'}).`
      recommendations.push(
        'Despertar el Service Worker MV3 enviando un mensaje runtime, recargando la pestaña de la plataforma o invocando window.__openmcpNetworkDiagnostics.heal().',
      )
    } else if (isInternetDegradedByTelemetry || isLatencyDegraded) {
      classification = 'internet_degraded'
      status = !online ? 'critical' : 'warning'
      confidence = !online ? 0.98 : 0.89
      affectedLayer = 'internet_upstream'
      explanation = !online
        ? 'El navegador reporta desconexión de Internet (navigator.onLine = false) mientras los puertos locales MCP/CDP siguen operativos.'
        : isLatencyDegraded
          ? `Alta latencia detectada en el sondeo de red (MCP: ${mcp.latencyMs}ms${cdp.latencyMs !== null ? `, CDP: ${cdp.latencyMs}ms` : ''} >= umbral ${degradedLatencyThresholdMs}ms).`
          : `Degradación en la conectividad hacia la plataforma web (red ${effectiveType}, RTT ${rttMs ?? '?'}ms, ${failedResourceCount} fallos, ${slowResourceCount} peticiones lentas).`
      recommendations.push(
        'Revisar la calidad de la conexión a Internet o el estado del host de la plataforma web; los servidores locales MCP/CDP están activos.',
      )
    } else {
      classification = 'healthy'
      status = 'ok'
      confidence = 0.97
      affectedLayer = 'none'
      explanation = cdp.attempted
        ? `Transporte MCP (${mcp.latencyMs}ms) y Chrome CDP puerto ${debugPort} (${cdp.latencyMs}ms, ${cdp.serviceWorkerTargetsCount} SW activo) operando saludablemente.`
        : `Servidor MCP en puerto ${mcpPort} saludable (${mcp.latencyMs}ms, ${mcp.connections ?? 0} conexiones activas).`
      recommendations.push('Salud de red y transporte local verificada sin anomalías.')
    }

    const temporalTrend = analyzeTemporalTrend(classification, mcp.latencyMs)
    const healthScore = computeProbeHealthScore(classification, mcp.latencyMs, cdp.latencyMs)

    probeHistory.push({
      timestamp,
      classification,
      mcpLatencyMs: mcp.latencyMs,
      cdpLatencyMs: cdp.latencyMs,
      mcpConnections: mcp.connections,
    })
    if (probeHistory.length > MAX_PROBE_HISTORY) {
      probeHistory = probeHistory.slice(-MAX_PROBE_HISTORY)
    }

    const healFn = createHealFn(classification)

    return {
      probedAt,
      timestamp,
      classification,
      status,
      healthy: classification === 'healthy',
      healthScore,
      mcpLatencyMs: mcp.latencyMs,
      cdpLatencyMs: cdp.latencyMs,
      summary: `[${classification}] ${explanation}`,
      recommendations,
      rootCause: {
        classification,
        confidence,
        affectedLayer,
        explanation,
        temporalTrend,
      },
      anomalySignals: {
        zombieServiceWorkerSuspected: isServiceWorkerSuspended,
        splitBrainLocalHost: Boolean(
          (mcp.reachable && cdp.attempted && !cdp.reachable) ||
            (mcp.reachable && cdp.reachable && isServiceWorkerSuspended),
        ),
        progressiveLatencyDegradation: temporalTrend === 'degrading' || isLatencyDegraded,
        flappingTransport: temporalTrend === 'flapping',
      },
      anomalies: {
        zombieServiceWorkerSuspected: isServiceWorkerSuspended,
        splitBrainLocalHost: Boolean(
          (mcp.reachable && cdp.attempted && !cdp.reachable) ||
            (mcp.reachable && cdp.reachable && isServiceWorkerSuspended),
        ),
        progressiveLatencyDegradation: temporalTrend === 'degrading' || isLatencyDegraded,
        flappingTransport: temporalTrend === 'flapping',
      },
      mcp,
      mcpServer: mcp,
      cdp,
      telemetrySummary: {
        online,
        rttMs,
        effectiveType,
        failedResourceCount,
        slowResourceCount,
        swPingMs,
      },
      heal: healFn,
      mitigate: healFn,
    }
  } catch (unexpectedError) {
    const msg =
      unexpectedError instanceof Error ? unexpectedError.message : String(unexpectedError)
    const fallbackPort = typeof options?.mcpPort === 'number' ? options.mcpPort : MCP_PORT
    const healFn = createHealFn('mcp_server_unreachable')
    return {
      probedAt,
      timestamp,
      classification: 'mcp_server_unreachable',
      status: 'critical',
      healthy: false,
      healthScore: 0,
      mcpLatencyMs: 0,
      cdpLatencyMs: null,
      summary: `[mcp_server_unreachable] Error interno aislado durante el sondeo de red: ${msg}`,
      recommendations: [
        'Revisar la configuración de puertos proporcionada a probeBridgeNetworkHealth.',
      ],
      rootCause: {
        classification: 'mcp_server_unreachable',
        confidence: 0.8,
        affectedLayer: 'mcp_local',
        explanation: `Excepción aislada en el sondeo: ${msg}`,
        temporalTrend: 'stable',
      },
      anomalySignals: {
        zombieServiceWorkerSuspected: false,
        splitBrainLocalHost: false,
        progressiveLatencyDegradation: false,
        flappingTransport: false,
      },
      anomalies: {
        zombieServiceWorkerSuspected: false,
        splitBrainLocalHost: false,
        progressiveLatencyDegradation: false,
        flappingTransport: false,
      },
      mcp: {
        url: `http://127.0.0.1:${fallbackPort}/status`,
        port: fallbackPort,
        reachable: false,
        statusCode: null,
        latencyMs: 0,
        running: false,
        connections: null,
        tools: null,
        error: msg,
      },
      mcpServer: {
        url: `http://127.0.0.1:${fallbackPort}/status`,
        port: fallbackPort,
        reachable: false,
        statusCode: null,
        latencyMs: 0,
        running: false,
        connections: null,
        tools: null,
        error: msg,
      },
      cdp: {
        attempted: Boolean(options?.debugPort),
        port: options?.debugPort ?? null,
        reachable: false,
        versionUrl: options?.debugPort ? `http://127.0.0.1:${options.debugPort}/json/version` : null,
        listUrl: options?.debugPort ? `http://127.0.0.1:${options.debugPort}/json/list` : null,
        versionStatusCode: null,
        listStatusCode: null,
        versionLatencyMs: null,
        listLatencyMs: null,
        latencyMs: null,
        browser: null,
        protocolVersion: null,
        webSocketDebuggerUrl: null,
        totalTargetsCount: 0,
        pageTargetsCount: 0,
        serviceWorkerTargetsCount: 0,
        extensionTargetsCount: 0,
        serviceWorkerActive: false,
        error: msg,
      },
      telemetrySummary: {
        online: true,
        rttMs: null,
        effectiveType: 'unknown',
        failedResourceCount: 0,
        slowResourceCount: 0,
        swPingMs: null,
      },
      heal: healFn,
      mitigate: healFn,
    }
  }
}

/**
 * Ejecuta auto-recuperación no destructiva desde el servidor local tras inspeccionar
 * el estado actual del transporte MCP/CDP.
 */
export async function healBridgeServerNetwork(
  options: BridgeNetworkHealthProbeOptions = {},
): Promise<BridgeProbeHealOutcome> {
  const initial = await probeBridgeNetworkHealth(options)
  return initial.heal(options)
}
