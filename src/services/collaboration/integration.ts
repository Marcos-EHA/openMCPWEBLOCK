/**
 * integration.ts — Conecta RelayBus y ActivityStore con SentinelCurator.
 * 
 * Este es el puente entre el sistema existente y la superficie de colaboración.
 * Traduce eventos crudos del RelayBus en CuratorEvents que el curador entiende.
 */

import { SentinelCurator, getSentinelCurator } from './SentinelCurator.js'
import { CuratorEvent, makeFriendlyName, type SurfaceConfig } from './types.js'
import type { OrchestratorEvent } from '../webRelay/orchestration/types.js'
import type { WebRelayTaskActivity } from '../webRelay/WebRelayActivityStore.js'

let activeIntegration: CollaborationIntegration | undefined

// ─── Traducción de eventos del RelayBus ──────────────────────────────────────

function relayBusEventToCurator(event: OrchestratorEvent): CuratorEvent | null {
  const agentName = 'agentId' in event.payload 
    ? makeFriendlyName(String(event.payload.agentId)) 
    : 'Unknown'

  switch (event.name) {
    case 'agent:created':
      return {
        type: 'agent-status',
        agentId: String((event.payload as any).agentId || ''),
        agentName,
        status: 'created',
      }

    case 'agent:lifecycle': {
      const p = event.payload as { agentId: string; from: string; to: string }
      return {
        type: 'agent-status',
        agentId: p.agentId,
        agentName: makeFriendlyName(p.agentId),
        status: p.to,
      }
    }

    case 'agent:error': {
      const p = event.payload as { agentId: string; error: string; phase?: string }
      return {
        type: 'anomaly-detected',
        agentId: p.agentId,
        agentName: makeFriendlyName(p.agentId),
        kind: 'wrong-tool', // Aproximación; el kind real dependería del error
        description: p.error,
      }
    }

    case 'instance:lost': {
      const p = event.payload as { instanceId: string; agentId?: string }
      return {
        type: 'anomaly-detected',
        agentId: p.agentId || '',
        agentName: p.agentId ? makeFriendlyName(p.agentId) : 'Unknown',
        kind: 'lost',
        description: `Instancia perdida: ${p.instanceId}`,
      }
    }

    case 'execution:unknown': {
      const p = event.payload as { agentId: string; executionId: string; reason: string }
      return {
        type: 'anomaly-detected',
        agentId: p.agentId,
        agentName: makeFriendlyName(p.agentId),
        kind: 'no-dispatch',
        description: p.reason,
      }
    }

    case 'sentinel:heartbeat':
    case 'sentinel:log':
    case 'sentinel:scan':
      // Estos eventos son de monitoreo interno, no llegan al usuario
      return null

    default:
      return null
  }
}

// ─── Traducción de ActivityStore ─────────────────────────────────────────────

function activityToCurator(task: WebRelayTaskActivity): CuratorEvent[] {
  const events: CuratorEvent[] = []

  // Task started
  if (task.status === 'running') {
    events.push({
      type: 'task-started',
      taskId: task.taskId,
      taskTitle: task.prompt,
    })
  }

  // Workers
  for (const agent of task.agents) {
    const agentName = makeFriendlyName(agent.agentId)

    if (agent.status === 'working' && agent.stage === 'Trabajando en su asignación') {
      events.push({
        type: 'worker-started',
        taskId: task.taskId,
        agentId: agent.agentId,
        agentName,
        subTask: agent.task || 'Subtarea asignada',
      })
    }

    if (agent.status === 'complete') {
      events.push({
        type: 'worker-responded',
        taskId: task.taskId,
        agentId: agent.agentId,
        agentName,
        response: agent.response || 'Completado',
      })
    }

    if (agent.status === 'error') {
      events.push({
        type: 'worker-error',
        taskId: task.taskId,
        agentId: agent.agentId,
        agentName,
        error: agent.error || 'Error desconocido',
      })
    }
  }

  // Task finished
  if (task.status === 'complete' || task.status === 'partial' || task.status === 'failed') {
    events.push({
      type: 'task-finished',
      taskId: task.taskId,
      result: task.status === 'complete'
        ? 'Completado exitosamente'
        : task.status === 'partial'
          ? `Resultado parcial${task.error ? ` · ${task.error}` : ''}`
          : `Fallido${task.error ? ` · ${task.error}` : ''}`,
    })
  }

  return events
}

// ─── Integración principal ────────────────────────────────────────────────────

export interface CollaborationIntegration {
  curator: SentinelCurator
  disconnect: () => void
}

/**
 * Inicializar la superficie de colaboración conectándola al sistema existente.
 * 
 * Uso:
 * ```typescript
 * import { initializeCollaboration } from './services/collaboration/integration.js'
 * 
 * const collab = initializeCollaboration({
 *   relayBus,        // instancia de RelayBus
 *   activityStore,   // instancia de WebRelayActivityStore
 * })
 * 
 * // Más tarde...
 * collab.disconnect()
 * ```
 */
export function initializeCollaboration(options: {
  relayBus?: { subscribe: (fn: (event: any) => void) => () => void }
  activityStore?: { 
    subscribe: (fn: () => void) => () => void
    getSnapshot: () => WebRelayTaskActivity[]
  }
  curatorConfig?: Partial<SurfaceConfig>
}): CollaborationIntegration {
  if (activeIntegration) return activeIntegration

  const curator = getSentinelCurator(options.curatorConfig)
  const unsubscribers: Array<() => void> = []
  const seenActivityEvents = new Set<string>()

  // Conectar RelayBus
  if (options.relayBus) {
    const unsub = options.relayBus.subscribe((event: OrchestratorEvent) => {
      const curatorEvent = relayBusEventToCurator(event)
      if (curatorEvent) {
        curator.ingest(curatorEvent)
      }
    })
    unsubscribers.push(unsub)
  }

  // Conectar ActivityStore
  if (options.activityStore) {
    const unsub = options.activityStore.subscribe(() => {
      const snapshot = options.activityStore!.getSnapshot()
      for (const task of snapshot) {
        const events = activityToCurator(task)
        for (const ev of events) {
          const eventKey = `${task.taskId}\u0000${JSON.stringify(ev)}`
          if (seenActivityEvents.has(eventKey)) continue
          seenActivityEvents.add(eventKey)
          if (seenActivityEvents.size > 1000) {
            const oldest = seenActivityEvents.values().next().value
            if (oldest !== undefined) seenActivityEvents.delete(oldest)
          }
          curator.ingest(ev)
        }
      }
    })
    unsubscribers.push(unsub)
  }

  let connected = true
  const integration: CollaborationIntegration = {
    curator,
    disconnect: () => {
      if (!connected) return
      connected = false
      for (const unsub of unsubscribers) {
        try {
          unsub()
        } catch {
          // Ignorar errores de desconexión
        }
      }
      if (activeIntegration === integration) activeIntegration = undefined
    },
  }
  activeIntegration = integration
  return integration
}

// ─── Export público ───────────────────────────────────────────────────────────

export { SentinelCurator, getSentinelCurator }
export { CollaborationSurface } from '../../components/CollaborationSurface.js'
export * from './types.js'