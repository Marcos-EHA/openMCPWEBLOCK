const test = require('node:test')
const assert = require('node:assert/strict')
const { readFileSync } = require('node:fs')
const { join } = require('node:path')
const { parseCapabilities } = require('./join-flow')

function loadExtension(vscode, connectToWorkspace, dependencies = {}) {
  const module = { exports: {} }
  const source = readFileSync(join(__dirname, 'extension.js'), 'utf8')
  const timers = dependencies.timers ?? createTimerMock()
  const extensionRequire = name => {
    if (name === 'vscode') return vscode
    if (name === './join-flow') return {
      connectToWorkspace,
      disconnectWorkspacePresence: dependencies.disconnectWorkspacePresence ?? (async () => ({})),
      getWorkspaceMcpChannelStatus: dependencies.getWorkspaceMcpChannelStatus ?? (async () => ({
        reachable: true,
        endpoint: 'http://127.0.0.1:3006/mcp',
      })),
      getWorkspaceVSCodeAdaptationMode: dependencies.getWorkspaceVSCodeAdaptationMode ?? (async () => undefined),
      invokeWorkspaceTool: dependencies.invokeWorkspaceTool ?? (async () => ({})),
      parseCapabilities,
      refreshWorkspacePresence: dependencies.refreshWorkspacePresence ?? (async () => ({})),
      restoreWorkspaceConnection: dependencies.restoreWorkspaceConnection ?? (async () => ({
        resumed: true,
        registration: { capabilities: ['workspace.read'], participant: { displayName: 'Copilot' } },
      })),
    }
    throw new Error(`Unexpected extension dependency: ${name}`)
  }
  new Function('require', 'module', 'exports', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', source)(
    extensionRequire,
    module,
    module.exports,
    timers.setInterval,
    timers.clearInterval,
    timers.setTimeout,
    timers.clearTimeout,
  )
  const activate = module.exports.activate
  module.exports.activate = context => activate({
    ...context,
    extension: context.extension ?? { packageJSON: { version: '0.1.10' } },
  })
  return module.exports
}

function createTimerMock() {
  const callbacks = []
  const cleared = []
  const timeouts = []
  const clearedTimeouts = []
  return {
    callbacks,
    cleared,
    timeouts,
    clearedTimeouts,
    setInterval(callback, interval) {
      callbacks.push({ callback, interval })
      return callbacks.length
    },
    clearInterval(id) { cleared.push(id) },
    setTimeout(callback, delay) {
      timeouts.push({ callback, delay })
      return callbacks.length + timeouts.length
    },
    clearTimeout(id) { clearedTimeouts.push(id) },
  }
}

function createVSCodeMock() {
  const commands = new Map()
  const state = { status: undefined, tool: undefined, workspaceTool: undefined, tools: [], output: [] }
  const vscode = {
    StatusBarAlignment: { Left: 1 },
    CancellationTokenSource: class {
      listeners = new Set()
      token = {
        isCancellationRequested: false,
        onCancellationRequested: callback => {
          this.listeners.add(callback)
          return { dispose: () => this.listeners.delete(callback) }
        },
      }
      cancel() {
        this.token.isCancellationRequested = true
        for (const listener of this.listeners) listener()
      }
      dispose() {}
    },
    MarkdownString: class {
      constructor(value) { this.value = value }
    },
    LanguageModelToolResult: class {
      constructor(parts) { this.parts = parts }
    },
    LanguageModelTextPart: class {
      constructor(value) { this.value = value }
    },
    window: {
      createOutputChannel() {
        return { appendLine: line => state.output.push(line), dispose() {} }
      },
      createStatusBarItem() {
        state.status = { show() {}, dispose() {} }
        return state.status
      },
    },
    commands: {
      registerCommand(name, handler) {
        commands.set(name, handler)
        return { dispose() {} }
      },
    },
    lm: {
      registerTool(name, implementation) {
        state.tools.push(name)
        if (name === 'openmcp_join_workspace') state.tool = implementation
        if (name === 'openmcp_workspace_action') state.workspaceTool = implementation
        return { dispose() {} }
      },
    },
  }
  return { vscode, commands, state }
}

