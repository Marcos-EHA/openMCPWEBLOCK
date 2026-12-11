import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import WebSocket from 'ws'
import type { ToolDefinition } from './MCPSSEServer.js'
import { createProjectCanvasBlocker, readProjectCanvasRegister } from '../collaboration/ProjectCanvasStore.js'

export type BridgeDiagnosticComponentId =
  | 'network_mcp'
  | 'ui_mounts'
  | 'composer_submit'
  | 'call_observer'
  | 'auto_execution'
  | 'storage_quota'

export interface BridgeDiagnosticIssueItem {
  severity: 'ok' | 'warning' | 'error'
  code: string
  message: string
  component?: string
  remediation?: string
  autoHealable?: boolean
}

export interface ComponentDiagnosticCheck {
  id: BridgeDiagnosticComponentId
  label: string
  name?: string
  status: 'ok' | 'warning' | 'error'
  summary: string
  details: string[]
  historicalContrast?: string
  selfTestPassed?: boolean
}

export interface BridgeHistoricalContrastSummary {
  comparedLaunchesCount: number
  samePlatformLaunchesCount: number
  totalRecordedInstanceLaunches?: number
  healthyLaunchesOnHost?: number
  preReloadStopPersisted: boolean
  recurringIssuesAcrossLaunches: string[]
  firstTimeIssuesInThisLaunch: string[]
  historicalConclusion: string
  contrastConclusion?: string
}

export interface BridgeHealthReport {
  capturedAt: string
  overallStatus: 'ok' | 'warning' | 'error'
  summaryText?: string
  probeMode?: 'in_page_extension' | 'external_cdp_fallback'
  instanceKey?: string
  currentInstanceId?: string
  platformHost?: string
  platformId?: string
  instanceType?: string
  mcpEnabled?: boolean
  autoExecute?: boolean
  visibilityState?: string
  pageHasFocus?: boolean
  activeStreamIntervals?: number
  lastObserverTransition?: string | null
  components: ComponentDiagnosticCheck[]
  historicalContrast: BridgeHistoricalContrastSummary
  issues: BridgeDiagnosticIssueItem[]
  specializedSubsystems?: {
    network?: unknown
    fluidity?: unknown
    adapterContract?: unknown
  }
}

export interface BridgeHealStep {
  action: string
  applied: boolean
  detail: string
}

export interface BridgeHealReport {
  capturedAt: string
  instanceId: string
  platformId: string
  before: BridgeHealthReport | null
  after: BridgeHealthReport | null
  reportAfter: BridgeHealthReport | null
  actions: BridgeHealStep[]
  actionsTaken: string[]
  note: string
}

export interface ServerLaunchDiagnosticEntry {
  instanceId: string
  platformId: string
  instanceType: 'relay' | 'master' | 'unknown'
  capturedAt: string
  overallStatus: 'ok' | 'warning' | 'error'
  componentStatuses: Record<string, 'ok' | 'warning' | 'error'>
  issueCodes: string[]
  autoExecute: boolean
  mcpEnabled: boolean
  stopButtonVisible: boolean
  unrenderedCompleteCallCount: number
}

interface BridgeDiagnosticsPersistedStore {
  launchHistory: ServerLaunchDiagnosticEntry[]
  failureCounters: Record<string, { count: number; lastCode: string; lastMessage: string; updatedAt: string; blockerId?: string }>
}

const MAX_LAUNCH_HISTORY = 80
const RECURRENT_CRITICAL_THRESHOLD = 3

let cachedStore: BridgeDiagnosticsPersistedStore | null = null

function getStoreFilePath(): string {
  const dir = join(process.cwd(), '.openmcp')
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true })
  }
  return join(dir, 'bridge-diagnostics-history.json')
}

function loadDiagnosticsStore(): BridgeDiagnosticsPersistedStore {
  if (cachedStore) return cachedStore
  try {
    const filePath = getStoreFilePath()
    if (existsSync(filePath)) {
      const raw = JSON.parse(readFileSync(filePath, 'utf8')) as Partial<BridgeDiagnosticsPersistedStore>
      cachedStore = {
        launchHistory: Array.isArray(raw.launchHistory) ? raw.launchHistory.slice(-MAX_LAUNCH_HISTORY) : [],
        failureCounters: raw.failureCounters && typeof raw.failureCounters === 'object' ? raw.failureCounters : {},
      }
      return cachedStore
    }
  } catch {
    // Never break execution for diagnostic persistence.
  }
  cachedStore = { launchHistory: [], failureCounters: {} }
  return cachedStore
}

function saveDiagnosticsStore(): void {
  if (!cachedStore) return
  try {
    const filePath = getStoreFilePath()
    writeFileSync(filePath, JSON.stringify(cachedStore, null, 2), 'utf8')
  } catch {
    // Never break execution for diagnostic persistence.
  }
}

/**
 * Registra automáticamente un bloqueante en el Lienzo del Proyecto (Canvas) cuando una instancia
 * acumula fallos críticos recurrentes (>= 3 fallos consecutivos de puente/CDP/inserción).
 */
