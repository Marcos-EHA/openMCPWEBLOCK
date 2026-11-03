import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { createHash } from 'node:crypto'
import { resolve } from 'node:path'
import {
  CallToolResultSchema,
  CallToolRequestSchema,
  type CallToolResult,
  ListToolsRequestSchema,
  type Tool,
} from '@modelcontextprotocol/sdk/types.js'
import { MCP_PORT } from '../src/services/mcpServer/mcpPort.js'

const endpointOrigin = `http://127.0.0.1:${MCP_PORT}`
const workspaceUiPort = Number(process.env.OPENMCP_WEBUI_PORT ?? 3007)
if (!Number.isInteger(workspaceUiPort) || workspaceUiPort < 1 || workspaceUiPort > 65535) {
  throw new Error('OPENMCP_WEBUI_PORT must be an integer between 1 and 65535.')
}
const workspaceUiOrigin = `http://127.0.0.1:${workspaceUiPort}`
let workspaceProjectRoot: string | undefined

export function configureWorkspaceProjectRoot(
  options: {
    configuredRoot?: string
    getCurrentDirectory?: () => string
    changeDirectory?: (path: string) => void
  } = {},
): string {
  const configuredRoot = options.configuredRoot ?? process.env.OPENMCP_PROJECT_ROOT
  try {
    const root = resolve(configuredRoot?.trim() || (options.getCurrentDirectory ?? (() => process.cwd()))())
    if (configuredRoot?.trim()) {
      const changeDirectory = options.changeDirectory ?? (path => process.chdir(path))
      changeDirectory(root)
    }
    workspaceProjectRoot = root
    return root
  } catch (error) {
    throw new Error(
      'OpenMCP Workspace MCP could not resolve its project directory. ' +
      'Set OPENMCP_PROJECT_ROOT in the MCP server configuration to the workspace folder and reconnect.',
      { cause: error },
    )
  }
}

async function createLocalTools(): Promise<Tool[]> {
  const [
    { getWorkspaceMCPTools },
    { WORKSPACE_MCP_CAPABILITIES },
    { WORKSPACE_IDE_MCP_TOOL_NAMES },
    { workspaceMCPInputSchema },
  ] = await Promise.all([
    import('../src/services/collaboration/WorkspaceMCPTools.js'),
    import('../src/services/collaboration/WorkspaceMCPAccessStore.js'),
    import('../src/services/mcpServer/WorkspaceMCPToolNames.js'),
    import('../src/services/mcpServer/workspaceMCPInputSchema.js'),
  ])
  const allowedToolNames = new Set<string>(WORKSPACE_IDE_MCP_TOOL_NAMES)
  return [
    ...getWorkspaceMCPTools()
      .filter(tool => allowedToolNames.has(tool.name) &&
        tool.name !== 'workspace_request_join' && tool.name !== 'workspace_poll_join_request')
      .map<Tool>(tool => ({
        name: tool.name,
        description: tool.description,
        inputSchema: workspaceMCPInputSchema(tool.name, tool.inputSchema) as Tool['inputSchema'],
      })),
    {
      name: 'workspace_request_join',
      description:
        'Request voluntary registration with the running local Workspace. Call only when the user asks this agent to join. ' +
        'Workspace shows the declared identity and requested permissions for explicit approval; this tool waits and grants nothing by itself. ' +
        'If this ID already has active access, no duplicate request is created; reconnect the client holding that grant or revoke it before requesting again. ' +
        'The default permission is read-only Workspace access.',
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'Stable provider-prefixed participant ID, such as vscode-copilot.' },
          provider: { type: 'string', description: 'Agent or IDE provider, such as vscode-copilot.' },
          displayName: { type: 'string', description: 'Human-readable participant name shown to the Workspace owner.' },
          capabilities: {
            type: 'array',
            items: { type: 'string', enum: [...WORKSPACE_MCP_CAPABILITIES] },
            description: 'Optional requested permissions. Defaults to workspace.read; Workspace owner approves the granted subset.',
          },
        },
        required: ['id', 'provider', 'displayName'],
      },
    } satisfies Tool,
  ]
}

