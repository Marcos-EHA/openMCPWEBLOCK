import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import {
  WORKSPACE_MCP_CAPABILITIES,
  type WorkspaceMCPCapability,
  type WorkspaceMCPAccess,
} from './WorkspaceMCPAccessStore.js'

const REQUEST_TTL_MS = 5 * 60_000
const MAX_PENDING_REQUESTS = 20
const MAX_RETAINED_REQUESTS = 100
const SAFE_ID = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,99}$/
const SAFE_LABEL = /^[\p{L}\p{N}][\p{L}\p{N} ._()-]{0,59}$/u
const sha256 = (value: string): Buffer => createHash('sha256').update(value).digest()

export interface WorkspaceMCPJoinRequestInput {
  participantId: string
  provider: string
  displayName: string
  capabilities?: string[]
}

interface PendingRequest {
  id: string
  secretHash: Buffer
  participantId: string
  provider: string
  displayName: string
  capabilities: WorkspaceMCPCapability[]
  createdAt: number
  expiresAt: number
  status: 'pending' | 'reviewing' | 'approved' | 'denied'
  denialReason?: 'owner' | 'sentinel' | 'review-failed' | 'already-authorized'
  accessToken?: string
}

export interface PublicWorkspaceMCPJoinRequest {
  id: string
  participantId: string
  provider: string
  displayName: string
  capabilities: WorkspaceMCPCapability[]
  createdAt: number
  expiresAt: number
  status?: 'reviewing'
}

export class WorkspaceMCPJoinRequestStore {
  private readonly requests = new Map<string, PendingRequest>()

  constructor(private readonly now: () => number = Date.now) {}

  private prune(): void {
    const now = this.now()
    for (const [id, request] of this.requests) {
      if (request.expiresAt <= now) this.requests.delete(id)
    }
  }

  create(input: WorkspaceMCPJoinRequestInput): {
    requestId: string
    requestSecret: string
    expiresAt: number
  } {
    this.prune()
    if ([...this.requests.values()].filter(request =>
      request.status === 'pending' || request.status === 'reviewing',
    ).length >= MAX_PENDING_REQUESTS) {
      throw new Error('Workspace already has the maximum number of pending MCP join requests.')
    }
    if (this.requests.size >= MAX_RETAINED_REQUESTS) {
      throw new Error('Workspace has reached the temporary MCP join-request limit; retry after current requests expire.')
    }
    const participantId = input.participantId.trim()
    const provider = input.provider.trim()
    const displayName = input.displayName.trim()
    if (!SAFE_ID.test(participantId) || !SAFE_LABEL.test(provider) || !SAFE_LABEL.test(displayName)) {
      throw new Error('Participant ID, provider, or display name is invalid.')
    }
    const requested = input.capabilities ?? ['workspace.read']
    if (!Array.isArray(requested) || requested.length === 0 ||
      requested.some(value => !(WORKSPACE_MCP_CAPABILITIES as readonly string[]).includes(value))) {
      throw new Error('Request one or more supported Workspace MCP permissions.')
    }
    const requestId = randomUUID()
    const requestSecret = randomBytes(32).toString('base64url')
    const createdAt = this.now()
    const expiresAt = createdAt + REQUEST_TTL_MS
    this.requests.set(requestId, {
      id: requestId,
      secretHash: sha256(requestSecret),
      participantId,
      provider,
      displayName,
      capabilities: [...new Set(requested as WorkspaceMCPCapability[])],
      createdAt,
      expiresAt,
      status: 'pending',
    })
    return { requestId, requestSecret, expiresAt }
  }

  listPending(): PublicWorkspaceMCPJoinRequest[] {
    this.prune()
    return [...this.requests.values()]
      .filter(request => request.status === 'pending' || request.status === 'reviewing')
      .map(({ id, participantId, provider, displayName, capabilities, createdAt, expiresAt, status }) => ({
        id,
        participantId,
        provider,
        displayName,
        capabilities: [...capabilities],
        createdAt,
        expiresAt,
        ...(status === 'reviewing' ? { status } : {}),
      }))
  }

  setReviewing(requestId: string): void {
    this.prune()
    const request = this.requests.get(requestId)
    if (!request || request.status !== 'pending') {
      throw new Error('This Workspace MCP join request is no longer pending.')
    }
    request.status = 'reviewing'
  }

  approve(
    requestId: string,
    capabilities: readonly WorkspaceMCPCapability[],
    issueAccess: (
      identity: { participantId: string; provider: string; displayName: string },
      capabilities: readonly WorkspaceMCPCapability[],
    ) => { access: WorkspaceMCPAccess; token: string },
  ): WorkspaceMCPAccess {
    this.prune()
    const request = this.requests.get(requestId)
    if (!request || (request.status !== 'pending' && request.status !== 'reviewing')) {
      throw new Error('This Workspace MCP join request is no longer pending.')
    }
    if (capabilities.length === 0 ||
      capabilities.some(capability => !request.capabilities.includes(capability))) {
      throw new Error('Approved permissions must be a non-empty subset of the requested permissions.')
    }
    const issued = issueAccess({
      participantId: request.participantId,
      provider: request.provider,
      displayName: request.displayName,
    }, capabilities)
    request.status = 'approved'
    request.accessToken = issued.token
    return issued.access
  }

  deny(
    requestId: string,
    reason: 'owner' | 'sentinel' | 'review-failed' | 'already-authorized' = 'owner',
  ): boolean {
    this.prune()
    const request = this.requests.get(requestId)
    if (!request || (request.status !== 'pending' && request.status !== 'reviewing')) return false
    request.status = 'denied'
    request.denialReason = reason
    return true
  }

  poll(requestId: string, requestSecret: string): {
    status: 'pending' | 'reviewing' | 'approved' | 'denied' | 'expired'
    reason?: 'owner' | 'sentinel' | 'review-failed' | 'already-authorized'
    accessToken?: string
    participantId?: string
  } {
    this.prune()
    const request = this.requests.get(requestId)
    const suppliedHash = sha256(requestSecret)
    if (!request || request.secretHash.length !== suppliedHash.length ||
      !timingSafeEqual(request.secretHash, suppliedHash)) {
      return { status: 'expired' }
    }
    return {
      status: request.status,
      ...(request.status === 'denied' && request.denialReason
        ? { reason: request.denialReason }
        : {}),
      ...(request.status === 'approved' && request.accessToken
        ? { accessToken: request.accessToken, participantId: request.participantId }
        : {}),
    }
  }
}

export const workspaceMCPJoinRequests = new WorkspaceMCPJoinRequestStore()
