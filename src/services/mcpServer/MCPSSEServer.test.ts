import { createServer } from 'node:http'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { describe, expect, it } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MCPSSEServer } from './MCPSSEServer.js'
import { WORKSPACE_IDE_MCP_TOOL_NAMES } from './WorkspaceMCPToolNames.js'
import { sharedActivityJournal } from '../observability/SharedActivityJournal.js'
import { workspaceParticipants } from '../collaboration/WorkspaceParticipants.js'
import { WorkspaceMCPAccessStore } from '../collaboration/WorkspaceMCPAccessStore.js'
import { workspaceMCPJoinRequests } from '../collaboration/WorkspaceMCPJoinRequests.js'
import { workspaceContextJournal } from '../webRelay/WorkspaceContextJournal.js'

describe('Workspace MCP bridge', () => {
  it('allows authorized IDE participants to use the persistent idea-map tools', () => {
    expect(WORKSPACE_IDE_MCP_TOOL_NAMES).toEqual(expect.arrayContaining([
      'workspace_canvas_get_ideas',
      'workspace_canvas_read_idea',
      'workspace_canvas_create_idea',
      'workspace_canvas_update_idea',
      'workspace_canvas_report_component',
    ]))
  })
})

async function getAvailablePort(): Promise<number> {
  const probe = createServer()
  await new Promise<void>((resolve, reject) => {
    probe.once('error', reject)
    probe.listen(0, '127.0.0.1', resolve)
  })
  const address = probe.address()
  if (!address || typeof address === 'string') {
    await new Promise<void>(resolve => probe.close(() => resolve()))
    throw new Error('Could not determine a free local TCP port for the MCP integration test.')
  }
  await new Promise<void>((resolve, reject) => {
    probe.close(error => error ? reject(error) : resolve())
  })
  return address.port
}

function getToolText(result: unknown): string | undefined {
  if (typeof result !== 'object' || result === null || !('content' in result) ||
    !Array.isArray(result.content)) return undefined
  const textBlock = result.content.find((item): item is { type: 'text'; text: string } =>
    typeof item === 'object' && item !== null &&
    'type' in item && item.type === 'text' &&
    'text' in item && typeof item.text === 'string',
  )
  return textBlock?.text
}

