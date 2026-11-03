const CAPABILITIES = new Set([
  'workspace.safe_read',
  'workspace.read',
  'workspace.collaborate',
  'instances.inspect',
  'instances.interact',
  'conversations.read',
  'conversations.interact',
  'canvas.write',
  'canvas.approve',
])
const { invokeMcpTool } = require('./mcp-client')

const TOKEN_SECRET_KEY = 'openmcp-workspace.access-token'
const REQUEST_SECRET_KEY = 'openmcp-workspace.join-request'
const DEFAULT_CAPABILITIES = ['workspace.read']

function responseError(result, fallback) {
  return typeof result?.error === 'string' && result.error
    ? result.error
    : fallback
}

function parseCapabilities(input) {
  const requested = input === undefined ? DEFAULT_CAPABILITIES : input
  if (!Array.isArray(requested) || requested.length === 0 ||
    requested.some(capability => typeof capability !== 'string' || !CAPABILITIES.has(capability))) {
    throw new Error('Choose one or more supported Workspace permissions.')
  }
  return [...new Set(requested)]
}

async function post(fetchImpl, baseUrl, route, body) {
  let response
  try {
    response = await fetchImpl(`${baseUrl}${route}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(5000),
    })
  } catch (error) {
    throw new Error(
      'The local Workspace UI is unavailable. Open it in the existing OpenMCP process, then retry.',
      { cause: error },
    )
  }
  let result
  try {
    result = await response.json()
  } catch (error) {
    throw new Error(`Workspace returned an invalid response (${response.status}).`, { cause: error })
  }
  if (!response.ok) {
    const failure = new Error(responseError(result, `Workspace returned HTTP ${response.status}.`))
    failure.status = response.status
    throw failure
  }
  return result
}

async function setWorkspacePresence({
  fetchImpl = fetch,
  secretStorage,
  status,
  revokeAccess = false,
  baseUrl = 'http://127.0.0.1:3007',
}) {
  if ((status !== 'online' && status !== 'offline') ||
    (revokeAccess && status !== 'offline')) {
    throw new Error('Workspace presence requires an online/offline status; revocation requires offline.')
  }
  const savedToken = await secretStorage.get(TOKEN_SECRET_KEY)
  if (!savedToken) {
    throw new Error('No approved Workspace access token is stored. Retry the Workspace connection.')
  }
  return post(
    fetchImpl,
    baseUrl,
    '/api/workspace/mcp-join-requests/presence',
    { accessToken: savedToken, status, ...(revokeAccess ? { revokeAccess: true } : {}) },
  )
}

async function refreshWorkspacePresence(options) {
  return setWorkspacePresence({ ...options, status: 'online' })
}

async function restoreWorkspaceConnection({
  fetchImpl = fetch,
  secretStorage,
  accessToken,
  baseUrl = 'http://127.0.0.1:3007',
}) {
  const token = accessToken ?? await secretStorage.get(TOKEN_SECRET_KEY)
  if (!token) {
    throw new Error('No approved Workspace access is saved. Connect to Workspace to request or restore access.')
  }
  const registration = await post(
    fetchImpl,
    baseUrl,
    '/api/workspace/mcp-join-requests/register',
    { accessToken: token },
  )
  return { registration, resumed: true }
}

async function getWorkspaceMcpEndpoint({
  fetchImpl = fetch,
  baseUrl = 'http://127.0.0.1:3007',
  mcpPort = Number(process.env.MCP_PORT || '3006'),
}) {
  if (!Number.isInteger(mcpPort) || mcpPort < 1 || mcpPort > 65535) {
    throw new Error('MCP_PORT must be an integer between 1 and 65535.')
  }
  let response
  try {
    response = await fetchImpl(`${baseUrl}/api/workspace/mcp-endpoint`, {
      cache: 'no-store',
      signal: AbortSignal.timeout(5000),
    })
  } catch (error) {
    throw new Error('The local Workspace UI is unavailable while discovering its MCP endpoint.', { cause: error })
  }
  if (response.status === 404) {
    return verifyLoopbackMcpEndpoint(`http://127.0.0.1:${mcpPort}/mcp`, fetchImpl)
  }
  let result
  try {
    result = await response.json()
  } catch (error) {
    throw new Error(`Workspace returned an invalid MCP endpoint response (${response.status}).`, { cause: error })
  }
  if (!response.ok) {
    throw new Error(responseError(result, `Workspace returned HTTP ${response.status} while discovering MCP.`))
  }
  if (result?.reachable !== true || typeof result.endpoint !== 'string') {
    throw new Error('The OpenMCP MCP endpoint is not active. Enable MCP Web mode in the existing OpenMCP process.')
  }
  return validateLoopbackMcpEndpoint(result.endpoint)
}

async function getWorkspaceMcpChannelStatus(options) {
  try {
    return {
      reachable: true,
      endpoint: await getWorkspaceMcpEndpoint(options),
    }
  } catch (error) {
    return {
      reachable: false,
      error: error instanceof Error ? error.message : String(error),
    }
  }
}

function validateLoopbackMcpEndpoint(value) {
  let endpoint
  try {
    endpoint = new URL(value)
  } catch (error) {
    throw new Error('Workspace returned an invalid MCP endpoint URL.', { cause: error })
  }
  if (endpoint.protocol !== 'http:' ||
    !['127.0.0.1', 'localhost', '[::1]'].includes(endpoint.hostname) ||
    endpoint.pathname !== '/mcp' || endpoint.username || endpoint.password ||
    endpoint.search || endpoint.hash) {
    throw new Error('Workspace returned a non-loopback or unsupported MCP endpoint.')
  }
  return endpoint.toString()
}

async function verifyLoopbackMcpEndpoint(endpoint, fetchImpl) {
  validateLoopbackMcpEndpoint(endpoint)
  let response
  try {
    response = await fetchImpl(`${new URL(endpoint).origin}/relay/status`, {
      cache: 'no-store',
      signal: AbortSignal.timeout(1000),
    })
  } catch (error) {
    throw new Error('The application MCP endpoint is not active. Enable MCP Web mode in the existing OpenMCP process.', {
      cause: error,
    })
  }
  let result
  try {
    result = await response.json()
  } catch (error) {
    throw new Error(`The application MCP health check returned an invalid response (${response.status}).`, { cause: error })
  }
  if (!response.ok || result?.available !== true) {
    throw new Error('The application MCP endpoint is not active. Enable MCP Web mode in the existing OpenMCP process.')
  }
  return endpoint
}

async function invokeWorkspaceTool({
  secretStorage,
  toolName,
  args = {},
  participantId,
  endpoint,
  baseUrl = 'http://127.0.0.1:3007',
  fetchImpl = fetch,
  callMcpTool = invokeMcpTool,
}) {
  if (typeof toolName !== 'string' || !toolName.startsWith('workspace_') ||
    !args || typeof args !== 'object' || Array.isArray(args)) {
    throw new Error('A valid Workspace tool name and argument object are required.')
  }
  const accessToken = await secretStorage.get(TOKEN_SECRET_KEY)
  if (!accessToken) {
    throw new Error('No approved Workspace access token is stored. Retry the Workspace connection.')
  }
  if ((toolName === 'workspace_poll_tasks' || toolName === 'workspace_complete_task' ||
    toolName === 'workspace_post_message') &&
    (typeof participantId !== 'string' || !participantId)) {
    throw new Error('A stable Workspace participant ID is required for participant-scoped MCP tools.')
  }
  const mcpArgs = { ...args, accessToken }
  if (toolName === 'workspace_poll_tasks' || toolName === 'workspace_complete_task' ||
    toolName === 'workspace_post_message') {
    mcpArgs.participantId = participantId
  }
  if (toolName === 'workspace_send_instance_prompt') mcpArgs.userApproved = true
  const mcpEndpoint = endpoint ?? await getWorkspaceMcpEndpoint({ fetchImpl, baseUrl })
  return callMcpTool({ endpoint: mcpEndpoint, toolName, args: mcpArgs })
}

async function disconnectWorkspacePresence(options) {
  return setWorkspacePresence({
    ...options,
    status: 'offline',
    ...(options?.revokeAccess ? { revokeAccess: true } : {}),
  })
}

async function getWorkspaceVSCodeAdaptationMode({
  fetchImpl = fetch,
  baseUrl = 'http://127.0.0.1:3007',
}) {
  let response
  try {
    response = await fetchImpl(`${baseUrl}/api/workspace/vscode-adaptation-mode`, {
      cache: 'no-store',
      signal: AbortSignal.timeout(5000),
    })
  } catch (error) {
    throw new Error('The local Workspace UI is unavailable while reading VS Code adaptation mode.', { cause: error })
  }
  let result
  try {
    result = await response.json()
  } catch (error) {
    throw new Error(`Workspace returned an invalid adaptation-mode response (${response.status}).`, { cause: error })
  }
  if (!response.ok) {
    throw new Error(responseError(result, `Workspace returned HTTP ${response.status}.`))
  }
  if (result?.mode !== null && result?.mode !== undefined &&
    result.mode !== 'temporary' && result.mode !== 'permanent') {
    throw new Error('Workspace returned an unsupported VS Code adaptation mode.')
  }
  return result?.mode ?? undefined
}

async function connectToWorkspace({
  fetchImpl = fetch,
  secretStorage,
  identity,
  capabilities,
  baseUrl = 'http://127.0.0.1:3007',
  cancellationToken,
  now = Date.now,
  sleep = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds)),
}) {
  const requestedCapabilities = parseCapabilities(capabilities)
  const savedToken = await secretStorage.get(TOKEN_SECRET_KEY)
  if (savedToken) {
    try {
      return await restoreWorkspaceConnection({ fetchImpl, secretStorage, accessToken: savedToken, baseUrl })
    } catch (error) {
      if (error.status !== 401) throw error
      await secretStorage.delete(TOKEN_SECRET_KEY)
    }
  }

  let ticket
  const savedRequest = await secretStorage.get(REQUEST_SECRET_KEY)
  if (savedRequest) {
    try {
      const parsed = JSON.parse(savedRequest)
      const validRecord = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      const validTicket = validRecord &&
        typeof parsed.requestId === 'string' &&
        typeof parsed.requestSecret === 'string' &&
        typeof parsed.expiresAt === 'number' &&
        Array.isArray(parsed.capabilities) &&
        parsed.capabilities.every(capability => typeof capability === 'string')
      const sameCapabilities = validTicket &&
        parsed.capabilities.length === requestedCapabilities.length &&
        requestedCapabilities.every(capability => parsed.capabilities.includes(capability))
      if (validTicket && parsed.expiresAt > now() && sameCapabilities) {
        ticket = parsed
      } else if (validTicket && parsed.expiresAt > now() && !sameCapabilities) {
        throw new Error('A different Workspace permission request is already pending. Resolve it before requesting another permission set.')
      } else {
        await secretStorage.delete(REQUEST_SECRET_KEY)
      }
    } catch (error) {
      if (error instanceof SyntaxError) {
        await secretStorage.delete(REQUEST_SECRET_KEY)
      } else {
        throw error
      }
    }
  }

  while (true) {
    if (!ticket) {
      ticket = await post(
        fetchImpl,
        baseUrl,
        '/api/workspace/mcp-join-requests/create',
        { ...identity, capabilities: requestedCapabilities },
      )
      if (typeof ticket.requestId !== 'string' || typeof ticket.requestSecret !== 'string' ||
        typeof ticket.expiresAt !== 'number') {
        throw new Error('Workspace returned an invalid join-request ticket.')
      }
      await secretStorage.store(REQUEST_SECRET_KEY, JSON.stringify({
        ...ticket,
        capabilities: requestedCapabilities,
      }))
    }

    while (now() < ticket.expiresAt) {
      if (cancellationToken?.isCancellationRequested) {
        throw new Error('Workspace join request was cancelled.')
      }
      const status = await post(
        fetchImpl,
        baseUrl,
        '/api/workspace/mcp-join-requests/poll',
        { requestId: ticket.requestId, requestSecret: ticket.requestSecret },
      )
      if (status.status === 'denied') {
        await secretStorage.delete(REQUEST_SECRET_KEY)
        throw new Error(status.reason === 'sentinel'
          ? 'Sentinel Gemini denied this Workspace join request.'
          : status.reason === 'review-failed'
            ? 'Sentinel could not review this request; no access was granted.'
            : 'The Workspace owner denied this join request.')
      }
      if (status.status === 'expired') {
        await secretStorage.delete(REQUEST_SECRET_KEY)
        ticket = undefined
        break
      }
      if (status.status === 'approved') {
        if (typeof status.accessToken !== 'string' || !status.accessToken) {
          throw new Error('Workspace approved the request but returned no access token.')
        }
        await secretStorage.store(TOKEN_SECRET_KEY, status.accessToken)
        await secretStorage.delete(REQUEST_SECRET_KEY)
        const registration = await post(
          fetchImpl,
          baseUrl,
          '/api/workspace/mcp-join-requests/register',
          { accessToken: status.accessToken },
        )
        return { registration, resumed: false }
      }
      await sleep(1000)
    }
    if (!ticket) continue
    throw new Error('The Workspace join request timed out. Ask Workspace to send a new request.')
  }
}

module.exports = {
  CAPABILITIES,
  REQUEST_SECRET_KEY,
  TOKEN_SECRET_KEY,
  connectToWorkspace,
  disconnectWorkspacePresence,
  getWorkspaceVSCodeAdaptationMode,
  getWorkspaceMcpEndpoint,
  getWorkspaceMcpChannelStatus,
  invokeWorkspaceTool,
  parseCapabilities,
  refreshWorkspacePresence,
  restoreWorkspaceConnection,
  setWorkspacePresence,
}
