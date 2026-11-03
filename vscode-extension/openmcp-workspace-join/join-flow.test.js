const test = require('node:test')
const assert = require('node:assert/strict')
const {
  connectToWorkspace,
  disconnectWorkspacePresence,
  getWorkspaceMcpChannelStatus,
  getWorkspaceMcpEndpoint,
  getWorkspaceVSCodeAdaptationMode,
  invokeWorkspaceTool,
  parseCapabilities,
  REQUEST_SECRET_KEY,
  TOKEN_SECRET_KEY,
  refreshWorkspacePresence,
  restoreWorkspaceConnection,
} = require('./join-flow')

function response(body, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => body }
}

test('requests read-only by default and stores approved access before registration', async () => {
  const calls = []
  const secrets = new Map()
  const result = await connectToWorkspace({
    identity: { participantId: 'vscode-copilot', provider: 'vscode-copilot', displayName: 'Copilot in VS Code' },
    secretStorage: {
      get: async key => secrets.get(key),
      store: async (key, value) => secrets.set(key, value),
      delete: async key => secrets.delete(key),
    },
    fetchImpl: async (url, init) => {
      const body = JSON.parse(init.body)
      calls.push({ url, body })
      if (url.endsWith('/create')) {
        return response({ requestId: 'request-1', requestSecret: 'secret-1', expiresAt: Date.now() + 10_000 })
      }
      if (url.endsWith('/poll')) {
        return response({ status: 'approved', accessToken: 'very-secret-access-token' })
      }
      if (url.endsWith('/register')) {
        assert.equal(secrets.get(TOKEN_SECRET_KEY), 'very-secret-access-token')
        return response({
          participant: { id: 'vscode-copilot', displayName: 'Copilot in VS Code' },
          capabilities: ['workspace.read'],
        })
      }
      throw new Error(`Unexpected URL: ${url}`)
    },
    sleep: async () => {},
  })

  assert.deepEqual(calls[0].body.capabilities, ['workspace.read'])
  assert.deepEqual(calls[0].body, {
    participantId: 'vscode-copilot',
    provider: 'vscode-copilot',
    displayName: 'Copilot in VS Code',
    capabilities: ['workspace.read'],
  })
  assert.equal(calls[1].body.requestSecret, 'secret-1')
  assert.deepEqual(result.registration.capabilities, ['workspace.read'])
  assert.equal(result.resumed, false)
  assert.equal(JSON.stringify(result).includes('very-secret-access-token'), false)
})

test('re-registers a valid saved token without creating a new request', async () => {
  const secrets = new Map([[TOKEN_SECRET_KEY, 'saved-secret-token']])
  const urls = []
  const result = await connectToWorkspace({
    identity: { participantId: 'vscode-copilot', provider: 'vscode-copilot', displayName: 'Copilot in VS Code' },
    secretStorage: {
      get: async key => secrets.get(key),
      store: async (key, value) => secrets.set(key, value),
      delete: async key => secrets.delete(key),
    },
    fetchImpl: async (url, init) => {
      urls.push(url)
      assert.deepEqual(JSON.parse(init.body), { accessToken: 'saved-secret-token' })
      return response({ participant: { id: 'vscode-copilot' }, capabilities: ['workspace.read'] })
    },
  })

  assert.deepEqual(urls, ['http://127.0.0.1:3007/api/workspace/mcp-join-requests/register'])
  assert.equal(result.resumed, true)
})

test('restores a saved permanent grant without creating a join request', async () => {
  const secrets = new Map([[TOKEN_SECRET_KEY, 'saved-secret-token']])
  const calls = []
  const result = await restoreWorkspaceConnection({
    secretStorage: { get: async key => secrets.get(key) },
    baseUrl: 'http://127.0.0.1:3010',
    fetchImpl: async (url, init) => {
      calls.push({ url, body: JSON.parse(init.body) })
      return response({ participant: { id: 'vscode-copilot' }, capabilities: ['workspace.read'] })
    },
  })

  assert.deepEqual(calls, [{
    url: 'http://127.0.0.1:3010/api/workspace/mcp-join-requests/register',
    body: { accessToken: 'saved-secret-token' },
  }])
  assert.equal(result.resumed, true)
  assert.equal(JSON.stringify(result).includes('saved-secret-token'), false)
})

