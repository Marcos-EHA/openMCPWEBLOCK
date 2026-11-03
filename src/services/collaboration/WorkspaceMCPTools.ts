import type { SimpleTool } from '../mcpServer/ToolAdapter.js'
import { workspaceParticipants } from './WorkspaceParticipants.js'
import { collaborationStore } from './CollaborationStore.js'
import { sharedActivityJournal } from '../observability/SharedActivityJournal.js'
import {
  getWorkspaceMCPAccessStore,
  WORKSPACE_MCP_CAPABILITIES,
} from './WorkspaceMCPAccessStore.js'
import { workspaceMCPJoinRequests } from './WorkspaceMCPJoinRequests.js'
import { createWorkspaceMCPJoinRequest, workspaceSafeMode } from './WorkspaceSafeMode.js'
import {
  CANVAS_COMPONENTS,
  createProjectCanvasReport,
  createProjectCanvasIdea,
  createProjectCanvasTask,
  createProjectCanvasBlocker,
  createProjectCanvasActa,
  readProjectCanvasRegister,
  setProjectCanvasActaApproval,
  updateProjectCanvasIdea,
  updateProjectCanvasBlocker,
  updateProjectCanvasStateSection,
  updateProjectCanvasTask,
  type CanvasBlockerStatus,
  type CanvasIdeaStatus,
  type CanvasTaskStatus,
} from './ProjectCanvasStore.js'

function requiredText(args: Record<string, unknown>, key: string, maxLength: number): string {
  const value = args[key]
  if (typeof value !== 'string' || !value.trim() || value.trim().length > maxLength) {
    throw new Error(`${key} must be a non-empty string no longer than ${maxLength} characters.`)
  }
  return value.trim()
}

function optionalText(args: Record<string, unknown>, key: string, maxLength: number): string | undefined {
  if (args[key] === undefined) return undefined
  if (typeof args[key] !== 'string') throw new Error(`${key} must be a string.`)
  return requiredText(args, key, maxLength)
}

function canvasTaskStatus(args: Record<string, unknown>): CanvasTaskStatus {
  const status = args.status
  if (status !== 'review' && status !== 'pending' && status !== 'in_progress' &&
    status !== 'blocked' && status !== 'completed') {
    throw new Error('status must be one of review, pending, in_progress, blocked, or completed.')
  }
  return status
}

function canvasBlockerStatus(args: Record<string, unknown>): CanvasBlockerStatus {
  const status = args.status
  if (status !== 'review' && status !== 'active' && status !== 'resolved') {
    throw new Error('status must be one of review, active, or resolved.')
  }
  return status
}

function canvasIdeaStatus(args: Record<string, unknown>): CanvasIdeaStatus {
  const status = args.status
  if (status !== 'captured' && status !== 'evaluating' && status !== 'accepted' && status !== 'deferred') {
    throw new Error('status must be one of captured, evaluating, accepted, or deferred.')
  }
  return status
}

function canvasIdeaComponentIds(value: unknown): string[] {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.length > 20) {
    throw new Error('componentIds must be an array of up to 20 component IDs.')
  }
  const componentIds: string[] = []
  for (const id of value) {
    if (typeof id !== 'string') throw new Error('componentIds must contain only strings.')
    componentIds.push(id)
  }
  return componentIds
}

