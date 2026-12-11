import { freemem, totalmem } from 'node:os'
import { listAgents } from '../webRelay/orchestration/MultiAgentRunner.js'
import { relayBus } from '../webRelay/orchestration/RelayBus.js'
import type { AgentState } from '../webRelay/orchestration/types.js'
import {
  getCurrentProjectConfig,
  getProjectPathForConfig,
  saveCurrentProjectConfig,
} from '../../utils/config.js'
import { getWebPlatformById, WEB_PLATFORMS } from '../../utils/webPlatforms.js'
import { GeminiOrchestrator, type OrchestratorTool } from '../geminiOrchestrator/GeminiOrchestrator.js'
import { setWebAgentComposerMode } from '../geminiOrchestrator/sentinelComposerMode.js'
import { launchWebRelayAgents } from '../webUI/launchAgents.js'
import type { LaunchRequest } from '../webUI/WebUIServer.js'
import { workspaceInstanceChatStore } from '../webUI/WorkspaceInstanceChatStore.js'
import { workspaceInstanceLaunchHistoryStore } from '../webUI/WorkspaceInstanceLaunchHistoryStore.js'
import {
  buildIntelligentHandoffPackage,
  detectCompactionEvent,
  extractReferencedPaths,
  findOverlappingPaths,
  type HandoffMessageInput,
} from '../webUI/WorkspaceContextHandoff.js'
import {
  createProjectCanvasActa,
  createProjectCanvasBlocker,
  createProjectCanvasIdea,
  createProjectCanvasTask,
  readProjectCanvasRegister,
  updateProjectCanvasBlocker,
  updateProjectCanvasIdea,
  updateProjectCanvasStateSection,
  updateProjectCanvasTask,
  type CanvasBlockerStatus,
  type CanvasIdeaStatus,
  type CanvasTaskStatus,
} from '../collaboration/ProjectCanvasStore.js'
import { workspaceParticipants } from '../collaboration/WorkspaceParticipants.js'
import { collaborationStore } from '../collaboration/CollaborationStore.js'
import { sharedActivityJournal } from '../observability/SharedActivityJournal.js'
import { workspaceContextJournal } from '../webRelay/WorkspaceContextJournal.js'
import {
  assessLaunchMemory,
  isWebCoordinatorRole,
  isWorkspacePoolRelay,
  MIN_FREE_MEMORY_RESERVE_BYTES,
} from '../webRelay/launchPolicy.js'
import {
  getMasterSessionSource,
  listMasterSessionSources,
} from '../webRelay/session/MasterSessionRegistry.js'
import {
  isMasterSessionReadyForConversation,
  SessionBroker,
} from '../webRelay/session/SessionBroker.js'

export type SentinelBrainMode = 'api' | 'web' | 'local'

export type AssimilationScope = 'overview' | 'canvas' | 'instances' | 'instance' | 'activity'

export interface SentinelAssimilationStep {
  stepNumber: number
  scope: AssimilationScope | 'tool'
  label: string
  summary: string
  timestamp: number
  data?: Record<string, unknown>
}

export interface SentinelAssimilationReport {
  brain: SentinelBrainMode
  targetInstanceId?: string
  steps: SentinelAssimilationStep[]
  synthesis: string
  handoffBrief: string
  overlappingPaths: string[]
  activeAgentCount: number
  openTaskCount: number
  openBlockerCount: number
  completedAt: number
}

export interface SentinelBrainStatus {
  brain: SentinelBrainMode
  model: string
  targetInstanceId?: string
  localConversationId?: string
  apiConfigured: boolean
  availableWebTargets: Array<{
    instanceId: string
    label: string
    platformId: string
    role?: string
    status: string
  }>
  availableLocalTargets: Array<{
    instanceId: string
    label: string
    platformId: string
    status: string
  }>
}

export interface SentinelSubagentLaunchInput {
  target?: 'relay' | 'local'
  platformId?: string
  count?: number
  sessionMode?: 'clean' | 'authenticated' | 'chrome-profile'
  masterSessionSourceId?: string
  chromeProfileDirectory?: string
  allowChromeProfileCopy?: boolean
  allowLowMemoryLaunch?: boolean
  initialTask?: string
  assimilateContext?: boolean
}

export interface SentinelSubagentLaunchResult {
  ok: boolean
  target: 'relay' | 'local'
  platformId: string
  platformName: string
  launchedInstanceIds: string[]
  roles: string[]
  appendedToPool: boolean
  initialTaskResult?: {
    instanceId: string
    delivered: boolean
    response?: string
    error?: string
  }
  summary: string
}

export interface SentinelSubagentDelegationInput {
  instanceId: string
  taskPrompt: string
  includeAssimilatedContext?: boolean
  conversationId?: string
}

export interface SentinelSubagentDelegationResult {
  ok: boolean
  instanceId: string
  platformId?: string
  delivered: boolean
  response?: string
  summary: string
}

export interface SentinelWorkspaceHooks {
  broadcast?: (event: { type: string; timestamp: number; data: unknown }) => void
  onStep?: (step: SentinelAssimilationStep) => void | Promise<void>
}

export function normalizeSentinelPlatformId(rawPlatformId: string | undefined): string {
  const normalized = (rawPlatformId ?? '').trim().toLowerCase()
  if (!normalized) return 'arena'
  if (normalized === 'arena.ai' || normalized === 'lmarena' || normalized === 'lmsys') {
    return 'arena'
  }
  return normalized
}

export async function getSentinelBrainStatus(): Promise<SentinelBrainStatus> {
  const config = getCurrentProjectConfig()
  const brain: SentinelBrainMode =
    config.sentinelBrain === 'web' || config.sentinelBrain === 'local'
      ? config.sentinelBrain
      : 'api'
  const probe = new GeminiOrchestrator({
    projectDir: getProjectPathForConfig(),
    model: config.sentinelModel,
  })

  const relayAgents = listAgents()
    .filter(agent => agent.status === 'ready')
    .map(agent => ({
      instanceId: agent.agentId,
      label: `${getWebPlatformById(agent.platformId)?.name ?? agent.platformId} · ${agent.role || 'worker'} (${agent.agentId.slice(0, 18)})`,
      platformId: agent.platformId,
      role: agent.role,
      status: agent.status,
    }))

  const masterTargets: SentinelBrainStatus['availableWebTargets'] = []
  for (const source of listMasterSessionSources()) {
    try {
      const status = await SessionBroker.getInstance().getMasterStatus(source.id)
      if (isMasterSessionReadyForConversation(source, status)) {
        masterTargets.push({
          instanceId: `master-session:${source.id}`,
          label: `Master · ${source.name} (${source.platformId})`,
          platformId: source.platformId,
          role: 'master-session',
          status: 'ready',
        })
      }
    } catch {
      // Ignore unavailable master sessions during status enumeration
    }
  }

  const availableLocalTargets: SentinelBrainStatus['availableLocalTargets'] = []
  try {
    const { getLocalInstanceManager } = await import('../localInstances/index.js')
    for (const instance of getLocalInstanceManager().listInstances()) {
      if (instance.status === 'ready') {
        availableLocalTargets.push({
          instanceId: instance.id,
          label: `${instance.platformName} (${instance.id})`,
          platformId: instance.platformId,
          status: instance.status,
        })
      }
    }
  } catch {
    // Local instance manager optional
  }

  return {
    brain,
    model: probe.model,
    ...(config.sentinelTargetInstanceId ? { targetInstanceId: config.sentinelTargetInstanceId } : {}),
    ...(config.sentinelLocalConversationId ? { localConversationId: config.sentinelLocalConversationId } : {}),
    apiConfigured: probe.isConfigured,
    availableWebTargets: [...relayAgents, ...masterTargets],
    availableLocalTargets,
  }
}