test('does not request new access when restoring without a saved grant', async () => {
  let fetchCalls = 0
  await assert.rejects(restoreWorkspaceConnection({
    secretStorage: { get: async () => undefined },
    fetchImpl: async () => {
      fetchCalls += 1
      return response({})
    },
  }), /Connect to Workspace/)
  assert.equal(fetchCalls, 0)
})

test('refreshes Workspace presence using only the stored access token', async () => {
  const secrets = new Map([[TOKEN_SECRET_KEY, 'saved-secret-token']])
  const calls = []
  const registration = await refreshWorkspacePresence({
    secretStorage: { get: async key => secrets.get(key) },
    baseUrl: 'http://127.0.0.1:3010',
    fetchImpl: async (url, init) => {
      calls.push({ url, body: JSON.parse(init.body) })
      return response({ participant: { id: 'vscode-copilot' }, capabilities: ['workspace.read'] })
    },
  })

  assert.deepEqual(calls, [{
    url: 'http://127.0.0.1:3010/api/workspace/mcp-join-requests/presence',
    body: { accessToken: 'saved-secret-token', status: 'online' },
  }])
  assert.deepEqual(registration.capabilities, ['workspace.read'])
})

test('invokes authenticated Workspace tools over MCP with a scoped participant ID', async () => {
  const calls = []
  const result = await invokeWorkspaceTool({
    secretStorage: { get: async () => 'saved-secret-token' },
    toolName: 'workspace_poll_tasks',
    participantId: 'vscode-copilot',
    args: {},
    baseUrl: 'http://127.0.0.1:3010',
    fetchImpl: async url => {
      assert.equal(url, 'http://127.0.0.1:3010/api/workspace/mcp-endpoint')
      return response({ endpoint: 'http://127.0.0.1:3011/mcp', reachable: true })
    },
    callMcpTool: async options => {
      calls.push(options)
      return '[{"id":"task-1"}]'
    },
  })

  assert.deepEqual(calls, [{
    endpoint: 'http://127.0.0.1:3011/mcp',
    toolName: 'workspace_poll_tasks',
    args: {
      accessToken: 'saved-secret-token',
      participantId: 'vscode-copilot',
    },
  }])
  assert.equal(result, '[{"id":"task-1"}]')
  await assert.rejects(invokeWorkspaceTool({
    secretStorage: { get: async () => undefined },
    toolName: 'workspace_poll_tasks',
  }), /No approved Workspace access token/)
  await assert.rejects(invokeWorkspaceTool({
    secretStorage: { get: async () => 'saved-secret-token' },
    toolName: 'arbitrary_tool',
  }), /valid Workspace tool name/)
  await assert.rejects(invokeWorkspaceTool({
    secretStorage: { get: async () => 'saved-secret-token' },
    toolName: 'workspace_poll_tasks',
  }), /participant ID is required/)
})

test('adds the MCP send guard to the user-confirmed instance action', async () => {
  let invocation
  await invokeWorkspaceTool({
    secretStorage: { get: async () => 'saved-secret-token' },
    toolName: 'workspace_send_instance_prompt',
    args: { agentId: 'relay-1', prompt: 'Check the deployment status' },
    endpoint: 'http://127.0.0.1:3010/mcp',
    callMcpTool: async options => {
      invocation = options
      return 'sent'
    },
  })
  assert.deepEqual(invocation, {
    endpoint: 'http://127.0.0.1:3010/mcp',
    toolName: 'workspace_send_instance_prompt',
    args: {
      accessToken: 'saved-secret-token',
      agentId: 'relay-1',
      prompt: 'Check the deployment status',
      userApproved: true,
    },
  })
})

