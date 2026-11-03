import type { AgentState } from './orchestration/types.js'
import { isRoutableWebRelayAgent } from './isRoutableWebRelayAgent.js'
import { isWebCoordinatorRole } from './launchPolicy.js'
import { sharedActivityJournal } from '../observability/SharedActivityJournal.js'
import { randomUUID } from 'node:crypto'
import {
  getWorkspaceContextInstruction,
  workspaceContextJournal,
} from './WorkspaceContextJournal.js'
import {
  API_ORCHESTRATOR_AGENT_ID,
  generateApiOrchestratorResponse,
  type ApiOrchestratorLaunchProposal,
} from './ApiOrchestratorBrain.js'
import {
  DEFAULT_API_ORCHESTRATOR_MODEL,
  type ApiOrchestratorModel,
} from './apiOrchestratorModels.js'
import { isWebPromptDeliveryUnconfirmedError } from './WebPromptDelivery.js'
import {
  createWorkerCollaborationCapability,
  revokeWorkerCollaborationCapability,
} from '../collaboration/CollaborationTools.js'
import { collaborationStore } from '../collaboration/CollaborationStore.js'

const MAX_AGENT_TASK_LENGTH = 12_000
const MAX_CONCURRENT_WORKERS = 3
const LAUNCH_PROPOSAL_OPEN = '<openmcp_worker_launch_proposal>'
const LAUNCH_PROPOSAL_CLOSE = '</openmcp_worker_launch_proposal>'

export type WebRelayCoordinatorEvent =
  | { type: 'agent-ready'; agentId: string; role: 'coordinador' | 'worker' }
  | { type: 'planning-started'; agentId: string }
  | { type: 'plan-ready'; agentId: string; response: string }
  | { type: 'direct-response'; agentId: string; response: string }
  | { type: 'launch-proposal'; agentId: string; proposal: ApiOrchestratorLaunchProposal }
  | { type: 'worker-started'; agentId: string; prompt: string; dependsOn?: string[] }
  | { type: 'worker-response'; agentId: string; response: string }
  | { type: 'worker-error'; agentId: string; error: string }
  | { type: 'worker-uncertain'; agentId: string; error: string }
  | { type: 'coordinator-uncertain'; agentId: string; stage: 'planning' | 'review'; error: string }
  | { type: 'worker-blocked'; agentId: string; dependencies: string[]; reason: string }
  | { type: 'review-started'; agentId: string }
  | { type: 'review-response'; agentId: string; response: string }
  | { type: 'review-error'; agentId: string; error: string }
  | { type: 'task-started'; agentId: string; taskId: string }
  | { type: 'task-finished'; agentId: string; taskId: string; status: 'complete' | 'partial' | 'failed'; error?: string }

export interface WebRelayCoordinatorDependencies {
  prompt: string
  platformId: string
  agents: AgentState[]
  coordinatorAgentId?: string
  directAgentId?: string
  orchestratorBrain?: 'api' | 'web' | 'local'
  apiOrchestratorModel?: ApiOrchestratorModel
  localCoordinatorId?: string
  generateCoordinatorResponse?: (
    prompt: string,
    onLaunchProposal?: (proposal: ApiOrchestratorLaunchProposal) => void,
  ) => Promise<string>
  allowCrossPlatformAgents?: boolean
  sendPrompt: (
    prompt: string,
    platformId: string,
    agentId: string,
    options?: { allowTools?: boolean; collaborationCapability?: string },
  ) => Promise<string>
  onEvent?: (event: WebRelayCoordinatorEvent) => void
}

export interface WebRelayAgentResponse {
  agentId: string
  task: string
  dependsOn?: string[]
  blocked?: boolean
  uncertain?: boolean
  response?: string
  error?: string
}

export interface WebRelayCoordinatorResult {
  dispatchMode: 'coordinated' | 'direct'
  coordinatorId: string
  directAgentId?: string
  directResponse?: string
  planningResponse?: string
  workerResponses: WebRelayAgentResponse[]
  reviewResponse?: string
  reviewError?: string
}

interface CoordinatorPlan {
  tasks: Array<{
    agentId: string
    prompt: string
    objective: string
    expectedResult: string
    constraints: string[]
    references: string[]
    dependsOn: string[]
  }>
}