test('connects on first activation after explicit extension setup', async () => {
  const { vscode, state } = createVSCodeMock()
  const calls = []
  const timers = createTimerMock()
  let heartbeats = 0
  const globalState = { get: () => undefined, update: async () => {} }
  const extension = loadExtension(vscode, async options => {
    calls.push(options)
    return {
      resumed: false,
      registration: { capabilities: ['workspace.read'], participant: { displayName: 'Copilot' } },
    }
  }, {
    refreshWorkspacePresence: async () => {
      heartbeats += 1
      return { capabilities: ['workspace.read'] }
    },
    getWorkspaceVSCodeAdaptationMode: async () => undefined,
    timers,
  })

  extension.activate({ secrets: {}, globalState, subscriptions: [] })
  await new Promise(resolve => setImmediate(resolve))

  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0].capabilities, ['workspace.read'])
  assert.deepEqual(calls[0].identity, {
    participantId: 'vscode-copilot',
    provider: 'vscode-copilot',
    displayName: 'Copilot in VS Code',
  })
  assert.equal(calls[0].baseUrl, 'http://127.0.0.1:3007')
  assert.equal(state.status.text, '$(check) OpenMCP: conectado')
  assert.equal(state.status.command, 'openmcp-workspace-join.disconnect')
  assert.match(state.output[0], /approved/)
  assert.equal(timers.callbacks.length, 1)
  assert.equal(timers.callbacks[0].interval, 20_000)
  timers.callbacks[0].callback()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(heartbeats, 1)
  assert.equal(state.status.text, '$(check) OpenMCP: conectado')
})

test('openmcp_join_workspace reports MCP reachability and the actually loaded extension version', async () => {
  const { vscode, state } = createVSCodeMock()
  const timers = createTimerMock()
  const secrets = { get: async () => 'saved-access-token' }
  const extension = loadExtension(vscode, async () => ({
    resumed: true,
    registration: {
      capabilities: ['workspace.read'],
      participant: { displayName: 'Copilot' },
    },
  }), {
    timers,
    getWorkspaceMcpChannelStatus: async () => ({
      reachable: true,
      endpoint: 'http://127.0.0.1:3006/mcp',
    }),
  })

  extension.activate({
    secrets,
    globalState: {
      get: key => key === 'openmcp-workspace.activation-seen'
        ? true
        : key === 'openmcp-workspace.adaptation-mode' ? 'permanent' : undefined,
      update: async () => {},
    },
    subscriptions: [],
  })
  await new Promise(resolve => setImmediate(resolve))

  const result = await state.tool.invoke({ input: {} })
  assert.match(result.parts[0].value, /reconectado/)
  assert.match(result.parts[0].value, /Extensión que atendió esta solicitud: v0\.1\.10/)
  assert.match(result.parts[0].value, /El canal MCP está alcanzable en http:\/\/127\.0\.0\.1:3006\/mcp/)
  assert.equal(result.parts[0].value.includes('saved-access-token'), false)
  await extension.deactivate()
  assert.deepEqual(timers.cleared, [1])
})

test('keeps a permanent grant idle on later VS Code starts until the user opts in', async () => {
  const { vscode, commands, state } = createVSCodeMock()
  const calls = []
  const globalState = {
    get(key) {
      if (key === 'openmcp-workspace.activation-seen') return true
      if (key === 'openmcp-workspace.adaptation-mode') return 'permanent'
      return undefined
    },
    async update() {},
  }
  const extension = loadExtension(vscode, async options => {
    calls.push(options)
    return {
      resumed: true,
      registration: { capabilities: ['workspace.read'], participant: { displayName: 'Copilot' } },
    }
  })

  extension.activate({ secrets: {}, globalState, subscriptions: [] })
  await new Promise(resolve => setImmediate(resolve))

  assert.equal(calls.length, 0)
  assert.equal(state.status.text, '$(circle-slash) OpenMCP: desconectado')
  assert.equal(state.status.command, 'openmcp-workspace-join.connect')
  assert.match(state.status.tooltip, /esta sesión es opt-in/)

  await commands.get('openmcp-workspace-join.connect')()
  assert.equal(calls.length, 1)
  assert.equal(state.status.text, '$(check) OpenMCP: conectado')
})