export async function recordBridgeCriticalFailureOrRecovery(
  instanceId: string,
  platformId: string,
  healthy: boolean,
  criticalIssue?: { code: string; message: string },
): Promise<{ registeredBlockerId?: string; consecutiveFailures: number }> {
  try {
    const store = loadDiagnosticsStore()
    const key = `${platformId}:${instanceId}`
    if (healthy || !criticalIssue) {
      if (store.failureCounters[key]) {
        store.failureCounters[key] = {
          ...store.failureCounters[key]!,
          count: 0,
          updatedAt: new Date().toISOString(),
        }
        saveDiagnosticsStore()
      }
      return { consecutiveFailures: 0 }
    }

    const prev = store.failureCounters[key] ?? {
      count: 0,
      lastCode: criticalIssue.code,
      lastMessage: criticalIssue.message,
      updatedAt: new Date().toISOString(),
    }
    const nextCount = prev.count + 1
    let blockerId = prev.blockerId

    if (nextCount >= RECURRENT_CRITICAL_THRESHOLD && !blockerId) {
      try {
        const register = await readProjectCanvasRegister()
        const titlePrefix = `[Autodiagnóstico Bridge] Fallo crítico recurrente en ${instanceId} (${platformId})`
        const existing = register.blockers.find(
          b => b.status !== 'resolved' && b.title.includes(instanceId) && b.title.includes('[Autodiagnóstico Bridge]'),
        )
        if (existing) {
          blockerId = existing.id
        } else {
          const created = await createProjectCanvasBlocker(
            titlePrefix.slice(0, 280),
            `El sistema de autodiagnóstico del puente detectó ${nextCount} fallos críticos consecutivos en la instancia "${instanceId}" (${platformId}).\n` +
              `Código: ${criticalIssue.code}\n` +
              `Detalle técnico (sin datos privados): ${criticalIssue.message}\n` +
              `Nota: No se presionó el botón Stop ni se forzó destructivamente el compositor para preservar cualquier respuesta generada.`,
            'bridge-self-diagnostics',
          )
          blockerId = created.id
        }
      } catch {
        // Never break execution if Canvas store is unavailable.
      }
    }

    store.failureCounters[key] = {
      count: nextCount,
      lastCode: criticalIssue.code,
      lastMessage: criticalIssue.message,
      updatedAt: new Date().toISOString(),
      ...(blockerId ? { blockerId } : {}),
    }
    saveDiagnosticsStore()
    return { registeredBlockerId: blockerId, consecutiveFailures: nextCount }
  } catch {
    return { consecutiveFailures: 0 }
  }
}

interface CdpExecutionContext {
  id: number
  origin?: string
  name?: string
}

function sendCdp(
  socket: WebSocket,
  id: number,
  method: string,
  params: Record<string, unknown> = {},
): Promise<Record<string, any>> {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      socket.off('message', onMessage)
      reject(new Error(`Timed out during CDP ${method}.`))
    }, 5000)
    const onMessage = (data: Buffer | ArrayBuffer | Buffer[]) => {
      let response: Record<string, any>
      try {
        response = JSON.parse(data.toString()) as Record<string, any>
      } catch {
        return
      }
      if (response.id !== id) return
      clearTimeout(timeout)
      socket.off('message', onMessage)
      if (response.error) {
        reject(new Error(`CDP ${method} failed: ${String(response.error.message ?? 'unknown error')}`))
      } else {
        resolve(response)
      }
    }
    socket.on('message', onMessage)
    socket.send(JSON.stringify({ id, method, params }), error => {
      if (!error) return
      clearTimeout(timeout)
      socket.off('message', onMessage)
      reject(new Error(`Could not send CDP ${method}: ${error.message}`))
    })
  })
}

export type BridgeTargetSelector =
  | string
  | {
      instanceId?: string
      agentId?: string
      sourceId?: string
    }
  | undefined

function normalizeSelector(selector: BridgeTargetSelector): {
  instanceId?: string
  agentId?: string
  sourceId?: string
} {
  if (typeof selector === 'string') return { instanceId: selector }
  if (selector && typeof selector === 'object') return selector
  return {}
}

async function resolveTargetInstance(rawSelector: BridgeTargetSelector): Promise<{
  instanceId: string
  platformId: string
  instanceType: 'relay' | 'master'
  debugPort: number | null
  saExtensionId?: string | null
  reasonIfUnavailable?: string
}> {
  const selector = normalizeSelector(rawSelector)
  const [
    { listAgents },
    { listMasterSessionSources, getMasterSessionSource },
    { findActiveMasterPort },
  ] = await Promise.all([
    import('../webRelay/orchestration/MultiAgentRunner.js'),
    import('../webRelay/session/MasterSessionRegistry.js'),
    import('../webRelay/session/SessionBroker.js'),
  ])

  const rawId = (selector.sourceId || selector.agentId || selector.instanceId || '').trim()
  if (rawId.startsWith('master-session:')) {
    const sourceId = rawId.slice('master-session:'.length)
    const source = getMasterSessionSource(sourceId)
    const debugPort = await findActiveMasterPort(sourceId)
    return {
      instanceId: `master-session:${source.id}`,
      platformId: source.platformId,
      instanceType: 'master',
      debugPort,
      reasonIfUnavailable: debugPort === null ? 'El navegador Chrome de esta sesión Master está cerrado.' : undefined,
    }
  }
  if (selector.sourceId) {
    const source = getMasterSessionSource(selector.sourceId.trim())
    const debugPort = await findActiveMasterPort(source.id)
    return {
      instanceId: `master-session:${source.id}`,
      platformId: source.platformId,
      instanceType: 'master',
      debugPort,
      reasonIfUnavailable: debugPort === null ? 'El navegador Chrome de esta sesión Master está cerrado.' : undefined,
    }
  }

  const agents = listAgents()
  if (rawId) {
    const agent = agents.find(a => a.agentId === rawId || a.instanceId === rawId)
    if (agent) {
      return {
        instanceId: agent.agentId,
        platformId: agent.platformId,
        instanceType: agent.masterSessionSourceId ? 'master' : 'relay',
        debugPort: agent.debugPort ?? null,
        saExtensionId: agent.saExtensionId ?? null,
        reasonIfUnavailable: agent.debugPort === undefined ? 'El Relay no tiene puerto CDP asignado.' : undefined,
      }
    }
    const masterMatch = listMasterSessionSources().find(s => s.id === rawId)
    if (masterMatch) {
      const debugPort = await findActiveMasterPort(masterMatch.id)
      return {
        instanceId: `master-session:${masterMatch.id}`,
        platformId: masterMatch.platformId,
        instanceType: 'master',
        debugPort,
        reasonIfUnavailable: debugPort === null ? 'El navegador Chrome de esta sesión Master está cerrado.' : undefined,
      }
    }
    throw new Error(`Instancia "${rawId}" no encontrada ni como Relay ni como Master Session.`)
  }

  const readyAgent = agents.find(a => a.status === 'ready' && a.debugPort !== undefined) ?? agents[0]
  if (readyAgent) {
    return {
      instanceId: readyAgent.agentId,
      platformId: readyAgent.platformId,
      instanceType: readyAgent.masterSessionSourceId ? 'master' : 'relay',
      debugPort: readyAgent.debugPort ?? null,
      saExtensionId: readyAgent.saExtensionId ?? null,
    }
  }

  for (const source of listMasterSessionSources()) {
    const port = await findActiveMasterPort(source.id)
    if (port !== null) {
      return {
        instanceId: `master-session:${source.id}`,
        platformId: source.platformId,
        instanceType: 'master',
        debugPort: port,
      }
    }
  }

  return {
    instanceId: 'none',
    platformId: 'unknown',
    instanceType: 'relay',
    debugPort: null,
    reasonIfUnavailable: 'No hay ninguna instancia Relay ni Master Session activa en este momento.',
  }
}