function parseCoordinatorPlan(
  response: string,
  workerIds: string[],
  userRequest: string,
): CoordinatorPlan {
  const jsonStart = response.indexOf('{')
  const jsonEnd = response.lastIndexOf('}')
  if (jsonStart < 0 || jsonEnd <= jsonStart) {
    throw new Error(`El coordinador no devolvió un plan JSON válido. Respuesta recibida:\n${response}`)
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(response.slice(jsonStart, jsonEnd + 1))
  } catch (error) {
    throw new Error(
      `No se pudo interpretar el plan del coordinador: ${error instanceof Error ? error.message : String(error)}\n` +
      `Respuesta recibida:\n${response}`,
    )
  }

  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    !('tasks' in parsed) ||
    !Array.isArray(parsed.tasks)
  ) {
    throw new Error(`El plan del coordinador debe tener un arreglo "tasks". Respuesta recibida:\n${response}`)
  }

  const requestedIds = new Set(workerIds)
  const assignedIds = new Set<string>()
  const tasks: CoordinatorPlan['tasks'] = []
  for (const task of parsed.tasks) {
    if (
      typeof task !== 'object' ||
      task === null ||
      !('agentId' in task) ||
      typeof task.agentId !== 'string'
    ) {
      throw new Error(`El plan contiene una asignación sin agentId válido. Respuesta recibida:\n${response}`)
    }
    const taskRecord = task as Record<string, unknown>
    const prompt = typeof taskRecord.instructions === 'string'
      ? taskRecord.instructions
      : typeof taskRecord.prompt === 'string'
        ? taskRecord.prompt
        : ''
    if (!prompt.trim()) {
      throw new Error(`La asignación de ${task.agentId} no contiene instrucciones válidas.`)
    }
    if (
      taskRecord.objective !== undefined &&
      (typeof taskRecord.objective !== 'string' || !taskRecord.objective.trim())
    ) {
      throw new Error(`El objetivo de ${task.agentId} debe ser un texto no vacío.`)
    }
    if (
      taskRecord.expectedResult !== undefined &&
      (typeof taskRecord.expectedResult !== 'string' || !taskRecord.expectedResult.trim())
    ) {
      throw new Error(`El resultado esperado de ${task.agentId} debe ser un texto no vacío.`)
    }
    const objective = typeof taskRecord.objective === 'string'
      ? taskRecord.objective.trim()
      : prompt.trim()
    const expectedResult = typeof taskRecord.expectedResult === 'string'
      ? taskRecord.expectedResult.trim()
      : 'Resume los hallazgos con evidencia, limitaciones y el estado real del trabajo; no afirmes verificaciones que no realizaste.'
    const constraintsValue = taskRecord.constraints ?? []
    const referencesValue = taskRecord.references ?? []
    if (
      !Array.isArray(constraintsValue) ||
      constraintsValue.some(item => typeof item !== 'string' || !item.trim() || item.length > 1_000) ||
      constraintsValue.length > 8
    ) {
      throw new Error(`Los límites de ${task.agentId} deben ser hasta 8 textos de no más de 1000 caracteres.`)
    }
    if (
      !Array.isArray(referencesValue) ||
      referencesValue.some(item =>
        typeof item !== 'string' ||
        !item.trim() ||
        item.length > 500 ||
        !userRequest.includes(item),
      ) ||
      referencesValue.length > 8
    ) {
      throw new Error(`Las referencias de ${task.agentId} deben ser hasta 8 referencias exactas proporcionadas por el usuario.`)
    }
    if (!requestedIds.has(task.agentId)) {
      throw new Error(`El coordinador asignó una tarea a una instancia no-worker: ${task.agentId}.`)
    }
    if (assignedIds.has(task.agentId)) {
      throw new Error(`El coordinador asignó más de una tarea a ${task.agentId}.`)
    }
    if (prompt.length > MAX_AGENT_TASK_LENGTH) {
      throw new Error(`La tarea asignada a ${task.agentId} excede ${MAX_AGENT_TASK_LENGTH} caracteres.`)
    }
    const dependsOn = taskRecord.dependsOn ?? []
    if (!Array.isArray(dependsOn) || dependsOn.some(dependency => typeof dependency !== 'string')) {
      throw new Error(`Las dependencias de ${task.agentId} deben ser una lista de IDs de workers.`)
    }
    if (new Set(dependsOn).size !== dependsOn.length) {
      throw new Error(`La tarea de ${task.agentId} repite una dependencia.`)
    }
    if (dependsOn.includes(task.agentId)) {
      throw new Error(`La tarea de ${task.agentId} no puede depender de sí misma.`)
    }
    const unknownDependencies = dependsOn.filter(dependency => !requestedIds.has(dependency))
    if (unknownDependencies.length > 0) {
      throw new Error(`La tarea de ${task.agentId} depende de workers no disponibles: ${unknownDependencies.join(', ')}.`)
    }
    assignedIds.add(task.agentId)
    tasks.push({
      agentId: task.agentId,
      prompt: prompt.trim(),
      objective,
      expectedResult,
      constraints: constraintsValue.map(item => item.trim()),
      references: referencesValue.map(item => item.trim()),
      dependsOn: [...dependsOn],
    })
  }

  const missingIds = workerIds.filter(agentId => !assignedIds.has(agentId))
  if (missingIds.length > 0) {
    throw new Error(`El coordinador no asignó una tarea a cada worker. Sin tarea: ${missingIds.join(', ')}.`)
  }
  const taskByAgent = new Map(tasks.map(task => [task.agentId, task]))
  const visiting = new Set<string>()
  const visited = new Set<string>()
  const visit = (agentId: string): void => {
    if (visiting.has(agentId)) {
      throw new Error(`El plan contiene una dependencia circular que involucra a ${agentId}.`)
    }
    if (visited.has(agentId)) return
    visiting.add(agentId)
    for (const dependency of taskByAgent.get(agentId)!.dependsOn) visit(dependency)
    visiting.delete(agentId)
    visited.add(agentId)
  }
  for (const task of tasks) visit(task.agentId)
  return { tasks }
}

function withLaunchProposalProtocol(prompt: string): string {
  const protocol =
    '\n\nSi para atender la petición consideras necesario iniciar Relay workers adicionales, incluye un único bloque ' +
    `${LAUNCH_PROPOSAL_OPEN}{"count":1}${LAUNCH_PROPOSAL_CLOSE}. ` +
    'Es solo una propuesta para que el usuario la confirme; no inicia procesos ni añade workers al plan actual. ' +
    'Omite el bloque si no hacen falta workers adicionales.'
  return prompt.length + protocol.length <= MAX_AGENT_TASK_LENGTH
    ? prompt + protocol
    : prompt
}