test('disconnecting a session retains permanent grants and revokes temporary grants', async () => {
  for (const mode of ['permanent', 'temporary']) {
    const { vscode, commands, state } = createVSCodeMock()
    const disconnectCalls = []
    let deletedTokens = 0
    const extension = loadExtension(vscode, async () => ({
      resumed: true,
      registration: { capabilities: ['workspace.read'], participant: { displayName: 'Copilot' } },
    }), {
      disconnectWorkspacePresence: async options => {
        disconnectCalls.push(options)
        return { accessRevoked: options.revokeAccess }
      },
      getWorkspaceVSCodeAdaptationMode: async () => mode,
    })

    extension.activate({
      secrets: { async delete() { deletedTokens += 1 } },
      globalState: {
        get(key) {
          if (key === 'openmcp-workspace.activation-seen') return true
          if (key === 'openmcp-workspace.adaptation-mode') return mode
          return undefined
        },
        async update() {},
      },
      subscriptions: [],
    })
    await new Promise(resolve => setImmediate(resolve))
    await commands.get('openmcp-workspace-join.connect')()
    await commands.get('openmcp-workspace-join.disconnect')()

    assert.equal(disconnectCalls[0].revokeAccess, mode === 'temporary')
    assert.equal(deletedTokens, mode === 'temporary' ? 1 : 0)
    assert.equal(state.status.text, '$(circle-slash) OpenMCP: desconectado')
    assert.equal(state.status.command, 'openmcp-workspace-join.connect')
  }
})

test('disconnecting during adaptation-mode lookup prevents a late connection', async () => {
  const { vscode, commands, state } = createVSCodeMock()
  let resolveMode
  let connectionAttempts = 0
  const extension = loadExtension(vscode, async () => {
    connectionAttempts += 1
    return {
      resumed: true,
      registration: { capabilities: ['workspace.read'], participant: { displayName: 'Copilot' } },
    }
  }, {
    getWorkspaceVSCodeAdaptationMode: () => new Promise(resolve => { resolveMode = resolve }),
  })

  extension.activate({
    secrets: {},
    globalState: { get: () => undefined, update: async () => {} },
    subscriptions: [],
  })
  await new Promise(resolve => setImmediate(resolve))
  await commands.get('openmcp-workspace-join.disconnect')()
  resolveMode(undefined)
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))

  assert.equal(connectionAttempts, 0)
  assert.equal(state.status.text, '$(circle-slash) OpenMCP: desconectado')
  assert.equal(state.status.command, 'openmcp-workspace-join.connect')
})

test('disconnecting during saved-grant restoration prevents late presence activation', async () => {
  const { vscode, commands, state } = createVSCodeMock()
  let resolveRestoration
  const disconnectCalls = []
  const extension = loadExtension(vscode, async () => {
    throw new Error('A saved grant should be restored, not re-requested.')
  }, {
    restoreWorkspaceConnection: () => new Promise(resolve => { resolveRestoration = resolve }),
    disconnectWorkspacePresence: async options => {
      disconnectCalls.push(options)
      return { accessRevoked: false }
    },
  })

  extension.activate({
    secrets: {},
    globalState: {
      get(key) {
        if (key === 'openmcp-workspace.activation-seen') return true
        if (key === 'openmcp-workspace.adaptation-mode') return 'permanent'
        return undefined
      },
      async update() {},
    },
    subscriptions: [],
  })
  await new Promise(resolve => setImmediate(resolve))
  const actionPromise = state.workspaceTool.invoke({ input: { action: 'read_overview' } })
  await new Promise(resolve => setImmediate(resolve))
  await commands.get('openmcp-workspace-join.disconnect')()
  resolveRestoration({
    resumed: true,
    registration: { capabilities: ['workspace.read'], participant: { displayName: 'Copilot' } },
  })
  await assert.rejects(actionPromise, /connection was cancelled/i)

  assert.equal(disconnectCalls.length, 1)
  assert.equal(state.status.text, '$(circle-slash) OpenMCP: desconectado')
  assert.equal(state.status.command, 'openmcp-workspace-join.connect')
})