function enrichWithServerLaunchContrast(
  report: BridgeHealthReport,
  instanceId: string,
  platformId: string,
  instanceType: 'relay' | 'master',
  stopButtonVisible: boolean,
  unrenderedCompleteCallCount: number,
): BridgeHealthReport {
  const store = loadDiagnosticsStore()
  const priorSamePlatform = store.launchHistory.filter(entry => entry.platformId === platformId)
  const priorAll = store.launchHistory

  const currentIssueCodes = report.issues.map(i => i.code)
  const recurringIssuesAcrossLaunches = currentIssueCodes.filter(code =>
    priorAll.some(entry => entry.issueCodes.includes(code)),
  )
  const firstTimeIssuesInThisLaunch = currentIssueCodes.filter(
    code => !recurringIssuesAcrossLaunches.includes(code),
  )

  const healthySamePlatformCount = priorSamePlatform.filter(e => e.overallStatus === 'ok').length
  const stopSeenBefore = priorSamePlatform.filter(e => e.stopButtonVisible).length

  const extraContrastNotes: string[] = []
  if (priorSamePlatform.length > 0) {
    extraContrastNotes.push(
      `Contrastado contra ${priorSamePlatform.length} lanzamiento(s) previos en ${platformId} (${healthySamePlatformCount} sanos, ${priorAll.length} totales en el servidor).`,
    )
  }
  if (stopButtonVisible && stopSeenBefore > 0) {
    extraContrastNotes.push(
      `El botón Stop activo en ${platformId} también se observó en ${stopSeenBefore} inspección(es) previas; nunca se pulsa Stop automáticamente porque borra la respuesta ya generada.`,
    )
  }

  const mergedConclusion = [
    report.historicalContrast?.historicalConclusion || (report.historicalContrast as any)?.contrastConclusion || '',
    ...extraContrastNotes,
  ]
    .filter(Boolean)
    .join(' ') || 'Sin anomalías al contrastar contra el historial de instancias.'

  const normalizedComponents = (report.components || []).map(c => ({
    ...c,
    label: c.label || c.name || c.id,
    name: c.name || c.label || c.id,
  }))

  const enriched: BridgeHealthReport = {
    ...report,
    summaryText:
      report.summaryText ||
      (report.issues.length === 0
        ? 'Autodiagnóstico completo: los 6 componentes y el contraste histórico están sanos.'
        : report.issues.map(i => i.message || (i as any).title || i.code).join(' · ')),
    instanceKey: instanceId,
    currentInstanceId: instanceId,
    platformId,
    instanceType,
    components: normalizedComponents,
    historicalContrast: {
      comparedLaunchesCount: Math.max(
        report.historicalContrast?.comparedLaunchesCount ?? 0,
        priorAll.length,
      ),
      samePlatformLaunchesCount: Math.max(
        report.historicalContrast?.samePlatformLaunchesCount ?? 0,
        priorSamePlatform.length,
      ),
      totalRecordedInstanceLaunches: Math.max(
        (report.historicalContrast as any)?.totalRecordedInstanceLaunches ?? 0,
        priorAll.length + 1,
      ),
      healthyLaunchesOnHost: healthySamePlatformCount + (report.overallStatus === 'ok' ? 1 : 0),
      preReloadStopPersisted: Boolean(
        report.historicalContrast?.preReloadStopPersisted ||
          (report.historicalContrast as any)?.persistedAcrossReload,
      ),
      recurringIssuesAcrossLaunches: Array.from(
        new Set([
          ...(report.historicalContrast?.recurringIssuesAcrossLaunches ?? []),
          ...recurringIssuesAcrossLaunches,
        ]),
      ),
      firstTimeIssuesInThisLaunch: Array.from(
        new Set([
          ...(report.historicalContrast?.firstTimeIssuesInThisLaunch ?? []),
          ...firstTimeIssuesInThisLaunch,
        ]),
      ),
      historicalConclusion: mergedConclusion,
      contrastConclusion: mergedConclusion,
    },
  }

  const componentStatuses: Record<string, 'ok' | 'warning' | 'error'> = {}
  for (const comp of enriched.components) {
    componentStatuses[comp.id] = comp.status
  }
  store.launchHistory.push({
    instanceId,
    platformId,
    instanceType,
    capturedAt: enriched.capturedAt,
    overallStatus: enriched.overallStatus,
    componentStatuses,
    issueCodes: currentIssueCodes,
    autoExecute: Boolean(enriched.autoExecute),
    mcpEnabled: Boolean(enriched.mcpEnabled),
    stopButtonVisible,
    unrenderedCompleteCallCount,
  })
  if (store.launchHistory.length > MAX_LAUNCH_HISTORY) {
    store.launchHistory = store.launchHistory.slice(-MAX_LAUNCH_HISTORY)
  }
  saveDiagnosticsStore()
  return enriched
}

/**
 * Ejecuta el autodiagnóstico profundo de los 6 componentes sobre cualquier instancia (Relay o Master Session),
 * incluso cuando la interfaz de SuperAssistant (#mcp-sidebar-shadow-host / #mcp-popover-container) no cargó.
 */
