/**
 * CollaborationSurface.tsx - El lienzo que refleja el trabajo de agentes.
 */

import React, { useEffect, useState, useCallback } from 'react'
import { Box, Text } from '../ink.js'
import { getProjectRoot } from '../bootstrap/state.js'
import {
  CuratedContent,
  CuratedItem,
  CuratedAnomaly,
  SurfaceMode,
  SurfaceConfig,
  formatElapsed,
} from '../services/collaboration/types.js'
import { getSentinelCurator } from '../services/collaboration/SentinelCurator.js'
import type {
  CollaborationFinding,
  CollaborationRequest,
  CollaborationIssue,
  CollaborationSnapshot,
  OrchestratorEvaluation,
  SentinelObservation,
} from '../services/collaboration/CollaborationStore.js'
import { collaborationStore } from '../services/collaboration/CollaborationStore.js'
import { workspaceParticipants, type WorkspaceParticipant } from '../services/collaboration/WorkspaceParticipants.js'
import {
  getWebRelayActivitySnapshot,
  subscribeToWebRelayActivity,
  type WebRelayTaskActivity,
} from '../services/webRelay/WebRelayActivityStore.js'
import {
  readProjectCanvasRegister,
  type ProjectCanvasRegister,
} from '../services/collaboration/ProjectCanvasStore.js'

interface ProjectWorkRegister {
  inProgress: Array<{ id: string; title: string }>
  pending: Array<{ id: string; title: string }>
  completed: Array<{ id: string; title: string }>
  needsReview: Array<{ id: string; title: string }>
  blocked: Array<{ id: string; title: string }>
  blockers: Array<{ id: string; title: string; status: ProjectCanvasRegister['blockers'][number]['status'] }>
}

function projectWorkSummary(register: ProjectCanvasRegister): ProjectWorkRegister {
  const items = register.tasks.map(({ id, title, status }) => ({ id, title, status }))
  return {
    inProgress: items.filter(item => item.status === 'in_progress'),
    pending: items.filter(item => item.status === 'pending'),
    completed: items.filter(item => item.status === 'completed'),
    needsReview: items.filter(item => item.status === 'review'),
    blocked: items.filter(item => item.status === 'blocked'),
    blockers: register.blockers.map(({ id, title, status }) => ({ id, title, status })),
  }
}

function StatusIcon({ status }: { status: CuratedItem['status'] }): React.ReactNode {
  switch (status) {
    case 'done': return <Text color='green'>✓</Text>
    case 'active': return <Text color='yellow'>◐</Text>
    case 'pending': return <Text color='gray'>○</Text>
    case 'blocked': return <Text color='red'>✗</Text>
    default: return <Text>?</Text>
  }
}

function ProgressBar({ progress, width }: { progress: number; width: number }): React.ReactNode {
  const filled = Math.round((progress / 100) * width)
  const empty = width - filled
  return (
    <Box>
      <Text color='cyan'>{'█'.repeat(filled)}</Text>
      <Text color='gray'>{'░'.repeat(empty)}</Text>
      <Text> {progress}%</Text>
    </Box>
  )
}

function ItemLine({ item, showPreview }: { item: CuratedItem; showPreview: boolean }): React.ReactNode {
  const elapsed = item.elapsedMs ? formatElapsed(item.elapsedMs) : ''
  return (
    <Box flexDirection='column' marginLeft={2}>
      <Box>
        <StatusIcon status={item.status} />
        <Text> </Text>
        <Text bold={item.status === 'active'} color={item.status === 'done' ? 'green' : item.status === 'blocked' ? 'red' : 'white'}>
          {item.title}
        </Text>
        {item.agentName && (
          <Text dimColor> — {item.agentName}{elapsed ? ` (${elapsed})` : ''}</Text>
        )}
      </Box>
      {showPreview && item.preview && (
        <Box marginLeft={4}>
          <Text dimColor italic>└─ {item.preview}</Text>
        </Box>
      )}
    </Box>
  )
}

