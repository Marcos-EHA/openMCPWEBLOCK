import { createServer, type IncomingMessage, type ServerResponse } from 'http'
// @ts-ignore — ws types are not installed in this project
import { WebSocketServer, WebSocket } from 'ws'
import { randomUUID } from 'crypto'
import { LaunchOperations } from './LaunchOperations.js'
import { readFileSync, existsSync } from 'fs'
import { networkInterfaces } from 'os'
import { isIP } from 'net'
import { join, dirname } from 'path'
import { fileURLToPath } from 'url'
import type { WorkspaceInstanceChatMessage } from './WorkspaceInstanceChatStore.js'
import type { ConversationMessage } from './WebSessionConversationSnapshot.js'
import { isCaptureCut } from './WebSessionCaptureLimits.js'
import type { WorkspaceInstanceLaunchEvent } from './WorkspaceInstanceLaunchHistoryStore.js'
import type { ConversationSnapshot } from './WebSessionConversationSnapshot.js'
import type { AntigravityConversationHistoryPage } from '../localInstances/LocalConversationDetector.js'
import {
  CANVAS_COMPONENTS,
  workspaceCanvasReportEvents,
  type CanvasIdea,
  type CanvasIdeaStatus,
  MAX_CANVAS_IMAGE_BYTES,
  type CanvasTaskImage,
  type CanvasBlockerStatus,
  type CanvasTaskStatus,
} from '../collaboration/ProjectCanvasStore.js'
import { getProjectNoteContent, getProjectWorkspacePayload, projectPageHtml } from './projectNotes.js'
import { isApiOrchestratorModel } from '../webRelay/apiOrchestratorModels.js'
import { sharedActivityJournal } from '../observability/SharedActivityJournal.js'

const PORT = process.env.OPENMCP_WEBUI_PORT === undefined ? 3007 : Number(process.env.OPENMCP_WEBUI_PORT)
if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65535) {
  throw new Error('OPENMCP_WEBUI_PORT must be an integer between 1 and 65535.')
}
const HOST = '0.0.0.0'

// Load workspace HTML views from separate files
const __dirname = dirname(fileURLToPath(import.meta.url))
const WORKSPACE_HTML = readFileSync(join(__dirname, 'workspace.html'), 'utf8')
const canvasPath = join(__dirname, 'workspace-canvas.html')
const WORKSPACE_CANVAS_HTML = existsSync(canvasPath) ? readFileSync(canvasPath, 'utf8') : null

interface WebClient { id: string; ws: WebSocket; connectedAt: number; sameOrigin: boolean }
interface AgentEvent { type: string; timestamp: number; data: any }
type PromptTarget = { agentId?: string; masterSessionSourceId?: string; workspaceParticipantId?: string }
export interface LaunchRequest {
  target?: 'relay' | 'master' | 'local' | 'profile-master'
  platformId: string
  count?: number
  purpose?: 'agent' | 'user'
  /** Whether Agent mode should plan/review tasks instead of routing directly. */
  coordinateTasks?: boolean
  /** Orchestrator inference provider; independent of MCP execution mode. */
  orchestratorBrain?: 'api' | 'web' | 'local'
  apiOrchestratorModel?: string
  localCoordinatorInstanceId?: string
  localCoordinatorConversationId?: string
  localCoordinatorModel?: string
  launchCoordinator?: boolean
  coordinatorCount?: number
  allowLowMemoryLaunch?: boolean
  memoryApprovalRequired?: boolean
  sessionMode?: 'clean' | 'authenticated' | 'chrome-profile'
  masterSessionSourceId?: string
  chromeProfileDirectory?: string
  allowChromeProfileCopy?: boolean
  instances?: Array<{
    sessionMode: 'clean' | 'authenticated' | 'chrome-profile'
    masterSessionSourceId?: string
    chromeProfileDirectory?: string
  }>
  masterSessionSourceIds?: string[]
  registerAsWorkspaceWorker?: boolean
  /** Legacy launch flag; SA preparation is now mandatory and this only requests worker registration. */
  prepareSuperAssistant?: boolean
  /** When true, appends newly launched relay workers to the existing pool instead of replacing it. */
  appendToPool?: boolean
  /** Marks the launched instance(s) as subagent workers delegated by Sentinel or the user. */
  subagent?: boolean
  /** Starting worker index offset when appending subagent workers to an existing pool. */
  workerRoleOffset?: number
}

function readLimitedBinaryBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let received = 0
    let exceeded = false
    req.on('data', (chunk: Buffer | string) => {
      if (exceeded) return
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      received += buffer.length
      if (received > maxBytes) {
        exceeded = true
        reject(new Error(`Canvas image exceeds the ${maxBytes}-byte limit.`))
        req.resume()
        return
      }
      chunks.push(buffer)
    })
    req.on('end', () => {
      if (!exceeded) resolve(Buffer.concat(chunks, received))
    })
    req.on('error', error => {
      if (!exceeded) reject(error)
    })
  })
}

export function isSameOriginRequest(req: Pick<IncomingMessage, 'headers'>): boolean {
  const origin = req.headers.origin
  const host = req.headers.host
  if (typeof origin !== 'string' || typeof host !== 'string') return false
  try {
    const parsedOrigin = new URL(origin)
    const requestHost = new URL(`http://${host}`)
    const hostname = requestHost.hostname.replace(/^\[|\]$/g, '').toLowerCase()
    const isLoopback = hostname === 'localhost' || hostname === '::1' ||
      (isIP(hostname) === 4 && hostname.startsWith('127.'))
    const isLocalInterface = isIP(hostname) !== 0 && Object.values(networkInterfaces())
      .flatMap(interfaces => interfaces ?? [])
      .some(address => address.address.toLowerCase() === hostname)

    return (parsedOrigin.protocol === 'http:' || parsedOrigin.protocol === 'https:') &&
      parsedOrigin.host.toLowerCase() === requestHost.host.toLowerCase() &&
      (isLoopback || isLocalInterface)
  } catch {
    return false
  }
}

function isSameOriginReadRequest(req: Pick<IncomingMessage, 'headers'>): boolean {
  if (typeof req.headers.origin === 'string') return isSameOriginRequest(req)
  const host = req.headers.host
  const referer = req.headers.referer
  if (typeof host !== 'string' || typeof referer !== 'string') return false
  try {
    const parsedReferer = new URL(referer)
    if (parsedReferer.host.toLowerCase() !== host.toLowerCase()) return false
    return isSameOriginRequest({
      headers: { ...req.headers, origin: parsedReferer.origin },
    })
  } catch {
    return false
  }
}

function isLoopbackClient(req: IncomingMessage): boolean {
  const address = req.socket.remoteAddress?.replace(/^::ffff:/u, '').replace(/^\[|\]$/gu, '').toLowerCase()
  return address === '::1' || address === 'localhost' ||
    (address !== undefined && isIP(address) === 4 && address.startsWith('127.'))
}

function isTrustedLocalMachineRequest(req: IncomingMessage): boolean {
  return isLoopbackClient(req) &&
    (req.headers.origin === undefined || isSameOriginRequest(req))
}

function isLoopbackHostRequest(req: Pick<IncomingMessage, 'headers'>): boolean {
  const host = req.headers.host
  if (typeof host !== 'string') return false
  try {
    const parsed = new URL(`http://${host}`)
    if (parsed.username || parsed.password || parsed.pathname !== '/') return false
    const hostname = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase()
    return hostname === 'localhost' || hostname === '::1' ||
      (isIP(hostname) === 4 && hostname.startsWith('127.'))
  } catch {
    return false
  }
}

export class WebUIServer {
  private httpServer: ReturnType<typeof createServer> | null = null
  private wss: WebSocketServer | null = null
  private clients = new Map<string, WebClient>()
  private eventHistory: AgentEvent[] = []
  private isRunning = false
  private backgroundCaptureTimer: ReturnType<typeof setInterval> | null = null
  private readonly launchOperations: LaunchOperations

  constructor(
    private readonly port = PORT,
    private readonly host = HOST,
    launchOperationDirectory?: string,
  ) {
    this.launchOperations = new LaunchOperations(launchOperationDirectory)
  }

  private handlers: {
    onPrompt?: (
      text: string,
      agentId?: string,
      masterSessionSourceId?: string,
      workspaceParticipantId?: string,
      source?: 'orchestrator-card',
    ) => Promise<void>
    onLaunch?: (launch: LaunchRequest) => Promise<void>
    /** Verificación previa de solo lectura: revisa el sistema y devuelve un informe sin abrir nada. */
    onLaunchPreflight?: (request: {
      target: 'relay' | 'master' | 'local' | 'profile-master'
      masterSessionSourceIds?: string[]
      prepareSuperAssistant?: boolean
      platformId?: string
      instanceCount?: number
    }) => Promise<unknown>
    onAction?: (action: string, agentId: string) => Promise<void>
    onWorkspaceSettingsUpdate?: (settings: {
      restorePreviousMasterWorkers: boolean
      resumePreviousMasterSession: boolean
      saveCleanContext: boolean
      captureWebConversations: boolean
      sentinelAutoReview: boolean
      sentinelReviewAgentIds: string[]
    }) => Promise<void>
    onWorkspaceContextRequest?: (offset: number, limit: number) => Promise<unknown>
    onWorkspaceContextClear?: () => Promise<void>
    onWorkspaceOrchestratorHistoryRequest?: (limit: number) => Promise<unknown>
    onWorkspaceActivityRequest?: (afterSequence: number, limit: number, scope?: string) => Promise<unknown>
    onWorkspaceMcpEndpointRequest?: () => Promise<{ reachable: boolean; endpoint: string }>
    onWorkspaceMcpConnectionsRequest?: () => Promise<unknown>
    onWorkspaceMcpInviteCreate?: (capabilities: string[]) => unknown | Promise<unknown>
    onWorkspaceMcpJoinRequestsRequest?: () => unknown | Promise<unknown>
    onWorkspaceMcpJoinRequestCreate?: (request: {
      participantId: string
      provider: string
      displayName: string
      capabilities?: string[]
    }) => unknown | Promise<unknown>
    onWorkspaceMcpJoinRequestPoll?: (requestId: string, requestSecret: string) => unknown | Promise<unknown>
    onWorkspaceMcpJoinRegister?: (accessToken: string) => unknown | Promise<unknown>
    onWorkspaceMcpJoinPresence?: (
      accessToken: string,
      status: 'online' | 'offline',
      revokeAccess?: boolean,
    ) => unknown | Promise<unknown>
    onWorkspaceExtensionTool?: (
      accessToken: string,
      toolName: string,
      args: Record<string, unknown>,
    ) => unknown | Promise<unknown>
    onWorkspaceMcpJoinRequestApprove?: (requestId: string, capabilities: string[]) => unknown | Promise<unknown>
    onWorkspaceMcpJoinRequestDeny?: (requestId: string) => unknown | Promise<unknown>
    onWorkspaceMcpSafeModeUpdate?: (enabled: boolean) => unknown | Promise<unknown>
    onWorkspaceMcpAccessRevoke?: (participantId: string) => unknown | Promise<unknown>
    onWorkspaceMcpAccessUpdate?: (participantId: string, capabilities: string[]) => unknown | Promise<unknown>
    onWorkspaceMcpConversationOptions?: () => Promise<unknown>
    onWorkspaceVSCodeAdapt?: (instanceId: string, mode: 'temporary' | 'permanent') => Promise<unknown>
    onWorkspaceVSCodeAdaptationModeRequest?: () => unknown | Promise<unknown>
    onWorkspaceMcpConversationLink?: (link: {
      participantId: string
      instanceId?: string
      conversationId?: string
    }) => Promise<unknown>
    onWorkspaceCanvasReport?: (report: {
      target: string
      description: string
      componentId?: string
    }) => Promise<unknown>
    onWorkspaceCanvasReportReview?: (reportId: string) => Promise<unknown>
    onWorkspaceCanvasBlockerUpdate?: (id: string, status: CanvasBlockerStatus) => Promise<unknown>
    onWorkspaceCanvasTaskCreate?: (title: string, description: string) => Promise<unknown>
    onWorkspaceCanvasTaskUpdate?: (id: string, status: CanvasTaskStatus) => Promise<unknown>
    onWorkspaceCanvasImageCreate?: (
      taskId: string,
      filename: string,
      mediaType: string,
      altText: string,
      data: Buffer,
    ) => Promise<CanvasTaskImage>
    onWorkspaceCanvasImageRead?: (
      taskId: string,
      imageId: string,
    ) => Promise<{ image: CanvasTaskImage; data: Buffer }>
    onWorkspaceCanvasIdeaCreate?: (
      title: string,
      description: string,
      componentIds: string[],
    ) => Promise<CanvasIdea>
    onWorkspaceCanvasIdeaUpdate?: (
      id: string,
      update: {
        title?: string
        description?: string
        status?: CanvasIdeaStatus
        componentIds?: string[]
        assessment?: string
      },
    ) => Promise<CanvasIdea>
    onStatusRequest?: () => Promise<any>
    onMasterSessionSourcesRequest?: () => unknown | Promise<unknown>
    /** Frozen SuperAssistant builds (SAExtensionCatalog) that a Master Session source can be pinned to. */
    onSAExtensionVersionsRequest?: () => unknown | Promise<unknown>
    /** Pin (version id) or clear (null) the SuperAssistant build of a Master Session source; applies at its next launch. */
    onMasterSessionExtensionVersionUpdate?: (
      sourceId: string,
      extensionVersion: string | null,
    ) => unknown | Promise<unknown>
    onWorkspaceJoin?: (participant: {
      id: string
      provider: string
      displayName: string
      capabilities?: string[]
    }) => unknown
    onWorkspacePresence?: (presence: {
      id: string
      status: 'online' | 'busy' | 'idle' | 'offline'
      activity?: string
    }) => unknown
    onWorkspaceMessage?: (message: { id: string; text: string }) => unknown
    onSentinelChatHistory?: () => Promise<WorkspaceInstanceChatMessage[]>
    onSentinelChatEvent?: (text: string) => Promise<WorkspaceInstanceChatMessage[]>
    onSentinelChat?: (text: string) => Promise<{
      messages: WorkspaceInstanceChatMessage[]
      launchProposal?: LaunchRequest
    }>
    onSentinelConfigGet?: () => Promise<unknown>
    onSentinelConfigUpdate?: (update: {
      brain?: 'api' | 'web' | 'local'
      targetInstanceId?: string
      localConversationId?: string
      model?: string
    }) => Promise<unknown>
    onSentinelAssimilate?: (options: {
      focus?: string
      instanceIds?: string[]
      targetAgentId?: string
      synthesizeWithBrain?: boolean
    }) => Promise<unknown>
    onSentinelSubagent?: (request: {
      action: 'launch' | 'delegate'
      target?: 'relay' | 'local'
      platformId?: string
      count?: number
      sessionMode?: 'clean' | 'authenticated' | 'chrome-profile'
      masterSessionSourceId?: string
      initialTask?: string
      assimilateContext?: boolean
      assimilateContextFirst?: boolean
      allowLowMemoryLaunch?: boolean
      instanceId?: string
      agentId?: string
      taskPrompt?: string
      task?: string
      includeAssimilatedContext?: boolean
    }) => Promise<unknown>
    onSentinelSuggestion?: (text: string) => Promise<string>
    onSentinelScan?: () => Promise<unknown>
    onSentinelConversationReview?: (agentId: string) => Promise<string>
    onWorkspaceAssign?: (assignment: { participantIds: string[]; prompt: string }) => unknown
    onWorkspaceClaim?: (participantId: string) => unknown
    onWorkspaceComplete?: (completion: {
      participantId: string
      taskId: string
      response?: string
      error?: string
    }) => unknown
    onLocalPrompt?: (
      instanceId: string,
      prompt: string,
      conversationId?: string,
      expectedModel?: string,
    ) => Promise<{
      ok: boolean
      response?: string
      error?: string
      delivery?: 'submitted' | 'unknown'
      model?: string
      conversationId?: string
      responseStatus?: 'received' | 'pending'
      verificationError?: string
      durationMs: number
    }>
    onLocalConversationOpen?: (instanceId: string, conversationId: string, model?: string) => Promise<{
      conversationId: string
      model: string
      availableModels: string[]
    }>
    onLocalAccountUpdate?: (instanceId: string, account: {
      accountLabel?: string
      accountId?: string
      conversationId?: string
    }) => unknown
    onLocalConversations?: (platformId?: string) => Promise<unknown>
    onLocalConversationHistory?: (
      instanceId: string,
      conversationId: string,
      offset: number,
      limit: number,
    ) => Promise<AntigravityConversationHistoryPage>
    onInstanceChatHistory?: (
      instanceId: string,
      conversationId: string,
      limit: number,
    ) => Promise<WorkspaceInstanceChatMessage[]>
    onInstanceChatContext?: (instanceId: string, requestedConversationId?: string) => Promise<{
      conversationId?: string
      activeConversationId?: string
      recognizedConversations?: Array<{
        conversationId: string
        title: string
        conversationUrl?: string
        activeInBrowser: boolean
        selected: boolean
        hasCapturedMessages: boolean
        capturedMessageCount: number
        workspaceMessageCount: number
        capturedAt?: string
        source: 'live-tab' | 'persisted-snapshot' | 'workspace-store' | 'sidebar-only'
      }>
      ready: boolean
      reason?: string
      observedMessages?: ConversationMessage[]
      observedCapturedAt?: string
      unassociatedConversations?: Array<{
        tabUrl: string
        tabTitle: string
        messages: ConversationMessage[]
        capturedAt: string
      }>
      snapshotError?: string
    }>
    onInstanceChatReview?: (
      instanceId: string,
      conversationId: string,
      exchangeId: string,
    ) => Promise<{
      ok: boolean
      error?: string
      messages?: WorkspaceInstanceChatMessage[]
    }>
    onInstanceLaunchHistory?: (
      instanceId: string,
      limit: number,
    ) => Promise<WorkspaceInstanceLaunchEvent[]>
    onInstanceChatSend?: (
      instanceId: string,
      text: string,
      conversationId?: string,
      expectedModel?: string,
    ) => Promise<{
      ok: boolean
      messages?: WorkspaceInstanceChatMessage[]
      error?: string
      response?: string
      delivery?: import('./WorkspaceInstanceChatStore.js').WorkspaceChatDelivery
      responseStatus?: 'received' | 'pending'
      responseState?: import('./WorkspaceInstanceChatStore.js').WorkspaceChatResponseState
      model?: string
      conversationId?: string
      persistenceWarning?: string
    }>
  } = {}