export async function runCoordinatedWebTask({
  prompt,
  platformId,
  agents,
  coordinatorAgentId,
  directAgentId,
  orchestratorBrain = 'web',
  apiOrchestratorModel = DEFAULT_API_ORCHESTRATOR_MODEL,
  localCoordinatorId,
  generateCoordinatorResponse,
  allowCrossPlatformAgents = false,
  sendPrompt,
  onEvent,
}: WebRelayCoordinatorDependencies): Promise<WebRelayCoordinatorResult> {
  const emit = (event: WebRelayCoordinatorEvent): void => {
    const details: Record<string, string | number | boolean | null> = {
      phase: event.type,
    }
    if ('role' in event) details.role = event.role
    if ('response' in event) details.responseLength = event.response.length
    if ('prompt' in event) details.promptLength = event.prompt.length
    if ('error' in event && typeof event.error === 'string') {
      details.errorPresent = event.error.length > 0
    }
    if ('taskId' in event) details.taskId = event.taskId
    if ('status' in event) details.status = event.status
    sharedActivityJournal.append({
      source: 'coordinator',
      event: `coordinator:${event.type}`,
      agentId: event.agentId,
      details,
    })
    onEvent?.(event)
  }

  const normalizedPrompt = prompt.trim()
  if (!normalizedPrompt) throw new Error('Escribe una tarea para el equipo Web Relay.')
  if (normalizedPrompt.length > MAX_AGENT_TASK_LENGTH) {
    throw new Error(`La tarea excede el límite de ${MAX_AGENT_TASK_LENGTH} caracteres.`)
  }

  const readyAgents = agents.filter(agent =>
    isRoutableWebRelayAgent(agent, allowCrossPlatformAgents ? undefined : platformId),
  )
  if (readyAgents.length === 0 && orchestratorBrain === 'web') {
    throw new Error('No hay agentes Web Relay listos en el pool. Lanza o reconecta instancias con /mcp set-mode web.')
  }

  const workspaceTaskId = randomUUID()
  const journalGeneration = workspaceContextJournal.getGeneration()
  const contextInstruction = getWorkspaceContextInstruction()
  const coordinatorId = orchestratorBrain === 'api'
    ? API_ORCHESTRATOR_AGENT_ID
    : orchestratorBrain === 'local'
      ? localCoordinatorId ?? 'orchestrator-local'
      : coordinatorAgentId ??
      readyAgents.find(agent => agent.role === 'primary')?.agentId ??
      readyAgents.find(agent => isWebCoordinatorRole(agent.role))?.agentId ??
      readyAgents[0]!.agentId
  const startTask = (
    role: 'direct' | 'orchestrator',
    agentId: string,
    brain?: 'api' | 'web' | 'local',
  ): void => {
    workspaceContextJournal.record({
      type: 'task-started',
      source: 'workspace',
      role,
      platformId,
      agentId,
      taskId: workspaceTaskId,
      text: normalizedPrompt,
      ...(brain ? { orchestratorBrain: brain } : {}),
    }, journalGeneration)
    emit({ type: 'task-started', agentId, taskId: workspaceTaskId })
  }
  const finishTask = (
    status: 'complete' | 'partial' | 'failed',
    agentId: string,
    error?: string,
  ): void => {
    workspaceContextJournal.record({
      type: 'task-finished',
      source: 'workspace',
      role: 'system',
      platformId,
      agentId,
      taskId: workspaceTaskId,
      success: status === 'complete',
      taskStatus: status,
      ...(error ? { text: error } : {}),
    }, journalGeneration)
    emit({
      type: 'task-finished',
      agentId,
      taskId: workspaceTaskId,
      status,
      ...(error ? { error } : {}),
    })
  }
  const publishLaunchProposal = (
    response: string,
    agentId: string,
  ): string => {
    const openIndex = response.indexOf(LAUNCH_PROPOSAL_OPEN)
    const closeIndex = response.indexOf(LAUNCH_PROPOSAL_CLOSE)
    if (openIndex < 0 || closeIndex < openIndex ||
      response.indexOf(LAUNCH_PROPOSAL_OPEN, openIndex + LAUNCH_PROPOSAL_OPEN.length) >= 0 ||
      response.indexOf(LAUNCH_PROPOSAL_CLOSE, closeIndex + LAUNCH_PROPOSAL_CLOSE.length) >= 0) {
      return response
    }
    const payload = response
      .slice(openIndex + LAUNCH_PROPOSAL_OPEN.length, closeIndex)
      .trim()
    const responseWithoutMarker =
      `${response.slice(0, openIndex)}${response.slice(closeIndex + LAUNCH_PROPOSAL_CLOSE.length)}`.trim()
    const invalidProposalNotice =
      'No se preparó la propuesta de workers porque el bloque era inválido; no se inició nada.'
    let parsed: unknown
    try {
      parsed = JSON.parse(payload)
    } catch {
      return `${responseWithoutMarker}${responseWithoutMarker ? '\n\n' : ''}${invalidProposalNotice}`
    }
    if (typeof parsed !== 'object' || parsed === null || !('count' in parsed) ||
      typeof parsed.count !== 'number' || !Number.isInteger(parsed.count) ||
      parsed.count < 1 || parsed.count > 20) {
      return `${responseWithoutMarker}${responseWithoutMarker ? '\n\n' : ''}${invalidProposalNotice}`
    }
    emit({
      type: 'launch-proposal',
      agentId,
      proposal: { platformId, count: parsed.count },
    })
    return responseWithoutMarker
  }
  const sendTrackedPrompt = async (
    message: string,
    targetPlatformId: string,
    agentId: string,
    dependencyIds?: string[],
    options?: { collaborationCapability?: string },
  ): Promise<string> => {
    const promptWithContext = message.length + contextInstruction.length <= MAX_AGENT_TASK_LENGTH
      ? `${message}${contextInstruction}`
      : message
    workspaceContextJournal.record({
      type: 'agent-task',
      source: 'web-relay',
      role: 'user',
      platformId: targetPlatformId,
      agentId,
      taskId: workspaceTaskId,
      ...(dependencyIds?.length ? { dependencyIds } : {}),
      text: promptWithContext,
    }, journalGeneration)
    try {
      const response = await sendPrompt(promptWithContext, targetPlatformId, agentId, options)
      workspaceContextJournal.record({
        type: 'agent-message',
        source: 'web-relay',
        role: 'assistant',
        platformId: targetPlatformId,
        agentId,
        taskId: workspaceTaskId,
        text: response,
      }, journalGeneration)
      return response
    } catch (error) {
      const uncertain = isWebPromptDeliveryUnconfirmedError(error)
      workspaceContextJournal.record({
        type: uncertain ? 'agent-uncertain' : 'agent-error',
        source: 'web-relay',
        role: 'system',
        platformId: targetPlatformId,
        agentId,
        taskId: workspaceTaskId,
        text: error instanceof Error ? error.message : String(error),
        success: false,
      }, journalGeneration)
      throw error
    }

  }

  if (directAgentId) {
    const target = readyAgents.find(agent => agent.agentId === directAgentId)
    if (!target) {
      throw new Error(`El Relay seleccionado (${directAgentId}) no está listo o no pertenece al pool Web Relay de ${platformId}.`)
    }
    startTask('direct', target.agentId)
    emit({ type: 'agent-ready', agentId: target.agentId, role: isWebCoordinatorRole(target.role) ? 'coordinador' : 'worker' })
    try {
      const response = await sendTrackedPrompt(normalizedPrompt, target.platformId, target.agentId)
      emit({ type: 'direct-response', agentId: target.agentId, response })
      finishTask('complete', target.agentId)
      return {
        dispatchMode: 'direct',
        coordinatorId: target.agentId,
        directAgentId: target.agentId,
        directResponse: response,
        workerResponses: [],
      }
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      finishTask(isWebPromptDeliveryUnconfirmedError(error) ? 'partial' : 'failed', target.agentId, detail)
      throw error
    }
  }

  const apiBrain = orchestratorBrain === 'api'
  const localBrain = orchestratorBrain === 'local'
  const nonWebBrain = apiBrain || localBrain
  const coordinator = nonWebBrain
    ? undefined
    : coordinatorAgentId
      ? readyAgents.find(agent => agent.agentId === coordinatorAgentId && isWebCoordinatorRole(agent.role))
      : readyAgents.find(agent => agent.role === 'primary') ??
        readyAgents.find(agent => isWebCoordinatorRole(agent.role))
  if (orchestratorBrain === 'web' && coordinatorAgentId && !coordinator) {
    throw new Error(`La instancia coordinadora seleccionada (${coordinatorAgentId}) no está lista o no pertenece al pool Web Relay de ${platformId}.`)
  }
  const workers = coordinator
    ? readyAgents.filter(agent => !isWebCoordinatorRole(agent.role))
    : nonWebBrain
      ? readyAgents.filter(agent => !agent.role?.startsWith('manual-user-'))
      : []
  if (orchestratorBrain === 'web' && (!coordinator || workers.length === 0)) {
    const target = coordinator ?? readyAgents[0]!
    startTask('direct', target.agentId)
    emit({ type: 'agent-ready', agentId: target.agentId, role: isWebCoordinatorRole(target.role) ? 'coordinador' : 'worker' })
    try {
      const isCoordinator = isWebCoordinatorRole(target.role)
      const response = await sendTrackedPrompt(
        isCoordinator ? withLaunchProposalProtocol(normalizedPrompt) : normalizedPrompt,
        target.platformId,
        target.agentId,
      )
      const userResponse = isCoordinator
        ? publishLaunchProposal(response, target.agentId)
        : response
      emit({ type: 'direct-response', agentId: target.agentId, response: userResponse })
      finishTask('complete', target.agentId)
      return {
        dispatchMode: 'direct',
        coordinatorId: target.agentId,
        directAgentId: target.agentId,
        directResponse: userResponse,
        workerResponses: [],
      }
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      finishTask(isWebPromptDeliveryUnconfirmedError(error) ? 'partial' : 'failed', target.agentId, detail)
      throw error
    }
  }
  const activeCoordinatorId = nonWebBrain ? coordinatorId : coordinator!.agentId
  const runCoordinatorPrompt = async (message: string): Promise<string> => {
    if (orchestratorBrain === 'web') {
      const promptWithContext = message.length + contextInstruction.length <= MAX_AGENT_TASK_LENGTH
        ? `${message}${contextInstruction}`
        : message
      const coordinatorPrompt = withLaunchProposalProtocol(promptWithContext)
      workspaceContextJournal.record({
        type: 'agent-task',
        source: 'web-relay',
        role: 'user',
        platformId: coordinator!.platformId,
        agentId: coordinator!.agentId,
        taskId: workspaceTaskId,
        text: coordinatorPrompt,
      }, journalGeneration)
      try {
        const response = await sendPrompt(
          coordinatorPrompt,
          coordinator!.platformId,
          coordinator!.agentId,
          { allowTools: false },
        )
        const userResponse = publishLaunchProposal(response, coordinator!.agentId)
        workspaceContextJournal.record({
          type: 'agent-message',
          source: 'web-relay',
          role: 'assistant',
          platformId: coordinator!.platformId,
          agentId: coordinator!.agentId,
          taskId: workspaceTaskId,
          text: response,
        }, journalGeneration)
        return userResponse
      } catch (error) {
        const uncertain = isWebPromptDeliveryUnconfirmedError(error)
        workspaceContextJournal.record({
          type: uncertain ? 'agent-uncertain' : 'agent-error',
          source: 'web-relay',
          role: 'system',
          platformId: coordinator!.platformId,
          agentId: coordinator!.agentId,
          taskId: workspaceTaskId,
          text: error instanceof Error ? error.message : String(error),
          success: false,
        }, journalGeneration)
        throw error
      }
    }
    const messageWithContext = message.length + contextInstruction.length <= MAX_AGENT_TASK_LENGTH
      ? `${message}${contextInstruction}`
      : message
    const coordinatorPrompt = apiBrain
      ? messageWithContext
      : withLaunchProposalProtocol(messageWithContext)
    const orchestratorPlatformId = localBrain ? 'antigravity' : 'api'
    workspaceContextJournal.record({
      type: 'agent-task',
      source: 'workspace',
      role: 'user',
      platformId: orchestratorPlatformId,
      agentId: activeCoordinatorId,
      taskId: workspaceTaskId,
      text: coordinatorPrompt,
    }, journalGeneration)
    try {
      if (localBrain && !generateCoordinatorResponse) {
        throw new Error('El coordinador local Antigravity no tiene un canal de respuesta configurado.')
      }
      const response = generateCoordinatorResponse
        ? await generateCoordinatorResponse(coordinatorPrompt, proposal => {
          emit({ type: 'launch-proposal', agentId: activeCoordinatorId, proposal })
        })
        : await generateApiOrchestratorResponse(coordinatorPrompt, apiOrchestratorModel, process.cwd(), {
          platformId,
          onLaunchProposal: proposal => {
            emit({ type: 'launch-proposal', agentId: activeCoordinatorId, proposal })
          },
        })
      const userResponse = apiBrain ? response : publishLaunchProposal(response, activeCoordinatorId)
      workspaceContextJournal.record({
        type: 'agent-message',
        source: 'workspace',
        role: 'assistant',
        platformId: orchestratorPlatformId,
        agentId: activeCoordinatorId,
        taskId: workspaceTaskId,
        text: response,
      }, journalGeneration)
      return userResponse
    } catch (error) {
      const uncertain = isWebPromptDeliveryUnconfirmedError(error)
      workspaceContextJournal.record({
        type: uncertain ? 'agent-uncertain' : 'agent-error',
        source: 'workspace',
        role: 'system',
        platformId: orchestratorPlatformId,
        agentId: activeCoordinatorId,
        taskId: workspaceTaskId,
        text: error instanceof Error ? error.message : String(error),
        success: false,
      }, journalGeneration)
      throw error
    }
  }
  if (nonWebBrain && workers.length === 0) {
    const agentId = localBrain ? coordinatorId : API_ORCHESTRATOR_AGENT_ID
    startTask('direct', agentId)
    emit({ type: 'agent-ready', agentId, role: 'coordinador' })
    try {
      const response = await runCoordinatorPrompt(normalizedPrompt)
      emit({ type: 'direct-response', agentId, response })
      finishTask('complete', agentId)
      return {
        dispatchMode: 'direct',
        coordinatorId: agentId,
        directAgentId: agentId,
        directResponse: response,
        workerResponses: [],
      }
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      finishTask(isWebPromptDeliveryUnconfirmedError(error) ? 'partial' : 'failed', agentId, detail)
      throw error
    }
  }
  startTask('orchestrator', activeCoordinatorId, orchestratorBrain)
  emit({ type: 'agent-ready', agentId: activeCoordinatorId, role: 'coordinador' })
  for (const worker of workers) {
    emit({ type: 'agent-ready', agentId: worker.agentId, role: 'worker' })
  }
  const result: WebRelayCoordinatorResult = {
    dispatchMode: 'coordinated',
    coordinatorId: activeCoordinatorId,
    workerResponses: [],
  }

  emit({ type: 'planning-started', agentId: activeCoordinatorId })
  const toolAccessGuidance = apiBrain
    ? 'No puedes inspeccionar el estado runtime ni iniciar procesos. Si concluyes que hacen falta workers nuevos, ' +
      'solo prepara una propuesta con propose_worker_launch; el usuario debe confirmarla.'
    : 'No tienes acceso a herramientas ni puedes inspeccionar el estado runtime. Si concluyes que hacen falta workers ' +
      'nuevos, usa únicamente el bloque de propuesta indicado y no afirmes que iniciaste procesos.'
  const planningPrompt =
    'Actúas como coordinador de un equipo Web Relay. Divide la tarea en encargos mínimos y complementarios, uno por ' +
    'cada worker disponible. No envíes la petición completa ni conversaciones previas a cada worker. Devuelve únicamente ' +
    'JSON válido con esta forma: {"tasks":[{"agentId":"ID_EXACTO","objective":"objetivo específico","instructions":"pasos concretos","expectedResult":"forma verificable de la entrega","constraints":["límite aplicable"],"references":["fragmento exacto de referencia incluido por el usuario"],"dependsOn":[]}]}. ' +
    'Incluye en cada encargo solo los requisitos originales necesarios para ese worker. Las referencias deben ser ' +
    'fragmentos literales presentes en la petición del usuario (por ejemplo, una ruta o URL); no inventes rutas, archivos, ' +
    'conversaciones ni IDs de conversación. Si no hay referencias explícitas, usa una lista vacía. Los límites deben ' +
    'preservar las restricciones relevantes del usuario, no agregar permisos. ' +
    'dependsOn es opcional; si lo omites o usas una lista vacía, la tarea puede ejecutarse en paralelo. Añade ahí ' +
    'los IDs exactos de workers cuyas respuestas sean requisitos reales para iniciar esa tarea; no declares dependencias ' +
    'por simple relación temática. El sistema ejecuta como máximo tres workers simultáneamente y pasa las respuestas ' +
    'necesarias solo a cada tarea dependiente. No inventes IDs; usa cada worker una sola vez y no te asignes trabajo. ' +
    'No resumas ni reinterpretes la petición de forma que amplíe su alcance. En esta fase solo debes proponer un plan; ' +
    'no inicies procesos. Solo puedes preparar una propuesta de workers por el canal indicado arriba; ' +
    'el usuario conserva la decisión de lanzarlos.\n\n' +
    `TAREA DEL USUARIO:\n${normalizedPrompt}\n\n` +
    `WORKERS DISPONIBLES:\n${workers.map(worker => `${worker.agentId} (rol ${worker.role ?? 'worker'})`).join('\n')}\n\n` +
    toolAccessGuidance
  let planningResponse: string
  let plan: CoordinatorPlan
  try {
    planningResponse = await runCoordinatorPrompt(planningPrompt)
    result.planningResponse = planningResponse
    emit({ type: 'plan-ready', agentId: activeCoordinatorId, response: planningResponse })
    plan = parseCoordinatorPlan(
      planningResponse,
      workers.map(worker => worker.agentId),
      normalizedPrompt,
    )
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    const uncertain = isWebPromptDeliveryUnconfirmedError(error)
    if (!uncertain) {
      workspaceContextJournal.record({
        type: 'agent-error',
        source: 'workspace',
        role: 'system',
        platformId: apiBrain ? 'api' : coordinator!.platformId,
        agentId: activeCoordinatorId,
        taskId: workspaceTaskId,
        text: detail,
        success: false,
      }, journalGeneration)
    }
    if (uncertain) {
      emit({ type: 'coordinator-uncertain', agentId: activeCoordinatorId, stage: 'planning', error: detail })
      finishTask('partial', activeCoordinatorId, detail)
    } else {
      finishTask('failed', activeCoordinatorId, detail)
    }
    throw error
  }

  const taskStates = new Map(plan.tasks.map(task => [task.agentId, 'pending' as
    'pending' | 'running' | 'complete' | 'failed' | 'blocked' | 'uncertain']))
  const workerOutcomes = new Map<string, WebRelayAgentResponse>()
  const inFlight = new Map<string, Promise<void>>()
  const pendingTasks = new Set(plan.tasks.map(task => task.agentId))
  const blockTask = (task: CoordinatorPlan['tasks'][number], dependencies: string[], reason: string): void => {
    pendingTasks.delete(task.agentId)
    taskStates.set(task.agentId, 'blocked')
    workerOutcomes.set(task.agentId, {
      agentId: task.agentId,
      task: task.objective,
      dependsOn: task.dependsOn,
      blocked: true,
      error: reason,
    })
    workspaceContextJournal.record({
      type: 'agent-blocked',
      source: 'web-relay',
      role: 'system',
      platformId: workers.find(agent => agent.agentId === task.agentId)!.platformId,
      agentId: task.agentId,
      taskId: workspaceTaskId,
      dependencyIds: dependencies,
      text: reason,
      success: false,
    }, journalGeneration)
    emit({
      type: 'worker-blocked',
      agentId: task.agentId,
      dependencies,
      reason,
    })
  }

  while (pendingTasks.size > 0 || inFlight.size > 0) {
    for (const task of plan.tasks) {
      if (!pendingTasks.has(task.agentId)) continue
      const failedDependencies = task.dependsOn.filter(dependency => {
        const state = taskStates.get(dependency)
        return state === 'failed' || state === 'blocked' || state === 'uncertain'
      })
      if (failedDependencies.length === 0) continue

      const uncertainDependencies = failedDependencies.filter(dependency => taskStates.get(dependency) === 'uncertain')
      const reason = uncertainDependencies.length
        ? `No se ejecutó porque no se confirmó el resultado de estas dependencias: ${uncertainDependencies.join(', ')}. Inspecciona su conversación antes de decidir si la tarea puede continuar.`
        : `No se ejecutó porque sus dependencias no se completaron correctamente: ${failedDependencies.join(', ')}.`
      blockTask(task, failedDependencies, reason)
    }

    const runnableTasks = plan.tasks.filter(task =>
      pendingTasks.has(task.agentId) &&
      task.dependsOn.every(dependency => taskStates.get(dependency) === 'complete'),
    )
    for (const task of runnableTasks) {
      if (inFlight.size >= MAX_CONCURRENT_WORKERS) break
      const dependencyContext = task.dependsOn.map(dependency => {
        const outcome = workerOutcomes.get(dependency)!
        return `--- ${dependency} ---\n${outcome.response ?? ''}`
      }).join('\n\n')
      const dependencyCanvasEntries = collaborationStore.getTaskEntries(workspaceTaskId)
        .filter(entry => 'workerId' in entry && task.dependsOn.includes(entry.workerId))
        .map(entry => {
          if (entry.type === 'finding') {
            return {
              type: entry.type,
              workerId: entry.workerId,
              topic: entry.topic,
              finding: entry.finding,
              confidence: entry.confidence,
            }
          }
          if (entry.type === 'issue') {
            return {
              type: entry.type,
              workerId: entry.workerId,
              description: entry.description,
              severity: entry.severity,
            }
          }
          return null
        })
        .filter((entry): entry is NonNullable<typeof entry> => entry !== null)
      const dependencyCanvasContext = dependencyCanvasEntries.length > 0
        ? `HALLAZGOS DEL LIENZO DE TUS DEPENDENCIAS:\n${JSON.stringify(dependencyCanvasEntries)}`
        : ''
      const workerPromptBase = [
        'ASIGNACIÓN PARA ESTA INSTANCIA',
        `OBJETIVO: ${task.objective}`,
        `INSTRUCCIONES: ${task.prompt}`,
        `RESULTADO ESPERADO: ${task.expectedResult}`,
        `LÍMITES:\n${[
          ...task.constraints,
          'Trabaja solo dentro del objetivo e instrucciones asignados; no amplíes el alcance.',
          'No busques ni leas otras conversaciones o historiales; puedes inspeccionar archivos del proyecto pertinentes al objetivo y no leer secretos.',
          'Separa los hechos observados de las inferencias e indica con honestidad lo que no pudiste verificar.',
        ].map(constraint => `- ${constraint}`).join('\n')}`,
        `REFERENCIAS PROPORCIONADAS POR EL USUARIO:\n${task.references.length
          ? task.references.map(reference => `- ${reference}`).join('\n')
          : '- Ninguna; no se proporcionó una referencia concreta.'}`,
        ...(task.dependsOn.length
          ? [`RESULTADOS DE DEPENDENCIAS COMPLETADAS:\n${dependencyContext}`]
          : []),
        ...(dependencyCanvasContext ? [dependencyCanvasContext] : []),
      ].join('\n\n')
      if (workerPromptBase.length + contextInstruction.length > MAX_AGENT_TASK_LENGTH) {
        blockTask(
          task,
          task.dependsOn,
          `No se ejecutó porque el encargo preparado y su contexto necesario exceden el límite de ${MAX_AGENT_TASK_LENGTH} caracteres; reduce las referencias o el alcance.`,
        )
        continue
      }
      pendingTasks.delete(task.agentId)
      taskStates.set(task.agentId, 'running')
      const worker = workers.find(agent => agent.agentId === task.agentId)!
      const supportsCanvasTools = !worker.agentId.startsWith('master-session:')
      const collaborationCapability = supportsCanvasTools
        ? createWorkerCollaborationCapability({
          workerId: worker.agentId,
          workerPlatform: worker.platformId,
          taskId: workspaceTaskId,
        })
        : undefined
      const workerPrompt = supportsCanvasTools
        ? [
          workerPromptBase,
          'LIENZO COMPARTIDO DE ESTA EJECUCIÓN:',
          'Usa report_finding para registrar hallazgos concretos, request_info para solicitar evidencia que realmente necesitas y flag_issue para obstáculos o contradicciones.',
          'Incluye este worker_token en cada llamada de esas herramientas. El sistema vincula automáticamente la identidad y la tarea; no inventes worker_id, plataforma ni taskId.',
          `worker_token: ${collaborationCapability}`,
          'No consultes ni compartas datos de otras ejecuciones. Los reportes deben contener solo evidencia pertinente a tu asignación.',
        ].join('\n')
        : `${workerPromptBase}\n\nEsta instancia no tiene herramientas MCP del Lienzo; informa tus hallazgos y obstáculos en tu respuesta final.`
      if (workerPrompt.length + contextInstruction.length > MAX_AGENT_TASK_LENGTH) {
        if (collaborationCapability) revokeWorkerCollaborationCapability(collaborationCapability)
        blockTask(
          task,
          task.dependsOn,
          `No se ejecutó porque el encargo y las instrucciones del Lienzo exceden el límite de ${MAX_AGENT_TASK_LENGTH} caracteres; reduce las referencias o el alcance.`,
        )
        continue
      }
      const execution = (async () => {
        try {
          emit({
            type: 'worker-started',
            agentId: task.agentId,
            prompt: workerPrompt,
            ...(task.dependsOn.length ? { dependsOn: task.dependsOn } : {}),
          })
          const response = await sendTrackedPrompt(
            workerPrompt,
            worker.platformId,
            task.agentId,
            task.dependsOn,
            ...(collaborationCapability ? [{ collaborationCapability }] : []),
          )
          taskStates.set(task.agentId, 'complete')
          workerOutcomes.set(task.agentId, {
            agentId: task.agentId,
            task: task.objective,
            ...(task.dependsOn.length ? { dependsOn: task.dependsOn } : {}),
            response,
          })
          emit({ type: 'worker-response', agentId: task.agentId, response })
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error)
          const uncertain = isWebPromptDeliveryUnconfirmedError(error)
          taskStates.set(task.agentId, uncertain ? 'uncertain' : 'failed')
          workerOutcomes.set(task.agentId, {
            agentId: task.agentId,
            task: task.objective,
            ...(task.dependsOn.length ? { dependsOn: task.dependsOn } : {}),
            ...(uncertain ? { uncertain: true } : {}),
            error: detail,
          })
          if (uncertain) {
            emit({ type: 'worker-uncertain', agentId: task.agentId, error: detail })
          } else {
            emit({ type: 'worker-error', agentId: task.agentId, error: detail })
          }
        } finally {
          if (collaborationCapability) revokeWorkerCollaborationCapability(collaborationCapability)
        }
      })()
      inFlight.set(task.agentId, execution)
    }

    if (inFlight.size === 0) {
      if (pendingTasks.size > 0) {
        throw new Error('El plan del orquestador no puede avanzar; hay dependencias sin resolver.')
      }
      break
    }
    const completedAgentId = await Promise.race(
      [...inFlight].map(async ([agentId, execution]) => {
        await execution
        return agentId
      }),
    )
    inFlight.delete(completedAgentId)
  }
  result.workerResponses = plan.tasks.map(task => workerOutcomes.get(task.agentId)!)

  emit({ type: 'review-started', agentId: activeCoordinatorId })
  const reviewCanvasEntries = collaborationStore.getTaskEntries(workspaceTaskId).map(entry => {
    if (entry.type === 'finding') {
      return {
        type: entry.type,
        workerId: entry.workerId,
        topic: entry.topic,
        finding: entry.finding,
        confidence: entry.confidence,
      }
    }
    if (entry.type === 'request') {
      return {
        type: entry.type,
        workerId: entry.workerId,
        need: entry.need,
        reason: entry.reason,
        status: entry.status,
        ...(entry.fulfilledWith ? { fulfilledWith: entry.fulfilledWith } : {}),
      }
    }
    if (entry.type === 'issue') {
      return {
        type: entry.type,
        workerId: entry.workerId,
        description: entry.description,
        severity: entry.severity,
        status: entry.status,
      }
    }
    return null
  }).filter((entry): entry is NonNullable<typeof entry> => entry !== null)
  const reviewCanvasJson = JSON.stringify(reviewCanvasEntries)
  const reviewCanvasContext = reviewCanvasJson.length > 12_000
    ? `${reviewCanvasJson.slice(0, 12_000)}\n[Contenido del Lienzo limitado; revisa solo la evidencia visible.]`
    : reviewCanvasJson
  const reviewPrompt =
    'Supervisa el avance de tu equipo y entrega recomendaciones al usuario; no ejecutes acciones ni intentes usar ' +
    'herramientas. Iniciar, detener, reasignar o repetir tareas requiere una decisión explícita del usuario. ' +
    'Si la entrega de un worker quedó sin confirmar, no la describas como éxito o fallo confirmado y no recomiendes ' +
    'reenviar hasta inspeccionar el estado y la conversación de esa instancia. Distingue hechos de ' +
    'incertidumbres, señala discrepancias y no afirmes que una tarea fallida se completó. Conserva las respuestas ' +
    'originales de los workers como fuente; tu respuesta debe ser seguimiento, no una síntesis que las sustituya. ' +
    'No tienes acceso a herramientas ni puedes verificar el estado runtime; distingue hechos reportados de inferencias.\n\n' +
    `TAREA ORIGINAL:\n${normalizedPrompt}\n\n` +
    `PLAN QUE PROPUSISTE:\n${planningResponse}\n\n` +
    `RESULTADOS DE LOS WORKERS:\n${result.workerResponses.map(item =>
      `--- ${item.agentId} ---\nTarea: ${item.task}\n` +
      (item.dependsOn?.length ? `Dependía de: ${item.dependsOn.join(', ')}\n` : '') +
      (item.blocked ? 'Estado: No ejecutada.\n' : '') +
      (item.uncertain ? 'Estado: Entrega sin confirmar; no repetir automáticamente.\n' : '') +
      (item.response !== undefined ? `Respuesta:\n${item.response}` : `Error:\n${item.error}`),
    ).join('\n\n')}\n\n` +
    `EVIDENCIA Y SOLICITUDES DEL LIENZO PARA ESTA EJECUCIÓN (no mezclar con otras tareas):\n${reviewCanvasContext}`

  try {
    result.reviewResponse = await runCoordinatorPrompt(reviewPrompt)
    emit({
      type: 'review-response',
      agentId: activeCoordinatorId,
      response: result.reviewResponse,
    })
  } catch (error) {
    result.reviewError = error instanceof Error ? error.message : String(error)
    if (isWebPromptDeliveryUnconfirmedError(error)) {
      emit({
        type: 'coordinator-uncertain',
        agentId: activeCoordinatorId,
        stage: 'review',
        error: result.reviewError,
      })
    } else {
      emit({ type: 'review-error', agentId: activeCoordinatorId, error: result.reviewError })
    }
  }

  const failedWorkers = result.workerResponses.filter(item =>
    item.error !== undefined && !item.blocked && !item.uncertain,
  ).length
  const blockedWorkers = result.workerResponses.filter(item => item.blocked).length
  const uncertainWorkers = result.workerResponses.filter(item => item.uncertain).length
  const incompleteWorkers = failedWorkers + blockedWorkers + uncertainWorkers
  finishTask(
    incompleteWorkers || result.reviewError ? 'partial' : 'complete',
    activeCoordinatorId,
    incompleteWorkers || result.reviewError
      ? [
        failedWorkers ? `${failedWorkers} ${failedWorkers === 1 ? 'worker falló' : 'workers fallaron'}` : '',
        blockedWorkers
          ? `${blockedWorkers} ${blockedWorkers === 1 ? 'tarea quedó bloqueada' : 'tareas quedaron bloqueadas'} por dependencias`
          : '',
        uncertainWorkers
          ? `${uncertainWorkers} ${uncertainWorkers === 1 ? 'entrega quedó sin confirmar' : 'entregas quedaron sin confirmar'}; no las repitas sin inspeccionar la conversación`
          : '',
        result.reviewError ? 'Falló la revisión' : '',
      ].filter(Boolean).join('; ')
      : undefined,
  )
  return result
}