test('disconnect cancels an in-flight connection and cleans up a late registration', async () => {
  const { vscode, commands, state } = createVSCodeMock()
  const timers = createTimerMock()
  const disconnectCalls = []
  let resolveConnection
  const extension = loadExtension(vscode, () => new Promise(resolve => {
    resolveConnection = resolve
  }), {
    disconnectWorkspacePresence: async options => {
      disconnectCalls.push(options)
      return { accessRevoked: false }
    },
    timers,
  })

  extension.activate({
    secrets: {},
    globalState: { get: () => undefined, update: async () => {} },
    subscriptions: [],
  })
  await new Promise(resolve => setImmediate(resolve))
  await commands.get('openmcp-workspace-join.disconnect')()
  resolveConnection({
    resumed: true,
    registration: { capabilities: ['workspace.read'], participant: { displayName: 'Copilot' } },
  })
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))

  assert.equal(disconnectCalls.length, 1)
  assert.equal(timers.callbacks.length, 0)
  assert.equal(state.status.text, '$(circle-slash) OpenMCP: desconectado')
})

test('marks the participant disconnected when its presence heartbeat fails and retries on the next tick', async () => {
  const { vscode, state } = createVSCodeMock()
  const timers = createTimerMock()
  let heartbeats = 0
  const extension = loadExtension(vscode, async () => ({
    resumed: true,
    registration: { capabilities: ['workspace.read'], participant: { displayName: 'Copilot' } },
  }), {
    refreshWorkspacePresence: async () => {
      heartbeats += 1
      if (heartbeats === 1) throw new Error('Workspace is offline')
      return { capabilities: ['workspace.read'] }
    },
    restoreWorkspaceConnection: async () => {
      throw new Error('Workspace is offline')
    },
    timers,
  })

  extension.activate({ secrets: {}, globalState: { get: () => undefined, update: async () => {} }, subscriptions: [] })
  await new Promise(resolve => setImmediate(resolve))
  timers.callbacks[0].callback()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(state.status.text, '$(warning) OpenMCP: desconectado')
  assert.match(state.output.at(-1), /saved-grant recovery failed: Workspace is offline/)

  timers.callbacks[0].callback()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(state.status.text, '$(check) OpenMCP: conectado')
  assert.equal(heartbeats, 2)
})

test('restores a saved participant after the running OpenMCP process restarts', async () => {
  const { vscode, state } = createVSCodeMock()
  const timers = createTimerMock()
  let restored = 0
  const extension = loadExtension(vscode, async () => ({
    resumed: true,
    registration: { capabilities: ['workspace.read'], participant: { displayName: 'Copilot' } },
  }), {
    refreshWorkspacePresence: async () => {
      throw new Error('The participant is not registered in this OpenMCP process.')
    },
    restoreWorkspaceConnection: async () => {
      restored += 1
      return {
        resumed: true,
        registration: { capabilities: ['workspace.read'], participant: { displayName: 'Copilot' } },
      }
    },
    timers,
  })

  extension.activate({ secrets: {}, globalState: { get: () => undefined, update: async () => {} }, subscriptions: [] })
  await new Promise(resolve => setImmediate(resolve))
  timers.callbacks[0].callback()
  await new Promise(resolve => setImmediate(resolve))

  assert.equal(restored, 1)
  assert.equal(state.status.text, '$(check) OpenMCP: conectado')
  assert.match(state.output.at(-1), /restored after presence failure/)
})

test('shows connection errors and lets the user retry from the status-bar command', async () => {
  const { vscode, commands, state } = createVSCodeMock()
  let attempts = 0
  const extension = loadExtension(vscode, async () => {
    attempts += 1
    if (attempts === 1) throw new Error('Workspace is offline')
    return {
      resumed: true,
      registration: { capabilities: ['workspace.read'], participant: { displayName: 'Copilot' } },
    }
  })

  extension.activate({ secrets: {}, globalState: { get: () => undefined, update: async () => {} }, subscriptions: [] })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(state.status.text, '$(warning) OpenMCP: sin conexión')
  assert.match(state.status.tooltip, /Workspace is offline/)

  await commands.get('openmcp-workspace-join.retry')()
  assert.equal(attempts, 2)
  assert.equal(state.status.text, '$(check) OpenMCP: conectado')
})