describe('MCPSSEServer', () => {
  it('limits Safe Mode credentials to the bounded overview and expires them', async () => {
    const port = await getAvailablePort()
    const directory = mkdtempSync(join(tmpdir(), 'workspace-mcp-safe-mode-test-'))
    let now = Date.now()
    const accessStore = new WorkspaceMCPAccessStore(directory, () => now)
    const { token } = accessStore.createAccess({
      participantId: `safe-mode-${now}`,
      provider: 'vscode-copilot',
      displayName: 'Safe Mode client',
    }, ['workspace.safe_read'], { expiresAt: now + 60_000 })
    const server = new MCPSSEServer({
      port,
      allowedToolNames: WORKSPACE_IDE_MCP_TOOL_NAMES,
      allowLoopbackOriginsOnly: true,
      workspaceAccessRequired: true,
      workspaceAccessStore: accessStore,
    })
    const client = new Client({ name: 'workspace-mcp-safe-mode-test', version: '1.0.0' })
    const transport = new StreamableHTTPClientTransport(
      new URL(`http://127.0.0.1:${port}/mcp`),
    )
    try {
      await server.start()
      await client.connect(transport)
      const overview = await client.callTool({
        name: 'workspace_safe_status',
        arguments: { accessToken: token },
      })
      expect(overview.isError).not.toBe(true)
      expect(getToolText(overview)).toContain('"participantNamesIncluded":false')

      const canvas = await client.callTool({
        name: 'workspace_get_overview',
        arguments: { accessToken: token },
      })
      expect(canvas.isError).toBe(true)
      expect(getToolText(canvas)).toContain('workspace.read')

      now += 60_000
      const expired = await client.callTool({
        name: 'workspace_safe_status',
        arguments: { accessToken: token },
      })
      expect(expired.isError).toBe(true)
      expect(getToolText(expired)).toContain('missing, invalid, or revoked')
    } finally {
      await client.close()
      await server.stop()
      rmSync(directory, { recursive: true, force: true })
    }
  })

  it('receives a join request before access and returns a token only after Workspace approval', async () => {
    const port = await getAvailablePort()
    const directory = mkdtempSync(join(tmpdir(), 'workspace-mcp-request-only-test-'))
    const accessStore = new WorkspaceMCPAccessStore(directory)
    const server = new MCPSSEServer({
      port,
      allowedToolNames: WORKSPACE_IDE_MCP_TOOL_NAMES,
      allowLoopbackOriginsOnly: true,
      workspaceAccessRequired: true,
      workspaceAccessStore: accessStore,
    })
    const client = new Client({ name: 'workspace-mcp-request-only-test', version: '1.0.0' })
    const transport = new StreamableHTTPClientTransport(
      new URL(`http://127.0.0.1:${port}/mcp`),
    )
    const participantId = `join-request-${Date.now()}`
    try {
      await server.start()
      await client.connect(transport)
      const tools = await client.listTools()
      expect(tools.tools.map(tool => tool.name)).toEqual(expect.arrayContaining([
        'workspace_request_join',
        'workspace_poll_join_request',
        'workspace_join',
      ]))
      expect(tools.tools.find(tool => tool.name === 'workspace_request_join')?.inputSchema.required)
        .not.toContain('accessToken')

      const requested = await client.callTool({
        name: 'workspace_request_join',
        arguments: {
          id: participantId,
          provider: 'vscode-copilot',
          displayName: 'Copilot preconnection',
        },
      })
      expect(requested.isError).not.toBe(true)
      const ticket = JSON.parse(getToolText(requested) ?? '{}') as {
        requestId?: string
        requestSecret?: string
      }
      expect(ticket.requestId).toBeTruthy()
      expect(ticket.requestSecret).toBeTruthy()
      const request = workspaceMCPJoinRequests.listPending()
        .find(item => item.participantId === participantId)
      expect(request).toMatchObject({ provider: 'vscode-copilot', capabilities: ['workspace.read'] })

      const pending = await client.callTool({
        name: 'workspace_poll_join_request',
        arguments: { requestId: ticket.requestId, requestSecret: ticket.requestSecret },
      })
      expect(JSON.parse(getToolText(pending) ?? '{}')).toEqual({ status: 'pending' })

      workspaceMCPJoinRequests.approve(
        ticket.requestId!,
        ['workspace.read'],
        (identity, capabilities) => accessStore.createAccess(identity, capabilities),
      )
      const approved = await client.callTool({
        name: 'workspace_poll_join_request',
        arguments: { requestId: ticket.requestId, requestSecret: ticket.requestSecret },
      })
      const approval = JSON.parse(getToolText(approved) ?? '{}') as { status?: string; accessToken?: string }
      expect(approval.status).toBe('approved')
      expect(approval.accessToken).toBeTruthy()

      const joined = await client.callTool({
        name: 'workspace_join',
        arguments: { accessToken: approval.accessToken },
      })
      expect(joined.isError).not.toBe(true)
      expect(JSON.parse(getToolText(joined) ?? '{}').participant.id).toBe(participantId)
      const journal = JSON.stringify(sharedActivityJournal.read({
        afterSequence: Math.max(0, sharedActivityJournal.latestSequence - 50),
        limit: 50,
        sources: ['mcp'],
      }))
      expect(journal).not.toContain(ticket.requestSecret)
      expect(journal).not.toContain(approval.accessToken)
    } finally {
      await client.close()
      await server.stop()
      rmSync(directory, { recursive: true, force: true })
    }
  })

  it('requires a one-time Workspace pairing code and enforces scoped revocable access', async () => {
    const port = await getAvailablePort()
    const directory = mkdtempSync(join(tmpdir(), 'workspace-mcp-server-test-'))
    const accessStore = new WorkspaceMCPAccessStore(directory)
    const server = new MCPSSEServer({
      port,
      allowLoopbackOriginsOnly: true,
      workspaceAccessRequired: true,
      workspaceAccessStore: accessStore,
    })
    const client = new Client({ name: 'workspace-mcp-access-test', version: '1.0.0' })
    const transport = new StreamableHTTPClientTransport(
      new URL(`http://127.0.0.1:${port}/mcp`),
    )
    const participantId = `mcp-access-test-${Date.now()}`
    try {
      await server.start()
      await client.connect(transport)
      const tools = await client.listTools()
      const joinSchema = tools.tools.find(tool => tool.name === 'workspace_join')?.inputSchema
      expect(joinSchema?.oneOf).toContainEqual(expect.objectContaining({
        required: expect.arrayContaining(['pairingCode']),
      }))
      const presenceSchema = tools.tools.find(tool => tool.name === 'workspace_update_presence')?.inputSchema
      expect(presenceSchema?.required).toContain('accessToken')

      const unauthenticated = await client.callTool({
        name: 'workspace_update_presence',
        arguments: { id: participantId, status: 'online' },
      })
      expect(unauthenticated.isError).toBe(true)

      const invite = accessStore.createInvite(['workspace.read', 'workspace.collaborate'])
      const joined = await client.callTool({
        name: 'workspace_join',
        arguments: {
          id: participantId,
          provider: 'vscode',
          displayName: 'Paired VS Code',
          pairingCode: invite.code,
        },
      })
      expect(joined.isError).not.toBe(true)
      const joinText = getToolText(joined)
      const registration = joinText ? JSON.parse(joinText) : null
      expect(registration.accessToken).toBeTruthy()
      expect(JSON.stringify(sharedActivityJournal.read({
        afterSequence: Math.max(0, sharedActivityJournal.latestSequence - 50),
        limit: 50,
        sources: ['mcp'],
      }))).not.toContain(registration.accessToken)

      const resumed = await client.callTool({
        name: 'workspace_join',
        arguments: { accessToken: registration.accessToken },
      })
      const resumedText = getToolText(resumed)
      expect(resumed.isError).not.toBe(true)
      expect(resumedText ? JSON.parse(resumedText).resumed : false).toBe(true)

      const presence = await client.callTool({
        name: 'workspace_update_presence',
        arguments: {
          id: participantId,
          status: 'busy',
          accessToken: registration.accessToken,
        },
      })
      expect(presence.isError).not.toBe(true)
      const spoofed = await client.callTool({
        name: 'workspace_update_presence',
        arguments: {
          id: 'another-participant',
          status: 'busy',
          accessToken: registration.accessToken,
        },
      })
      expect(spoofed.isError).toBe(true)

      const readOnlyId = `${participantId}-read-only`
      const readOnlyInvite = accessStore.createInvite(['workspace.read'])
      const readOnlyJoin = await client.callTool({
        name: 'workspace_join',
        arguments: {
          id: readOnlyId,
          provider: 'vscode',
          displayName: 'Read-only participant',
          pairingCode: readOnlyInvite.code,
        },
      })
      const readOnlyText = getToolText(readOnlyJoin)
      const readOnlyToken = readOnlyText ? JSON.parse(readOnlyText).accessToken : ''
      const deniedState = await client.callTool({
        name: 'workspace_get_state',
        arguments: { accessToken: readOnlyToken },
      })
      expect(deniedState.isError).toBe(true)
      expect(getToolText(deniedState)).toContain('"workspace.collaborate"')
      const readOnlyIdeas = await client.callTool({
        name: 'workspace_canvas_get_ideas',
        arguments: { accessToken: readOnlyToken, limit: 1 },
      })
      expect(readOnlyIdeas.isError).not.toBe(true)
      const deniedIdeaWrite = await client.callTool({
        name: 'workspace_canvas_create_idea',
        arguments: {
          accessToken: readOnlyToken,
          title: 'No autorizada',
          description: 'Un participante de solo lectura no debe escribir.',
        },
      })
      expect(deniedIdeaWrite.isError).toBe(true)
      expect(getToolText(deniedIdeaWrite)).toContain('"canvas.write"')
      const deniedComponentReport = await client.callTool({
        name: 'workspace_canvas_report_component',
        arguments: {
          accessToken: readOnlyToken,
          componentId: 'workspace-reports',
          description: 'Un participante de solo lectura no debe crear reportes.',
        },
      })
      expect(deniedComponentReport.isError).toBe(true)
      expect(getToolText(deniedComponentReport)).toContain('"canvas.write"')

      const conversationSchema = tools.tools.find(tool =>
        tool.name === 'workspace_read_linked_conversation')?.inputSchema
      expect(conversationSchema?.required).toEqual(['accessToken'])
      const conversationInvite = accessStore.createInvite(['conversations.read'])
      const conversationId = `${participantId}-conversation`
      const conversationJoin = await client.callTool({
        name: 'workspace_join',
        arguments: {
          id: conversationId,
          provider: 'antigravity',
          displayName: 'Linked conversation reader',
          pairingCode: conversationInvite.code,
        },
      })
      const conversationText = getToolText(conversationJoin)
      const conversationToken = conversationText ? JSON.parse(conversationText).accessToken : ''
      const unlinkedRead = await client.callTool({
        name: 'workspace_read_linked_conversation',
        arguments: { accessToken: conversationToken },
      })
      expect(unlinkedRead.isError).toBe(true)
      expect(getToolText(unlinkedRead)).toContain('Link one exact local conversation')

      expect(accessStore.revoke(participantId)).toBe(true)
      const revoked = await client.callTool({
        name: 'workspace_get_state',
        arguments: { accessToken: registration.accessToken },
      })
      expect(revoked.isError).toBe(true)
    } finally {
      await client.close()
      await server.stop()
      rmSync(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
    }
  })

  it('does not disclose or leave an active pairing when its result cannot be journaled', async () => {
    const port = await getAvailablePort()
    const directory = mkdtempSync(join(tmpdir(), 'workspace-mcp-journal-failure-test-'))
    const accessStore = new WorkspaceMCPAccessStore(directory)
    const server = new MCPSSEServer({
      port,
      allowLoopbackOriginsOnly: true,
      workspaceAccessRequired: true,
      workspaceAccessStore: accessStore,
    })
    const client = new Client({ name: 'workspace-mcp-journal-failure-test', version: '1.0.0' })
    const transport = new StreamableHTTPClientTransport(
      new URL(`http://127.0.0.1:${port}/mcp`),
    )
    const participantId = `mcp-journal-failure-${Date.now()}`
    const originalRecord = workspaceContextJournal.record.bind(workspaceContextJournal)
    let recordCount = 0
    workspaceContextJournal.record = (...args) => {
      recordCount++
      if (recordCount === 2) throw new Error('injected journal write failure')
      return originalRecord(...args)
    }

    try {
      const invite = accessStore.createInvite(['workspace.read'])
      await server.start()
      await client.connect(transport)
      const result = await client.callTool({
        name: 'workspace_join',
        arguments: {
          id: participantId,
          provider: 'vscode',
          displayName: 'Journal failure test',
          pairingCode: invite.code,
        },
      })
      const text = getToolText(result) ?? ''
      expect(result.isError).toBe(true)
      expect(text).toContain('injected journal write failure')
      expect(text).not.toContain('accessToken')

      const savedState = JSON.parse(readFileSync(join(directory, 'access.json'), 'utf8')) as {
        accesses: Array<{ participantId: string; revokedAt?: number }>
      }
      expect(savedState.accesses.find(access => access.participantId === participantId)?.revokedAt)
        .toEqual(expect.any(Number))
      expect(workspaceParticipants.listParticipants().find(item => item.id === participantId)?.status)
        .toBe('offline')
    } finally {
      workspaceContextJournal.record = originalRecord
      await client.close()
      await server.stop()
      rmSync(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
    }
  })

  it('preserves image content blocks through Streamable HTTP', async () => {
    const port = await getAvailablePort()
    const server = new MCPSSEServer({ port })
    const image = {
      type: 'image' as const,
      data: '/9j/2Q==',
      mimeType: 'image/jpeg',
    }
    server.registerTools([{
      name: 'test_image_result',
      description: 'Test MCP image result.',
      inputSchema: { type: 'object', properties: {} },
      execute: async () => ({
        content: [
          { type: 'text' as const, text: 'viewport captured' },
          image,
        ],
      }),
    }])

    const client = new Client({ name: 'mcp-image-test', version: '1.0.0' })
    const transport = new StreamableHTTPClientTransport(
      new URL(`http://127.0.0.1:${port}/mcp`),
    )
    try {
      await server.start()
      await client.connect(transport)
      const listedTools = await client.listTools()
      expect(listedTools.tools.some(tool => tool.name === 'sentinel_capture_instance_view')).toBe(true)
      expect(listedTools.tools.some(tool => tool.name === 'openmcp_read_activity')).toBe(true)
      expect(listedTools.tools.some(tool => tool.name === 'openmcp_watch_activity')).toBe(true)
      expect(listedTools.tools.some(tool => tool.name === 'workspace_join')).toBe(true)
      expect(listedTools.tools.some(tool => tool.name === 'workspace_get_state')).toBe(true)
      expect(listedTools.tools.some(tool => tool.name === 'workspace_inspect_instance')).toBe(true)
      expect(listedTools.tools.some(tool => tool.name === 'workspace_canvas_get_register')).toBe(true)
      expect(listedTools.tools.some(tool => tool.name === 'workspace_canvas_read_task')).toBe(true)
      expect(listedTools.tools.some(tool => tool.name === 'workspace_canvas_get_ideas')).toBe(true)
      expect(listedTools.tools.some(tool => tool.name === 'workspace_canvas_read_idea')).toBe(true)
      expect(listedTools.tools.some(tool => tool.name === 'workspace_canvas_create_idea')).toBe(true)
      expect(listedTools.tools.some(tool => tool.name === 'workspace_canvas_update_idea')).toBe(true)
      expect(listedTools.tools.some(tool => tool.name === 'workspace_canvas_report_component')).toBe(true)
      expect(listedTools.tools.some(tool => tool.name === 'workspace_canvas_create_acta')).toBe(true)
      expect(listedTools.tools.some(tool => tool.name === 'workspace_canvas_set_acta_approval')).toBe(true)
      const canvasResult = await client.callTool({
        name: 'workspace_canvas_get_register',
        arguments: { limit: 1, offset: 0 },
      })
      const canvasText = getToolText(canvasResult)
      const canvas = canvasText ? JSON.parse(canvasText) : null
      expect(canvasResult.isError).not.toBe(true)
      expect(canvas).toMatchObject({
        schemaVersion: 1,
        counts: { tasks: expect.any(Number), blockers: expect.any(Number), notes: expect.any(Number) },
        tasks: [expect.objectContaining({ id: expect.any(String), status: expect.any(String) })],
      })
      expect(canvas.tasks[0].description).toBeUndefined()
      const ideasResult = await client.callTool({
        name: 'workspace_canvas_get_ideas',
        arguments: { limit: 5 },
      })
      const ideasText = getToolText(ideasResult)
      const ideas = ideasText ? JSON.parse(ideasText) : null
      expect(ideasResult.isError).not.toBe(true)
      expect(ideas).toMatchObject({
        counts: { ideas: expect.any(Number), components: expect.any(Number) },
        components: expect.arrayContaining([expect.objectContaining({ id: 'project-plan' })]),
        ideas: expect.any(Array),
      })
      const defaultCanvasResult = await client.callTool({
        name: 'workspace_canvas_get_register',
        arguments: {},
      })
      const defaultCanvasText = getToolText(defaultCanvasResult)
      expect(defaultCanvasResult.isError).not.toBe(true)
      expect(defaultCanvasText?.length).toBeLessThan(20_000)
      const participantId = `mcp-workspace-test-${Date.now()}`
      const joined = await client.callTool({
        name: 'workspace_join',
        arguments: {
          id: participantId,
          provider: 'test-ide',
          displayName: 'MCP IDE Test',
          capabilities: ['review'],
        },
      })
      expect(joined.isError).not.toBe(true)
      const assignment = await client.callTool({
        name: 'workspace_assign_task',
        arguments: { participantId, prompt: 'Verify MCP registration.' },
      })
      const assignmentText = getToolText(assignment)
      const assignedTask = assignmentText ? JSON.parse(assignmentText) : null
      const claimed = await client.callTool({
        name: 'workspace_poll_tasks',
        arguments: { participantId },
      })
      const claimedText = getToolText(claimed)
      const claimedTasks = claimedText ? JSON.parse(claimedText) : []
      expect(claimedTasks).toHaveLength(1)
      expect(claimedTasks[0].id).toBe(assignedTask.id)
      const taskResult = await client.callTool({
        name: 'workspace_complete_task',
        arguments: { participantId, taskId: assignedTask.id, response: 'MCP workspace verified.' },
      })
      expect(taskResult.isError).not.toBe(true)
      const readActivity = await client.callTool({
        name: 'openmcp_read_activity',
        arguments: { limit: 10 },
      })
      const readText = getToolText(readActivity)
      expect(readText ? JSON.parse(readText).nextSequence : -1).toBeGreaterThanOrEqual(0)
      const afterSequence = sharedActivityJournal.latestSequence
      const watchingActivity = client.callTool({
        name: 'openmcp_watch_activity',
        arguments: { afterSequence, waitSeconds: 1, sources: ['coordinator'] },
      })
      setTimeout(() => {
        sharedActivityJournal.append({
          source: 'coordinator',
          event: 'coordinator:mcp-e2e-phase',
          agentId: 'mcp-test-coordinator',
          details: { phase: 'planning-started' },
        })
      }, 25)
      const watched = await watchingActivity
      const watchedText = getToolText(watched)
      const watchedData = watchedText ? JSON.parse(watchedText) : null
      expect(watchedData?.events?.some((event: { event: string }) =>
        event.event === 'coordinator:mcp-e2e-phase',
      )).toBe(true)
      const deniedCapture = await client.callTool({
        name: 'sentinel_capture_instance_view',
        arguments: { agentId: 'unregistered-image-test-agent', userApproved: false },
      })
      expect(deniedCapture.isError).toBe(true)
      expect(deniedCapture.content).toContainEqual(expect.objectContaining({
        type: 'text',
        text: expect.stringContaining('requires explicit user approval'),
      }))
      const result = await client.callTool({ name: 'test_image_result', arguments: {} })
      expect(result.content).toContainEqual(image)
      const mcpActivity = await client.callTool({
        name: 'openmcp_read_activity',
        arguments: { limit: 50, sources: ['mcp'] },
      })
      const mcpActivityText = getToolText(mcpActivity)
      const mcpEvents = mcpActivityText
        ? JSON.parse(mcpActivityText).events as Array<{
          event: string
          details?: Record<string, unknown>
        }>
        : []
      expect(mcpEvents.some(event =>
        event.event === 'mcp:tool-dispatch' &&
        event.details?.toolName === 'test_image_result',
      )).toBe(true)
      expect(JSON.stringify(mcpEvents)).not.toContain('viewport captured')
    } finally {
      await client.close()
      await server.stop()
    }
  })

  it('exposes only the explicitly allowed tools on the Workspace IDE endpoint', async () => {
    const port = await getAvailablePort()
    const server = new MCPSSEServer({
      port,
      allowedToolNames: [
        'workspace_get_overview',
        'workspace_inspect_instance',
        'workspace_inspect_participant',
        'workspace_join',
        'workspace_poll_tasks',
      ],
      allowLoopbackOriginsOnly: true,
    })

    const client = new Client({ name: 'workspace-ide-test', version: '1.0.0' })
    const transport = new StreamableHTTPClientTransport(
      new URL(`http://127.0.0.1:${port}/mcp`),
    )
    try {
      await server.start()
      await client.connect(transport)
      const health = await fetch(`http://127.0.0.1:${port}/workspace-health`)
      expect(health.ok).toBe(true)
      expect(await health.text()).toBe('openmcp-workspace-mcp')
      const workspaceStatus = await fetch(`http://127.0.0.1:${port}/workspace-status`)
      expect(workspaceStatus.ok).toBe(true)
      expect(workspaceStatus.headers.get('cache-control')).toBe('no-store')
      expect(await workspaceStatus.json()).toMatchObject({
        running: true,
        connections: 1,
        tools: 5,
      })
      const foreignOrigin = await fetch(`http://127.0.0.1:${port}/workspace-health`, {
        headers: { Origin: 'https://untrusted.example' },
      })
      expect(foreignOrigin.status).toBe(403)
      const foreignStatusOrigin = await fetch(`http://127.0.0.1:${port}/workspace-status`, {
        headers: { Origin: 'https://untrusted.example' },
      })
      expect(foreignStatusOrigin.status).toBe(403)
      const loopbackOrigin = await fetch(`http://127.0.0.1:${port}/workspace-health`, {
        headers: { Origin: 'http://localhost:3007' },
      })
      expect(loopbackOrigin.ok).toBe(true)
      const extensionOrigin = await fetch(`http://127.0.0.1:${port}/workspace-health`, {
        headers: { Origin: 'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' },
      })
      expect(extensionOrigin.status).toBe(403)
      const extensionTrust = await fetch(`http://127.0.0.1:${port}/relay/trust-extension`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ extensionId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' }),
      })
      expect(extensionTrust.status).toBe(404)
      expect(server.getStatus().tools).toBe(5)

      const listed = await client.listTools()
      expect(listed.tools.map(tool => tool.name).sort()).toEqual([
        'workspace_get_overview',
        'workspace_inspect_instance',
        'workspace_inspect_participant',
        'workspace_join',
        'workspace_poll_tasks',
      ])

      const overviewResult = await client.callTool({
        name: 'workspace_get_overview',
        arguments: {},
      })
      const overviewText = getToolText(overviewResult)
      const overview = overviewText ? JSON.parse(overviewText) : null
      expect(overviewResult.isError).not.toBe(true)
      expect(overview).toMatchObject({
        mcp: { status: 'responding' },
        privacy: {
          conversationTextIncluded: false,
          taskPromptsIncluded: false,
          taskResponsesIncluded: false,
          pageContentsIncluded: false,
        },
      })

      const participantId = `workspace-mcp-filter-test-${Date.now()}`
      const joined = await client.callTool({
        name: 'workspace_join',
        arguments: {
          id: participantId,
          provider: 'test-ide',
          displayName: 'Workspace IDE Test',
        },
      })
      expect(joined.isError).not.toBe(true)
      expect(workspaceParticipants.listParticipants()).toContainEqual(
        expect.objectContaining({ id: participantId, displayName: 'Workspace IDE Test', status: 'online' }),
      )
      workspaceParticipants.assignTask(participantId, 'PRIVATE MCP TASK')
      workspaceParticipants.postMessage(participantId, 'PRIVATE MCP MESSAGE')
      const inspectedResult = await client.callTool({
        name: 'workspace_inspect_participant',
        arguments: { participantId },
      })
      const inspectedText = getToolText(inspectedResult)
      const inspected = inspectedText ? JSON.parse(inspectedText) : null
      expect(inspectedResult.isError).not.toBe(true)
      expect(inspected).toMatchObject({
        participant: { id: participantId, displayName: 'Workspace IDE Test' },
        taskCounts: { pending: 1 },
        messages: { count: 1 },
        privacy: { taskPromptsIncluded: false, messageTextIncluded: false },
      })
      expect(inspectedText).not.toContain('PRIVATE MCP TASK')
      expect(inspectedText).not.toContain('PRIVATE MCP MESSAGE')
      workspaceParticipants.updatePresence({ id: participantId, status: 'offline' })

      const excluded = await client.callTool({
        name: 'sentinel_capture_instance_view',
        arguments: { agentId: 'not-available-on-workspace-endpoint' },
      })
      expect(excluded.isError).toBe(true)
      expect(getToolText(excluded)).toBe('Unknown tool: sentinel_capture_instance_view')
    } finally {
      await client.close()
      await server.stop()
    }
  }, 10000)

  it('allows only locally trusted SuperAssistant extension origins on the application MCP endpoint', async () => {
    const port = await getAvailablePort()
    const server = new MCPSSEServer({
      port,
      allowLoopbackOriginsOnly: true,
      allowTrustedChromeExtensionOrigins: true,
    })
    const extensionId = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
    const extensionOrigin = `chrome-extension://${extensionId}`
    try {
      await server.start()

      const untrustedExtension = await fetch(`http://127.0.0.1:${port}/healthz`, {
        headers: { Origin: extensionOrigin },
      })
      expect(untrustedExtension.status).toBe(403)

      const browserInitiatedTrust = await fetch(`http://127.0.0.1:${port}/relay/trust-extension`, {
        method: 'POST',
        headers: { Origin: 'http://localhost:3007', 'Content-Type': 'application/json' },
        body: JSON.stringify({ extensionId }),
      })
      expect(browserInitiatedTrust.status).toBe(403)

      const trust = await fetch(`http://127.0.0.1:${port}/relay/trust-extension`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ extensionId }),
      })
      expect(trust.status).toBe(204)

      const initialize = await fetch(`http://127.0.0.1:${port}/mcp`, {
        method: 'POST',
        headers: {
          Origin: extensionOrigin,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2025-03-26',
            capabilities: {},
            clientInfo: { name: 'trusted-superassistant-test', version: '1.0.0' },
          },
        }),
      })
      expect(initialize.status).toBe(200)
      expect(initialize.headers.get('access-control-allow-origin')).toBe(extensionOrigin)
      const sessionId = initialize.headers.get('mcp-session-id')
      expect(sessionId).toBeTruthy()
      await initialize.text()

      const close = await fetch(`http://127.0.0.1:${port}/mcp`, {
        method: 'DELETE',
        headers: {
          Origin: extensionOrigin,
          'Mcp-Session-Id': sessionId!,
        },
      })
      expect(close.ok).toBe(true)

      const otherExtension = await fetch(`http://127.0.0.1:${port}/healthz`, {
        headers: { Origin: 'chrome-extension://bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' },
      })
      expect(otherExtension.status).toBe(403)

      const invalidRegistration = await fetch(`http://127.0.0.1:${port}/relay/trust-extension`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ extensionId: 'not-an-extension-id' }),
      })
      expect(invalidRegistration.status).toBe(400)
    } finally {
      await server.stop()
    }
  })
})
