import { randomUUID } from 'crypto'
import { relayBus } from '../webRelay/orchestration/RelayBus.js'
import { prepareSAAgentForWebRelay, verifyWebRelayStartup } from '../webRelay/WebRelayProvider.js'
import { isDebugPortActive } from '../webRelay/ChromeCDP.js'
import { closeMasterSession, SessionBroker } from '../webRelay/session/SessionBroker.js'
import { verifyChatGPTAuth } from '../webRelay/session/ChatGPTAuthVerifier.js'
import { openMasterSessionSource } from '../webRelay/session/MasterSessionController.js'
import { getMasterSessionSource } from '../webRelay/session/MasterSessionRegistry.js'
import {
  closeChromeBeforeProfileCopy,
  listChromeProfileSources,
} from '../webRelay/session/ChromeProfileRegistry.js'
import {
  getMinimumRelayCount,
  hasRequiredLaunchRoles,
  isWebCoordinatorRole,
  selectStartupReadyRelays,
} from '../webRelay/launchPolicy.js'
import type { AgentState } from '../webRelay/orchestration/types.js'
import { sharedActivityJournal } from '../observability/SharedActivityJournal.js'
import { workspaceInstanceLaunchHistoryStore } from './WorkspaceInstanceLaunchHistoryStore.js'
import { isWebPromptDeliveryUnconfirmedError } from '../webRelay/WebPromptDelivery.js'

interface LaunchOpts {
  platformId: string
  purpose: 'agent' | 'user'
  launchCoordinator?: boolean
  coordinatorCount?: number
  count: number
  sessionModes: string[]
  masterSessionSourceIds?: Array<string | undefined>
  chromeProfileDirectories?: Array<string | undefined>
  allowChromeProfileCopy?: boolean
  workerRoleOffset?: number
  rolePrefix?: string
  onProgress?: (msg: string) => void
}

interface LaunchResult {
  success: boolean
  readyAgents: AgentState[]
  unconfirmedAgents?: AgentState[]
  failures: string[]
  error?: string
  unknown?: boolean
}

const MAX_BATCH = 3

