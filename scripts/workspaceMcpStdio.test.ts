import { createServer } from 'node:http'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { describe, expect, test } from 'bun:test'
import { configureWorkspaceProjectRoot } from './workspaceMcpStdio.js'
import { MCPSSEServer } from '../src/services/mcpServer/MCPSSEServer.js'
import { WORKSPACE_IDE_MCP_TOOL_NAMES } from '../src/services/mcpServer/WorkspaceMCPToolNames.js'
import { WorkspaceMCPAccessStore } from '../src/services/collaboration/WorkspaceMCPAccessStore.js'
import { WorkspaceMCPJoinRequestStore } from '../src/services/collaboration/WorkspaceMCPJoinRequests.js'
import { WebUIServer } from '../src/services/webUI/WebUIServer.js'

async function getAvailablePort(): Promise<number> {
  const probe = createServer()
  await new Promise<void>((resolveListen, reject) => {
    probe.once('error', reject)
    probe.listen(0, '127.0.0.1', resolveListen)
  })
  const address = probe.address()
  if (!address || typeof address === 'string') {
    await new Promise<void>(resolveClose => probe.close(() => resolveClose()))
    throw new Error('Could not determine an available port for the Workspace MCP test.')
  }
  await new Promise<void>((resolveClose, reject) => {
    probe.close(error => error ? reject(error) : resolveClose())
  })
  return address.port
}

function getToolText(result: unknown): string | undefined {
  if (typeof result !== 'object' || result === null || !('content' in result) ||
    !Array.isArray(result.content)) return undefined
  const text = result.content.find((item): item is { type: 'text'; text: string } =>
    typeof item === 'object' && item !== null &&
    'type' in item && item.type === 'text' &&
    'text' in item && typeof item.text === 'string',
  )
  return text?.text
}

