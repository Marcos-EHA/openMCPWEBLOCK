/**
 * MCPSSEServer — MCP Server over StreamableHTTP + SSE fallback for SuperAssistant.
 *
 * This server exposes openMCPWEBLOCK's tools (Read, Bash, Edit, Write, etc.)
 * via the standard MCP protocol, allowing SA or any MCP client
 * to connect and execute tools.
 *
 * Supports two transports:
 *   StreamableHTTP (preferred) — POST /mcp (request/response in same HTTP transaction)
 *   SSE (legacy)              — GET /sse + POST /messages
 *
 * StreamableHTTP is required for Chrome MV3 Service Workers which cannot
 * maintain persistent SSE connections.
 *
 * Usage:
 *   const server = new MCPSSEServer({ port: 9334 });
 *   server.registerTools(tools);
 *   await server.start();
 */

import { createServer, type IncomingMessage, type ServerResponse } from 'http'
import { randomUUID } from 'crypto'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { SSEServerTransport } from '@modelcontextprotocol/sdk/server/sse.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import {
  CallToolRequestSchema,
  type CallToolResult,
  ListToolsRequestSchema,
  isInitializeRequest,
} from '@modelcontextprotocol/sdk/types.js'
import { URL } from 'url'
import { getOpenWeblockCoreTools } from './ToolAdapter.js'
import { getSentinelMCPTools } from './SentinelMCPTools.js'
import {
  getBridgeDiagnosticsMCPTools,
  getCompactBridgeDiagnosticsMetadata,
} from './BridgeDiagnosticsMCPTools.js'
import { MCP_PORT } from './mcpPort.js'
import { sharedActivityJournal } from '../observability/SharedActivityJournal.js'
import { initializeSharedActivitySources } from '../observability/SharedActivitySources.js'
import { workspaceContextJournal, getWorkspaceContextMCPTools } from '../webRelay/WorkspaceContextJournal.js'
import {
  getWorkspaceMCPAccessStore,
  type WorkspaceMCPAccessStore,
  type WorkspaceMCPCapability,
} from '../collaboration/WorkspaceMCPAccessStore.js'
import { workspaceParticipants } from '../collaboration/WorkspaceParticipants.js'
import { workspaceMCPInputSchema } from './workspaceMCPInputSchema.js'

const EXECUTION_DIAGNOSTICS_ENABLED = true
const EXECUTION_DIAGNOSTIC_COLLECTOR = 'http://127.0.0.1:3011/v1/execution-diagnostic'
let nextDiagnosticDispatchId = 0

function recordToolDispatchDiagnostic(
  event: string,
  fields: {
    dispatcherId: string
    toolName: string
    commandPresent: boolean
    argumentKeys: string[]
  },
): void {
  if (!EXECUTION_DIAGNOSTICS_ENABLED) return

  const payload = {
    timestamp: new Date().toISOString(),
    event,
    ...fields,
    executionIdPresent: false,
    executionKeyPresent: false,
  }
  void fetch(EXECUTION_DIAGNOSTIC_COLLECTOR, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
    body: JSON.stringify(payload),
    credentials: 'omit',
    cache: 'no-store',
    signal: AbortSignal.timeout(1500),
  }).catch(() => undefined)
}

// ─── Types ──────────────────────────────────────────────────────────

export interface MCPSSEServerOptions {
  port?: number
  hostname?: string
  allowedToolNames?: readonly string[]
  allowLoopbackOriginsOnly?: boolean
  allowTrustedChromeExtensionOrigins?: boolean
  workspaceAccessRequired?: boolean
  workspaceAccessStore?: WorkspaceMCPAccessStore
}

export interface ToolDefinition {
  name: string
  description: string
  inputSchema: Record<string, unknown>  // JSON Schema format
  execute: (args: Record<string, unknown>, context?: { signal?: AbortSignal }) => Promise<
    string | Pick<CallToolResult, 'content' | 'isError'>
  >
}

function isLoopbackOrigin(origin: string): boolean {
  try {
    const parsed = new URL(origin)
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
      ['localhost', '127.0.0.1', '::1', '[::1]'].includes(parsed.hostname)
  } catch {
    return false
  }
}

function getChromeExtensionId(origin: string): string | null {
  const match = /^chrome-extension:\/\/([a-p]{32})$/u.exec(origin)
  return match?.[1] ?? null
}

interface RelayMessage {
  type: 'prompt' | 'response'
  text: string
  platform?: string
  timestamp: number
}

// ─── Server ─────────────────────────────────────────────────────────

export class MCPSSEServer {
  private port: number
  private hostname: string
  private httpServer: ReturnType<typeof createServer> | null = null
  private sseTransports: Map<string, SSEServerTransport> = new Map()
  private streamableTransports: Map<string, StreamableHTTPServerTransport> = new Map()
  private lastStreamableSessionId: string | null = null
  private tools: ToolDefinition[] = []
  private allowedToolNames: ReadonlySet<string> | undefined
  private allowLoopbackOriginsOnly: boolean
  private allowTrustedChromeExtensionOrigins: boolean
  private trustedChromeExtensionIds = new Set<string>()
  private workspaceAccessRequired: boolean
  private workspaceAccessStore?: WorkspaceMCPAccessStore
  private isRunning = false