export function updateSentinelBrainConfig(update: {
  brain?: SentinelBrainMode
  targetInstanceId?: string | null
  localConversationId?: string | null
  model?: string | null
}): void {
  saveCurrentProjectConfig(current => {
    const nextBrain = update.brain ?? current.sentinelBrain ?? 'api'
    if (nextBrain !== 'api' && nextBrain !== 'web' && nextBrain !== 'local') {
      throw new Error('El cerebro de Sentinel debe ser api, web o local.')
    }
    const nextTarget =
      update.targetInstanceId === null
        ? undefined
        : update.targetInstanceId !== undefined
          ? update.targetInstanceId.trim() || undefined
          : current.sentinelTargetInstanceId
    const nextConversation =
      update.localConversationId === null
        ? undefined
        : update.localConversationId !== undefined
          ? update.localConversationId.trim() || undefined
          : current.sentinelLocalConversationId
    const nextModel =
      update.model === null
        ? undefined
        : update.model !== undefined
          ? update.model.trim() || undefined
          : current.sentinelModel
    return {
      ...current,
      sentinelBrain: nextBrain,
      sentinelTargetInstanceId: nextTarget,
      sentinelLocalConversationId: nextConversation,
      ...(nextModel ? { sentinelModel: nextModel } : {}),
    }
  })
}

export async function assimilateWorkspaceScope(args: {
  scope: AssimilationScope
  instanceId?: string
  itemId?: string
}): Promise<{ summary: string; payload: Record<string, unknown> }> {
  const { scope, instanceId, itemId } = args

  if (scope === 'overview') {
    const config = getCurrentProjectConfig()
    const configuredPoolIds = new Set(config.webRelayAgentIds ?? [])
    const agents = listAgents().map(agent => ({
      agentId: agent.agentId,
      platformId: agent.platformId,
      platformName: getWebPlatformById(agent.platformId)?.name ?? agent.platformId,
      role: agent.role,
      status: agent.status,
      sessionMode: agent.sessionMode,
      debugPort: agent.debugPort,
      activeExecutions: agent.activeExecutions,
      unknownExecutions: agent.unknownExecutions,
      inWorkspacePool: configuredPoolIds.has(agent.agentId),
    }))

    const masterSessions = await Promise.all(
      listMasterSessionSources().map(async source => {
        try {
          const status = await SessionBroker.getInstance().getMasterStatus(source.id)
          return {
            id: source.id,
            name: source.name,
            platformId: source.platformId,
            active: status.active,
            readyForConversation: isMasterSessionReadyForConversation(source, status),
          }
        } catch {
          return {
            id: source.id,
            name: source.name,
            platformId: source.platformId,
            active: false,
            readyForConversation: false,
          }
        }
      }),
    )

    let localInstances: Array<Record<string, unknown>> = []
    try {
      const { getLocalInstanceManager } = await import('../localInstances/index.js')
      localInstances = getLocalInstanceManager().listInstances().map(instance => ({
        id: instance.id,
        platformId: instance.platformId,
        platformName: instance.platformName,
        status: instance.status,
        workspaceWorker: instance.workspaceWorker,
        attached: instance.attached,
      }))
    } catch {
      localInstances = []
    }

    const participants = workspaceParticipants.listParticipants().map(p => ({
      id: p.id,
      displayName: p.displayName,
      provider: p.provider,
      status: p.status,
      origin: p.origin,
    }))

    const freeBytes = freemem()
    const totalBytes = totalmem()
    const oneSubagentMemory = assessLaunchMemory(freeBytes, 1)

    const readyRelays = agents.filter(a => a.status === 'ready')
    const readyArena = readyRelays.filter(a => a.platformId === 'arena')
    const readyLocals = localInstances.filter(l => l.status === 'ready')
    const summary =
      `Topología asimilada: ${readyRelays.length}/${agents.length} Relay(s) listos ` +
      `(${readyArena.length} en Arena.ai), ` +
      `${masterSessions.filter(m => m.readyForConversation).length} Master lista(s), ` +
      `${readyLocals.length} instancia(s) local(es) lista(s), ` +
      `${participants.filter(p => p.status !== 'offline').length} participante(s) MCP activos. ` +
      `RAM libre: ${(freeBytes / 1024 ** 3).toFixed(1)} GiB (${oneSubagentMemory.lowMemory ? 'memoria ajustada' : 'apta para nuevos subagentes'}).`

    return {
      summary,
      payload: {
        orchestratorBrain: config.webRelayOrchestratorBrain ?? 'api',
        sentinelBrain: config.sentinelBrain ?? 'api',
        selectedWebPlatform: config.selectedWebPlatform ?? 'chatgpt',
        agents,
        masterSessions,
        localInstances,
        participants,
        memory: {
          freeGiB: Number((freeBytes / 1024 ** 3).toFixed(2)),
          totalGiB: Number((totalBytes / 1024 ** 3).toFixed(2)),
          canLaunchAdditionalSubagentSafely: !oneSubagentMemory.lowMemory,
        },
      },
    }
  }

  if (scope === 'canvas') {
    const register = await readProjectCanvasRegister(getProjectPathForConfig())
    if (itemId) {
      const trimmedId = itemId.trim()
      const task = register.tasks.find(t => t.id === trimmedId)
      const blocker = register.blockers.find(b => b.id === trimmedId)
      const idea = (register.ideas ?? []).find(i => i.id === trimmedId)
      const note = register.notes.find(n => n.id === trimmedId)
      const found = task ?? blocker ?? idea ?? note
      return {
        summary: found
          ? `Elemento ${trimmedId} leído del Lienzo del Proyecto.`
          : `No se encontró el elemento ${trimmedId} en el Lienzo.`,
        payload: {
          itemId: trimmedId,
          record: found ?? null,
        },
      }
    }

    const activeTasks = register.tasks.filter(t => t.status === 'in_progress' || t.status === 'pending' || t.status === 'blocked' || t.status === 'review')
    const completedTasks = register.tasks.filter(t => t.status === 'completed')
    const openBlockers = register.blockers.filter(b => b.status !== 'resolved')
    const ideas = register.ideas ?? []
    const recentNotes = register.notes.slice(-5)

    const summary =
      `Lienzo asimilado: ${activeTasks.length} tarea(s) activa(s)/pendiente(s), ` +
      `${completedTasks.length} completada(s), ` +
      `${openBlockers.length} bloqueo(s)/informe(s) abierto(s), ` +
      `${ideas.length} idea(s) y ${register.notes.length} acta(s).`

    return {
      summary,
      payload: {
        updatedAt: register.updatedAt,
        stateTitle: register.state.title,
        stateSections: register.state.sections.slice(0, 6).map(s => ({
          title: s.title,
          content: s.content.slice(0, 600),
        })),
        activeTasks: activeTasks.slice(0, 15).map(t => ({
          id: t.id,
          title: t.title,
          status: t.status,
          updatedBy: t.updatedBy,
          updatedAt: t.updatedAt,
          description: t.description.slice(0, 500),
        })),
        openBlockers: openBlockers.slice(0, 10).map(b => ({
          id: b.id,
          title: b.title,
          status: b.status,
          origin: b.origin,
          componentId: b.componentId,
          description: b.description.slice(0, 400),
        })),
        ideas: ideas.slice(0, 8).map(i => ({
          id: i.id,
          title: i.title,
          status: i.status,
          description: i.description.slice(0, 300),
        })),
        recentNotes: recentNotes.map(n => ({
          id: n.id,
          title: n.title,
          approval: n.approval,
          summary: n.content.slice(0, 350),
        })),
      },
    }
  }

  if (scope === 'instance' || scope === 'instances') {
    const register = await readProjectCanvasRegister(getProjectPathForConfig())
    const activeCanvasTasks = register.tasks
      .filter(t => t.status === 'in_progress' || t.status === 'pending' || t.status === 'blocked')
      .map(t => ({ id: t.id, title: t.title, status: t.status, description: t.description }))

    const targetIds: string[] = []
    if (instanceId && instanceId.trim()) {
      targetIds.push(instanceId.trim())
    } else {
      for (const agent of listAgents()) {
        if (agent.status === 'ready') {
          targetIds.push(agent.agentId)
        }
      }
      try {
        const { getLocalInstanceManager } = await import('../localInstances/index.js')
        for (const local of getLocalInstanceManager().listInstances()) {
          if (local.status === 'ready') targetIds.push(local.id)
        }
      } catch {
        // Ignore
      }
    }

    const instanceReflections: Array<Record<string, unknown>> = []
    const allReferencedPaths: string[] = []

    for (const targetId of targetIds.slice(0, 8)) {
      const conversations = await workspaceInstanceChatStore.listConversations({ instanceId: targetId, limit: 5 })
      const activeConvId = conversations[0]?.conversationId ?? 'main'
      const storedMessages = await workspaceInstanceChatStore.list(targetId, activeConvId, 40)
      const handoffMessages: HandoffMessageInput[] = storedMessages
        .filter(m => m.role === 'user' || m.role === 'assistant' || m.role === 'status')
        .map(m => ({
          role: m.role === 'status' ? 'system' : m.role,
          text: m.text,
          timestamp: m.timestamp,
          delivery: m.delivery,
          responseState: m.responseState,
        }))

      const agent = listAgents().find(a => a.agentId === targetId)
      const platformId = agent?.platformId ?? (targetId.startsWith('local-') ? 'local' : 'workspace')

      const handoff = buildIntelligentHandoffPackage({
        instanceId: targetId,
        platformId,
        conversationId: activeConvId,
        messages: handoffMessages,
        mode: 'sentinel-verify',
        activeTasks: activeCanvasTasks,
      })

      const compaction = detectCompactionEvent(
        handoffMessages.map(m => ({ role: m.role, text: m.text })),
      )

      for (const path of handoff.referencedPaths) {
        if (!allReferencedPaths.includes(path)) allReferencedPaths.push(path)
      }

      instanceReflections.push({
        instanceId: targetId,
        platformId,
        role: agent?.role,
        conversationId: activeConvId,
        messageCount: handoffMessages.length,
        fidelitySummary: handoff.fidelitySummary,
        compactionDetected: compaction.detected,
        compactionReason: compaction.reason,
        referencedPaths: handoff.referencedPaths,
        overlappingPaths: handoff.overlappingPaths,
        packagePreview: handoff.packageText.slice(0, 1600),
      })
    }

    const canvasPaths = extractReferencedPaths(
      activeCanvasTasks.map(t => `${t.title} ${t.description ?? ''}`).join('\n'),
    )
    const overlappingWithCanvas = findOverlappingPaths(allReferencedPaths, canvasPaths)

    const summary =
      `Conversaciones asimiladas: ${instanceReflections.length} instancia(s) inspeccionada(s), ` +
      `${allReferencedPaths.length} ruta(s) de archivo detectada(s)` +
      (overlappingWithCanvas.length > 0
        ? `, ${overlappingWithCanvas.length} ruta(s) en común con tareas activas del Lienzo (${overlappingWithCanvas.join(', ')}).`
        : '.')

    return {
      summary,
      payload: {
        inspectedCount: instanceReflections.length,
        overlappingWithCanvas,
        instances: instanceReflections,
      },
    }
  }

  // scope === 'activity'
  const recentActivity = sharedActivityJournal.read({
    afterSequence: Math.max(0, sharedActivityJournal.latestSequence - 25),
    limit: 25,
  }).events
  const contextSummary = await workspaceContextJournal.summary()
  const workspaceTasks = workspaceParticipants.listTasks(15)

  const summary =
    `Actividad reciente asimilada: ${recentActivity.length} evento(s) en el diario compartido, ` +
    `${contextSummary.eventCount} entrada(s) en el diario de contexto y ` +
    `${workspaceTasks.length} tarea(s) delegadas en el bus de participantes.`

  return {
    summary,
    payload: {
      recentEvents: recentActivity.map(ev => ({
        timestamp: ev.timestamp,
        source: ev.source,
        event: ev.event,
        agentId: ev.agentId,
        details: ev.details,
      })),
      workspaceContext: contextSummary,
      participantTasks: workspaceTasks.map(t => ({
        id: t.id,
        participantId: t.participantId,
        status: t.status,
        description: t.prompt.slice(0, 240),
      })),
    },
  }
}