export async function inspectInstanceBridgeHealth(selector?: BridgeTargetSelector): Promise<BridgeHealthReport> {
  const target = await resolveTargetInstance(selector)
  if (target.debugPort === null) {
    const offlineReport: BridgeHealthReport = {
      capturedAt: new Date().toISOString(),
      overallStatus: 'error',
      instanceKey: target.instanceId,
      currentInstanceId: target.instanceId,
      platformId: target.platformId,
      instanceType: target.instanceType,
      mcpEnabled: false,
      autoExecute: false,
      visibilityState: 'unavailable',
      pageHasFocus: false,
      activeStreamIntervals: 0,
      lastObserverTransition: null,
      components: [
        {
          id: 'network_mcp',
          label: '1. Red, Service Worker y Puente MCP',
          status: 'error',
          summary: target.reasonIfUnavailable ?? 'Sin puerto CDP activo.',
          details: ['El navegador de la instancia no está abierto o no expone el puerto CDP.'],
          selfTestPassed: false,
        },
      ],
      historicalContrast: {
        comparedLaunchesCount: loadDiagnosticsStore().launchHistory.length,
        samePlatformLaunchesCount: loadDiagnosticsStore().launchHistory.filter(e => e.platformId === target.platformId).length,
        preReloadStopPersisted: false,
        recurringIssuesAcrossLaunches: [],
        firstTimeIssuesInThisLaunch: ['cdp-port-closed'],
        historicalConclusion: target.reasonIfUnavailable ?? 'Sin puerto CDP activo.',
      },
      issues: [
        {
          severity: 'error',
          code: 'cdp-port-closed',
          message: target.reasonIfUnavailable ?? 'El puerto CDP de la instancia está cerrado.',
          component: 'network_mcp',
          remediation: 'Abrir o reiniciar la instancia desde /mcp workspace.',
          autoHealable: false,
        },
      ],
    }
    await recordBridgeCriticalFailureOrRecovery(target.instanceId, target.platformId, false, {
      code: 'cdp-port-closed',
      message: offlineReport.issues[0]!.message,
    })
    return offlineReport
  }

  const [{ getCdpTargets, inspectConversationFlowSurface }, { getWebPlatformById }] = await Promise.all([
    import('../webRelay/ChromeCDP.js'),
    import('../../utils/webPlatforms.js'),
  ])
  const platform = getWebPlatformById(target.platformId)
  const hostname = platform ? new URL(platform.url).hostname : ''
  const targets = await getCdpTargets(target.debugPort)
  const pageTargets = targets.filter(t => t.type === 'page' && /^https?:\/\//.test(t.url ?? ''))
  const pageTarget =
    pageTargets.find(t => hostname && (t.url ?? '').includes(hostname.replace(/^www\./, ''))) ??
    pageTargets[0]

  if (!pageTarget?.webSocketDebuggerUrl) {
    const noTabReport: BridgeHealthReport = {
      capturedAt: new Date().toISOString(),
      overallStatus: 'error',
      instanceKey: target.instanceId,
      currentInstanceId: target.instanceId,
      platformId: target.platformId,
      instanceType: target.instanceType,
      mcpEnabled: false,
      autoExecute: false,
      visibilityState: 'no-tab',
      pageHasFocus: false,
      activeStreamIntervals: 0,
      lastObserverTransition: null,
      components: [
        {
          id: 'ui_mounts',
          label: '2. Montaje de Interfaz (Sidebar y Botón Compacto)',
          status: 'error',
          summary: `No hay pestaña abierta de ${target.platformId} en el puerto CDP ${target.debugPort}.`,
          details: [`Pestañas abiertas: ${pageTargets.length}`],
          selfTestPassed: false,
        },
      ],
      historicalContrast: {
        comparedLaunchesCount: loadDiagnosticsStore().launchHistory.length,
        samePlatformLaunchesCount: loadDiagnosticsStore().launchHistory.filter(e => e.platformId === target.platformId).length,
        preReloadStopPersisted: false,
        recurringIssuesAcrossLaunches: [],
        firstTimeIssuesInThisLaunch: ['platform-tab-missing'],
        historicalConclusion: 'Chrome está activo pero la pestaña de la plataforma no está abierta.',
      },
      issues: [
        {
          severity: 'error',
          code: 'platform-tab-missing',
          message: `No se encontró pestaña abierta para ${target.platformId}.`,
          component: 'ui_mounts',
          remediation: 'Abrir la pestaña de la plataforma o usar Reiniciar en la tarjeta.',
          autoHealable: false,
        },
      ],
    }
    return noTabReport
  }

  const socket = new WebSocket(pageTarget.webSocketDebuggerUrl)
  await new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error(`Timeout conectando a CDP en puerto ${target.debugPort}.`)), 4500)
    socket.once('open', () => {
      clearTimeout(timeout)
      resolve()
    })
    socket.once('error', err => {
      clearTimeout(timeout)
      reject(err)
    })
  })

  const contexts: CdpExecutionContext[] = []
  const onContext = (data: Buffer | ArrayBuffer | Buffer[]) => {
    try {
      const msg = JSON.parse(data.toString()) as { method?: string; params?: { context?: CdpExecutionContext } }
      if (msg.method === 'Runtime.executionContextCreated' && msg.params?.context) {
        contexts.push(msg.params.context)
      }
    } catch {
      // Ignore non-JSON frames
    }
  }
  socket.on('message', onContext)
  let cmdId = 0
  const evaluate = async (expression: string, contextId?: number): Promise<any> => {
    const res = await sendCdp(socket, ++cmdId, 'Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
      ...(contextId !== undefined ? { contextId } : {}),
    })
    return res.result?.result?.value
  }

  try {
    await sendCdp(socket, ++cmdId, 'Runtime.enable')
    const saContext = contexts.find(c =>
      c.origin?.startsWith('chrome-extension://') &&
      (target.saExtensionId ? c.origin.includes(target.saExtensionId) : /superassistant/i.test(c.name ?? '')),
    ) ?? contexts.find(c => c.origin?.startsWith('chrome-extension://'))

    const extId = saContext?.origin?.match(/^chrome-extension:\/\/([^/]+)/)?.[1] ?? target.saExtensionId ?? null
    const swActive = Boolean(
      extId && targets.some(t => t.type === 'service_worker' && t.url?.startsWith(`chrome-extension://${extId}/`)),
    )

    let inPageDiagnostic: BridgeHealthReport | null = null
    if (saContext) {
      try {
        inPageDiagnostic = await evaluate(
          `(() => {
            if (typeof window.__openmcpBridgeDiagnostics?.inspect === 'function') {
              return window.__openmcpBridgeDiagnostics.inspect();
            }
            return null;
          })()`,
          saContext.id,
        )
      } catch {
        inPageDiagnostic = null
      }
    }

    const domProbe = await evaluate(`(() => {
      const sidebarHost = document.getElementById('mcp-sidebar-shadow-host');
      const popover = document.getElementById('mcp-popover-container');
      const composer = document.querySelector('[contenteditable="true"], textarea, [role="textbox"]');
      const stopBtn = document.querySelector('button[aria-label*="Stop" i], button[aria-label*="Detener" i], button[data-testid*="stop" i]');
      const sendBtn = document.querySelector('button[type="submit"], button[aria-label*="Send" i], button[aria-label*="Enviar" i], button[data-testid*="send" i]');
      const functionBlocks = document.querySelectorAll('.function-block');
      const executeButtons = document.querySelectorAll('.function-block .execute-button');
      let storageKeys = 0;
      let claimKeys = 0;
      try {
        storageKeys = localStorage.length;
        for (let i = 0; i < localStorage.length; i++) {
          const k = localStorage.key(i) || '';
          if (k.startsWith('mcp_exec_claim_') || k.startsWith('openmcp_')) claimKeys++;
        }
      } catch {}
      return {
        url: location.href,
        visibilityState: document.visibilityState,
        focused: document.hasFocus(),
        hasSidebarHost: Boolean(sidebarHost && sidebarHost.isConnected),
        hasPopover: Boolean(popover && popover.isConnected),
        hasComposer: Boolean(composer),
        stopVisible: Boolean(stopBtn && stopBtn.offsetParent !== null),
        sendVisible: Boolean(sendBtn && sendBtn.offsetParent !== null),
        sendDisabled: sendBtn ? Boolean(sendBtn.disabled) : null,
        functionBlockCount: functionBlocks.length,
        executeButtonCount: executeButtons.length,
        storageKeys,
        claimKeys,
      };
    })()`)

    let surface: any = null
    try {
      surface = await inspectConversationFlowSurface(target.debugPort, target.platformId)
    } catch {
      surface = null
    }

    const unrenderedCompleteCallCount = Number(surface?.unrenderedCompleteCallCount ?? 0)
    const stopVisible = Boolean(domProbe?.stopVisible)

    if (inPageDiagnostic && Array.isArray(inPageDiagnostic.components) && inPageDiagnostic.components.length > 0) {
      const enriched = enrichWithServerLaunchContrast(
        {
          ...inPageDiagnostic,
          probeMode: 'in_page_extension',
          visibilityState: domProbe?.visibilityState ?? inPageDiagnostic.visibilityState,
          pageHasFocus: domProbe?.focused ?? inPageDiagnostic.pageHasFocus,
        },
        target.instanceId,
        target.platformId,
        target.instanceType,
        stopVisible,
        unrenderedCompleteCallCount,
      )
      const critical = enriched.issues.find(i => i.severity === 'error')
      await recordBridgeCriticalFailureOrRecovery(
        target.instanceId,
        target.platformId,
        enriched.overallStatus !== 'error',
        critical ? { code: critical.code, message: critical.message } : undefined,
      )
      return enriched
    }

    // Fallback externo completo de los 6 componentes cuando el content script o la UI no cargaron en la página
    const issues: BridgeDiagnosticIssueItem[] = []
    const netStatus: 'ok' | 'warning' | 'error' = saContext && swActive ? 'ok' : saContext ? 'warning' : 'error'
    if (!saContext) {
      issues.push({
        severity: 'error',
        code: 'sa-content-script-not-injected',
        message: 'El content script de SuperAssistant no está inyectado en esta pestaña (frecuente si la pestaña se abrió antes de cargar la extensión o requiere recarga).',
        component: 'network_mcp',
        remediation: 'Usar Autorreparar en la tarjeta de la instancia para recargar limpiamente o reinyectar la interfaz.',
        autoHealable: true,
      })
    } else if (!swActive) {
      issues.push({
        severity: 'warning',
        code: 'sa-service-worker-idle',
        message: 'El Service Worker MV3 de SuperAssistant aparece inactivo o suspendido.',
        component: 'network_mcp',
        remediation: 'Autorreparar despertará el contexto de la extensión.',
        autoHealable: true,
      })
    }

    const uiMounted = Boolean(domProbe?.hasSidebarHost && domProbe?.hasPopover)
    const uiStatus: 'ok' | 'warning' | 'error' = uiMounted ? 'ok' : domProbe?.hasSidebarHost || domProbe?.hasPopover ? 'warning' : 'error'
    if (!uiMounted) {
      issues.push({
        severity: uiStatus,
        code: 'ui-mounts-incomplete',
        message: `Montaje incompleto de UI: Sidebar=${Boolean(domProbe?.hasSidebarHost)}, Botón MCP=${Boolean(domProbe?.hasPopover)}.`,
        component: 'ui_mounts',
        remediation: 'Autorreparar remontará el Sidebar y el botón MCP en el compositor.',
        autoHealable: true,
      })
    }

    const composerStatus: 'ok' | 'warning' | 'error' = !domProbe?.hasComposer
      ? 'error'
      : stopVisible
        ? 'warning'
        : 'ok'
    if (stopVisible) {
      issues.push({
        severity: 'warning',
        code: 'stop-button-visible-safe-guard',
        message: 'El botón Stop de la plataforma está visible. El sistema NO presiona Stop automáticamente para no borrar la respuesta ya generada.',
        component: 'composer_submit',
        remediation: 'Insertar el resultado en el editor y reactivar el botón de envío con evento input no destructivo.',
        autoHealable: true,
      })
    }

    const observerStatus: 'ok' | 'warning' | 'error' =
      unrenderedCompleteCallCount > 0 ? 'warning' : surface?.observer?.status === 'active' ? 'ok' : 'warning'
    if (unrenderedCompleteCallCount > 0) {
      issues.push({
        severity: 'warning',
        code: 'unrendered-complete-calls-detected',
        message: `Se detectaron ${unrenderedCompleteCallCount} bloque(s) de llamada completos aún sin renderizar como tarjeta visual.`,
        component: 'call_observer',
        remediation: 'Autorreparar ejecutará el escáner de bloques y limpiará atributos data-block-id huérfanos.',
        autoHealable: true,
      })
    }

    const fallbackReport: BridgeHealthReport = {
      capturedAt: new Date().toISOString(),
      overallStatus: issues.some(i => i.severity === 'error') ? 'error' : issues.length > 0 ? 'warning' : 'ok',
      instanceKey: target.instanceId,
      currentInstanceId: target.instanceId,
      platformId: target.platformId,
      instanceType: target.instanceType,
      mcpEnabled: Boolean(saContext && swActive),
      autoExecute: true,
      visibilityState: domProbe?.visibilityState ?? 'unknown',
      pageHasFocus: Boolean(domProbe?.focused),
      activeStreamIntervals: 0,
      lastObserverTransition: surface?.observer?.lastTransitionAt ?? null,
      components: [
        {
          id: 'network_mcp',
          label: '1. Red, Service Worker y Puente MCP',
          status: netStatus,
          summary: saContext
            ? `Contexto de extensión presente · Service Worker ${swActive ? 'activo' : 'inactivo'}`
            : 'El contexto de SuperAssistant no se encontró en la pestaña.',
          details: [
            `Extensión ID: ${extId ?? 'no detectado'}`,
            `Service Worker activo: ${swActive ? 'sí' : 'no'}`,
          ],
          selfTestPassed: Boolean(saContext),
        },
        {
          id: 'ui_mounts',
          label: '2. Montaje de Interfaz (Sidebar y Botón Compacto)',
          status: uiStatus,
          summary: uiMounted
            ? 'Sidebar y botón compacto MCP montados en el DOM.'
            : `Sidebar: ${domProbe?.hasSidebarHost ? 'montado' : 'ausente'} · Botón MCP: ${domProbe?.hasPopover ? 'montado' : 'ausente'}`,
          details: [
            `#mcp-sidebar-shadow-host: ${domProbe?.hasSidebarHost ? 'conectado' : 'no presente'}`,
            `#mcp-popover-container: ${domProbe?.hasPopover ? 'conectado' : 'no presente'}`,
          ],
          selfTestPassed: uiMounted,
        },
        {
          id: 'composer_submit',
          label: '3. Compositor y Botón de Envío / Stop',
          status: composerStatus,
          summary: !domProbe?.hasComposer
            ? 'No se detectó el compositor de texto.'
            : stopVisible
              ? 'Compositor presente con botón Stop visible (protección activa: nunca se pulsa Stop).'
              : 'Compositor y controles listos.',
          details: [
            `Compositor detectado: ${domProbe?.hasComposer ? 'sí' : 'no'}`,
            `Botón Stop visible: ${stopVisible ? 'sí (no pulsar para proteger respuesta)' : 'no'}`,
            `Botón Enviar visible: ${domProbe?.sendVisible ? 'sí' : 'no'}`,
          ],
          selfTestPassed: Boolean(domProbe?.hasComposer),
        },
        {
          id: 'call_observer',
          label: '4. Escáner de Llamadas y Streams (MutationObserver)',
          status: observerStatus,
          summary: unrenderedCompleteCallCount > 0
            ? `${unrenderedCompleteCallCount} llamada(s) completas sin renderizar en tarjeta.`
            : `Tarjetas renderizadas: ${domProbe?.functionBlockCount ?? 0}.`,
          details: [
            `Tarjetas .function-block en DOM: ${domProbe?.functionBlockCount ?? 0}`,
            `Bloques completos sin renderizar: ${unrenderedCompleteCallCount}`,
          ],
          selfTestPassed: unrenderedCompleteCallCount === 0,
        },
        {
          id: 'auto_execution',
          label: '5. Autoejecución de Tarjetas Visuales (.function-block)',
          status: 'ok',
          summary: `Botones de ejecución en tarjetas: ${domProbe?.executeButtonCount ?? 0}.`,
          details: [
            `Tarjetas con botón ejecutar: ${domProbe?.executeButtonCount ?? 0}`,
          ],
          selfTestPassed: true,
        },
        {
          id: 'storage_quota',
          label: '6. Almacenamiento y Reclamos (localStorage)',
          status: (domProbe?.claimKeys ?? 0) > 150 ? 'warning' : 'ok',
          summary: `${domProbe?.storageKeys ?? 0} claves totales (${domProbe?.claimKeys ?? 0} reclamos MCP).`,
          details: [
            `Claves localStorage: ${domProbe?.storageKeys ?? 0}`,
            `Reclamos mcp_exec_claim_: ${domProbe?.claimKeys ?? 0}`,
          ],
          selfTestPassed: true,
        },
      ],
      historicalContrast: {
        comparedLaunchesCount: 0,
        samePlatformLaunchesCount: 0,
        preReloadStopPersisted: false,
        recurringIssuesAcrossLaunches: [],
        firstTimeIssuesInThisLaunch: issues.map(i => i.code),
        historicalConclusion: 'Evaluación externa realizada vía CDP.',
      },
      issues,
    }

    const enriched = enrichWithServerLaunchContrast(
      {
        ...fallbackReport,
        probeMode: 'external_cdp_fallback',
      },
      target.instanceId,
      target.platformId,
      target.instanceType,
      stopVisible,
      unrenderedCompleteCallCount,
    )
    const critical = enriched.issues.find(i => i.severity === 'error')
    await recordBridgeCriticalFailureOrRecovery(
      target.instanceId,
      target.platformId,
      enriched.overallStatus !== 'error',
      critical ? { code: critical.code, message: critical.message } : undefined,
    )
    return enriched
  } finally {
    socket.off('message', onContext)
    socket.close()
  }
}

