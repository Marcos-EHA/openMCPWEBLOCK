const vscode = require('vscode')
const {
  connectToWorkspace,
  disconnectWorkspacePresence,
  getWorkspaceMcpChannelStatus,
  getWorkspaceVSCodeAdaptationMode,
  invokeWorkspaceTool,
  parseCapabilities,
  refreshWorkspacePresence,
  restoreWorkspaceConnection,
} = require('./join-flow')

const PARTICIPANT = {
  participantId: 'vscode-copilot',
  provider: 'vscode-copilot',
  displayName: 'Copilot in VS Code',
}
const DEFAULT_CAPABILITIES = ['workspace.read']
const PRESENCE_HEARTBEAT_MS = 20_000
const CONNECTION_RETRY_DELAYS_MS = [1_000, 2_000, 5_000, 10_000, 30_000, 60_000]
const ADAPTATION_MODE_KEY = 'openmcp-workspace.adaptation-mode'
const ACTIVATION_SEEN_KEY = 'openmcp-workspace.activation-seen'
const WORKSPACE_ACTIONS = new Map([
  ['read_overview', { toolName: 'workspace_get_overview', label: 'Read the Workspace overview' }],
  ['read_state', { toolName: 'workspace_get_state', label: 'Read shared Workspace tasks and messages' }],
  ['list_instances', { toolName: 'workspace_list_instances', label: 'Inspect registered web instances' }],
  ['inspect_instance', { toolName: 'workspace_inspect_instance', label: 'Inspect one registered web instance' }],
  ['send_instance_prompt', { toolName: 'workspace_send_instance_prompt', label: 'Send a prompt to one registered web instance' }],
  ['claim_tasks', { toolName: 'workspace_poll_tasks', label: 'Claim tasks assigned to this participant' }],
  ['complete_task', { toolName: 'workspace_complete_task', label: 'Submit a result for an assigned task' }],
  ['post_message', { toolName: 'workspace_post_message', label: 'Post a message to the shared Workspace' }],
  ['read_messages', { toolName: 'workspace_read_messages', label: 'Read recent shared Workspace messages' }],
])
let deactivateActiveExtension = async () => {}

function getWorkspaceBaseUrl() {
  const port = Number(process.env.OPENMCP_WEBUI_PORT || '3007')
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('OPENMCP_WEBUI_PORT must be an integer between 1 and 65535.')
  }
  return `http://127.0.0.1:${port}`
}