function AnomalyBox({ anomaly }: { anomaly: CuratedAnomaly }): React.ReactNode {
  return (
    <Box borderStyle='round' borderColor='planMode' paddingX={1} marginX={1} flexDirection='column'>
      <Box>
        <Text color={anomaly.canAutoResolve ? 'blue' : 'magenta'} bold>
          {anomaly.canAutoResolve ? '⚠️' : '🔴'} {anomaly.agentName}
        </Text>
        <Text> — {anomaly.userMessage}</Text>
      </Box>
      <Box marginTop={1}>
        {anomaly.availableActions.map(action => (
          <Box key={action.key} marginRight={2}>
            <Text backgroundColor='white' color='black' bold> [{action.key}] </Text>
            <Text> {action.label}</Text>
          </Box>
        ))}
      </Box>
    </Box>
  )
}

function MessageLine({ text, isUser }: { text: string; isUser: boolean }): React.ReactNode {
  return (
    <Box marginLeft={1}>
      <Text color={isUser ? 'cyan' : 'magenta'} bold>{isUser ? '👤 ' : '💬 '}</Text>
      <Text wrap='wrap' color={isUser ? 'cyan' : 'white'}>{text}</Text>
    </Box>
  )
}

function DocumentMode({ content, config }: { content: CuratedContent; config: SurfaceConfig }): React.ReactNode {
  return (
    <Box flexDirection='column'>
      <Box marginBottom={1}>
        <Text bold color='cyan'>📄 {content.taskTitle ?? 'Documento'}</Text>
        <Text dimColor> (borrador evolutivo)</Text>
      </Box>
      {content.items.map(item => (
        <ItemLine key={item.id} item={item} showPreview={config.show.draftPreviews} />
      ))}
      <Box marginTop={1}>
        <ProgressBar progress={content.overallProgress} width={30} />
      </Box>
    </Box>
  )
}

function GraphMode({ content, config }: { content: CuratedContent; config: SurfaceConfig }): React.ReactNode {
  return (
    <Box flexDirection='column'>
      <Box marginBottom={1}>
        <Text bold color='cyan'>🕷️ {content.taskTitle ?? 'Investigacion'}</Text>
      </Box>
      <Box marginLeft={2}>
        <Text dimColor>┌─ Pregunta central</Text>
      </Box>
      {content.items.map(item => (
        <Box key={item.id} flexDirection='column' marginLeft={4}>
          <Box>
            <Text dimColor>│</Text>
            <StatusIcon status={item.status} />
            <Text> </Text>
            <Text bold={item.status === 'active'}>{item.title}</Text>
            {item.agentName && <Text dimColor> ({item.agentName})</Text>}
          </Box>
          {item.preview && config.show.draftPreviews && (
            <Box marginLeft={6}>
              <Text dimColor>└─ {item.preview}</Text>
            </Box>
          )}
        </Box>
      ))}
      <Box marginLeft={2}>
        <Text dimColor>└─ {content.summaryLine}</Text>
      </Box>
    </Box>
  )
}

function ProgressMode({ content }: { content: CuratedContent }): React.ReactNode {
  return (
    <Box flexDirection='column'>
      <Box marginBottom={1}>
        <Text bold color='cyan'>📊 {content.taskTitle ?? 'Progreso'}</Text>
      </Box>
      <ProgressBar progress={content.overallProgress} width={40} />
      <Box marginTop={1}>
        <Text>{content.summaryLine}</Text>
      </Box>
      <Box flexDirection='column' marginTop={1}>
        {content.items.map(item => (
          <Box key={item.id} marginLeft={2}>
            <StatusIcon status={item.status} />
            <Text> {item.title}</Text>
            {item.agentName && <Text dimColor> · {item.agentName}</Text>}
          </Box>
        ))}
      </Box>
    </Box>
  )
}

function ConversationMode({ content }: { content: CuratedContent }): React.ReactNode {
  const recentMessages = content.messages.slice(-8)
  return (
    <Box flexDirection='column'>
      <Box marginBottom={1}>
        <Text bold color='magenta'>💬 Conversacion</Text>
        {content.overallProgress > 0 && content.overallProgress < 100 && (
          <Text dimColor> · {content.overallProgress}% · {content.summaryLine}</Text>
        )}
      </Box>
      <Box flexDirection='column'>
        {recentMessages.map((msg) => {
          const isUser = msg.text.startsWith('Tu:')
          const cleanText = isUser ? msg.text.substring(3).trim() : msg.text
          return (
            <MessageLine key={msg.id} text={cleanText} isUser={isUser} />
          )
        })}
      </Box>
      <Box marginTop={1}>
        <Text dimColor>[p] pregunta · [v] volver · [c] configurar</Text>
      </Box>
    </Box>
  )
}

