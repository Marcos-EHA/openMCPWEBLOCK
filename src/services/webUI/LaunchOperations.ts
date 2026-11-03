import { mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { LaunchRequest } from './WebUIServer.js'

export type LaunchOperationStatus = 'running' | 'succeeded' | 'failed' | 'unknown' | 'reconciled'
export class UnknownLaunchOutcomeError extends Error {
  readonly outcome = 'unknown'
}

export function isUnknownLaunchOutcomeError(error: unknown): error is UnknownLaunchOutcomeError {
  return error instanceof UnknownLaunchOutcomeError
}
export interface LaunchOperation {
  id: string
  status: LaunchOperationStatus
  createdAt: number
  target: NonNullable<LaunchRequest['target']>
  platformId: string
  purpose?: LaunchRequest['purpose']
  orchestratorBrain?: LaunchRequest['orchestratorBrain']
  launchCoordinator?: LaunchRequest['launchCoordinator']
  masterSessionSourceIds?: string[]
  finishedAt?: number
  error?: string
  persistenceError?: string
}
interface StoredLaunchOperation extends LaunchOperation { request: LaunchRequest }
const VALID_ID = /^[a-zA-Z0-9_-]{16,80}$/
const MAX_OPERATIONS = 2000

function isLegacyUnconfirmedStartupFailure(operation: StoredLaunchOperation): boolean {
  return operation.status === 'failed' &&
    operation.error?.includes('WebPromptDeliveryUnconfirmedError:') === true &&
    operation.error.includes('Delivery is unconfirmed')
}

function describeUnconfirmedStartup(operation: StoredLaunchOperation): string {
  const originalDetail = operation.error?.match(/WebPromptDeliveryUnconfirmedError:\s*(.+?)(?:\r?\n|$)/)?.[1]
  return [
    'ACK de inicio no confirmado; este lanzamiento antiguo se había clasificado incorrectamente como fallo de preparación de SuperAssistant.',
    originalDetail,
    'Inspecciona las instancias relacionadas antes de reintentar.',
  ].filter(Boolean).join(' ')
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']'
  if (value && typeof value === 'object') {
    return '{' + Object.entries(value).sort(([a], [b]) => a.localeCompare(b))
      .map(([key, item]) => JSON.stringify(key) + ':' + canonical(item)).join(',') + '}'
  }
  return JSON.stringify(value) ?? 'null'
}

function sameLaunchScope(
  left: Pick<LaunchRequest, 'target' | 'platformId' | 'masterSessionSourceIds'>,
  right: Pick<LaunchRequest, 'target' | 'platformId' | 'masterSessionSourceIds'>,
): boolean {
  const leftTarget = left.target ?? 'relay'
  const rightTarget = right.target ?? 'relay'
  if (leftTarget !== rightTarget) return false
  if (leftTarget === 'master') {
    const leftSources = left.masterSessionSourceIds
    const rightSources = right.masterSessionSourceIds
    if (!leftSources || !rightSources) return true
    return leftSources.some(sourceId => rightSources.includes(sourceId))
  }
  return left.platformId === right.platformId
}

/** Owns launch request identity independently of any HTTP connection. */
export class LaunchOperations {
  private readonly operations = new Map<string, StoredLaunchOperation>()

  constructor(private readonly directory?: string) {
    if (!directory) return
    mkdirSync(directory, { recursive: true })
    for (const file of readdirSync(directory).filter(name => name.endsWith('.json'))) {
      const value = JSON.parse(readFileSync(join(directory, file), 'utf8')) as StoredLaunchOperation
      if (!value || !VALID_ID.test(value.id) || file !== value.id + '.json' ||
        !value.request || typeof value.request.platformId !== 'string' ||
        !Number.isFinite(value.createdAt) ||
        !['running', 'succeeded', 'failed', 'unknown', 'reconciled'].includes(value.status)) {
        throw new Error('Invalid saved launch operation: ' + file)
      }
      if (value.status === 'running') {
        value.status = 'unknown'
        value.error = 'Workspace restarted before the launch outcome was confirmed. Inspect existing instances before launching again.'
        this.persist(value)
      } else if (isLegacyUnconfirmedStartupFailure(value)) {
        value.status = 'unknown'
        value.error = describeUnconfirmedStartup(value)
        this.persist(value)
      }
      this.operations.set(value.id, value)
    }
  }

  private persist(operation: StoredLaunchOperation): void {
    if (!this.directory) return
    const destination = join(this.directory, operation.id + '.json')
    const temporary = destination + '.' + randomUUID() + '.tmp'
    try {
      writeFileSync(temporary, JSON.stringify(operation), { encoding: 'utf8', flag: 'wx' })
      renameSync(temporary, destination)
    } finally {
      try { unlinkSync(temporary) } catch { /* Renamed successfully, or no temporary file was created. */ }
    }
  }

  get(id: string): LaunchOperation | undefined {
    const operation = this.operations.get(id)
    if (!operation) return undefined
    const { request: _request, ...publicOperation } = operation
    return {
      ...publicOperation,
      target: operation.request.target ?? 'relay',
      platformId: operation.request.platformId,
      purpose: operation.request.purpose,
      orchestratorBrain: operation.request.orchestratorBrain,
      launchCoordinator: operation.request.launchCoordinator,
      ...(operation.request.target === 'master' && operation.request.masterSessionSourceIds
        ? { masterSessionSourceIds: [...operation.request.masterSessionSourceIds] }
        : {}),
    }
  }

  list(): LaunchOperation[] {
    return [...this.operations.values()].sort((a, b) => b.createdAt - a.createdAt)
      .map(operation => this.get(operation.id)!)
  }

  reconcileUnknown(id: string): LaunchOperation {
    const operation = this.operations.get(id)
    if (!operation) throw new Error('Launch operation not found.')
    if (operation.status !== 'unknown') {
      throw new Error('Only an unknown launch outcome can be reconciled.')
    }
    const previousStatus = operation.status
    const previousError = operation.error
    const previousFinishedAt = operation.finishedAt
    operation.status = 'reconciled'
    operation.error = 'El bloqueo fue liberado tras revisar este resultado; no confirma si el prompt anterior se procesó.'
    operation.finishedAt = Date.now()
    try {
      this.persist(operation)
    } catch (error) {
      operation.status = previousStatus
      operation.error = previousError
      operation.finishedAt = previousFinishedAt
      throw error
    }
    return this.get(id)!
  }

  start(id: string, request: LaunchRequest, run: (request: LaunchRequest) => Promise<void>): LaunchOperation {
    if (!VALID_ID.test(id)) throw new Error('A valid launch request ID is required.')
    const existing = this.operations.get(id)
    if (existing) {
      if (canonical(existing.request) !== canonical(request)) {
        throw new Error('This launch request ID already belongs to different settings.')
      }
      return this.get(id)!
    }
    if ([...this.operations.values()].some(item =>
      (item.status === 'running' || item.status === 'unknown') &&
      sameLaunchScope(item.request, request),
    )) {
      throw new Error('A launch is running or has an unconfirmed outcome. Inspect that operation before starting another.')
    }
    if (this.operations.size >= MAX_OPERATIONS) {
      throw new Error('Launch history is full. Archive and reconcile it before accepting more launches.')
    }
    const operation: StoredLaunchOperation = {
      id,
      status: 'running',
      createdAt: Date.now(),
      target: request.target ?? 'relay',
      platformId: request.platformId,
      request: structuredClone(request),
    }
    // A failed initial save must prevent every side effect.
    this.persist(operation)
    this.operations.set(id, operation)
    void Promise.resolve().then(async () => {
      try {
        await run(structuredClone(operation.request))
        operation.status = 'succeeded'
      } catch (error) {
        operation.status = isUnknownLaunchOutcomeError(error) ? 'unknown' : 'failed'
        operation.error = error instanceof Error ? error.message : String(error)
      }
      operation.finishedAt = Date.now()
      try {
        this.persist(operation)
      } catch (error) {
        // The on-disk running record will become unknown after restart.
        operation.status = 'unknown'
        operation.persistenceError = error instanceof Error ? error.message : String(error)
        operation.error = 'The final launch outcome could not be saved. Inspect existing instances before retrying.'
      }
    })
    return this.get(id)!
  }
}