export async function runMultiCallAssimilation(
  options: {
    focus?: string
    instanceId?: string
    synthesizeWithBrain?: boolean
  } = {},
  hooks: SentinelWorkspaceHooks = {},
): Promise<SentinelAssimilationReport> {
  const steps: SentinelAssimilationStep[] = []
  const payloads: Record<string, Record<string, unknown>> = {}

  const plannedCalls: Array<{ scope: AssimilationScope; label: string; instanceId?: string }> = [
    { scope: 'overview', label: 'Llamada 1/4 · Asimilando topología de instancias, cerebros y memoria' },
    { scope: 'canvas', label: 'Llamada 2/4 · Asimilando Lienzo del Proyecto (tareas, bloqueos, actas e ideas)' },
    {
      scope: options.instanceId ? 'instance' : 'instances',
      label: 'Llamada 3/4 · Asimilando conversaciones activas, fidelidad y rutas de código',
      ...(options.instanceId ? { instanceId: options.instanceId } : {}),
    },
    { scope: 'activity', label: 'Llamada 4/4 · Asimilando diario de actividad, eventos MCP y delegaciones' },
  ]

  for (let i = 0; i < plannedCalls.length; i++) {
    const call = plannedCalls[i]!
    const result = await assimilateWorkspaceScope({
      scope: call.scope,
      instanceId: call.instanceId,
    })
    payloads[call.scope] = result.payload
    const step: SentinelAssimilationStep = {
      stepNumber: i + 1,
      scope: call.scope,
      label: call.label,
      summary: result.summary,
      timestamp: Date.now(),
      data: result.payload,
    }
    steps.push(step)
    if (hooks.onStep) {
      await hooks.onStep(step)
    }
    if (hooks.broadcast) {
      hooks.broadcast({
        type: 'sentinel-assimilation-step',
        timestamp: step.timestamp,
        data: {
          stepNumber: step.stepNumber,
          totalSteps: plannedCalls.length,
          scope: step.scope,
          label: step.label,
          summary: step.summary,
        },
      })
    }
  }

  const overviewPayload = payloads.overview ?? {}
  const canvasPayload = payloads.canvas ?? {}
  const instancesPayload = (payloads.instances ?? payloads.instance ?? {}) as Record<string, unknown>

  const agents = Array.isArray(overviewPayload.agents) ? overviewPayload.agents : []
  const activeTasks = Array.isArray(canvasPayload.activeTasks) ? canvasPayload.activeTasks : []
  const openBlockers = Array.isArray(canvasPayload.openBlockers) ? canvasPayload.openBlockers : []
  const overlappingPaths = Array.isArray(instancesPayload.overlappingWithCanvas)
    ? (instancesPayload.overlappingWithCanvas as string[])
    : []

  const handoffBriefLines: string[] = [
    '=== DOSSIER DE ASIMILACIÓN MULTI-LLAMADA (OPENMCP WORKSPACE) ===',
    `1. Topología: ${steps[0]?.summary ?? 'Sin datos'}`,
    `2. Lienzo del Proyecto: ${steps[1]?.summary ?? 'Sin datos'}`,
    `3. Conversaciones e Instancias: ${steps[2]?.summary ?? 'Sin datos'}`,
    `4. Actividad Reciente: ${steps[3]?.summary ?? 'Sin datos'}`,
  ]

  if (activeTasks.length > 0) {
    handoffBriefLines.push(
      'Tareas activas prioritarias:',
      ...activeTasks.slice(0, 6).map((t: any) => `  - [${t.id}] (${t.status}) ${t.title}`),
    )
  }
  if (openBlockers.length > 0) {
    handoffBriefLines.push(
      'Bloqueos / Informes abiertos:',
      ...openBlockers.slice(0, 5).map((b: any) => `  - [${b.id}] (${b.status}) ${b.title}: ${b.description}`),
    )
  }
  if (overlappingPaths.length > 0) {
    handoffBriefLines.push(
      `Rutas de archivo con foco simultáneo: ${overlappingPaths.join(', ')}`,
    )
  }
  const handoffBrief = handoffBriefLines.join('\n')

  const brainStatus = await getSentinelBrainStatus()
  let synthesis = [
    `Asimilación completada en ${steps.length} llamadas de contexto (cerebro activo: ${brainStatus.brain.toUpperCase()}).`,
    ...steps.map(s => `• ${s.summary}`),
  ].join('\n')

  if (options.synthesizeWithBrain) {
    try {
      const prompt =
        'Has ejecutado el protocolo de asimilación multi-llamada sobre el Workspace. ' +
        'Con base únicamente en estos datos verificables reunidos en 4 llamadas (topología, Lienzo, conversaciones y diario de actividad), ' +
        'entrega un diagnóstico ejecutivo claro y accionable en español: estado operativo de las instancias, prioridades del Lienzo, ' +
        'posibles bloqueos o solapamientos de archivos, y si conviene levantar o delegar en algún subagente (como Arena.ai u otra instancia).\n\n' +
        (options.focus ? `Foco específico solicitado por el usuario: ${options.focus}\n\n` : '') +
        JSON.stringify({ overview: overviewPayload, canvas: canvasPayload, instances: instancesPayload })
      const brainResponse = await invokeSentinelBrainDirect(prompt, brainStatus, { allowTools: false })
      if (brainResponse.trim()) {
        synthesis = brainResponse.trim()
      }
    } catch {
      // Keep deterministic synthesis if brain inference is unavailable
    }
  }

  collaborationStore.addSentinelObservation({
    observation: `Asimilación multi-llamada completada (${steps.length} llamadas): ${agents.length} Relay(s), ${activeTasks.length} tarea(s) activa(s), ${openBlockers.length} bloqueo(s).`,
    action: options.focus ? `Asimilación enfocada: ${options.focus.slice(0, 120)}` : 'Asimilación integral del Workspace.',
  })

  return {
    brain: brainStatus.brain,
    ...(brainStatus.targetInstanceId ? { targetInstanceId: brainStatus.targetInstanceId } : {}),
    steps,
    synthesis,
    handoffBrief,
    overlappingPaths,
    activeAgentCount: agents.filter((a: any) => a.status === 'ready').length,
    openTaskCount: activeTasks.length,
    openBlockerCount: openBlockers.length,
    completedAt: Date.now(),
  }
}