async function postWorkspaceUi(path: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
  let response: Response
  try {
    response = await fetch(`${workspaceUiOrigin}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(5000),
    })
  } catch (error) {
    throw new Error(
      'The local Workspace UI is unavailable. Open Workspace in the existing OpenMCP process, then retry.',
      { cause: error },
    )
  }
  const result = await response.json() as Record<string, unknown>
  if (!response.ok) {
    throw new Error(typeof result.error === 'string' ? result.error : `Workspace UI returned HTTP ${response.status}.`)
  }
  return result
}

async function requestWorkspaceJoin(
  args: Record<string, unknown>,
  onRequestCreated?: () => void,
): Promise<CallToolResult> {
  const result = await postWorkspaceUi('/api/workspace/mcp-join-requests/create', {
    participantId: args.id,
    provider: args.provider,
    displayName: args.displayName,
    ...(args.capabilities !== undefined ? { capabilities: args.capabilities } : {}),
  })
  if (typeof result.requestId !== 'string' || typeof result.requestSecret !== 'string' ||
    typeof result.expiresAt !== 'number') {
    throw new Error('Workspace returned an invalid join-request ticket.')
  }
  onRequestCreated?.()

  while (Date.now() < result.expiresAt) {
    const status = await postWorkspaceUi('/api/workspace/mcp-join-requests/poll', {
      requestId: result.requestId,
      requestSecret: result.requestSecret,
    })
    if (status.status === 'denied') {
      throw new Error(status.reason === 'already-authorized'
        ? 'This participant already has an active Workspace grant, so the duplicate request was closed. ' +
          'The existing token remains with the client that completed pairing and cannot be recovered by this adapter. ' +
          'Reconnect that client, or revoke its grant in Workspace settings before requesting access again.'
        : status.reason === 'sentinel'
          ? 'Sentinel Gemini denied this Workspace join request.'
          : status.reason === 'review-failed'
            ? 'Sentinel could not review this Workspace join request; no access was granted.'
            : 'The Workspace owner denied this join request.')
    }
    if (status.status === 'expired') {
      throw new Error('The Workspace join request expired before it was approved.')
    }
    if (status.status === 'approved') {
      if (typeof status.accessToken !== 'string') {
        throw new Error('Workspace approved the request but did not return an access token.')
      }
      const joined = await callWorkspaceTool('workspace_join', { accessToken: status.accessToken })
      if (joined.isError) return joined
      const text = joined.content.find(item => item.type === 'text')
      if (!text || text.type !== 'text') {
        throw new Error('Workspace joined the participant but returned no registration details.')
      }
      const registration = JSON.parse(text.text) as Record<string, unknown>
      return {
        ...joined,
        content: [{
          type: 'text',
          text: JSON.stringify({ ...registration, accessToken: status.accessToken }),
        }],
      }
    }
    await new Promise(resolve => setTimeout(resolve, 1000))
  }
  throw new Error('The Workspace join request timed out. Ask Workspace to send a new request.')
}

function parseBootstrapArguments(
  argv: string[],
  workspaceMcpCapabilities: readonly string[],
): Record<string, unknown> {
  const options = new Map<string, string>()
  for (let index = 0; index < argv.length; index++) {
    const option = argv[index]
    if (option === '--bootstrap' || option === '--help') continue
    if (!['--id', '--provider', '--name', '--capabilities'].includes(option ?? '') ||
      !argv[index + 1] || argv[index + 1]!.startsWith('--')) {
      throw new Error(`Unknown or incomplete bootstrap option "${option ?? ''}".`)
    }
    options.set(option!, argv[++index]!)
  }
  if (argv.includes('--help')) {
    return { help: true }
  }
  const workspaceId = createHash('sha256')
    .update((workspaceProjectRoot ?? resolve(process.cwd())).toLowerCase())
    .digest('hex')
    .slice(0, 12)
  const args: Record<string, unknown> = {
    id: options.get('--id') ?? `workspace-bootstrap-${workspaceId}`,
    provider: options.get('--provider') ?? 'vscode-copilot',
    displayName: options.get('--name') ?? 'Agente de código (bootstrap)',
  }
  const capabilities = options.get('--capabilities')
  if (capabilities !== undefined) {
    const requested = capabilities.split(',').map(capability => capability.trim()).filter(Boolean)
    if (requested.length === 0 || requested.some(capability =>
      !workspaceMcpCapabilities.includes(capability))) {
      throw new Error(`Capabilities must be selected from: ${workspaceMcpCapabilities.join(', ')}.`)
    }
    args.capabilities = requested
  }
  return args
}

export async function runWorkspaceMcpBootstrap(argv = process.argv.slice(2)): Promise<void> {
  configureWorkspaceProjectRoot()
  const { WORKSPACE_MCP_CAPABILITIES } =
    await import('../src/services/collaboration/WorkspaceMCPAccessStore.js')
  const args = parseBootstrapArguments(argv, WORKSPACE_MCP_CAPABILITIES)
  if ('help' in args) {
    console.log([
      'Request Workspace MCP access without an MCP host connection.',
      'The request still requires approval in the already-running Workspace.',
      '',
      'Usage: bun run scripts/workspaceMcpStdio.ts --bootstrap [options]',
      '  --id <id>                     Participant ID (default: stable ID for this folder)',
      '  --provider <name>             Provider label (default: vscode-copilot)',
      '  --name <name>                 Display name',
      '  --capabilities <list>         Comma-separated requested permissions (default: workspace.read)',
    ].join('\n'))
    return
  }
  const result = await requestWorkspaceJoin(args, () => {
    console.error('Solicitud enviada. Aprueba o rechaza los permisos en el Workspace abierto.')
  })
  const text = result.content.find(item => item.type === 'text')
  if (!text || text.type !== 'text') {
    throw new Error('Workspace completed the bootstrap without returning registration details.')
  }
  if (result.isError) throw new Error(text.text)
  console.log(text.text)
}

async function callWorkspaceTool(name: string, args: Record<string, unknown>): Promise<CallToolResult> {
  let healthResponse: Response
  try {
    healthResponse = await fetch(`${endpointOrigin}/relay/status`, {
      signal: AbortSignal.timeout(1000),
    })
  } catch {
    throw new Error(
      'The application MCP endpoint is not active. Enable MCP Web mode in the existing OpenMCP process, then retry.',
    )
  }
  const health = healthResponse.ok
    ? await healthResponse.json() as { available?: unknown }
    : undefined
  if (health?.available !== true) {
    throw new Error(
      'The application MCP endpoint is not active. Enable MCP Web mode in the existing OpenMCP process, then retry.',
    )
  }

  const client = new Client({ name: 'openmcp-workspace-vscode-stdio', version: '1.0.0' })
  const transport = new StreamableHTTPClientTransport(new URL(`${endpointOrigin}/mcp`))
  try {
    await client.connect(transport)
    const result = await client.callTool({ name, arguments: args })
    const callToolResult = CallToolResultSchema.safeParse(result)
    if (!callToolResult.success) {
      throw new Error('The OpenMCP Workspace endpoint returned an unsupported task-mode tool result.')
    }
    return callToolResult.data
  } finally {
    try {
      await client.close()
    } catch (error) {
      console.error('[openmcp-workspace] Could not close the temporary HTTP session:', error)
    }
  }
}

export async function startWorkspaceMcpStdioServer(): Promise<void> {
  configureWorkspaceProjectRoot()
  const localTools = await createLocalTools()
  const server = new Server(
    { name: 'openmcp-workspace', version: '1.0.0' },
    { capabilities: { tools: {} } },
  )

  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: localTools }))
  server.setRequestHandler(CallToolRequestSchema, async request => {
    const tool = localTools.find(candidate => candidate.name === request.params.name)
    if (!tool) {
      return {
        content: [{ type: 'text', text: `Unknown Workspace tool: ${request.params.name}` }],
        isError: true,
      }
    }
    try {
      if (tool.name === 'workspace_request_join') {
        return await requestWorkspaceJoin(request.params.arguments ?? {})
      }
      return await callWorkspaceTool(tool.name, request.params.arguments ?? {})
    } catch (error) {
      return {
        content: [{
          type: 'text',
          text: error instanceof Error ? error.message : String(error),
        }],
        isError: true,
      }
    }
  })

  await server.connect(new StdioServerTransport())
}

if (import.meta.main) {
  if (process.argv.includes('--bootstrap')) {
    await runWorkspaceMcpBootstrap()
  } else {
    await startWorkspaceMcpStdioServer()
  }
}