  // Relay channel for TUI ↔ browser communication
  private pendingPrompt: RelayMessage | null = null
  private pendingResponse: RelayMessage | null = null
  private responseResolvers: Array<(msg: RelayMessage) => void> = []

  constructor(options?: MCPSSEServerOptions) {
    this.port = options?.port ?? MCP_PORT
    this.hostname = options?.hostname ?? '127.0.0.1'
    this.allowedToolNames = options?.allowedToolNames
      ? new Set(options.allowedToolNames)
      : undefined
    this.allowLoopbackOriginsOnly = options?.allowLoopbackOriginsOnly === true
    this.allowTrustedChromeExtensionOrigins = options?.allowTrustedChromeExtensionOrigins === true
    this.workspaceAccessRequired = options?.workspaceAccessRequired === true
    this.workspaceAccessStore = options?.workspaceAccessStore
    if (this.workspaceAccessRequired &&
      (!this.allowLoopbackOriginsOnly ||
        !['localhost', '127.0.0.1', '::1', '[::1]'].includes(this.hostname))) {
      throw new Error('Workspace MCP access control requires a loopback-only host and origin policy.')
    }
    // Pre-register openweblock core tools so server is immediately operational
    this.registerTools([
      ...getOpenWeblockCoreTools() as unknown as ToolDefinition[],
      ...getSentinelMCPTools(),
      ...getBridgeDiagnosticsMCPTools(),
      ...getWorkspaceContextMCPTools() as ToolDefinition[],
    ])
  }

  /**
   * Register tools from openMCPWEBLOCK for MCP clients to use.
   * Merges with existing tools so core tools are preserved.
   */
  registerTools(tools: ToolDefinition[]): void {
    const existing = new Map<string, ToolDefinition>()
    for (const t of this.tools) {
      existing.set(t.name, t)
    }
    for (const t of tools) {
      existing.set(t.name, t)
    }
    // Ensure built-in relay tools are registered
    if (!existing.has('relay_get_pending_prompt')) {
      existing.set('relay_get_pending_prompt', {
        name: 'relay_get_pending_prompt',
        description: 'Check if there is a pending prompt from openclaude TUI to send to the AI',
        inputSchema: { type: 'object', properties: {} },
        execute: async () => {
          if (this.pendingPrompt) {
            const p = this.pendingPrompt
            this.pendingPrompt = null
            return JSON.stringify(p)
          }
          return JSON.stringify({ type: 'none' })
        },
      })
    }
    if (!existing.has('relay_send_response')) {
      existing.set('relay_send_response', {
        name: 'relay_send_response',
        description: 'Send the AI response from the browser back to openclaude TUI',
        inputSchema: {
          type: 'object',
          properties: {
            text: { type: 'string', description: 'The AI response text' },
            platform: { type: 'string', description: 'Platform name' },
          },
          required: ['text'],
        },
        execute: async (args: Record<string, unknown>) => {
          const msg: RelayMessage = {
            type: 'response',
            text: String(args.text || ''),
            platform: String(args.platform || 'unknown'),
            timestamp: Date.now(),
          }
          this.pendingResponse = msg
          for (const r of this.responseResolvers) r(msg)
          this.responseResolvers = []
          return 'Response received by openclaude'
        },
      })
    }
    this.tools = Array.from(existing.values())
  }

  private getAvailableTools(): ToolDefinition[] {
    const allowedToolNames = this.allowedToolNames
    const tools = allowedToolNames
      ? this.tools.filter(tool => allowedToolNames.has(tool.name))
      : this.tools
    if (!this.workspaceAccessRequired) return tools
    return tools.map(tool => tool.name.startsWith('workspace_')
      ? { ...tool, inputSchema: workspaceMCPInputSchema(tool.name, tool.inputSchema) }
      : tool)
  }

  private getWorkspaceAccessStore(): WorkspaceMCPAccessStore {
    return this.workspaceAccessStore ?? getWorkspaceMCPAccessStore()
  }

  private revokeIssuedAccess(participantId: string): string | undefined {
    try {
      this.getWorkspaceAccessStore().revoke(participantId)
      return undefined
    } catch (error) {
      return error instanceof Error ? error.message : String(error)
    }
  }

