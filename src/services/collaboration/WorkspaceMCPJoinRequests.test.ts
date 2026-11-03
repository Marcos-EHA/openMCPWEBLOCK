import { describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WorkspaceMCPAccessStore } from './WorkspaceMCPAccessStore.js'
import { WorkspaceMCPJoinRequestStore } from './WorkspaceMCPJoinRequests.js'

describe('WorkspaceMCPJoinRequestStore', () => {
  test('requires explicit approval and returns a token only to the caller with its request secret', () => {
    let now = 1000
    const requests = new WorkspaceMCPJoinRequestStore(() => now)
    const directory = mkdtempSync(join(tmpdir(), 'workspace-mcp-join-test-'))
    try {
      const access = new WorkspaceMCPAccessStore(directory, () => now)
      const ticket = requests.create({
        participantId: 'vscode-agent',
        provider: 'vscode-copilot',
        displayName: 'Copilot',
        capabilities: ['workspace.read', 'workspace.collaborate'],
      })

      expect(requests.listPending()).toEqual([expect.objectContaining({
        id: ticket.requestId,
        capabilities: ['workspace.read', 'workspace.collaborate'],
      })])
      expect(requests.poll(ticket.requestId, 'wrong-secret')).toEqual({ status: 'expired' })
      expect(requests.poll(ticket.requestId, ticket.requestSecret)).toEqual({ status: 'pending' })

      const approved = requests.approve(ticket.requestId, ['workspace.read'], (identity, capabilities) =>
        access.createAccess(identity, capabilities))
      expect(approved.capabilities).toEqual(['workspace.read'])
      expect(requests.listPending()).toEqual([])
      const result = requests.poll(ticket.requestId, ticket.requestSecret)
      expect(result.status).toBe('approved')
      expect(result.participantId).toBe('vscode-agent')
      expect(result.accessToken).toBeTruthy()
      expect(access.authenticate(result.accessToken)?.participantId).toBe('vscode-agent')
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  test('rejects grants outside the requested permissions and expires pending requests', () => {
    let now = 1000
    const requests = new WorkspaceMCPJoinRequestStore(() => now)
    const ticket = requests.create({
      participantId: 'agent',
      provider: 'vscode-copilot',
      displayName: 'Agent',
    })
    expect(() => requests.approve(ticket.requestId, ['canvas.approve'], () => {
      throw new Error('must not issue access')
    })).toThrow(/subset/)
    expect(requests.deny(ticket.requestId)).toBe(true)
    expect(requests.poll(ticket.requestId, ticket.requestSecret).status).toBe('denied')

    const expiring = requests.create({
      participantId: 'agent-two',
      provider: 'vscode-copilot',
      displayName: 'Agent Two',
    })
    now += 5 * 60_000
    expect(requests.poll(expiring.requestId, expiring.requestSecret).status).toBe('expired')
    expect(requests.listPending()).toEqual([])
  })

  test('closes a pending duplicate after the participant already has an active grant', () => {
    const requests = new WorkspaceMCPJoinRequestStore()
    const ticket = requests.create({
      participantId: 'vscode-copilot',
      provider: 'vscode-copilot',
      displayName: 'Copilot in VS Code',
    })

    expect(requests.deny(ticket.requestId, 'already-authorized')).toBe(true)
    expect(requests.listPending()).toEqual([])
    expect(requests.poll(ticket.requestId, ticket.requestSecret)).toEqual({
      status: 'denied',
      reason: 'already-authorized',
    })
  })
})
