import { describe, expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import {
  createWorkspaceMCPJoinRequest,
  WORKSPACE_SAFE_MODE_TTL_MS,
  WorkspaceSafeMode,
} from './WorkspaceSafeMode.js'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WorkspaceMCPJoinRequestStore } from './WorkspaceMCPJoinRequests.js'
import {
  WORKSPACE_MCP_CAPABILITIES,
  WorkspaceMCPAccessStore,
} from './WorkspaceMCPAccessStore.js'
import type { WorkspaceMCPCapability } from './WorkspaceMCPAccessStore.js'

describe('WorkspaceSafeMode', () => {
  test('is opt-in and exposes Sentinel-reviewed Workspace capabilities', () => {
    const safeMode = new WorkspaceSafeMode(() => 1000)

    expect(safeMode.status().enabled).toBe(false)
    expect(() => safeMode.reserveGrant()).toThrow('disabled')
    safeMode.setEnabled(true)
    expect(safeMode.reserveGrant()).toEqual({ expiresAt: 1000 + WORKSPACE_SAFE_MODE_TTL_MS })
    expect(safeMode.status()).toMatchObject({
      enabled: true,
      reviewer: 'sentinel-gemini',
      capabilities: expect.arrayContaining(['workspace.read', 'workspace.collaborate', 'instances.interact']),
      tokenTtlMs: WORKSPACE_SAFE_MODE_TTL_MS,
    })
  })

  test('lets Sentinel approve the requested capabilities without a manual approval step', async () => {
    let now = 1000
    const directory = mkdtempSync(join(tmpdir(), 'workspace-safe-mode-e2e-'))
    try {
      const policy = new WorkspaceSafeMode(() => now)
      const requests = new WorkspaceMCPJoinRequestStore(() => now)
      const accessStore = new WorkspaceMCPAccessStore(directory, () => now)
      policy.setEnabled(true)
      let reviewRequest: Parameters<typeof policy.review>[0] | undefined
      let resolveReview: ((value: { approved: boolean; capabilities: WorkspaceMCPCapability[] }) => void) | undefined
      const requested: WorkspaceMCPCapability[] = WORKSPACE_MCP_CAPABILITIES
        .filter((capability): capability is WorkspaceMCPCapability => capability !== 'workspace.safe_read')
      policy.setReviewer(request => {
        reviewRequest = request
        return new Promise(resolve => { resolveReview = resolve })
      })
      const ticket = createWorkspaceMCPJoinRequest(policy, requests, accessStore, {
        participantId: `safe-client-${randomUUID()}`,
        provider: 'vscode-copilot',
        displayName: 'Safe client',
      })
      expect(requests.poll(ticket.requestId, ticket.requestSecret).status).toBe('reviewing')
      expect(requests.listPending()[0]?.status).toBe('reviewing')
      for (let attempt = 0; attempt < 20 && !reviewRequest; attempt++) {
        await new Promise(resolve => setTimeout(resolve, 0))
      }
      expect(reviewRequest?.capabilities).toEqual([...requested])

      resolveReview?.({ approved: true, capabilities: [...requested] })
      for (let attempt = 0; attempt < 20 &&
        requests.poll(ticket.requestId, ticket.requestSecret).status === 'reviewing'; attempt++) {
        await new Promise(resolve => setTimeout(resolve, 0))
      }
      const result = requests.poll(ticket.requestId, ticket.requestSecret)
      expect(result).toMatchObject({ status: 'approved' })
      expect(result.accessToken).toBeTruthy()
      expect(accessStore.authenticate(result.accessToken)?.capabilities).toEqual([...requested])
      expect(accessStore.list()[0]?.expiresAt).toBe(now + WORKSPACE_SAFE_MODE_TTL_MS)

      now += WORKSPACE_SAFE_MODE_TTL_MS
      expect(accessStore.authenticate(result.accessToken)).toBeUndefined()
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  test('denies the request when Sentinel rejects it or its review fails', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'workspace-safe-mode-deny-'))
    try {
      const policy = new WorkspaceSafeMode()
      const requests = new WorkspaceMCPJoinRequestStore()
      const accessStore = new WorkspaceMCPAccessStore(directory)
      policy.setEnabled(true)
      policy.setReviewer(async () => ({ approved: false, capabilities: [] }))
      const ticket = createWorkspaceMCPJoinRequest(policy, requests, accessStore, {
        participantId: `safe-denied-${randomUUID()}`,
        provider: 'vscode-copilot',
        displayName: 'Unapproved client',
      })
      for (let attempt = 0; attempt < 20 &&
        requests.poll(ticket.requestId, ticket.requestSecret).status === 'reviewing'; attempt++) {
        await new Promise(resolve => setTimeout(resolve, 0))
      }
      expect(requests.poll(ticket.requestId, ticket.requestSecret).status).toBe('denied')
      expect(accessStore.list()).toEqual([])

      policy.setReviewer(async () => { throw new Error('Gemini unavailable') })
      const failedTicket = createWorkspaceMCPJoinRequest(policy, requests, accessStore, {
        participantId: `safe-error-${randomUUID()}`,
        provider: 'vscode-copilot',
        displayName: 'Review failure client',
      })
      for (let attempt = 0; attempt < 20 &&
        requests.poll(failedTicket.requestId, failedTicket.requestSecret).status === 'reviewing'; attempt++) {
        await new Promise(resolve => setTimeout(resolve, 0))
      }
      expect(requests.poll(failedTicket.requestId, failedTicket.requestSecret)).toMatchObject({
        status: 'denied',
        reason: 'review-failed',
      })
      expect(accessStore.list()).toEqual([])
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })
})