test('discovers the configured MCP endpoint and rejects non-loopback endpoints', async () => {
  const calls = []
  const endpoint = await getWorkspaceMcpEndpoint({
    baseUrl: 'http://127.0.0.1:3010',
    fetchImpl: async url => {
      calls.push(url)
      return response({
        endpoint: 'http://127.0.0.1:3210/mcp',
        reachable: true,
      })
    },
  })
  assert.equal(endpoint, 'http://127.0.0.1:3210/mcp')
  assert.deepEqual(calls, ['http://127.0.0.1:3010/api/workspace/mcp-endpoint'])
  await assert.rejects(getWorkspaceMcpEndpoint({
    fetchImpl: async () => response({
      endpoint: 'https://remote.example/mcp',
      reachable: true,
    }),
  }), /non-loopback or unsupported/)
  await assert.rejects(getWorkspaceMcpEndpoint({
    fetchImpl: async () => response({
      endpoint: 'http://127.0.0.1:3210/mcp',
      reachable: false,
    }),
  }), /not active/)
})

test('reports whether the Workspace MCP tool channel is reachable', async () => {
  assert.deepEqual(await getWorkspaceMcpChannelStatus({
    fetchImpl: async () => response({
      endpoint: 'http://127.0.0.1:3210/mcp',
      reachable: true,
    }),
  }), {
    reachable: true,
    endpoint: 'http://127.0.0.1:3210/mcp',
  })

  assert.deepEqual(await getWorkspaceMcpChannelStatus({
    fetchImpl: async () => response({
      endpoint: 'http://127.0.0.1:3210/mcp',
      reachable: false,
    }),
  }), {
    reachable: false,
    error: 'The OpenMCP MCP endpoint is not active. Enable MCP Web mode in the existing OpenMCP process.',
  })
})

test('discovers the loopback MCP endpoint on older Workspace servers after a live health check', async () => {
  const calls = []
  const endpoint = await getWorkspaceMcpEndpoint({
    baseUrl: 'http://127.0.0.1:3010',
    mcpPort: 3210,
    fetchImpl: async url => {
      calls.push(url)
      if (url.endsWith('/api/workspace/mcp-endpoint')) return response({}, 404)
      return response({ available: true })
    },
  })
  assert.equal(endpoint, 'http://127.0.0.1:3210/mcp')
  assert.deepEqual(calls, [
    'http://127.0.0.1:3010/api/workspace/mcp-endpoint',
    'http://127.0.0.1:3210/relay/status',
  ])
})

test('does not use the legacy endpoint fallback when discovery is forbidden or MCP is unhealthy', async () => {
  const calls = []
  await assert.rejects(getWorkspaceMcpEndpoint({
    fetchImpl: async url => {
      calls.push(url)
      return response({ error: 'Forbidden.' }, 403)
    },
  }), /Forbidden/)
  assert.equal(calls.length, 1)

  await assert.rejects(getWorkspaceMcpEndpoint({
    mcpPort: 3210,
    fetchImpl: async url => url.endsWith('/mcp-endpoint')
      ? response({}, 404)
      : response({ available: false }),
  }), /endpoint is not active/)
})

test('disconnects presence and optionally revokes the grant', async () => {
  const calls = []
  await disconnectWorkspacePresence({
    secretStorage: { get: async () => 'saved-secret-token' },
    revokeAccess: true,
    fetchImpl: async (url, init) => {
      calls.push({ url, body: JSON.parse(init.body) })
      return response({ accessRevoked: true })
    },
  })

  assert.deepEqual(calls, [{
    url: 'http://127.0.0.1:3007/api/workspace/mcp-join-requests/presence',
    body: { accessToken: 'saved-secret-token', status: 'offline', revokeAccess: true },
  }])
})

test('reads the Workspace-selected VS Code adaptation mode', async () => {
  const mode = await getWorkspaceVSCodeAdaptationMode({
    baseUrl: 'http://127.0.0.1:3010',
    fetchImpl: async url => {
      assert.equal(url, 'http://127.0.0.1:3010/api/workspace/vscode-adaptation-mode')
      return response({ mode: 'temporary' })
    },
  })
  assert.equal(mode, 'temporary')
})

test('does not send a presence heartbeat without an approved access token', async () => {
  let requests = 0
  await assert.rejects(refreshWorkspacePresence({
    secretStorage: { get: async () => undefined },
    fetchImpl: async () => { requests += 1; return response({}) },
  }), /No approved Workspace access token/)
  assert.equal(requests, 0)
})

