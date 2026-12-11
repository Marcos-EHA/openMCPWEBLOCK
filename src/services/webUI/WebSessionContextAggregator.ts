// WebSessionContextAggregator.ts
// Aggregates all available context about a web master session into a unified view.
// This enables any agent (including local ones like Antigravity) to understand
// what a master session has been working on and potentially continue its work.

import { workspaceInstanceChatStore, type WorkspaceInstanceChatMessage } from './WorkspaceInstanceChatStore.js'
import { isCaptureCut } from './WebSessionCaptureLimits.js'
import {
  buildIntelligentHandoffPackage,
  classifyMessageFidelity,
  sanitizeHistoricalProtocolMarkers,
} from './WorkspaceContextHandoff.js'
import { workspaceContextJournal, type WorkspaceContextEvent } from '../webRelay/WorkspaceContextJournal.js'
import {
  listMasterSessionSources,
  getMasterSessionSource,
  type MasterSessionSource,
} from '../webRelay/session/MasterSessionRegistry.js'
import { SessionBroker } from '../webRelay/session/SessionBroker.js'
import { readProjectCanvasRegister, type CanvasTask, type CanvasBlocker } from '../collaboration/ProjectCanvasStore.js'
import {
  captureWebConversationSnapshot,
  resolveSnapshotConversation,
  type ConversationMessage,
  type ConversationSnapshot,
  type DiscoveredWebConversation,
  type TabConversation,
} from './WebSessionConversationSnapshot.js'
import { mkdirSync, appendFileSync, readFileSync, writeFileSync, statSync, existsSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { join, dirname } from 'node:path'

// ── Types ──

/** A single event in the unified timeline of an instance's activity */
export interface TimelineEvent {
  /** ISO timestamp */
  at: string
  type: 'workspace-message' | 'browser-conversation' | 'tool-call' | 'task-update' | 'error' | 'lifecycle'
  icon: string
  title: string
  detail?: string
  source: 'chat-store' | 'journal' | 'cdp-snapshot' | 'lienzo'
}

export interface WebSessionStatus {
  id: string
  name: string
  platformId: string
  active: boolean
  authenticated: boolean
  canConverse?: boolean
  authenticationState?: string
  debugPort: number
}

export interface RecognizedWebConversation {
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
}

export interface WebSessionContext {
  session: WebSessionStatus
  /** Currently active conversation in the browser (when instance is open) */
  activeConversationId?: string
  /** Conversation currently selected/inspected in this context payload */
  selectedConversationId?: string
  /** Catalog of all recognized conversations (live tabs, persisted snapshots, sidebar history, workspace store) */
  recognizedConversations?: RecognizedWebConversation[]
  chatHistory: WorkspaceInstanceChatMessage[]
  journalEvents: WorkspaceContextEvent[]
  lienzoTasks: CanvasTask[]
  lienzoBlockers: CanvasBlocker[]
  /** Live conversation snapshot from the browser DOM (or selected persisted conversation) */
  liveSnapshot: ConversationSnapshot | null
  /** Reason a live browser snapshot could not be refreshed, when available. */
  snapshotError?: string
  /** All accumulated conversation snapshots (current + persisted history) */
  allConversations: ConversationSnapshot[]
  /** Unified chronological timeline merging all data sources */
  timeline: TimelineEvent[]
  contextSummary: string
  lastActivity: string | null
  canResume: boolean
}

export interface WebSessionOverviewEntry {
  session: WebSessionStatus
  messageCount: number
  journalEventCount: number
  taskCount: number
  lastActivity: string | null
  lastMessage: string | null
  canResume: boolean
}

// ── Helpers ──

function agentIdForSource(sourceId: string): string {
  return `master-session:${sourceId}`
}

function instanceIdForSource(sourceId: string): string {
  return `master-session:${sourceId}`
}

export function isWebSessionUsable(
  session: Pick<WebSessionStatus, 'active' | 'authenticated' | 'platformId' | 'canConverse'>,
): boolean {
  return session.active && (
    session.authenticated ||
    ((session.platformId === 'arena' || session.platformId === 'useai') &&
      session.canConverse === true)
  )
}

async function getSessionStatus(source: MasterSessionSource): Promise<WebSessionStatus> {
  try {
    const status = await SessionBroker.getInstance().getMasterStatus(source.id)
    return {
      id: source.id,
      name: source.name,
      platformId: source.platformId,
      active: status.active,
      authenticated: status.hasValidSession,
      canConverse: status.canConverse === true,
      authenticationState: status.authenticationState,
      debugPort: status.debugPort ?? source.debugPort,
    }
  } catch {
    return {
      id: source.id,
      name: source.name,
      platformId: source.platformId,
      active: false,
      authenticated: false,
      authenticationState: 'unverified',
      debugPort: source.debugPort,
    }
  }
}

async function getChatHistory(sourceId: string, conversationId: string, limit = 50): Promise<WorkspaceInstanceChatMessage[]> {
  const instanceId = instanceIdForSource(sourceId)
  try {
    return await workspaceInstanceChatStore.list(instanceId, conversationId, limit)
  } catch {
    return []
  }
}

async function getJournalEvents(sourceId: string, limit = 30): Promise<WorkspaceContextEvent[]> {
  const agentId = agentIdForSource(sourceId)
  try {
    return await workspaceContextJournal.search(agentId, 0, limit)
  } catch {
    return []
  }
}

async function getAssociatedLienzoItems(sourceId: string): Promise<{
  tasks: CanvasTask[]
  blockers: CanvasBlocker[]
}> {
  const agentId = agentIdForSource(sourceId)
  try {
    const register = await readProjectCanvasRegister()
    // Match tasks that mention this agent in their description or were updated by it
    const tasks = register.tasks.filter(task =>
      task.updatedBy?.includes(agentId) ||
      task.description?.includes(agentId) ||
      task.description?.includes(sourceId),
    )
    const blockers = register.blockers.filter(blocker =>
      blocker.updatedBy?.includes(agentId) ||
      blocker.description?.includes(agentId) ||
      blocker.description?.includes(sourceId) ||
      blocker.target?.includes(agentId),
    )
    return { tasks, blockers }
  } catch {
    return { tasks: [], blockers: [] }
  }
}

function buildContextSummary(
  session: WebSessionStatus,
  chatHistory: WorkspaceInstanceChatMessage[],
  journalEvents: WorkspaceContextEvent[],
  tasks: CanvasTask[],
  liveSnapshot?: ConversationSnapshot | null,
): string {
  const parts: string[] = []

  // Session status
  const platformLabels: Record<string, string> = {
    chatgpt: 'ChatGPT',
    claude: 'Claude',
    zai: 'Z.ai',
    chatx: 'ChatX',
    kimi: 'Kimi',
    arena: 'Arena',
    useai: 'Use AI',
  }
  const platformLabel = platformLabels[session.platformId] ?? session.platformId
  parts.push(`${session.name} (${platformLabel})`)
  if (session.active && session.authenticated) {
    parts.push('· activa y autenticada')
  } else if (session.active && session.platformId === 'arena' && session.canConverse) {
    parts.push('· Direct Chat disponible; autenticación no verificada')
  } else if (session.active && session.platformId === 'useai' && session.canConverse) {
    parts.push('· composer disponible; autenticación no verificada')
  } else if (session.active && session.authenticationState === 'unverified') {
    parts.push('· abierta; autenticación no verificada')
  } else if (session.active) {
    parts.push('· abierta pero sin autenticar')
  } else {
    parts.push('· desconectada')
  }

  // Chat activity
  const userMessages = chatHistory.filter(m => m.role === 'user')
  const assistantMessages = chatHistory.filter(m => m.role === 'assistant')
  const errorMessages = chatHistory.filter(m => m.role === 'error')
  if (chatHistory.length > 0) {
    parts.push(`· ${userMessages.length} prompts enviados, ${assistantMessages.length} respuestas capturadas`)
    if (errorMessages.length > 0) {
      parts.push(`· ${errorMessages.length} errores registrados`)
    }
  } else {
    parts.push('· sin intercambios registrados a través del workspace')
  }

  // Journal activity
  if (journalEvents.length > 0) {
    parts.push(`· ${journalEvents.length} eventos en el journal`)
  }

  // Lienzo tasks
  if (tasks.length > 0) {
    const inProgress = tasks.filter(t => t.status === 'in_progress').length
    const completed = tasks.filter(t => t.status === 'completed').length
    const blocked = tasks.filter(t => t.status === 'blocked').length
    const taskParts: string[] = []
    if (inProgress > 0) taskParts.push(`${inProgress} en progreso`)
    if (completed > 0) taskParts.push(`${completed} completadas`)
    if (blocked > 0) taskParts.push(`${blocked} bloqueadas`)
    parts.push(`· Tareas del lienzo: ${taskParts.join(', ') || tasks.length + ' asociadas'}`)
  }

  // Live snapshot
  if (liveSnapshot && liveSnapshot.messages.length > 0) {
    parts.push(`· Conversación visible en el navegador: ${liveSnapshot.messages.length} mensajes capturados en tiempo real`)
    if (liveSnapshot.pageTitle) parts.push(`· Página: "${liveSnapshot.pageTitle}"`)
  } else if (session.active && !liveSnapshot) {
    parts.push('· Navegador activo pero no se detectó conversación en la página')
  }

  return parts.join(' ')
}

function determineLastActivity(
  chatHistory: WorkspaceInstanceChatMessage[],
  journalEvents: WorkspaceContextEvent[],
): string | null {
  let latest: number | null = null

  if (chatHistory.length > 0) {
    const chatLast = chatHistory[chatHistory.length - 1]!.timestamp
    if (latest === null || chatLast > latest) latest = chatLast
  }

  if (journalEvents.length > 0) {
    const journalLast = Date.parse(journalEvents[journalEvents.length - 1]!.timestamp)
    if (!isNaN(journalLast) && (latest === null || journalLast > latest)) latest = journalLast
  }

  return latest !== null ? new Date(latest).toISOString() : null
}

// ── Public API ──

/**
 * Get the full aggregated context for a single web master session.
 * Combines session status, chat store, journal, lienzo data, live browser snapshot,
 * accumulated conversation history, and a unified timeline.
 */
export async function getWebSessionContext(
  sourceId: string,
  options?: { conversationId?: string },
): Promise<WebSessionContext> {
  const source = getMasterSessionSource(sourceId)
  const [session, journalEvents, { tasks, blockers }] = await Promise.all([
    getSessionStatus(source),
    getJournalEvents(sourceId),
    getAssociatedLienzoItems(sourceId),
  ])

  const requestedConversationId = options?.conversationId?.trim() || undefined
  let allConversations = getPersistedSnapshots(sourceId)
  let liveCaptured: ConversationSnapshot | null = null
  let liveSnapshot: ConversationSnapshot | null = null
  let snapshotError: string | undefined
  let activeConversationId: string | undefined
  let conversationId: string | undefined = requestedConversationId
  let activeIdentityUnresolved = false
  const { getWebConversationIdFromUrl } = await import('../webRelay/WebRelayProvider.js')
  if (session.active) {
    try {
      activeConversationId = await (await import('../webRelay/WebRelayProvider.js'))
        .getActiveWebConversationId(session.debugPort, session.platformId)
      if (!conversationId) {
        conversationId = activeConversationId
      }
    } catch (error) {
      if (!requestedConversationId) {
        activeIdentityUnresolved = true
      }
      snapshotError = error instanceof Error ? error.message : String(error)
    }
    try {
      const captured = await captureWebConversationSnapshot(session.debugPort, session.platformId, sourceId)
      liveCaptured = captured
      try {
        persistSnapshotWithTabs(captured)
      } catch (error) {
        snapshotError = `La conversación se capturó, pero no se pudo guardar el snapshot: ${error instanceof Error ? error.message : String(error)}`
      }
      allConversations = getPersistedSnapshots(sourceId)
      if (conversationId) {
        const selection = resolveSnapshotConversation(
          [captured],
          session.platformId,
          getWebConversationIdFromUrl,
          conversationId,
        )
        const persistedSelection = resolveSnapshotConversation(
          allConversations,
          session.platformId,
          getWebConversationIdFromUrl,
          conversationId,
        )
        if (selection.match) {
          const mergedMessages = mergeSnapshotMessages(
            persistedSelection.match?.tab.messages ?? [],
            selection.match.tab.messages,
          )
          const mergedDiscovered = mergeDiscoveredConversations(
            persistedSelection.match?.snapshot.discoveredConversations ?? [],
            selection.match.tab.discoveredConversations ?? captured.discoveredConversations ?? [],
          )
          const liveTitle = selection.match.tab.tabTitle
          const persistedTitle = persistedSelection.match?.tab.tabTitle
          const resolvedTitle = (!isGenericBrowserPageTitle(liveTitle) ? liveTitle : persistedTitle) || liveTitle
          const mergedTab: TabConversation = {
            ...selection.match.tab,
            tabTitle: resolvedTitle,
            messages: mergedMessages,
            ...(mergedDiscovered.length > 0 ? { discoveredConversations: mergedDiscovered } : {}),
          }
          liveSnapshot = {
            ...selection.match.snapshot,
            conversationUrl: mergedTab.tabUrl,
            messages: mergedMessages,
            pageTitle: resolvedTitle,
            truncated: isCaptureCut(mergedMessages),
            tabs: [mergedTab],
            ...(mergedDiscovered.length > 0 ? { discoveredConversations: mergedDiscovered } : {}),
          }
        } else if (!requestedConversationId && !persistedSelection.match) {
          snapshotError ??= `No se encontró la conversación activa "${conversationId}" dentro de las pestañas capturadas.`
        }
      }
    } catch (error) {
      snapshotError ??= error instanceof Error ? error.message : String(error)
    }
  }

  if (!conversationId && !session.active) {
    const selection = resolveSnapshotConversation(allConversations, session.platformId, getWebConversationIdFromUrl)
    if (selection.match) {
      if (selection.match.conversationId === 'main' || selection.match.conversationId === 'new') {
        snapshotError = 'El snapshot guardado no contiene un ID de conversación confiable; se conserva en el historial pero no se asocia a la conversación actual.'
      } else {
        conversationId = selection.match.conversationId
      }
    } else if (selection.ambiguous) {
      // Pick the most recent reliable conversation so offline multi-conversation instances remain immediately inspectable
      for (let i = allConversations.length - 1; i >= 0; i--) {
        const snap = allConversations[i]!
        const candidate = resolveSnapshotConversation([snap], session.platformId, getWebConversationIdFromUrl)
        if (candidate.match && candidate.match.conversationId !== 'main' && candidate.match.conversationId !== 'new') {
          conversationId = candidate.match.conversationId
          break
        }
      }
      if (!conversationId) {
        snapshotError = 'Hay varias conversaciones guardadas para esta instancia y no se seleccionó una automáticamente.'
      }
    } else {
      liveSnapshot = getPersistedSnapshot(sourceId)
    }
  }

  if (conversationId && !liveSnapshot) {
    const selection = resolveSnapshotConversation(
      allConversations,
      session.platformId,
      getWebConversationIdFromUrl,
      conversationId,
    )
    if (selection.match) {
      liveSnapshot = {
        ...selection.match.snapshot,
        conversationUrl: selection.match.tab.tabUrl,
        messages: selection.match.tab.messages,
        pageTitle: selection.match.tab.tabTitle,
        truncated: isCaptureCut(selection.match.tab.messages),
        tabs: [selection.match.tab],
        ...(selection.match.snapshot.discoveredConversations
          ? { discoveredConversations: selection.match.snapshot.discoveredConversations }
          : {}),
      }
    }
  }
  const chatHistory = conversationId && !activeIdentityUnresolved
    ? await getChatHistory(sourceId, conversationId)
    : []

  let workspaceConversations: { conversationId: string; messageCount: number; lastTimestamp: number }[] = []
  try {
    workspaceConversations = await workspaceInstanceChatStore.listConversations({
      instanceId: instanceIdForSource(sourceId),
      limit: 50,
    })
  } catch {
    workspaceConversations = []
  }

  const recognizedConversations = buildRecognizedConversations({
    platformId: session.platformId,
    getConversationIdFromUrl: getWebConversationIdFromUrl,
    activeConversationId,
    selectedConversationId: conversationId,
    liveCaptured,
    persistedSnapshots: allConversations,
    workspaceConversations,
  })

  const lastActivity = determineLastActivity(chatHistory, journalEvents)
  const contextSummary = buildContextSummary(session, chatHistory, journalEvents, tasks, liveSnapshot)

  // Build unified timeline from all sources
  const timeline = buildTimeline(chatHistory, journalEvents, tasks, blockers, liveSnapshot, allConversations)

  // Can resume if: session is active+authenticated, or if there's recorded context
  const hasContext = chatHistory.length > 0 || journalEvents.length > 0 || tasks.length > 0 ||
    liveSnapshot !== null || allConversations.length > 0 || recognizedConversations.length > 0
  const canResume = isWebSessionUsable(session) || hasContext

  return {
    session,
    ...(activeConversationId ? { activeConversationId } : {}),
    ...(conversationId ? { selectedConversationId: conversationId } : {}),
    recognizedConversations,
    chatHistory,
    journalEvents,
    lienzoTasks: tasks,
    lienzoBlockers: blockers,
    liveSnapshot,
    ...(snapshotError ? { snapshotError } : {}),
    allConversations,
    timeline,
    contextSummary,
    lastActivity,
    canResume,
  }
}

/**
 * Get an overview of ALL registered web master sessions with minimal context.
 * Used for the panoramic view in the workspace UI.
 */
export async function getWebSessionsOverview(): Promise<WebSessionOverviewEntry[]> {
  const sources = listMasterSessionSources()
  return Promise.all(sources.map(async source => {
    const [session, journalEvents, { tasks }] = await Promise.all([
      getSessionStatus(source),
      getJournalEvents(source.id, 5),
      getAssociatedLienzoItems(source.id),
    ])
    const { getWebConversationIdFromUrl, getActiveWebConversationId } =
      await import('../webRelay/WebRelayProvider.js')
    let conversationId: string | undefined
    if (session.active) {
      try {
        conversationId = await getActiveWebConversationId(session.debugPort, session.platformId)
      } catch {
        conversationId = undefined
      }
    } else {
      const selected = resolveSnapshotConversation(
        getPersistedSnapshots(source.id),
        session.platformId,
        getWebConversationIdFromUrl,
      )
      if (selected.match?.conversationId !== 'main' && selected.match?.conversationId !== 'new') {
        conversationId = selected.match?.conversationId
      }
    }
    const chatHistory = conversationId ? await getChatHistory(source.id, conversationId, 5) : []

    const lastActivity = determineLastActivity(chatHistory, journalEvents)
    const lastMessage = chatHistory.length > 0
      ? chatHistory[chatHistory.length - 1]!.text.slice(0, 100)
      : null
    const hasContext = chatHistory.length > 0 || journalEvents.length > 0 || tasks.length > 0

    return {
      session,
      messageCount: chatHistory.length,
      journalEventCount: journalEvents.length,
      taskCount: tasks.length,
      lastActivity,
      lastMessage,
      canResume: isWebSessionUsable(session) || hasContext,
    }
  }))
}

// ── Snapshot Persistence ──

function getSnapshotStorePath(): string {
  const appData = process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local')
  const projectKey = createHash('sha256').update(process.cwd()).digest('hex').slice(0, 20)
  return join(appData, 'openMCPWEBLOCK', 'workspace-snapshots', `${projectKey}.jsonl`)
}

interface SnapshotStoreCacheState {
  filePath: string
  size: number
  mtimeMs: number
  lineCount: number
  uniqueCount: number
  bySource: Map<string, Map<string, ConversationSnapshot>>
}

let snapshotStoreCache: SnapshotStoreCacheState | null = null

function loadSnapshotStoreIndex(): SnapshotStoreCacheState {
  const filePath = getSnapshotStorePath()
  if (!existsSync(filePath)) {
    snapshotStoreCache = {
      filePath,
      size: 0,
      mtimeMs: 0,
      lineCount: 0,
      uniqueCount: 0,
      bySource: new Map(),
    }
    return snapshotStoreCache
  }
  try {
    const st = statSync(filePath)
    if (
      snapshotStoreCache &&
      snapshotStoreCache.filePath === filePath &&
      snapshotStoreCache.size === st.size &&
      snapshotStoreCache.mtimeMs === st.mtimeMs
    ) {
      return snapshotStoreCache
    }
    const lines = readFileSync(filePath, 'utf8').split('\n').filter(Boolean)
    const bySource = new Map<string, Map<string, ConversationSnapshot>>()
    let uniqueCount = 0
    for (const line of lines) {
      try {
        const snapshot = JSON.parse(line) as ConversationSnapshot
        if (!snapshot?.sourceId) continue
        let byUrl = bySource.get(snapshot.sourceId)
        if (!byUrl) {
          byUrl = new Map()
          bySource.set(snapshot.sourceId, byUrl)
        }
        const key = snapshot.conversationUrl || snapshot.capturedAt
        if (!byUrl.has(key)) uniqueCount++
        byUrl.set(key, snapshot)
      } catch {
        continue
      }
    }
    snapshotStoreCache = {
      filePath,
      size: st.size,
      mtimeMs: st.mtimeMs,
      lineCount: lines.length,
      uniqueCount,
      bySource,
    }
    return snapshotStoreCache
  } catch {
    return {
      filePath,
      size: 0,
      mtimeMs: 0,
      lineCount: 0,
      uniqueCount: 0,
      bySource: new Map(),
    }
  }
}

/**
 * Persist a conversation snapshot so it survives browser close.
 * Appends to a JSONL file keyed by project.
 */
function mergeDiscoveredConversations(
  previous: readonly DiscoveredWebConversation[],
  current: readonly DiscoveredWebConversation[],
): DiscoveredWebConversation[] {
  const byKey = new Map<string, DiscoveredWebConversation>()
  for (const item of previous) {
    if (!item?.conversationUrl) continue
    const key = item.conversationId || item.conversationUrl
    byKey.set(key, { ...item, active: false })
  }
  for (const item of current) {
    if (!item?.conversationUrl) continue
    const key = item.conversationId || item.conversationUrl
    const prev = byKey.get(key)
    byKey.set(key, {
      conversationId: item.conversationId || prev?.conversationId || key,
      conversationUrl: item.conversationUrl || prev?.conversationUrl || '',
      title: item.title || prev?.title || '',
      active: item.active ?? false,
    })
  }
  return [...byKey.values()].slice(0, 80)
}

export function persistSnapshot(snapshot: ConversationSnapshot): void {
  const previous = getPersistedSnapshots(snapshot.sourceId)
    .find(candidate => candidate.conversationUrl === snapshot.conversationUrl)
  const mergedMessages = mergeSnapshotMessages(previous?.messages ?? [], snapshot.messages)
  const mergedDiscovered = mergeDiscoveredConversations(
    previous?.discoveredConversations ?? [],
    snapshot.discoveredConversations ?? [],
  )
  const mergedTabs = snapshot.tabs?.map(tab => {
    const previousTab = previous?.tabs?.find(candidate => candidate.tabUrl === tab.tabUrl)
    const tabDiscovered = mergeDiscoveredConversations(
      previousTab?.discoveredConversations ?? [],
      tab.discoveredConversations ?? [],
    )
    return {
      ...tab,
      messages: mergeSnapshotMessages(previousTab?.messages ?? [], tab.messages),
      ...(tabDiscovered.length > 0 ? { discoveredConversations: tabDiscovered } : {}),
    }
  })
  const persistedSnapshot: ConversationSnapshot = {
    ...snapshot,
    messages: mergedMessages,
    ...(mergedTabs ? { tabs: mergedTabs } : {}),
    ...(mergedDiscovered.length > 0 ? { discoveredConversations: mergedDiscovered } : {}),
  }
  if (previous && JSON.stringify({
    platformId: previous.platformId,
    messages: previous.messages,
    pageTitle: previous.pageTitle,
    truncated: previous.truncated,
    tabs: previous.tabs,
    discoveredConversations: previous.discoveredConversations,
  }) === JSON.stringify({
    platformId: persistedSnapshot.platformId,
    messages: persistedSnapshot.messages,
    pageTitle: persistedSnapshot.pageTitle,
    truncated: persistedSnapshot.truncated,
    tabs: persistedSnapshot.tabs,
    discoveredConversations: persistedSnapshot.discoveredConversations,
  })) return
  const filePath = getSnapshotStorePath()
  mkdirSync(dirname(filePath), { recursive: true })
  const index = loadSnapshotStoreIndex()
  let byUrl = index.bySource.get(persistedSnapshot.sourceId)
  if (!byUrl) {
    byUrl = new Map()
    index.bySource.set(persistedSnapshot.sourceId, byUrl)
  }
  const key = persistedSnapshot.conversationUrl || persistedSnapshot.capturedAt
  if (!byUrl.has(key)) index.uniqueCount++
  byUrl.set(key, persistedSnapshot)
  index.lineCount++
  if (index.lineCount > Math.max(80, index.uniqueCount * 3) || index.size > 8 * 1024 * 1024) {
    const allSnapshots: string[] = []
    for (const sourceMap of index.bySource.values()) {
      for (const snap of sourceMap.values()) {
        allSnapshots.push(JSON.stringify(snap))
      }
    }
    writeFileSync(filePath, `${allSnapshots.join('\n')}\n`, { encoding: 'utf8', mode: 0o600 })
    index.lineCount = allSnapshots.length
  } else {
    appendFileSync(filePath, `${JSON.stringify(persistedSnapshot)}\n`, { encoding: 'utf8', mode: 0o600 })
  }
  try {
    const st = statSync(filePath)
    index.size = st.size
    index.mtimeMs = st.mtimeMs
  } catch { /* ignore */ }
}

function mergeSnapshotMessages(
  previous: ConversationMessage[],
  current: ConversationMessage[],
): ConversationMessage[] {
  const cap = 500
  // History saved before the Claude extractor was fixed holds only user messages, some of them
  // counted twice by nested containers. The first capture that has replies replaces that history;
  // appending it instead would leave every prompt twice.
  if (
    previous.length > 0 &&
    previous.every(message => message.role === 'user') &&
    current.some(message => message.role === 'assistant')
  ) {
    return current.slice(-cap)
  }
  // The newest stored message may have been captured while the assistant was still writing it,
  // so the same reply can reappear longer in the next capture. Only that message, only for the
  // assistant, and only when the new text extends the old one counts as the same message.
  // A user message never merges by prefix, so a repeated prompt stays a separate message.
  const isSameMessage = (
    oldMessage: ConversationMessage,
    newMessage: ConversationMessage,
    isNewestStored: boolean,
  ): boolean =>
    oldMessage.role === newMessage.role &&
    (oldMessage.text === newMessage.text ||
      (isNewestStored && newMessage.role === 'assistant' &&
        newMessage.text.length > oldMessage.text.length &&
        newMessage.text.startsWith(oldMessage.text)))
  let overlap = Math.min(previous.length, current.length)
  while (overlap > 0) {
    let matches = true
    for (let index = 0; index < overlap; index++) {
      const oldIndex = previous.length - overlap + index
      if (!isSameMessage(previous[oldIndex]!, current[index]!, oldIndex === previous.length - 1)) {
        matches = false
        break
      }
    }
    if (matches) break
    overlap--
  }
  // The overlapping tail of the stored history is replaced by its newer capture; nothing before it changes.
  return [...previous.slice(0, previous.length - overlap), ...current].slice(-cap)
}

export function persistSnapshotWithTabs(snapshot: ConversationSnapshot): void {
  if (snapshot.messages.length > 0 || (snapshot.discoveredConversations?.length ?? 0) > 0) {
    persistSnapshot(snapshot)
  }
  for (const tab of snapshot.tabs ?? []) {
    if ((tab.messages.length === 0 && (tab.discoveredConversations?.length ?? 0) === 0) || tab.tabUrl === snapshot.conversationUrl) continue
    persistSnapshot({
      sourceId: snapshot.sourceId,
      platformId: snapshot.platformId,
      conversationUrl: tab.tabUrl,
      messages: tab.messages,
      capturedAt: snapshot.capturedAt,
      pageTitle: tab.tabTitle,
      truncated: isCaptureCut(tab.messages),
      tabs: [tab],
      ...(tab.discoveredConversations?.length ? { discoveredConversations: tab.discoveredConversations } : {}),
    })
  }
}

function isGenericBrowserPageTitle(title?: string): boolean {
  if (!title) return true
  return /^(\(\d+\)\s*)?(Arena\s*\|\s*Benchmark|LMArena|Chatbot Arena|ChatGPT|Claude|Kimi|Z\.ai)/i.test(title.trim())
}

export function buildRecognizedConversations(options: {
  platformId: string
  getConversationIdFromUrl: (platformId: string, url: string) => string | undefined
  activeConversationId?: string
  selectedConversationId?: string
  liveCaptured?: ConversationSnapshot | null
  persistedSnapshots?: readonly ConversationSnapshot[]
  workspaceConversations?: readonly { conversationId: string; messageCount: number; lastTimestamp: number }[]
}): RecognizedWebConversation[] {
  const {
    platformId,
    getConversationIdFromUrl,
    activeConversationId,
    selectedConversationId,
    liveCaptured,
    persistedSnapshots = [],
    workspaceConversations = [],
  } = options

  const byId = new Map<string, RecognizedWebConversation>()
  const sidebarOrder: string[] = []

  const deriveTitleFromTab = (tab: TabConversation): string => {
    if (tab.tabTitle && !isGenericBrowserPageTitle(tab.tabTitle)) {
      return tab.tabTitle.trim()
    }
    if (tab.discoveredConversations?.length) {
      const matched = tab.discoveredConversations.find(c => c.active || (tab.tabUrl && tab.tabUrl.includes(c.conversationUrl)))
      if (matched?.title) return matched.title.trim()
    }
    const firstUser = tab.messages.find(m => m.role === 'user')?.text?.trim()
    if (firstUser) {
      const clean = firstUser.replace(/\s+/g, ' ')
      return clean.length > 80 ? `${clean.slice(0, 77)}...` : clean
    }
    return tab.tabTitle?.trim() || ''
  }

  const upsertFromDiscovered = (items: readonly DiscoveredWebConversation[] | undefined, defaultCapturedAt?: string) => {
    if (!items) return
    for (const item of items) {
      if (!item?.conversationUrl) continue
      const convId = item.conversationId || getConversationIdFromUrl(platformId, item.conversationUrl)
      if (!convId || convId === 'main' || convId === 'new') continue
      if (!sidebarOrder.includes(convId)) sidebarOrder.push(convId)
      const existing = byId.get(convId)
      const cleanTitle = (item.title || '').trim()
      if (!existing) {
        byId.set(convId, {
          conversationId: convId,
          title: cleanTitle || convId,
          conversationUrl: item.conversationUrl,
          activeInBrowser: Boolean(item.active || convId === activeConversationId),
          selected: convId === selectedConversationId,
          hasCapturedMessages: false,
          capturedMessageCount: 0,
          workspaceMessageCount: 0,
          ...(defaultCapturedAt ? { capturedAt: defaultCapturedAt } : {}),
          source: 'sidebar-only',
        })
      } else {
        if (cleanTitle && (!existing.title || existing.title === convId || isGenericBrowserPageTitle(existing.title))) {
          existing.title = cleanTitle
        }
        if (!existing.conversationUrl && item.conversationUrl) {
          existing.conversationUrl = item.conversationUrl
        }
        if (item.active || convId === activeConversationId) {
          existing.activeInBrowser = true
        }
      }
    }
  }

  for (const snap of persistedSnapshots) {
    upsertFromDiscovered(snap.discoveredConversations, snap.capturedAt)
    const tabs: TabConversation[] = snap.tabs?.length
      ? snap.tabs
      : [{
          tabUrl: snap.conversationUrl,
          tabTitle: snap.pageTitle,
          messages: snap.messages,
          ...(snap.discoveredConversations ? { discoveredConversations: snap.discoveredConversations } : {}),
        }]
    for (const tab of tabs) {
      upsertFromDiscovered(tab.discoveredConversations, snap.capturedAt)
      const convId = getConversationIdFromUrl(platformId, tab.tabUrl)
      if (!convId || convId === 'main' || convId === 'new') continue
      const existing = byId.get(convId)
      const tabTitle = deriveTitleFromTab(tab)
      const msgCount = tab.messages.length
      if (!existing) {
        byId.set(convId, {
          conversationId: convId,
          title: tabTitle || convId,
          conversationUrl: tab.tabUrl,
          activeInBrowser: convId === activeConversationId,
          selected: convId === selectedConversationId,
          hasCapturedMessages: msgCount > 0,
          capturedMessageCount: msgCount,
          workspaceMessageCount: 0,
          capturedAt: snap.capturedAt,
          source: msgCount > 0 ? 'persisted-snapshot' : 'sidebar-only',
        })
      } else {
        if (tabTitle && (!existing.title || existing.title === convId || isGenericBrowserPageTitle(existing.title))) {
          existing.title = tabTitle
        }
        if (tab.tabUrl) existing.conversationUrl = tab.tabUrl
        if (msgCount >= existing.capturedMessageCount) {
          existing.capturedMessageCount = msgCount
          if (msgCount > 0) {
            existing.hasCapturedMessages = true
            existing.source = 'persisted-snapshot'
          }
        }
        if (snap.capturedAt && (!existing.capturedAt || snap.capturedAt > existing.capturedAt)) {
          existing.capturedAt = snap.capturedAt
        }
      }
    }
  }

  if (liveCaptured) {
    upsertFromDiscovered(liveCaptured.discoveredConversations, liveCaptured.capturedAt)
    const liveTabs: TabConversation[] = liveCaptured.tabs?.length
      ? liveCaptured.tabs
      : [{
          tabUrl: liveCaptured.conversationUrl,
          tabTitle: liveCaptured.pageTitle,
          messages: liveCaptured.messages,
          ...(liveCaptured.discoveredConversations ? { discoveredConversations: liveCaptured.discoveredConversations } : {}),
        }]
    for (const tab of liveTabs) {
      upsertFromDiscovered(tab.discoveredConversations, liveCaptured.capturedAt)
      const convId = getConversationIdFromUrl(platformId, tab.tabUrl)
      if (!convId || convId === 'main' || convId === 'new') continue
      const existing = byId.get(convId)
      const tabTitle = deriveTitleFromTab(tab)
      const msgCount = Math.max(tab.messages.length, existing?.capturedMessageCount ?? 0)
      byId.set(convId, {
        conversationId: convId,
        title: (tabTitle && !isGenericBrowserPageTitle(tabTitle) ? tabTitle : existing?.title) || convId,
        conversationUrl: tab.tabUrl || existing?.conversationUrl,
        activeInBrowser: convId === activeConversationId,
        selected: convId === selectedConversationId,
        hasCapturedMessages: msgCount > 0,
        capturedMessageCount: msgCount,
        workspaceMessageCount: existing?.workspaceMessageCount ?? 0,
        capturedAt: liveCaptured.capturedAt || existing?.capturedAt,
        source: 'live-tab',
      })
    }
  }

  for (const ws of workspaceConversations) {
    const convId = ws.conversationId
    if (!convId || convId === 'main' || convId === 'new') continue
    const existing = byId.get(convId)
    const wsIso = ws.lastTimestamp ? new Date(ws.lastTimestamp).toISOString() : undefined
    if (!existing) {
      byId.set(convId, {
        conversationId: convId,
        title: convId,
        activeInBrowser: convId === activeConversationId,
        selected: convId === selectedConversationId,
        hasCapturedMessages: false,
        capturedMessageCount: 0,
        workspaceMessageCount: ws.messageCount,
        ...(wsIso ? { capturedAt: wsIso } : {}),
        source: 'workspace-store',
      })
    } else {
      existing.workspaceMessageCount = Math.max(existing.workspaceMessageCount, ws.messageCount)
      if (wsIso && (!existing.capturedAt || wsIso > existing.capturedAt)) {
        existing.capturedAt = wsIso
      }
    }
  }

  for (const entry of byId.values()) {
    entry.activeInBrowser = entry.conversationId === activeConversationId
    entry.selected = entry.conversationId === selectedConversationId
  }

  return [...byId.values()].sort((a, b) => {
    if (a.activeInBrowser !== b.activeInBrowser) return a.activeInBrowser ? -1 : 1
    if (a.selected !== b.selected) return a.selected ? -1 : 1
    const aHasData = a.hasCapturedMessages || a.workspaceMessageCount > 0
    const bHasData = b.hasCapturedMessages || b.workspaceMessageCount > 0
    if (aHasData !== bHasData) return aHasData ? -1 : 1
    if (aHasData && bHasData && a.capturedAt && b.capturedAt && a.capturedAt !== b.capturedAt) {
      return b.capturedAt.localeCompare(a.capturedAt)
    }
    const aIdx = sidebarOrder.indexOf(a.conversationId)
    const bIdx = sidebarOrder.indexOf(b.conversationId)
    if (aIdx !== -1 && bIdx !== -1 && aIdx !== bIdx) return aIdx - bIdx
    return (b.capturedAt || '').localeCompare(a.capturedAt || '')
  })
}

/**
 * Read the most recent persisted snapshot for a given sourceId (backward compat).
 */
export function getPersistedSnapshot(sourceId: string): ConversationSnapshot | null {
  const all = getPersistedSnapshots(sourceId)
  return all.length > 0 ? all[all.length - 1]! : null
}

/**
 * Read ALL persisted snapshots for a sourceId, grouped by conversationUrl.
 * Returns the latest snapshot per unique conversation URL, sorted by capturedAt.
 * This means if the user switched between 5 different conversations over time,
 * we return 5 snapshots (one per conversation), each being the latest capture.
 */
export function getPersistedSnapshots(sourceId: string): ConversationSnapshot[] {
  const index = loadSnapshotStoreIndex()
  const byUrl = index.bySource.get(sourceId)
  if (!byUrl || byUrl.size === 0) return []
  return [...byUrl.values()].sort((a, b) =>
    (a.capturedAt || '').localeCompare(b.capturedAt || '')
  )
}

// ── Unified Timeline ──

/**
 * Build a unified chronological timeline from all data sources.
 * Merges chat store, journal, lienzo, and CDP snapshots into a single narrative.
 */
function buildTimeline(
  chatHistory: WorkspaceInstanceChatMessage[],
  journalEvents: WorkspaceContextEvent[],
  tasks: CanvasTask[],
  blockers: CanvasBlocker[],
  liveSnapshot: ConversationSnapshot | null,
  allConversations: ConversationSnapshot[],
): TimelineEvent[] {
  const events: TimelineEvent[] = []

  // Chat store messages
  for (const msg of chatHistory) {
    const at = new Date(msg.timestamp).toISOString()
    if (msg.role === 'user') {
      events.push({
        at, type: 'workspace-message', icon: '👤', source: 'chat-store',
        title: 'Prompt via workspace',
        detail: (msg.text || '').slice(0, 300),
      })
    } else if (msg.role === 'assistant') {
      events.push({
        at, type: 'workspace-message', icon: '🤖', source: 'chat-store',
        title: `Respuesta${msg.model ? ' (' + msg.model + ')' : ''}${msg.responseState === 'truncated' ? ' [truncada]' : ''}`,
        detail: (msg.text || '').slice(0, 300),
      })
    } else if (msg.role === 'error') {
      events.push({
        at, type: 'error', icon: '⚠', source: 'chat-store',
        title: 'Error',
        detail: (msg.text || '').slice(0, 200),
      })
    }
  }

  // Journal events (tool calls, agent messages, etc.)
  for (const event of journalEvents) {
    const at = event.timestamp
    if (event.type === 'tool-call') {
      events.push({
        at, type: 'tool-call', icon: '🔧', source: 'journal',
        title: `Tool: ${event.toolName || 'unknown'}`,
        detail: event.durationMs ? `${event.durationMs}ms` : undefined,
      })
    } else if (event.type === 'tool-result') {
      events.push({
        at, type: 'tool-call', icon: '📤', source: 'journal',
        title: `Resultado: ${event.toolName || 'tool'}`,
        detail: event.success === false ? 'fallido' : undefined,
      })
    } else if (event.type === 'tool-error') {
      events.push({
        at, type: 'error', icon: '❌', source: 'journal',
        title: `Error en tool: ${event.toolName || 'unknown'}`,
        detail: (event.text || '').slice(0, 200),
      })
    } else if (event.type === 'agent-message') {
      events.push({
        at, type: 'workspace-message', icon: '💬', source: 'journal',
        title: 'Mensaje del agente',
        detail: (event.text || '').slice(0, 200),
      })
    } else if (event.type === 'agent-blocked') {
      events.push({
        at, type: 'error', icon: '🚫', source: 'journal',
        title: 'Agente bloqueado',
        detail: (event.text || '').slice(0, 200),
      })
    } else if (event.type === 'task-started' || event.type === 'task-finished') {
      events.push({
        at, type: 'task-update', icon: event.type === 'task-started' ? '▶' : '✅', source: 'journal',
        title: event.type === 'task-started' ? 'Tarea iniciada' : `Tarea finalizada${event.taskStatus ? ' (' + event.taskStatus + ')' : ''}`,
        detail: event.taskId || (event.text || '').slice(0, 150),
      })
    }
  }

  // Lienzo task updates
  for (const task of tasks) {
    if (task.updatedAt) {
      const statusIcons: Record<string, string> = {
        in_progress: '🔄', completed: '✅', blocked: '🚫', pending: '⏳', review: '👁',
      }
      events.push({
        at: task.updatedAt, type: 'task-update', icon: statusIcons[task.status] || '📋', source: 'lienzo',
        title: `${task.id}: ${task.title}`,
        detail: `[${task.status}]${task.updatedBy ? ' por ' + task.updatedBy : ''}`,
      })
    }
  }

  // Blocker updates
  for (const blocker of blockers) {
    if (blocker.updatedAt) {
      events.push({
        at: blocker.updatedAt, type: 'error', icon: blocker.status === 'active' ? '🔴' : '✅', source: 'lienzo',
        title: `Bloqueante: ${blocker.title}`,
        detail: `[${blocker.status}]`,
      })
    }
  }

  // Live CDP snapshot (current browser state)
  if (liveSnapshot && liveSnapshot.messages.length > 0) {
    events.push({
      at: liveSnapshot.capturedAt, type: 'browser-conversation', icon: '🔴', source: 'cdp-snapshot',
      title: `Conversación en navegador: ${liveSnapshot.pageTitle || liveSnapshot.conversationUrl || 'pestaña activa'}`,
      detail: `${liveSnapshot.messages.length} mensajes visibles` +
        (liveSnapshot.tabs && liveSnapshot.tabs.length > 1 ? ` en ${liveSnapshot.tabs.length} pestañas` : ''),
    })
  }

  // Persisted snapshots (historical conversations)
  for (const snap of allConversations) {
    if (liveSnapshot && snap.conversationUrl === liveSnapshot.conversationUrl) continue
    if (snap.messages.length > 0) {
      events.push({
        at: snap.capturedAt, type: 'browser-conversation', icon: '💾', source: 'cdp-snapshot',
        title: `Snapshot: ${snap.pageTitle || snap.conversationUrl || 'conversación'}`,
        detail: `${snap.messages.length} mensajes capturados`,
      })
    }
  }

  // Sort chronologically
  events.sort((a, b) => a.at.localeCompare(b.at))
  return events
}

// ── Copyable Context Text ──

/**
 * Generate a comprehensive, structured context of a session.
 * Designed to be consumed by any AI agent (Sentinel, relay, local, or external)
 * to understand what happened and continue work intelligently.
 *
 * Format: Markdown with clear sections — readable by humans AND parseable by agents.
 */
export function generateCopyableContext(context: WebSessionContext): string {
  const lines: string[] = []
  const platformLabels: Record<string, string> = {
    chatgpt: 'ChatGPT', claude: 'Claude', zai: 'Z.ai', chatx: 'ChatX', kimi: 'Kimi', arena: 'Arena', useai: 'Use AI',
  }
  const platform = platformLabels[context.session.platformId] ?? context.session.platformId

  // ── Header: identity & state ──
  lines.push(`# Contexto de instancia: ${context.session.name}`)
  lines.push(`- **Plataforma**: ${platform}`)
  const sessionState = !context.session.active
    ? 'desconectada'
    : context.session.authenticated
      ? 'activa, autenticada'
      : context.session.platformId === 'arena' && context.session.canConverse
        ? 'activa; Direct Chat disponible, autenticación no verificada'
        : context.session.platformId === 'useai' && context.session.canConverse
          ? 'activa; composer Use AI disponible, autenticación no verificada'
        : context.session.authenticationState === 'unverified'
          ? 'activa; autenticación no verificada'
          : 'activa, sin autenticar'
  lines.push(`- **Estado**: ${sessionState}`)
  if (context.lastActivity) {
    lines.push(`- **Última actividad**: ${new Date(context.lastActivity).toLocaleString()}`)
  }

  // Stats summary
  const stats: string[] = []
  if (context.chatHistory.length > 0) stats.push(`${context.chatHistory.length} intercambios workspace`)
  const totalBrowserMsgs = (context.liveSnapshot?.tabs || [context.liveSnapshot]).filter(Boolean)
    .reduce((sum, t) => sum + ((t as any)?.messages?.length || 0), 0)
  if (totalBrowserMsgs > 0) stats.push(`${totalBrowserMsgs} msgs en navegador`)
  if (context.allConversations.length > 0) stats.push(`${context.allConversations.length} conversaciones acumuladas`)
  if (context.lienzoTasks.length > 0) stats.push(`${context.lienzoTasks.length} tareas`)
  if (context.timeline.length > 0) stats.push(`${context.timeline.length} eventos en timeline`)
  if (stats.length > 0) lines.push(`- **Actividad**: ${stats.join(' · ')}`)
  lines.push('')

  // ── Intelligent Handoff & Fidelity Summary ──
  const handoffPkg = buildIntelligentHandoffPackage(context, { mode: 'compact-bar' })
  lines.push(handoffPkg.text)
  lines.push('')

  // ── Timeline: chronological narrative ──
  if (context.timeline.length > 0) {
    lines.push(`## Timeline de actividad (${context.timeline.length} eventos)`)
    // Group by date
    let currentDate = ''
    for (const event of context.timeline) {
      const date = new Date(event.at)
      const dateStr = date.toLocaleDateString()
      if (dateStr !== currentDate) {
        currentDate = dateStr
        lines.push(`\n### ${dateStr}`)
      }
      const time = date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
      const detail = event.detail ? ` — ${event.detail}` : ''
      lines.push(`- \`${time}\` ${event.icon} ${event.title}${detail}`)
    }
    lines.push('')
  }

  // ── Browser conversations (the richest source for continuing work) ──
  // Live snapshot first (current state)
  if (context.liveSnapshot && context.liveSnapshot.messages.length > 0) {
    const tabs = context.liveSnapshot.tabs || [context.liveSnapshot]
    if (tabs.length > 1) {
      lines.push(`## Navegador: ${tabs.length} pestañas abiertas`)
      for (let i = 0; i < tabs.length; i++) {
        const tab = tabs[i]!
        const tabMsgs = 'messages' in tab ? (tab as any).messages : []
        if (!tabMsgs.length) continue
        const tabTitle = ('tabTitle' in tab ? (tab as any).tabTitle : (tab as any).pageTitle) || `Pestaña ${i + 1}`
        lines.push(`\n### 🔴 ${tabTitle} (${tabMsgs.length} mensajes)`)
        for (const msg of tabMsgs.slice(-12)) {
          const role = msg.role === 'user' ? '👤 Usuario' : '🤖 IA'
          const fid = classifyMessageFidelity({ text: msg.text })
          const clean = sanitizeHistoricalProtocolMarkers(msg.text).text
          lines.push(`**${role}** ${fid.badge}: ${clean.slice(0, 1200)}${clean.length > 1200 ? '…' : ''}`)
          lines.push('')
        }
      }
    } else {
      lines.push(`## 🔴 Conversación activa en el navegador (${context.liveSnapshot.messages.length} mensajes)`)
      if (context.liveSnapshot.pageTitle) {
        lines.push(`Página: ${context.liveSnapshot.pageTitle}`)
      }
      lines.push('')
      for (const msg of context.liveSnapshot.messages.slice(-15)) {
        const role = msg.role === 'user' ? '👤 Usuario' : '🤖 IA'
        const fid = classifyMessageFidelity({ text: msg.text })
        const clean = sanitizeHistoricalProtocolMarkers(msg.text).text
        lines.push(`**${role}** ${fid.badge}: ${clean.slice(0, 1200)}${clean.length > 1200 ? '…' : ''}`)
        lines.push('')
      }
    }
  }

  // Historical conversations (accumulated snapshots)
  const historicSnaps = context.allConversations.filter(snap =>
    !context.liveSnapshot || snap.conversationUrl !== context.liveSnapshot.conversationUrl
  )
  if (historicSnaps.length > 0) {
    lines.push(`## Conversaciones previas capturadas (${historicSnaps.length})`)
    for (const snap of historicSnaps) {
      const snapDate = new Date(snap.capturedAt).toLocaleString()
      lines.push(`\n### 💾 ${snap.pageTitle || snap.conversationUrl || 'Conversación'} — ${snapDate}`)
      for (const msg of snap.messages.slice(-8)) {
        const role = msg.role === 'user' ? '👤' : '🤖'
        lines.push(`${role}: ${msg.text.slice(0, 400)}${msg.text.length > 400 ? '…' : ''}`)
      }
      if (snap.messages.length > 8) {
        lines.push(`_(${snap.messages.length - 8} mensajes anteriores omitidos)_`)
      }
    }
    lines.push('')
  }

  // ── Workspace chat history ──
  if (context.chatHistory.length > 0) {
    lines.push(`## Intercambios a través del workspace (${context.chatHistory.length})`)
    for (const msg of context.chatHistory.slice(-15)) {
      const role = msg.role === 'user' ? '👤' : msg.role === 'assistant' ? '🤖' : '⚠'
      const time = new Date(msg.timestamp).toLocaleTimeString()
      const model = msg.model ? ` [${msg.model}]` : ''
      const state = msg.responseState && msg.responseState !== 'complete' ? ` (${msg.responseState})` : ''
      lines.push(`${role} \`${time}\`${model}${state}: ${msg.text.slice(0, 400)}`)
    }
    lines.push('')
  }

  // ── Tool activity (from journal) ──
  const toolEvents = context.journalEvents.filter(e =>
    e.type === 'tool-call' || e.type === 'tool-result' || e.type === 'tool-error'
  )
  if (toolEvents.length > 0) {
    lines.push(`## Herramientas MCP utilizadas (${toolEvents.length} eventos)`)
    // Summarize by tool name
    const toolCounts = new Map<string, number>()
    for (const e of toolEvents) {
      if (e.type === 'tool-call' && e.toolName) {
        toolCounts.set(e.toolName, (toolCounts.get(e.toolName) || 0) + 1)
      }
    }
    for (const [name, count] of toolCounts) {
      lines.push(`- \`${name}\` × ${count}`)
    }
    lines.push('')
  }

  // ── Lienzo tasks ──
  if (context.lienzoTasks.length > 0) {
    lines.push(`## Tareas del lienzo (${context.lienzoTasks.length})`)
    for (const task of context.lienzoTasks) {
      const icons: Record<string, string> = {
        in_progress: '🔄', completed: '✅', blocked: '🚫', pending: '⏳', review: '👁️',
      }
      lines.push(`- ${icons[task.status] ?? '•'} **${task.id}**: ${task.title} [${task.status}]`)
      if (task.description) lines.push(`  ${task.description.slice(0, 250)}`)
    }
    lines.push('')
  }

  // ── Blockers ──
  if (context.lienzoBlockers.length > 0) {
    lines.push(`## Bloqueantes (${context.lienzoBlockers.length})`)
    for (const b of context.lienzoBlockers) {
      lines.push(`- ${b.status === 'active' ? '🔴' : '✅'} ${b.title}`)
    }
    lines.push('')
  }

  // ── Footer ──
  lines.push('---')
  lines.push(`*Contexto generado por openMCPWEBLOCK · ${new Date().toLocaleString()} · ${context.session.name} (${platform})*`)

  return lines.join('\n')
}