export async function launchSentinelSubagent(
  input: SentinelSubagentLaunchInput,
  hooks: SentinelWorkspaceHooks = {},
): Promise<SentinelSubagentLaunchResult> {
  const target = input.target ?? 'relay'
  const rawPlatform = normalizeSentinelPlatformId(input.platformId)

  const say = (message: string) => {
    sharedActivityJournal.append({
      source: 'sentinel',
      event: 'sentinel:subagent-launch',
      details: { message, target, platformId: rawPlatform },
    })
  }

  if (target === 'local') {
    const { getLocalInstanceManager } = await import('../localInstances/index.js')
    const { getLocalPlatformById } = await import('../../utils/localPlatforms.js')
    const { detectLocalPlatform } = await import('../localInstances/LocalInstanceDetector.js')
    const platform = getLocalPlatformById(rawPlatform)
    if (!platform) {
      throw new Error(`Plataforma local no reconocida: "${rawPlatform}". Opciones: antigravity, claude-desktop, claude-code.`)
    }
    const detected = await detectLocalPlatform(platform)
    if (!detected.installed) {
      throw new Error(`${platform.name} no está instalado en este sistema.`)
    }
    say(`Sentinel iniciando subagente local ${platform.name}...`)
    const manager = getLocalInstanceManager()
    const instance = await manager.launch(rawPlatform, {
      workingDirectory: getProjectPathForConfig(),
      registerAsWorker: true,
    })
    if (instance.status === 'error' || instance.status === 'not-installed') {
      throw new Error(instance.error || `No se pudo iniciar el subagente local ${platform.name}.`)
    }
    try {
      workspaceParticipants.joinLocalInstance({
        id: instance.id,
        provider: platform.name,
        displayName: `${platform.name} (subagente local)`,
        capabilities: ['code', 'chat', 'mcp'],
        instanceMode: instance.attached ? 'attached' : 'started',
      })
    } catch {
      // Ignore duplicate participant registration
    }
    if (hooks.broadcast) {
      hooks.broadcast({
        type: 'local-instance-update',
        timestamp: Date.now(),
        data: instance,
      })
    }

    let initialTaskResult: SentinelSubagentLaunchResult['initialTaskResult']
    if (input.initialTask?.trim()) {
      const delegated = await delegateTaskToSubagent(
        {
          instanceId: instance.id,
          taskPrompt: input.initialTask.trim(),
          includeAssimilatedContext: input.assimilateContext !== false,
        },
        hooks,
      )
      initialTaskResult = {
        instanceId: instance.id,
        delivered: delegated.delivered,
        ...(delegated.response ? { response: delegated.response } : {}),
      }
    }

    return {
      ok: true,
      target: 'local',
      platformId: platform.id,
      platformName: platform.name,
      launchedInstanceIds: [instance.id],
      roles: ['local-subagent'],
      appendedToPool: true,
      ...(initialTaskResult ? { initialTaskResult } : {}),
      summary: `Subagente local ${platform.name} (${instance.id}) listo y conectado al Workspace.`,
    }
  }

  // Web Relay subagent launch (including arena.ai -> platformId: 'arena')
  const platform = getWebPlatformById(rawPlatform)
  if (!platform) {
    throw new Error(
      `Plataforma Web no soportada: "${rawPlatform}". Plataformas disponibles: ${WEB_PLATFORMS.map(p => p.id).join(', ')}.`,
    )
  }
  const count = input.count ?? 1
  if (!Number.isInteger(count) || count < 1 || count > 10) {
    throw new Error('La cantidad de subagentes a lanzar debe ser un entero entre 1 y 10.')
  }

  const availableBytes = freemem()
  const memoryAssessment = assessLaunchMemory(availableBytes, count)
  if (memoryAssessment.lowMemory && input.allowLowMemoryLaunch !== true) {
    const availableGiB = (availableBytes / 1024 ** 3).toFixed(1)
    const estimateGiB = (memoryAssessment.estimatedBytes / 1024 ** 3).toFixed(1)
    const reserveGiB = (MIN_FREE_MEMORY_RESERVE_BYTES / 1024 ** 3).toFixed(1)
    throw new Error(
      `Memoria libre insuficiente (${availableGiB} GiB disponibles; se estiman ${estimateGiB} GiB adicionales con reserva mínima de ${reserveGiB} GiB). ` +
      'Confirma allowLowMemoryLaunch o libera memoria antes de levantar el subagente.',
    )
  }

  const existingActiveWorkers = listAgents().filter(
    agent =>
      !['stopped', 'error'].includes(agent.status) &&
      isWorkspacePoolRelay(agent) &&
      !isWebCoordinatorRole(agent.role),
  )
  const workerRoleOffset = existingActiveWorkers.length
  const sessionMode = input.sessionMode ?? 'clean'
  const sessionModes = Array.from({ length: count }, () => sessionMode)
  const masterSessionSourceIds = Array.from({ length: count }, () => input.masterSessionSourceId)
  const chromeProfileDirectories = Array.from({ length: count }, () => input.chromeProfileDirectory)

  say(
    `Sentinel lanzando ${count} subagente(s) Web Relay en ${platform.name} (${platform.id}) ` +
    `con rol worker a partir de #${workerRoleOffset + 1}...`,
  )

  const result = await launchWebRelayAgents({
    platformId: platform.id,
    purpose: 'agent',
    launchCoordinator: false,
    coordinatorCount: 0,
    count,
    sessionModes,
    masterSessionSourceIds,
    chromeProfileDirectories,
    allowChromeProfileCopy: input.allowChromeProfileCopy,
    workerRoleOffset,
    onProgress: say,
  })

  if (!result.success || result.readyAgents.length === 0) {
    const detail = result.error || result.failures.join(' | ') || `No se pudo iniciar el subagente en ${platform.name}.`
    throw new Error(detail)
  }

  // Append new subagent(s) to the Workspace pool without clobbering existing pool agents or coordinator
  saveCurrentProjectConfig(config => {
    const existingIds = config.webRelayAgentIds ?? []
    const newIds = result.readyAgents.map(a => a.agentId)
    const mergedIds = [...new Set([...existingIds, ...newIds])]
    const existingProfiles = (config.webRelayAgentProfiles ?? []).filter(
      p => !newIds.includes(p.agentId),
    )
    const newProfiles = result.readyAgents.map(a => ({
      agentId: a.agentId,
      sessionMode: a.sessionMode ?? 'clean',
      ...(a.masterSessionSourceId ? { masterSessionSourceId: a.masterSessionSourceId } : {}),
      ...(a.chromeProfileDirectory ? { chromeProfileDirectory: a.chromeProfileDirectory } : {}),
    }))
    return {
      ...config,
      mcpExecutionMode: 'web',
      selectedWebPlatform: config.selectedWebPlatform ?? platform.id,
      webRelayCoordinationEnabled: config.webRelayCoordinationEnabled ?? true,
      webRelayOrchestratorBrain: config.webRelayOrchestratorBrain ?? 'api',
      webRelayAgentIds: mergedIds,
      webRelayAgentProfiles: [...existingProfiles, ...newProfiles],
    }
  })
  setWebAgentComposerMode(true)

  for (const agent of result.readyAgents) {
    await workspaceInstanceLaunchHistoryStore.append({
      instanceId: agent.agentId,
      status: 'ready',
      detail: `Subagente lanzado por Sentinel · ${agent.role ?? 'worker'} · ${platform.name}`,
    })
    if (hooks.broadcast) {
      hooks.broadcast({
        type: 'agent-update',
        timestamp: Date.now(),
        data: {
          agentId: agent.agentId,
          name: `${agent.role || 'worker'} · ${platform.name} (subagente)`,
          status: agent.status || 'ready',
          platformId: agent.platformId,
          role: agent.role,
          sessionMode: agent.sessionMode,
          managedInstance: true,
        },
      })
    }
  }

  let initialTaskResult: SentinelSubagentLaunchResult['initialTaskResult']
  if (input.initialTask?.trim() && result.readyAgents[0]) {
    const targetAgent = result.readyAgents[0]
    try {
      const delegated = await delegateTaskToSubagent(
        {
          instanceId: targetAgent.agentId,
          taskPrompt: input.initialTask.trim(),
          includeAssimilatedContext: input.assimilateContext !== false,
        },
        hooks,
      )
      initialTaskResult = {
        instanceId: targetAgent.agentId,
        delivered: delegated.delivered,
        ...(delegated.response ? { response: delegated.response } : {}),
      }
    } catch (error) {
      initialTaskResult = {
        instanceId: targetAgent.agentId,
        delivered: false,
        error: error instanceof Error ? error.message : String(error),
      }
    }
  }

  const launchedIds = result.readyAgents.map(a => a.agentId)
  const roles = result.readyAgents.map(a => a.role ?? 'worker')
  const summary =
    `✓ Subagente(s) ${platform.name} lanzado(s) y añadido(s) al pool del Workspace: ` +
    launchedIds.map((id, idx) => `${id} (${roles[idx]})`).join(', ') +
    (initialTaskResult
      ? initialTaskResult.delivered
        ? ' · Tarea inicial entregada con contexto asimilado.'
        : ` · Advertencia en tarea inicial: ${initialTaskResult.error ?? 'pendiente'}.`
      : '.')

  collaborationStore.addSentinelObservation({
    observation: summary,
    action: `Lanzamiento de subagente en ${platform.name}`,
  })

  return {
    ok: true,
    target: 'relay',
    platformId: platform.id,
    platformName: platform.name,
    launchedInstanceIds: launchedIds,
    roles,
    appendedToPool: true,
    ...(initialTaskResult ? { initialTaskResult } : {}),
    summary,
  }
}

