import { LaptopPairingError, type LaptopMachine, type LaptopPairingStore } from './LaptopPairingStore.js'
import type {
  WorkspaceMessage,
  WorkspaceParticipant,
  WorkspaceParticipantStatus,
  WorkspaceParticipants,
  WorkspaceTask,
} from './WorkspaceParticipants.js'

export class LaptopGatewayError extends Error {
  constructor(readonly status: number, message: string) {
    super(message)
  }
}

const OP_ID = /^[a-zA-Z0-9_-]{16,80}$/
// No ':' allowed so the machine prefix is unambiguous.
const INSTANCE_NAME = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,59}$/
const MAX_RESULT_CHARS = 3900
const MAX_OPERATIONS_PER_LAPTOP = 200
// 'idle' is excluded on purpose: the participant model never expires it, so a laptop that
// vanished while idle would look connected forever. online/busy expire with the heartbeat.
const STATUSES = ['online', 'busy', 'offline']
const MAX_INSTANCES_PER_LAPTOP = 10
// A pending task nobody claimed within this time is failed instead of running when a laptop returns much later.
const PENDING_TASK_TTL_MS = 30 * 60_000

export type LaptopConnectionState = 'paired' | 'connected' | 'offline' | 'revoked'
export interface LaptopOverview {
  machine: LaptopMachine
  connection: LaptopConnectionState
  instances: WorkspaceParticipant[]
  /** Claimed tasks whose instance is offline: the outcome is unknown and is never resent. */
  uncertainTasks: WorkspaceTask[]
}

interface CachedOperation { fingerprint: string; result: unknown }

/**
 * Authorizes paired laptops and scopes them to participants they own.
 * A laptop can only act on ids that start with its own machine id.
 */
export class LaptopGateway {
  // One bounded cache per laptop: a chatty laptop can never evict another laptop's retries.
  private readonly operations = new Map<string, Map<string, CachedOperation>>()

  constructor(
    private readonly store: LaptopPairingStore,
    private readonly participants: WorkspaceParticipants,
  ) {}

  private machine(token: unknown): LaptopMachine {
    const machine = this.store.authenticate(token)
    if (!machine) throw new LaptopGatewayError(401, 'Invalid or revoked laptop token.')
    return machine
  }

  private participantId(machine: LaptopMachine, instanceName: unknown): string {
    if (typeof instanceName !== 'string' || !INSTANCE_NAME.test(instanceName)) {
      throw new LaptopGatewayError(400, 'instanceName must be 1-60 characters: letters, numbers, ".", "_" or "-".')
    }
    return `${machine.id}:${instanceName}`
  }

  private wrap<T>(run: () => T): T {
    try {
      return run()
    } catch (error) {
      if (error instanceof LaptopGatewayError) throw error
      throw new LaptopGatewayError(400, error instanceof Error ? error.message : String(error))
    }
  }

  private remember<T>(machine: LaptopMachine, opId: unknown, fingerprint: string, run: () => T): T {
    if (typeof opId !== 'string' || !OP_ID.test(opId)) {
      throw new LaptopGatewayError(400, 'opId must be 16-80 characters: letters, numbers, "_" or "-".')
    }
    const cache = this.operations.get(machine.id) ?? new Map<string, CachedOperation>()
    const existing = cache.get(opId)
    if (existing) {
      if (existing.fingerprint !== fingerprint) {
        throw new LaptopGatewayError(409, 'This opId already belongs to a different operation.')
      }
      return existing.result as T
    }
    const result = this.wrap(run)
    cache.set(opId, { fingerprint, result })
    if (cache.size > MAX_OPERATIONS_PER_LAPTOP) {
      const oldest = cache.keys().next().value
      if (oldest !== undefined) cache.delete(oldest)
    }
    this.operations.set(machine.id, cache)
    return result
  }