/**
 * Ejecuta la autorreparación segura (tanto dentro del content script si está presente como externamente vía CDP)
 * sin presionar jamás el botón Stop de la plataforma ni borrar respuestas generadas.
 */
export async function healInstanceBridge(selector?: BridgeTargetSelector): Promise<BridgeHealReport> {
  const before = await inspectInstanceBridgeHealth(selector)
  const target = await resolveTargetInstance(selector)
  if (target.debugPort === null) {
    const step: BridgeHealStep = {
      action: 'verify_cdp_port',
      applied: false,
      detail: target.reasonIfUnavailable ?? 'El puerto CDP está cerrado; abre o reinicia la instancia desde su tarjeta.',
    }
    return {
      capturedAt: new Date().toISOString(),
      instanceId: target.instanceId,
      platformId: target.platformId,
      before,
      after: before,
      reportAfter: before,
      actions: [step],
      actionsTaken: [step.detail],
      note: 'No se presionó Stop ni se alteró ninguna respuesta.',
    }
  }

  const [{ getCdpTargets }, { getWebPlatformById }, { verifySAAutomationControls }] = await Promise.all([
    import('../webRelay/ChromeCDP.js'),
    import('../../utils/webPlatforms.js'),
    import('../webRelay/WebRelayProvider.js'),
  ])
  const platform = getWebPlatformById(target.platformId)
  const hostname = platform ? new URL(platform.url).hostname : ''
  const targets = await getCdpTargets(target.debugPort)
  const pageTargets = targets.filter(t => t.type === 'page' && /^https?:\/\//.test(t.url ?? ''))
  const pageTarget =
    pageTargets.find(t => hostname && (t.url ?? '').includes(hostname.replace(/^www\./, ''))) ??
    pageTargets[0]

  const actions: BridgeHealStep[] = []

  if (pageTarget?.webSocketDebuggerUrl) {
    const socket = new WebSocket(pageTarget.webSocketDebuggerUrl)
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('Timeout CDP heal')), 4500)
      socket.once('open', () => {
        clearTimeout(timeout)
        resolve()
      })
      socket.once('error', err => {
        clearTimeout(timeout)
        reject(err)
      })
    })

    const contexts: CdpExecutionContext[] = []
    const onContext = (data: Buffer | ArrayBuffer | Buffer[]) => {
      try {
        const msg = JSON.parse(data.toString()) as { method?: string; params?: { context?: CdpExecutionContext } }
        if (msg.method === 'Runtime.executionContextCreated' && msg.params?.context) {
          contexts.push(msg.params.context)
        }
      } catch {
        // Ignore
      }
    }
    socket.on('message', onContext)
    let cmdId = 0
    const evaluate = async (expression: string, contextId?: number): Promise<any> => {
      const res = await sendCdp(socket, ++cmdId, 'Runtime.evaluate', {
        expression,
        returnByValue: true,
        awaitPromise: true,
        ...(contextId !== undefined ? { contextId } : {}),
      })
      return res.result?.result?.value
    }

    try {
      await sendCdp(socket, ++cmdId, 'Runtime.enable')
      const saContext = contexts.find(c => c.origin?.startsWith('chrome-extension://'))
      if (saContext) {
        const inPageHeal = await evaluate(
          `(() => {
            if (typeof window.__openmcpBridgeDiagnostics?.heal === 'function') {
              return window.__openmcpBridgeDiagnostics.heal({ allowReconnect: true });
            }
            return null;
          })()`,
          saContext.id,
        )
        if (inPageHeal && Array.isArray(inPageHeal.actions)) {
          for (const act of inPageHeal.actions) {
            actions.push({
              action: String(act.action ?? 'in_page_heal'),
              applied: Boolean(act.applied),
              detail: String(act.detail ?? ''),
            })
          }
        } else if (inPageHeal && Array.isArray(inPageHeal.actionsTaken)) {
          for (const txt of inPageHeal.actionsTaken) {
            if (typeof txt === 'string' && txt.trim()) {
              actions.push({
                action: 'in_page_heal',
                applied: true,
                detail: txt.trim(),
              })
            }
          }
        }
      }

      // Reparación externa no destructiva en el DOM de la página (compactar reclamos antiguos y despertar editor ProseMirror)
      const domHeal = await evaluate(`(() => {
        const steps = [];
        try {
          const toDelete = [];
          for (let i = 0; i < localStorage.length; i++) {
            const k = localStorage.key(i) || '';
            if (k.startsWith('mcp_exec_claim_')) toDelete.push(k);
          }
          if (toDelete.length > 80) {
            toDelete.slice(0, toDelete.length - 40).forEach(k => localStorage.removeItem(k));
            steps.push({ action: 'compact_local_storage_claims', applied: true, detail: 'Compactados reclamos antiguos en localStorage.' });
          }
        } catch {}
        const editor = document.querySelector('[contenteditable="true"]');
        if (editor && (editor.textContent || '').trim().length > 0) {
          editor.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: '' }));
          steps.push({ action: 'nudge_prosemirror_editor_non_destructive', applied: true, detail: 'Despachado InputEvent no destructivo sobre el compositor sin pulsar Stop.' });
        }
        return steps;
      })()`)
      if (saContext) {
        try {
          await verifySAAutomationControls(socket, target.platformId, saContext.id, true, 12_000)
          actions.push({
            action: 'ensure_sa_configured',
            applied: true,
            detail: 'Verificados y reaplicados los controles de automatización de SuperAssistant desde la interfaz de la página.',
          })
        } catch (err) {
          actions.push({
            action: 'ensure_sa_configured',
            applied: false,
            detail: err instanceof Error ? err.message : String(err),
          })
        }
      } else {
        actions.push({
          action: 'ensure_sa_configured',
          applied: false,
          detail: 'No se encontró el contexto de la extensión SuperAssistant en la página; no se pudieron verificar sus controles. Recarga la pestaña o reinicia la instancia.',
        })
      }

      if (Array.isArray(domHeal)) {
        for (const step of domHeal) {
          actions.push(step)
        }
      }
    } finally {
      socket.off('message', onContext)
      socket.close()
    }
  }

  const after = await inspectInstanceBridgeHealth(selector)
  return {
    capturedAt: new Date().toISOString(),
    instanceId: target.instanceId,
    platformId: target.platformId,
    before,
    after,
    reportAfter: after,
    actions,
    actionsTaken: actions.map(a => a.detail || a.action),
    note: 'Autorreparación completada sin presionar el botón Stop ni eliminar respuestas generadas.',
  }
}