test('re-requests access when the saved token has been revoked', async () => {
  const secrets = new Map([[TOKEN_SECRET_KEY, 'revoked-token']])
  const urls = []
  const result = await connectToWorkspace({
    identity: { participantId: 'vscode-copilot', provider: 'vscode-copilot', displayName: 'Copilot in VS Code' },
    secretStorage: {
      get: async key => secrets.get(key),
      store: async (key, value) => secrets.set(key, value),
      delete: async key => secrets.delete(key),
    },
    fetchImpl: async (url, init) => {
      urls.push(url)
      if (url.endsWith('/register') && JSON.parse(init.body).accessToken === 'revoked-token') {
        return response({ error: 'Access revoked.' }, 401)
      }
      if (url.endsWith('/create')) {
        return response({ requestId: 'request-2', requestSecret: 'secret-2', expiresAt: Date.now() + 10_000 })
      }
      if (url.endsWith('/poll')) {
        return response({ status: 'approved', accessToken: 'replacement-token' })
      }
      if (url.endsWith('/register')) {
        return response({
          participant: { id: 'vscode-copilot', displayName: 'Copilot in VS Code' },
          capabilities: ['workspace.read'],
        })
      }
      throw new Error(`Unexpected URL: ${url}`)
    },
    sleep: async () => {},
  })

  assert.deepEqual(urls.map(url => url.split('/').at(-1)), ['register', 'create', 'poll', 'register'])
  assert.equal(secrets.get(TOKEN_SECRET_KEY), 'replacement-token')
  assert.equal(result.resumed, false)
})

test('resumes a pending request after VS Code reloads without creating a duplicate', async () => {
  const secrets = new Map()
  let cancelled = false
  let creates = 0
  const identity = {
    participantId: 'vscode-copilot',
    provider: 'vscode-copilot',
    displayName: 'Copilot in VS Code',
  }
  const secretStorage = {
    get: async key => secrets.get(key),
    store: async (key, value) => secrets.set(key, value),
    delete: async key => secrets.delete(key),
  }

  await assert.rejects(connectToWorkspace({
    identity,
    secretStorage,
    cancellationToken: { get isCancellationRequested() { return cancelled } },
    fetchImpl: async url => {
      if (url.endsWith('/create')) {
        creates += 1
        return response({
          requestId: 'pending-request',
          requestSecret: 'pending-secret',
          expiresAt: Date.now() + 10_000,
        })
      }
      if (url.endsWith('/poll')) return response({ status: 'pending' })
      throw new Error(`Unexpected URL: ${url}`)
    },
    sleep: async () => { cancelled = true },
  }), /cancelled/)

  assert.ok(secrets.has(REQUEST_SECRET_KEY))
  cancelled = false
  const calls = []
  const result = await connectToWorkspace({
    identity,
    secretStorage,
    fetchImpl: async (url, init) => {
      calls.push(url)
      if (url.endsWith('/poll')) {
        assert.deepEqual(JSON.parse(init.body), {
          requestId: 'pending-request',
          requestSecret: 'pending-secret',
        })
        return response({ status: 'approved', accessToken: 'approved-secret-token' })
      }
      if (url.endsWith('/register')) {
        return response({ participant: { id: identity.participantId }, capabilities: ['workspace.read'] })
      }
      throw new Error(`Unexpected URL: ${url}`)
    },
    sleep: async () => {},
  })

  assert.equal(creates, 1)
  assert.deepEqual(calls.map(url => url.split('/').at(-1)), ['poll', 'register'])
  assert.equal(secrets.has(REQUEST_SECRET_KEY), false)
  assert.equal(secrets.get(TOKEN_SECRET_KEY), 'approved-secret-token')
  assert.equal(result.registration.participant.id, identity.participantId)
})

test('rejects unsupported or empty permission requests before network access', () => {
  assert.throws(() => parseCapabilities([]), /Choose one or more/)
  assert.throws(() => parseCapabilities(['unknown.permission']), /Choose one or more/)
  assert.deepEqual(parseCapabilities(['workspace.read', 'workspace.read']), ['workspace.read'])
})
