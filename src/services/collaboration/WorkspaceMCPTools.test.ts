import { describe, expect, test } from 'bun:test'
import { getWorkspaceMCPTools, createWorkspaceComponentReport } from './WorkspaceMCPTools.js'
import { workspaceParticipants } from './WorkspaceParticipants.js'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { migrateLegacyProjectDocuments, readProjectCanvasRegister } from './ProjectCanvasStore.js'

function findTool(name: string) {
  const tool = getWorkspaceMCPTools().find(candidate => candidate.name === name)
  if (!tool) throw new Error(`Missing workspace tool "${name}".`)
  return tool
}

describe('WorkspaceMCPTools', () => {
  test('provides generic workspace access to instances for IDE clients', async () => {
    const tools = getWorkspaceMCPTools()
    expect(tools.map(tool => tool.name)).toEqual([
      'workspace_safe_status',
      'workspace_get_overview',
      'workspace_inspect_participant',
      'workspace_join',
      'workspace_request_join',
      'workspace_poll_join_request',
      'workspace_update_presence',
      'workspace_get_state',
      'workspace_list_instances',
      'workspace_inspect_instance',
      'workspace_send_instance_prompt',
      'workspace_list_local_conversations',
      'workspace_read_linked_conversation',
      'workspace_open_local_conversation',
      'workspace_send_local_prompt',
      'workspace_assign_task',
      'workspace_poll_tasks',
      'workspace_complete_task',
      'workspace_post_message',
      'workspace_read_messages',
      'workspace_canvas_get_register',
      'workspace_canvas_read_task',
      'workspace_canvas_get_ideas',
      'workspace_canvas_read_idea',
      'workspace_canvas_create_idea',
      'workspace_canvas_update_idea',
      'workspace_canvas_read_context',
      'workspace_canvas_read_blocker',
      'workspace_canvas_create_task',
      'workspace_canvas_update_task',
      'workspace_canvas_update_state',
      'workspace_canvas_create_blocker',
      'workspace_canvas_report_component',
      'workspace_canvas_update_blocker',
      'workspace_canvas_read_acta',
      'workspace_canvas_create_acta',
      'workspace_canvas_set_acta_approval',
    ])
    expect(findTool('workspace_inspect_instance').inputSchema).toMatchObject({
      oneOf: [
        { required: ['agentId'] },
        { required: ['sourceId'] },
      ],
    })
    expect(findTool('workspace_inspect_participant').inputSchema).toMatchObject({
      required: ['participantId'],
    })
    expect(findTool('workspace_send_local_prompt').inputSchema).toMatchObject({
      required: ['instanceId', 'conversationId', 'expectedModel', 'prompt', 'userApproved'],
    })
    await expect(findTool('workspace_send_instance_prompt').execute({
      sourceId: 'master-not-selected',
      prompt: 'hello',
      userApproved: false,
    })).rejects.toThrow('requires explicit user approval')
    await expect(findTool('workspace_send_local_prompt').execute({
      instanceId: 'local-antigravity-not-selected',
      conversationId: 'chat-id',
      expectedModel: 'Claude Opus 4.6',
      prompt: 'continue',
      userApproved: false,
    })).rejects.toThrow('requires explicit user approval')
    await expect(findTool('workspace_canvas_update_task').execute({
      id: 'T-001',
      status: 'active',
    })).rejects.toThrow('status must be one of')
    await expect(findTool('workspace_canvas_update_blocker').execute({
      id: 'B-001',
      status: 'pending',
    })).rejects.toThrow('status must be one of')
    await expect(findTool('workspace_canvas_report_component').execute({
      componentId: 'missing-component',
      description: 'Should reject.',
    })).rejects.toThrow('Unknown Workspace component')
    await expect(findTool('workspace_canvas_create_idea').execute({
      title: 'Bad link',
      description: 'Should reject.',
      componentIds: ['missing-component'],
    })).rejects.toThrow('Unknown Workspace component')
    await expect(findTool('workspace_canvas_update_idea').execute({
      id: 'I-001',
      status: 'review',
    })).rejects.toThrow('status must be one of')
    await expect(findTool('workspace_canvas_read_acta').execute({
      file: '..\\secret.md',
    })).rejects.toThrow('valid Canvas acta filename')
    await expect(findTool('workspace_canvas_set_acta_approval').execute({
      file: 'acta-001-nota.md',
      approval: 'approved',
      userApproved: false,
    })).rejects.toThrow('requires explicit user approval')
  })

  test('provides an agent report tool that only records known components for review', async () => {
    const schema = findTool('workspace_canvas_report_component').inputSchema
    expect(schema).toMatchObject({
      required: ['componentId', 'description'],
      properties: {
        componentId: { enum: expect.arrayContaining(['workspace-mcp-connections', 'workspace-instances']) },
        description: { type: 'string', maxLength: 2000 },
      },
    })
    expect(findTool('workspace_canvas_report_component').description)
      .toContain('does not verify the issue')

    const root = await mkdtemp(join(tmpdir(), 'workspace-component-report-'))
    try {
      await mkdir(join(root, '.agents'), { recursive: true })
      await writeFile(join(root, '.agents', 'TAREAS.md'), '## COMPLETADAS\n- [x] [T-001] Seed\n', 'utf8')
      await migrateLegacyProjectDocuments(root)
      const report = await createWorkspaceComponentReport(
        'workspace-mcp-connections',
        'VS Code no muestra las herramientas.',
        root,
      )
      expect(report).toMatchObject({
        origin: 'workspace-report',
        componentId: 'workspace-mcp-connections',
        status: 'review',
        updatedBy: 'Workspace MCP agent',
      })
      expect((await readProjectCanvasRegister(root)).blockers).toContainEqual(report)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test('provides one bounded, privacy-safe project and runtime overview', async () => {
    const text = await findTool('workspace_get_overview').execute({})
    const overview = JSON.parse(text) as {
      mcp: { status: string; verifiedBy: string }
      status: string
      issues: string[]
      canvas: { status: string; data?: { counts: { tasks: number; blockers: number; actas: number } } }
      instances: { status: string }
      ide: {
        participantCounts: Record<string, number>
        taskCounts: Record<string, number>
        recentTasks: Array<Record<string, unknown>>
      }
      collaboration: { openIssues: number }
      privacy: Record<string, boolean>
    }

    expect(text.length).toBeLessThan(20_000)
    expect(overview.mcp.status).toBe('responding')
    expect(overview.mcp.verifiedBy).toContain('received and completed')
    expect(['healthy', 'attention', 'degraded']).toContain(overview.status)
    expect(['ok', 'error']).toContain(overview.canvas.status)
    expect(['ok', 'error']).toContain(overview.instances.status)
    expect(overview.ide.participantCounts).toHaveProperty('offline')
    expect(overview.ide.taskCounts).toHaveProperty('pending')
    expect(overview.ide.recentTasks.every(task =>
      !('prompt' in task) && !('response' in task) && !('error' in task),
    )).toBe(true)
    expect(typeof overview.collaboration.openIssues).toBe('number')
    expect(overview.privacy).toEqual({
      conversationTextIncluded: false,
      taskPromptsIncluded: false,
      taskResponsesIncluded: false,
      pageContentsIncluded: false,
    })
    if (overview.canvas.status === 'ok') {
      expect(overview.canvas.data?.counts).toEqual({
        tasks: expect.any(Number),
        blockers: expect.any(Number),
        actas: expect.any(Number),
      })
    }
    expect(overview.issues.every(issue => typeof issue === 'string')).toBe(true)
  })

  test('inspects only the requested IDE participant without returning private content', async () => {
    const participantId = `workspace-inspect-test-${Date.now()}`
    await findTool('workspace_join').execute({
      id: participantId,
      provider: 'vscode-copilot',
      displayName: 'Private participant label',
      capabilities: ['code', 'review'],
    })
    const pending = workspaceParticipants.assignTask(participantId, 'PRIVATE TASK PROMPT')
    const claimed = workspaceParticipants.claimTasks(participantId)
    expect(claimed).toHaveLength(1)
    workspaceParticipants.completeTask({
      participantId,
      taskId: pending.id,
      response: 'PRIVATE TASK RESPONSE',
    })
    workspaceParticipants.postMessage(participantId, 'PRIVATE MESSAGE TEXT')
    workspaceParticipants.assignTask(participantId, 'PRIVATE PENDING TASK')
    workspaceParticipants.updatePresence({ id: participantId, status: 'offline' })

    const text = await findTool('workspace_inspect_participant').execute({ participantId })
    const inspection = JSON.parse(text) as {
      participant: Record<string, unknown>
      taskCounts: Record<string, number>
      recentTasks: Array<Record<string, unknown>>
      messages: { count: number; latestAt: number }
      assessment: string
      historyScope: string
      signals: Array<{ severity: string; code: string; suggestedAction: string }>
      privacy: Record<string, boolean>
    }

    expect(inspection.participant).toMatchObject({
      id: participantId,
      provider: 'vscode-copilot',
      status: 'offline',
      classification: 'voluntary-mcp-participant',
      identityAssurance: 'self-reported',
      launchOrigin: 'unverified',
    })
    expect(inspection.participant).not.toHaveProperty('activity')
    expect(inspection.taskCounts).toMatchObject({ completed: 1, pending: 1 })
    expect(inspection.recentTasks).toHaveLength(2)
    expect(inspection.recentTasks.every(task =>
      !('prompt' in task) && !('response' in task),
    )).toBe(true)
    expect(inspection.messages.count).toBe(2)
    expect(inspection.messages.latestAt).toBeGreaterThan(0)
    expect(inspection.assessment).toBe('attention')
    expect(inspection.historyScope).toContain('not a durable or complete history')
    expect(inspection.signals.map(signal => signal.code)).toEqual([
      'participant_offline',
      'mcp_self_registered',
      'tasks_unclaimed',
    ])
    expect(inspection.signals[2].suggestedAction).toContain('do not duplicate')
    expect(inspection.privacy).toEqual({
      taskPromptsIncluded: false,
      taskResponsesIncluded: false,
      taskErrorsIncluded: false,
      messageTextIncluded: false,
      activityTextIncluded: false,
    })
    expect(text).not.toContain('PRIVATE TASK PROMPT')
    expect(text).not.toContain('PRIVATE TASK RESPONSE')
    expect(text).not.toContain('PRIVATE MESSAGE TEXT')

    await expect(findTool('workspace_inspect_participant').execute({
      participantId: 'workspace-participant-does-not-exist',
    })).rejects.toThrow('has not joined')
  })

  test('supports IDE registration, workspace task delivery, completion, and messages', async () => {
    const id = `workspace-tool-test-${Date.now()}`
    const joined = JSON.parse(await findTool('workspace_join').execute({
      id,
      provider: 'vscode-copilot',
      displayName: 'Copilot in VS Code',
      capabilities: ['code', 'review'],
      origin: 'workspace-managed-local',
    }))
    expect(joined).toMatchObject({
      id,
      status: 'online',
      origin: 'mcp-self-registered',
      capabilities: ['code', 'review'],
    })

    const task = JSON.parse(await findTool('workspace_assign_task').execute({
      participantId: id,
      prompt: 'Review this change',
    }))
    const tasks = JSON.parse(await findTool('workspace_poll_tasks').execute({ participantId: id }))
    expect(tasks).toHaveLength(1)
    expect(tasks[0]).toMatchObject({ id: task.id, status: 'claimed' })

    const completed = JSON.parse(await findTool('workspace_complete_task').execute({
      participantId: id,
      taskId: task.id,
      response: 'Review complete.',
    }))
    expect(completed).toMatchObject({ status: 'completed', response: 'Review complete.' })
    const messages = JSON.parse(await findTool('workspace_read_messages').execute({ limit: 10 }))
    expect(messages.some((message: { participantId: string; text: string }) =>
      message.participantId === id && message.text.includes('Review complete.'),
    )).toBe(true)
  })

  test('rejects malformed workspace payloads rather than coercing them', async () => {
    await expect(findTool('workspace_join').execute({
      id: 'invalid-workspace-agent',
      provider: 'test',
      displayName: 'Invalid',
      capabilities: ['valid', 42],
    })).rejects.toThrow('capabilities must be an array of strings')
    await expect(findTool('workspace_read_messages').execute({ limit: 101 }))
      .rejects.toThrow('limit must be an integer')
  })

  test('keeps the default Canvas register response paginated and compact', async () => {
    const text = await findTool('workspace_canvas_get_register').execute({})
    const result = JSON.parse(text) as {
      counts: { tasks: number; blockers: number; notes: number }
      tasks: Array<Record<string, unknown>>
      blockers: Array<Record<string, unknown>>
      notes: Array<Record<string, unknown>>
      nextOffset: number | null
    }
    expect(text.length).toBeLessThan(20_000)
    expect(result.tasks.length).toBeLessThanOrEqual(10)
    expect(result.blockers.length).toBeLessThanOrEqual(10)
    expect(result.tasks.every(task => !('description' in task))).toBe(true)
    expect(result.blockers.every(blocker => !('description' in blocker))).toBe(true)
    expect([...result.tasks, ...result.blockers, ...result.notes].every(item =>
      typeof item.title === 'string' && item.title.length <= 180,
    )).toBe(true)
    expect(result.counts.tasks).toBeGreaterThanOrEqual(result.tasks.length)
    expect(result.counts.blockers).toBeGreaterThanOrEqual(result.blockers.length)
    expect(result.nextOffset).toBe(Math.max(result.counts.tasks, result.counts.blockers) > 10 ? 10 : null)
  })

  test('returns the requested next Canvas page without repeating the first page', async () => {
    const tool = findTool('workspace_canvas_get_register')
    const first = JSON.parse(await tool.execute({ limit: 3 })) as {
      tasks: Array<{ id: string }>
      blockers: Array<{ id: string }>
      nextOffset: number | null
    }
    expect(first.nextOffset).toBe(3)

    const second = JSON.parse(await tool.execute({ limit: 3, offset: first.nextOffset })) as {
      tasks: Array<{ id: string }>
      blockers: Array<{ id: string }>
      nextOffset: number | null
    }
    expect(second.tasks.map(task => task.id)).not.toEqual(first.tasks.map(task => task.id))
    expect(second.blockers.map(blocker => blocker.id)).not.toEqual(first.blockers.map(blocker => blocker.id))
  })
})