  private workspaceCapability(toolName: string): WorkspaceMCPCapability | undefined {
    if (toolName === 'workspace_safe_status') return 'workspace.safe_read'
    if (toolName === 'workspace_get_overview' || toolName === 'workspace_inspect_participant' ||
      toolName.startsWith('workspace_canvas_read_') ||
      toolName === 'workspace_canvas_get_register' || toolName === 'workspace_canvas_get_ideas') {
      return 'workspace.read'
    }
    if (toolName === 'workspace_get_state' || toolName === 'workspace_update_presence' ||
      toolName === 'workspace_assign_task' || toolName === 'workspace_poll_tasks' ||
      toolName === 'workspace_complete_task' ||
      toolName === 'workspace_post_message' || toolName === 'workspace_read_messages') {
      return 'workspace.collaborate'
    }
    if (toolName === 'workspace_list_instances' || toolName === 'workspace_inspect_instance') {
      return 'instances.inspect'
    }
    if (toolName === 'workspace_send_instance_prompt') return 'instances.interact'
    if (toolName === 'workspace_list_local_conversations' ||
      toolName === 'workspace_read_linked_conversation') return 'conversations.read'
    if (toolName === 'workspace_open_local_conversation' ||
      toolName === 'workspace_send_local_prompt') return 'conversations.interact'
    if (toolName === 'workspace_context_info' || toolName === 'workspace_context_read' ||
      toolName === 'workspace_context_search' || toolName === 'workspace_context_capture_status') {
      return 'workspace.read'
    }
    if (toolName === 'workspace_context_capture' || toolName === 'workspace_task_trace') {
      return 'workspace.collaborate'
    }
    if (toolName === 'workspace_canvas_set_acta_approval') return 'canvas.approve'
    if (toolName === 'workspace_canvas_report_component') return 'canvas.write'
    if (toolName.startsWith('workspace_canvas_')) return 'canvas.write'
    return undefined
  }

  private authorizeWorkspaceCall(
    toolName: string,
    args: Record<string, unknown>,
  ): {
    args: Record<string, unknown>
    participantId?: string
    linkedConversationId?: string
  } {
    if (toolName === 'workspace_join' || toolName === 'workspace_request_join' ||
      toolName === 'workspace_poll_join_request') return { args }
    if (!toolName.startsWith('workspace_')) return { args }
    const access = this.getWorkspaceAccessStore().authenticate(args.accessToken)
    if (!access) throw new Error('Workspace access is missing, invalid, or revoked. Pair this client again from Workspace.')
    const capability = this.workspaceCapability(toolName)
    if (!capability) throw new Error(`Workspace tool "${toolName}" has no permission policy and is disabled on this endpoint.`)
    if (!access.capabilities.includes(capability)) {
      throw new Error(`Workspace access denied: this participant was not granted "${capability}".`)
    }

    const forwardedArgs = { ...args }
    delete forwardedArgs.accessToken
    if (toolName === 'workspace_update_presence' || toolName === 'workspace_poll_tasks' ||
      toolName === 'workspace_complete_task' || toolName === 'workspace_post_message') {
      if (typeof forwardedArgs.id === 'string' && forwardedArgs.id !== access.participantId) {
        throw new Error('A paired participant may only act as its own participant ID.')
      }
      if (typeof forwardedArgs.participantId === 'string' &&
        forwardedArgs.participantId !== access.participantId) {
        throw new Error('A paired participant may only act as its own participant ID.')
      }
      if ('id' in forwardedArgs) forwardedArgs.id = access.participantId
      if ('participantId' in forwardedArgs) forwardedArgs.participantId = access.participantId
    }

    if (toolName === 'workspace_list_local_conversations' ||
      toolName === 'workspace_read_linked_conversation' ||
      toolName === 'workspace_open_local_conversation' ||
      toolName === 'workspace_send_local_prompt') {
      const link = access.linkedConversation
      if (!link) throw new Error('Link one exact local conversation to this participant in Workspace before using conversation tools.')
      if ((forwardedArgs.instanceId !== undefined &&
        forwardedArgs.instanceId !== link.instanceId) ||
        (forwardedArgs.conversationId !== undefined &&
          forwardedArgs.conversationId !== link.conversationId)) {
        throw new Error('This participant may only access its explicitly linked local conversation.')
      }
      forwardedArgs.instanceId = link.instanceId
      if (toolName !== 'workspace_list_local_conversations') {
        forwardedArgs.conversationId = link.conversationId
      }
      if (toolName === 'workspace_send_local_prompt') {
        if (!link.model) throw new Error('The linked conversation has no verified model; unlink and link it again in Workspace.')
        if (forwardedArgs.expectedModel !== undefined && forwardedArgs.expectedModel !== link.model) {
          throw new Error('The expected model does not match the model verified when Workspace linked this conversation.')
        }
        forwardedArgs.expectedModel = link.model
      }
    }
    if (toolName === 'workspace_inspect_instance' && forwardedArgs.includeConversation === true) {
      throw new Error('Conversation content is not available through generic instance inspection; link a specific local conversation with explicit permission instead.')
    }

    return {
      args: forwardedArgs,
      participantId: access.participantId,
      ...(access.linkedConversation ? {
        linkedConversationId: access.linkedConversation.conversationId,
      } : {}),
    }
  }

