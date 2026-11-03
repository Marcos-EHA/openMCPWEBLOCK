import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  WorkspaceMCPAccessStore,
  type WorkspaceMCPCapability,
} from './WorkspaceMCPAccessStore.js'
import { invokeWorkspaceExtensionTool } from './WorkspaceExtensionTools.js'
import { workspaceParticipants } from './WorkspaceParticipants.js'

describe('invokeWorkspaceExtensionTool', () => {
  const directories: string[] = []
  const createAccess = (capabilities: WorkspaceMCPCapability[]) => {
    const directory = mkdtempSync(join(tmpdir(), 'workspace-extension-tools-'))
    directories.push(directory)
    const accessStore = new WorkspaceMCPAccessStore(directory)
    const issued = accessStore.createAccess({
      participantId: 'vscode-copilot',
      provider: 'vscode-copilot',
      displayName: 'Copilot in VS Code',
    }, capabilities)
    return { accessStore, token: issued.token }
  }

  afterEach(() => {
    for (const directory of directories.splice(0)) {
      rmSync(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
    }
  })

  test('runs an allowed task action as the paired participant, not a caller-supplied identity', async () => {
    const access = createAccess(['workspace.collaborate'])
    let receivedArgs: Record<string, unknown> | undefined
    const result = await invokeWorkspaceExtensionTool(
      access.token,
      'workspace_poll_tasks',
      {},
      {
        accessStore: access.accessStore,
        tools: [{
          name: 'workspace_poll_tasks',
          execute: async args => {
            receivedArgs = args
            return '[]'
          },
        }],
      },
    )
    expect(result).toBe('[]')
    expect(receivedArgs).toEqual({ participantId: 'vscode-copilot' })
    await expect(invokeWorkspaceExtensionTool(
      access.token,
      'workspace_poll_tasks',
      { participantId: 'somebody-else' },
      { accessStore: access.accessStore, tools: [] },
    )).rejects.toThrow('may only act as its own participant ID')
  })

  test('claims and completes a task through the real Workspace tool implementations', async () => {
    const participantId = 'vscode-extension-task-test'
    const accessStoreDirectory = mkdtempSync(join(tmpdir(), 'workspace-extension-live-tools-'))
    directories.push(accessStoreDirectory)
    const accessStore = new WorkspaceMCPAccessStore(accessStoreDirectory)
    const issued = accessStore.createAccess({
      participantId,
      provider: 'vscode-copilot',
      displayName: 'VS Code extension test',
    }, ['workspace.collaborate'])
    workspaceParticipants.join({
      id: participantId,
      provider: 'vscode-copilot',
      displayName: 'VS Code extension test',
    })
    const task = workspaceParticipants.assignTask(participantId, 'Test the native Workspace bridge')

    const claimed = JSON.parse(await invokeWorkspaceExtensionTool(
      issued.token,
      'workspace_poll_tasks',
      {},
      { accessStore },
    )) as Array<{ id: string; status: string }>
    expect(claimed).toContainEqual(expect.objectContaining({ id: task.id, status: 'claimed' }))

    const completed = JSON.parse(await invokeWorkspaceExtensionTool(
      issued.token,
      'workspace_complete_task',
      { taskId: task.id, response: 'Native bridge completed the task.' },
      { accessStore },
    )) as { status: string; response: string }
    expect(completed).toMatchObject({
      status: 'completed',
      response: 'Native bridge completed the task.',
    })
  })

  test('requires the matching permission and refuses private instance conversations', async () => {
    const access = createAccess(['workspace.read', 'instances.inspect'])
    const dependencies = { accessStore: access.accessStore, tools: [] }
    await expect(invokeWorkspaceExtensionTool(
      access.token,
      'workspace_poll_tasks',
      {},
      dependencies,
    )).rejects.toThrow('"workspace.collaborate" permission is required')
    await expect(invokeWorkspaceExtensionTool(
      access.token,
      'workspace_inspect_instance',
      { agentId: 'relay-1', includeConversation: true },
      dependencies,
    )).rejects.toThrow('Private conversation content is not available')
    await expect(invokeWorkspaceExtensionTool(
      'invalid-access-token',
      'workspace_list_instances',
      {},
      dependencies,
    )).rejects.toThrow('access is missing, invalid, expired, or revoked')
  })

  test('allows instance interaction only with its dedicated permission', async () => {
    const access = createAccess(['instances.interact'])
    let receivedArgs: Record<string, unknown> | undefined
    await invokeWorkspaceExtensionTool(
      access.token,
      'workspace_send_instance_prompt',
      { agentId: 'relay-1', prompt: 'Check the deployment status' },
      {
        accessStore: access.accessStore,
        tools: [{
          name: 'workspace_send_instance_prompt',
          execute: async args => {
            receivedArgs = args
            return '{"ok":true}'
          },
        }],
      },
    )
    expect(receivedArgs).toEqual({
      agentId: 'relay-1',
      prompt: 'Check the deployment status',
      userApproved: true,
    })
    await expect(invokeWorkspaceExtensionTool(
      access.token,
      'workspace_poll_tasks',
      {},
      { accessStore: access.accessStore, tools: [] },
    )).rejects.toThrow('"workspace.collaborate" permission is required')
  })
})