test('exposes permission-gated Workspace actions to Copilot and returns their result', async () => {
  const { vscode, state } = createVSCodeMock()
  const calls = []
  const extension = loadExtension(vscode, async () => ({
    resumed: true,
    registration: { capabilities: ['workspace.read', 'workspace.collaborate'] },
  }), {
    invokeWorkspaceTool: async options => {
      calls.push(options)
      return '[{"id":"task-1","prompt":"Review this change"}]'
    },
  })

  extension.activate({
    secrets: {},
    globalState: { get: () => undefined, update: async () => {} },
    subscriptions: [],
  })
  await new Promise(resolve => setImmediate(resolve))

  assert.ok(state.tools.includes('openmcp_workspace_action'))
  assert.ok(state.workspaceTool)
  const confirmation = state.workspaceTool.prepareInvocation({ input: { action: 'claim_tasks' } })
  assert.match(confirmation.confirmationMessages.message.value, /permission is checked/)
  const result = await state.workspaceTool.invoke({ input: { action: 'claim_tasks' } })
  assert.deepEqual(calls, [{
    secretStorage: {},
    toolName: 'workspace_poll_tasks',
    args: {},
    participantId: 'vscode-copilot',
    baseUrl: 'http://127.0.0.1:3007',
  }])
  assert.equal(
    result.parts[0].value,
    'Extensión que atendió esta acción: v0.1.10. [{"id":"task-1","prompt":"Review this change"}]',
  )
  const promptConfirmation = state.workspaceTool.prepareInvocation({
    input: {
      action: 'send_instance_prompt',
      agentId: 'relay-1',
      prompt: 'Check the deployment status',
    },
  })
  assert.match(promptConfirmation.confirmationMessages.message.value, /Check the deployment status/)
  await state.workspaceTool.invoke({
    input: {
      action: 'send_instance_prompt',
      agentId: 'relay-1',
      prompt: 'Check the deployment status',
    },
  })
  assert.equal(calls[1].toolName, 'workspace_send_instance_prompt')
  assert.deepEqual(calls[1].args, {
    agentId: 'relay-1',
    prompt: 'Check the deployment status',
  })
  await assert.rejects(
    state.workspaceTool.invoke({ input: { action: 'unknown_action' } }),
    /Choose a supported OpenMCP Workspace action/,
  )
})

test('automatically retries when the existing Workspace is not ready yet', async () => {
  const { vscode, state } = createVSCodeMock()
  const timers = createTimerMock()
  let modeAttempts = 0
  let connectionAttempts = 0
  const extension = loadExtension(vscode, async () => {
    connectionAttempts += 1
    return {
      resumed: true,
      registration: { capabilities: ['workspace.read'], participant: { displayName: 'Copilot' } },
    }
  }, {
    timers,
    getWorkspaceVSCodeAdaptationMode: async () => {
      modeAttempts += 1
      if (modeAttempts === 1) {
        throw new Error('The local Workspace UI is unavailable while reading adaptation mode.')
      }
      return undefined
    },
  })

  extension.activate({
    secrets: { async get() { return undefined } },
    globalState: { get: () => undefined, update: async () => {} },
    subscriptions: [],
  })
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))

  assert.equal(connectionAttempts, 0)
  assert.equal(timers.timeouts.length, 1)
  assert.equal(timers.timeouts[0].delay, 1_000)
  assert.match(state.status.tooltip, /Reintentando automáticamente/)

  timers.timeouts[0].callback()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(connectionAttempts, 1)
  assert.equal(state.status.text, '$(check) OpenMCP: conectado')
  assert.equal(timers.callbacks.length, 1)
})