interface CanvasData {
  findings: CollaborationFinding[]
  pendingRequests: CollaborationRequest[]
  openIssues: CollaborationIssue[]
  orchestratorEvaluations: OrchestratorEvaluation[]
  sentinelObservations: SentinelObservation[]
  snapshot: CollaborationSnapshot
  participants: WorkspaceParticipant[]
  relayActivities: WebRelayTaskActivity[]
  convergence: Array<{ taskId?: string; topic: string; workerCount: number }>
  divergence: Array<{ taskId?: string; topic: string }>
}

function truncate(text: string, maxLength = 100): string {
  return text.length > maxLength ? `${text.slice(0, maxLength - 1)}…` : text
}

function participantStatus(status: WorkspaceParticipant['status']): string {
  return {
    online: 'conectada',
    busy: 'trabajando',
    idle: 'inactiva',
    offline: 'desconectada',
  }[status]
}

function relayStatus(status: WebRelayTaskActivity['status']): string {
  return {
    running: 'en curso',
    complete: 'completa',
    partial: 'parcial',
    failed: 'fallida',
  }[status]
}

function CanvasMode({
  data,
  projectWork,
  projectWorkError,
}: {
  data: CanvasData
  projectWork: ProjectWorkRegister
  projectWorkError: string | null
}): React.ReactNode {
  const {
    findings,
    pendingRequests,
    openIssues,
    orchestratorEvaluations,
    sentinelObservations,
    snapshot,
    participants,
    relayActivities,
    convergence,
    divergence,
  } = data
  const activeBlockers = projectWork.blockers.filter(item => item.status === 'active')
  const blockersForReview = projectWork.blockers.filter(item => item.status === 'review')
  const resolvedBlockers = projectWork.blockers.filter(item => item.status === 'resolved')

  return (
    <Box flexDirection='column'>
      <Box marginBottom={1}>
        <Text bold color='green'>📋 Lienzo vivo</Text>
        <Text dimColor> · plan, instancias, ejecuciones, evidencia y supervisión son fuentes separadas</Text>
      </Box>

      <Box flexDirection='column' marginBottom={1}>
        <Text color='cyan' bold>🗂 Plan del proyecto · registro canónico del Lienzo</Text>
        <Text dimColor>El registro expresa trabajo declarado; no confirma que una instancia lo esté ejecutando.</Text>
        {projectWorkError ? (
          <Text color='red'>No se pudo leer el registro: {projectWorkError}</Text>
        ) : (
          <>
            {projectWork.needsReview.length > 0 && (
              <Box flexDirection='column' marginLeft={2}>
                <Text color='yellow'>Por revisar antes de activar ({projectWork.needsReview.length})</Text>
                {projectWork.needsReview.slice(0, 3).map(item => (
                  <Text key={item.id} dimColor>◷ {item.id} · {item.title}</Text>
                ))}
              </Box>
            )}
            {projectWork.inProgress.length > 0 && (
              <Box flexDirection='column' marginLeft={2}>
                <Text>En progreso ({projectWork.inProgress.length})</Text>
                {projectWork.inProgress.slice(0, 3).map(item => (
                  <Text key={item.id} dimColor>◐ {item.id} · {item.title}</Text>
                ))}
              </Box>
            )}
            {projectWork.pending.length > 0 && (
              <Box flexDirection='column' marginLeft={2}>
                <Text>Pendientes ({projectWork.pending.length})</Text>
                {projectWork.pending.slice(0, 3).map(item => (
                  <Text key={item.id} dimColor>○ {item.id} · {item.title}</Text>
                ))}
              </Box>
            )}
            {projectWork.blocked.length > 0 && (
              <Box flexDirection='column' marginLeft={2}>
                <Text color='red'>Bloqueadas ({projectWork.blocked.length})</Text>
                {projectWork.blocked.slice(0, 3).map(item => (
                  <Text key={item.id} dimColor>× {item.id} · {item.title}</Text>
                ))}
              </Box>
            )}
            {projectWork.blockers.length > 0 && (
              <Box flexDirection='column' marginLeft={2}>
                <Text color={activeBlockers.length > 0 ? 'red' : 'yellow'}>
                  Bloqueantes · {activeBlockers.length} activos · {blockersForReview.length} por revisar · {resolvedBlockers.length} resueltos
                </Text>
                {projectWork.blockers.filter(item => item.status !== 'resolved').slice(0, 3).map(item => (
                  <Text key={item.id} dimColor>! {item.id} · {item.title.slice(0, 60)}</Text>
                ))}
              </Box>
            )}
            {projectWork.inProgress.length === 0 && projectWork.pending.length === 0 &&
              projectWork.needsReview.length === 0 && projectWork.blocked.length === 0 &&
              projectWork.blockers.length === 0 && (
              <Text dimColor>El registro no declara tareas pendientes ni en progreso.</Text>
            )}
          </>
        )}
      </Box>

      <Box flexDirection='column' marginBottom={1}>
        <Text color='blue' bold>🧩 Instancias registradas en Workspace ({participants.length})</Text>
        {participants.length === 0 ? (
          <Text dimColor marginLeft={2}>No hay participantes IDE conectados a este proceso.</Text>
        ) : participants.slice(0, 6).map(participant => (
          <Box key={participant.id} marginLeft={2}>
            <Text color={participant.status === 'offline' ? 'gray' : participant.status === 'busy' ? 'yellow' : 'green'}>
              ● {participant.displayName}
            </Text>
            <Text dimColor> · {participant.provider} · {participantStatus(participant.status)}</Text>
            {participant.activity && <Text dimColor> · {truncate(participant.activity, 60)}</Text>}
          </Box>
        ))}
      </Box>

      <Box flexDirection='column' marginBottom={1}>
        <Text color='blue' bold>⚙ Ejecuciones coordinadas Web Relay ({relayActivities.length})</Text>
        {relayActivities.length === 0 ? (
          <Text dimColor marginLeft={2}>No hay ejecuciones Web Relay en la memoria de esta sesión.</Text>
        ) : relayActivities.slice(0, 4).map(activity => (
          <Box key={activity.taskId} flexDirection='column' marginLeft={2} marginBottom={1}>
            <Text>
              <Text bold>{relayStatus(activity.status)}</Text>
              <Text> · {truncate(activity.prompt, 100)}</Text>
            </Text>
            {activity.agents.map(agent => (
              <Text key={agent.agentId} dimColor>
                └─ {agent.role === 'coordinator' ? 'Orquestador' : 'Worker'} {agent.agentId}: {agent.stage}
                {agent.error ? ` · ${truncate(agent.error, 80)}` : ''}
              </Text>
            ))}
          </Box>
        ))}
      </Box>

      {convergence.length > 0 && (
        <Box flexDirection='column' marginBottom={1}>
          <Text color='green' bold>🤝 Convergencia</Text>
          {convergence.map((c, i) => (
            <Box key={i} marginLeft={2}>
              <Text color='green'>✓ {c.topic}</Text>
              {c.taskId && <Text dimColor> · ejecución {c.taskId.slice(0, 8)}</Text>}
              <Text dimColor> — {c.workerCount} workers coinciden</Text>
            </Box>
          ))}
        </Box>
      )}

      {divergence.length > 0 && (
        <Box flexDirection='column' marginBottom={1}>
          <Text color='yellow' bold>⚡ Divergencia</Text>
          {divergence.map((d, i) => (
            <Box key={i} marginLeft={2}>
              <Text color='yellow'>? {d.topic}</Text>
              {d.taskId && <Text dimColor> · ejecución {d.taskId.slice(0, 8)}</Text>}
              <Text dimColor> — perspectivas diferentes</Text>
            </Box>
          ))}
        </Box>
      )}

      {findings.length > 0 && (
        <Box flexDirection='column' marginBottom={1}>
          <Text bold>📌 Hallazgos ({findings.length})</Text>
          {findings.slice(-6).map(f => (
            <Box key={f.id} marginLeft={2} flexDirection='column'>
              <Box>
                <Text color={f.confidence === 'alta' ? 'green' : f.confidence === 'media' ? 'yellow' : 'gray'}>
                  {f.confidence === 'alta' ? '●' : f.confidence === 'media' ? '◐' : '○'}
                </Text>
                <Text dimColor> [{f.workerPlatform}] </Text>
                <Text bold>{f.topic}</Text>
              </Box>
              <Box marginLeft={4}>
                <Text dimColor wrap='wrap'>└─ {f.finding}</Text>
              </Box>
            </Box>
          ))}
        </Box>
      )}

      {pendingRequests.length > 0 && (
        <Box flexDirection='column' marginBottom={1}>
          <Text color='blue' bold>🔄 Solicitudes pendientes ({pendingRequests.length})</Text>
          {pendingRequests.map(r => (
            <Box key={r.id} marginLeft={2}>
              <Text color='blue'>[{r.workerPlatform}]</Text>
              <Text> {r.need}</Text>
            </Box>
          ))}
        </Box>
      )}

      {openIssues.length > 0 && (
        <Box flexDirection='column'>
          <Text color='red' bold>🚩 Problemas ({openIssues.length})</Text>
          {openIssues.map(issue => (
            <Box key={issue.id} marginLeft={2}>
              <Text color={issue.severity === 'alta' ? 'red' : 'yellow'}>
                {issue.severity === 'alta' ? '✗' : '⚠'}
              </Text>
              <Text> [{issue.workerPlatform}]</Text>
              <Text> {issue.description}</Text>
            </Box>
          ))}
        </Box>
      )}

      {(orchestratorEvaluations.length > 0 || sentinelObservations.length > 0) && (
        <Box flexDirection='column' marginTop={1}>
          <Text color='magenta' bold>🛡 Supervisión y evaluación (separadas de los hallazgos de workers)</Text>
          {orchestratorEvaluations.slice(-3).map(evaluation => (
            <Box key={evaluation.id} flexDirection='column' marginLeft={2}>
              <Text color='magenta'>Orquestador · {truncate(evaluation.evaluation)}</Text>
              {evaluation.action && <Text dimColor>└─ Acción registrada: {truncate(evaluation.action, 80)}</Text>}
            </Box>
          ))}
          {sentinelObservations.slice(-3).map(observation => (
            <Box key={observation.id} flexDirection='column' marginLeft={2}>
              <Text color='magenta'>Sentinel · {truncate(observation.observation)}</Text>
              {observation.action && <Text dimColor>└─ Acción registrada: {truncate(observation.action, 80)}</Text>}
            </Box>
          ))}
        </Box>
      )}

      {snapshot.totalEntries === 0 && participants.length === 0 && relayActivities.length === 0 && (
        <Box marginLeft={2}>
          <Text dimColor italic>Sin actividad compartida en esta sesión aún.</Text>
        </Box>
      )}
    </Box>
  )
}