  join(token: unknown, input: {
    instanceName: unknown
    provider?: unknown
    capabilities?: unknown
  }): WorkspaceParticipant {
    const machine = this.machine(token)
    const id = this.participantId(machine, input.instanceName)
    const provider = input.provider === undefined ? 'laptop' : input.provider
    if (typeof provider !== 'string') throw new LaptopGatewayError(400, 'provider must be a string.')
    if (input.capabilities !== undefined &&
      (!Array.isArray(input.capabilities) || input.capabilities.some(item => typeof item !== 'string'))) {
      throw new LaptopGatewayError(400, 'capabilities must be an array of strings.')
    }
    const known = this.participants.listParticipants().filter(item => item.id.startsWith(machine.id + ':'))
    if (!known.some(item => item.id === id) && known.length >= MAX_INSTANCES_PER_LAPTOP) {
      throw new LaptopGatewayError(409, `A laptop can register at most ${MAX_INSTANCES_PER_LAPTOP} instances.`)
    }
    const capabilities = ['remote-laptop', ...((input.capabilities as string[] | undefined) ?? [])]
    return this.wrap(() => this.joinAndRefresh({
      id,
      provider,
      displayName: `${machine.displayName} · ${input.instanceName as string}`.slice(0, 100),
      capabilities,
    }))
  }

  presence(token: unknown, input: {
    instanceName: unknown
    status: unknown
    activity?: unknown
  }): WorkspaceParticipant {
    const machine = this.machine(token)
    const id = this.participantId(machine, input.instanceName)
    if (typeof input.status !== 'string' || !STATUSES.includes(input.status)) {
      throw new LaptopGatewayError(400, 'status must be online, busy, or offline.')
    }
    if (input.activity !== undefined && typeof input.activity !== 'string') {
      throw new LaptopGatewayError(400, 'activity must be a string.')
    }
    return this.wrap(() => this.participants.updatePresence({
      id,
      status: input.status as WorkspaceParticipantStatus,
      activity: input.activity as string | undefined,
    }))
  }

  disconnect(token: unknown, instanceName: unknown): WorkspaceParticipant {
    return this.presence(token, { instanceName, status: 'offline' })
  }

  postMessage(token: unknown, input: { instanceName: unknown; text: unknown }): WorkspaceMessage {
    const machine = this.machine(token)
    const id = this.participantId(machine, input.instanceName)
    if (typeof input.text !== 'string') throw new LaptopGatewayError(400, 'text must be a string.')
    return this.wrap(() => {
      const message = this.participants.postMessage(id, input.text as string)
      this.tryRefreshPresence(id)
      return message
    })
  }

  /**
   * Idempotent: retrying the same opId returns the same tasks and never claims more.
   * Use a new opId for each poll; reuse one only to retry after a network failure.
   * Claiming with nothing pending only refreshes the heartbeat, so an idle laptop is not shown as busy.
   * Pending tasks older than 30 minutes are failed as expired instead of claimed, so a laptop that
   * returns after a long absence never runs stale work; assign the task again if it is still needed.
   */
  claim(token: unknown, input: { opId: unknown; instanceName: unknown }): WorkspaceTask[] {
    const machine = this.machine(token)
    const id = this.participantId(machine, input.instanceName)
    return this.remember(machine, input.opId, `claim:${id}`, () => {
      this.participants.expirePendingTasks(id, PENDING_TASK_TTL_MS)
      const hasPending = this.participants.listTasks(500).some(task =>
        task.participantId === id && task.status === 'pending')
      if (!hasPending) {
        this.refreshPresence(id)
        return [] as WorkspaceTask[]
      }
      return this.participants.claimTasks(id)
    })
  }

  /**
   * Read-only recovery: this laptop's own tasks that were claimed but not finished. Nothing is
   * resent or re-executed; the laptop decides whether to complete them or report an error.
   */
  inProgress(token: unknown, instanceName: unknown): WorkspaceTask[] {
    const machine = this.machine(token)
    const id = this.participantId(machine, instanceName)
    return this.participants.listTasks(500).filter(task =>
      task.participantId === id && task.status === 'claimed')
  }

  /** Heartbeat: online when idle, busy only while a claimed task is in progress. */
  heartbeat(token: unknown, instanceName: unknown): WorkspaceParticipant {
    const machine = this.machine(token)
    const id = this.participantId(machine, instanceName)
    return this.wrap(() => this.refreshPresence(id))
  }