export async function delegateTaskToSubagent(
  input: SentinelSubagentDelegationInput,
  hooks: SentinelWorkspaceHooks = {},
): Promise<SentinelSubagentDelegationResult> {
  const instanceId = input.instanceId.trim()
  const rawTask = input.taskPrompt.trim()
  if (!instanceId || !rawTask) {
    throw new Error('Se requiere instanceId y taskPrompt para delegar una tarea a un subagente.')
  }

  let fullPrompt = rawTask
  if (input.includeAssimilatedContext !== false) {
    const report = await runMultiCallAssimilation({ synthesizeWithBrain: false })
    fullPrompt =
      `${report.handoffBrief}\n\n` +
      `=== TAREA DELEGADA POR SENTINEL ===\n${rawTask}`
  }

  // 1. Master Session subagent
  if (instanceId.startsWith('master-session:')) {
    const sourceId = instanceId.slice('master-session:'.length)
    const source = getMasterSessionSource(sourceId)
    const { sendMasterSessionPrompt } = await import('../webRelay/session/MasterSessionConversation.js')
    await workspaceInstanceChatStore.append({
      instanceId,
      conversationId: input.conversationId || 'main',
      role: 'user',
      text: fullPrompt,
      platformId: source.platformId,
    })
    const response = await sendMasterSessionPrompt(sourceId, fullPrompt)
    const assistantMsg = await workspaceInstanceChatStore.append({
      instanceId,
      conversationId: input.conversationId || 'main',
      role: 'assistant',
      text: response,
      platformId: source.platformId,
      delivery: 'submitted',
      responseState: 'complete',
    })
    if (hooks.broadcast) {
      hooks.broadcast({ type: 'instance-chat-message', timestamp: assistantMsg.timestamp, data: assistantMsg })
    }
    return {
      ok: true,
      instanceId,
      platformId: source.platformId,
      delivered: true,
      response,
      summary: `Tarea delegada a Master Session ${source.name} (${instanceId}) y respondida.`,
    }
  }

  // 2. Web Relay subagent (including arena.ai)
  const relayAgent = listAgents().find(a => a.agentId === instanceId)
  if (relayAgent) {
    if (relayAgent.status !== 'ready') {
      throw new Error(`El subagente Relay "${instanceId}" no está listo (estado: ${relayAgent.status}).`)
    }
    const { sendWebPrompt } = await import('../webRelay/WebRelayProvider.js')
    const convId = input.conversationId || 'main'
    await workspaceInstanceChatStore.append({
      instanceId,
      conversationId: convId,
      role: 'user',
      text: fullPrompt,
      platformId: relayAgent.platformId,
    })
    const response = await sendWebPrompt(fullPrompt, relayAgent.platformId, relayAgent.agentId)
    const assistantMsg = await workspaceInstanceChatStore.append({
      instanceId,
      conversationId: convId,
      role: 'assistant',
      text: response,
      platformId: relayAgent.platformId,
      delivery: 'submitted',
      responseState: 'complete',
    })
    if (hooks.broadcast) {
      hooks.broadcast({ type: 'instance-chat-message', timestamp: assistantMsg.timestamp, data: assistantMsg })
    }
    return {
      ok: true,
      instanceId,
      platformId: relayAgent.platformId,
      delivered: true,
      response,
      summary: `Tarea delegada al subagente ${getWebPlatformById(relayAgent.platformId)?.name ?? relayAgent.platformId} (${instanceId}) y respondida.`,
    }
  }

  // 3. Local instance subagent
  try {
    const { getLocalInstanceManager } = await import('../localInstances/index.js')
    const localInstance = getLocalInstanceManager().getInstance(instanceId)
    if (localInstance) {
      const { sendLocalPrompt } = await import('../localInstances/LocalInteractionBridge.js')
      const convId = input.conversationId || 'main'
      await workspaceInstanceChatStore.append({
        instanceId,
        conversationId: convId,
        role: 'user',
        text: fullPrompt,
        platformId: localInstance.platformId,
      })
      const result = await sendLocalPrompt(instanceId, fullPrompt, convId)
      if (!result.ok) {
        throw new Error(result.error || `No se pudo enviar la tarea a la instancia local ${instanceId}.`)
      }
      if (result.response) {
        const assistantMsg = await workspaceInstanceChatStore.append({
          instanceId,
          conversationId: result.conversationId || convId,
          role: 'assistant',
          text: result.response,
          platformId: localInstance.platformId,
          delivery: result.delivery ?? 'submitted',
          responseState: 'complete',
        })
        if (hooks.broadcast) {
          hooks.broadcast({ type: 'instance-chat-message', timestamp: assistantMsg.timestamp, data: assistantMsg })
        }
      }
      return {
        ok: true,
        instanceId,
        platformId: localInstance.platformId,
        delivered: true,
        ...(result.response ? { response: result.response } : {}),
        summary: `Tarea delegada a la instancia local ${localInstance.platformName} (${instanceId}).`,
      }
    }
  } catch (error) {
    if (instanceId.startsWith('local-')) throw error
  }

  // 4. IDE / MCP Participant
  const participant = workspaceParticipants.listParticipants().find(p => p.id === instanceId)
  if (participant) {
    const task = workspaceParticipants.assignTask(participant.id, fullPrompt)
    return {
      ok: true,
      instanceId,
      platformId: participant.provider,
      delivered: true,
      summary: `Tarea #${task.id} encolada para el participante MCP ${participant.displayName} (${participant.id}).`,
    }
  }

  throw new Error(`No se encontró ningún subagente o instancia activa con ID "${instanceId}".`)
}