function activate(context) {
  const output = vscode.window.createOutputChannel('OpenMCP Workspace Join')
  const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, -100)
  const cancellation = new vscode.CancellationTokenSource()
  let automaticJoin
  let connectionRetry
  let connectionRetryAttempt = 0
  let deactivated = false
  let participationEpoch = 0
  let activeConnectionCancellation
  let savedGrantRestore
  let presenceHeartbeat
  let heartbeatInProgress = false
  let heartbeatTask
  let adaptationMode = context.globalState?.get(ADAPTATION_MODE_KEY) ?? 'permanent'

  status.command = 'openmcp-workspace-join.connect'
  status.text = '$(circle-slash) OpenMCP: desconectado'
  status.tooltip = 'La participación en Workspace es opcional. Conéctate cuando quieras usarlo.'
  status.show()

  const closeCancelledConnection = async () => {
    try {
      await disconnectWorkspacePresence({
        secretStorage: context.secrets,
        baseUrl: getWorkspaceBaseUrl(),
        revokeAccess: adaptationMode === 'temporary',
      })
      if (adaptationMode === 'temporary') {
        await context.secrets.delete('openmcp-workspace.access-token')
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      throw new Error(`Workspace disconnect could not be confirmed: ${message}`, { cause: error })
    }
  }

  const connect = async (capabilities, cancellationToken) => {
    deactivated = false
    const connectionCancellation = new vscode.CancellationTokenSource()
    const cancelFromExtension = cancellation.token.onCancellationRequested?.(
      () => connectionCancellation.cancel(),
    )
    const cancelFromInvocation = cancellationToken?.onCancellationRequested?.(
      () => connectionCancellation.cancel(),
    )
    if (cancellation.token.isCancellationRequested || cancellationToken?.isCancellationRequested) {
      connectionCancellation.cancel()
    }
    activeConnectionCancellation = connectionCancellation
    try {
      const result = await connectToWorkspace({
        secretStorage: context.secrets,
        identity: PARTICIPANT,
        capabilities,
        baseUrl: getWorkspaceBaseUrl(),
        cancellationToken: connectionCancellation.token,
      })
      if (deactivated) {
        await closeCancelledConnection()
        throw new Error('The OpenMCP Workspace connection was cancelled.')
      }
      return result
    } finally {
      cancelFromExtension?.dispose()
      cancelFromInvocation?.dispose()
      connectionCancellation.dispose()
      if (activeConnectionCancellation === connectionCancellation) {
        activeConnectionCancellation = undefined
      }
    }
  }

  const startPresenceHeartbeat = () => {
    if (presenceHeartbeat !== undefined) return
    const heartbeat = async () => {
      if (heartbeatInProgress) return
      heartbeatInProgress = true
      try {
        const registration = await refreshWorkspacePresence({
          secretStorage: context.secrets,
          baseUrl: getWorkspaceBaseUrl(),
        })
        const granted = Array.isArray(registration?.capabilities)
          ? registration.capabilities.join(', ')
          : 'permisos no especificados'
        status.command = 'openmcp-workspace-join.disconnect'
        status.text = '$(check) OpenMCP: conectado'
        status.tooltip = `Copilot registrado en Workspace. Permisos: ${granted}`
      } catch (error) {
        const heartbeatError = error instanceof Error ? error.message : String(error)
        try {
          const restored = await restoreWorkspaceConnection({
            secretStorage: context.secrets,
            baseUrl: getWorkspaceBaseUrl(),
          })
          const granted = Array.isArray(restored.registration?.capabilities)
            ? restored.registration.capabilities.join(', ')
            : 'permisos no especificados'
          status.command = 'openmcp-workspace-join.disconnect'
          status.text = '$(check) OpenMCP: conectado'
          status.tooltip = `Conexión restaurada en Workspace. Permisos: ${granted}`
          output.appendLine(`Workspace connection restored after presence failure: ${heartbeatError}`)
        } catch (restoreError) {
          const restoreMessage = restoreError instanceof Error ? restoreError.message : String(restoreError)
          status.command = 'openmcp-workspace-join.connect'
          status.text = '$(warning) OpenMCP: desconectado'
          status.tooltip = `${restoreMessage}. Pulsa para reconectar cuando quieras participar.`
          output.appendLine(
            `Workspace presence refresh failed: ${heartbeatError}; saved-grant recovery failed: ${restoreMessage}`,
          )
        }
      } finally {
        heartbeatInProgress = false
      }
    }
    presenceHeartbeat = setInterval(() => {
      heartbeatTask = heartbeat()
    }, PRESENCE_HEARTBEAT_MS)
  }

  const restoreSavedGrant = () => {
    if (savedGrantRestore) return savedGrantRestore
    const epoch = participationEpoch
    status.command = 'openmcp-workspace-join.disconnect'
    status.text = '$(sync~spin) OpenMCP: conectando'
    savedGrantRestore = Promise.resolve().then(async () => {
      const selectedMode = await getWorkspaceVSCodeAdaptationMode({
        baseUrl: getWorkspaceBaseUrl(),
      })
      adaptationMode = selectedMode ??
        context.globalState?.get(ADAPTATION_MODE_KEY) ??
        'permanent'
      if (adaptationMode !== 'temporary' && adaptationMode !== 'permanent') {
        throw new Error('The saved VS Code adaptation mode is invalid.')
      }
      await context.globalState?.update(ADAPTATION_MODE_KEY, adaptationMode)
      if (epoch !== participationEpoch || deactivated) {
        throw new Error('The OpenMCP Workspace connection was cancelled.')
      }
      const restored = await restoreWorkspaceConnection({
        secretStorage: context.secrets,
        baseUrl: getWorkspaceBaseUrl(),
      })
      if (epoch !== participationEpoch || deactivated) {
        await closeCancelledConnection()
        throw new Error('The OpenMCP Workspace connection was cancelled.')
      }
      return restored
    }).then(result => {
      const granted = Array.isArray(result.registration?.capabilities)
        ? result.registration.capabilities.join(', ')
        : 'permisos no especificados'
      status.command = 'openmcp-workspace-join.disconnect'
      status.text = '$(check) OpenMCP: conectado'
      status.tooltip = `Copilot registrado en Workspace. Permisos: ${granted}`
      output.appendLine(`Workspace connection restored on explicit Workspace use; granted permissions: ${granted}.`)
      startPresenceHeartbeat()
      return result
    }).catch(error => {
      if (epoch !== participationEpoch) {
        if (error instanceof Error && error.message.startsWith('Workspace disconnect could not be confirmed:')) {
          status.command = 'openmcp-workspace-join.connect'
          status.text = '$(warning) OpenMCP: desconexión no confirmada'
          status.tooltip = error.message
          output.appendLine(error.message)
        }
        throw error
      }
      status.command = 'openmcp-workspace-join.connect'
      status.text = '$(warning) OpenMCP: desconectado'
      status.tooltip = `${error instanceof Error ? error.message : String(error)}. Conéctate cuando quieras participar.`
      throw error
    }).finally(() => {
      savedGrantRestore = undefined
    })
    return savedGrantRestore
  }

  const stopPresenceHeartbeat = async () => {
    participationEpoch += 1
    deactivated = true
    automaticJoin = undefined
    activeConnectionCancellation?.cancel()
    if (connectionRetry !== undefined) {
      clearTimeout(connectionRetry)
      connectionRetry = undefined
    }
    if (presenceHeartbeat === undefined) {
      if (adaptationMode === 'temporary' && typeof context.secrets.get === 'function') {
        try {
          const savedToken = await context.secrets.get('openmcp-workspace.access-token')
          if (savedToken) {
            await disconnectWorkspacePresence({
              secretStorage: context.secrets,
              baseUrl: getWorkspaceBaseUrl(),
              revokeAccess: true,
            })
            await context.secrets.delete('openmcp-workspace.access-token')
            output.appendLine('Inactive temporary Workspace grant revoked on session close.')
          }
        } catch (error) {
          status.command = 'openmcp-workspace-join.connect'
          status.text = '$(warning) OpenMCP: desconexión no confirmada'
          status.tooltip = `No se pudo revocar el permiso temporal: ${error instanceof Error ? error.message : String(error)}`
          output.appendLine(`Temporary Workspace grant revocation failed: ${error instanceof Error ? error.message : String(error)}`)
          return
        }
      }
      status.command = 'openmcp-workspace-join.connect'
      status.text = '$(circle-slash) OpenMCP: desconectado'
      status.tooltip = adaptationMode === 'temporary'
        ? 'Sesión temporal cerrada; el acceso al Workspace fue revocado.'
        : 'Participación detenida para esta sesión.'
      return
    }
    clearInterval(presenceHeartbeat)
    presenceHeartbeat = undefined
    if (heartbeatTask) await heartbeatTask
    try {
      const result = await disconnectWorkspacePresence({
        secretStorage: context.secrets,
        baseUrl: getWorkspaceBaseUrl(),
        revokeAccess: adaptationMode === 'temporary',
      })
      if (adaptationMode === 'temporary') {
        await context.secrets.delete('openmcp-workspace.access-token')
      }
      status.command = 'openmcp-workspace-join.connect'
      status.text = '$(circle-slash) OpenMCP: desconectado'
      status.tooltip = adaptationMode === 'temporary'
        ? 'Sesión temporal cerrada; el acceso al Workspace fue revocado.'
        : 'Sesión cerrada; el permiso permanente sigue vigente para la próxima sesión.'
      output.appendLine(
        `Workspace session closed; presence is offline; access ${result.accessRevoked ? 'revoked' : 'retained'}.`,
      )
    } catch (error) {
      status.command = 'openmcp-workspace-join.connect'
      status.text = '$(warning) OpenMCP: desconexión no confirmada'
      status.tooltip = `No se pudo confirmar la desconexión: ${error instanceof Error ? error.message : String(error)}`
      output.appendLine(`Workspace disconnect failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  const startAutomaticJoin = () => {
    if (connectionRetry !== undefined) {
      clearTimeout(connectionRetry)
      connectionRetry = undefined
    }
    if (automaticJoin) return automaticJoin
    const epoch = participationEpoch
    deactivated = false
    status.command = 'openmcp-workspace-join.disconnect'
    status.text = '$(sync~spin) OpenMCP: conectando'
    status.tooltip = 'Conectando con el Workspace existente; se reintentará automáticamente si aún no está disponible.'
    automaticJoin = Promise.resolve().then(async () => {
      const selectedMode = await getWorkspaceVSCodeAdaptationMode({
        baseUrl: getWorkspaceBaseUrl(),
      })
      adaptationMode = selectedMode ??
        context.globalState?.get(ADAPTATION_MODE_KEY) ??
        'permanent'
      if (adaptationMode !== 'temporary' && adaptationMode !== 'permanent') {
        throw new Error('The saved VS Code adaptation mode is invalid.')
      }
      if (epoch !== participationEpoch || deactivated) return undefined
      await context.globalState?.update(ADAPTATION_MODE_KEY, adaptationMode)
      if (epoch !== participationEpoch || deactivated) return undefined
      return connect(DEFAULT_CAPABILITIES)
    }).then(result => {
      if (!result || epoch !== participationEpoch || deactivated) return undefined
      const granted = Array.isArray(result.registration?.capabilities)
        ? result.registration.capabilities.join(', ')
        : 'permisos no especificados'
      status.command = 'openmcp-workspace-join.disconnect'
      status.text = '$(check) OpenMCP: conectado'
      status.tooltip = `Copilot registrado en Workspace. Permisos: ${granted}`
      output.appendLine(
        `Workspace connection ${result.resumed ? 'restored' : 'approved'}; granted permissions: ${granted}.`,
      )
      startPresenceHeartbeat()
      connectionRetryAttempt = 0
      return result
    }).catch(error => {
      if (epoch === participationEpoch) automaticJoin = undefined
      if (epoch !== participationEpoch || deactivated) {
        status.command = 'openmcp-workspace-join.connect'
        if (error instanceof Error && error.message.startsWith('Workspace disconnect could not be confirmed:')) {
          status.text = '$(warning) OpenMCP: desconexión no confirmada'
          status.tooltip = error.message
          output.appendLine(error.message)
        } else {
          status.text = '$(circle-slash) OpenMCP: desconectado'
          status.tooltip = 'Participación detenida para esta sesión.'
        }
        return undefined
      }
      status.command = 'openmcp-workspace-join.connect'
      status.text = '$(warning) OpenMCP: sin conexión'
      const message = error instanceof Error ? error.message : String(error)
      status.tooltip = `${message}.`
      output.appendLine(`Workspace connection failed: ${message}`)
      const retryableWorkspaceUnavailable =
        /local Workspace UI is unavailable|Workspace UI is unavailable/i.test(message)
      if (!retryableWorkspaceUnavailable) {
        status.tooltip += ' Pulsa para reintentar.'
        return undefined
      }
      if (deactivated || connectionRetry !== undefined || presenceHeartbeat !== undefined) return undefined
      const delay = CONNECTION_RETRY_DELAYS_MS[
        Math.min(connectionRetryAttempt, CONNECTION_RETRY_DELAYS_MS.length - 1)
      ]
      connectionRetryAttempt += 1
      status.tooltip += ` Reintentando automáticamente en ${Math.ceil(delay / 1000)} s.`
      connectionRetry = setTimeout(() => {
        connectionRetry = undefined
        void startAutomaticJoin()
      }, delay)
      return undefined
    })
    return automaticJoin
  }

  const retryAutomaticJoin = () => {
    if (presenceHeartbeat !== undefined) {
      if (status.text === '$(check) OpenMCP: conectado') return Promise.resolve()
      return restoreSavedGrant()
    }
    deactivated = false
    if (connectionRetry !== undefined) {
      clearTimeout(connectionRetry)
      connectionRetry = undefined
    }
    if (status.text !== '$(sync~spin) OpenMCP: conectando' &&
      status.text !== '$(sync) OpenMCP: conectando') {
      automaticJoin = undefined
    }
    return startAutomaticJoin()
  }

  const connectCommand = vscode.commands.registerCommand(
    'openmcp-workspace-join.connect',
    retryAutomaticJoin,
  )
  const retry = vscode.commands.registerCommand(
    'openmcp-workspace-join.retry',
    retryAutomaticJoin,
  )
  const disconnect = vscode.commands.registerCommand(
    'openmcp-workspace-join.disconnect',
    stopPresenceHeartbeat,
  )

  const workspaceActionTool = vscode.lm.registerTool('openmcp_workspace_action', {
    prepareInvocation(options) {
      const action = WORKSPACE_ACTIONS.get(options.input?.action)
      const label = action?.label || 'Use an OpenMCP Workspace action'
      const target = options.input?.agentId || options.input?.sourceId
      const prompt = options.input?.prompt
      return {
        invocationMessage: label,
        confirmationMessages: {
          title: 'Allow OpenMCP Workspace access?',
          message: new vscode.MarkdownString(
            `${label}${target ? ` for **${target}**` : ''}${prompt ? ` with this prompt:\n\n> ${prompt}` : ''}. ` +
            'The saved Workspace permission is checked for this operation. Instance inspection excludes conversation contents.',
          ),
        },
      }
    },
    async invoke(options) {
      const action = WORKSPACE_ACTIONS.get(options.input?.action)
      if (!action) throw new Error('Choose a supported OpenMCP Workspace action.')
      if (presenceHeartbeat === undefined || status.text !== '$(check) OpenMCP: conectado') {
        await restoreSavedGrant()
      }
      const args = { ...options.input }
      delete args.action
      delete args.participantId
      const result = await invokeWorkspaceTool({
        secretStorage: context.secrets,
        toolName: action.toolName,
        args,
        participantId: PARTICIPANT.participantId,
        baseUrl: getWorkspaceBaseUrl(),
      })
      return new vscode.LanguageModelToolResult([
        new vscode.LanguageModelTextPart(
          `Extensión que atendió esta acción: v${getLoadedExtensionVersion(context)}. ` +
          `${typeof result === 'string' ? result : JSON.stringify(result)}`,
        ),
      ])
    },
  })

  const tool = vscode.lm.registerTool('openmcp_join_workspace', {
    prepareInvocation(options) {
      const capabilities = Array.isArray(options.input?.capabilities) &&
        options.input.capabilities.length
        ? options.input.capabilities.join(', ')
        : 'workspace.read (default)'
      return {
        invocationMessage: 'Requesting access to the local OpenMCP Workspace',
        confirmationMessages: {
          title: 'Join OpenMCP Workspace?',
          message: new vscode.MarkdownString(
            `Register **${PARTICIPANT.displayName}** with these requested permissions: **${capabilities}**. ` +
            'The Workspace owner must approve the request unless Safe Mode is enabled. ' +
            'The extension stores the resulting access token in VS Code SecretStorage.',
          ),
        },
      }
    },
    async invoke(options, token) {
      const requestedCapabilities = parseCapabilities(options.input?.capabilities)
      const isDefaultRequest = requestedCapabilities.length === DEFAULT_CAPABILITIES.length &&
        DEFAULT_CAPABILITIES.every(capability => requestedCapabilities.includes(capability))
      const result = isDefaultRequest
        ? await retryAutomaticJoin()
        : await connect(requestedCapabilities, token)
      if (!result) throw new Error('The automatic Workspace connection failed. Check the OpenMCP output and retry.')
      const granted = Array.isArray(result.registration?.capabilities)
        ? result.registration.capabilities.join(', ')
        : 'permisos no especificados'
      status.command = 'openmcp-workspace-join.disconnect'
      status.text = '$(check) OpenMCP: conectado'
      status.tooltip = `Copilot registrado en Workspace. Permisos: ${granted}`
      startPresenceHeartbeat()
      const participant = result.registration?.participant
      const label = typeof participant?.displayName === 'string'
        ? participant.displayName
        : PARTICIPANT.displayName
      const channel = await getWorkspaceMcpChannelStatus({
        baseUrl: getWorkspaceBaseUrl(),
      })
      const channelMessage = channel.reachable
        ? `El canal MCP está alcanzable en ${channel.endpoint}.`
        : `El canal MCP no está alcanzable: ${channel.error}`
      return new vscode.LanguageModelToolResult([
        new vscode.LanguageModelTextPart(
          `${label} ${result.resumed ? 'reconectado' : 'registrado'} en OpenMCP Workspace. ` +
          `Permisos concedidos: ${granted}. Extensión que atendió esta solicitud: ` +
          `v${getLoadedExtensionVersion(context)}. ${channelMessage} El acceso es revocable desde Workspace.`,
        ),
      ])
    },
  })
  deactivateActiveExtension = stopPresenceHeartbeat
  context.subscriptions.push(tool, workspaceActionTool, connectCommand, retry, disconnect, output, status, cancellation)
  const hasConnectedBefore = context.globalState?.get(ADAPTATION_MODE_KEY) === 'temporary' ||
    context.globalState?.get(ADAPTATION_MODE_KEY) === 'permanent'
  const activationAlreadyHandled = context.globalState?.get(ACTIVATION_SEEN_KEY) === true
  void Promise.resolve(context.globalState?.update(ACTIVATION_SEEN_KEY, true)).then(() => {
    if (!activationAlreadyHandled && !hasConnectedBefore) {
      void startAutomaticJoin()
    } else {
      status.command = 'openmcp-workspace-join.connect'
      status.text = '$(circle-slash) OpenMCP: desconectado'
      status.tooltip = hasConnectedBefore
        ? 'El permiso se conserva, pero esta sesión es opt-in. Conéctate o usa una acción de Workspace cuando quieras participar.'
        : 'Workspace es opcional. Conéctate cuando quieras participar.'
    }
  }).catch(error => {
    output.appendLine(
      `Could not persist Workspace participation preference: ${error instanceof Error ? error.message : String(error)}`,
    )
    status.tooltip = 'Workspace no se conectó automáticamente; usa el comando Conectar cuando quieras participar.'
  })
}

function getLoadedExtensionVersion(context) {
  const version = context.extension?.packageJSON?.version
  if (typeof version !== 'string' || !version) {
    throw new Error('VS Code no proporcionó la versión cargada de OpenMCP Workspace Join.')
  }
  return version
}

async function deactivate() {
  await deactivateActiveExtension()
  deactivateActiveExtension = async () => {}
}

module.exports = { activate, deactivate, WORKSPACE_ACTIONS }