  // The participant model marks an instance online after every message or completion. These
  // helpers restore 'busy' while another claimed task is in progress; a failed refresh never
  // hides a result that is already recorded (the next heartbeat corrects the presence).
  private tryRefreshPresence(id: string): void {
    try {
      this.refreshPresence(id)
    } catch { /* the message or completion is already recorded */ }
  }

  private completeAndRefresh(input: {
    participantId: string
    taskId: string
    response?: string
    error?: string
  }): WorkspaceTask {
    const task = this.participants.completeTask(input)
    this.tryRefreshPresence(input.participantId)
    return task
  }

  // Re-joining must not hide a task that is still claimed: the instance stays busy until it finishes it.
  private joinAndRefresh(input: {
    id: string
    provider: string
    displayName: string
    capabilities: string[]
  }): WorkspaceParticipant {
    this.participants.join(input)
    return this.refreshPresence(input.id)
  }

  private refreshPresence(id: string): WorkspaceParticipant {
    const working = this.participants.listTasks(500).some(task =>
      task.participantId === id && task.status === 'claimed')
    return this.participants.updatePresence({
      id,
      status: working ? 'busy' : 'online',
      activity: working ? 'working on workspace task' : undefined,
    })
  }

  /** Idempotent: retrying the same opId returns the saved result and never completes twice. */
  complete(token: unknown, input: {
    opId: unknown
    instanceName: unknown
    taskId: unknown
    response?: unknown
    error?: unknown
  }): WorkspaceTask {
    const machine = this.machine(token)
    const id = this.participantId(machine, input.instanceName)
    if (typeof input.taskId !== 'string' || !input.taskId.trim() || input.taskId.length > 100) {
      throw new LaptopGatewayError(400, 'taskId is required.')
    }
    for (const field of ['response', 'error'] as const) {
      const value = input[field]
      if (value !== undefined && (typeof value !== 'string' || value.length > MAX_RESULT_CHARS)) {
        throw new LaptopGatewayError(400, `${field} must be a string of at most ${MAX_RESULT_CHARS} characters.`)
      }
    }
    const taskId = input.taskId
    const fingerprint = JSON.stringify(['complete', id, taskId, input.response ?? null, input.error ?? null])
    return this.remember(machine, input.opId, fingerprint, () => this.completeAndRefresh({
      participantId: id,
      taskId,
      response: input.response as string | undefined,
      error: input.error as string | undefined,
    }))
  }

  /**
   * Revokes the token and marks every instance of that laptop offline.
   * If the store cannot save the revocation it still fails closed (the token is
   * already invalid in memory), so the instances go offline before the save
   * error is rethrown for the caller to report.
   */
  revoke(machineId: string): boolean {
    let saveError: unknown
    let revoked: boolean
    try {
      revoked = this.store.revoke(machineId)
    } catch (error) {
      if (!(error instanceof LaptopPairingError) || error.status !== 500) throw error
      revoked = true
      saveError = error
    }
    if (!revoked) return false
    this.operations.delete(machineId)
    for (const participant of this.participants.listParticipants()) {
      if (!participant.id.startsWith(machineId + ':')) continue
      try {
        this.participants.updatePresence({ id: participant.id, status: 'offline', activity: 'laptop revoked' })
      } catch { /* participant disappeared; nothing to update */ }
    }
    if (saveError) throw saveError
    return true
  }

  overview(): LaptopOverview[] {
    const participants = this.participants.listParticipants()
    const tasks = this.participants.listTasks(500)
    return this.store.list().map(machine => {
      const prefix = machine.id + ':'
      const instances = participants.filter(item => item.id.startsWith(prefix))
      const alive = instances.some(item => item.status !== 'offline')
      const connection: LaptopConnectionState = machine.revokedAt
        ? 'revoked'
        : alive ? 'connected' : instances.length > 0 ? 'offline' : 'paired'
      const offlineIds = new Set(instances.filter(item => item.status === 'offline').map(item => item.id))
      return {
        machine,
        connection,
        instances,
        uncertainTasks: tasks.filter(task => task.status === 'claimed' && offlineIds.has(task.participantId)),
      }
    })
  }
}
