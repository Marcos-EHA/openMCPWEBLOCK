import { describe, expect, test } from 'bun:test'
import { WorkspaceParticipants } from '../collaboration/WorkspaceParticipants.js'
import { queueLocalWorkspacePrompt } from './LocalInteractionBridge.js'

describe('local application MCP task handoff', () => {
  test('requires a connected VS Code participant instead of claiming the detected process received a prompt', () => {
    const participants = new WorkspaceParticipants()

    const result = queueLocalWorkspacePrompt(participants, 'vscode', 'Check this project')

    expect(result).toMatchObject({
      ok: false,
      error: expect.stringContaining('No hay un participante MCP de VS Code conectado'),
    })
    expect(participants.listTasks()).toHaveLength(0)
  })

  test('queues a task for exactly one live VS Code MCP participant', () => {
    const participants = new WorkspaceParticipants()
    participants.join({
      id: 'vscode-copilot',
      provider: 'copilot',
      displayName: 'VS Code Copilot',
    })

    const result = queueLocalWorkspacePrompt(participants, 'vscode', 'Check this project')

    expect(result).toMatchObject({
      ok: true,
      delivery: 'submitted',
      responseStatus: 'pending',
      taskId: expect.any(String),
    })
    expect(participants.listTasks()).toEqual([expect.objectContaining({
      id: result.taskId,
      participantId: 'vscode-copilot',
      prompt: 'Check this project',
      status: 'pending',
    })])
    expect(result).not.toHaveProperty('response')
  })

  test('does not route to offline, process-only, or ambiguous participants', () => {
    const participants = new WorkspaceParticipants()
    participants.join({ id: 'vscode-offline', provider: 'vscode', displayName: 'VS Code' })
    participants.updatePresence({ id: 'vscode-offline', status: 'offline' })
    participants.join({ id: 'local-vscode-process', provider: 'VS Code', displayName: 'VS Code (local)' })

    const noLiveClient = queueLocalWorkspacePrompt(participants, 'vscode', 'First prompt')
    expect(noLiveClient.ok).toBe(false)
    expect(participants.listTasks()).toHaveLength(0)

    participants.join({ id: 'vscode-copilot', provider: 'copilot', displayName: 'VS Code Copilot' })
    participants.join({ id: 'vscode-cline', provider: 'cline', displayName: 'VS Code Cline' })
    const ambiguous = queueLocalWorkspacePrompt(participants, 'vscode', 'Second prompt')

    expect(ambiguous).toMatchObject({
      ok: false,
      error: expect.stringContaining('Hay 2 participantes MCP compatibles'),
    })
    expect(participants.listTasks()).toHaveLength(0)
  })
})
