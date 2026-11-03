import type { AgentState } from './orchestration/types.js'

export interface RequestedRelay {
  agentId: string
  sessionMode: AgentState['sessionMode']
}

export interface RelayLaunchCoordinationOptions {
  purpose: 'agent' | 'user'
  orchestratorBrain: 'api' | 'web' | 'local'
  coordinateTasks?: boolean
  launchCoordinator?: boolean
}

export interface RelayLaunchCoordination {
  coordinateTasks: boolean
  launchCoordinator: boolean
}

export const APPROX_PROCESS_MEMORY_BYTES = 1536 * 1024 * 1024
export const MIN_FREE_MEMORY_RESERVE_BYTES = 1024 * 1024 * 1024

export interface LaunchMemoryAssessment {
  instanceCount: number
  estimatedBytes: number
  requiredFreeBytes: number
  lowMemory: boolean
}

export function assessLaunchMemory(freeBytes: number, instanceCount: number): LaunchMemoryAssessment {
  if (!Number.isSafeInteger(freeBytes) || freeBytes < 0) {
    throw new Error('Available memory must be a non-negative safe integer.')
  }
  if (!Number.isSafeInteger(instanceCount) || instanceCount < 0) {
    throw new Error('Launch instance count must be a non-negative safe integer.')
  }
  const estimatedBytes = instanceCount * APPROX_PROCESS_MEMORY_BYTES
  const requiredFreeBytes = MIN_FREE_MEMORY_RESERVE_BYTES + estimatedBytes
  return {
    instanceCount,
    estimatedBytes,
    requiredFreeBytes,
    lowMemory: instanceCount > 0 && freeBytes < requiredFreeBytes,
  }
}

export function isWebCoordinatorRole(role: string | undefined): boolean {
  return role === 'primary' || /^orchestrator-\d+$/.test(role ?? '')
}

export function hasRequiredLaunchRoles(
  agents: AgentState[],
  launchCoordinator: boolean,
  requireWorker = true,
): boolean {
  return !launchCoordinator || (
    agents.some(agent => isWebCoordinatorRole(agent.role)) &&
    (!requireWorker || agents.some(agent => agent.role?.startsWith('worker-') === true))
  )
}

export function resolveRelayLaunchCoordination(
  options: RelayLaunchCoordinationOptions,
): RelayLaunchCoordination {
  const { purpose, orchestratorBrain } = options
  if (purpose === 'user') {
    if (options.coordinateTasks === true || options.launchCoordinator === true) {
      throw new Error('User mode is for manual conversations and does not launch an orchestrator.')
    }
    return { coordinateTasks: false, launchCoordinator: false }
  }

  if (orchestratorBrain === 'web' && options.launchCoordinator === false) {
    throw new Error('The Web orchestrator requires a dedicated Relay coordinator.')
  }
  if (orchestratorBrain !== 'web' && options.launchCoordinator === true) {
    throw new Error('API and local orchestrators do not reserve a Relay; all launched instances are workers.')
  }
  const coordinateTasks = options.coordinateTasks ?? (
    orchestratorBrain !== 'web' || options.launchCoordinator !== false
  )
  if (!coordinateTasks) {
    throw new Error('Agent mode always requires an orchestrator. Choose the API brain or launch a dedicated Web coordinator.')
  }
  return {
    coordinateTasks,
    launchCoordinator: orchestratorBrain === 'web',
  }
}

export function isWorkspacePoolRelay(agent: AgentState): boolean {
  return !agent.role?.startsWith('manual-user-') &&
    !agent.role?.startsWith('sentinel-guest-') &&
    !agent.agentId.startsWith('sentinel-')
}

export function selectStartupReadyRelays(
  states: AgentState[],
  requestedRelays: RequestedRelay[],
): AgentState[] {
  const requestedById = new Map(requestedRelays.map(relay => [relay.agentId, relay]))
  return states.filter(state =>
    state.status === 'ready' &&
    Boolean(state.debugPort) &&
    state.sessionMode === requestedById.get(state.agentId)?.sessionMode,
  )
}

export function selectConfiguredReadyRelays(
  states: AgentState[],
  configuredAgentIds: string[],
): AgentState[] {
  const configuredIds = new Set(configuredAgentIds)
  return states.filter(state =>
    state.status === 'ready' &&
    isWorkspacePoolRelay(state) &&
    configuredIds.has(state.agentId),
  )
}

export function getMinimumRelayCount(
  purpose: 'agent' | 'user',
  launchCoordinator = true,
  requireWorker = true,
): number {
  if (purpose === 'user') return 1
  if (launchCoordinator) return requireWorker ? 2 : 1
  return requireWorker ? 1 : 0
}