  // ─── Relay API (called from WebRelayProvider) ───────────────────

  sendPrompt(text: string, platform?: string): void {
    this.pendingPrompt = { type: 'prompt', text, platform, timestamp: Date.now() }
  }

  waitForResponse(timeoutMs: number = 120000): Promise<RelayMessage | null> {
    if (this.pendingResponse) {
      const resp = this.pendingResponse
      this.pendingResponse = null
      return Promise.resolve(resp)
    }
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        const idx = this.responseResolvers.indexOf(resolve as any)
        if (idx >= 0) this.responseResolvers.splice(idx, 1)
        resolve(null)
      }, timeoutMs)
      this.responseResolvers.push((msg: RelayMessage) => {
        clearTimeout(timer)
        resolve(msg)
      })
    })
  }

  // ─── Create a low-level Server for each SSE connection ────────

  private createServerForConnection(): Server {
    const server = new Server(
      { name: 'openMCPWEBLOCK', version: '0.7.0' },
      { capabilities: { tools: {} } }
    )

    // Handle tools/list
    server.setRequestHandler(ListToolsRequestSchema, async () => {
      return {
        tools: this.getAvailableTools().map(t => ({
          name: t.name,
          description: t.description,
          inputSchema: t.inputSchema as any,
        })),
      }
    })

    // Handle tools/call
    server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
      const { name, arguments: args } = request.params
      const inputArgs = args && typeof args === 'object' && !Array.isArray(args)
        ? args as Record<string, unknown>
        : {}
      const argumentKeys = Object.keys(inputArgs)
      const diagnosticFields = {
        dispatcherId: `mcp-dispatch-${++nextDiagnosticDispatchId}`,
        toolName: name,
        commandPresent: Object.prototype.hasOwnProperty.call(inputArgs, 'command'),
        argumentKeys,
      }
      recordToolDispatchDiagnostic('MCP_TOOL_DISPATCHER_INPUT', diagnosticFields)
      const tool = this.getAvailableTools().find(t => t.name === name)
      if (!tool) {
        return {
          content: [{ type: 'text', text: `Unknown tool: ${name}` }],
          isError: true,
        }
      }
      const startedAt = Date.now()
      const isActivityQuery = name === 'openmcp_read_activity' || name === 'openmcp_watch_activity'
      const isJoinRequestTool = name === 'workspace_request_join' ||
        name === 'workspace_poll_join_request'
      const isWorkspaceContextQuery = name.startsWith('workspace_context_') ||
        name === 'workspace_task_trace' ||
        name === 'workspace_list_local_conversations' ||
        name === 'workspace_read_linked_conversation' ||
        name === 'workspace_open_local_conversation' ||
        name === 'workspace_send_local_prompt'
      const shouldRecordContext = !isActivityQuery && !isWorkspaceContextQuery && !isJoinRequestTool
      const contextCallId = randomUUID()
      const contextGeneration = workspaceContextJournal.getGeneration()
      const safeArgs = { ...inputArgs }
      delete safeArgs.accessToken
      delete safeArgs.pairingCode
      delete safeArgs.requestSecret
      let callArgs = inputArgs
      let issuedAccess: {
        participantId: string
        token: string
        capabilities: WorkspaceMCPCapability[]
      } | undefined
      let resumedAccess: {
        participantId: string
        capabilities: WorkspaceMCPCapability[]
      } | undefined
      let linkedConversationId: string | undefined
      if (this.workspaceAccessRequired) {
        try {
          if (name === 'workspace_join') {
            if (inputArgs.pairingCode !== undefined && inputArgs.accessToken !== undefined) {
              throw new Error('Provide either pairingCode for a new connection or accessToken to reconnect, not both.')
            }
            if (inputArgs.pairingCode !== undefined) {
              const participantId = typeof inputArgs.id === 'string' ? inputArgs.id.trim() : ''
              if (workspaceParticipants.listParticipants().some(participant => participant.id === participantId)) {
                throw new Error('This participant ID is already in use; choose a new ID before pairing.')
              }
              const { access, token } = this.getWorkspaceAccessStore().redeem(inputArgs.pairingCode, {
                participantId: inputArgs.id,
                provider: inputArgs.provider,
                displayName: inputArgs.displayName,
              })
              issuedAccess = {
                participantId: access.participantId,
                token,
                capabilities: access.capabilities,
              }
              callArgs = { ...inputArgs, capabilities: access.capabilities }
            } else {
              const access = this.getWorkspaceAccessStore().authenticate(inputArgs.accessToken)
              if (!access) throw new Error('Workspace reconnect token is missing, invalid, or revoked.')
              resumedAccess = {
                participantId: access.participantId,
                capabilities: access.capabilities,
              }
              callArgs = {
                id: access.participantId,
                provider: access.provider,
                displayName: access.displayName,
                capabilities: access.capabilities,
              }
            }
          } else {
            const authorized = this.authorizeWorkspaceCall(name, inputArgs)
            callArgs = authorized.args
            linkedConversationId = authorized.linkedConversationId
          }
        } catch (error) {
          return {
            content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }],
            isError: true,
          }
        }
      }
      if (shouldRecordContext) {
        try {
          workspaceContextJournal.record({
            type: 'tool-call',
            source: 'mcp',
            role: 'tool',
            callId: contextCallId,
            toolName: name,
            arguments: safeArgs,
          }, contextGeneration)
        } catch (error) {
          const revokeError = issuedAccess
            ? this.revokeIssuedAccess(issuedAccess.participantId)
            : undefined
          const journalError = error instanceof Error ? error.message : String(error)
          return {
            content: [{
              type: 'text',
              text: `Tool was not executed because its call could not be saved to the enabled Workspace context journal: ${journalError}` +
                (revokeError ? ` Access cleanup also reported: ${revokeError}` : ''),
            }],
            isError: true,
          }
        }
      }
      let result: string | Pick<CallToolResult, 'content' | 'isError'>
      try {
        recordToolDispatchDiagnostic('MCP_TOOL_ADAPTER_ENTRY', diagnosticFields)
        if (!isActivityQuery) {
          sharedActivityJournal.append({
            source: 'mcp',
            event: 'mcp:tool-dispatch',
            details: {
              dispatcherId: diagnosticFields.dispatcherId,
              toolName: diagnosticFields.toolName,
              argumentKeys: diagnosticFields.argumentKeys.join(',').slice(0, 200),
            },
          })
        }
        const progressToken = extra?._meta?.progressToken ?? request.params._meta?.progressToken
        let progressTick = 0
        const progressHeartbeat = progressToken !== undefined && typeof extra?.sendNotification === 'function'
          ? setInterval(() => {
              progressTick += 1
              void extra.sendNotification({
                method: 'notifications/progress',
                params: {
                  progressToken,
                  progress: progressTick,
                  message: `Running ${name} (${Math.round((Date.now() - startedAt) / 1000)}s)`,
                },
              } as any).catch(() => undefined)
            }, 5000)
          : undefined
        try {
          result = await tool.execute(callArgs, { signal: extra?.signal })
        } finally {
          if (progressHeartbeat !== undefined) clearInterval(progressHeartbeat)
        }
        if (issuedAccess) {
          const participant = typeof result === 'string' ? JSON.parse(result) : result
          result = JSON.stringify({
            participant,
            accessToken: issuedAccess.token,
            capabilities: issuedAccess.capabilities,
            note: 'Store this token securely. It is shown only once and can be revoked in Workspace settings.',
          })
        } else if (resumedAccess) {
          const participant = typeof result === 'string' ? JSON.parse(result) : result
          result = JSON.stringify({
            participant,
            resumed: true,
            capabilities: resumedAccess.capabilities,
            note: 'Workspace participation resumed with the existing access token.',
          })
        } else if (linkedConversationId && name === 'workspace_list_local_conversations') {
          if (typeof result !== 'string') throw new Error('Unexpected local conversation response format.')
          const response = JSON.parse(result) as { conversations?: unknown[] }
          if (!Array.isArray(response.conversations)) {
            throw new Error('Local conversation detector returned an invalid response.')
          }
          const linked = response.conversations.filter(conversation =>
            conversation !== null && typeof conversation === 'object' &&
            (conversation as { id?: unknown }).id === linkedConversationId)
          if (linked.length === 0) {
            throw new Error('The linked conversation is no longer available in the local conversation index.')
          }
          result = JSON.stringify({ ...response, conversations: linked })
        }
        if (!isActivityQuery) {
          sharedActivityJournal.append({
            source: 'mcp',
            event: 'mcp:tool-complete',
            details: {
              dispatcherId: diagnosticFields.dispatcherId,
              toolName: diagnosticFields.toolName,
              durationMs: Date.now() - startedAt,
              success: typeof result === 'string' || result.isError !== true,
              resultType: typeof result === 'string' ? 'text' : 'structured',
            },
          })
        }
      } catch (err: any) {
        const revokeError = issuedAccess
          ? this.revokeIssuedAccess(issuedAccess.participantId)
          : undefined
        const errorText = `${err?.message ?? String(err)}` +
          (revokeError ? ` Access cleanup also reported: ${revokeError}` : '')
        if (!isActivityQuery) {
          sharedActivityJournal.append({
            source: 'mcp',
            event: 'mcp:tool-error',
            details: {
              dispatcherId: diagnosticFields.dispatcherId,
              toolName: diagnosticFields.toolName,
              durationMs: Date.now() - startedAt,
              errorName: err instanceof Error ? err.name : 'UnknownError',
            },
          })
        }
        if (shouldRecordContext) {
          try {
            workspaceContextJournal.record({
              type: 'tool-error',
              source: 'mcp',
              role: 'tool',
              callId: contextCallId,
              toolName: name,
              arguments: safeArgs,
              text: errorText,
              success: false,
              durationMs: Date.now() - startedAt,
            }, contextGeneration)
          } catch (journalError) {
            return {
              content: [{
                type: 'text',
                text: `Tool failed (${errorText}); its failure could not be saved to the Workspace context journal (${String(journalError)}).`,
              }],
              isError: true,
            }
          }
        }
        return { content: [{ type: 'text', text: `Error: ${errorText}` }], isError: true }
      }
      if (shouldRecordContext) {
        try {
          const contextResult = issuedAccess && typeof result === 'string'
            ? JSON.stringify({ ...JSON.parse(result), accessToken: '[redacted]' })
            : result
          workspaceContextJournal.record({
            type: 'tool-result',
            source: 'mcp',
            role: 'tool',
            callId: contextCallId,
            toolName: name,
            result: contextResult,
            success: typeof result === 'string' || result.isError !== true,
            durationMs: Date.now() - startedAt,
          }, contextGeneration)
        } catch (error) {
          const participantId = issuedAccess?.participantId
          const revokeError = participantId ? this.revokeIssuedAccess(participantId) : undefined
          if (participantId &&
            workspaceParticipants.listParticipants().some(item => item.id === participantId)) {
            try {
              workspaceParticipants.updatePresence({
                id: participantId,
                status: 'offline',
              })
            } catch (presenceError) {
              console.error(
                '[Workspace MCP] Could not mark an unreturned pairing offline:',
                presenceError instanceof Error ? presenceError.message : String(presenceError),
              )
            }
          }
          const journalError = error instanceof Error ? error.message : String(error)
          return {
            content: [{
              type: 'text',
              text: `Tool execution completed, but its result could not be saved to the enabled Workspace context journal: ${journalError}. ` +
                'The operation may have taken effect; inspect Workspace before retrying.' +
                (revokeError ? ` Pairing cleanup also reported: ${revokeError}` : ''),
            }],
            isError: true,
          }
        }
      }
      if (typeof result !== 'string') return result
      let finalResultText = result
      if (
        !name.startsWith('bridge_') &&
        finalResultText.startsWith('{') &&
        finalResultText.endsWith('}')
      ) {
        try {
          const candidateInstanceId =
            typeof callArgs.instanceId === 'string'
              ? callArgs.instanceId
              : typeof callArgs.agentId === 'string'
                ? callArgs.agentId
                : undefined
          const bridgeMeta = getCompactBridgeDiagnosticsMetadata(candidateInstanceId)
          if (bridgeMeta) {
            const parsed = JSON.parse(finalResultText)
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && !('_bridge_diagnostics' in parsed)) {
              finalResultText = JSON.stringify({
                ...parsed,
                _bridge_diagnostics: bridgeMeta,
              })
            }
          }
        } catch {
          // Never break execution for diagnostic metadata attachment.
        }
      }
      return { content: [{ type: 'text', text: finalResultText }] }
    })

    return server
  }

  // ─── HTTP Server ────────────────────────────────────────────────

  async start(): Promise<void> {
    if (this.isRunning) return
    await initializeSharedActivitySources()

    return new Promise((resolve, reject) => {
      this.httpServer = createServer((req, res) => {
        this.handleRequest(req, res).catch((err) => {
          console.error('[MCP SSE] Request error:', err)
          if (!res.headersSent) {
            res.writeHead(500)
            res.end('Internal Server Error')
          }
        })
      })

      this.httpServer.on('error', (err: any) => {
        if (err.code === 'EADDRINUSE') {
          console.error(`[MCP SSE] Port ${this.port} already in use`)
        }
        reject(err)
      })

      this.httpServer.listen(this.port, this.hostname, () => {
        this.isRunning = true
        console.log(`[MCP SSE] Server listening on http://${this.hostname}:${this.port}`)
        console.log(`[MCP] StreamableHTTP endpoint: http://${this.hostname}:${this.port}/mcp`)
        console.log(`[MCP] SSE legacy endpoint: http://${this.hostname}:${this.port}/sse`)
        console.log(`[MCP SSE] Tools available: ${this.getAvailableTools().length}`)
        resolve()
      })
    })
  }

  async stop(): Promise<void> {
    if (!this.isRunning) return
    for (const [, transport] of this.sseTransports) {
      try { await transport.close() } catch { /* ignore */ }
    }
    this.sseTransports.clear()
    for (const [, transport] of this.streamableTransports) {
      try { await transport.close() } catch { /* ignore */ }
    }
    this.streamableTransports.clear()
    this.lastStreamableSessionId = null
    return new Promise((resolve) => {
      if (this.httpServer) {
        this.httpServer.close(() => { this.isRunning = false; resolve() })
      } else { resolve() }
    })
  }

  getStatus(): { running: boolean; port: number; connections: number; tools: number } {
    return {
      running: this.isRunning,
      port: this.port,
      connections: this.sseTransports.size + this.streamableTransports.size,
      tools: this.getAvailableTools().length,
    }
  }

  // ─── StreamableHTTP Request Handler ───────────────────────────

  private async handleStreamableRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const chunks: Buffer[] = []
    for await (const chunk of req) {
      chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk)
    }
    const bodyStr = Buffer.concat(chunks).toString('utf-8')
    let parsedBody: any = undefined
    try {
      if (bodyStr) parsedBody = JSON.parse(bodyStr)
    } catch { /* ignore */ }

    const isInit = parsedBody ? (Array.isArray(parsedBody) ? parsedBody.some(isInitializeRequest) : isInitializeRequest(parsedBody)) : false

    let sessionId = req.headers['mcp-session-id'] as string | undefined

    // Only fallback to lastSessionId if this is NOT an initialize request
    if (!sessionId && !isInit && this.lastStreamableSessionId) {
      sessionId = this.lastStreamableSessionId
      req.headers['mcp-session-id'] = sessionId
      if (req.rawHeaders) {
        req.rawHeaders.push('mcp-session-id', sessionId)
      }
    }

    let transport = (sessionId && !isInit) ? this.streamableTransports.get(sessionId) : undefined

    if (!transport || isInit) {
      transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (sid) => {
          this.lastStreamableSessionId = sid
          this.streamableTransports.set(sid, transport!)
          console.log(`[MCP] StreamableHTTP session initialized: ${sid}`)
        },
      })
      transport.onclose = () => {
        const sid = transport!.sessionId
        if (sid) {
          this.streamableTransports.delete(sid)
          if (this.lastStreamableSessionId === sid) {
            this.lastStreamableSessionId = null
          }
        }
      }
      const srv = this.createServerForConnection()
      await srv.connect(transport)
    }

    await transport.handleRequest(req, res, parsedBody)
  }

  // ─── Request Handler ──────────────────────────────────────────

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const origin = req.headers.origin
    const extensionId = origin ? getChromeExtensionId(origin) : null
    const originAllowed = !origin ||
      isLoopbackOrigin(origin) ||
      (this.allowTrustedChromeExtensionOrigins && extensionId !== null &&
        this.trustedChromeExtensionIds.has(extensionId))
    if (this.allowLoopbackOriginsOnly && !originAllowed) {
      res.writeHead(403)
      res.end('Forbidden')
      return
    }
    // CORS headers
    res.setHeader('Access-Control-Allow-Origin', this.allowLoopbackOriginsOnly ? origin ?? '*' : '*')
    if (this.allowLoopbackOriginsOnly && origin) res.setHeader('Vary', 'Origin')
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS')
    res.setHeader('Access-Control-Allow-Headers', '*')
    res.setHeader('Access-Control-Expose-Headers', '*')

    if (req.method === 'OPTIONS') {
      res.writeHead(204); res.end(); return
    }

    const url = new URL(req.url || '/', `http://${req.headers.host}`)
    console.log(`[MCP] ${req.method} ${url.pathname}${url.search}`)

    // Health probe endpoints
    if (req.method === 'GET' && url.pathname === '/workspace-health') {
      const isWorkspaceServer = this.allowedToolNames?.has('workspace_join') === true
      res.writeHead(isWorkspaceServer ? 200 : 404, { 'Content-Type': 'text/plain' })
      res.end(isWorkspaceServer ? 'openmcp-workspace-mcp' : 'Not Found')
      return
    }
    if (req.method === 'GET' && url.pathname === '/workspace-status') {
      const remoteAddress = req.socket.remoteAddress
      const isLoopback = remoteAddress === '127.0.0.1' ||
        remoteAddress === '::1' ||
        remoteAddress === '::ffff:127.0.0.1'
      const isWorkspaceServer = this.allowedToolNames?.has('workspace_join') === true
      if (!isLoopback || (origin && !isLoopbackOrigin(origin))) {
        res.writeHead(403)
        res.end('Forbidden')
        return
      }
      if (!isWorkspaceServer) {
        res.writeHead(404)
        res.end('Not Found')
        return
      }
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
      res.end(JSON.stringify(this.getStatus()))
      return
    }
    if (req.method === 'GET' && (url.pathname === '/health' || url.pathname === '/healthz')) {
      res.writeHead(200, { 'Content-Type': 'text/plain' })
      res.end('ok')
      return
    }

    if (url.pathname.startsWith('/relay/')) {
      const remoteAddress = req.socket.remoteAddress
      const isLoopback = remoteAddress === '127.0.0.1' ||
        remoteAddress === '::1' ||
        remoteAddress === '::ffff:127.0.0.1'
      if (!isLoopback || req.headers.origin) {
        res.writeHead(403)
        res.end('Forbidden')
        return
      }

      if (req.method === 'GET' && url.pathname === '/relay/status') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ available: true }))
        return
      }

      if (req.method === 'POST' && url.pathname === '/relay/trust-extension') {
        if (!this.allowTrustedChromeExtensionOrigins) {
          res.writeHead(404)
          res.end('Not Found')
          return
        }
        try {
          const chunks: Buffer[] = []
          let length = 0
          for await (const chunk of req) {
            const buffer = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
            length += buffer.length
            if (length > 1024) {
              res.writeHead(413)
              res.end('Request body too large')
              return
            }
            chunks.push(buffer)
          }
          const input = JSON.parse(Buffer.concat(chunks).toString('utf-8')) as {
            extensionId?: unknown
          }
          if (typeof input.extensionId !== 'string' ||
            !/^[a-p]{32}$/u.test(input.extensionId)) {
            res.writeHead(400, { 'Content-Type': 'text/plain' })
            res.end('A valid Chrome extension ID is required')
            return
          }
          this.trustedChromeExtensionIds.add(input.extensionId)
          res.writeHead(204)
          res.end()
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          res.writeHead(400, { 'Content-Type': 'text/plain' })
          res.end(`Invalid extension trust request: ${message}`)
        }
        return
      }

      if (req.method === 'POST' && url.pathname === '/relay/prompt') {
        try {
          const chunks: Buffer[] = []
          for await (const chunk of req) {
            chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk)
          }
          const input = JSON.parse(Buffer.concat(chunks).toString('utf-8')) as {
            text?: unknown
            platform?: unknown
          }
          if (typeof input.text !== 'string' || input.text.trim().length === 0) {
            res.writeHead(400, { 'Content-Type': 'text/plain' })
            res.end('A non-empty text field is required')
            return
          }
          this.sendPrompt(
            input.text,
            typeof input.platform === 'string' ? input.platform : undefined,
          )
          res.writeHead(202, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ queued: true }))
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          res.writeHead(400, { 'Content-Type': 'text/plain' })
          res.end(`Invalid relay prompt: ${message}`)
        }
        return
      }

      if (req.method === 'GET' && url.pathname === '/relay/response') {
        const requestedTimeout = Number(url.searchParams.get('timeoutMs'))
        const timeoutMs = Number.isFinite(requestedTimeout)
          ? Math.min(Math.max(Math.trunc(requestedTimeout), 1), 120_000)
          : 90_000
        const response = await this.waitForResponse(timeoutMs)
        if (!response) {
          res.writeHead(204)
          res.end()
          return
        }
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify(response))
        return
      }

      res.writeHead(404)
      res.end('Not Found')
      return
    }

    // StreamableHTTP endpoint (preferred by SA)
    if (url.pathname === '/mcp' || url.pathname === '/') {
      await this.handleStreamableRequest(req, res)
      return
    }

    // Legacy SSE endpoints
    if (req.method === 'GET' && url.pathname === '/sse') {
      await this.handleSSEConnect(req, res)
      return
    }

    if (req.method === 'POST' && url.pathname === '/messages') {
      await this.handleMessage(req, res, url)
      return
    }

    if (req.method === 'GET' && url.pathname === '/status') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(this.getStatus()))
      return
    }

    console.log(`[MCP] 404: ${req.method} ${url.pathname}`)
    res.writeHead(404); res.end('Not Found')
  }

  private async handleSSEConnect(_req: IncomingMessage, res: ServerResponse): Promise<void> {
    console.log('[MCP SSE] New SSE connection')
    const transport = new SSEServerTransport('/messages', res)
    const sessionId = transport.sessionId
    this.sseTransports.set(sessionId, transport)

    transport.onclose = () => {
      console.log(`[MCP SSE] Connection closed: ${sessionId}`)
      this.sseTransports.delete(sessionId)
    }

    const server = this.createServerForConnection()
    await server.connect(transport)
    console.log(`[MCP SSE] Connected: ${sessionId} (${this.sseTransports.size} active)`)
  }

  private async handleMessage(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const sessionId = url.searchParams.get('sessionId')
    console.log(`[MCP SSE] POST /messages sessionId=${sessionId} content-type=${req.headers['content-type']}`)
    if (!sessionId) { res.writeHead(400); res.end('Missing sessionId'); return }

    const transport = this.sseTransports.get(sessionId)
    if (!transport) {
      console.log(`[MCP SSE] Session not found: ${sessionId}. Active: ${[...this.sseTransports.keys()].join(', ')}`)
      res.writeHead(404); res.end('Session not found'); return
    }

    const body = await new Promise<string>((resolve) => {
      let data = ''
      req.on('data', (chunk) => { data += chunk })
      req.on('end', () => resolve(data))
    })

    console.log(`[MCP SSE] POST body: ${body.substring(0, 200)}`)

    try {
      const parsed = JSON.parse(body)
      await transport.handlePostMessage(req, res, parsed)
      console.log(`[MCP SSE] POST handled OK, status=${res.statusCode}`)
    } catch (err: any) {
      console.error('[MCP SSE] Error handling message:', err?.message || err)
      if (!res.headersSent) { res.writeHead(400); res.end('Invalid JSON') }
    }
  }
}
