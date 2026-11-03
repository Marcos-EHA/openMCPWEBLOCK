import {
  getWorkspaceMCPAccessStore,
  type WorkspaceMCPCapability,
  type WorkspaceMCPAccessStore,
} from './WorkspaceMCPAccessStore.js'
import { getWorkspaceMCPTools } from './WorkspaceMCPTools.js'
import { workspaceParticipants, type WorkspaceParticipants } from './WorkspaceParticipants.js'

const TOOL_CAPABILITIES: Readonly<Record<string, WorkspaceMCPCapability>> = {
  workspace_get_overview: 'workspace.read',
  workspace_get_state: 'workspace.collaborate',
  workspace_list_instances: 'instances.inspect',
  workspace_inspect_instance: 'instances.inspect',
  workspace_send_instance_prompt: 'instances.interact',
  workspace_poll_tasks: 'workspace.collaborate',
  workspace_complete_task: 'workspace.collaborate',
  workspace_post_message: 'workspace.collaborate',
  workspace_read_messages: 'workspace.collaborate',
}

type WorkspaceTool = {
  name: string
  execute: (args: Record<string, unknown>) => Promise<string>
}

type Dependencies = {
  accessStore?: Pick<WorkspaceMCPAccessStore, 'authenticate'>
  participants?: WorkspaceParticipants
  tools?: WorkspaceTool[]
}

export async function invokeWorkspaceExtensionTool(
  accessToken: string,
  toolName: string,
  args: Record<string, unknown>,
  dependencies: Dependencies = {},
): Promise<string> {
  const access = (dependencies.accessStore ?? getWorkspaceMCPAccessStore()).authenticate(accessToken)
  if (!access) {
    throw Object.assign(new Error('Workspace access is missing, invalid, expired, or revoked.'), { status: 401 })
  }
  const capability = TOOL_CAPABILITIES[toolName]
  if (!capability) {
    throw Object.assign(new Error(`Workspace extension tool "${toolName}" is not enabled.`), { status: 403 })
  }
  if (!access.capabilities.includes(capability)) {
    throw Object.assign(new Error(`Workspace access denied: "${capability}" permission is required.`), {
      status: 403,
    })
  }
  if ('accessToken' in args) {
    throw Object.assign(new Error('Workspace access tokens must not be forwarded as tool arguments.'), { status: 400 })
  }

  const scopedArgs = { ...args }
  if (toolName === 'workspace_poll_tasks' || toolName === 'workspace_complete_task' ||
    toolName === 'workspace_post_message') {
    const suppliedId = typeof scopedArgs.participantId === 'string'
      ? scopedArgs.participantId
      : undefined
    if (suppliedId && suppliedId !== access.participantId) {
      throw Object.assign(new Error('A paired participant may only act as its own participant ID.'), {
        status: 403,
      })
    }
    scopedArgs.participantId = access.participantId
  }
  if (toolName === 'workspace_inspect_instance' && scopedArgs.includeConversation === true) {
    throw Object.assign(new Error('Private conversation content is not available through instance inspection.'), {
      status: 403,
    })
  }
  if (toolName === 'workspace_send_instance_prompt') {
    scopedArgs.userApproved = true
  }

  const tool = (dependencies.tools ?? getWorkspaceMCPTools()).find(candidate => candidate.name === toolName)
  if (!tool) {
    throw Object.assign(new Error(`Workspace tool "${toolName}" is unavailable.`), { status: 503 })
  }
  return tool.execute(scopedArgs)
}