export function createComprehensiveSentinelTools(options: {
  setLaunchProposal: (request: LaunchRequest) => void
  hooks?: SentinelWorkspaceHooks
}): OrchestratorTool[] {
  const { setLaunchProposal, hooks = {} } = options
  return [
    {
      name: 'list_workspace_relays',
      description:
        'Lista el estado actual de los Relays Web, sesiones Master, instancias locales y participantes MCP del Workspace.',
      parameters: { type: 'object', properties: {} },
      execute: async () => {
        const agents = listAgents().map(agent => ({
          agentId: agent.agentId,
          role: agent.role,
          status: agent.status,
          platformId: agent.platformId,
          debugPort: agent.debugPort,
        }))
        return JSON.stringify(agents)
      },
    },
    {
      name: 'assimilate_workspace_context',
      description:
        'Asimila contexto profundo del proyecto y del Workspace realizando consultas selectivas. ' +
        'Úsala varias veces con distintos scopes (overview, canvas, instances, instance, activity) para informarte bien antes de responder o delegar.',
      parameters: {
        type: 'object',
        properties: {
          scope: {
            type: 'string',
            enum: ['overview', 'canvas', 'instances', 'instance', 'activity'],
            description:
              'overview = instancias, cerebros y RAM; canvas = tareas, bloqueos, informes y actas del Lienzo; instances/instance = conversaciones activas, fidelidad, compactación y rutas solapadas; activity = eventos recientes.',
          },
          instanceId: {
            type: 'string',
            description: 'ID opcional de la instancia específica cuando scope es instance.',
          },
          itemId: {
            type: 'string',
            description: 'ID opcional de tarea, bloqueo, idea o acta cuando scope es canvas.',
          },
        },
        required: ['scope'],
      },
      execute: async args => {
        const rawScope = typeof args.scope === 'string' ? args.scope : 'overview'
        const validScopes: AssimilationScope[] = ['overview', 'canvas', 'instances', 'instance', 'activity']
        const scope: AssimilationScope = validScopes.includes(rawScope as AssimilationScope)
          ? (rawScope as AssimilationScope)
          : 'overview'
        const result = await assimilateWorkspaceScope({
          scope,
          instanceId: typeof args.instanceId === 'string' ? args.instanceId : undefined,
          itemId: typeof args.itemId === 'string' ? args.itemId : undefined,
        })
        if (hooks.onStep) {
          await hooks.onStep({
            stepNumber: Date.now(),
            scope,
            label: `Asimilando ${scope}`,
            summary: result.summary,
            timestamp: Date.now(),
            data: result.payload,
          })
        }
        return JSON.stringify(result)
      },
    },
    {
      name: 'propose_relay_launch',
      description:
        'Prepara una propuesta de lanzamiento de workers o subagentes Web Relay (incluyendo arena para arena.ai, chatgpt, claude, gemini, deepseek, etc.) para que el usuario la confirme en la interfaz.',
      parameters: {
        type: 'object',
        properties: {
          platformId: {
            type: 'string',
            enum: WEB_PLATFORMS.map(platform => platform.id),
            description: 'Plataforma web exacta donde se prepararán los Relays (usa "arena" para arena.ai).',
          },
          count: { type: 'integer', minimum: 1, maximum: 20 },
          appendToPool: {
            type: 'boolean',
            description: 'Si es true, añade la instancia como subagente worker al pool existente sin reemplazar los agentes actuales.',
          },
        },
        required: ['platformId', 'count'],
      },
      execute: async args => {
        const normalizedPlatform = normalizeSentinelPlatformId(
          typeof args.platformId === 'string' ? args.platformId : undefined,
        )
        if (!WEB_PLATFORMS.some(platform => platform.id === normalizedPlatform)) {
          throw new Error('Sentinel necesita una plataforma Web soportada y explícita para proponer el lanzamiento.')
        }
        const count = args.count
        if (typeof count !== 'number' || !Number.isInteger(count) || count < 1 || count > 20) {
          throw new Error('La cantidad solicitada debe estar entre 1 y 20.')
        }
        const hasExistingPool = (getCurrentProjectConfig().webRelayAgentIds?.length ?? 0) > 0
        const appendToPool = typeof args.appendToPool === 'boolean' ? args.appendToPool : hasExistingPool
        const request: LaunchRequest = {
          target: 'relay',
          platformId: normalizedPlatform,
          count,
          purpose: 'agent',
          registerAsWorkspaceWorker: true,
          memoryApprovalRequired: true,
          ...(appendToPool ? { appendToPool: true, subagent: true } : {}),
        }
        setLaunchProposal(request)
        return `Propuesta lista para ${getWebPlatformById(request.platformId)?.name}: ${request.count} Relay(s) en modo agente${appendToPool ? ' (como subagente adicional en el pool)' : ''}. Nada se ha lanzado; espera confirmación explícita del usuario en Workspace.`
      },
    },
    {
      name: 'launch_subagent_instance',
      description:
        'Levanta directamente una nueva instancia como subagente worker (por ejemplo otra instancia de arena.ai con platformId="arena", o una instancia local como antigravity) y opcionalmente le asigna una tarea inicial con contexto asimilado.',
      parameters: {
        type: 'object',
        properties: {
          target: {
            type: 'string',
            enum: ['relay', 'local'],
            description: 'relay para plataformas Web (arena, claude, chatgpt, gemini, etc.) o local para aplicaciones locales (antigravity, claude-desktop, claude-code).',
          },
          platformId: {
            type: 'string',
            description: 'ID de la plataforma, por ejemplo "arena" para arena.ai, "chatgpt", "claude", "gemini", "antigravity".',
          },
          count: {
            type: 'integer',
            minimum: 1,
            maximum: 5,
            description: 'Cantidad de subagentes a levantar (por defecto 1).',
          },
          initialTask: {
            type: 'string',
            description: 'Tarea inicial opcional que se enviará al subagente apenas quede listo.',
          },
          assimilateContext: {
            type: 'boolean',
            description: 'Si es true (por defecto), adjunta el dossier de asimilación del proyecto a la tarea inicial.',
          },
        },
        required: ['platformId'],
      },
      execute: async args => {
        const launched = await launchSentinelSubagent(
          {
            target: args.target === 'local' ? 'local' : 'relay',
            platformId: typeof args.platformId === 'string' ? args.platformId : 'arena',
            count: typeof args.count === 'number' ? args.count : 1,
            initialTask: typeof args.initialTask === 'string' ? args.initialTask : undefined,
            assimilateContext: typeof args.assimilateContext === 'boolean' ? args.assimilateContext : true,
          },
          hooks,
        )
        return JSON.stringify(launched)
      },
    },
    {
      name: 'delegate_subagent_task',
      description:
        'Envía una tarea o consulta a un subagente ya activo en el Workspace (Web Relay como arena.ai, Master Session, instancia local o participante MCP) adjuntando contexto asimilado.',
      parameters: {
        type: 'object',
        properties: {
          instanceId: {
            type: 'string',
            description: 'ID de la instancia destino (ej. web-arena-agent-..., master-session:..., local-...).',
          },
          taskPrompt: {
            type: 'string',
            description: 'Instrucción o tarea clara para el subagente.',
          },
          includeAssimilatedContext: {
            type: 'boolean',
            description: 'Si es true (por defecto), antepone el dossier de asimilación del proyecto.',
          },
        },
        required: ['instanceId', 'taskPrompt'],
      },
      execute: async args => {
        if (typeof args.instanceId !== 'string' || typeof args.taskPrompt !== 'string') {
          throw new Error('instanceId y taskPrompt son obligatorios.')
        }
        const delegated = await delegateTaskToSubagent(
          {
            instanceId: args.instanceId,
            taskPrompt: args.taskPrompt,
            includeAssimilatedContext:
              typeof args.includeAssimilatedContext === 'boolean' ? args.includeAssimilatedContext : true,
          },
          hooks,
        )
        return JSON.stringify(delegated)
      },
    },
    {
      name: 'manage_project_canvas',
      description:
        'Interviene directamente en el Lienzo del proyecto (.openmcp/lienzo/register.json) para crear o actualizar tareas, bloqueantes, ideas, secciones de estado del proyecto o actas.',
      parameters: {
        type: 'object',
        properties: {
          operation: {
            type: 'string',
            enum: [
              'create_task',
              'update_task',
              'create_blocker',
              'update_blocker',
              'create_idea',
              'update_idea',
              'update_state_section',
              'create_acta',
            ],
            description: 'Operación a realizar en el Lienzo del proyecto.',
          },
          id: {
            type: 'string',
            description: 'ID del elemento para update_task (ej. T-001), update_blocker (ej. B-001) o update_idea (ej. I-001).',
          },
          title: {
            type: 'string',
            description: 'Título de la tarea, bloqueante, idea, acta o sección de estado.',
          },
          description: {
            type: 'string',
            description: 'Descripción, cuerpo o contenido detallado.',
          },
          status: {
            type: 'string',
            description: 'Nuevo estado para tarea (review|pending|in_progress|blocked|completed), bloqueante (review|active|resolved) o idea (captured|evaluating|accepted|deferred).',
          },
          componentIds: {
            type: 'array',
            items: { type: 'string' },
            description: 'IDs de componentes del Workspace vinculados a una idea (ej. ["workspace-sentinel", "project-plan"]).',
          },
        },
        required: ['operation'],
      },
      execute: async args => {
        const root = getProjectPathForConfig()
        const op = typeof args.operation === 'string' ? args.operation : ''
        const title = typeof args.title === 'string' ? args.title.trim() : ''
        const description = typeof args.description === 'string' ? args.description.trim() : ''
        const id = typeof args.id === 'string' ? args.id.trim() : ''
        const status = typeof args.status === 'string' ? args.status.trim() : ''
        const actor = 'sentinel'

        if (op === 'create_task') {
          if (!title) throw new Error('title es obligatorio para create_task.')
          const task = await createProjectCanvasTask(title, description || title, actor, root)
          return JSON.stringify({ ok: true, operation: op, task })
        }
        if (op === 'update_task') {
          if (!id || !status) throw new Error('id y status son obligatorios para update_task.')
          const task = await updateProjectCanvasTask(id, status as CanvasTaskStatus, actor, root)
          return JSON.stringify({ ok: true, operation: op, task })
        }
        if (op === 'create_blocker') {
          if (!title) throw new Error('title es obligatorio para create_blocker.')
          const blocker = await createProjectCanvasBlocker(title, description || title, actor, root)
          return JSON.stringify({ ok: true, operation: op, blocker })
        }
        if (op === 'update_blocker') {
          if (!id || !status) throw new Error('id y status son obligatorios para update_blocker.')
          const blocker = await updateProjectCanvasBlocker(id, status as CanvasBlockerStatus, actor, root)
          return JSON.stringify({ ok: true, operation: op, blocker })
        }
        if (op === 'create_idea') {
          if (!title || !description) throw new Error('title y description son obligatorios para create_idea.')
          const compIds = Array.isArray(args.componentIds)
            ? args.componentIds.filter((c): c is string => typeof c === 'string')
            : ['workspace-sentinel']
          const idea = await createProjectCanvasIdea(title, description, compIds, actor, root)
          return JSON.stringify({ ok: true, operation: op, idea })
        }
        if (op === 'update_idea') {
          if (!id) throw new Error('id es obligatorio para update_idea.')
          const idea = await updateProjectCanvasIdea(
            id,
            {
              ...(title ? { title } : {}),
              ...(description ? { description } : {}),
              ...(status ? { status: status as CanvasIdeaStatus } : {}),
            },
            actor,
            root,
          )
          return JSON.stringify({ ok: true, operation: op, idea })
        }
        if (op === 'update_state_section') {
          if (!title || !description) throw new Error('title y description son obligatorios para update_state_section.')
          const section = await updateProjectCanvasStateSection(title, description, actor, root)
          return JSON.stringify({ ok: true, operation: op, section })
        }
        if (op === 'create_acta') {
          if (!title || !description) throw new Error('title y description son obligatorios para create_acta.')
          const acta = await createProjectCanvasActa(title, description, actor, root)
          return JSON.stringify({ ok: true, operation: op, acta })
        }
        throw new Error(`Operación de Lienzo no reconocida: ${op}`)
      },
    },
  ]
}