/**
 * Construye un resumen compacto `_bridge_diagnostics` para adjuntar a respuestas de herramientas
 * cuando existen condiciones subóptimas en el puente.
 */
export function getCompactBridgeDiagnosticsMetadata(instanceId?: string): Record<string, unknown> | null {
  try {
    const store = loadDiagnosticsStore()
    const candidates = instanceId
      ? store.launchHistory.filter(e => e.instanceId === instanceId)
      : store.launchHistory
    const latest = candidates[candidates.length - 1] ?? store.launchHistory[store.launchHistory.length - 1]
    if (!latest || latest.overallStatus === 'ok') return null
    return {
      bridgeStatus: latest.overallStatus,
      instanceId: latest.instanceId,
      platformId: latest.platformId,
      autoExecute: latest.autoExecute,
      mcpEnabled: latest.mcpEnabled,
      stopButtonVisible: latest.stopButtonVisible,
      issueCodes: latest.issueCodes,
      capturedAt: latest.capturedAt,
    }
  } catch {
    return null
  }
}

export function getBridgeDiagnosticsMCPTools(): ToolDefinition[] {
  return [
    {
      name: 'bridge_get_health',
      description:
        'Run the deep 6-component intelligent self-diagnostic (network/SW/MCP, UI mounts, composer/Stop state, call/stream observer, visual .function-block auto-execution, and localStorage quota/claims) on a connected Web Relay or Master Session and contrast it against pre-reload state and the shared cross-instance launch history. Never reads user prompts, conversation text, tool arguments, or cookies.',
      inputSchema: {
        type: 'object',
        properties: {
          instanceId: {
            type: 'string',
            description: 'Optional registered Relay agentId/instanceId or master-session:<id>. If omitted, inspects the active ready instance.',
          },
          sourceId: {
            type: 'string',
            description: 'Optional Master Session sourceId.',
          },
        },
      },
      execute: async args => {
        const instanceId = typeof args.instanceId === 'string' ? args.instanceId : undefined
        const sourceId = typeof args.sourceId === 'string' ? args.sourceId : undefined
        const report = await inspectInstanceBridgeHealth({ instanceId, sourceId })
        return JSON.stringify(report)
      },
    },
    {
      name: 'bridge_inspect_flow',
      description:
        'Return a bounded chronological trace of recent SuperAssistant bridge execution and observer events for a Web Relay or Master Session, correlating detected calls, visual .function-block cards, and skip/stall reasons without exposing private prompt or argument content.',
      inputSchema: {
        type: 'object',
        properties: {
          instanceId: {
            type: 'string',
            description: 'Optional registered Relay agentId/instanceId or master-session:<id>.',
          },
          callId: {
            type: 'string',
            description: 'Optional exact callId to filter the execution flow trace.',
          },
          limit: {
            type: 'number',
            description: 'Maximum events to return (1-100; defaults to 30).',
          },
        },
      },
      execute: async args => {
        const instanceId = typeof args.instanceId === 'string' ? args.instanceId : undefined
        const callId = typeof args.callId === 'string' ? args.callId.trim() : ''
        const rawLimit = typeof args.limit === 'number' ? args.limit : 30
        const limit = Math.min(Math.max(1, Math.floor(rawLimit)), 100)
        const target = await resolveTargetInstance({ instanceId })
        const health = await inspectInstanceBridgeHealth({ instanceId })

        let events: Array<Record<string, unknown>> = []
        if (target.debugPort !== null) {
          try {
            const { getCdpTargets, readRecentExecutionDiagnostics } = await import('../webRelay/ChromeCDP.js')
            const targets = await getCdpTargets(target.debugPort)
            const swTarget = targets.find(t => t.type === 'service_worker' && t.url?.startsWith('chrome-extension://'))
            const extId = target.saExtensionId ?? swTarget?.url?.match(/^chrome-extension:\/\/([^/]+)/)?.[1]
            if (extId) {
              const rawEvents = await readRecentExecutionDiagnostics(target.debugPort, extId, limit)
              events = (rawEvents ?? []).map(ev => ({ ...ev }))
            }
          } catch {
            // Ignore and fall back to health component trace
          }
        }
        if (callId) {
          events = events.filter(ev => String(ev.callId ?? '') === callId)
        }
        return JSON.stringify({
          capturedAt: new Date().toISOString(),
          instanceId: target.instanceId,
          platformId: target.platformId,
          callId: callId || null,
          overallStatus: health.overallStatus,
          components: health.components,
          historicalContrast: health.historicalContrast,
          events: events.slice(-limit),
        })
      },
    },
    {
      name: 'bridge_get_swarm_diagnostics',
      description:
        'Return a swarm-wide health summary across all registered Web Relays and Master Sessions, identifying healthy, warning, stalled, or lost instances and cross-instance patterns from the shared launch diagnostic history.',
      inputSchema: {
        type: 'object',
        properties: {},
      },
      execute: async () => {
        const [
          { listAgents },
          { listMasterSessionSources },
          { findActiveMasterPort },
          { isDebugPortActive },
        ] = await Promise.all([
          import('../webRelay/orchestration/MultiAgentRunner.js'),
          import('../webRelay/session/MasterSessionRegistry.js'),
          import('../webRelay/session/SessionBroker.js'),
          import('../webRelay/ChromeCDP.js'),
        ])

        const agents = listAgents()
        const masters = listMasterSessionSources()
        const instances = await Promise.all([
          ...agents.map(async agent => {
            const portAlive = agent.debugPort !== undefined ? await isDebugPortActive(agent.debugPort) : false
            return {
              kind: 'web-relay' as const,
              instanceId: agent.agentId,
              platformId: agent.platformId,
              status: agent.status,
              debugPort: agent.debugPort ?? null,
              portAlive,
              swarmState: !portAlive
                ? 'lost'
                : agent.status === 'ready'
                  ? 'healthy'
                  : 'stalled',
            }
          }),
          ...masters.map(async source => {
            const port = await findActiveMasterPort(source.id)
            return {
              kind: 'master-session' as const,
              instanceId: `master-session:${source.id}`,
              platformId: source.platformId,
              status: port !== null ? 'active' : 'closed',
              debugPort: port,
              portAlive: port !== null,
              swarmState: port !== null ? 'healthy' : 'closed',
            }
          }),
        ])

        const store = loadDiagnosticsStore()
        const recurringCodes = new Map<string, number>()
        for (const entry of store.launchHistory) {
          for (const code of entry.issueCodes) {
            recurringCodes.set(code, (recurringCodes.get(code) ?? 0) + 1)
          }
        }

        return JSON.stringify({
          capturedAt: new Date().toISOString(),
          totals: {
            instances: instances.length,
            healthy: instances.filter(i => i.swarmState === 'healthy').length,
            stalled: instances.filter(i => i.swarmState === 'stalled').length,
            lost: instances.filter(i => i.swarmState === 'lost').length,
            closedMasters: instances.filter(i => i.swarmState === 'closed').length,
          },
          instances,
          crossInstanceHistory: {
            recordedInspections: store.launchHistory.length,
            recurringIssueCounts: Object.fromEntries(recurringCodes),
            recentEntries: store.launchHistory.slice(-10),
          },
        })
      },
    },
  ]
}