export async function launchWebRelayAgents(opts: LaunchOpts): Promise<LaunchResult> {
  const {
    platformId,
    purpose,
    count,
    sessionModes,
    masterSessionSourceIds = [],
    chromeProfileDirectories = [],
    allowChromeProfileCopy = false,
    onProgress,
  } = opts
  const requestedCoordinatorCount = purpose === 'agent' && opts.launchCoordinator !== false
    ? opts.coordinatorCount ?? 1
    : 0
  const minimumCount = getMinimumRelayCount(
    purpose,
    requestedCoordinatorCount > 0,
    count > requestedCoordinatorCount,
  )
  if (!Number.isInteger(count) || count < minimumCount || count > 20) {
    return {
      success: false,
      readyAgents: [],
      failures: [],
      error: `El lanzamiento requiere entre ${minimumCount} y 20 instancias Relay.`,
    }
  }
  if (!Number.isInteger(requestedCoordinatorCount) || requestedCoordinatorCount < 0 ||
    requestedCoordinatorCount > count) {
    return {
      success: false,
      readyAgents: [],
      failures: [],
      error: 'La cantidad de orquestadores Web no puede superar el total de instancias Relay.',
    }
  }
  if (purpose === 'agent' && opts.launchCoordinator !== false && requestedCoordinatorCount === 0) {
    return {
      success: false,
      readyAgents: [],
      failures: [],
      error: 'El cerebro Web requiere al menos un candidato a orquestador.',
    }
  }
  if (count === 0) return { success: true, readyAgents: [], failures: [] }
  const launchCoordinator = requestedCoordinatorCount > 0
  const failures: string[] = []
  const attempted: string[] = []
  const unconfirmedAgentIds = new Set<string>()
  const unconfirmedAgents: AgentState[] = []
  const openedMasterSources: string[] = []
  const say = (m: string) => { if (onProgress) onProgress(m) }

  const stopViaBus = async (agentId: string) => {
    try { await relayBus.send({ type: 'command', name: 'agent:stop', payload: { agentId } }) } catch { }
  }

  try {
    if (launchCoordinator) {
      const existingCoordinators = (await relayBus.query({
        type: 'query',
        name: 'agent:list',
      })).filter(agent =>
        isWebCoordinatorRole(agent.role) &&
        !['stopped', 'error'].includes(agent.status),
      )
      for (const existingCoordinator of existingCoordinators) {
        if (existingCoordinator.status === 'lost') {
          await relayBus.send({
            type: 'command',
            name: 'agent:stop',
            payload: { agentId: existingCoordinator.agentId },
          })
          say(`Limpiado el registro perdido del orquestador Web ${existingCoordinator.agentId}.`)
          continue
        }
        if (existingCoordinator.status === 'ready' && existingCoordinator.debugPort &&
          existingCoordinator.activeExecutions === 0 && existingCoordinator.unknownExecutions === 0 &&
          !(await isDebugPortActive(existingCoordinator.debugPort))) {
          await relayBus.send({
            type: 'command',
            name: 'agent:stop',
            payload: { agentId: existingCoordinator.agentId },
          })
          say(
            `El orquestador Web registrado (${existingCoordinator.agentId}) no responde en CDP :` +
            `${existingCoordinator.debugPort}; su registro obsoleto se limpió de forma segura.`,
          )
          continue
        }
        throw new Error(
          `Ya existe un pool con orquestador Web registrado (${existingCoordinator.agentId}, ` +
          `estado ${existingCoordinator.status}${existingCoordinator.debugPort
            ? `, CDP :${existingCoordinator.debugPort}`
            : ''}). Detén o retira ese pool antes de lanzar otro.`,
        )
      }
    }

    // Master Session validation
    const authIds = [...new Set(masterSessionSourceIds.filter(Boolean))] as string[]
    for (const sid of authIds) {
      say('Validando Master Session: ' + sid)
      const src = getMasterSessionSource(sid)
      if (src.platformId !== platformId) throw new Error('Master Session ' + src.name + ' no es para ' + platformId)
      let st = await SessionBroker.getInstance().getMasterStatus(sid)
      let openedForTransfer = false
      if (!st.active) {
        say('Abriendo ' + src.name)
        await openMasterSessionSource(sid)
        openedForTransfer = true
        openedMasterSources.push(sid)
        st = await SessionBroker.getInstance().getMasterStatus(sid)
      }
      if (!st.hasValidSession) {
        if (openedForTransfer) openedMasterSources.splice(openedMasterSources.indexOf(sid), 1)
        throw new Error('Master Session ' + src.name + ' no autenticada')
      }
    }
    if (sessionModes.includes('chrome-profile') && !allowChromeProfileCopy) {
      throw new Error('Confirma la copia aislada del perfil local de Chrome antes de lanzar.')
    }
    const availableChromeProfiles = sessionModes.some(mode => mode === 'chrome-profile')
      ? listChromeProfileSources()
      : []
    for (let index = 0; index < count; index++) {
      if (sessionModes[index] !== 'chrome-profile') continue
      const profileId = chromeProfileDirectories[index]
      if (!profileId || !availableChromeProfiles.some(profile => profile.id === profileId)) {
        throw new Error(`Selecciona un perfil local de Chrome válido para la instancia ${index + 1}.`)
      }
    }
    const selectedChromeProfileIds = sessionModes.flatMap((mode, index) => {
      const profileId = chromeProfileDirectories[index]
      return mode === 'chrome-profile' && profileId ? [profileId] : []
    })
    for (const profileId of new Set(selectedChromeProfileIds)) {
      await closeChromeBeforeProfileCopy(profileId)
    }

    // Launch plan
    const workerOffset = Number.isInteger(opts.workerRoleOffset) && (opts.workerRoleOffset ?? 0) > 0
      ? opts.workerRoleOffset!
      : 0
    const workerPrefix = opts.rolePrefix && opts.rolePrefix.startsWith('worker')
      ? opts.rolePrefix
      : 'worker'
    const plan = Array.from({ length: count }, (_, i) => {
      const isCoordinator = i < requestedCoordinatorCount
      const workerIndex = i - requestedCoordinatorCount + workerOffset
      const profileIndex = i
      return {
        agentId: 'web-' + platformId + '-' + purpose + '-' + randomUUID(),
        mode: sessionModes[profileIndex] || 'clean',
        sourceId: masterSessionSourceIds[profileIndex],
        chromeProfileDirectory: chromeProfileDirectories[profileIndex],
        role: purpose === 'user'
          ? 'manual-user-' + (i + 1)
          : isCoordinator
            ? i === 0 ? 'primary' : `orchestrator-${i + 1}`
            : `${workerPrefix}-${workerIndex + 1}`,
      }
    })
    const states: AgentState[] = []
    const prepared: AgentState[] = []
    const coordinatorPlan = launchCoordinator
      ? plan.filter(instance => isWebCoordinatorRole(instance.role))
      : []
    const workerPlan = launchCoordinator
      ? plan.filter(instance => !isWebCoordinatorRole(instance.role))
      : plan
    const batchSize = launchCoordinator || plan.some(instance =>
      instance.mode === 'authenticated' || instance.mode === 'chrome-profile',
    )
      ? 1
      : MAX_BATCH

    const startPlan = async (instances: typeof plan): Promise<void> => {
      for (let index = 0; index < instances.length; index += batchSize) {
        const batch = instances.slice(index, index + batchSize)
        attempted.push(...batch.map(instance => instance.agentId))
        const results = await Promise.allSettled(batch.map(async instance => {
          say('Iniciando ' + instance.role + ': ' + instance.agentId)
          await workspaceInstanceLaunchHistoryStore.append({
            instanceId: instance.agentId,
            status: 'starting',
            detail: `Inicio solicitado · ${instance.role} · ${platformId}`,
          })
          const state = await relayBus.send({
            type: 'command',
            name: 'agent:start',
            payload: {
              agentId: instance.agentId,
              platformId,
              role: instance.role,
              sessionMode: instance.mode as any,
              ...(instance.sourceId ? { masterSessionSourceId: instance.sourceId } : {}),
              ...(instance.chromeProfileDirectory
                ? { chromeProfileDirectory: instance.chromeProfileDirectory }
                : {}),
            },
          }) as AgentState
          say(instance.agentId + ': ' + state.status)
          if (state.status !== 'ready' || !state.debugPort) {
            await workspaceInstanceLaunchHistoryStore.append({
              instanceId: instance.agentId,
              status: 'failed',
              detail: `Inicio detenido en ${state.status}${state.error ? ` · ${state.error}` : ''}`,
            })
          }
          return state
        }))
        for (const [batchIndex, result] of results.entries()) {
          const instance = batch[batchIndex]!
          const roleLabel = isWebCoordinatorRole(instance.role)
            ? `orquestador Web ${instance.role}`
            : instance.role
          if (result.status === 'rejected') {
            failures.push(`${roleLabel} (${instance.agentId}) failed to start: ${String(result.reason)}`)
            await workspaceInstanceLaunchHistoryStore.append({
              instanceId: instance.agentId,
              status: 'failed',
              detail: `No se pudo iniciar · ${String(result.reason)}`,
            })
            continue
          }
          states.push(result.value)
          if (result.value.status !== 'ready' ||
            result.value.sessionMode !== instance.mode ||
            !result.value.debugPort) {
            failures.push(
              `${roleLabel} (${instance.agentId}) did not pass startup gates ` +
              `(status ${result.value.status}, session ${result.value.sessionMode ?? 'unknown'}).` +
              (result.value.error ? ` ${result.value.error}` : ''),
            )
          }
        }
      }
    }

    const selectReady = (instances: typeof plan): AgentState[] => {
      const ids = new Set(instances.map(instance => instance.agentId))
      return selectStartupReadyRelays(
        states.filter(state => ids.has(state.agentId)),
        instances.map(instance => ({ agentId: instance.agentId, sessionMode: instance.mode as any })),
      )
    }

    const stopUnavailable = async (instances: typeof plan, readyAgents: AgentState[]): Promise<void> => {
      const readyIds = new Set(readyAgents.map(agent => agent.agentId))
      for (const instance of instances) {
        if (!readyIds.has(instance.agentId)) await stopViaBus(instance.agentId)
      }
    }

    const prepareAgents = async (agents: AgentState[]): Promise<AgentState[]> => {
      const preparedAgents: AgentState[] = []
      for (const agent of agents) {
        await relayBus.send({
          type: 'command',
          name: 'agent:sa-preparation-status',
          payload: { agentId: agent.agentId, preparing: true },
        })
        if (!agent.debugPort) {
          await workspaceInstanceLaunchHistoryStore.append({
            instanceId: agent.agentId,
            status: 'failed',
            detail: 'La instancia inició sin puerto de depuración.',
          })
          failures.push(
            `${isWebCoordinatorRole(agent.role) ? 'orquestador Web' : agent.role ?? 'Relay'} ` +
            `(${agent.agentId}): sin puerto de depuración`,
          )
          await stopViaBus(agent.agentId)
          continue
        }
        try {
          say('SA en puerto ' + agent.debugPort)
          await workspaceInstanceLaunchHistoryStore.append({
            instanceId: agent.agentId,
            status: 'preparing',
            detail: `Preparando SuperAssistant · puerto ${agent.debugPort}`,
          })
          await prepareSAAgentForWebRelay(agent.debugPort, agent.saExtensionId, platformId)
          if (agent.sessionMode === 'chrome-profile' && platformId === 'chatgpt') {
            const auth = await verifyChatGPTAuth(agent.debugPort, {
              timeoutMs: 3000,
              pollIntervalMs: 500,
            })
            if (auth.status !== 'authenticated') {
              const usageInstruction = purpose === 'user'
                ? 'Inicia sesión en esa ventana Relay antes de usar ChatGPT'
                : 'Inicia sesión en esa ventana Relay antes de enviar tareas'
              failures.push(
                `${agent.role ?? 'Relay'} (${agent.agentId}): ChatGPT requiere inicio de sesión ` +
                `en la ventana Chrome de Relay (${auth.status}: ${auth.reason}). La sesión de Chrome normal ` +
                'y la aplicación ChatGPT no se comparten con esta copia aislada. La instancia quedó abierta; ' +
                `${usageInstruction}, o usa una Master Session persistente.`,
              )
            }
          }
        } catch (error) {
          await workspaceInstanceLaunchHistoryStore.append({
            instanceId: agent.agentId,
            status: 'failed',
            detail: `Falló la preparación de SuperAssistant · ${String(error)}`,
          })
          failures.push(
            `${isWebCoordinatorRole(agent.role) ? 'orquestador Web' : agent.role ?? 'Relay'} ` +
            `(${agent.agentId}, puerto ${agent.debugPort}): falló la preparación de SuperAssistant: ${String(error)}`,
          )
          await stopViaBus(agent.agentId)
          continue
        }
        if (purpose === 'agent') {
          try {
            say(agent.agentId + ': enviando instrucciones iniciales y esperando confirmacion')
            await verifyWebRelayStartup(agent)
            say(agent.agentId + ': instrucciones iniciales confirmadas; herramientas pendientes de validacion operativa')
          } catch (error) {
            const isUnconfirmed = isWebPromptDeliveryUnconfirmedError(error)
            if (isUnconfirmed) {
              unconfirmedAgentIds.add(agent.agentId)
              unconfirmedAgents.push({ ...agent, status: 'startup_verifying' })
            }
            const detail = isUnconfirmed
              ? `ACK de inicio no confirmado; el Relay permanece abierto para inspección y no se reintentará automáticamente: ${String(error)}`
              : `falló la verificación de instrucciones iniciales: ${String(error)}`
            failures.push(
              `${isWebCoordinatorRole(agent.role) ? 'orquestador Web' : agent.role ?? 'Relay'} ` +
              `(${agent.agentId}, puerto ${agent.debugPort}): ${detail}`,
            )
            await workspaceInstanceLaunchHistoryStore.append({
              instanceId: agent.agentId,
              status: isUnconfirmed ? 'unknown' : 'failed',
              detail: isUnconfirmed
                ? `ACK de inicio no confirmado; Relay conservado para inspección y sin reintento automático · ${String(error)}`
                : `Falló la verificación de instrucciones iniciales · ${String(error)}`,
            })
            if (isUnconfirmed) break
            await stopViaBus(agent.agentId)
            continue
          }
        }
        try {
          preparedAgents.push(await relayBus.send({
            type: 'command',
            name: 'agent:sa-preparation-status',
            payload: { agentId: agent.agentId, preparing: false },
          }) as AgentState)
          await workspaceInstanceLaunchHistoryStore.append({
            instanceId: agent.agentId,
            status: 'ready',
            detail: `Lista · ${agent.role ?? 'Relay'} · puerto ${agent.debugPort}`,
          })
        } catch (error) {
          await workspaceInstanceLaunchHistoryStore.append({
            instanceId: agent.agentId,
            status: 'failed',
            detail: `Falló la preparación · ${String(error)}`,
          })
          failures.push(`${agent.role ?? 'Relay'} (${agent.agentId}): no se pudo confirmar el estado listo: ${String(error)}`)
          await stopViaBus(agent.agentId)
        }
      }
      return preparedAgents
    }

    if (launchCoordinator) {
      await startPlan(coordinatorPlan)
      const readyCoordinators = selectReady(coordinatorPlan)
      await stopUnavailable(coordinatorPlan, readyCoordinators)
      const preparedCoordinators = await prepareAgents(readyCoordinators)
      if (unconfirmedAgentIds.size > 0) {
        throw new Error('El ACK de inicio del orquestador quedó sin confirmar.')
      }
      if (preparedCoordinators.length === 0) {
        throw new Error(
          `0/${coordinatorPlan.length} candidatos a orquestador Web pasaron los gates de inicio y SuperAssistant; ` +
          'el coordinador Web no pasó la preparación de SuperAssistant.',
        )
      }
      prepared.push(...preparedCoordinators)
    }

    await startPlan(workerPlan)
    const readyWorkers = selectReady(workerPlan)
    await stopUnavailable(workerPlan, readyWorkers)
    prepared.push(...await prepareAgents(readyWorkers))
    if (unconfirmedAgentIds.size > 0) {
      throw new Error('El ACK de inicio de un worker quedó sin confirmar.')
    }

    const requiresWorker = workerPlan.length > 0
    const min = getMinimumRelayCount(purpose, launchCoordinator, requiresWorker)
    const hasPreparedCoordinator = !launchCoordinator ||
      prepared.some(agent => isWebCoordinatorRole(agent.role))
    const hasPreparedWorker = !requiresWorker ||
      prepared.some(agent => agent.role?.startsWith('worker-'))
    if (prepared.length < min ||
      !hasRequiredLaunchRoles(prepared, launchCoordinator, requiresWorker)) {
      throw new Error(
        prepared.length + '/' + count + ' preparados (min ' + min + ')' +
        (!hasPreparedCoordinator
          ? '; el coordinador Web no pasó el gate de inicio'
          : !hasPreparedWorker
            ? '; ningún worker pasó la preparación de SuperAssistant'
            : ''),
      )
    }

    say('Listo: ' + prepared.length + ' agentes operativos')
    await closeTemporarilyOpenedMasterSources(openedMasterSources, failures)
    recordLaunchWarnings(platformId, purpose, 'partial', failures)
    return { success: true, readyAgents: prepared, failures }

  } catch (err) {
    for (const id of attempted) {
      if (!unconfirmedAgentIds.has(id)) await stopViaBus(id)
    }
    await closeTemporarilyOpenedMasterSources(openedMasterSources, failures)
    const outcomeUnknown = unconfirmedAgentIds.size > 0
    const errorMessage = outcomeUnknown
      ? 'El ACK de inicio del Relay quedó sin confirmar. La instancia se conservó abierta para inspección; no se enviará otro prompt automáticamente.'
      : String(err)
    recordLaunchWarnings(
      platformId,
      purpose,
      outcomeUnknown ? 'unknown' : 'failed',
      failures,
      errorMessage,
    )
    const detail = failures.length ? `\nDetalles:\n${failures.join('\n')}` : ''
    return {
      success: false,
      readyAgents: [],
      ...(unconfirmedAgents.length > 0 ? { unconfirmedAgents } : {}),
      failures,
      error: `${errorMessage}${detail}`,
      ...(outcomeUnknown ? { unknown: true } : {}),
    }
  }
}