test('a Workspace action opts into the current session by restoring an existing grant', async () => {
  const { vscode, state } = createVSCodeMock()
  const restoreCalls = []
  const actionCalls = []
  const extension = loadExtension(vscode, async () => {
    throw new Error('A later VS Code session must not connect automatically.')
  }, {
    restoreWorkspaceConnection: async options => {
      restoreCalls.push(options)
      return {
        resumed: true,
        registration: { capabilities: ['workspace.read'], participant: { displayName: 'Copilot' } },
      }
    },
    invokeWorkspaceTool: async options => {
      actionCalls.push(options)
      return '{"ok":true}'
    },
  })

  extension.activate({
    secrets: {},
    globalState: {
      get(key) {
        if (key === 'openmcp-workspace.activation-seen') return true
        if (key === 'openmcp-workspace.adaptation-mode') return 'permanent'
        return undefined
      },
      async update() {},
    },
    subscriptions: [],
  })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(restoreCalls.length, 0)
  assert.equal(state.status.text, '$(circle-slash) OpenMCP: desconectado')

  await state.workspaceTool.invoke({ input: { action: 'read_overview' } })
  assert.equal(restoreCalls.length, 1)
  assert.equal(actionCalls.length, 1)
  assert.equal(actionCalls[0].toolName, 'workspace_get_overview')
  assert.equal(state.status.text, '$(check) OpenMCP: conectado')
})

test('retries a saved grant when Workspace becomes reachable without requesting another grant', async () => {
  const { vscode, state } = createVSCodeMock()
  const timers = createTimerMock()
  const secrets = {
    async get(key) {
      return key === 'openmcp-workspace.access-token' ? 'saved-token' : undefined
    },
  }
  const connectionOptions = []
  let attempts = 0
  const extension = loadExtension(vscode, async options => {
    connectionOptions.push(options)
    attempts += 1
    if (attempts === 1) throw new Error('The local Workspace UI is unavailable. Open it in the existing OpenMCP process, then retry.')
    return {
      resumed: true,
      registration: { capabilities: ['workspace.read'], participant: { displayName: 'Copilot' } },
    }
  }, {
    timers,
    getWorkspaceVSCodeAdaptationMode: async () => 'permanent',
  })

  extension.activate({
    secrets,
    globalState: { get: () => undefined, update: async () => {} },
    subscriptions: [],
  })
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))

  assert.equal(timers.timeouts.length, 1)
  timers.timeouts[0].callback()
  await new Promise(resolve => setImmediate(resolve))

  assert.equal(attempts, 2)
  assert.equal(connectionOptions[0].secretStorage, secrets)
  assert.equal(connectionOptions[1].secretStorage, secrets)
  assert.equal(state.status.text, '$(check) OpenMCP: conectado')
  assert.equal(timers.callbacks.length, 1)
})

test('temporary adaptation marks presence offline and revokes access during graceful shutdown', async () => {
  const { vscode, state } = createVSCodeMock()
  const timers = createTimerMock()
  const secrets = {
    deleted: [],
    async delete(key) { this.deleted.push(key) },
  }
  const presenceCalls = []
  const globalState = {
    mode: undefined,
    get() { return this.mode },
    async update(_key, value) { this.mode = value },
  }
  const extension = loadExtension(vscode, async () => ({
    resumed: true,
    registration: { capabilities: ['workspace.read'], participant: { displayName: 'Copilot' } },
  }), {
    getWorkspaceVSCodeAdaptationMode: async () => 'temporary',
    disconnectWorkspacePresence: async options => {
      presenceCalls.push(options)
      return { accessRevoked: options.revokeAccess }
    },
    timers,
  })

  extension.activate({ secrets, globalState, subscriptions: [] })
  await new Promise(resolve => setImmediate(resolve))
  await extension.deactivate()

  assert.deepEqual(presenceCalls, [{
    secretStorage: secrets,
    baseUrl: 'http://127.0.0.1:3007',
    revokeAccess: true,
  }])
  assert.deepEqual(secrets.deleted, ['openmcp-workspace.access-token'])
  assert.deepEqual(timers.cleared, [1])
  assert.equal(globalState.mode, 'temporary')
  assert.equal(state.status.text, '$(circle-slash) OpenMCP: desconectado')
})