function parseEmbeddedSentinelToolCalls(responseText: string): Array<{
  tool: string
  args: Record<string, unknown>
}> {
  const trimmed = responseText.trim()
  const candidates: string[] = []
  const fenceRegex = /```(?:json)?\s*([\s\S]*?)```/gi
  let match: RegExpExecArray | null
  while ((match = fenceRegex.exec(trimmed)) !== null) {
    if (match[1]) candidates.push(match[1].trim())
  }
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    candidates.push(trimmed)
  }
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate) as Record<string, unknown>
      if (Array.isArray(parsed.sentinel_calls)) {
        return parsed.sentinel_calls
          .filter(
            (item): item is { tool: string; args?: Record<string, unknown> } =>
              Boolean(item && typeof item === 'object' && typeof (item as any).tool === 'string'),
          )
          .map(item => ({
            tool: item.tool,
            args: item.args && typeof item.args === 'object' ? item.args : {},
          }))
      }
    } catch {
      // Ignore non-JSON or unrelated blocks
    }
  }
  return []
}

export async function invokeSentinelBrainDirect(
  prompt: string,
  brainStatus: SentinelBrainStatus,
  options: {
    allowTools?: boolean
    tools?: OrchestratorTool[]
    hooks?: SentinelWorkspaceHooks
    maxRounds?: number
  } = {},
): Promise<string> {
  const maxRounds = options.maxRounds ?? 5
  const tools = options.tools ?? []
  const toolMap = new Map(tools.map(t => [t.name, t]))

  if (brainStatus.brain === 'web') {
    const targetId =
      brainStatus.targetInstanceId ||
      brainStatus.availableWebTargets.find(t => t.platformId === 'arena')?.instanceId ||
      brainStatus.availableWebTargets[0]?.instanceId
    if (!targetId) {
      throw new Error(
        'Sentinel está configurado con cerebro Web, pero no hay ninguna instancia Web Relay o Master Session lista. ' +
        'Levanta una instancia Web (por ejemplo Arena.ai) o cambia el cerebro de Sentinel a API/Local.',
      )
    }
    const sendToWebInstance = async (messageText: string): Promise<string> => {
      if (targetId.startsWith('master-session:')) {
        const sourceId = targetId.slice('master-session:'.length)
        const { sendMasterSessionPrompt } = await import('../webRelay/session/MasterSessionConversation.js')
        return sendMasterSessionPrompt(sourceId, messageText)
      }
      const agent = listAgents().find(a => a.agentId === targetId)
      if (!agent || agent.status !== 'ready') {
        throw new Error(`La instancia Web de Sentinel (${targetId}) no está disponible o lista.`)
      }
      const { sendWebPrompt } = await import('../webRelay/WebRelayProvider.js')
      return sendWebPrompt(messageText, agent.platformId, agent.agentId)
    }

    if (!options.allowTools || tools.length === 0) {
      return sendToWebInstance(prompt)
    }

    const toolDescriptions = tools
      .map(t => `- ${t.name}: ${t.description} (parámetros: ${JSON.stringify(t.parameters)})`)
      .join('\n')

    let currentPrompt =
      'Eres Sentinel operando desde una instancia Web de OpenMCPWEBLOCK.\n' +
      'Para informarte a fondo (asimilación multi-llamada) o para proponer/levantar/delegar en subagentes ' +
      '(como otra instancia de arena.ai con platformId="arena"), puedes solicitar herramientas respondiendo ' +
      'ÚNICAMENTE con un bloque JSON con el formato:\n' +
      '```json\n{"sentinel_calls": [{"tool": "assimilate_workspace_context", "args": {"scope": "overview"}}]}\n```\n' +
      'Herramientas disponibles:\n' +
      `${toolDescriptions}\n\n` +
      'Cuando ya tengas toda la información necesaria tras una o varias llamadas, responde directamente en español al usuario sin bloques sentinel_calls.\n\n' +
      `Solicitud del usuario:\n${prompt}`

    for (let round = 0; round < maxRounds; round++) {
      const reply = await sendToWebInstance(currentPrompt)
      const calls = parseEmbeddedSentinelToolCalls(reply)
      if (calls.length === 0) {
        return reply
      }
      const results: Array<{ tool: string; result?: string; error?: string }> = []
      for (const call of calls) {
        const tool = toolMap.get(call.tool)
        if (!tool) {
          results.push({ tool: call.tool, error: `Herramienta desconocida: ${call.tool}` })
          continue
        }
        try {
          const output = await tool.execute(call.args)
          results.push({ tool: call.tool, result: output })
        } catch (error) {
          results.push({ tool: call.tool, error: error instanceof Error ? error.message : String(error) })
        }
      }
      currentPrompt =
        `Resultados de la ronda #${round + 1} de herramientas de Sentinel:\n` +
        `${JSON.stringify(results)}\n\n` +
        'Si necesitas asimilar más contexto o ejecutar otra herramienta, responde con otro bloque JSON {"sentinel_calls": [...]}. ' +
        'Si ya tienes suficiente contexto, responde directamente en español al usuario.'
    }
    return sendToWebInstance(
      `${currentPrompt}\n\nEntrega ahora la respuesta final en español con el contexto ya asimilado.`,
    )
  }

  if (brainStatus.brain === 'local') {
    const targetId =
      brainStatus.targetInstanceId ||
      brainStatus.availableLocalTargets[0]?.instanceId
    if (!targetId) {
      throw new Error(
        'Sentinel está configurado con cerebro Local, pero no hay ninguna instancia local (como Antigravity o Claude Desktop) lista.',
      )
    }
    const { sendLocalPrompt } = await import('../localInstances/LocalInteractionBridge.js')
    const convId = brainStatus.localConversationId || 'main'
    const sendToLocalInstance = async (messageText: string): Promise<string> => {
      const result = await sendLocalPrompt(targetId, messageText, convId)
      if (!result.ok) {
        throw new Error(result.error || `La instancia local de Sentinel (${targetId}) no pudo procesar el mensaje.`)
      }
      return result.response || 'La instancia local recibió la solicitud (respuesta en curso o en cola).'
    }

    if (!options.allowTools || tools.length === 0) {
      return sendToLocalInstance(prompt)
    }

    const toolDescriptions = tools
      .map(t => `- ${t.name}: ${t.description} (parámetros: ${JSON.stringify(t.parameters)})`)
      .join('\n')

    let currentPrompt =
      'Eres Sentinel operando desde una instancia Local de OpenMCPWEBLOCK.\n' +
      'Puedes realizar varias llamadas de asimilación o lanzar/delegar en subagentes respondiendo con:\n' +
      '```json\n{"sentinel_calls": [{"tool": "assimilate_workspace_context", "args": {"scope": "overview"}}]}\n```\n' +
      `Herramientas disponibles:\n${toolDescriptions}\n\n` +
      `Solicitud del usuario:\n${prompt}`

    for (let round = 0; round < maxRounds; round++) {
      const reply = await sendToLocalInstance(currentPrompt)
      const calls = parseEmbeddedSentinelToolCalls(reply)
      if (calls.length === 0) {
        return reply
      }
      const results: Array<{ tool: string; result?: string; error?: string }> = []
      for (const call of calls) {
        const tool = toolMap.get(call.tool)
        if (!tool) {
          results.push({ tool: call.tool, error: `Herramienta desconocida: ${call.tool}` })
          continue
        }
        try {
          const output = await tool.execute(call.args)
          results.push({ tool: call.tool, result: output })
        } catch (error) {
          results.push({ tool: call.tool, error: error instanceof Error ? error.message : String(error) })
        }
      }
      currentPrompt =
        `Resultados de la ronda #${round + 1} de herramientas de Sentinel:\n${JSON.stringify(results)}\n\n` +
        'Puedes pedir otra ronda con {"sentinel_calls": [...]} o dar tu respuesta final en español.'
    }
    return sendToLocalInstance(
      `${currentPrompt}\n\nEntrega ahora tu respuesta final en español con base en la asimilación realizada.`,
    )
  }

  // Default: API brain (GeminiOrchestrator)
  const assistant = new GeminiOrchestrator({
    projectDir: getProjectPathForConfig(),
    model: getCurrentProjectConfig().sentinelModel,
    maxToolRounds: 8,
  })
  if (!assistant.isConfigured) {
    throw new Error(
      'Sentinel no tiene Gemini configurado. Configura GEMINI_API_KEY o CENTINELA_API_KEY en el .env del proyecto, o cambia el cerebro de Sentinel a una instancia Web/Local.',
    )
  }
  if (options.allowTools && tools.length > 0) {
    assistant.registerTools(tools)
  }
  const response = await assistant.chat(prompt, { maxToolRounds: 8 })
  return response.text
}