interface CollaborationSurfaceProps {
  config?: Partial<SurfaceConfig>
}

export function CollaborationSurface({ config }: CollaborationSurfaceProps): React.ReactNode {
  const curator = getSentinelCurator(config)
  const [content, setContent] = useState<CuratedContent>(curator.getContent())
  const [canvasData, setCanvasData] = useState<CanvasData | null>(null)
  const [projectWork, setProjectWork] = useState<ProjectWorkRegister>({
    inProgress: [],
    pending: [],
    completed: [],
    needsReview: [],
    blocked: [],
    blockers: [],
  })
  const [projectWorkError, setProjectWorkError] = useState<string | null>(null)

  useEffect(() => {
    const unsubscribe = curator.subscribe((newContent) => {
      setContent({ ...newContent })
    })
    return unsubscribe
  }, [curator])

  useEffect(() => {
    const update = () => {
      setCanvasData({
        findings: collaborationStore.getFindings(),
        pendingRequests: collaborationStore.getPendingRequests(),
        openIssues: collaborationStore.getOpenIssues(),
        orchestratorEvaluations: collaborationStore.getByType('orchestrator_evaluation'),
        sentinelObservations: collaborationStore.getByType('sentinel_observation'),
        snapshot: collaborationStore.getSnapshot(),
        participants: workspaceParticipants.listParticipants(),
        relayActivities: getWebRelayActivitySnapshot(),
        convergence: collaborationStore.getConvergence().map(c => ({
          ...(c.taskId ? { taskId: c.taskId } : {}),
          topic: c.topic,
          workerCount: c.workerCount,
        })),
        divergence: collaborationStore.getDivergence().map(d => ({
          ...(d.taskId ? { taskId: d.taskId } : {}),
          topic: d.topic,
        })),
      })
    }
    update()
    const unsubscribeCollaboration = collaborationStore.subscribe(update)
    const unsubscribeParticipants = workspaceParticipants.subscribe(update)
    const unsubscribeRelayActivity = subscribeToWebRelayActivity(update)
    return () => {
      unsubscribeCollaboration()
      unsubscribeParticipants()
      unsubscribeRelayActivity()
    }
  }, [])

  useEffect(() => {
    let mounted = true
    const loadProjectWork = async () => {
      try {
        const projectRoot = getProjectRoot()
        if (!projectRoot) throw new Error('No hay una carpeta de proyecto activa.')
        const register = await readProjectCanvasRegister(projectRoot)
        if (!mounted) return
        setProjectWork(projectWorkSummary(register))
        setProjectWorkError(null)
      } catch (error) {
        if (!mounted) return
        setProjectWorkError(error instanceof Error ? error.message : String(error))
      }
    }
    void loadProjectWork()
    const interval = setInterval(() => void loadProjectWork(), 10_000)
    return () => {
      mounted = false
      clearInterval(interval)
    }
  }, [])

  const renderMode = useCallback(() => {
    switch (content.mode) {
      case 'document':
        return <DocumentMode content={content} config={curator['config']} />
      case 'graph':
        return <GraphMode content={content} config={curator['config']} />
      case 'progress':
        return <ProgressMode content={content} />
      case 'conversation':
        return <ConversationMode content={content} />
      default:
        return <ProgressMode content={content} />
    }
  }, [content])

  const hasAnomalies = content.anomalies.length > 0

  return (
    <Box flexDirection='column' borderStyle='single' borderColor='planMode' paddingX={1}>
      <Box justifyContent='space-between' marginBottom={1}>
        <Box>
          <Text bold color={content.overallProgress === 100 ? 'green' : 'blue'}>
            {content.overallProgress === 100 ? '✅' : content.overallProgress > 0 ? '🔄' : '⏳'}
          </Text>
          <Text bold> Colaboracion</Text>
          <Text dimColor> · {content.mode}</Text>
        </Box>
        <Box>
          <Text dimColor>{content.summaryLine}</Text>
        </Box>
      </Box>

      <Box flexDirection='column' minHeight={3}>
        {renderMode()}
      </Box>

      {canvasData && (
        <Box flexDirection='column' marginTop={1} borderStyle='single' borderColor={'green' as any} paddingX={1}>
          <CanvasMode data={canvasData} projectWork={projectWork} projectWorkError={projectWorkError} />
        </Box>
      )}

      {hasAnomalies && (
        <Box flexDirection='column' marginTop={1}>
          <Text bold color='red'>📥 Requiere tu atencion</Text>
          {content.anomalies.map(anomaly => (
            <AnomalyBox key={anomaly.id} anomaly={anomaly} />
          ))}
        </Box>
      )}

      {content.mode !== 'conversation' && content.messages.length > 0 && (
        <Box flexDirection='column' marginTop={1}>
          {content.messages.slice(-2).map(msg => {
            const isUser = msg.text.startsWith('Tu:')
            const cleanText = isUser ? msg.text.substring(3).trim() : msg.text
            return <MessageLine key={msg.id} text={cleanText} isUser={isUser} />
          })}
        </Box>
      )}

      <Box marginTop={1} justifyContent='space-between'>
        <Box>
          <Text dimColor>[v] modo · [p] preguntar · [c] config{hasAnomalies ? ' · [r/s/i/d] acciones' : ''}</Text>
        </Box>
        <Box>
          <Text dimColor>{new Date(content.updatedAt).toLocaleTimeString()}</Text>
        </Box>
      </Box>
    </Box>
  )
}

export default CollaborationSurface