describe('Workspace MCP stdio adapter', () => {
  test('uses the VS Code stdio MCP configuration format', () => {
    const config = JSON.parse(readFileSync(resolve('.vscode/mcp.json'), 'utf8')) as {
      servers?: Record<string, {
        type?: string
        command?: string
        args?: string[]
        cwd?: string
        env?: Record<string, string>
      }>
    }

    expect(config.servers?.['openmcp-workspace']).toEqual({
      type: 'stdio',
      command: 'bun',
      args: ['run', 'scripts/workspaceMcpStdio.ts'],
      cwd: '${workspaceFolder}',
      env: {
        OPENMCP_PROJECT_ROOT: '${workspaceFolder}',
      },
    })
  })

  test('uses the configured root without querying the host current directory', () => {
    let changedDirectory: string | undefined
    const root = configureWorkspaceProjectRoot({
      configuredRoot: 'C:\\workspace\\openmcp',
      getCurrentDirectory: () => {
        throw new Error('Current directory is unavailable.')
      },
      changeDirectory: path => {
        changedDirectory = path
      },
    })

    expect(root).toBe('C:\\workspace\\openmcp')
    expect(changedDirectory).toBe(root)
  })

  test('reports an actionable error when neither the configured root nor current directory is usable', () => {
    expect(() => configureWorkspaceProjectRoot({
      getCurrentDirectory: () => {
        throw new Error('Current directory is unavailable.')
      },
    })).toThrow('Set OPENMCP_PROJECT_ROOT')
  })

  test('requests access before pairing and joins after one Workspace approval', async () => {
    const mcpPort = await getAvailablePort()
    const directory = mkdtempSync(join(tmpdir(), 'workspace-mcp-request-test-'))
    const accessStore = new WorkspaceMCPAccessStore(directory)
    const requestStore = new WorkspaceMCPJoinRequestStore()
    const httpServer = new MCPSSEServer({
      port: mcpPort,
      allowedToolNames: WORKSPACE_IDE_MCP_TOOL_NAMES,
      allowLoopbackOriginsOnly: true,
      workspaceAccessRequired: true,
      workspaceAccessStore: accessStore,
    })
    const uiServer = new WebUIServer(0, '127.0.0.1')
    const client = new Client({ name: 'workspace-mcp-request-test', version: '1.0.0' })
    let transport: StdioClientTransport | undefined
    uiServer.setHandlers({
      onWorkspaceMcpJoinRequestsRequest: () => requestStore.listPending(),
      onWorkspaceMcpJoinRequestCreate: request => requestStore.create(request),
      onWorkspaceMcpJoinRequestPoll: (requestId, requestSecret) =>
        requestStore.poll(requestId, requestSecret),
      onWorkspaceMcpJoinRequestApprove: async (requestId, capabilities) => {
        await httpServer.start()
        return requestStore.approve(
          requestId,
          capabilities as Parameters<WorkspaceMCPJoinRequestStore['approve']>[1],
          (identity, granted) => accessStore.createAccess(identity, granted),
        )
      },
      onWorkspaceMcpJoinRequestDeny: requestId => ({ denied: requestStore.deny(requestId) }),
    })

    try {
      await uiServer.start()
      transport = new StdioClientTransport({
        command: process.execPath,
        args: ['run', resolve('scripts/workspaceMcpStdio.ts')],
        cwd: process.cwd(),
        env: {
          ...process.env,
          MCP_PORT: String(mcpPort),
          OPENMCP_WEBUI_PORT: String(uiServer.getListeningPort()),
          OPENMCP_PROJECT_ROOT: process.cwd(),
        },
        stderr: 'pipe',
      })
      await client.connect(transport)
      const tools = await client.listTools()
      expect(tools.tools.some(tool => tool.name === 'workspace_request_join')).toBe(true)
      const requestPromise = client.callTool({
        name: 'workspace_request_join',
        arguments: {
          id: 'vscode-request-e2e',
          provider: 'vscode-copilot',
          displayName: 'Copilot request E2E',
        },
      })

      const baseUrl = `http://127.0.0.1:${uiServer.getListeningPort()}`
      let pending: Array<{ id: string; capabilities: string[] }> = []
      for (let attempt = 0; attempt < 30 && pending.length === 0; attempt++) {
        const response = await fetch(`${baseUrl}/api/workspace/mcp-join-requests`, {
          headers: { Origin: baseUrl },
        })
        expect(response.status).toBe(200)
        const body = await response.json() as { requests: Array<{ id: string; capabilities: string[] }> }
        pending = body.requests
        if (pending.length === 0) await new Promise(resolve => setTimeout(resolve, 100))
      }
      expect(pending).toHaveLength(1)
      expect(pending[0]?.capabilities).toEqual(['workspace.read'])

      const approval = await fetch(`${baseUrl}/api/workspace/mcp-join-requests/approve`, {
        method: 'POST',
        headers: { Origin: baseUrl, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          requestId: pending[0]?.id,
          capabilities: ['workspace.read'],
        }),
      })
      expect(approval.status).toBe(200)
      const joined = await requestPromise
      expect(joined.isError).not.toBe(true)
      const text = getToolText(joined)
      const registration = JSON.parse(text ?? '{}') as {
        participant?: { id?: string }
        accessToken?: string
      }
      expect(registration.accessToken).toBeTruthy()
      expect(registration.participant?.id).toBe('vscode-request-e2e')

      const canvas = await client.callTool({
        name: 'workspace_canvas_get_register',
        arguments: { accessToken: registration.accessToken },
      })
      expect(canvas.isError).not.toBe(true)
    } finally {
      await client.close()
      if (transport) await transport.close()
      await httpServer.stop()
      uiServer.stop()
      rmSync(directory, { recursive: true, force: true })
    }
  }, 30_000)

  test('bootstraps a participant from the terminal before an MCP host is connected', async () => {
    const mcpPort = await getAvailablePort()
    const directory = mkdtempSync(join(tmpdir(), 'workspace-mcp-bootstrap-test-'))
    const accessStore = new WorkspaceMCPAccessStore(directory)
    const requestStore = new WorkspaceMCPJoinRequestStore()
    const httpServer = new MCPSSEServer({
      port: mcpPort,
      allowedToolNames: WORKSPACE_IDE_MCP_TOOL_NAMES,
      allowLoopbackOriginsOnly: true,
      workspaceAccessRequired: true,
      workspaceAccessStore: accessStore,
    })
    const uiServer = new WebUIServer(0, '127.0.0.1')
    let child: ReturnType<typeof Bun.spawn> | undefined
    uiServer.setHandlers({
      onWorkspaceMcpJoinRequestsRequest: () => requestStore.listPending(),
      onWorkspaceMcpJoinRequestCreate: request => requestStore.create(request),
      onWorkspaceMcpJoinRequestPoll: (requestId, requestSecret) =>
        requestStore.poll(requestId, requestSecret),
      onWorkspaceMcpJoinRequestApprove: async (requestId, capabilities) => {
        await httpServer.start()
        return requestStore.approve(
          requestId,
          capabilities as Parameters<WorkspaceMCPJoinRequestStore['approve']>[1],
          (identity, granted) => accessStore.createAccess(identity, granted),
        )
      },
      onWorkspaceMcpJoinRequestDeny: requestId => ({ denied: requestStore.deny(requestId) }),
    })

    try {
      await uiServer.start()
      child = Bun.spawn([
        process.execPath,
        'run',
        resolve('scripts/workspaceMcpStdio.ts'),
        '--bootstrap',
        '--id',
        'terminal-bootstrap-e2e',
      ], {
        cwd: process.cwd(),
        env: {
          ...process.env,
          MCP_PORT: String(mcpPort),
          OPENMCP_WEBUI_PORT: String(uiServer.getListeningPort()),
          OPENMCP_PROJECT_ROOT: process.cwd(),
        },
        stdout: 'pipe',
        stderr: 'pipe',
      })

      const baseUrl = `http://127.0.0.1:${uiServer.getListeningPort()}`
      let pending: Array<{ id: string; participantId: string; capabilities: string[] }> = []
      for (let attempt = 0; attempt < 50 && pending.length === 0; attempt++) {
        const response = await fetch(`${baseUrl}/api/workspace/mcp-join-requests`, {
          headers: { Origin: baseUrl },
        })
        expect(response.status).toBe(200)
        const body = await response.json() as { requests: typeof pending }
        pending = body.requests
        if (pending.length === 0) await new Promise(resolve => setTimeout(resolve, 100))
      }
      expect(pending).toMatchObject([{
        participantId: 'terminal-bootstrap-e2e',
        capabilities: ['workspace.read'],
      }])

      const approval = await fetch(`${baseUrl}/api/workspace/mcp-join-requests/approve`, {
        method: 'POST',
        headers: { Origin: baseUrl, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          requestId: pending[0]?.id,
          capabilities: ['workspace.read'],
        }),
      })
      expect(approval.status).toBe(200)
      const stdoutStream = child.stdout
      const stderrStream = child.stderr
      if (!(stdoutStream instanceof ReadableStream) || !(stderrStream instanceof ReadableStream)) {
        throw new Error('Workspace MCP bootstrap did not expose piped process output.')
      }
      const [exitCode, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(stdoutStream).text(),
        new Response(stderrStream).text(),
      ])
      expect(exitCode).toBe(0)
      expect(stderr).toContain('Aprueba o rechaza los permisos')
      const registration = JSON.parse(stdout) as {
        participant?: { id?: string }
        accessToken?: string
      }
      expect(registration.participant?.id).toBe('terminal-bootstrap-e2e')
      expect(registration.accessToken).toBeTruthy()
    } finally {
      if (child && child.exitCode === null) child.kill()
      await httpServer.stop()
      uiServer.stop()
      rmSync(directory, { recursive: true, force: true })
    }
  }, 30_000)

  test('loads tools before an invitation and forwards authenticated calls to the existing endpoint', async () => {
    const port = await getAvailablePort()
    const directory = mkdtempSync(join(tmpdir(), 'workspace-mcp-stdio-test-'))
    const accessStore = new WorkspaceMCPAccessStore(directory)
    const httpServer = new MCPSSEServer({
      port,
      allowedToolNames: WORKSPACE_IDE_MCP_TOOL_NAMES,
      allowLoopbackOriginsOnly: true,
      workspaceAccessRequired: true,
      workspaceAccessStore: accessStore,
    })
    const client = new Client({ name: 'workspace-mcp-stdio-test', version: '1.0.0' })
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ['run', resolve('scripts/workspaceMcpStdio.ts')],
      cwd: process.cwd(),
      env: {
        ...process.env,
        MCP_PORT: String(port),
        OPENMCP_PROJECT_ROOT: process.cwd(),
      },
      stderr: 'pipe',
    })

    try {
      await client.connect(transport)
      const tools = await client.listTools()
      expect(tools.tools.some(tool => tool.name === 'workspace_join')).toBe(true)
      expect(tools.tools.find(tool => tool.name === 'workspace_join')?.inputSchema.oneOf).toBeDefined()

      const unavailable = await client.callTool({
        name: 'workspace_canvas_get_register',
        arguments: { accessToken: 'not-yet-paired' },
      })
      expect(unavailable.isError).toBe(true)
      expect(getToolText(unavailable)).toContain('Enable MCP Web mode')

      await httpServer.start()
      const invite = accessStore.createInvite(['workspace.read'])
      const joined = await client.callTool({
        name: 'workspace_join',
        arguments: {
          id: 'vscode-stdio-test',
          provider: 'vscode-copilot',
          displayName: 'VS Code stdio test',
          pairingCode: invite.code,
        },
      })
      expect(joined.isError).not.toBe(true)
      const registrationText = getToolText(joined)
      expect(registrationText).toBeTruthy()
      const registration = JSON.parse(registrationText ?? '{}') as { accessToken?: string }
      expect(registration.accessToken).toBeTruthy()

      const canvas = await client.callTool({
        name: 'workspace_canvas_get_register',
        arguments: { accessToken: registration.accessToken },
      })
      expect(canvas.isError).not.toBe(true)
      expect(getToolText(canvas)).toBeTruthy()
    } finally {
      await client.close()
      await httpServer.stop()
      rmSync(directory, { recursive: true, force: true })
    }
  }, 30_000)
})