  setHandlers(h: typeof this.handlers): void {
    this.handlers = { ...this.handlers, ...h }
  }

  broadcast(event: AgentEvent): void {
    if (!this.isRunning) return
    this.eventHistory.push(event)
    if (this.eventHistory.length > 500) this.eventHistory = this.eventHistory.slice(-500)
    const msg = JSON.stringify(event)
    for (const [id, c] of this.clients) {
      if (c.ws.readyState === WebSocket.OPEN) {
        try { c.ws.send(msg) } catch { this.clients.delete(id) }
      }
    }
  }

  broadcastLocal(event: AgentEvent): void {
    if (!this.isRunning) return
    const msg = JSON.stringify(event)
    for (const [id, client] of this.clients) {
      if (!client.sameOrigin || client.ws.readyState !== WebSocket.OPEN) continue
      try {
        client.ws.send(msg)
      } catch {
        this.clients.delete(id)
      }
    }
  }

  start(): Promise<void> {
    return new Promise((resolve, reject) => {
      if (this.isRunning) { resolve(); return }

      this.httpServer = createServer((req, res) => this.handleHttp(req, res))
      this.wss = new WebSocketServer({ server: this.httpServer })

      this.wss.on('connection', (ws: WebSocket, req: IncomingMessage) => {
        const id = randomUUID()
        this.clients.set(id, { id, ws, connectedAt: Date.now(), sameOrigin: isSameOriginRequest(req) })

        const catchupEvents = this.eventHistory
          .filter(event => event.type !== 'agent-update' && event.type !== 'master-update')
          .slice(-50)
        const catchup = JSON.stringify({ type: 'catchup', events: catchupEvents, timestamp: Date.now() })
        ws.send(catchup)

        ws.on('message', (data: Buffer) => {
          try { this.handleWsMsg(id, JSON.parse(data.toString())) } catch { }
        })
        ws.on('close', () => this.clients.delete(id))
        ws.on('error', () => this.clients.delete(id))
      })

      this.httpServer.listen(this.port, this.host, () => {
        this.isRunning = true
        console.log('[WebUI] http://localhost:' + this.getListeningPort())
        // Start periodic background capture of active browser conversations
        this.startBackgroundCapture()
        resolve()
      })
      this.httpServer.on('error', reject)
    })
  }

  stop(): void {
    if (this.backgroundCaptureTimer) { clearInterval(this.backgroundCaptureTimer); this.backgroundCaptureTimer = null }
    if (this.wss) { for (const [, c] of this.clients) { try { c.ws.close() } catch { } } this.wss.close() }
    if (this.httpServer) this.httpServer.close()
    this.isRunning = false
    this.clients.clear()
  }

  getListeningPort(): number {
    const address = this.httpServer?.address()
    return address && typeof address === 'object' ? address.port : this.port
  }

  /**
   * Periodically capture browser conversations from active master sessions.
   * Runs every 3 minutes. Each capture is auto-persisted so conversations
   * survive browser close. This enables Sentinel or any agent to access
   * historical context even if no one manually clicked "Contexto".
   */
  private startBackgroundCapture(): void {
    const INTERVAL_MS = 3 * 60 * 1000 // 3 minutes
    // Initial capture after 30 seconds (give sessions time to connect)
    const initialDelay = setTimeout(() => this.runBackgroundCapture(), 30_000)
    this.backgroundCaptureTimer = setInterval(() => this.runBackgroundCapture(), INTERVAL_MS)
    // Clear the initial delay on stop
    const originalTimer = this.backgroundCaptureTimer
    const originalStop = this.stop.bind(this)
    // Store initial delay reference for cleanup
    ;(this as any)._initialCaptureDelay = initialDelay
  }

  private async runBackgroundCapture(): Promise<void> {
    try {
      const { listMasterSessionSources } = await import('../webRelay/session/MasterSessionRegistry.js')
      const { SessionBroker } = await import('../webRelay/session/SessionBroker.js')
      const { captureWebConversationSnapshot } = await import('./WebSessionConversationSnapshot.js')
      const { persistSnapshot } = await import('./WebSessionContextAggregator.js')

      const sources = listMasterSessionSources()
      let captured = 0

      for (const source of sources) {
        try {
          const status = await SessionBroker.getInstance().getMasterStatus(source.id)
          if (!status.active || !status.debugPort) continue

          const snapshot = await captureWebConversationSnapshot(status.debugPort, source.platformId, source.id)
          if (snapshot.messages.length > 0) {
            persistSnapshot(snapshot)
            captured++
            // Also persist individual tabs for multi-tab history
            if (snapshot.tabs && snapshot.tabs.length > 1) {
              for (const tab of snapshot.tabs) {
                if (tab.messages.length > 0 && tab.tabUrl !== snapshot.conversationUrl) {
                  try {
                    persistSnapshot({
                      sourceId: source.id, platformId: source.platformId,
                      conversationUrl: tab.tabUrl, messages: tab.messages,
                      capturedAt: snapshot.capturedAt, pageTitle: tab.tabTitle,
                      truncated: isCaptureCut(tab.messages), tabs: [tab],
                    })
                  } catch { /* best-effort */ }
                }
              }
            }
          }
        } catch { /* individual session failure — continue with others */ }
      }

      if (captured > 0) {
        console.log(`[WebUI] Background capture: ${captured} session(s) snapshotted`)
      }
    } catch { /* module import or overall failure — silently retry next interval */ }
  }

