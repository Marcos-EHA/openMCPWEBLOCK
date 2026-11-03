import type { WorkspaceMCPJoinRequestInput } from './WorkspaceMCPJoinRequests.js'
import { WORKSPACE_MCP_CAPABILITIES, type WorkspaceMCPCapability } from './WorkspaceMCPAccessStore.js'
import type { WorkspaceMCPAccessStore } from './WorkspaceMCPAccessStore.js'
import type { WorkspaceMCPJoinRequestStore } from './WorkspaceMCPJoinRequests.js'
import { sharedActivityJournal } from '../observability/SharedActivityJournal.js'
import { workspaceParticipants } from './WorkspaceParticipants.js'

export const WORKSPACE_SAFE_MODE_TTL_MS = 24 * 60 * 60_000

export interface WorkspaceSafeModeReview {
  approved: boolean
  capabilities: WorkspaceMCPCapability[]
}

export class WorkspaceSafeMode {
  private enabled = false
  private reviewer?: (
    request: WorkspaceMCPJoinRequestInput & { capabilities: WorkspaceMCPCapability[] },
  ) => Promise<WorkspaceSafeModeReview>

  constructor(private readonly now: () => number = Date.now) {}

  status() {
    return {
      enabled: this.enabled,
      reviewer: 'sentinel-gemini',
      capabilities: WORKSPACE_MCP_CAPABILITIES.filter(capability => capability !== 'workspace.safe_read'),
      tokenTtlMs: WORKSPACE_SAFE_MODE_TTL_MS,
    }
  }

  setReviewer(
    reviewer: (
      request: WorkspaceMCPJoinRequestInput & { capabilities: WorkspaceMCPCapability[] },
    ) => Promise<WorkspaceSafeModeReview>,
  ): void {
    this.reviewer = reviewer
  }

  setEnabled(enabled: boolean) {
    if (typeof enabled !== 'boolean') throw new Error('Safe Mode enabled must be a boolean.')
    this.enabled = enabled
    return this.status()
  }

  reserveGrant(): { expiresAt: number } {
    if (!this.enabled) throw new Error('Workspace Safe Mode is disabled.')
    return { expiresAt: this.now() + WORKSPACE_SAFE_MODE_TTL_MS }
  }

  review(
    request: WorkspaceMCPJoinRequestInput & { capabilities: WorkspaceMCPCapability[] },
  ): Promise<WorkspaceSafeModeReview> {
    if (!this.enabled) throw new Error('Workspace Safe Mode is disabled.')
    if (!this.reviewer) throw new Error('Sentinel Gemini review is not configured; automatic Workspace access is unavailable.')
    return this.reviewer(request)
  }
}

export function createWorkspaceMCPJoinRequest(
  policy: WorkspaceSafeMode,
  requests: WorkspaceMCPJoinRequestStore,
  accessStore: WorkspaceMCPAccessStore,
  input: WorkspaceMCPJoinRequestInput,
): ReturnType<WorkspaceMCPJoinRequestStore['create']> {
  if (!policy.status().enabled) return requests.create(input)
  const existingParticipant = workspaceParticipants.listParticipants()
    .find(participant => participant.id === input.participantId)
  if (existingParticipant &&
    (existingParticipant.origin === 'workspace-managed-local' || existingParticipant.status !== 'offline')) {
    throw new Error('This participant ID is already registered in Workspace; choose another ID.')
  }
  const capabilities: WorkspaceMCPCapability[] = input.capabilities === undefined
    ? WORKSPACE_MCP_CAPABILITIES.filter(
      (capability): capability is WorkspaceMCPCapability => capability !== 'workspace.safe_read',
    )
    : input.capabilities.map(capability => {
      const supported = WORKSPACE_MCP_CAPABILITIES.find(item => item === capability)
      if (!supported) {
        throw new Error(`Unsupported Workspace MCP permission "${capability}".`)
      }
      return supported
    })
  const { expiresAt } = policy.reserveGrant()
  const ticket = requests.create({ ...input, capabilities })
  requests.setReviewing(ticket.requestId)
  void Promise.resolve().then(() => policy.review({ ...input, capabilities })).then(review => {
    if (!review.approved) {
      requests.deny(ticket.requestId, 'sentinel')
      sharedActivityJournal.append({
        source: 'mcp',
        event: 'workspace:safe-mode-review-denied',
        details: { participantId: input.participantId, provider: input.provider },
      })
      return
    }
    const granted = [...new Set(review.capabilities)]
    if (granted.length === 0 || granted.some(capability => !capabilities.includes(capability))) {
      throw new Error('Sentinel returned permissions outside the requested Workspace access.')
    }
    requests.approve(ticket.requestId, granted, (identity, approvedCapabilities) =>
      accessStore.createAccess(identity, approvedCapabilities, { expiresAt }),
    )
    sharedActivityJournal.append({
      source: 'mcp',
      event: 'workspace:safe-mode-auto-approved',
      details: {
        participantId: input.participantId,
        provider: input.provider,
        capabilities: granted.join(','),
        expiresAt,
        reviewer: 'sentinel-gemini',
      },
    })
  }).catch(error => {
    requests.deny(ticket.requestId, 'review-failed')
    try {
      const issuedForRequest = accessStore.list().some(access =>
        access.participantId === input.participantId &&
        access.expiresAt === expiresAt &&
        !access.revokedAt)
      const revoked = issuedForRequest && accessStore.revoke(input.participantId)
      if (revoked && workspaceParticipants.listParticipants().some(item => item.id === input.participantId)) {
        workspaceParticipants.updatePresence({ id: input.participantId, status: 'offline' })
      }
    } catch (revokeError) {
      console.error('[Workspace Safe Mode] Failed to revoke access after Sentinel review failure:', revokeError)
    }
    try {
      sharedActivityJournal.append({
        source: 'mcp',
        event: 'workspace:safe-mode-review-failed',
        details: {
          participantId: input.participantId,
          error: error instanceof Error ? error.message : String(error),
        },
      })
    } catch (auditError) {
      console.error('[Workspace Safe Mode] Failed to record Sentinel review failure:', auditError)
    }
  })
  return ticket
}

export const workspaceSafeMode = new WorkspaceSafeMode()