async function closeTemporarilyOpenedMasterSources(
  sourceIds: string[],
  failures: string[],
): Promise<void> {
  for (const sourceId of [...sourceIds].reverse()) {
    try {
      await closeMasterSession(sourceId)
    } catch (error) {
      const source = getMasterSessionSource(sourceId)
      failures.push(
        `No se pudo cerrar la Master Session temporal "${source.name}" (${sourceId}): ` +
        `${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }
  sourceIds.length = 0
}

function recordLaunchWarnings(
  platformId: string,
  purpose: LaunchOpts['purpose'],
  status: 'partial' | 'failed' | 'unknown',
  failures: string[],
  summary?: string,
): void {
  if (failures.length === 0 && !summary) return
  sharedActivityJournal.append({
    source: 'orchestration',
    event: 'relay:launch-warning',
    details: {
      platformId,
      purpose,
      status,
      failureCount: failures.length,
      ...(summary ? { summary } : {}),
    },
  })
  for (const failure of failures) {
    sharedActivityJournal.append({
      source: 'orchestration',
      event: status === 'unknown' ? 'relay:launch-instance-unknown' : 'relay:launch-instance-failure',
      details: { platformId, purpose, failure },
    })
  }
}

const activeAgentRestarts = new Map<string, Promise<AgentState>>()

export function restartWebRelayAgent(
  agent: AgentState,
  onProgress?: (message: string) => void,
): Promise<AgentState> {
  const active = activeAgentRestarts.get(agent.agentId)
  if (active) return active

  const operation = restartWebRelayAgentOnce(agent, onProgress)
  let pending!: Promise<AgentState>
  pending = operation.finally(() => {
    if (activeAgentRestarts.get(agent.agentId) === pending) {
      activeAgentRestarts.delete(agent.agentId)
    }
  })
  activeAgentRestarts.set(agent.agentId, pending)
  return pending
}

async function restartWebRelayAgentOnce(
  agent: AgentState,
  onProgress?: (message: string) => void,
): Promise<AgentState> {
  const say = (message: string) => onProgress?.(message)
  let openedMasterSourceId: string | undefined
  let operationError: unknown
  let restartedAgent: AgentState | undefined

  try {
    await workspaceInstanceLaunchHistoryStore.append({
      instanceId: agent.agentId,
      status: 'restarting',
      detail: `Reinicio solicitado · ${agent.role ?? 'Relay'} · ${agent.platformId}`,
    })
    if (agent.sessionMode === 'authenticated') {
      const sourceId = agent.masterSessionSourceId ?? 'loco-verde'
      const source = getMasterSessionSource(sourceId)
      if (source.platformId !== agent.platformId) {
        throw new Error(
          `Master Session "${source.name}" no es para la plataforma ${agent.platformId}.`,
        )
      }
      let status = await SessionBroker.getInstance().getMasterStatus(sourceId)
      let openedForTransfer = false
      if (!status.active) {
        say(`Abriendo temporalmente Master Session "${source.name}" para transferir la sesión.`)
        await openMasterSessionSource(sourceId)
        openedForTransfer = true
        openedMasterSourceId = sourceId
        status = await SessionBroker.getInstance().getMasterStatus(sourceId)
      }
      if (!status.hasValidSession) {
        if (openedForTransfer) openedMasterSourceId = undefined
        throw new Error(
          `Master Session "${source.name}" no está autenticada. Inicia sesión en su perfil y vuelve a reiniciar.`,
        )
      }
    }

    say(`Reiniciando ${isWebCoordinatorRole(agent.role) ? `orquestador Web ${agent.role}` : agent.role ?? 'Relay'}...`)
    restartedAgent = await relayBus.send({
      type: 'command',
      name: 'agent:restart',
      payload: { agentId: agent.agentId },
    }) as AgentState
    if (restartedAgent.status !== 'ready' || !restartedAgent.debugPort) {
      throw new Error(
        `El Relay quedó en estado ${restartedAgent.status}` +
        (restartedAgent.error ? `: ${restartedAgent.error}` : '.'),
      )
    }

    await relayBus.send({
      type: 'command',
      name: 'agent:sa-preparation-status',
      payload: { agentId: agent.agentId, preparing: true },
    })
    say(`Preparando SuperAssistant en el puerto ${restartedAgent.debugPort}...`)
    await workspaceInstanceLaunchHistoryStore.append({
      instanceId: agent.agentId,
      status: 'preparing',
      detail: `Preparando SuperAssistant · puerto ${restartedAgent.debugPort}`,
    })
    await prepareSAAgentForWebRelay(
      restartedAgent.debugPort,
      restartedAgent.saExtensionId,
      restartedAgent.platformId,
    )
    if (!restartedAgent.role?.startsWith('manual-user-') &&
        !restartedAgent.role?.startsWith('sentinel-guest-') &&
        !restartedAgent.agentId.startsWith('sentinel-')) {
      say(restartedAgent.agentId + ': verificando instrucciones iniciales tras el reinicio')
      await verifyWebRelayStartup(restartedAgent)
      say(restartedAgent.agentId + ': instrucciones iniciales confirmadas')
    }
    restartedAgent = await relayBus.send({
      type: 'command',
      name: 'agent:sa-preparation-status',
      payload: { agentId: agent.agentId, preparing: false },
    }) as AgentState
    await workspaceInstanceLaunchHistoryStore.append({
      instanceId: agent.agentId,
      status: 'ready',
      detail: `Reinicio completo · ${restartedAgent.role ?? 'Relay'} · puerto ${restartedAgent.debugPort}`,
    })
  } catch (error) {
    operationError = error
    await workspaceInstanceLaunchHistoryStore.append({
      instanceId: agent.agentId,
      status: 'failed',
      detail: `Falló el reinicio · ${String(error)}`,
    })
    if (restartedAgent?.status === 'ready' || restartedAgent?.status === 'sa_preparing' || restartedAgent?.status === 'startup_verifying') {
      try {
        await relayBus.send({
          type: 'command',
          name: 'agent:stop',
          payload: { agentId: agent.agentId },
        })
      } catch (stopError) {
        operationError = new Error(
          `${error instanceof Error ? error.message : String(error)}; además, no se pudo detener ` +
          `el Relay incompletamente preparado: ${stopError instanceof Error ? stopError.message : String(stopError)}`,
        )
      }
    }
  }

  if (openedMasterSourceId) {
    try {
      await closeMasterSession(openedMasterSourceId)
    } catch (closeError) {
      const source = getMasterSessionSource(openedMasterSourceId)
      const cleanupMessage =
        `No se pudo cerrar la Master Session temporal "${source.name}" (${openedMasterSourceId}): ` +
        `${closeError instanceof Error ? closeError.message : String(closeError)}`
      operationError = new Error(
        operationError
          ? `${operationError instanceof Error ? operationError.message : String(operationError)}; ${cleanupMessage}`
          : cleanupMessage,
      )
    }
  }

  if (operationError) {
    throw operationError instanceof Error
      ? operationError
      : new Error(String(operationError))
  }
  if (!restartedAgent) throw new Error(`No se recibió estado al reiniciar ${agent.agentId}.`)
  return restartedAgent
}