  private handleHttp(req: IncomingMessage, res: ServerResponse): void {
    const rawUrl = req.url || '/'
    const method = req.method || 'GET'
    const parsedUrl = new URL(rawUrl, `http://${req.headers.host || 'localhost'}`)
    const pathname = parsedUrl.pathname
    const viewParam = parsedUrl.searchParams.get('view')

    res.setHeader('Access-Control-Allow-Origin', '*')
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type')

    if (method === 'OPTIONS') { res.writeHead(204); res.end(); return }

    if (pathname === '/api/launch-operations' && method === 'GET') {
      res.setHeader('Cache-Control', 'no-store')
      if (!isSameOriginReadRequest(req)) {
        res.writeHead(403, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'Launch history requires a same-origin local request.' }))
        return
      }
      const id = parsedUrl.searchParams.get('id')
      const operation = id ? this.launchOperations.get(id) : undefined
      res.writeHead(id && !operation ? 404 : 200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(id
        ? operation ? { operation } : { error: 'Launch operation not found.' }
        : { operations: this.launchOperations.list() }))
      return
    }
    if (pathname === '/api/launch-operations/reconcile' && method === 'POST') {
      if (!isSameOriginRequest(req)) {
        res.writeHead(403, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'Launch reconciliation requires a same-origin local Web UI request.' }))
        return
      }
      this.readBody(req, body => {
        if (typeof body.operationId !== 'string' || body.inspected !== true) {
          res.writeHead(400, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({
            error: 'Confirm that you inspected the affected instance and provide its operationId.',
          }))
          return
        }
        try {
          const operation = this.launchOperations.reconcileUnknown(body.operationId)
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ operation }))
        } catch (error) {
          res.writeHead(409, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }))
        }
      })
      return
    }

    if (pathname === '/' && method === 'GET') {
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
      })
      if (viewParam === 'canvas' && WORKSPACE_CANVAS_HTML) {
        res.end(WORKSPACE_CANVAS_HTML)
      } else {
        res.end(WORKSPACE_HTML)
      }
    } else if ((pathname === '/launchDialog.js' || pathname === '/workspaceLayout.js' ||
      pathname === '/orchestratorCard.js' || pathname === '/sessionContext.js' ||
      pathname === '/workspaceCore.js' || pathname === '/workspaceComponents.js' ||
      pathname === '/projectDocs.js' || pathname === '/workspaceStyles.css') && method === 'GET') {
      try {
        const filePath = pathname.slice(1)
        const contentType = filePath.endsWith('.css') ? 'text/css' : 'application/javascript'
        const fileContent = readFileSync(join(__dirname, filePath), 'utf8')
        res.writeHead(200, { 'Content-Type': contentType, 'Cache-Control': 'no-store' })
        res.end(fileContent)
      } catch {
        res.writeHead(404)
        res.end()
      }
    } else if (pathname === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ status: 'ok', port: PORT, clients: this.clients.size }))
    } else if (pathname === '/api/workspace/activity' && method === 'GET') {
      if (!isSameOriginReadRequest(req)) {
        res.writeHead(403, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'Workspace activity requires a same-origin local Web UI request.' }))
        return
      }
      if (!this.handlers.onWorkspaceActivityRequest) {
        res.writeHead(503, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'Workspace activity is not available.' }))
        return
      }
      const afterSequence = Number(parsedUrl.searchParams.get('afterSequence') ?? 0)
      const limit = Number(parsedUrl.searchParams.get('limit') ?? 100)
      if (!Number.isSafeInteger(afterSequence) || afterSequence < 0 ||
        !Number.isInteger(limit) || limit < 1 || limit > 100) {
        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'afterSequence must be non-negative and limit must be between 1 and 100.' }))
        return
      }
      const scope = parsedUrl.searchParams.get('scope') ?? undefined
      void this.handlers.onWorkspaceActivityRequest(afterSequence, limit, scope).then(activity => {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify(activity))
      }).catch(error => {
        res.writeHead(500, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }))
      })
    } else if (pathname === '/api/workspace/mcp-endpoint' && method === 'GET') {
      res.setHeader('Cache-Control', 'no-store')
      if (!isLoopbackClient(req) || !isLoopbackHostRequest(req) ||
        (req.headers.origin !== undefined && !isSameOriginRequest(req))) {
        res.writeHead(403, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'MCP endpoint discovery is available only to trusted loopback clients.' }))
        return
      }
      if (!this.handlers.onWorkspaceMcpEndpointRequest) {
        res.writeHead(503, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'MCP endpoint discovery is not available.' }))
        return
      }
      void this.handlers.onWorkspaceMcpEndpointRequest().then(endpoint => {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify(endpoint))
      }).catch(error => {
        res.writeHead(500, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }))
      })
    } else if (pathname === '/api/workspace/mcp-connections' && method === 'GET') {
      res.setHeader('Cache-Control', 'no-store')
      if (!isSameOriginReadRequest(req)) {
        res.writeHead(403, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'MCP connection status requires a same-origin local Workspace request.' }))
        return
      }
      if (!this.handlers.onWorkspaceMcpConnectionsRequest) {
        res.writeHead(503, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'MCP connection status is not available.' }))
        return
      }
      void this.handlers.onWorkspaceMcpConnectionsRequest().then(status => {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify(status))
      }).catch(error => {
        res.writeHead(500, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }))
      })
    } else if (pathname === '/api/workspace/mcp-join-requests' && method === 'GET') {
      res.setHeader('Cache-Control', 'no-store')
      if (!isSameOriginReadRequest(req)) {
        res.writeHead(403, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'Pending MCP join requests require a same-origin Workspace request.' }))
        return
      }
      if (!this.handlers.onWorkspaceMcpJoinRequestsRequest) {
        res.writeHead(503, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'MCP join requests are not available.' }))
        return
      }
      void Promise.resolve(this.handlers.onWorkspaceMcpJoinRequestsRequest()).then(requests => {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
        res.end(JSON.stringify({ requests }))
      }).catch(error => {
        res.writeHead(500, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }))
      })
    } else if (pathname === '/api/workspace/vscode-adaptation-mode' && method === 'GET') {
      res.setHeader('Cache-Control', 'no-store')
      if (!isTrustedLocalMachineRequest(req)) {
        res.writeHead(403, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'VS Code adaptation settings are available only to local clients.' }))
        return
      }
      if (!this.handlers.onWorkspaceVSCodeAdaptationModeRequest) {
        res.writeHead(503, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'VS Code adaptation settings are not available.' }))
        return
      }
      void Promise.resolve(this.handlers.onWorkspaceVSCodeAdaptationModeRequest()).then(mode => {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
        res.end(JSON.stringify(mode))
      }).catch(error => {
        res.writeHead(500, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }))
      })
    } else if (pathname === '/api/workspace/vscode-adapt' && method === 'POST') {
      res.setHeader('Cache-Control', 'no-store')
      if (!isSameOriginRequest(req) || !isTrustedLocalMachineRequest(req)) {
        res.writeHead(403, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'Adapting VS Code requires a same-origin local Workspace request.' }))
        return
      }
      this.readBody(req, body => {
        const fail = (status: number, error: string) => {
          res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
          res.end(JSON.stringify({ error }))
        }
        if (body === null || typeof body !== 'object' || Array.isArray(body) ||
          typeof body.instanceId !== 'string' || !body.instanceId.trim() ||
          (body.mode !== 'temporary' && body.mode !== 'permanent') ||
          !this.handlers.onWorkspaceVSCodeAdapt) {
          fail(400, 'A detected VS Code instance and valid adaptation mode are required.')
          return
        }
        void this.handlers.onWorkspaceVSCodeAdapt(body.instanceId.trim(), body.mode).then(result => {
          res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
          res.end(JSON.stringify(result))
        }).catch(error => {
          const status = error instanceof Error && 'status' in error &&
            typeof error.status === 'number' ? error.status : 500
          fail(status, error instanceof Error ? error.message : String(error))
        })
      })
    } else if ([
      '/api/workspace/mcp-safe-mode',
      '/api/workspace/mcp-join-requests/create',
      '/api/workspace/mcp-join-requests/poll',
      '/api/workspace/mcp-join-requests/register',
      '/api/workspace/mcp-join-requests/presence',
      '/api/workspace/extension-tool',
      '/api/workspace/mcp-join-requests/approve',
      '/api/workspace/mcp-join-requests/deny',
    ].includes(pathname) && method === 'POST') {
      res.setHeader('Cache-Control', 'no-store')
      const machineRequest = pathname.endsWith('/create') || pathname.endsWith('/poll') ||
        pathname.endsWith('/register') || pathname.endsWith('/presence') ||
        pathname === '/api/workspace/extension-tool'
      if (machineRequest ? !isTrustedLocalMachineRequest(req) : !isSameOriginRequest(req)) {
        res.writeHead(403, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: machineRequest
          ? 'Workspace extension and join requests are available only to a trusted local client.'
          : 'Approving or denying MCP join requests requires a same-origin Workspace request.' }))
        return
      }
      this.readBody(req, body => {
        const fail = (status: number, error: string) => {
          res.writeHead(status, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error }))
        }
        const succeed = (value: unknown) => {
          res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
          res.end(JSON.stringify(value))
        }
        if (body === null || typeof body !== 'object' || Array.isArray(body)) {
          fail(400, 'A JSON object is required.')
          return
        }
        if (pathname === '/api/workspace/extension-tool') {
          if (typeof body.accessToken !== 'string' || !body.accessToken ||
            typeof body.toolName !== 'string' ||
            body.args === null || typeof body.args !== 'object' || Array.isArray(body.args) ||
            !this.handlers.onWorkspaceExtensionTool) {
            fail(400, 'A valid access token, Workspace tool name, and argument object are required.')
            return
          }
          void Promise.resolve(this.handlers.onWorkspaceExtensionTool(
            body.accessToken,
            body.toolName,
            body.args as Record<string, unknown>,
          )).then(succeed).catch(error => {
            const status = error instanceof Error && 'status' in error &&
              typeof error.status === 'number' ? error.status : 400
            fail(status, error instanceof Error ? error.message : String(error))
          })
          return
        }
        if (pathname === '/api/workspace/mcp-safe-mode') {
          if (typeof body.enabled !== 'boolean' || !this.handlers.onWorkspaceMcpSafeModeUpdate) {
            fail(400, 'A boolean enabled value is required to update Workspace Safe Mode.')
            return
          }
          void Promise.resolve(this.handlers.onWorkspaceMcpSafeModeUpdate(body.enabled))
            .then(succeed)
            .catch(error => fail(400, error instanceof Error ? error.message : String(error)))
          return
        }
        if (pathname.endsWith('/create')) {
          if (typeof body.participantId !== 'string' || typeof body.provider !== 'string' ||
            typeof body.displayName !== 'string' ||
            (body.capabilities !== undefined &&
              (!Array.isArray(body.capabilities) ||
                body.capabilities.some((capability: unknown) => typeof capability !== 'string'))) ||
            !this.handlers.onWorkspaceMcpJoinRequestCreate) {
            fail(400, 'A participant ID, provider, display name, and supported permissions are required.')
            return
          }
          void Promise.resolve().then(() => this.handlers.onWorkspaceMcpJoinRequestCreate!({
            participantId: body.participantId,
            provider: body.provider,
            displayName: body.displayName,
            ...(Array.isArray(body.capabilities) ? { capabilities: body.capabilities } : {}),
          })).then(succeed).catch(error => {
            const status = error instanceof Error && 'status' in error &&
              typeof error.status === 'number' ? error.status : 400
            fail(status, error instanceof Error ? error.message : String(error))
          })
          return
        }
        if (pathname.endsWith('/presence')) {
          if (typeof body.accessToken !== 'string' || !body.accessToken ||
            (body.status !== 'online' && body.status !== 'offline') ||
            (body.revokeAccess !== undefined && typeof body.revokeAccess !== 'boolean') ||
            (body.revokeAccess === true && body.status !== 'offline') ||
            !this.handlers.onWorkspaceMcpJoinPresence) {
            fail(400, 'A valid access token, online/offline status, and optional offline-only revocation are required.')
            return
          }
          void Promise.resolve()
            .then(() => this.handlers.onWorkspaceMcpJoinPresence!(
              body.accessToken,
              body.status,
              body.revokeAccess === true,
            ))
            .then(succeed)
            .catch(error => {
              const status = error instanceof Error && 'status' in error &&
                typeof error.status === 'number' ? error.status : 400
              fail(status, error instanceof Error ? error.message : String(error))
            })
          return
        }
        if (pathname.endsWith('/register')) {
          if (typeof body.accessToken !== 'string' || !body.accessToken ||
            !this.handlers.onWorkspaceMcpJoinRegister) {
            fail(400, 'A valid approved Workspace access token is required.')
            return
          }
          void Promise.resolve()
            .then(() => this.handlers.onWorkspaceMcpJoinRegister!(body.accessToken))
            .then(succeed)
            .catch(error => {
              const status = error instanceof Error && 'status' in error &&
                typeof error.status === 'number' ? error.status : 400
              fail(status, error instanceof Error ? error.message : String(error))
            })
          return
        }
        if (pathname.endsWith('/poll')) {
          if (typeof body.requestId !== 'string' || typeof body.requestSecret !== 'string' ||
            !this.handlers.onWorkspaceMcpJoinRequestPoll) {
            fail(400, 'A valid MCP join request ticket is required.')
            return
          }
          void Promise.resolve(
            this.handlers.onWorkspaceMcpJoinRequestPoll(body.requestId, body.requestSecret),
          ).then(succeed).catch(error => {
            fail(400, error instanceof Error ? error.message : String(error))
          })
          return
        }
        if (typeof body.requestId !== 'string' || !body.requestId ||
          (pathname.endsWith('/approve') &&
            (!Array.isArray(body.capabilities) ||
              body.capabilities.some((capability: unknown) => typeof capability !== 'string') ||
              !this.handlers.onWorkspaceMcpJoinRequestApprove)) ||
          (pathname.endsWith('/deny') && !this.handlers.onWorkspaceMcpJoinRequestDeny)) {
          fail(400, 'A pending MCP join request and valid decision are required.')
          return
        }
        const operation = pathname.endsWith('/approve')
          ? this.handlers.onWorkspaceMcpJoinRequestApprove!(body.requestId, body.capabilities)
          : this.handlers.onWorkspaceMcpJoinRequestDeny!(body.requestId)
        void Promise.resolve(operation).then(succeed).catch(error => {
          const status = error instanceof Error && 'status' in error &&
            typeof error.status === 'number' ? error.status : 400
          fail(status, error instanceof Error ? error.message : String(error))
        })
      })
    } else if (pathname === '/api/workspace/mcp-conversations' && method === 'GET') {
      res.setHeader('Cache-Control', 'no-store')
      if (!isSameOriginReadRequest(req)) {
        res.writeHead(403, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'Local conversation choices require a same-origin Workspace request.' }))
        return
      }
      if (!this.handlers.onWorkspaceMcpConversationOptions) {
        res.writeHead(503, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'Local conversation choices are not available.' }))
        return
      }
      void this.handlers.onWorkspaceMcpConversationOptions().then(options => {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
        res.end(JSON.stringify(options))
      }).catch(error => {
        res.writeHead(500, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }))
      })
    } else if ([
      '/api/workspace/mcp-invite',
      '/api/workspace/mcp-revoke',
      '/api/workspace/mcp-access/update',
      '/api/workspace/mcp-conversation-link',
    ].includes(pathname) && method === 'POST') {
      res.setHeader('Cache-Control', 'no-store')
      if (!isSameOriginRequest(req)) {
        res.writeHead(403, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'MCP access changes require a same-origin local Workspace request.' }))
        return
      }
      this.readBody(req, body => {
        const fail = (status: number, error: string) => {
          res.writeHead(status, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error }))
        }
        const succeed = (value: unknown) => {
          res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
          res.end(JSON.stringify(value))
        }
        if (pathname === '/api/workspace/mcp-invite') {
          if (!Array.isArray(body.capabilities) ||
            body.capabilities.some((capability: unknown) => typeof capability !== 'string') ||
            !this.handlers.onWorkspaceMcpInviteCreate) {
            fail(400, 'Choose one or more valid Workspace MCP permissions.')
            return
          }
          void Promise.resolve(this.handlers.onWorkspaceMcpInviteCreate(body.capabilities))
            .then(succeed)
            .catch(error => {
              const status = error instanceof Error && 'status' in error &&
                typeof error.status === 'number' ? error.status : 400
              fail(status, error instanceof Error ? error.message : String(error))
            })
          return
        }
        if (pathname === '/api/workspace/mcp-access/update') {
          if (typeof body.participantId !== 'string' || !body.participantId.trim() ||
            !Array.isArray(body.capabilities) ||
            body.capabilities.some((capability: unknown) => typeof capability !== 'string') ||
            !this.handlers.onWorkspaceMcpAccessUpdate) {
            fail(400, 'A connected participant and one or more valid permissions are required.')
            return
          }
          void Promise.resolve(this.handlers.onWorkspaceMcpAccessUpdate(
            body.participantId.trim(),
            body.capabilities,
          )).then(succeed).catch(error => {
            const status = error instanceof Error && 'status' in error &&
              typeof error.status === 'number' ? error.status : 500
            fail(status, error instanceof Error ? error.message : String(error))
          })
          return
        }
        if (pathname === '/api/workspace/mcp-revoke') {
          if (typeof body.participantId !== 'string' || !body.participantId.trim() ||
            !this.handlers.onWorkspaceMcpAccessRevoke) {
            fail(400, 'A connected participant ID is required.')
            return
          }
          void Promise.resolve(this.handlers.onWorkspaceMcpAccessRevoke(body.participantId.trim()))
            .then(succeed)
            .catch(error => {
              const status = error instanceof Error && 'status' in error &&
                typeof error.status === 'number' ? error.status : 500
              fail(status, error instanceof Error ? error.message : String(error))
            })
          return
        }
        if (typeof body.participantId !== 'string' || !body.participantId.trim() ||
          !this.handlers.onWorkspaceMcpConversationLink) {
          fail(400, 'A participant with conversation permissions is required.')
          return
        }
        void this.handlers.onWorkspaceMcpConversationLink({
          participantId: body.participantId.trim(),
          ...(typeof body.instanceId === 'string' ? { instanceId: body.instanceId } : {}),
          ...(typeof body.conversationId === 'string' ? { conversationId: body.conversationId } : {}),
        }).then(succeed).catch(error => fail(400, error instanceof Error ? error.message : String(error)))
      })
    } else if (pathname === '/api/workspace/orchestrator-history' && method === 'GET') {
      if (!isSameOriginReadRequest(req)) {
        res.writeHead(403, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'Orchestrator history requires a same-origin local Web UI request.' }))
        return
      }
      if (!this.handlers.onWorkspaceOrchestratorHistoryRequest) {
        res.writeHead(503, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'Orchestrator history is not available.' }))
        return
      }
      const limit = Number(parsedUrl.searchParams.get('limit') ?? 8)
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 20) {
        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'limit must be an integer between 1 and 20.' }))
        return
      }
      void this.handlers.onWorkspaceOrchestratorHistoryRequest(limit).then(history => {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
        res.end(JSON.stringify(history))
      }).catch(error => {
        res.writeHead(500, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }))
      })
    } else if (pathname === '/api/master-sessions' && method === 'GET') {
      res.setHeader('Cache-Control', 'no-store')
      if (!isSameOriginReadRequest(req)) {
        res.writeHead(403, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'Master Session sources require a same-origin local Web UI request.' }))
        return
      }
      if (!this.handlers.onMasterSessionSourcesRequest) {
        res.writeHead(503, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'Master Session sources are not available.' }))
        return
      }
      void Promise.resolve(this.handlers.onMasterSessionSourcesRequest()).then(sources => {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ masterSessions: sources }))
      }).catch(error => {
        res.writeHead(500, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }))
      })
    } else if (pathname === '/api/sa-extension-versions' && method === 'GET') {
      res.setHeader('Cache-Control', 'no-store')
      if (!isSameOriginReadRequest(req)) {
        res.writeHead(403, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'SuperAssistant extension versions require a same-origin local Web UI request.' }))
        return
      }
      if (!this.handlers.onSAExtensionVersionsRequest) {
        res.writeHead(503, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'SuperAssistant extension versions are not available.' }))
        return
      }
      const listVersions = this.handlers.onSAExtensionVersionsRequest
      // Promise.resolve().then(...) turns a synchronous throw from the handler into the 500 below.
      void Promise.resolve().then(() => listVersions()).then(versions => {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ extensionVersions: versions }))
      }).catch(error => {
        res.writeHead(500, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }))
      })
    } else if (pathname === '/api/master-sessions/extension-version' && method === 'POST') {
      if (!isSameOriginRequest(req)) {
        res.writeHead(403, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'Changing a Master Session extension version requires a same-origin local Web UI request.' }))
        return
      }
      this.readBody(req, body => {
        // extensionVersion must be sent explicitly (a version id, or null to clear the pin): an omitted
        // field is a malformed request, never a silent "clear".
        if (
          typeof body.sourceId !== 'string' || !body.sourceId.trim() || body.sourceId.length > 100 ||
          (body.extensionVersion !== null &&
            (typeof body.extensionVersion !== 'string' || body.extensionVersion.length > 100))
        ) {
          res.writeHead(400, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({
            error: 'sourceId (string) and extensionVersion (a version id, or null to clear the pin) are required.',
          }))
          return
        }
        const updateVersion = this.handlers.onMasterSessionExtensionVersionUpdate
        if (!updateVersion) {
          res.writeHead(503, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: 'Master Session extension versions are not available.' }))
          return
        }
        // Promise.resolve().then(...): the registry setter throws synchronously, and a throw inside this
        // readBody callback would be swallowed by readBody's catch-all and answered with the wrong error.
        void Promise.resolve().then(
          () => updateVersion(body.sourceId, body.extensionVersion),
        ).then(masterSession => {
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ ok: true, masterSession }))
        }).catch(error => {
          // The inputs are the only realistic failure here (unknown source, unknown or malformed
          // version), so the message goes back as a 400 the UI can show as-is.
          res.writeHead(400, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }))
        })
      })
    } else if (pathname === '/api/status' && this.handlers.onStatusRequest) {
      void this.handlers.onStatusRequest().then(s => {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify(s))
      }).catch(e => {
        res.writeHead(500, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: String(e) }))
      })
    } else if (pathname === '/api/workspace/local-conversations' && method === 'GET') {
      if (!isSameOriginReadRequest(req)) {
        res.writeHead(403, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'Local conversation scanning requires a same-origin local request.' }))
        return
      }
      if (!this.handlers.onLocalConversations) {
        res.writeHead(503, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'Local conversation scanning is not available.' }))
        return
      }
      const platformFilter = parsedUrl.searchParams.get('platform') || undefined
      void this.handlers.onLocalConversations(platformFilter).then(result => {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify(result))
      }).catch(error => {
        res.writeHead(500, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }))
      })
    } else if (pathname === '/api/workspace/local-conversation/history' && method === 'GET') {
      if (!isSameOriginReadRequest(req)) {
        res.writeHead(403, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'Local conversation history requires a same-origin local request.' }))
        return
      }
      if (!this.handlers.onLocalConversationHistory) {
        res.writeHead(503, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'Local conversation history is not available.' }))
        return
      }
      const instanceId = parsedUrl.searchParams.get('instanceId')
      const conversationId = parsedUrl.searchParams.get('conversationId')
      const rawOffset = parsedUrl.searchParams.get('offset')
      const rawLimit = parsedUrl.searchParams.get('limit')
      const offset = rawOffset === null ? 0 : Number(rawOffset)
      const limit = rawLimit === null ? 50 : Number(rawLimit)
      if (!instanceId || !conversationId ||
        (rawOffset !== null && !/^\d+$/.test(rawOffset)) ||
        (rawLimit !== null && !/^\d+$/.test(rawLimit)) ||
        !Number.isSafeInteger(offset) || offset > 20_000 ||
        !Number.isInteger(limit) || limit < 1 || limit > 100) {
        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'instanceId and conversationId are required; offset must be 0-20000 and limit 1-100.' }))
        return
      }
      void this.handlers.onLocalConversationHistory(instanceId, conversationId, offset, limit).then(result => {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
        res.end(JSON.stringify(result))
      }).catch(error => {
        res.writeHead(500, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }))
      })
    } else if (pathname === '/api/workspace/sentinel-chat' && method === 'GET') {
      if (!isSameOriginReadRequest(req)) {
        res.writeHead(403, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'Sentinel chat history requires a same-origin local request.' }))
        return
      }
      if (!this.handlers.onSentinelChatHistory) {
        res.writeHead(503, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'Sentinel chat history is not available.' }))
        return
      }
      void this.handlers.onSentinelChatHistory().then(messages => {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
        res.end(JSON.stringify({ messages }))
      }).catch(error => {
        res.writeHead(500, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }))
      })
    } else if (pathname === '/api/workspace/sentinel-config' && method === 'GET') {
      if (!isSameOriginReadRequest(req)) {
        res.writeHead(403, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'Sentinel configuration requires a same-origin local request.' }))
        return
      }
      if (!this.handlers.onSentinelConfigGet) {
        res.writeHead(503, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'Sentinel configuration is not available.' }))
        return
      }
      void this.handlers.onSentinelConfigGet().then(config => {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
        res.end(JSON.stringify(config))
      }).catch(error => {
        res.writeHead(500, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }))
      })
    } else if (pathname === '/api/workspace/instance-chat' && method === 'GET') {
      if (!isSameOriginReadRequest(req)) {
        res.writeHead(403, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'Instance chat history requires a same-origin local request.' }))
        return
      }
      const instanceId = parsedUrl.searchParams.get('instanceId')?.trim()
      const conversationId = parsedUrl.searchParams.get('conversationId')?.trim() || 'main'
      const limit = Number(parsedUrl.searchParams.get('limit') ?? 200)
      if (!instanceId || instanceId.length > 150 || conversationId.length > 200 ||
        !Number.isInteger(limit) || limit < 1 || limit > 200) {
        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'instanceId and a valid conversationId/limit are required.' }))
        return
      }
      if (!this.handlers.onInstanceChatHistory) {
        res.writeHead(503, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'Instance chat history is not available.' }))
        return
      }
      void this.handlers.onInstanceChatHistory(instanceId, conversationId, limit).then(messages => {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ messages }))
      }).catch(error => {
        res.writeHead(500, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }))
      })
    } else if (pathname === '/api/workspace/instance-chat/context' && method === 'GET') {
      if (!isSameOriginReadRequest(req)) {
        res.writeHead(403, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'Instance chat context requires a same-origin local request.' }))
        return
      }
      const instanceId = parsedUrl.searchParams.get('instanceId')?.trim()
      const conversationId = parsedUrl.searchParams.get('conversationId')?.trim() || undefined
      if (!instanceId || instanceId.length > 150 || (conversationId && conversationId.length > 200)) {
        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'A valid instanceId is required.' }))
        return
      }
      if (!this.handlers.onInstanceChatContext) {
        res.writeHead(503, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'Instance chat context is not available.' }))
        return
      }
      void this.handlers.onInstanceChatContext(instanceId, conversationId).then(context => {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
        res.end(JSON.stringify(context))
      }).catch(error => {
        res.writeHead(500, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }))
      })
    } else if (pathname === '/api/workspace/web-session-context' && method === 'GET') {
      if (!isSameOriginReadRequest(req)) {
        res.writeHead(403, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'Web session context requires a same-origin local request.' }))
        return
      }
      const sourceId = parsedUrl.searchParams.get('sourceId')?.trim()
      const conversationId = parsedUrl.searchParams.get('conversationId')?.trim() || undefined
      if (!sourceId || sourceId.length > 100 || (conversationId && conversationId.length > 200)) {
        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'A valid sourceId is required.' }))
        return
      }
      void import('./WebSessionContextAggregator.js').then(async ({ getWebSessionContext }) => {
        const context = await getWebSessionContext(sourceId, conversationId ? { conversationId } : undefined)
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
        res.end(JSON.stringify(context))
      }).catch(error => {
        res.writeHead(500, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }))
      })
    } else if (pathname === '/api/workspace/web-session-snapshot' && method === 'GET') {
      if (!isSameOriginReadRequest(req)) {
        res.writeHead(403, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'Web session snapshot requires a same-origin local request.' }))
        return
      }
      const sourceId = parsedUrl.searchParams.get('sourceId')?.trim()
      if (!sourceId || sourceId.length > 100) {
        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'A valid sourceId is required.' }))
        return
      }
      void (async () => {
        try {
          const { getMasterSessionSource } = await import('../webRelay/session/MasterSessionRegistry.js')
          const { SessionBroker } = await import('../webRelay/session/SessionBroker.js')
          const source = getMasterSessionSource(sourceId)
          const status = await SessionBroker.getInstance().getMasterStatus(sourceId)
          if (!status.active || status.debugPort === null) {
            res.writeHead(409, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ error: 'La sesión no está activa. Ábrela primero para capturar la conversación.' }))
            return
          }
          const { captureWebConversationSnapshot } = await import('./WebSessionConversationSnapshot.js')
          const snapshot = await captureWebConversationSnapshot(status.debugPort, source.platformId, sourceId)
          res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
          res.end(JSON.stringify(snapshot))
        } catch (error) {
          res.writeHead(500, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }))
        }
      })()
    } else if (pathname === '/api/workspace/web-sessions-overview' && method === 'GET') {
      if (!isSameOriginReadRequest(req)) {
        res.writeHead(403, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'Web sessions overview requires a same-origin local request.' }))
        return
      }
      void import('./WebSessionContextAggregator.js').then(async ({ getWebSessionsOverview }) => {
        const sessions = await getWebSessionsOverview()
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
        res.end(JSON.stringify({ sessions }))
      }).catch(error => {
        res.writeHead(500, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }))
      })
    } else if (pathname === '/api/workspace/web-session-context/copy' && method === 'GET') {
      if (!isSameOriginReadRequest(req)) {
        res.writeHead(403, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'Same-origin request required.' }))
        return
      }
      const sourceId = parsedUrl.searchParams.get('sourceId')?.trim()
      const conversationId = parsedUrl.searchParams.get('conversationId')?.trim() || undefined
      if (!sourceId || sourceId.length > 100 || (conversationId && conversationId.length > 200)) {
        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'A valid sourceId is required.' }))
        return
      }
      void import('./WebSessionContextAggregator.js').then(async ({ getWebSessionContext, generateCopyableContext }) => {
        const context = await getWebSessionContext(sourceId, conversationId ? { conversationId } : undefined)
        const text = generateCopyableContext(context)
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
        res.end(JSON.stringify({ text }))
      }).catch(error => {
        res.writeHead(500, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }))
      })
    } else if (pathname === '/api/workspace/instance-context' && method === 'GET') {
      // Generic context for ANY instance type (relay, local, master)
      if (!isSameOriginReadRequest(req)) {
        res.writeHead(403, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'Same-origin request required.' }))
        return
      }
      const instanceId = parsedUrl.searchParams.get('instanceId')?.trim()
      const requestedConversationId = parsedUrl.searchParams.get('conversationId')?.trim() || undefined
      if (!instanceId || instanceId.length > 150 || (requestedConversationId && requestedConversationId.length > 200)) {
        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'A valid instanceId is required.' }))
        return
      }
      // For master sessions, delegate to the full aggregator
      if (instanceId.startsWith('master-session:')) {
        const sourceId = instanceId.slice('master-session:'.length)
        void import('./WebSessionContextAggregator.js').then(async ({ getWebSessionContext }) => {
          const context = await getWebSessionContext(sourceId, requestedConversationId ? { conversationId: requestedConversationId } : undefined)
          res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
          res.end(JSON.stringify(context))
        }).catch(error => {
          res.writeHead(500, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }))
        })
        return
      }
      // For relay/local instances: chat store + local manager + journal + lienzo
      void (async () => {
        try {
          const [chatStore, canvas, relayRunner, snapshotStore, localMgrMod, journalMod] = await Promise.all([
            import('./WorkspaceInstanceChatStore.js'),
            import('../collaboration/ProjectCanvasStore.js'),
            import('../webRelay/orchestration/MultiAgentRunner.js'),
            import('./WebSessionContextAggregator.js'),
            import('../localInstances/LocalInstanceManager.js'),
            import('../webRelay/WorkspaceContextJournal.js'),
          ])
          const agent = relayRunner.listAgents().find(candidate => candidate.agentId === instanceId)
          const localInst = localMgrMod.getLocalInstanceManager().getInstance(instanceId) ??
            localMgrMod.getLocalInstanceManager().listInstances().find(inst => inst.id === instanceId)
          const conversations = await chatStore.workspaceInstanceChatStore.listConversations({ instanceId, limit: 10 })
          const latestConversation = conversations[0]
          const previousSnapshots = snapshotStore.getPersistedSnapshots(instanceId)
          let lienzoTasks: any[] = []
          let sharedActiveTasks: any[] = []
          let lienzoBlockers: any[] = []
          try {
            const register = await canvas.readProjectCanvasRegister()
            lienzoTasks = register.tasks.filter((t: any) =>
              t.updatedBy?.includes(instanceId) ||
              t.description?.includes(instanceId),
            )
            sharedActiveTasks = register.tasks
              .filter((t: any) =>
                t.status !== 'completed' &&
                !t.updatedBy?.includes(instanceId) &&
                !t.description?.includes(instanceId),
              )
              .slice(0, 8)
            lienzoBlockers = register.blockers.filter((b: any) =>
              b.updatedBy?.includes(instanceId) ||
              b.description?.includes(instanceId) ||
              b.target?.includes(instanceId),
            )
          } catch { /* no lienzo */ }
          let journalEvents: any[] = []
          try {
            journalEvents = await journalMod.workspaceContextJournal.search(instanceId, 0, 30)
          } catch { /* no journal */ }
          const isLocal = Boolean(localInst) || instanceId.startsWith('local-')
          const active = isLocal
            ? localInst?.status === 'ready' || localInst?.status === 'starting'
            : agent?.status === 'ready' && typeof agent.debugPort === 'number' && agent.debugPort > 0
          const platformId = localInst?.platformId || agent?.platformId || latestConversation?.platformId ||
            previousSnapshots[0]?.platformId || (isLocal ? 'local' : 'unknown')
          let activeConversationId: string | undefined = isLocal
            ? (localInst?.conversationId || latestConversation?.conversationId)
            : undefined
          let conversationId: string | undefined = requestedConversationId || activeConversationId
          let capturedSnapshot: ConversationSnapshot | null = null
          let liveSnapshot: ConversationSnapshot | null = null
          let snapshotError: string | undefined
          if (!isLocal && active && agent?.debugPort) {
            try {
              const { getActiveWebConversationId } = await import('../webRelay/WebRelayProvider.js')
              activeConversationId = await getActiveWebConversationId(agent.debugPort, agent.platformId)
              if (!requestedConversationId) {
                conversationId = activeConversationId
              }
            } catch (error) {
              if (!requestedConversationId) {
                snapshotError = error instanceof Error ? error.message : String(error)
              }
            }
            try {
              const { getWebConversationIdFromUrl } = await import('../webRelay/WebRelayProvider.js')
              const { captureWebConversationSnapshot, resolveSnapshotConversation } = await import('./WebSessionConversationSnapshot.js')
              const captured = await captureWebConversationSnapshot(agent.debugPort, agent.platformId, instanceId)
              capturedSnapshot = captured
              try {
                snapshotStore.persistSnapshotWithTabs(captured)
              } catch (error) {
                snapshotError = `La conversación se reconoció, pero no se pudo guardar el snapshot: ${error instanceof Error ? error.message : String(error)}`
              }
              const targetConvId = requestedConversationId || activeConversationId
              if (targetConvId) {
                const persistedAfterCapture = snapshotStore.getPersistedSnapshots(instanceId)
                const persistedSelection = resolveSnapshotConversation(
                  persistedAfterCapture,
                  agent.platformId,
                  getWebConversationIdFromUrl,
                  targetConvId,
                )
                const liveSelection = resolveSnapshotConversation(
                  [captured],
                  agent.platformId,
                  getWebConversationIdFromUrl,
                  targetConvId,
                )
                const chosenMatch = (persistedSelection.match && persistedSelection.match.tab.messages.length > 0)
                  ? persistedSelection.match
                  : (liveSelection.match ?? persistedSelection.match)
                if (chosenMatch) {
                  conversationId = chosenMatch.conversationId
                  liveSnapshot = {
                    ...chosenMatch.snapshot,
                    conversationUrl: chosenMatch.tab.tabUrl,
                    messages: chosenMatch.tab.messages,
                    pageTitle: chosenMatch.tab.tabTitle,
                    truncated: isCaptureCut(chosenMatch.tab.messages),
                    tabs: [chosenMatch.tab],
                  }
                } else if (!requestedConversationId) {
                  snapshotError ??= `No se encontró la conversación activa "${targetConvId}" dentro de las pestañas capturadas.`
                }
              }
            } catch (error) {
              if (!requestedConversationId) {
                snapshotError ??= error instanceof Error ? error.message : String(error)
              }
            }
          }
          const allConversations = snapshotStore.getPersistedSnapshots(instanceId)
          if (!isLocal && (!liveSnapshot || !active)) {
            const { getWebConversationIdFromUrl } = await import('../webRelay/WebRelayProvider.js')
            const { resolveSnapshotConversation } = await import('./WebSessionConversationSnapshot.js')
            const selection = resolveSnapshotConversation(
              allConversations,
              platformId,
              getWebConversationIdFromUrl,
              requestedConversationId,
            )
            if (selection.match && selection.match.conversationId !== 'main' &&
              selection.match.conversationId !== 'new') {
              conversationId = selection.match.conversationId
              liveSnapshot ??= {
                ...selection.match.snapshot,
                conversationUrl: selection.match.tab.tabUrl,
                messages: selection.match.tab.messages,
                pageTitle: selection.match.tab.tabTitle,
                truncated: isCaptureCut(selection.match.tab.messages),
                tabs: [selection.match.tab],
              }
            } else if (selection.ambiguous && !requestedConversationId) {
              const latestReliable = allConversations.find(s => {
                const cid = getWebConversationIdFromUrl(platformId, s.conversationUrl)
                return cid && cid !== 'main' && cid !== 'new'
              })
              if (latestReliable) {
                conversationId = getWebConversationIdFromUrl(platformId, latestReliable.conversationUrl)
                liveSnapshot ??= latestReliable
              } else {
                snapshotError = 'Hay varias conversaciones guardadas para esta instancia y no se seleccionó una automáticamente.'
              }
            } else if (selection.match && !requestedConversationId) {
              snapshotError = 'El snapshot guardado no contiene un ID confiable; se conserva como contexto no asociado.'
            } else if (!allConversations.length && conversations.length === 1) {
              conversationId = latestConversation?.conversationId
            }
          }
          const { getWebConversationIdFromUrl } = await import('../webRelay/WebRelayProvider.js')
          const recognizedConversations = isLocal
            ? []
            : snapshotStore.buildRecognizedConversations({
                platformId,
                getConversationIdFromUrl: getWebConversationIdFromUrl,
                activeConversationId: activeConversationId || undefined,
                selectedConversationId: conversationId || undefined,
                liveCaptured: capturedSnapshot || liveSnapshot,
                persistedSnapshots: allConversations,
                workspaceConversations: conversations,
              })
          const effectiveConvId = conversationId
          const chatHistory = effectiveConvId
            ? await chatStore.workspaceInstanceChatStore.list(instanceId, effectiveConvId, 50)
            : []
          const lastTs = chatHistory.length > 0 ? chatHistory[chatHistory.length - 1].timestamp : null
          const browserMessageCount = liveSnapshot
            ? (liveSnapshot.tabs || [liveSnapshot]).reduce((total, tab) => total + tab.messages.length, 0)
            : 0
          const instanceRole = isLocal ? 'local' : (agent?.role || 'worker')
          const sessionName = localInst
            ? `${localInst.platformName}${localInst.workingDirectory ? ` · ${localInst.workingDirectory.split(/[\\/]/).pop()}` : ''}`
            : agent
              ? `${agent.role || 'Relay'} · ${agent.platformId}`
              : instanceId
          const session = {
            id: instanceId,
            name: sessionName,
            platformId,
            role: instanceRole,
            active: Boolean(active),
            authenticated: isLocal ? true : agent?.sessionMode === 'authenticated',
            sessionMode: isLocal ? 'local' : (agent?.sessionMode || 'unknown'),
          }
          res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
          res.end(JSON.stringify({
            session,
            role: instanceRole,
            conversationId: conversationId || null,
            activeConversationId: activeConversationId || null,
            selectedConversationId: conversationId || null,
            recognizedConversations,
            chatHistory,
            journalEvents,
            lienzoTasks,
            lienzoBlockers,
            sharedActiveTasks,
            liveSnapshot,
            allConversations,
            ...(snapshotError ? { snapshotError } : {}),
            contextSummary: [
              `${session.name} (${session.platformId})`,
              active ? '· instancia activa' : `· instancia ${localInst?.status || agent?.status || 'inactiva'}`,
              `· ${chatHistory.length} mensajes en Workspace`,
              ...(browserMessageCount ? [`· ${browserMessageCount} mensajes visibles en el navegador`] : []),
              ...(journalEvents.length ? [`· ${journalEvents.length} eventos en Journal`] : []),
              ...(allConversations.length ? [`· ${allConversations.length} snapshots guardados`] : []),
              ...(lienzoTasks.length ? [`· ${lienzoTasks.length} tareas en Lienzo`] : []),
              ...(snapshotError ? ['· no se pudo confirmar la conversación abierta'] : []),
            ].join(' '),
            lastActivity: lastTs ? new Date(lastTs).toISOString() : (localInst?.startedAt ? new Date(localInst.startedAt).toISOString() : null),
            canResume: chatHistory.length > 0 || browserMessageCount > 0 ||
              allConversations.length > 0 || lienzoTasks.length > 0 || journalEvents.length > 0,
          }))
        } catch (error) {
          res.writeHead(500, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }))
        }
      })()
    } else if (pathname === '/api/workspace/instance-context/handoff' && method === 'GET') {
      if (!isSameOriginReadRequest(req)) {
        res.writeHead(403, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'Same-origin request required.' }))
        return
      }
      const instanceId = parsedUrl.searchParams.get('instanceId')?.trim() || ''
      const requestedConversationId = parsedUrl.searchParams.get('conversationId')?.trim() || undefined
      const modeParam = (parsedUrl.searchParams.get('mode')?.trim() || 'compact-bar') as 'compact-bar' | 'sentinel-verify' | 'canvas-brief' | 'full'
      const targetInstanceId = parsedUrl.searchParams.get('targetInstanceId')?.trim() || undefined
      const targetPlatformName = parsedUrl.searchParams.get('targetPlatformName')?.trim() || undefined
      const targetRole = parsedUrl.searchParams.get('targetRole')?.trim() || undefined
      const objective = parsedUrl.searchParams.get('objective')?.trim() || undefined
      if (!instanceId || instanceId.length > 150 || (requestedConversationId && requestedConversationId.length > 200)) {
        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'A valid instanceId is required.' }))
        return
      }
      void (async () => {
        try {
          const { buildIntelligentHandoffPackage } = await import('./WorkspaceContextHandoff.js')
          if (instanceId.startsWith('master-session:')) {
            const sourceId = instanceId.slice('master-session:'.length)
            const [{ getWebSessionContext }, canvas] = await Promise.all([
              import('./WebSessionContextAggregator.js'),
              import('../collaboration/ProjectCanvasStore.js'),
            ])
            const context = await getWebSessionContext(sourceId, requestedConversationId ? { conversationId: requestedConversationId } : undefined)
            let sharedActiveTasks: any[] = []
            try {
              const register = await canvas.readProjectCanvasRegister()
              sharedActiveTasks = register.tasks
                .filter((t: any) =>
                  t.status !== 'completed' &&
                  !t.updatedBy?.includes(sourceId) &&
                  !t.description?.includes(sourceId),
                )
                .slice(0, 8)
            } catch { /* no lienzo */ }
            const pkg = buildIntelligentHandoffPackage({ ...context, sharedActiveTasks }, {
              mode: modeParam,
              targetInstanceId,
              targetPlatformName,
              targetRole,
              objective,
            })
            res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
            res.end(JSON.stringify(pkg))
            return
          }
          const [chatStore, canvas, relayRunner, snapshotStore, localMgrMod, journalMod] = await Promise.all([
            import('./WorkspaceInstanceChatStore.js'),
            import('../collaboration/ProjectCanvasStore.js'),
            import('../webRelay/orchestration/MultiAgentRunner.js'),
            import('./WebSessionContextAggregator.js'),
            import('../localInstances/LocalInstanceManager.js'),
            import('../webRelay/WorkspaceContextJournal.js'),
          ])
          const agent = relayRunner.listAgents().find(candidate => candidate.agentId === instanceId)
          const localInst = localMgrMod.getLocalInstanceManager().getInstance(instanceId) ??
            localMgrMod.getLocalInstanceManager().listInstances().find(inst => inst.id === instanceId)
          const isLocal = Boolean(localInst) || instanceId.startsWith('local-')
          const active = isLocal
            ? localInst?.status === 'ready' || localInst?.status === 'starting'
            : agent?.status === 'ready' && typeof agent.debugPort === 'number' && agent.debugPort > 0
          const conversations = await chatStore.workspaceInstanceChatStore.listConversations({ instanceId, limit: 10 })
          const latestConversation = conversations[0]
          const previousSnapshots = snapshotStore.getPersistedSnapshots(instanceId)
          const platformId = localInst?.platformId || agent?.platformId || latestConversation?.platformId ||
            previousSnapshots[0]?.platformId || (isLocal ? 'local' : 'unknown')
          let activeConversationId: string | undefined = isLocal
            ? (localInst?.conversationId || latestConversation?.conversationId)
            : undefined
          let conversationId: string | undefined = requestedConversationId || activeConversationId
          let liveSnapshot: ConversationSnapshot | null = null
          if (!isLocal && active && agent?.debugPort) {
            try {
              const { getActiveWebConversationId } = await import('../webRelay/WebRelayProvider.js')
              activeConversationId = await getActiveWebConversationId(agent.debugPort, agent.platformId)
              if (!requestedConversationId) {
                conversationId = activeConversationId
              }
            } catch { /* conversationId stays undefined if unverified */ }
            try {
              const { getWebConversationIdFromUrl } = await import('../webRelay/WebRelayProvider.js')
              const { captureWebConversationSnapshot, resolveSnapshotConversation } = await import('./WebSessionConversationSnapshot.js')
              const captured = await captureWebConversationSnapshot(agent.debugPort, agent.platformId, instanceId)
              try {
                snapshotStore.persistSnapshotWithTabs(captured)
              } catch { /* ignore persist error */ }
              const targetConvId = requestedConversationId || activeConversationId
              if (targetConvId) {
                const selection = resolveSnapshotConversation(
                  [captured],
                  agent.platformId,
                  getWebConversationIdFromUrl,
                  targetConvId,
                )
                if (selection.match) {
                  conversationId = selection.match.conversationId
                  liveSnapshot = {
                    ...selection.match.snapshot,
                    conversationUrl: selection.match.tab.tabUrl,
                    messages: selection.match.tab.messages,
                    pageTitle: selection.match.tab.tabTitle,
                    truncated: isCaptureCut(selection.match.tab.messages),
                    tabs: [selection.match.tab],
                  }
                }
              }
            } catch { /* ignore live capture error */ }
          }
          const allConversations = snapshotStore.getPersistedSnapshots(instanceId)
          if (!isLocal && (!liveSnapshot || !active)) {
            const { getWebConversationIdFromUrl } = await import('../webRelay/WebRelayProvider.js')
            const { resolveSnapshotConversation } = await import('./WebSessionConversationSnapshot.js')
            const selection = resolveSnapshotConversation(
              allConversations,
              platformId,
              getWebConversationIdFromUrl,
              requestedConversationId,
            )
            if (selection.match && selection.match.conversationId !== 'main' &&
              selection.match.conversationId !== 'new') {
              conversationId = selection.match.conversationId
              liveSnapshot ??= {
                ...selection.match.snapshot,
                conversationUrl: selection.match.tab.tabUrl,
                messages: selection.match.tab.messages,
                pageTitle: selection.match.tab.tabTitle,
                truncated: isCaptureCut(selection.match.tab.messages),
                tabs: [selection.match.tab],
              }
            } else if (selection.ambiguous && !requestedConversationId) {
              const latestReliable = allConversations.find(s => {
                const cid = getWebConversationIdFromUrl(platformId, s.conversationUrl)
                return cid && cid !== 'main' && cid !== 'new'
              })
              if (latestReliable) {
                conversationId = getWebConversationIdFromUrl(platformId, latestReliable.conversationUrl)
                liveSnapshot ??= latestReliable
              }
            } else if (!allConversations.length && conversations.length === 1) {
              conversationId = latestConversation?.conversationId
            }
          }
          let previousObservedMessages: Array<{ role: 'user' | 'assistant'; text: string }> | undefined
          let previousConversationId: string | undefined
          if (!isLocal && conversationId && allConversations.length > 0) {
            try {
              const { getWebConversationIdFromUrl } = await import('../webRelay/WebRelayProvider.js')
              const { resolveSnapshotConversation } = await import('./WebSessionConversationSnapshot.js')
              for (const snap of allConversations) {
                if (liveSnapshot && snap.capturedAt === liveSnapshot.capturedAt) continue
                const prevSelection = resolveSnapshotConversation(
                  [snap],
                  platformId,
                  getWebConversationIdFromUrl,
                  conversationId,
                )
                if (prevSelection.match) {
                  previousObservedMessages = prevSelection.match.tab.messages
                  previousConversationId = prevSelection.match.conversationId
                  break
                }
              }
            } catch { /* ignore previous snapshot lookup error */ }
          }
          const chatHistory = conversationId
            ? await chatStore.workspaceInstanceChatStore.list(instanceId, conversationId, 50)
            : []
          let lienzoTasks: any[] = []
          let sharedActiveTasks: any[] = []
          let lienzoBlockers: any[] = []
          try {
            const register = await canvas.readProjectCanvasRegister()
            lienzoTasks = register.tasks.filter((t: any) =>
              t.updatedBy?.includes(instanceId) || t.description?.includes(instanceId),
            )
            sharedActiveTasks = register.tasks
              .filter((t: any) =>
                t.status !== 'completed' &&
                !t.updatedBy?.includes(instanceId) &&
                !t.description?.includes(instanceId),
              )
              .slice(0, 8)
            lienzoBlockers = register.blockers.filter((b: any) =>
              b.updatedBy?.includes(instanceId) ||
              b.description?.includes(instanceId) ||
              b.target?.includes(instanceId),
            )
          } catch { /* no lienzo */ }
          let journalEvents: any[] = []
          try {
            journalEvents = await journalMod.workspaceContextJournal.search(instanceId, 0, 30)
          } catch { /* no journal */ }
          const pkg = buildIntelligentHandoffPackage({
            instanceId,
            platformId,
            platformName: localInst?.platformName || (agent ? `${agent.role || 'Relay'} · ${agent.platformId}` : instanceId),
            role: isLocal ? 'local' : (agent?.role || 'worker'),
            status: localInst?.status || agent?.status || (active ? 'ready' : 'inactive'),
            conversationId,
            liveSnapshot,
            previousObservedMessages,
            previousConversationId,
            chatHistory,
            lienzoTasks,
            sharedActiveTasks,
            lienzoBlockers,
            journalEvents,
          }, {
            mode: modeParam,
            targetInstanceId,
            targetPlatformName,
            targetRole,
            objective,
          })
          res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
          res.end(JSON.stringify(pkg))
        } catch (error) {
          res.writeHead(500, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }))
        }
      })()
    } else if (pathname === '/api/workspace/instance-history' && method === 'GET') {
      if (!isSameOriginReadRequest(req)) {
        res.writeHead(403, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'Instance history requires a same-origin local request.' }))
        return
      }
      const instanceId = parsedUrl.searchParams.get('instanceId')?.trim() ?? ''
      const limit = Number(parsedUrl.searchParams.get('limit') ?? 30)
      if (!instanceId || instanceId.length > 150 ||
        !Number.isInteger(limit) || limit < 1 || limit > 100) {
        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'instanceId and a limit between 1 and 100 are required.' }))
        return
      }
      if (!this.handlers.onInstanceLaunchHistory) {
        res.writeHead(503, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'Instance launch history is not available.' }))
        return
      }
      void this.handlers.onInstanceLaunchHistory(instanceId, limit).then(events => {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ events }))
      }).catch(error => {
        res.writeHead(500, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }))
      })
    } else if (pathname === '/api/workspace/instance-bridge-diagnostics' && method === 'GET') {
      if (!isSameOriginReadRequest(req)) {
        res.writeHead(403, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'Bridge diagnostics require a same-origin local request.' }))
        return
      }
      const instanceId = parsedUrl.searchParams.get('instanceId')?.trim() ?? ''
      if (!instanceId || instanceId.length > 150) {
        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'A valid instanceId is required.' }))
        return
      }
      void (async () => {
        try {
          const { inspectInstanceBridgeHealth } = await import('../mcpServer/BridgeDiagnosticsMCPTools.js')
          const report = await inspectInstanceBridgeHealth({ instanceId })
          res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
          res.end(JSON.stringify({ ok: true, report }))
        } catch (error) {
          res.writeHead(500, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }))
        }
      })()
    } else if (pathname === '/api/workspace/instance-bridge-heal' && method === 'POST') {
      if (!isSameOriginRequest(req)) {
        res.writeHead(403, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'Bridge self-healing requires a same-origin local Web UI request.' }))
        return
      }
      const instanceId = parsedUrl.searchParams.get('instanceId')?.trim() ?? ''
      if (!instanceId || instanceId.length > 150) {
        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'A valid instanceId is required.' }))
        return
      }
      void (async () => {
        try {
          const { healInstanceBridge } = await import('../mcpServer/BridgeDiagnosticsMCPTools.js')
          const heal = await healInstanceBridge({ instanceId })
          res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
          res.end(JSON.stringify({ ok: true, heal }))
        } catch (error) {
          res.writeHead(500, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }))
        }
      })()
    } else if (pathname === '/api/workspace/canvas/images' && method === 'POST') {
      if (!isSameOriginRequest(req)) {
        res.writeHead(403, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'Canvas images require a same-origin local Web UI request.' }))
        return
      }
      const taskId = parsedUrl.searchParams.get('taskId')?.trim() ?? ''
      const filename = parsedUrl.searchParams.get('filename') ?? ''
      const altText = parsedUrl.searchParams.get('altText') ?? ''
      const mediaType = req.headers['content-type']
      const contentLength = Number(req.headers['content-length'] ?? 0)
      const fail = (statusCode: number, error: string) => {
        res.writeHead(statusCode, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
        res.end(JSON.stringify({ error }))
      }
      if (!/^T-\d+(?:\.\d+)?$/.test(taskId) || !filename.trim() || filename.length > 300 ||
        !altText.trim() || altText.length > 300 || typeof mediaType !== 'string' ||
        !['image/jpeg', 'image/png', 'image/gif', 'image/webp'].includes(mediaType)) {
        fail(400, 'A valid taskId, image filename, description, and supported image type are required.')
        return
      }
      if (Number.isFinite(contentLength) && contentLength > MAX_CANVAS_IMAGE_BYTES) {
        fail(413, `Canvas images may not exceed ${MAX_CANVAS_IMAGE_BYTES} bytes.`)
        req.resume()
        return
      }
      const storeImage = this.handlers.onWorkspaceCanvasImageCreate
      if (!storeImage) {
        fail(503, 'Canvas image storage is unavailable.')
        req.resume()
        return
      }
      void readLimitedBinaryBody(req, MAX_CANVAS_IMAGE_BYTES).then(data =>
        storeImage(taskId, filename, mediaType, altText, data),
      ).then(image => {
        res.writeHead(201, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
        res.end(JSON.stringify({ image }))
      }).catch(error => {
        const message = error instanceof Error ? error.message : String(error)
        const statusCode = message.includes('exceeds the') ? 413
          : message.includes('was not found') ? 404
            : message.includes('must be') || message.includes('does not match') ? 400
              : 500
        fail(statusCode, message)
      })
    } else if (pathname === '/api/workspace/canvas/images' && method === 'GET') {
      if (!isSameOriginReadRequest(req)) {
        res.writeHead(403, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'Canvas images require a same-origin local Web UI request.' }))
        return
      }
      const taskId = parsedUrl.searchParams.get('taskId')?.trim() ?? ''
      const imageId = parsedUrl.searchParams.get('imageId')?.trim() ?? ''
      if (!/^T-\d+(?:\.\d+)?$/.test(taskId) || !/^[0-9a-f-]{36}$/.test(imageId)) {
        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'A valid taskId and imageId are required.' }))
        return
      }
      if (!this.handlers.onWorkspaceCanvasImageRead) {
        res.writeHead(503, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'Canvas image storage is unavailable.' }))
        return
      }
      void this.handlers.onWorkspaceCanvasImageRead(taskId, imageId).then(({ image, data }) => {
        res.writeHead(200, {
          'Content-Type': image.mediaType,
          'Content-Length': data.length,
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          'Content-Security-Policy': "default-src 'none'; sandbox",
        })
        res.end(data)
      }).catch(error => {
        const message = error instanceof Error ? error.message : String(error)
        const statusCode = message.includes('was not found') ? 404 : 500
        res.writeHead(statusCode, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
        res.end(JSON.stringify({ error: message }))
      })
    } else if (pathname.startsWith('/api/workspace/') &&
      pathname !== '/api/workspace/settings' &&
      method === 'POST') {
      if (!isSameOriginRequest(req)) {
        res.writeHead(403, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'Workspace participant requests require a same-origin local Web UI request.' }))
        return
      }
      this.readBody(req, body => {
        const fail = (statusCode: number, error: string) => {
          res.writeHead(statusCode, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error }))
        }
        const succeed = (result: unknown) => {
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify(result))
        }
        if (pathname === '/api/workspace/instance-chat') {
          if (!this.handlers.onInstanceChatSend) {
            fail(503, 'Instance chat sending is not available.')
            return
          }
          if (typeof body.instanceId !== 'string' || !body.instanceId.trim() ||
            body.instanceId.length > 150 ||
            typeof body.text !== 'string' || !body.text.trim() || body.text.length > 8000 ||
            (body.conversationId !== undefined &&
              (typeof body.conversationId !== 'string' || !body.conversationId.trim() || body.conversationId.length > 200)) ||
            (body.expectedModel !== undefined &&
              (typeof body.expectedModel !== 'string' || body.expectedModel.length > 200))) {
            fail(400, 'instanceId, text, and optional conversationId/expectedModel are invalid.')
            return
          }
          void this.handlers.onInstanceChatSend(
            body.instanceId.trim(),
            body.text.trim(),
            typeof body.conversationId === 'string' ? body.conversationId.trim() : undefined,
            typeof body.expectedModel === 'string' ? body.expectedModel.trim() : undefined,
          ).then(result => {
            res.writeHead(result.ok ? 200 : 500, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify(result))
          }).catch(error => fail(500, error instanceof Error ? error.message : String(error)))
          return
        }
        if (pathname === '/api/workspace/instance-chat/review') {
          if (!this.handlers.onInstanceChatReview) {
            fail(503, 'Instance chat review is not available.')
            return
          }
          if (body.userReviewed !== true ||
            typeof body.instanceId !== 'string' || !body.instanceId.trim() || body.instanceId.length > 150 ||
            typeof body.conversationId !== 'string' || !body.conversationId.trim() || body.conversationId.length > 200 ||
            typeof body.exchangeId !== 'string' || !body.exchangeId.trim() || body.exchangeId.length > 100) {
            fail(400, 'instanceId, conversationId, exchangeId, and explicit userReviewed confirmation are required.')
            return
          }
          void this.handlers.onInstanceChatReview(
            body.instanceId.trim(),
            body.conversationId.trim(),
            body.exchangeId.trim(),
          ).then(result => {
            res.writeHead(result.ok ? 200 : 409, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify(result))
          }).catch(error => fail(500, error instanceof Error ? error.message : String(error)))
          return
        }
        if (pathname === '/api/workspace/canvas/reports/review') {
          res.setHeader('Cache-Control', 'no-store')
          if (!this.handlers.onWorkspaceCanvasReportReview) {
            fail(503, 'Sentinel report review is not available.')
            return
          }
          if (body.userConfirmed !== true ||
            typeof body.reportId !== 'string' || !body.reportId.trim() || body.reportId.length > 100) {
            fail(400, 'reportId and explicit userConfirmed confirmation are required.')
            return
          }
          void this.handlers.onWorkspaceCanvasReportReview(body.reportId.trim()).then(
            report => succeed({ report }),
            error => fail(500, error instanceof Error ? error.message : String(error)),
          )
          return
        }
        if (pathname === '/api/workspace/sentinel-scan') {
          if (!this.handlers.onSentinelScan) {
            fail(503, 'Sentinel monitoring is not available.')
            return
          }
          void this.handlers.onSentinelScan().then(succeed, error =>
            fail(500, error instanceof Error ? error.message : String(error)),
          )
          return
        }
        if (pathname === '/api/workspace/sentinel-inspect') {
          if (!this.handlers.onSentinelConversationReview) {
            fail(503, 'Sentinel conversation inspection is not available.')
            return
          }
          if (body.userConfirmed !== true || typeof body.agentId !== 'string' ||
            !body.agentId.trim() || body.agentId.length > 100) {
            fail(400, 'A registered agentId and explicit user confirmation are required.')
            return
          }
          void this.handlers.onSentinelConversationReview(body.agentId.trim()).then(
            suggestion => succeed({ suggestion }),
            error => fail(500, error instanceof Error ? error.message : String(error)),
          )
          return
        }
        if (pathname === '/api/workspace/sentinel-chat') {
          if (!this.handlers.onSentinelChat) {
            fail(503, 'Sentinel conversation is not available.')
            return
          }
          if (typeof body.text !== 'string' || !body.text.trim() || body.text.length > 4000) {
            fail(400, 'text must contain between 1 and 4000 characters.')
            return
          }
          void this.handlers.onSentinelChat(body.text.trim()).then(
            result => succeed(result),
            error => fail(500, error instanceof Error ? error.message : String(error)),
          )
          return
        }
        if (pathname === '/api/workspace/sentinel-config') {
          if (!this.handlers.onSentinelConfigUpdate) {
            fail(503, 'Sentinel configuration update is not available.')
            return
          }
          if (body.brain !== undefined && body.brain !== 'api' && body.brain !== 'web' && body.brain !== 'local') {
            fail(400, 'brain must be api, web, or local when provided.')
            return
          }
          if (body.targetInstanceId !== undefined && (typeof body.targetInstanceId !== 'string' || body.targetInstanceId.length > 200)) {
            fail(400, 'targetInstanceId must be a string up to 200 characters.')
            return
          }
          if (body.localConversationId !== undefined && (typeof body.localConversationId !== 'string' || body.localConversationId.length > 200)) {
            fail(400, 'localConversationId must be a string up to 200 characters.')
            return
          }
          if (body.model !== undefined && (typeof body.model !== 'string' || body.model.length > 120)) {
            fail(400, 'model must be a string up to 120 characters.')
            return
          }
          void this.handlers.onSentinelConfigUpdate({
            ...(body.brain !== undefined ? { brain: body.brain } : {}),
            ...(body.targetInstanceId !== undefined ? { targetInstanceId: body.targetInstanceId } : {}),
            ...(body.localConversationId !== undefined ? { localConversationId: body.localConversationId } : {}),
            ...(body.model !== undefined ? { model: body.model } : {}),
          }).then(
            result => succeed(result),
            error => fail(500, error instanceof Error ? error.message : String(error)),
          )
          return
        }
        if (pathname === '/api/workspace/sentinel-assimilate') {
          if (!this.handlers.onSentinelAssimilate) {
            fail(503, 'Sentinel assimilation is not available.')
            return
          }
          if (body.focus !== undefined && (typeof body.focus !== 'string' || body.focus.length > 2000)) {
            fail(400, 'focus must be a string up to 2000 characters.')
            return
          }
          if (body.instanceIds !== undefined &&
            (!Array.isArray(body.instanceIds) || body.instanceIds.some((id: unknown) => typeof id !== 'string' || id.length > 150))) {
            fail(400, 'instanceIds must be an array of valid instance IDs.')
            return
          }
          void this.handlers.onSentinelAssimilate({
            ...(typeof body.focus === 'string' && body.focus.trim() ? { focus: body.focus.trim() } : {}),
            ...(Array.isArray(body.instanceIds) ? { instanceIds: body.instanceIds } : {}),
            synthesizeWithBrain: body.synthesizeWithBrain !== false,
          }).then(
            result => succeed(result),
            error => fail(500, error instanceof Error ? error.message : String(error)),
          )
          return
        }
        if (pathname === '/api/workspace/sentinel-subagent') {
          if (!this.handlers.onSentinelSubagent) {
            fail(503, 'Sentinel subagent orchestration is not available.')
            return
          }
          const action = body.action === 'delegate' ? 'delegate' : 'launch'
          if (action === 'delegate' && (typeof body.instanceId !== 'string' || !body.instanceId.trim() || typeof body.taskPrompt !== 'string' || !body.taskPrompt.trim())) {
            fail(400, 'instanceId and taskPrompt are required for delegate action.')
            return
          }
          if (action === 'launch' && body.platformId !== undefined && (typeof body.platformId !== 'string' || !body.platformId.trim())) {
            fail(400, 'platformId must be a non-empty string when provided.')
            return
          }
          void this.handlers.onSentinelSubagent({
            action,
            target: body.target === 'local' ? 'local' : 'relay',
            platformId: typeof body.platformId === 'string' ? body.platformId.trim() : 'arena',
            count: typeof body.count === 'number' && Number.isInteger(body.count) ? body.count : 1,
            ...(typeof body.initialTask === 'string' && body.initialTask.trim() ? { initialTask: body.initialTask.trim() } : {}),
            assimilateContext: body.assimilateContext !== false,
            ...(typeof body.instanceId === 'string' ? { instanceId: body.instanceId.trim() } : {}),
            ...(typeof body.taskPrompt === 'string' ? { taskPrompt: body.taskPrompt.trim() } : {}),
          }).then(
            result => succeed(result),
            error => fail(500, error instanceof Error ? error.message : String(error)),
          )
          return
        }
        if (pathname === '/api/workspace/sentinel-chat/event') {
          if (!this.handlers.onSentinelChatEvent) {
            fail(503, 'Sentinel chat event storage is not available.')
            return
          }
          if (typeof body.text !== 'string' || !body.text.trim() || body.text.length > 1000) {
            fail(400, 'text must contain between 1 and 1000 characters.')
            return
          }
          void this.handlers.onSentinelChatEvent(body.text.trim()).then(
            messages => succeed({ messages }),
            error => fail(500, error instanceof Error ? error.message : String(error)),
          )
          return
        }
        if (pathname === '/api/workspace/sentinel-suggestion') {
          if (!this.handlers.onSentinelSuggestion) {
            fail(503, 'Sentinel suggestions are not available.')
            return
          }
          if (typeof body.text !== 'string' || !body.text.trim() || body.text.length > 4000) {
            fail(400, 'text must contain between 1 and 4000 characters.')
            return
          }
          void this.handlers.onSentinelSuggestion(body.text.trim()).then(
            suggestion => succeed({ suggestion }),
            error => fail(500, error instanceof Error ? error.message : String(error)),
          )
          return
        }
        try {
          if (pathname === '/api/workspace/join' && this.handlers.onWorkspaceJoin) {
            if (typeof body.id !== 'string' || typeof body.provider !== 'string' ||
              typeof body.displayName !== 'string' ||
              (body.capabilities !== undefined &&
                (!Array.isArray(body.capabilities) || body.capabilities.some((item: unknown) => typeof item !== 'string')))) {
              fail(400, 'id, provider, displayName, and an optional string[] capabilities are required.')
              return
            }
            succeed(this.handlers.onWorkspaceJoin({
              id: body.id,
              provider: body.provider,
              displayName: body.displayName,
              capabilities: body.capabilities,
            }))
          } else if (pathname === '/api/workspace/presence' && this.handlers.onWorkspacePresence) {
            if (typeof body.id !== 'string' ||
              !['online', 'busy', 'idle', 'offline'].includes(body.status) ||
              (body.activity !== undefined && typeof body.activity !== 'string')) {
              fail(400, 'id and a valid status are required; activity must be a string when provided.')
              return
            }
            succeed(this.handlers.onWorkspacePresence({
              id: body.id,
              status: body.status,
              activity: body.activity,
            }))
          } else if (pathname === '/api/workspace/message' && this.handlers.onWorkspaceMessage) {
            if (typeof body.id !== 'string' || typeof body.text !== 'string') {
              fail(400, 'id and text are required.')
              return
            }
            succeed(this.handlers.onWorkspaceMessage({ id: body.id, text: body.text }))
          } else if (pathname === '/api/workspace/assign' && this.handlers.onWorkspaceAssign) {
            if (!Array.isArray(body.participantIds) ||
              body.participantIds.length === 0 ||
              body.participantIds.length > 20 ||
              body.participantIds.some((id: unknown) => typeof id !== 'string') ||
              typeof body.prompt !== 'string') {
              fail(400, 'participantIds (1-20 strings) and prompt are required.')
              return
            }
            succeed(this.handlers.onWorkspaceAssign({
              participantIds: body.participantIds,
              prompt: body.prompt,
            }))
          } else if (pathname === '/api/workspace/claim' && this.handlers.onWorkspaceClaim) {
            if (typeof body.participantId !== 'string') {
              fail(400, 'participantId is required.')
              return
            }
            succeed(this.handlers.onWorkspaceClaim(body.participantId))
          } else if (pathname === '/api/workspace/complete' && this.handlers.onWorkspaceComplete) {
            if (typeof body.participantId !== 'string' || typeof body.taskId !== 'string' ||
              (body.response !== undefined && typeof body.response !== 'string') ||
              (body.error !== undefined && typeof body.error !== 'string')) {
              fail(400, 'participantId and taskId are required; response/error must be strings.')
              return
            }
            succeed(this.handlers.onWorkspaceComplete({
              participantId: body.participantId,
              taskId: body.taskId,
              response: body.response,
              error: body.error,
            }))
          } else if (pathname === '/api/workspace/local-conversation/open') {
            if (typeof body.instanceId !== 'string' || typeof body.conversationId !== 'string' ||
              (body.model !== undefined && (typeof body.model !== 'string' || body.model.length > 200))) {
                fail(400, 'instanceId and conversationId are required; model must be a string of at most 200 characters.')
              return
            }
            if (!this.handlers.onLocalConversationOpen) {
              fail(503, 'Local conversation opening is not available.')
              return
            }
            const model = typeof body.model === 'string' ? body.model : undefined
            void this.handlers.onLocalConversationOpen(body.instanceId, body.conversationId, model).then(succeed, error =>
              fail(500, error instanceof Error ? error.message : String(error)),
            )
          } else if (pathname === '/api/workspace/local-prompt' && this.handlers.onLocalPrompt) {
            if (typeof body.instanceId !== 'string' || typeof body.prompt !== 'string' ||
              (body.conversationId !== undefined && typeof body.conversationId !== 'string')) {
              fail(400, 'instanceId and prompt are required; conversationId must be a string when provided.')
              return
            }
            if (body.expectedModel !== undefined && typeof body.expectedModel !== 'string') {
              fail(400, 'expectedModel must be a string when provided.')
              return
            }
            void this.handlers.onLocalPrompt(body.instanceId, body.prompt, body.conversationId, body.expectedModel).then(result => {
              res.writeHead(result.ok ? 200 : 500, { 'Content-Type': 'application/json' })
              res.end(JSON.stringify(result))
            }).catch(error => {
              fail(500, error instanceof Error ? error.message : String(error))
            })
          } else if (pathname === '/api/workspace/local-account') {
            if (typeof body.instanceId !== 'string') {
              fail(400, 'instanceId is required.')
              return
            }
            if (this.handlers.onLocalAccountUpdate) {
              try {
                succeed(this.handlers.onLocalAccountUpdate(body.instanceId, {
                  accountLabel: body.accountLabel,
                  accountId: body.accountId,
                  conversationId: body.conversationId,
                }))
              } catch (e) {
                fail(500, e instanceof Error ? e.message : String(e))
              }
            } else {
              fail(503, 'Local account update not available.')
            }
          } else if (pathname === '/api/workspace/canvas/reports') {
            if (!this.handlers.onWorkspaceCanvasReport) {
              fail(503, 'Workspace report storage is unavailable.')
              return
            }
            const target = typeof body.target === 'string' ? body.target.trim() : ''
            const description = typeof body.description === 'string' ? body.description.trim() : ''
            if (!target || target.length > 240 || !description || description.length > 2000) {
              fail(400, 'target (1-240 characters) and description (1-2000 characters) are required.')
              return
            }
            const componentId = body.componentId
            if (componentId !== undefined &&
              (typeof componentId !== 'string' ||
                !CANVAS_COMPONENTS.some(component => component.id === componentId))) {
              fail(400, 'componentId must identify a known Workspace component.')
              return
            }
            void this.handlers.onWorkspaceCanvasReport({
              target,
              description,
              ...(typeof componentId === 'string' ? { componentId } : {}),
            }).then(report => {
              res.writeHead(201, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
              res.end(JSON.stringify({ report }))
            }).catch(error => {
              fail(500, error instanceof Error ? error.message : String(error))
            })
          } else if (pathname === '/api/workspace/canvas/tasks') {
            if (!this.handlers.onWorkspaceCanvasTaskCreate) {
              fail(503, 'Canvas task creation is unavailable.')
              return
            }
            const title = typeof body.title === 'string' ? body.title.trim() : ''
            const description = typeof body.description === 'string' ? body.description.trim() : ''
            if (!title || title.length > 160 || !description || description.length > 3000) {
              fail(400, 'title (1-160 characters) and description (1-3000 characters) are required.')
              return
            }
            void this.handlers.onWorkspaceCanvasTaskCreate(title, description).then(task => {
              res.writeHead(201, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
              res.end(JSON.stringify({ task }))
            }).catch(error => fail(500, error instanceof Error ? error.message : String(error)))
          } else if (pathname === '/api/workspace/canvas/ideas') {
            if (!this.handlers.onWorkspaceCanvasIdeaCreate) {
              fail(503, 'Canvas idea creation is unavailable.')
              return
            }
            const title = typeof body.title === 'string' ? body.title.trim() : ''
            const description = typeof body.description === 'string' ? body.description.trim() : ''
            const componentIds = body.componentIds ?? []
            if (!title || title.length > 160 || !description || description.length > 4000 ||
              !Array.isArray(componentIds) || componentIds.length > 20 ||
              componentIds.some((id: unknown) => typeof id !== 'string')) {
              fail(400, 'title (1-160 characters), description (1-4000 characters), and up to 20 component IDs are required.')
              return
            }
            const knownComponents = new Set(CANVAS_COMPONENTS.map(component => component.id))
            if (new Set(componentIds).size !== componentIds.length ||
              componentIds.some((id: string) => !knownComponents.has(id))) {
              fail(400, 'componentIds must contain unique IDs from the Workspace component catalog.')
              return
            }
            void this.handlers.onWorkspaceCanvasIdeaCreate(title, description, componentIds).then(idea => {
              res.writeHead(201, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
              res.end(JSON.stringify({ idea }))
            }).catch(error => {
              const message = error instanceof Error ? error.message : String(error)
              fail(message.startsWith('Unknown Workspace component') ||
                message.includes('cannot link the same') ? 400 : 500, message)
            })
          } else if (pathname === '/api/workspace/canvas/ideas/update') {
            if (!this.handlers.onWorkspaceCanvasIdeaUpdate) {
              fail(503, 'Canvas idea updates are unavailable.')
              return
            }
            const id = typeof body.id === 'string' ? body.id.trim() : ''
            const update: {
              title?: string
              description?: string
              status?: CanvasIdeaStatus
              componentIds?: string[]
              assessment?: string
            } = {}
            if (body.title !== undefined) {
              if (typeof body.title !== 'string' || !body.title.trim() || body.title.trim().length > 160) {
                fail(400, 'title must be 1-160 characters when provided.')
                return
              }
              update.title = body.title
            }
            if (body.description !== undefined) {
              if (typeof body.description !== 'string' || !body.description.trim() || body.description.trim().length > 4000) {
                fail(400, 'description must be 1-4000 characters when provided.')
                return
              }
              update.description = body.description
            }
            if (body.assessment !== undefined) {
              if (typeof body.assessment !== 'string' || body.assessment.length > 4000) {
                fail(400, 'assessment must be a string no longer than 4000 characters.')
                return
              }
              update.assessment = body.assessment
            }
            if (body.status !== undefined) {
              if (!['captured', 'evaluating', 'accepted', 'deferred'].includes(body.status)) {
                fail(400, 'status must be captured, evaluating, accepted, or deferred.')
                return
              }
              update.status = body.status
            }
            if (body.componentIds !== undefined) {
              if (!Array.isArray(body.componentIds) || body.componentIds.length > 20 ||
                body.componentIds.some((componentId: unknown) => typeof componentId !== 'string')) {
                fail(400, 'componentIds must contain at most 20 strings.')
                return
              }
              const knownComponents = new Set(CANVAS_COMPONENTS.map(component => component.id))
              if (new Set(body.componentIds).size !== body.componentIds.length ||
                body.componentIds.some((componentId: string) => !knownComponents.has(componentId))) {
                fail(400, 'componentIds must contain unique IDs from the Workspace component catalog.')
                return
              }
              update.componentIds = body.componentIds
            }
            if (!/^I-\d{3,}$/.test(id) || Object.keys(update).length === 0) {
              fail(400, 'A valid idea ID and at least one idea field are required.')
              return
            }
            void this.handlers.onWorkspaceCanvasIdeaUpdate(id, update).then(idea => {
              res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
              res.end(JSON.stringify({ idea }))
            }).catch(error => {
              const message = error instanceof Error ? error.message : String(error)
              fail(message.includes('was not found') ? 404
                : message.startsWith('Unknown Workspace component') ||
                  message.includes('cannot link the same') ? 400 : 500, message)
            })
          } else if (pathname === '/api/workspace/canvas/reports/status' || pathname === '/api/workspace/canvas/blockers/status') {
            if (!this.handlers.onWorkspaceCanvasBlockerUpdate) {
              fail(503, 'Canvas blocker/report updates are unavailable.')
              return
            }
            const id = typeof body.id === 'string' ? body.id.trim() : ''
            const status = body.status
            if (!id || id.length > 100 || !['review', 'active', 'resolved'].includes(status)) {
              fail(400, 'A valid report/blocker ID and status (review, active, resolved) are required.')
              return
            }
            void this.handlers.onWorkspaceCanvasBlockerUpdate(id, status as CanvasBlockerStatus).then(report => {
              res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
              res.end(JSON.stringify({ report, blocker: report }))
            }).catch(error => {
              const message = error instanceof Error ? error.message : String(error)
              fail(message.includes('not found') ? 404 : 500, message)
            })
          } else if (pathname === '/api/workspace/canvas/tasks/status') {
            if (!this.handlers.onWorkspaceCanvasTaskUpdate) {
              fail(503, 'Canvas task updates are unavailable.')
              return
            }
            const id = typeof body.id === 'string' ? body.id.trim() : ''
            const status = body.status
            if (!/^T-\d+(?:\.\d+)?$/.test(id) ||
              !['review', 'pending', 'in_progress', 'blocked', 'completed'].includes(status)) {
              fail(400, 'A valid Canvas task ID and status are required.')
              return
            }
            void this.handlers.onWorkspaceCanvasTaskUpdate(id, status as CanvasTaskStatus).then(task => {
              res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
              res.end(JSON.stringify({ task }))
            }).catch(error => fail(500, error instanceof Error ? error.message : String(error)))
          } else {
            fail(404, 'Workspace endpoint not found')
          }
        } catch (error) {
          fail(400, error instanceof Error ? error.message : String(error))
        }
      })
    } else if (pathname === '/api/prompt' && method === 'POST') {
      this.readBody(req, (body) => {
        if (this.handlers.onPrompt && body.text) {
          if (body.source !== undefined && body.source !== 'orchestrator-card') {
            res.writeHead(400, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ error: 'Unsupported prompt source.' }))
            return
          }
          if (body.source === 'orchestrator-card' && !isSameOriginRequest(req)) {
            res.writeHead(403, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ error: 'Coordinator card prompts require a same-origin Web UI request.' }))
            return
          }
          if ((body.masterSessionSourceId || body.workspaceParticipantId) && !isSameOriginRequest(req)) {
            res.writeHead(403, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ error: 'Direct Master or IDE task requests require a same-origin Web UI request.' }))
            return
          }
          void this.handlers.onPrompt(
            body.text,
            body.agentId,
            body.masterSessionSourceId,
            body.workspaceParticipantId,
            body.source,
          ).then(() => {
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ ok: true }))
          }).catch(e => {
            res.writeHead(500, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ error: String(e) }))
          })
        } else {
          res.writeHead(400, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: 'text required' }))
        }
      })
    } else if (pathname === '/api/launch' && method === 'POST') {
      if (!isSameOriginRequest(req)) {
        res.writeHead(403, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'Launch requests require a same-origin local Web UI request.' }))
        return
      }
      this.readBody(req, (body) => {
        if (this.handlers.onLaunch && typeof body.platformId === 'string') {
          if (body.target !== undefined && body.target !== 'relay' && body.target !== 'master' &&
            body.target !== 'local' && body.target !== 'profile-master') {
            res.writeHead(400, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ error: 'target must be relay, master, local, or profile-master.' }))
            return
          }
          if (body.launchCoordinator !== undefined && typeof body.launchCoordinator !== 'boolean') {
            res.writeHead(400, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ error: 'launchCoordinator must be a boolean when provided.' }))
            return
          }
          if (body.allowLowMemoryLaunch !== undefined && typeof body.allowLowMemoryLaunch !== 'boolean') {
            res.writeHead(400, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ error: 'allowLowMemoryLaunch must be a boolean when provided.' }))
            return
          }
          if (body.memoryApprovalRequired !== undefined && typeof body.memoryApprovalRequired !== 'boolean') {
            res.writeHead(400, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ error: 'memoryApprovalRequired must be a boolean when provided.' }))
            return
          }
          if (body.coordinatorCount !== undefined &&
            (!Number.isInteger(body.coordinatorCount) || body.coordinatorCount < 1 || body.coordinatorCount > 19)) {
            res.writeHead(400, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ error: 'coordinatorCount must be an integer between 1 and 19.' }))
            return
          }
          if (body.coordinateTasks !== undefined && typeof body.coordinateTasks !== 'boolean') {
            res.writeHead(400, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ error: 'coordinateTasks must be a boolean when provided.' }))
            return
          }
          if (body.orchestratorBrain !== undefined &&
            body.orchestratorBrain !== 'api' && body.orchestratorBrain !== 'web' &&
            body.orchestratorBrain !== 'local') {
            res.writeHead(400, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ error: 'orchestratorBrain must be api, web, or local when provided.' }))
            return
          }
          if (body.apiOrchestratorModel !== undefined &&
            !isApiOrchestratorModel(body.apiOrchestratorModel)) {
            res.writeHead(400, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ error: 'apiOrchestratorModel must be a supported Gemini model.' }))
            return
          }
          for (const key of [
            'localCoordinatorInstanceId',
            'localCoordinatorConversationId',
            'localCoordinatorModel',
          ] as const) {
            if (body[key] !== undefined &&
              (typeof body[key] !== 'string' || !body[key].trim() || body[key].length > 256)) {
              res.writeHead(400, { 'Content-Type': 'application/json' })
              res.end(JSON.stringify({ error: `${key} must be a non-empty string of at most 256 characters.` }))
              return
            }
          }
          if (body.prepareSuperAssistant !== undefined && typeof body.prepareSuperAssistant !== 'boolean') {
            res.writeHead(400, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ error: 'prepareSuperAssistant must be a boolean when provided.' }))
            return
          }
          if (body.registerAsWorkspaceWorker !== undefined &&
            typeof body.registerAsWorkspaceWorker !== 'boolean') {
            res.writeHead(400, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ error: 'registerAsWorkspaceWorker must be a boolean when provided.' }))
            return
          }
          if (body.appendToPool !== undefined && typeof body.appendToPool !== 'boolean') {
            res.writeHead(400, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ error: 'appendToPool must be a boolean when provided.' }))
            return
          }
          if (body.subagent !== undefined && typeof body.subagent !== 'boolean') {
            res.writeHead(400, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ error: 'subagent must be a boolean when provided.' }))
            return
          }
          if (body.workerRoleOffset !== undefined &&
            (!Number.isInteger(body.workerRoleOffset) || body.workerRoleOffset < 0 || body.workerRoleOffset > 100)) {
            res.writeHead(400, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ error: 'workerRoleOffset must be an integer between 0 and 100 when provided.' }))
            return
          }
          if (body.instances !== undefined &&
            (!Array.isArray(body.instances) || body.instances.some((instance: any) =>
              !instance || !['clean', 'authenticated', 'chrome-profile'].includes(instance.sessionMode) ||
              (instance.masterSessionSourceId !== undefined && typeof instance.masterSessionSourceId !== 'string') ||
              (instance.chromeProfileDirectory !== undefined && typeof instance.chromeProfileDirectory !== 'string')))) {
            res.writeHead(400, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ error: 'instances must contain valid session settings.' }))
            return
          }
          if (body.allowChromeProfileCopy !== undefined && typeof body.allowChromeProfileCopy !== 'boolean') {
            res.writeHead(400, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ error: 'allowChromeProfileCopy must be a boolean when provided.' }))
            return
          }
          if (body.chromeProfileDirectory !== undefined && typeof body.chromeProfileDirectory !== 'string') {
            res.writeHead(400, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ error: 'chromeProfileDirectory must be a string when provided.' }))
            return
          }
          if (body.masterSessionSourceIds !== undefined &&
            (!Array.isArray(body.masterSessionSourceIds) ||
              body.masterSessionSourceIds.some((id: unknown) => typeof id !== 'string'))) {
            res.writeHead(400, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ error: 'masterSessionSourceIds must be a string array.' }))
            return
          }
          if (parsedUrl.searchParams.get('async') === '1') {
            if (typeof body.requestId !== 'string' || !/^[a-zA-Z0-9_-]{16,80}$/.test(body.requestId)) {
              res.writeHead(400, { 'Content-Type': 'application/json' })
              res.end(JSON.stringify({ error: 'A valid launch request ID is required.' }))
              return
            }
            try {
              const { requestId, ...request } = body
              const handler = this.handlers.onLaunch
              const operation = this.launchOperations.start(requestId, request as LaunchRequest, handler)
              res.writeHead(202, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
              res.end(JSON.stringify({ operation }))
            } catch (error) {
              res.writeHead(409, { 'Content-Type': 'application/json' })
              res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }))
            }
            return
          }
          void this.handlers.onLaunch(body as LaunchRequest).then(() => {
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ ok: true }))
          }).catch(e => {
            res.writeHead(500, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ error: String(e) }))
          })
        } else {
          res.writeHead(400, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: 'platformId required' }))
        }
      })
    } else if (pathname === '/api/launch-preflight' && method === 'POST') {
      if (!isSameOriginRequest(req)) {
        res.writeHead(403, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'Launch preflight requires a same-origin local Web UI request.' }))
        return
      }
      const preflight = this.handlers.onLaunchPreflight
      if (!preflight) {
        res.writeHead(503, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'Launch preflight is unavailable.' }))
        return
      }
      this.readBody(req, (body) => {
        const fail = (error: string) => {
          res.writeHead(400, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error }))
        }
        const target = body.target === undefined ? 'relay' : body.target
        if (target !== 'relay' && target !== 'master' && target !== 'local' && target !== 'profile-master') {
          fail('target must be relay, master, local, or profile-master.')
          return
        }
        if (body.masterSessionSourceIds !== undefined &&
          (!Array.isArray(body.masterSessionSourceIds) ||
            body.masterSessionSourceIds.some((id: unknown) => typeof id !== 'string'))) {
          fail('masterSessionSourceIds must be a string array.')
          return
        }
        if (body.prepareSuperAssistant !== undefined && typeof body.prepareSuperAssistant !== 'boolean') {
          fail('prepareSuperAssistant must be a boolean when provided.')
          return
        }
        if (body.platformId !== undefined && typeof body.platformId !== 'string') {
          fail('platformId must be a string when provided.')
          return
        }
        if (body.instanceCount !== undefined &&
          (!Number.isInteger(body.instanceCount) || body.instanceCount < 1 || body.instanceCount > 100)) {
          fail('instanceCount must be an integer between 1 and 100 when provided.')
          return
        }
        void preflight({
          target,
          masterSessionSourceIds: body.masterSessionSourceIds,
          prepareSuperAssistant: body.prepareSuperAssistant,
          platformId: body.platformId,
          instanceCount: body.instanceCount,
        }).then(report => {
          res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
          res.end(JSON.stringify(report))
        }).catch(error => {
          res.writeHead(500, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: String(error) }))
        })
      })
    } else if (pathname === '/api/action' && method === 'POST') {
      if (!isSameOriginRequest(req)) {
        res.writeHead(403, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'Cross-origin action requests are not allowed.' }))
        return
      }
      this.readBody(req, (body) => {
        if (this.handlers.onAction && body.action && body.agentId) {
          void this.handlers.onAction(body.action, body.agentId).then(() => {
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ ok: true }))
          }).catch(e => {
            res.writeHead(500, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ error: String(e) }))
          })
        } else {
          res.writeHead(400, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: 'action and agentId required' }))
        }
      })
    } else if (pathname === '/api/workspace/context' && method === 'GET') {
      if (!isSameOriginReadRequest(req)) {
        res.writeHead(403, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'Workspace context requires a same-origin local Web UI request.' }))
        return
      }
      if (!this.handlers.onWorkspaceContextRequest) {
        res.writeHead(503, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'Workspace context is unavailable.' }))
        return
      }
      const offset = Number(parsedUrl.searchParams.get('offset') ?? 0)
      const limit = Number(parsedUrl.searchParams.get('limit') ?? 25)
      if (!Number.isSafeInteger(offset) || offset < 0 ||
        !Number.isSafeInteger(limit) || limit < 1) {
        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'offset must be non-negative and limit must be positive integers.' }))
        return
      }
      void this.handlers.onWorkspaceContextRequest(offset, limit).then(context => {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify(context))
      }).catch(error => {
        res.writeHead(500, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: String(error) }))
      })
    } else if (pathname === '/api/workspace/context' && method === 'DELETE') {
      if (!isSameOriginRequest(req)) {
        res.writeHead(403, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'Workspace context deletion requires a same-origin local Web UI request.' }))
        return
      }
      if (!this.handlers.onWorkspaceContextClear) {
        res.writeHead(503, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'Workspace context deletion is unavailable.' }))
        return
      }
      void this.handlers.onWorkspaceContextClear().then(() => {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: true }))
      }).catch(error => {
        res.writeHead(500, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: String(error) }))
      })
    } else if (pathname === '/api/workspace/settings' && method === 'POST') {
      if (!isSameOriginRequest(req)) {
        res.writeHead(403, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'Workspace settings require a same-origin local Web UI request.' }))
        return
      }
      this.readBody(req, body => {
        if (
          typeof body.restorePreviousMasterWorkers !== 'boolean' ||
          typeof body.resumePreviousMasterSession !== 'boolean' ||
          typeof body.saveCleanContext !== 'boolean' ||
          typeof body.captureWebConversations !== 'boolean' ||
          typeof body.sentinelAutoReview !== 'boolean' ||
          !Array.isArray(body.sentinelReviewAgentIds) ||
          body.sentinelReviewAgentIds.length > 100 ||
          body.sentinelReviewAgentIds.some((id: unknown) => typeof id !== 'string' || !id.trim())
        ) {
          res.writeHead(400, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({
            error: 'Workspace settings require valid booleans and a bounded sentinelReviewAgentIds string array.',
          }))
          return
        }
        if (!this.handlers.onWorkspaceSettingsUpdate) {
          res.writeHead(503, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: 'Workspace settings are unavailable.' }))
          return
        }
        void this.handlers.onWorkspaceSettingsUpdate({
          restorePreviousMasterWorkers: body.restorePreviousMasterWorkers,
          resumePreviousMasterSession: body.resumePreviousMasterSession,
          saveCleanContext: body.saveCleanContext,
          captureWebConversations: body.captureWebConversations,
          sentinelAutoReview: body.sentinelAutoReview,
          sentinelReviewAgentIds: [...new Set(body.sentinelReviewAgentIds as string[])],
        }).then(() => {
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ ok: true }))
        }).catch(error => {
          res.writeHead(500, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: String(error) }))
        })
      })
    } else if (pathname === '/project' && method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
      res.end(projectPageHtml())
    } else if (
      (pathname === '/api/workspace/canvas' || pathname === '/api/workspace/canvas/content') &&
      method === 'GET'
    ) {
      if (!isSameOriginReadRequest(req)) {
        res.writeHead(403, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'The project Canvas requires a same-origin local Web UI request.' }))
        return
      }
      if (pathname.endsWith('/content')) {
        const file = parsedUrl.searchParams.get('file') ?? ''
        void getProjectNoteContent(file).then(note => {
          if (!note) {
            res.writeHead(404, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ error: 'Canvas acta not found.' }))
            return
          }
          res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
          res.end(JSON.stringify(note))
        }).catch(error => {
          const message = error instanceof Error ? error.message : String(error)
          const status = message === 'A valid acta filename is required.' ? 400 : 500
          res.writeHead(status, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: message }))
        })
        return
      }
      void getProjectWorkspacePayload().then(payload => {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
        res.end(JSON.stringify(payload))
      }).catch(error => {
        res.writeHead(500, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }))
      })
    } else if (pathname === '/api/canvas') {
      // Collaboration overwrite space — read by workspace UI
      import('../collaboration/CollaborationStore.js').then(({ collaborationStore }) => {
        const response = {
          snapshot: collaborationStore.getSnapshot(),
          findings: collaborationStore.getFindings(),
          pendingRequests: collaborationStore.getPendingRequests(),
          openIssues: collaborationStore.getOpenIssues(),
          convergence: collaborationStore.getConvergence(),
          divergence: collaborationStore.getDivergence(),
          entries: collaborationStore.getAll(),
        }
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify(response))
      }).catch((e) => {
        res.writeHead(500, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: String(e) }))
      })
    } else {
      res.writeHead(404, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'Not found' }))
    }
  }

  private readBody(req: IncomingMessage, cb: (body: any) => void): void {
    let data = ''
    req.on('data', (c: Buffer) => { data += c.toString() })
    req.on('end', () => {
      try { cb(JSON.parse(data)) } catch { cb({}) }
    })
  }

  private handleWsMsg(clientId: string, msg: any): void {
    switch (msg.type) {
      case 'prompt':
        if (this.handlers.onPrompt && msg.text) {
          const client = this.clients.get(clientId)
          if ((msg.masterSessionSourceId || msg.workspaceParticipantId) && !client?.sameOrigin) {
            client?.ws.send(JSON.stringify({
              type: 'conversation',
              timestamp: Date.now(),
              data: { role: 'sentinel', text: '✗ Direct Master and IDE task requests are accepted only from the same-origin Web UI.' },
            }))
            return
          }
          void this.handlers.onPrompt(msg.text, msg.agentId, msg.masterSessionSourceId, msg.workspaceParticipantId)
        }
        break
      case 'launch':
        if (this.handlers.onLaunch && typeof msg.platformId === 'string') {
          const reportLaunchFailure = (summary: string) => {
            sharedActivityJournal.append({
              source: 'orchestration',
              event: 'relay:launch-warning',
              details: {
                status: 'failed',
                failureCount: 1,
                summary,
                ...(msg.purpose === 'agent' || msg.purpose === 'user' ? { purpose: msg.purpose } : {}),
              },
            })
          }
          if (msg.coordinateTasks !== undefined && typeof msg.coordinateTasks !== 'boolean') {
            reportLaunchFailure('✗ Launch failed: coordinateTasks must be a boolean when provided.')
            break
          }
          if (msg.orchestratorBrain !== undefined &&
            msg.orchestratorBrain !== 'api' && msg.orchestratorBrain !== 'web' &&
            msg.orchestratorBrain !== 'local') {
            reportLaunchFailure('✗ Launch failed: orchestratorBrain must be api, web, or local when provided.')
            break
          }
          if (msg.apiOrchestratorModel !== undefined &&
            !isApiOrchestratorModel(msg.apiOrchestratorModel)) {
            reportLaunchFailure('✗ Launch failed: apiOrchestratorModel must be a supported Gemini model.')
            break
          }
          let invalidLocalCoordinatorField: string | undefined
          for (const key of [
            'localCoordinatorInstanceId',
            'localCoordinatorConversationId',
            'localCoordinatorModel',
          ] as const) {
            if (msg[key] !== undefined &&
              (typeof msg[key] !== 'string' || !msg[key].trim() || msg[key].length > 256)) {
              invalidLocalCoordinatorField = key
              break
            }
          }
          if (invalidLocalCoordinatorField) {
            reportLaunchFailure(`✗ Launch failed: ${invalidLocalCoordinatorField} must be a non-empty string of at most 256 characters.`)
            break
          }
          if (msg.launchCoordinator !== undefined && typeof msg.launchCoordinator !== 'boolean') {
            reportLaunchFailure('✗ Launch failed: launchCoordinator must be a boolean when provided.')
            break
          }
          if (msg.allowLowMemoryLaunch !== undefined && typeof msg.allowLowMemoryLaunch !== 'boolean') {
            reportLaunchFailure('✗ Launch failed: allowLowMemoryLaunch must be a boolean when provided.')
            break
          }
          if (msg.memoryApprovalRequired !== undefined && typeof msg.memoryApprovalRequired !== 'boolean') {
            reportLaunchFailure('✗ Launch failed: memoryApprovalRequired must be a boolean when provided.')
            break
          }
          if (msg.coordinatorCount !== undefined &&
            (!Number.isInteger(msg.coordinatorCount) || msg.coordinatorCount < 1 || msg.coordinatorCount > 19)) {
            reportLaunchFailure('✗ Launch failed: coordinatorCount must be an integer between 1 and 19.')
            break
          }
          if (msg.registerAsWorkspaceWorker !== undefined &&
            typeof msg.registerAsWorkspaceWorker !== 'boolean') {
            reportLaunchFailure('✗ Launch failed: registerAsWorkspaceWorker must be a boolean when provided.')
            break
          }
          void this.handlers.onLaunch(msg as LaunchRequest).catch(error => {
            reportLaunchFailure('✗ Launch failed: ' + String(error))
          })
        }
        break
      case 'action':
        if (this.handlers.onAction && msg.action && msg.agentId) {
          void this.handlers.onAction(msg.action, msg.agentId).catch(error => {
            const client = this.clients.get(clientId)
            client?.ws.send(JSON.stringify({
              type: 'conversation',
              timestamp: Date.now(),
              data: { role: 'sentinel', text: '✗ Action failed: ' + String(error) },
            }))
          })
        }
        break
      case 'ping':
        const c = this.clients.get(clientId)
        if (c) c.ws.send(JSON.stringify({ type: 'pong', timestamp: Date.now() }))
        break
    }
  }
}

export function getWebUIPort(): number {
  return PORT
}

let instance: WebUIServer | null = null
workspaceCanvasReportEvents.on('changed', report => {
  instance?.broadcastLocal({
    type: 'workspace-report-created',
    timestamp: Date.now(),
    data: report,
  })
})

export function getWebUIServer(): WebUIServer {
  if (!instance) instance = new WebUIServer(PORT, HOST, join(process.cwd(), '.openmcp', 'workspace-launches'))
  return instance
}