function canvasTitlePreview(title: string): string {
  const maximumLength = 180
  return title.length > maximumLength ? `${title.slice(0, maximumLength - 3)}...` : title
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

async function overviewSection<T>(
  read: () => T | Promise<T>,
): Promise<{ status: 'ok'; data: T } | { status: 'error'; error: string }> {
  try {
    return { status: 'ok', data: await read() }
  } catch (error) {
    return {
      status: 'error',
      error: error instanceof Error ? error.message : String(error),
    }
  }
}

function summarizeInstances(serialized: string) {
  const parsed: unknown = JSON.parse(serialized)
  if (!isRecord(parsed)) throw new Error('Instance inventory returned an invalid response.')
  const summarize = (value: unknown) => {
    if (!isRecord(value)) return null
    const stringField = (key: string) => typeof value[key] === 'string' ? value[key] : undefined
    return {
      ...(stringField('kind') ? { kind: stringField('kind') } : {}),
      ...(stringField('agentId') ? { agentId: stringField('agentId') } : {}),
      ...(stringField('id') ? { id: stringField('id') } : {}),
      ...(stringField('instanceId') ? { instanceId: stringField('instanceId') } : {}),
      ...(stringField('platformId') ? { platformId: stringField('platformId') } : {}),
      ...(stringField('role') ? { role: stringField('role') } : {}),
      ...(stringField('status') ? { status: stringField('status') } : {}),
      ...(typeof value.activeExecutions === 'number' ? { activeExecutions: value.activeExecutions } : {}),
      ...(typeof value.unknownExecutions === 'number' ? { unknownExecutions: value.unknownExecutions } : {}),
      ...(typeof value.active === 'boolean' ? { active: value.active } : {}),
      ...(typeof value.authenticated === 'boolean' ? { authenticated: value.authenticated } : {}),
    }
  }
  const agents = Array.isArray(parsed.agents) ? parsed.agents.map(summarize).filter(Boolean) : []
  const masters = Array.isArray(parsed.masterSessions) ? parsed.masterSessions.map(summarize).filter(Boolean) : []
  return { agents, masterSessions: masters }
}

export async function createWorkspaceComponentReport(
  componentId: unknown,
  description: unknown,
  root = process.cwd(),
) {
  const id = requiredText({ componentId }, 'componentId', 100)
  const component = CANVAS_COMPONENTS.find(item => item.id === id)
  if (!component) throw new Error(`Unknown Workspace component "${id}".`)
  const detail = requiredText({ description }, 'description', 2000)
  return createProjectCanvasReport(
    `Componente «${component.title}»`,
    detail,
    'Workspace MCP agent',
    root,
    component.id,
  )
}

async function callInstanceTool(
  toolName: 'sentinel_list_instances' | 'sentinel_inspect_instance',
  args: Record<string, unknown>,
): Promise<string> {
  const { getSentinelMCPTools } = await import('../mcpServer/SentinelMCPTools.js')
  const tool = getSentinelMCPTools().find(candidate => candidate.name === toolName)
  if (!tool) throw new Error(`Required OpenMCP instance tool "${toolName}" is not registered.`)
  const result = await tool.execute(args)
  if (typeof result === 'string') return result
  const text = result.content.find(block => block.type === 'text')
  if (text?.type === 'text') return text.text
  throw new Error(`OpenMCP instance tool "${toolName}" returned no text result.`)
}

export function getWorkspaceMCPTools(): SimpleTool[] {
  return [
    {
      name: 'workspace_safe_status',
      description:
        'Get a metadata-only Workspace connection health snapshot for Safe Mode. Returns aggregate participant/task counts only; no names, IDs, titles, messages, prompts, instance details, or conversation content.',
      inputSchema: { type: 'object', properties: {} },
      execute: async () => {
        const participants = workspaceParticipants.listParticipants()
        const tasks = workspaceParticipants.listTasks(500)
        const countBy = <T extends string>(values: T[], statuses: readonly T[]) =>
          Object.fromEntries(statuses.map(status => [
            status,
            values.filter(value => value === status).length,
          ]))
        return JSON.stringify({
          capturedAt: new Date().toISOString(),
          status: 'responding',
          participants: {
            total: participants.length,
            byStatus: countBy(
              participants.map(participant => participant.status),
              ['online', 'busy', 'idle', 'offline'] as const,
            ),
          },
          tasks: {
            total: tasks.length,
            byStatus: countBy(
              tasks.map(task => task.status),
              ['pending', 'claimed', 'completed', 'failed'] as const,
            ),
          },
          messageCount: workspaceParticipants.listMessages(500).length,
          privacy: {
            participantNamesIncluded: false,
            taskContentIncluded: false,
            messageContentIncluded: false,
            conversationContentIncluded: false,
          },
        })
      },
    },
    {
      name: 'workspace_get_overview',
      description:
        'Get one bounded diagnostic snapshot of the current MCP-backed Workspace: Canvas counts and pending work, ' +
        'IDE presence and assignments, Relay/Master status, collaboration issues, and recent MCP tool errors. ' +
        'Does not include conversation text, task prompts, responses, URLs, or page contents. Use this first to understand project state or diagnose connection problems.',
      inputSchema: { type: 'object', properties: {} },
      execute: async () => {
        const [canvas, instances] = await Promise.all([
          overviewSection(async () => {
            const register = await readProjectCanvasRegister()
            const taskCounts = Object.fromEntries(
              ['review', 'pending', 'in_progress', 'blocked', 'completed'].map(status => [
                status,
                register.tasks.filter(task => task.status === status).length,
              ]),
            )
            const blockerCounts = Object.fromEntries(
              ['review', 'active', 'resolved'].map(status => [
                status,
                register.blockers.filter(blocker => blocker.status === status).length,
              ]),
            )
            return {
              updatedAt: register.updatedAt,
              counts: {
                tasks: register.tasks.length,
                blockers: register.blockers.length,
                actas: register.notes.length,
              },
              taskCounts,
              blockerCounts,
              recentTasks: [...register.tasks].slice(-5).reverse().map(({ id, title, status, updatedAt }) => ({
                id,
                title: canvasTitlePreview(title),
                status,
                updatedAt,
              })),
              activeBlockers: register.blockers
                .filter(blocker => blocker.status === 'active')
                .slice(-5)
                .map(({ id, title, status }) => ({ id, title: canvasTitlePreview(title), status })),
              stateSections: register.state.sections.map(section => section.title),
              actaApprovalCounts: {
                approved: register.notes.filter(note => note.approval === 'approved').length,
                pending: register.notes.filter(note => note.approval === 'pending').length,
                unknown: register.notes.filter(note => note.approval === 'unknown').length,
              },
            }
          }),
          overviewSection(async () => summarizeInstances(
            await callInstanceTool('sentinel_list_instances', {}),
          )),
        ])

        const participants = workspaceParticipants.listParticipants()
        const workspaceTasks = workspaceParticipants.listTasks(500)
        const messages = workspaceParticipants.listMessages(1)
        const collaboration = collaborationStore.getSnapshot()
        const latestMcpSequence = sharedActivityJournal.latestSequence
        const mcpEvents = sharedActivityJournal.read({
          afterSequence: Math.max(0, latestMcpSequence - 100),
          limit: 100,
          sources: ['mcp'],
        }).events
        const recentMcpErrors = mcpEvents
          .filter(event => /error|fail/i.test(event.event))
          .slice(-5)
          .map(event => {
            const details = event.details
            return {
              sequence: event.sequence,
              timestamp: event.timestamp,
              event: event.event,
              ...(details ? {
                details: {
                  ...(typeof details.toolName === 'string' ? { toolName: details.toolName } : {}),
                  ...(typeof details.errorName === 'string' ? { errorName: details.errorName } : {}),
                  ...(typeof details.durationMs === 'number' ? { durationMs: details.durationMs } : {}),
                },
              } : {}),
            }
          })
        const participantCounts = Object.fromEntries(
          ['online', 'busy', 'idle', 'offline'].map(status => [
            status,
            participants.filter(participant => participant.status === status).length,
          ]),
        )
        const taskCounts = Object.fromEntries(
          ['pending', 'claimed', 'completed', 'failed'].map(status => [
            status,
            workspaceTasks.filter(task => task.status === status).length,
          ]),
        )
        const issues: string[] = []
        if (canvas.status === 'error') issues.push(`Canvas: ${canvas.error}`)
        if (instances.status === 'error') issues.push(`Instancias: ${instances.error}`)
        if (participantCounts.offline > 0) issues.push(`${participantCounts.offline} participante(s) IDE sin presencia activa.`)
        if (taskCounts.pending > 0) issues.push(`${taskCounts.pending} tarea(s) IDE esperan ser reclamadas.`)
        if (collaboration.openIssues > 0) issues.push(`${collaboration.openIssues} incidencia(s) de colaboración siguen abiertas.`)
        if (recentMcpErrors.length > 0) issues.push(`${recentMcpErrors.length} error(es) MCP recientes están disponibles para diagnóstico.`)
        if (participants.length === 0) issues.push('No hay participantes IDE registrados en este proceso.')
        const needsAttention = issues.length > 0

        return JSON.stringify({
          capturedAt: new Date().toISOString(),
          mcp: {
            status: 'responding',
            verifiedBy: 'This overview request was received and completed by the MCP server.',
            scope: 'Workspace state only; this does not verify other configured MCP clients or endpoints.',
          },
          status: canvas.status === 'error' || instances.status === 'error'
            ? 'degraded'
            : needsAttention ? 'attention' : 'healthy',
          issues,
          canvas,
          instances,
          ide: {
            participantCounts,
            participants: participants.map(({
              id,
              provider,
              displayName,
              origin,
              workspaceInstanceMode,
              status,
              lastSeenAt,
            }) => ({
              id,
              provider,
              displayName,
              origin,
              ...(workspaceInstanceMode ? { workspaceInstanceMode } : {}),
              status,
              lastSeenAt,
            })),
            taskCounts,
            recentTasks: workspaceTasks.slice(-5).reverse().map(({ id, participantId, status, createdAt, claimedAt, completedAt }) => ({
              id,
              participantId,
              status,
              createdAt,
              ...(claimedAt ? { claimedAt } : {}),
              ...(completedAt ? { completedAt } : {}),
            })),
            messageCount: workspaceParticipants.listMessages(500).length,
            latestMessageAt: messages[0]?.timestamp ?? null,
          },
          collaboration: {
            ...collaboration,
            openIssueSeverities: collaborationStore.getOpenIssues().reduce<Record<string, number>>((counts, issue) => {
              counts[issue.severity] = (counts[issue.severity] ?? 0) + 1
              return counts
            }, {}),
          },
          recentMcpErrors,
          privacy: {
            conversationTextIncluded: false,
            taskPromptsIncluded: false,
            taskResponsesIncluded: false,
            pageContentsIncluded: false,
          },
        })
      },
    },
    {
      name: 'workspace_inspect_participant',
      description:
        'Inspect one registered IDE participant by exact participant ID. Returns presence, capabilities, and recent task/message metadata without prompts, responses, errors, message text, or activity text.',
      inputSchema: {
        type: 'object',
        properties: {
          participantId: { type: 'string', description: 'Exact ID returned by workspace_get_overview or workspace_get_state.' },
        },
        required: ['participantId'],
      },
      execute: async args => {
        const participantId = requiredText(args, 'participantId', 100)
        const participant = workspaceParticipants.listParticipants()
          .find(item => item.id === participantId)
        if (!participant) {
          throw new Error(`Workspace participant "${participantId}" has not joined.`)
        }

        const tasks = workspaceParticipants.listTasks(500)
          .filter(task => task.participantId === participantId)
        const messages = workspaceParticipants.listMessages(500)
          .filter(message => message.participantId === participantId)
        const taskCounts = Object.fromEntries(
          ['pending', 'claimed', 'completed', 'failed'].map(status => [
            status,
            tasks.filter(task => task.status === status).length,
          ]),
        )
        const signals: Array<{
          severity: 'info' | 'warning'
          code: string
          observation: string
          suggestedAction: string
        }> = []
        if (participant.status === 'offline') {
          signals.push({
            severity: 'warning',
            code: 'participant_offline',
            observation: 'No active presence heartbeat is recorded for this participant.',
            suggestedAction: 'Verify that its IDE agent is connected before assigning new work.',
          })
        }
        if (participant.origin === 'mcp-self-registered') {
          signals.push({
            severity: 'info',
            code: 'mcp_self_registered',
            observation: 'This participant registered through MCP; its identity and Workspace launch association are not verified.',
            suggestedAction: 'Treat it as a separate voluntary IDE collaborator; do not infer local-instance controls or private conversation access.',
          })
        }
        if (taskCounts.pending > 0) {
          signals.push({
            severity: 'warning',
            code: 'tasks_unclaimed',
            observation: `${taskCounts.pending} assigned task(s) have not been claimed.`,
            suggestedAction: 'Check whether the participant is polling tasks; do not duplicate them by reassigning yet.',
          })
        }
        if (taskCounts.claimed > 0) {
          signals.push({
            severity: 'info',
            code: 'tasks_in_progress',
            observation: `${taskCounts.claimed} task(s) are claimed and may still be running.`,
            suggestedAction: 'Check for completion or failure before sending equivalent work again.',
          })
        }
        if (taskCounts.failed > 0) {
          signals.push({
            severity: 'warning',
            code: 'tasks_failed',
            observation: `${taskCounts.failed} task(s) were marked failed.`,
            suggestedAction: 'Review the failure through an authorized task-detail surface before deciding whether to retry.',
          })
        }
        if (tasks.length === 0) {
          signals.push({
            severity: 'info',
            code: 'no_task_history',
            observation: 'No retained task history is associated with this participant.',
            suggestedAction: 'This alone does not indicate a problem; assign work only if needed.',
          })
        }

        return JSON.stringify({
          capturedAt: new Date().toISOString(),
          assessment: signals.some(signal => signal.severity === 'warning') ? 'attention' : 'no_warning_detected',
          historyScope: 'Counts cover records retained in this process only; they are not a durable or complete history.',
          participant: {
            classification: participant.origin === 'workspace-managed-local'
              ? 'workspace-managed-local-instance'
              : 'voluntary-mcp-participant',
            id: participant.id,
            provider: participant.provider,
            displayName: participant.displayName,
            identityAssurance: participant.origin === 'workspace-managed-local'
              ? 'workspace-local-instance-registry'
              : 'self-reported',
            launchOrigin: participant.origin === 'workspace-managed-local'
              ? participant.workspaceInstanceMode === 'attached'
                ? 'attached-through-workspace'
                : 'started-through-workspace'
              : 'unverified',
            ...(participant.workspaceInstanceMode
              ? { workspaceInstanceMode: participant.workspaceInstanceMode }
              : {}),
            capabilities: participant.capabilities,
            status: participant.status,
            registeredAt: participant.registeredAt,
            lastSeenAt: participant.lastSeenAt,
          },
          taskCounts,
          signals,
          recentTasks: tasks.slice(-20).reverse().map(({ id, status, createdAt, claimedAt, completedAt }) => ({
            id,
            status,
            createdAt,
            ...(claimedAt ? { claimedAt } : {}),
            ...(completedAt ? { completedAt } : {}),
          })),
          messages: {
            count: messages.length,
            latestAt: messages.at(-1)?.timestamp ?? null,
          },
          privacy: {
            taskPromptsIncluded: false,
            taskResponsesIncluded: false,
            taskErrorsIncluded: false,
            messageTextIncluded: false,
            activityTextIncluded: false,
          },
        })
      },
    },
    {
      name: 'workspace_join',
      description:
        'Register this IDE agent with a Workspace one-time pairing code, or resume a prior registration with its access token. ' +
        'Use a stable, provider-prefixed id (for example "vscode-copilot" or "cursor-reviewer"), ' +
        'then call workspace_poll_tasks periodically to receive work assigned from the workspace. ' +
        'The pairing code does not prove the human/process identity or that Workspace launched the IDE.',
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'Stable participant id, unique among connected IDE agents.' },
          provider: { type: 'string', description: 'IDE or agent provider, e.g. vscode-copilot, cursor, claude-code, antigravity.' },
          displayName: { type: 'string', description: 'Human-readable name shown in the workspace.' },
          capabilities: {
            type: 'array',
            items: { type: 'string' },
            description: 'Optional short list of capabilities such as code, review, terminal, or browser.',
          },
        },
        required: ['id', 'provider', 'displayName'],
      },
      execute: async args => {
        if (args.capabilities !== undefined &&
          (!Array.isArray(args.capabilities) || args.capabilities.some(item => typeof item !== 'string'))) {
          throw new Error('capabilities must be an array of strings.')
        }
        const capabilities = Array.isArray(args.capabilities)
          ? args.capabilities.filter((item): item is string => typeof item === 'string')
          : undefined
        return JSON.stringify(workspaceParticipants.join({
          id: requiredText(args, 'id', 100),
          provider: requiredText(args, 'provider', 60),
          displayName: requiredText(args, 'displayName', 100),
          capabilities,
        }))
      },
    },
    {
      name: 'workspace_request_join',
      description:
        'Request access to the already-running Workspace before pairing. Normally the owner approves it; when the owner explicitly enabled Safe Mode, ' +
        'Sentinel Gemini reviews the declared identity and requested capabilities and may approve them without a manual step. ' +
        'An active grant for this ID prevents a duplicate request; reconnect the client that holds its token or revoke that grant before requesting again. ' +
        'The request secret is required to retrieve a token after approval. The request identity is self-declared and is not verified.',
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'Stable participant ID declared by this client.' },
          provider: { type: 'string', description: 'IDE or agent provider declared by this client.' },
          displayName: { type: 'string', description: 'Display name shown to the Workspace owner.' },
          capabilities: {
            type: 'array',
            items: { type: 'string', enum: [...WORKSPACE_MCP_CAPABILITIES] },
            description: 'Requested permissions. Defaults to workspace.read and requires owner approval unless Safe Mode is explicitly enabled; then Sentinel Gemini may approve a requested subset temporarily.',
          },
        },
        required: ['id', 'provider', 'displayName'],
      },
      execute: async args => {
        if (args.capabilities !== undefined &&
          (!Array.isArray(args.capabilities) || args.capabilities.some(item => typeof item !== 'string'))) {
          throw new Error('capabilities must be an array of permission names.')
        }
        const request = {
          participantId: requiredText(args, 'id', 100),
          provider: requiredText(args, 'provider', 60),
          displayName: requiredText(args, 'displayName', 60),
          ...(Array.isArray(args.capabilities)
            ? { capabilities: args.capabilities as string[] }
            : {}),
        }
        const accessStore = getWorkspaceMCPAccessStore()
        accessStore.assertNoActiveAccess(request.participantId)
        const ticket = workspaceSafeMode.status().enabled
          ? createWorkspaceMCPJoinRequest(
            workspaceSafeMode,
            workspaceMCPJoinRequests,
            accessStore,
            request,
          )
          : workspaceMCPJoinRequests.create(request)
        return JSON.stringify(ticket)
      },
    },
    {
      name: 'workspace_poll_join_request',
      description:
        'Check the status of your own pending Workspace join request. Supply the request ID and secret returned ' +
        'by workspace_request_join. If approved, this returns the access token; store it securely.',
      inputSchema: {
        type: 'object',
        properties: {
          requestId: { type: 'string', description: 'Request ID returned by workspace_request_join.' },
          requestSecret: { type: 'string', description: 'Secret returned by workspace_request_join; never share it.' },
        },
        required: ['requestId', 'requestSecret'],
      },
      execute: async args => JSON.stringify(workspaceMCPJoinRequests.poll(
        requiredText(args, 'requestId', 100),
        requiredText(args, 'requestSecret', 100),
      )),
    },
    {
      name: 'workspace_update_presence',
      description: 'Update this registered IDE participant status/activity; refresh periodically to stay online.',
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          status: { type: 'string', enum: ['online', 'busy', 'idle', 'offline'] },
          activity: { type: 'string', description: 'Short public activity label, not private prompt or response content.' },
        },
        required: ['id', 'status'],
      },
      execute: async args => {
        if (typeof args.status !== 'string') throw new Error('status is required.')
        return JSON.stringify(workspaceParticipants.updatePresence({
          id: requiredText(args, 'id', 100),
          status: args.status as 'online' | 'busy' | 'idle' | 'offline',
          activity: optionalText(args, 'activity', 200),
        }))
      },
    },
    {
      name: 'workspace_get_state',
      description:
        'Read the shared workspace: connected IDE participants, Relay and Master instances, ' +
        'recent collaboration findings/requests/issues, and recent workspace messages.',
      inputSchema: { type: 'object', properties: {} },
      execute: async () => {
        const instances = await callInstanceTool('sentinel_list_instances', {})
        return JSON.stringify({
          capturedAt: new Date().toISOString(),
          participants: workspaceParticipants.listParticipants(),
          messages: workspaceParticipants.listMessages(50),
          tasks: workspaceParticipants.listTasks(50),
          instances: typeof instances === 'string' ? JSON.parse(instances) : instances,
          collaboration: {
            snapshot: collaborationStore.getSnapshot(),
            recentEntries: collaborationStore.getAll().slice(-50),
          },
        })
      },
    },
    {
      name: 'workspace_list_instances',
      description:
        'List every registered OpenMCP Web Relay and Master Session, including verified ports and open platform tabs. ' +
        'This generic workspace tool is available to IDE agents as well as web workers.',
      inputSchema: { type: 'object', properties: {} },
      execute: async () => callInstanceTool('sentinel_list_instances', {}),
    },
    {
      name: 'workspace_inspect_instance',
      description:
        'Inspect exactly one registered Relay (agentId) or Master Session (sourceId). ' +
        'Page conversation content is excluded unless includeConversation=true is explicitly supplied.',
      inputSchema: {
        type: 'object',
        properties: {
          agentId: { type: 'string' },
          sourceId: { type: 'string' },
          includeConversation: { type: 'boolean' },
        },
        oneOf: [
          { required: ['agentId'], not: { required: ['sourceId'] } },
          { required: ['sourceId'], not: { required: ['agentId'] } },
        ],
      },
      execute: async args => callInstanceTool('sentinel_inspect_instance', args),
    },
    {
      name: 'workspace_send_instance_prompt',
      description:
        'Send one prompt to an exact registered Relay or Master Session and wait for its response. ' +
        'On the paired Workspace endpoint, requires the owner-granted instances.interact permission and userApproved=true. ' +
        'That argument is a client-side guard, not independent proof of human approval. Never substitutes another instance.',
      inputSchema: {
        type: 'object',
        properties: {
          agentId: { type: 'string', description: 'Exact registered Relay agent ID.' },
          sourceId: { type: 'string', description: 'Exact registered Master Session source ID.' },
          prompt: { type: 'string' },
          userApproved: { type: 'boolean', description: 'Must be true only after the user approves this message.' },
        },
        required: ['prompt', 'userApproved'],
        oneOf: [
          { required: ['agentId'], not: { required: ['sourceId'] } },
          { required: ['sourceId'], not: { required: ['agentId'] } },
        ],
      },
      execute: async args => {
        if (args.userApproved !== true) {
          throw new Error('Sending a prompt to a web instance requires explicit user approval.')
        }
        const prompt = requiredText(args, 'prompt', 8000)
        const agentId = optionalText(args, 'agentId', 100)
        const sourceId = optionalText(args, 'sourceId', 100)
        if (Boolean(agentId) === Boolean(sourceId)) {
          throw new Error('Provide exactly one registered agentId or Master Session sourceId.')
        }
        if (sourceId) {
          const { sendMasterSessionPrompt } = await import('../webRelay/session/MasterSessionConversation.js')
          return sendMasterSessionPrompt(sourceId, prompt)
        }

        const { listAgents } = await import('../webRelay/orchestration/MultiAgentRunner.js')
        const agent = listAgents().find(item => item.agentId === agentId)
        if (!agent || agent.status !== 'ready') {
          throw new Error(`Relay "${agentId}" is not registered and ready.`)
        }
        const { sendWebPrompt } = await import('../webRelay/WebRelayProvider.js')
        return sendWebPrompt(prompt, agent.platformId, agent.agentId)
      },
    },
    {
      name: 'workspace_list_local_conversations',
      description:
        'List indexed conversations for one exact, ready local Antigravity instance. ' +
        'Models are marked unverified until workspace_open_local_conversation loads that chat in Antigravity.',
      inputSchema: {
        type: 'object',
        properties: {
          instanceId: { type: 'string', description: 'Exact local Antigravity instance ID.' },
        },
        required: ['instanceId'],
      },
      execute: async args => {
        const instanceId = requiredText(args, 'instanceId', 100)
        const { getLocalInstanceManager } = await import('../localInstances/LocalInstanceManager.js')
        const instance = getLocalInstanceManager().getInstance(instanceId)
        if (!instance || instance.platformId !== 'antigravity' || instance.status !== 'ready') {
          throw new Error(`Local Antigravity instance "${instanceId}" is not registered and ready.`)
        }
        const { scanPlatformConversations } = await import('../localInstances/LocalConversationDetector.js')
        return JSON.stringify(await scanPlatformConversations('antigravity', process.cwd(), 100))
      },
    },
    {
      name: 'workspace_read_linked_conversation',
      description:
        'Read a page of history from the one exact local Antigravity conversation explicitly linked by the Workspace owner. ' +
        'Conversation text is shared only after that link and conversations.read permission are granted.',
      inputSchema: {
        type: 'object',
        properties: {
          offset: { type: 'number', description: 'Zero-based page offset (defaults to 0).' },
          limit: { type: 'number', description: 'Page size from 1 to 100 (defaults to 50).' },
        },
      },
      execute: async args => {
        const instanceId = requiredText(args, 'instanceId', 100)
        const conversationId = requiredText(args, 'conversationId', 128)
        const { getLocalInstanceManager } = await import('../localInstances/LocalInstanceManager.js')
        const instance = getLocalInstanceManager().getInstance(instanceId)
        if (!instance || instance.platformId !== 'antigravity' || instance.status !== 'ready') {
          throw new Error(`Local Antigravity instance "${instanceId}" is not registered and ready.`)
        }
        const offset = args.offset ?? 0
        const limit = args.limit ?? 50
        if (typeof offset !== 'number' || typeof limit !== 'number') {
          throw new Error('offset and limit must be numbers.')
        }
        const { readAntigravityConversationHistory } =
          await import('../localInstances/LocalConversationDetector.js')
        return JSON.stringify(await readAntigravityConversationHistory(conversationId, offset, limit))
      },
    },
    {
      name: 'workspace_open_local_conversation',
      description:
        'Load one indexed conversation in an exact local Antigravity instance and return the model shown by Antigravity. ' +
        'Use this before sending so the orchestrator does not guess which model the conversation uses.',
      inputSchema: {
        type: 'object',
        properties: {
          instanceId: { type: 'string', description: 'Exact local Antigravity instance ID.' },
          conversationId: { type: 'string', description: 'Conversation ID from workspace_list_local_conversations.' },
        },
        required: ['instanceId', 'conversationId'],
      },
      execute: async args => {
        const instanceId = requiredText(args, 'instanceId', 100)
        const conversationId = requiredText(args, 'conversationId', 128)
        const { getLocalInstanceManager } = await import('../localInstances/LocalInstanceManager.js')
        const instance = getLocalInstanceManager().getInstance(instanceId)
        if (!instance || instance.platformId !== 'antigravity' || instance.status !== 'ready') {
          throw new Error(`Local Antigravity instance "${instanceId}" is not registered and ready.`)
        }
        const { openAntigravityConversation } = await import('../localInstances/AntigravityController.js')
        return JSON.stringify(await openAntigravityConversation(instance, conversationId))
      },
    },
    {
      name: 'workspace_send_local_prompt',
      description:
        'Send one prompt to the exact local Antigravity conversation linked by the Workspace owner. ' +
        'Requires the owner-granted conversations.interact permission and userApproved=true; that argument is not proof of human approval. ' +
        'Supply the model returned by workspace_open_local_conversation as expectedModel. Returns the real agent response when captured; ' +
        'if it is still pending, do not resend because the prompt may already have been delivered.',
      inputSchema: {
        type: 'object',
        properties: {
          instanceId: { type: 'string', description: 'Exact local Antigravity instance ID.' },
          conversationId: { type: 'string', description: 'Exact conversation ID returned or opened in Antigravity.' },
          expectedModel: { type: 'string', description: 'Model returned by the most recent workspace_open_local_conversation call.' },
          prompt: { type: 'string', description: 'Prompt text to send verbatim.' },
          userApproved: { type: 'boolean', description: 'Must be true only after the user approves sending this exact prompt.' },
        },
        required: ['instanceId', 'conversationId', 'expectedModel', 'prompt', 'userApproved'],
      },
      execute: async args => {
        if (args.userApproved !== true) {
          throw new Error('Sending a prompt to a local Antigravity conversation requires explicit user approval.')
        }
        const instanceId = requiredText(args, 'instanceId', 100)
        const conversationId = requiredText(args, 'conversationId', 128)
        const expectedModel = requiredText(args, 'expectedModel', 200)
        const prompt = requiredText(args, 'prompt', 8000)
        const { sendLocalPrompt } = await import('../localInstances/LocalInteractionBridge.js')
        const result = await sendLocalPrompt(instanceId, prompt, conversationId, expectedModel)
        if (!result.ok) throw new Error(result.error || 'The local Antigravity prompt could not be sent.')
        return JSON.stringify(result)
      },
    },
    {
      name: 'workspace_assign_task',
      description: 'Assign a task to a registered, online IDE participant in this workspace.',
      inputSchema: {
        type: 'object',
        properties: {
          participantId: { type: 'string' },
          prompt: { type: 'string' },
        },
        required: ['participantId', 'prompt'],
      },
      execute: async args => JSON.stringify(workspaceParticipants.assignTask(
        requiredText(args, 'participantId', 100),
        requiredText(args, 'prompt', 8000),
      )),
    },
    {
      name: 'workspace_poll_tasks',
      description: 'Claim and return pending tasks assigned specifically to this IDE participant.',
      inputSchema: {
        type: 'object',
        properties: { participantId: { type: 'string' } },
        required: ['participantId'],
      },
      execute: async args => JSON.stringify(workspaceParticipants.claimTasks(
        requiredText(args, 'participantId', 100),
      )),
    },
    {
      name: 'workspace_complete_task',
      description: 'Return the result or an explicit error for a task claimed by this IDE participant.',
      inputSchema: {
        type: 'object',
        properties: {
          participantId: { type: 'string' },
          taskId: { type: 'string' },
          response: { type: 'string' },
          error: { type: 'string' },
        },
        required: ['participantId', 'taskId'],
      },
      execute: async args => JSON.stringify(workspaceParticipants.completeTask({
        participantId: requiredText(args, 'participantId', 100),
        taskId: requiredText(args, 'taskId', 100),
        response: optionalText(args, 'response', 12_000),
        error: optionalText(args, 'error', 2000),
      })),
    },
    {
      name: 'workspace_post_message',
      description: 'Post a message to the shared workspace conversation as this registered IDE participant.',
      inputSchema: {
        type: 'object',
        properties: {
          participantId: { type: 'string' },
          text: { type: 'string' },
        },
        required: ['participantId', 'text'],
      },
      execute: async args => JSON.stringify(workspaceParticipants.postMessage(
        requiredText(args, 'participantId', 100),
        requiredText(args, 'text', 4000),
      )),
    },
    {
      name: 'workspace_read_messages',
      description: 'Read recent shared workspace messages, optionally after a timestamp.',
      inputSchema: {
        type: 'object',
        properties: {
          limit: { type: 'number', description: 'Maximum number of messages (1-100; defaults to 50).' },
          afterTimestamp: { type: 'number', description: 'Return only messages newer than this epoch timestamp.' },
        },
      },
      execute: async args => {
        const limit = args.limit ?? 50
        const afterTimestamp = args.afterTimestamp ?? 0
        if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 100) {
          throw new Error('limit must be an integer between 1 and 100.')
        }
        if (typeof afterTimestamp !== 'number' || !Number.isFinite(afterTimestamp) || afterTimestamp < 0) {
          throw new Error('afterTimestamp must be a non-negative number.')
        }
        return JSON.stringify(workspaceParticipants.listMessages(limit, afterTimestamp))
      },
    },
    {
      name: 'workspace_canvas_get_register',
      description:
        'Read the canonical project Canvas register: tasks and review states, blockers, project context, and acta metadata. ' +
        'This register replaces the retired TAREAS/ESTADO/BLOQUEANTES Markdown files and project-notes folder. ' +
        'List titles are capped at 180 characters; use the task or blocker read tool for full details.',
      inputSchema: {
        type: 'object',
        properties: {
          limit: { type: 'number', description: 'Maximum tasks and blockers per page (1-100; defaults to 10 to keep MCP responses responsive).' },
          offset: { type: 'number', description: 'Zero-based offset for task and blocker pagination.' },
        },
      },
      execute: async args => {
        const limit = args.limit ?? 10
        const offset = args.offset ?? 0
        if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 100) {
          throw new Error('limit must be an integer between 1 and 100.')
        }
        if (typeof offset !== 'number' || !Number.isInteger(offset) || offset < 0) {
          throw new Error('offset must be a non-negative integer.')
        }
        const register = await readProjectCanvasRegister()
        return JSON.stringify({
          schemaVersion: register.schemaVersion,
          updatedAt: register.updatedAt,
          counts: {
            tasks: register.tasks.length,
            blockers: register.blockers.length,
            notes: register.notes.length,
            ideas: register.ideas?.length ?? 0,
          },
          tasks: register.tasks.slice(offset, offset + limit).map(({ description: _description, ...task }) => ({
            ...task,
            title: canvasTitlePreview(task.title),
          })),
          blockers: register.blockers.slice(offset, offset + limit).map(({ description: _description, ...blocker }) => ({
            ...blocker,
            title: canvasTitlePreview(blocker.title),
          })),
          state: {
            title: register.state.title,
            sections: register.state.sections.map(({ title, content }) => ({
              title,
              preview: content.slice(0, 800),
            })),
          },
          notes: register.notes.map(({ content: _content, ...note }) => ({
            ...note,
            title: canvasTitlePreview(note.title),
          })),
          nextOffset: offset + limit < Math.max(register.tasks.length, register.blockers.length)
            ? offset + limit
            : null,
          migration: register.migration
            ? { id: register.migration.id, completedAt: register.migration.completedAt, imported: register.migration.imported }
            : undefined,
        })
      },
    },
    {
      name: 'workspace_canvas_read_task',
      description: 'Read the complete description for one canonical Canvas task by exact ID.',
      inputSchema: {
        type: 'object',
        properties: { id: { type: 'string' } },
        required: ['id'],
      },
      execute: async args => {
        const id = requiredText(args, 'id', 30)
        const register = await readProjectCanvasRegister()
        const task = register.tasks.find(item => item.id === id)
        if (!task) throw new Error(`Canvas task "${id}" was not found.`)
        return JSON.stringify(task)
      },
    },
    {
      name: 'workspace_canvas_get_ideas',
      description:
        'Read the persistent Canvas idea map and the catalog of existing Workspace components. ' +
        'Descriptions and assessments in this paginated overview are previews; use workspace_canvas_read_idea for full idea details.',
      inputSchema: {
        type: 'object',
        properties: {
          limit: { type: 'number', description: 'Maximum ideas per page (1-50; defaults to 20).' },
          offset: { type: 'number', description: 'Zero-based idea offset.' },
        },
      },
      execute: async args => {
        const limit = args.limit ?? 20
        const offset = args.offset ?? 0
        if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 50) {
          throw new Error('limit must be an integer between 1 and 50.')
        }
        if (typeof offset !== 'number' || !Number.isInteger(offset) || offset < 0) {
          throw new Error('offset must be a non-negative integer.')
        }
        const ideas = (await readProjectCanvasRegister()).ideas ?? []
        return JSON.stringify({
          source: '.openmcp/lienzo/register.json',
          counts: { ideas: ideas.length, components: CANVAS_COMPONENTS.length },
          components: CANVAS_COMPONENTS,
          ideas: ideas.slice(offset, offset + limit).map(idea => ({
            ...idea,
            description: canvasTitlePreview(idea.description),
            assessment: canvasTitlePreview(idea.assessment),
          })),
          nextOffset: offset + limit < ideas.length ? offset + limit : null,
        })
      },
    },
    {
      name: 'workspace_canvas_read_idea',
      description: 'Read one complete idea, its evaluation, and explicitly linked Workspace components by exact Canvas idea ID.',
      inputSchema: {
        type: 'object',
        properties: { id: { type: 'string' } },
        required: ['id'],
      },
      execute: async args => {
        const id = requiredText(args, 'id', 30)
        const ideas = (await readProjectCanvasRegister()).ideas ?? []
        const idea = ideas.find(item => item.id === id)
        if (!idea) throw new Error(`Canvas idea "${id}" was not found.`)
        return JSON.stringify({
          ...idea,
          components: idea.componentIds.map(componentId =>
            CANVAS_COMPONENTS.find(component => component.id === componentId)),
        })
      },
    },
    {
      name: 'workspace_canvas_create_idea',
      description: 'Capture a user idea in the persistent visual Canvas, optionally linking known Workspace components. This does not assign or execute work.',
      inputSchema: {
        type: 'object',
        properties: {
          title: { type: 'string', description: 'Idea headline (1-160 characters).' },
          description: { type: 'string', description: 'User-authored idea and context (1-4000 characters).' },
          componentIds: { type: 'array', items: { type: 'string' }, description: 'Existing component IDs from workspace_canvas_get_ideas.' },
          createdBy: { type: 'string' },
        },
        required: ['title', 'description'],
      },
      execute: async args => JSON.stringify(await createProjectCanvasIdea(
        requiredText(args, 'title', 160),
        requiredText(args, 'description', 4000),
        canvasIdeaComponentIds(args.componentIds),
        args.createdBy === undefined ? 'workspace MCP agent' : requiredText(args, 'createdBy', 100),
      )),
    },
    {
      name: 'workspace_canvas_update_idea',
      description:
        'Record an AI evaluation on a Canvas idea. Preserve the user-authored title and description; write your analysis to assessment, ' +
        'link only catalog componentIds, and change status only when the evidence supports it. This never approves or executes a task.',
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          assessment: { type: 'string', description: 'Evaluation, implications, component interactions, uncertainties, and suggested next step (up to 4000 characters).' },
          status: { type: 'string', enum: ['captured', 'evaluating', 'accepted', 'deferred'] },
          componentIds: { type: 'array', items: { type: 'string' }, description: 'Existing component IDs from workspace_canvas_get_ideas.' },
          updatedBy: { type: 'string' },
        },
        required: ['id'],
      },
      execute: async args => {
        if (args.assessment === undefined && args.status === undefined && args.componentIds === undefined) {
          throw new Error('Provide assessment, status, or componentIds to update the idea.')
        }
        const assessment = args.assessment === undefined
          ? undefined
          : args.assessment
        if (assessment !== undefined &&
          (typeof assessment !== 'string' || assessment.length > 4000)) {
          throw new Error('assessment must be a string no longer than 4000 characters.')
        }
        return JSON.stringify(await updateProjectCanvasIdea(
          requiredText(args, 'id', 30),
          {
            ...(assessment !== undefined ? { assessment } : {}),
            ...(args.status !== undefined ? { status: canvasIdeaStatus(args) } : {}),
            ...(args.componentIds !== undefined ? { componentIds: canvasIdeaComponentIds(args.componentIds) } : {}),
          },
          args.updatedBy === undefined ? 'workspace MCP agent' : requiredText(args, 'updatedBy', 100),
        ))
      },
    },
    {
      name: 'workspace_canvas_read_context',
      description: 'Read one full project-context section by its exact title.',
      inputSchema: {
        type: 'object',
        properties: { title: { type: 'string' } },
        required: ['title'],
      },
      execute: async args => {
        const title = requiredText(args, 'title', 120)
        const register = await readProjectCanvasRegister()
        const matches = register.state.sections.filter(section =>
          section.title.toLocaleLowerCase() === title.toLocaleLowerCase())
        if (matches.length > 1) throw new Error(`Canvas state contains duplicate section "${title}".`)
        if (!matches[0]) throw new Error(`Canvas state section "${title}" was not found.`)
        return JSON.stringify(matches[0])
      },
    },
    {
      name: 'workspace_canvas_read_blocker',
      description: 'Read the full description of one canonical Canvas blocker by exact ID.',
      inputSchema: {
        type: 'object',
        properties: { id: { type: 'string' } },
        required: ['id'],
      },
      execute: async args => {
        const id = requiredText(args, 'id', 30)
        const register = await readProjectCanvasRegister()
        const blocker = register.blockers.find(item => item.id === id)
        if (!blocker) throw new Error(`Canvas blocker "${id}" was not found.`)
        return JSON.stringify(blocker)
      },
    },
    {
      name: 'workspace_canvas_create_task',
      description: 'Create a pending task in the persistent canonical project Canvas register.',
      inputSchema: {
        type: 'object',
        properties: {
          title: { type: 'string', description: 'Short, actionable task title.' },
          description: { type: 'string', description: 'Context, acceptance criteria, and relevant references.' },
          createdBy: { type: 'string', description: 'Agent or participant creating the record.' },
        },
        required: ['title', 'description'],
      },
      execute: async args => JSON.stringify(await createProjectCanvasTask(
        requiredText(args, 'title', 300),
        requiredText(args, 'description', 20_000),
        args.createdBy === undefined ? 'workspace MCP agent' : requiredText(args, 'createdBy', 100),
      )),
    },
    {
      name: 'workspace_canvas_update_task',
      description: 'Update a canonical Canvas task status after verifying its actual work state.',
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'Exact task ID returned by workspace_canvas_get_register.' },
          status: { type: 'string', enum: ['review', 'pending', 'in_progress', 'blocked', 'completed'] },
          updatedBy: { type: 'string', description: 'Agent or participant updating the record.' },
        },
        required: ['id', 'status'],
      },
      execute: async args => JSON.stringify(await updateProjectCanvasTask(
        requiredText(args, 'id', 30),
        canvasTaskStatus(args),
        args.updatedBy === undefined ? 'workspace MCP agent' : requiredText(args, 'updatedBy', 100),
      )),
    },
    {
      name: 'workspace_canvas_update_state',
      description: 'Update one named section of the canonical project context in the Canvas.',
      inputSchema: {
        type: 'object',
        properties: {
          title: { type: 'string', description: 'Existing context section title, e.g. Estado actual.' },
          content: { type: 'string', description: 'Complete current content for the section.' },
          updatedBy: { type: 'string' },
        },
        required: ['title', 'content'],
      },
      execute: async args => JSON.stringify(await updateProjectCanvasStateSection(
        requiredText(args, 'title', 120),
        requiredText(args, 'content', 20_000),
        args.updatedBy === undefined ? 'workspace MCP agent' : requiredText(args, 'updatedBy', 100),
      )),
    },
    {
      name: 'workspace_canvas_create_blocker',
      description: 'Record a potential blocker in the canonical Canvas as review-required, not as a verified active blocker.',
      inputSchema: {
        type: 'object',
        properties: {
          title: { type: 'string' },
          description: { type: 'string' },
          createdBy: { type: 'string' },
        },
        required: ['title', 'description'],
      },
      execute: async args => JSON.stringify(await createProjectCanvasBlocker(
        requiredText(args, 'title', 300),
        requiredText(args, 'description', 20_000),
        args.createdBy === undefined ? 'workspace MCP agent' : requiredText(args, 'createdBy', 100),
      )),
    },
    {
      name: 'workspace_canvas_report_component',
      description:
        'Create a review-required report about a known Workspace component. This records an observation only; ' +
        'it does not verify the issue, mark it active, trigger diagnostics, or change component behavior.',
      inputSchema: {
        type: 'object',
        properties: {
          componentId: {
            type: 'string',
            enum: CANVAS_COMPONENTS.map(component => component.id),
            description: 'Stable ID of a component returned by workspace_canvas_get_register.',
          },
          description: { type: 'string', maxLength: 2000 },
        },
        required: ['componentId', 'description'],
      },
      execute: async args => JSON.stringify(await createWorkspaceComponentReport(
        args.componentId,
        args.description,
      )),
    },
    {
      name: 'workspace_canvas_update_blocker',
      description: 'Update a Canvas blocker after checking its actual status.',
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          status: { type: 'string', enum: ['review', 'active', 'resolved'] },
          updatedBy: { type: 'string' },
        },
        required: ['id', 'status'],
      },
      execute: async args => JSON.stringify(await updateProjectCanvasBlocker(
        requiredText(args, 'id', 30),
        canvasBlockerStatus(args),
        args.updatedBy === undefined ? 'workspace MCP agent' : requiredText(args, 'updatedBy', 100),
      )),
    },
    {
      name: 'workspace_canvas_read_acta',
      description: 'Read one complete acta from the canonical Canvas register by its exact filename.',
      inputSchema: {
        type: 'object',
        properties: { file: { type: 'string' } },
        required: ['file'],
      },
      execute: async args => {
        const file = requiredText(args, 'file', 100)
        if (!/^acta-\d{3}-[a-z0-9-]+\.md$/.test(file)) throw new Error('file must be a valid Canvas acta filename.')
        const register = await readProjectCanvasRegister()
        const note = register.notes.find(item => item.file === file)
        if (!note) throw new Error(`Canvas acta "${file}" was not found.`)
        return JSON.stringify({ summary: { ...note, content: undefined }, text: note.content })
      },
    },
    {
      name: 'workspace_canvas_create_acta',
      description:
        'Create a new acta in the canonical Canvas register. New actas always start as pending and are never included in approved context automatically.',
      inputSchema: {
        type: 'object',
        properties: {
          title: { type: 'string' },
          body: { type: 'string', description: 'Acta content, including evidence labels such as [C], [I], [R], and [?].' },
          createdBy: { type: 'string' },
        },
        required: ['title', 'body'],
      },
      execute: async args => JSON.stringify(await createProjectCanvasActa(
        requiredText(args, 'title', 200),
        requiredText(args, 'body', 190_000),
        args.createdBy === undefined ? 'workspace MCP agent' : requiredText(args, 'createdBy', 100),
      )),
    },
    {
      name: 'workspace_canvas_set_acta_approval',
      description:
        'Set an acta approval state. The userApproved field must be true only after explicit user authorization; never infer approval from reading or creating an acta.',
      inputSchema: {
        type: 'object',
        properties: {
          file: { type: 'string' },
          approval: { type: 'string', enum: ['approved', 'pending'] },
          userApproved: { type: 'boolean' },
        },
        required: ['file', 'approval', 'userApproved'],
      },
      execute: async args => {
        if (args.approval !== 'approved' && args.approval !== 'pending') {
          throw new Error('approval must be approved or pending.')
        }
        return JSON.stringify(await setProjectCanvasActaApproval(
          requiredText(args, 'file', 100),
          args.approval,
          args.userApproved === true,
        ))
      },
    },
  ]
}
