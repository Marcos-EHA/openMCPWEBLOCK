import { afterEach, describe, expect, test } from 'bun:test'
import { isSameOriginRequest, WebUIServer } from './WebUIServer.js'
import { MAX_CANVAS_IMAGE_BYTES } from '../collaboration/ProjectCanvasStore.js'
import type { CanvasIdea } from '../collaboration/ProjectCanvasStore.js'
import { WorkspaceParticipants } from '../collaboration/WorkspaceParticipants.js'

describe('WebUIServer same-origin Master prompt guard', () => {
  test('accepts same-origin requests addressed to localhost', () => {
    expect(isSameOriginRequest({
      headers: { origin: 'http://localhost:3007', host: 'localhost:3007' },
    })).toBe(true)
  })

  test('accepts same-origin requests addressed to loopback IP', () => {
    expect(isSameOriginRequest({
      headers: { origin: 'http://127.0.0.1:3007', host: '127.0.0.1:3007' },
    })).toBe(true)
  })

  test('rejects a DNS-rebinding hostname even when Origin matches Host', () => {
    expect(isSameOriginRequest({
      headers: { origin: 'http://attacker.example:3007', host: 'attacker.example:3007' },
    })).toBe(false)
  })

  test('rejects cross-origin and missing-Origin requests', () => {
    expect(isSameOriginRequest({
      headers: { origin: 'http://attacker.example', host: 'localhost:3007' },
    })).toBe(false)
    expect(isSameOriginRequest({
      headers: { host: 'localhost:3007' },
    })).toBe(false)
  })
})

describe('WebUIServer IDE workspace participation API', () => {
  const servers: WebUIServer[] = []

  afterEach(() => {
    for (const server of servers.splice(0)) server.stop()
  })

  test('serves the fast Master Session inventory only to same-origin Workspace requests', async () => {
    const server = new WebUIServer(0, '127.0.0.1')
    servers.push(server)
    let reads = 0
    const masterSessions = [{
      id: 'arena-master',
      name: 'Arena Master',
      platformId: 'arena',
      debugPort: 9425,
      statusPending: true,
    }]
    server.setHandlers({
      onMasterSessionSourcesRequest: () => {
        reads += 1
        return masterSessions
      },
    })
    await server.start()
    const url = `http://127.0.0.1:${server.getListeningPort()}`

    const response = await fetch(`${url}/api/master-sessions`, {
      headers: { Origin: url },
    })
    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(await response.json()).toEqual({ masterSessions })

    const crossOrigin = await fetch(`${url}/api/master-sessions`, {
      headers: { Origin: 'http://attacker.example' },
    })
    expect(crossOrigin.status).toBe(403)
    expect(reads).toBe(1)
  })

  test('lists frozen SuperAssistant versions only to same-origin requests', async () => {
    const server = new WebUIServer(0, '127.0.0.1')
    servers.push(server)
    await server.start()
    const url = `http://127.0.0.1:${server.getListeningPort()}`

    const unavailable = await fetch(`${url}/api/sa-extension-versions`, { headers: { Origin: url } })
    expect(unavailable.status).toBe(503)

    let reads = 0
    const extensionVersions = [{ id: 'stable-1', label: 'Estable', supportsArena: true }]
    server.setHandlers({
      onSAExtensionVersionsRequest: () => {
        reads += 1
        return extensionVersions
      },
    })

    const response = await fetch(`${url}/api/sa-extension-versions`, { headers: { Origin: url } })
    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(await response.json()).toEqual({ extensionVersions })

    const crossOrigin = await fetch(`${url}/api/sa-extension-versions`, {
      headers: { Origin: 'http://attacker.example' },
    })
    expect(crossOrigin.status).toBe(403)
    expect(reads).toBe(1)

    server.setHandlers({
      onSAExtensionVersionsRequest: () => { throw new Error('catalog unreadable') },
    })
    const failing = await fetch(`${url}/api/sa-extension-versions`, { headers: { Origin: url } })
    expect(failing.status).toBe(500)
    expect(await failing.json()).toEqual({ error: 'catalog unreadable' })
  })

  test('pins or clears a Master Session extension version only through a valid same-origin request', async () => {
    const server = new WebUIServer(0, '127.0.0.1')
    servers.push(server)
    const calls: Array<[string, string | null]> = []
    server.setHandlers({
      // Throws synchronously on purpose: the registry setter does, and that error must reach the client.
      onMasterSessionExtensionVersionUpdate: (sourceId, extensionVersion) => {
        calls.push([sourceId, extensionVersion])
        if (extensionVersion === 'does-not-exist') {
          throw new Error('La versión de extensión "does-not-exist" no existe o está incompleta.')
        }
        return { id: sourceId, extensionVersion: extensionVersion ?? 'default' }
      },
    })
    await server.start()
    const url = `http://127.0.0.1:${server.getListeningPort()}`
    const post = (body: unknown, origin = url) => fetch(`${url}/api/master-sessions/extension-version`, {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })

    const pinned = await post({ sourceId: 'arena-master', extensionVersion: 'stable-1' })
    expect(pinned.status).toBe(200)
    expect(await pinned.json()).toEqual({
      ok: true,
      masterSession: { id: 'arena-master', extensionVersion: 'stable-1' },
    })

    const cleared = await post({ sourceId: 'arena-master', extensionVersion: null })
    expect(cleared.status).toBe(200)
    expect(await cleared.json()).toEqual({
      ok: true,
      masterSession: { id: 'arena-master', extensionVersion: 'default' },
    })

    const rejected = await post({ sourceId: 'arena-master', extensionVersion: 'does-not-exist' })
    expect(rejected.status).toBe(400)
    expect(await rejected.json()).toEqual({
      error: 'La versión de extensión "does-not-exist" no existe o está incompleta.',
    })

    // Malformed bodies never reach the handler. An omitted extensionVersion is NOT a silent "clear".
    for (const body of [
      { sourceId: 'arena-master' },
      { sourceId: 'arena-master', extensionVersion: 7 },
      { sourceId: '   ', extensionVersion: 'stable-1' },
      { sourceId: 'x'.repeat(101), extensionVersion: 'stable-1' },
      { extensionVersion: 'stable-1' },
    ]) {
      expect((await post(body)).status).toBe(400)
    }
    const notJson = await fetch(`${url}/api/master-sessions/extension-version`, {
      method: 'POST',
      headers: { Origin: url },
      body: 'not json',
    })
    expect(notJson.status).toBe(400)

    const crossOrigin = await post({ sourceId: 'arena-master', extensionVersion: 'stable-1' }, 'http://attacker.example')
    expect(crossOrigin.status).toBe(403)

    expect(calls).toEqual([
      ['arena-master', 'stable-1'],
      ['arena-master', null],
      ['arena-master', 'does-not-exist'],
    ])
  })

  test('reports Master Session extension versions as unavailable when no handler is registered', async () => {
    const server = new WebUIServer(0, '127.0.0.1')
    servers.push(server)
    await server.start()
    const url = `http://127.0.0.1:${server.getListeningPort()}`

    const response = await fetch(`${url}/api/master-sessions/extension-version`, {
      method: 'POST',
      headers: { Origin: url, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sourceId: 'arena-master', extensionVersion: 'stable-1' }),
    })
    expect(response.status).toBe(503)
  })

  test('serves the coordinator card state client module', async () => {
    const server = new WebUIServer(0, '127.0.0.1')
    servers.push(server)
    await server.start()
    const url = `http://127.0.0.1:${server.getListeningPort()}`

    const response = await fetch(`${url}/orchestratorCard.js`)
    const script = await response.text()

    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toContain('application/javascript')
    expect(script).toContain('deriveCoordinatorRelayState')
    expect(script).toContain('Relay coordinador listo · perfil invitado')
  })

  test('serves MCP connection diagnostics only to same-origin Workspace requests', async () => {
    const server = new WebUIServer(0, '127.0.0.1')
    servers.push(server)
    let reads = 0
    const snapshot = {
      state: 'owned',
      endpoint: 'http://127.0.0.1:3006/mcp',
      reachable: true,
      toolNames: ['workspace_get_overview', 'workspace_inspect_participant'],
      clientIdentityAvailable: false,
      participants: [{
        id: 'vscode-copilot',
        provider: 'vscode',
        displayName: 'VS Code Copilot',
        status: 'online',
        lastSeenAt: 123,
      }],
    }
    server.setHandlers({
      onWorkspaceMcpConnectionsRequest: async () => {
        reads += 1
        return snapshot
      },
    })
    await server.start()
    const url = `http://127.0.0.1:${server.getListeningPort()}`

    const response = await fetch(`${url}/api/workspace/mcp-connections`, {
      headers: { Origin: url },
    })
    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(await response.json()).toEqual(snapshot)

    const crossOrigin = await fetch(`${url}/api/workspace/mcp-connections`, {
      headers: { Origin: 'http://attacker.example' },
    })
    expect(crossOrigin.status).toBe(403)
    expect(reads).toBe(1)
  })

  test('discovers only the loopback MCP endpoint for local clients without exposing connection details', async () => {
    const server = new WebUIServer(0, '127.0.0.1')
    servers.push(server)
    let reads = 0
    server.setHandlers({
      onWorkspaceMcpEndpointRequest: async () => {
        reads += 1
        return { reachable: true, endpoint: 'http://127.0.0.1:3006/mcp' }
      },
    })
    await server.start()
    const url = `http://127.0.0.1:${server.getListeningPort()}`

    const localClient = await fetch(`${url}/api/workspace/mcp-endpoint`)
    expect(localClient.status).toBe(200)
    expect(localClient.headers.get('cache-control')).toBe('no-store')
    expect(await localClient.json()).toEqual({
      reachable: true,
      endpoint: 'http://127.0.0.1:3006/mcp',
    })

    const crossOrigin = await fetch(`${url}/api/workspace/mcp-endpoint`, {
      headers: { Origin: 'http://attacker.example' },
    })
    expect(crossOrigin.status).toBe(403)

    const hostileHost = await fetch(`${url}/api/workspace/mcp-endpoint`, {
      headers: { Host: 'attacker.example' },
    })
    expect(hostileHost.status).toBe(403)
    expect(reads).toBe(1)

    const browserOnlyDiagnostics = await fetch(`${url}/api/workspace/mcp-connections`)
    expect(browserOnlyDiagnostics.status).toBe(403)
  })

  test('restricts invitation, permission update, revocation, and conversation-link changes to same-origin requests', async () => {
    const server = new WebUIServer(0, '127.0.0.1')
    servers.push(server)
    const calls: string[] = []
    server.setHandlers({
      onWorkspaceMcpInviteCreate: async capabilities => {
        calls.push(`invite:${capabilities.join(',')}`)
        await Promise.resolve()
        return { code: 'ABCD-EF01-2345', expiresAt: 123 }
      },
      onWorkspaceMcpAccessRevoke: participantId => {
        calls.push(`revoke:${participantId}`)
        return { revoked: true, participantId }
      },
      onWorkspaceMcpAccessUpdate: (participantId, capabilities) => {
        calls.push(`update:${participantId}:${capabilities.join(',')}`)
        return { participantId, capabilities }
      },
      onWorkspaceMcpConversationOptions: async () => ({ instances: [], conversations: [] }),
      onWorkspaceMcpConversationLink: async link => {
        calls.push(`link:${link.participantId}:${link.conversationId ?? 'none'}`)
        return { ok: true }
      },
    })

    await server.start()
    const url = `http://127.0.0.1:${server.getListeningPort()}`
    const post = (path: string, body: unknown, origin = url) => fetch(`${url}${path}`, {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })

    const invite = await post('/api/workspace/mcp-invite', {
      capabilities: ['workspace.read'],
    })
    expect(invite.status).toBe(200)
    expect(invite.headers.get('cache-control')).toBe('no-store')
    expect(await invite.json()).toMatchObject({ code: 'ABCD-EF01-2345' })

    const forbiddenInvite = await post('/api/workspace/mcp-invite', {
      capabilities: ['workspace.read'],
    }, 'http://attacker.example')
    expect(forbiddenInvite.status).toBe(403)

    const update = await post('/api/workspace/mcp-access/update', {
      participantId: 'vscode-copilot',
      capabilities: ['workspace.read', 'instances.inspect'],
    })
    expect(update.status).toBe(200)
    expect(await update.json()).toEqual({
      participantId: 'vscode-copilot',
      capabilities: ['workspace.read', 'instances.inspect'],
    })
    const forbiddenUpdate = await post('/api/workspace/mcp-access/update', {
      participantId: 'vscode-copilot',
      capabilities: ['workspace.read'],
    }, 'http://attacker.example')
    expect(forbiddenUpdate.status).toBe(403)

    const revoke = await post('/api/workspace/mcp-revoke', {
      participantId: 'vscode-copilot',
    })
    expect(revoke.status).toBe(200)

    const link = await post('/api/workspace/mcp-conversation-link', {
      participantId: 'vscode-copilot',
      instanceId: 'local-antigravity-1',
      conversationId: 'conversation-1',
    })
    expect(link.status).toBe(200)
    expect(calls).toEqual([
      'invite:workspace.read',
      'update:vscode-copilot:workspace.read,instances.inspect',
      'revoke:vscode-copilot',
      'link:vscode-copilot:conversation-1',
    ])
  })

  test('adapts only a detected VS Code instance through a same-origin local request', async () => {
    const server = new WebUIServer(0, '127.0.0.1')
    servers.push(server)
    const adapted: Array<{ instanceId: string; mode: string }> = []
    server.setHandlers({
      onWorkspaceVSCodeAdapt: async (instanceId, mode) => {
        adapted.push({ instanceId, mode })
        return {
          instanceId,
          mode,
          extensionId: 'openmcp.openmcp-workspace-join',
          alreadyInstalled: false,
          installedVersion: null,
          targetVersion: '0.1.10',
          verifiedInstalledVersion: '0.1.10',
        }
      },
      onWorkspaceVSCodeAdaptationModeRequest: () => ({ mode: 'temporary' }),
    })
    await server.start()
    const url = `http://127.0.0.1:${server.getListeningPort()}`
    const post = (body: unknown, origin = url) => fetch(`${url}/api/workspace/vscode-adapt`, {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })

    const mode = await fetch(`${url}/api/workspace/vscode-adaptation-mode`)
    expect(mode.status).toBe(200)
    expect(await mode.json()).toEqual({ mode: 'temporary' })

    const adaptedResponse = await post({ instanceId: 'local-vscode-1', mode: 'temporary' })
    expect(adaptedResponse.status).toBe(200)
    expect(adaptedResponse.headers.get('cache-control')).toBe('no-store')
    expect(await adaptedResponse.json()).toEqual({
      instanceId: 'local-vscode-1',
      mode: 'temporary',
      extensionId: 'openmcp.openmcp-workspace-join',
      alreadyInstalled: false,
      installedVersion: null,
      targetVersion: '0.1.10',
      verifiedInstalledVersion: '0.1.10',
    })
    expect((await post({ instanceId: '', mode: 'temporary' })).status).toBe(400)
    expect((await post({ instanceId: 'local-vscode-1', mode: 'other' })).status).toBe(400)
    expect((await post({ instanceId: 'local-vscode-1', mode: 'temporary' }, 'http://attacker.example')).status).toBe(403)
    expect(adapted).toEqual([{ instanceId: 'local-vscode-1', mode: 'temporary' }])
  })

  test('allows an authorized local extension to end presence and optionally revoke temporary access', async () => {
    const server = new WebUIServer(0, '127.0.0.1')
    servers.push(server)
    const calls: Array<{ accessToken: string; status: string; revokeAccess: boolean }> = []
    server.setHandlers({
      onWorkspaceMcpJoinPresence: (accessToken, status, revokeAccess = false) => {
        calls.push({ accessToken, status, revokeAccess })
        return { status, accessRevoked: revokeAccess }
      },
    })
    await server.start()
    const url = `http://127.0.0.1:${server.getListeningPort()}`
    const post = (body: unknown, origin?: string) => fetch(
      `${url}/api/workspace/mcp-join-requests/presence`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(origin ? { Origin: origin } : {}),
        },
        body: JSON.stringify(body),
      },
    )

    const offline = await post({
      accessToken: 'approved-access-token',
      status: 'offline',
      revokeAccess: true,
    })
    expect(offline.status).toBe(200)
    expect(await offline.json()).toEqual({ status: 'offline', accessRevoked: true })
    expect((await post({
      accessToken: 'approved-access-token',
      status: 'online',
      revokeAccess: true,
    })).status).toBe(400)
    expect((await post({
      accessToken: 'approved-access-token',
      status: 'offline',
    }, 'http://attacker.example')).status).toBe(403)
    expect(calls).toEqual([{
      accessToken: 'approved-access-token',
      status: 'offline',
      revokeAccess: true,
    }])
  })

  test('allows trusted local extension tools only through the authenticated Workspace handler', async () => {
    const server = new WebUIServer(0, '127.0.0.1')
    servers.push(server)
    const calls: Array<{ accessToken: string; toolName: string; args: Record<string, unknown> }> = []
    server.setHandlers({
      onWorkspaceExtensionTool: (accessToken, toolName, args) => {
        calls.push({ accessToken, toolName, args })
        return { result: 'claimed tasks' }
      },
    })

    await server.start()
    const url = `http://127.0.0.1:${server.getListeningPort()}`
    const invoke = (origin: string | undefined, body: unknown) => fetch(
      `${url}/api/workspace/extension-tool`,
      {
        method: 'POST',
        headers: {
          ...(origin ? { Origin: origin } : {}),
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
      },
    )
    const response = await invoke(url, {
      accessToken: 'secret-access-token',
      toolName: 'workspace_poll_tasks',
      args: {},
    })
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ result: 'claimed tasks' })
    expect(calls).toEqual([{
      accessToken: 'secret-access-token',
      toolName: 'workspace_poll_tasks',
      args: {},
    }])

    const crossOrigin = await invoke('http://attacker.example', {
      accessToken: 'secret-access-token',
      toolName: 'workspace_poll_tasks',
      args: {},
    })
    expect(crossOrigin.status).toBe(403)
    expect(calls).toHaveLength(1)
  })

  test('restricts Safe Mode policy changes to same-origin Workspace requests', async () => {
    const server = new WebUIServer(0, '127.0.0.1')
    servers.push(server)
    const updates: boolean[] = []
    server.setHandlers({
      onWorkspaceMcpSafeModeUpdate: enabled => {
        updates.push(enabled)
        return { enabled }
      },
    })
    await server.start()
    const url = `http://127.0.0.1:${server.getListeningPort()}`

    const crossOrigin = await fetch(`${url}/api/workspace/mcp-safe-mode`, {
      method: 'POST',
      headers: { Origin: 'http://attacker.example', 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: true }),
    })
    expect(crossOrigin.status).toBe(403)

    const invalid = await fetch(`${url}/api/workspace/mcp-safe-mode`, {
      method: 'POST',
      headers: { Origin: url, 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: 'true' }),
    })
    expect(invalid.status).toBe(400)

    const enabled = await fetch(`${url}/api/workspace/mcp-safe-mode`, {
      method: 'POST',
      headers: { Origin: url, 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: true }),
    })
    expect(enabled.status).toBe(200)
    expect(await enabled.json()).toEqual({ enabled: true })
    expect(updates).toEqual([true])
  })

  test('lets a loopback MCP client request approval and returns the approved token only to its ticket holder', async () => {
    const server = new WebUIServer(0, '127.0.0.1')
    servers.push(server)
    const pending = new Map<string, { secret: string; capabilities: string[]; status: string }>()
    server.setHandlers({
      onWorkspaceMcpJoinRequestsRequest: () => [...pending.entries()]
        .filter(([, request]) => request.status === 'pending')
        .map(([id, request]) => ({ id, capabilities: request.capabilities })),
      onWorkspaceMcpJoinRequestCreate: request => {
        if (request.participantId === 'vscode-copilot') {
          throw Object.assign(
            new Error('This participant ID already has active Workspace access.'),
            { status: 409 },
          )
        }
        const requestId = 'join-request-id'
        const requestSecret = 'secret-only-for-local-client'
        pending.set(requestId, {
          secret: requestSecret,
          capabilities: request.capabilities ?? ['workspace.read'],
          status: 'pending',
        })
        return { requestId, requestSecret, expiresAt: Date.now() + 60_000 }
      },
      onWorkspaceMcpJoinRequestPoll: (requestId, requestSecret) => {
        const request = pending.get(requestId)
        if (!request || request.secret !== requestSecret) return { status: 'expired' }
        return request.status === 'approved'
          ? { status: 'approved', accessToken: 'approved-access-token' }
          : { status: request.status }
      },
      onWorkspaceMcpJoinRegister: accessToken => {
        if (accessToken !== 'approved-access-token') {
          throw Object.assign(new Error('Invalid Workspace access token.'), { status: 401 })
        }
        return {
          participant: { id: 'vscode-agent', provider: 'vscode-copilot', displayName: 'Copilot' },
          capabilities: ['workspace.read'],
        }
      },
      onWorkspaceMcpJoinRequestApprove: (requestId, capabilities) => {
        const request = pending.get(requestId)
        if (!request || capabilities.some(capability => !request.capabilities.includes(capability))) {
          throw new Error('Approved permissions exceed the request.')
        }
        request.status = 'approved'
        return { participantId: 'vscode-agent', capabilities }
      },
      onWorkspaceMcpJoinRequestDeny: requestId => {
        const request = pending.get(requestId)
        if (!request) return { denied: false }
        request.status = 'denied'
        return { denied: true }
      },
    })
    await server.start()
    const url = `http://127.0.0.1:${server.getListeningPort()}`
    const post = (path: string, body: unknown, origin?: string) => fetch(`${url}${path}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(origin ? { Origin: origin } : {}),
      },
      body: JSON.stringify(body),
    })

    const malformed = await post('/api/workspace/mcp-join-requests/create', null)
    expect(malformed.status).toBe(400)
    const duplicateParticipant = await post('/api/workspace/mcp-join-requests/create', {
      participantId: 'vscode-copilot',
      provider: 'vscode-copilot',
      displayName: 'Copilot in VS Code',
    })
    expect(duplicateParticipant.status).toBe(409)
    expect(await duplicateParticipant.json()).toEqual({
      error: 'This participant ID already has active Workspace access.',
    })

    const request = await post('/api/workspace/mcp-join-requests/create', {
      participantId: 'vscode-agent',
      provider: 'vscode-copilot',
      displayName: 'Copilot',
      capabilities: ['workspace.read', 'workspace.collaborate'],
    })
    expect(request.status).toBe(200)
    const ticket = await request.json() as { requestId: string; requestSecret: string }
    expect((await (await post('/api/workspace/mcp-join-requests/poll', {
      requestId: ticket.requestId,
      requestSecret: ticket.requestSecret,
    })).json()).status).toBe('pending')

    const forbiddenCreate = await post('/api/workspace/mcp-join-requests/create', {
      participantId: 'attacker',
      provider: 'browser',
      displayName: 'Attacker',
    }, 'http://attacker.example')
    expect(forbiddenCreate.status).toBe(403)

    const listed = await fetch(`${url}/api/workspace/mcp-join-requests`, {
      headers: { Origin: url },
    })
    expect(await listed.json()).toMatchObject({
      requests: [{ id: ticket.requestId, capabilities: ['workspace.read', 'workspace.collaborate'] }],
    })
    const approved = await post('/api/workspace/mcp-join-requests/approve', {
      requestId: ticket.requestId,
      capabilities: ['workspace.read'],
    }, url)
    expect(approved.status).toBe(200)
    expect(await approved.json()).toEqual({ participantId: 'vscode-agent', capabilities: ['workspace.read'] })
    const result = await post('/api/workspace/mcp-join-requests/poll', {
      requestId: ticket.requestId,
      requestSecret: ticket.requestSecret,
    })
    expect(await result.json()).toEqual({
      status: 'approved',
      accessToken: 'approved-access-token',
    })
    const registered = await post('/api/workspace/mcp-join-requests/register', {
      accessToken: 'approved-access-token',
    })
    expect(registered.status).toBe(200)
    expect(await registered.json()).toEqual({
      participant: { id: 'vscode-agent', provider: 'vscode-copilot', displayName: 'Copilot' },
      capabilities: ['workspace.read'],
    })
    const invalidRegistration = await post('/api/workspace/mcp-join-requests/register', {
      accessToken: 'invalid-access-token',
    })
    expect(invalidRegistration.status).toBe(401)
    const forbiddenRegister = await post('/api/workspace/mcp-join-requests/register', {
      accessToken: 'approved-access-token',
    }, 'http://attacker.example')
    expect(forbiddenRegister.status).toBe(403)
  })

  test('shows MCP connection management in both Workspace views', async () => {
    const server = new WebUIServer(0, '127.0.0.1')
    servers.push(server)
    await server.start()
    const url = `http://127.0.0.1:${server.getListeningPort()}`
    for (const path of ['/', '/?view=canvas']) {
      const response = await fetch(`${url}${path}`)
      const html = await response.text()
      expect(response.status).toBe(200)
      expect(response.headers.get('cache-control')).toBe('no-store')
      expect(html).toContain(`onclick="launchMenu('adapt')"`)
      expect(html).not.toContain('workspace-mcp-participants')
    }

    const scriptResponse = await fetch(`${url}/workspaceCore.js`)
    expect(scriptResponse.headers.get('cache-control')).toBe('no-store')
    const script = await scriptResponse.text()
    expect(script).toContain('async function loadWorkspaceMcpConnections')
    expect(script).toContain('function createWorkspaceMcpInvite()')
    expect(script).toContain('async function adaptDetectedWorkspaceInstance')
    expect(script).toContain('/api/workspace/vscode-adapt')
    expect(script).toContain('function linkWorkspaceMcpConversation()')
    expect(script).toContain('function copyWorkspaceMcpEndpoint()')
    expect(script).toContain("window.createLaunchDialog(intent === 'adapt' ? { target: 'adapt' } : {})")

    const launchDialog = await fetch(`${url}/launchDialog.js`).then(response => response.text())
    expect(launchDialog).toContain('Instancias locales, conexiones MCP y conversaciones')
    expect(launchDialog).toContain('workspace-mcp-participants')
    expect(launchDialog).toContain('workspace-mcp-tools')
    expect(launchDialog).toContain('workspace-mcp-access-list')
    expect(launchDialog).toContain('Vincular conversación de Antigravity')
    expect(launchDialog).toContain('workspace-mcp-link-conversation')
  })

  test('accepts coordinator-card prompts only from the same-origin Web UI', async () => {
    const server = new WebUIServer(0, '127.0.0.1')
    servers.push(server)
    const received: Array<[string, string | undefined]> = []
    server.setHandlers({
      onPrompt: async (text, _agentId, _masterId, _participantId, source) => {
        received.push([text, source])
      },
    })
    await server.start()
    const url = `http://127.0.0.1:${server.getListeningPort()}`

    const crossOrigin = await fetch(`${url}/api/prompt`, {
      method: 'POST',
      headers: { Origin: 'http://attacker.example', 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Task', source: 'orchestrator-card' }),
    })
    expect(crossOrigin.status).toBe(403)
    expect(received).toEqual([])

    const sameOrigin = await fetch(`${url}/api/prompt`, {
      method: 'POST',
      headers: { Origin: url, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Task for coordinator', source: 'orchestrator-card' }),
    })
    expect(sameOrigin.status).toBe(200)
    expect(await sameOrigin.json()).toEqual({ ok: true })
    expect(received).toEqual([['Task for coordinator', 'orchestrator-card']])
  })

  test('serves platform-specific local chat recognition results', async () => {
    const server = new WebUIServer(0, '127.0.0.1')
    servers.push(server)
    const scans: Array<string | undefined> = []
    const result = {
      platformId: 'antigravity',
      platformName: 'Antigravity',
      conversations: [{
        id: 'chat-id',
        title: 'Recognized chat',
        lastActiveAt: 123,
        projectPath: 'C:\\project',
        isCurrentProject: true,
        isActive: false,
      }],
      scannedAt: 456,
    }
    server.setHandlers({
      onLocalConversations: async platformId => {
        scans.push(platformId)
        return result
      },
    })
    await server.start()
    const url = `http://127.0.0.1:${server.getListeningPort()}`

    const response = await fetch(`${url}/api/workspace/local-conversations?platform=antigravity`, {
      headers: { Origin: url },
    })

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual(result)
    expect(scans).toEqual(['antigravity'])
  })

  test('serves paginated Antigravity transcript history only to same-origin requests', async () => {
    const server = new WebUIServer(0, '127.0.0.1')
    servers.push(server)
    const requests: Array<[string, string, number, number]> = []
    const history = {
      conversationId: 'chat-id',
      messages: [{
        id: 'chat-id:4:4',
        conversationId: 'chat-id',
        role: 'assistant' as const,
        text: 'Earlier response',
        timestamp: 123,
        source: 'antigravity' as const,
        eventType: 'GENERIC',
      }],
      totalMessages: 101,
      offset: 50,
      nextOffset: 51,
      hasMore: true,
      skippedRecords: 0,
      truncated: false,
    }
    server.setHandlers({
      onLocalConversationHistory: async (instanceId, conversationId, offset, limit) => {
        requests.push([instanceId, conversationId, offset, limit])
        return history
      },
    })
    await server.start()
    const url = `http://127.0.0.1:${server.getListeningPort()}`
    const response = await fetch(
      `${url}/api/workspace/local-conversation/history?instanceId=local-antigravity&conversationId=chat-id&offset=50&limit=1`,
      { headers: { Origin: url } },
    )
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual(history)
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(requests).toEqual([['local-antigravity', 'chat-id', 50, 1]])

    const invalid = await fetch(
      `${url}/api/workspace/local-conversation/history?instanceId=local-antigravity&conversationId=chat-id&offset=20001`,
      { headers: { Origin: url } },
    )
    expect(invalid.status).toBe(400)
    const crossOrigin = await fetch(
      `${url}/api/workspace/local-conversation/history?instanceId=local-antigravity&conversationId=chat-id`,
      { headers: { Origin: 'http://attacker.example' } },
    )
    expect(crossOrigin.status).toBe(403)
  })

  test('serves canonical Canvas records to same-origin Workspace requests', async () => {
    const server = new WebUIServer(0, '127.0.0.1')
    servers.push(server)
    await server.start()
    const url = `http://127.0.0.1:${server.getListeningPort()}`

    const response = await fetch(`${url}/api/workspace/canvas`, {
      headers: { Origin: url },
    })
    const payload = await response.json()

    expect(response.status).toBe(200)
    expect(payload.documents.plan.source).toBe('.openmcp/lienzo/register.json')
    expect(payload.documents.state.source).toBe('.openmcp/lienzo/register.json')
    expect(payload.documents.blockers.source).toBe('.openmcp/lienzo/register.json')
    expect(Array.isArray(payload.documents.notes)).toBe(true)

    const crossOrigin = await fetch(`${url}/api/workspace/canvas`, {
      headers: { Origin: 'http://attacker.example' },
    })
    expect(crossOrigin.status).toBe(403)
  })

  test('stores component reports only for same-origin Workspace requests with bounded fields', async () => {
    const server = new WebUIServer(0, '127.0.0.1')
    servers.push(server)
    const received: Array<{ target: string; description: string; componentId?: string }> = []
    server.setHandlers({
      onWorkspaceCanvasReport: async report => {
        received.push(report)
        return { id: 'B-001', origin: 'workspace-report', ...report }
      },
    })
    await server.start()
    const url = `http://127.0.0.1:${server.getListeningPort()}`

    const saved = await fetch(`${url}/api/workspace/canvas/reports`, {
      method: 'POST',
      headers: { Origin: url, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        target: 'Elemento «mensaje»',
        description: 'No se refleja la respuesta.',
        componentId: 'workspace-conversation',
      }),
    })
    expect(saved.status).toBe(201)
    expect(await saved.json()).toEqual({
      report: {
        id: 'B-001',
        origin: 'workspace-report',
        target: 'Elemento «mensaje»',
        description: 'No se refleja la respuesta.',
        componentId: 'workspace-conversation',
      },
    })
    expect(received).toEqual([{
      target: 'Elemento «mensaje»',
      description: 'No se refleja la respuesta.',
      componentId: 'workspace-conversation',
    }])

    const invalid = await fetch(`${url}/api/workspace/canvas/reports`, {
      method: 'POST',
      headers: { Origin: url, 'Content-Type': 'application/json' },
      body: JSON.stringify({ target: ' ', description: 'No target' }),
    })
    expect(invalid.status).toBe(400)
    const oversizedDescription = await fetch(`${url}/api/workspace/canvas/reports`, {
      method: 'POST',
      headers: { Origin: url, 'Content-Type': 'application/json' },
      body: JSON.stringify({ target: 'Workspace', description: 'x'.repeat(2001) }),
    })
    expect(oversizedDescription.status).toBe(400)
    const oversizedTarget = await fetch(`${url}/api/workspace/canvas/reports`, {
      method: 'POST',
      headers: { Origin: url, 'Content-Type': 'application/json' },
      body: JSON.stringify({ target: 'x'.repeat(241), description: 'Target too long.' }),
    })
    expect(oversizedTarget.status).toBe(400)
    const crossOrigin = await fetch(`${url}/api/workspace/canvas/reports`, {
      method: 'POST',
      headers: { Origin: 'http://attacker.example', 'Content-Type': 'application/json' },
      body: JSON.stringify({ target: 'Workspace', description: 'Should be rejected.' }),
    })
    expect(crossOrigin.status).toBe(403)
    expect(received).toHaveLength(1)
    const unknownComponent = await fetch(`${url}/api/workspace/canvas/reports`, {
      method: 'POST',
      headers: { Origin: url, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        target: 'Workspace',
        description: 'Unknown component.',
        componentId: 'unknown-component',
      }),
    })
    expect(unknownComponent.status).toBe(400)
    expect(received).toHaveLength(1)
  })

  test('requires explicit same-origin consent to send a report for Sentinel review', async () => {
    const server = new WebUIServer(0, '127.0.0.1')
    servers.push(server)
    const reviewed: string[] = []
    server.setHandlers({
      onWorkspaceCanvasReportReview: async reportId => {
        reviewed.push(reportId)
        return { id: reportId, verification: { sentinel: { status: 'reviewed', summary: 'Evidence reviewed.' } } }
      },
    })
    await server.start()
    const url = `http://127.0.0.1:${server.getListeningPort()}`
    const post = (body: unknown, origin = url) => fetch(`${url}/api/workspace/canvas/reports/review`, {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })

    expect((await post({ reportId: 'B-10' })).status).toBe(400)
    expect((await post({ reportId: 'B-10', userConfirmed: true }, 'http://attacker.example')).status).toBe(403)

    const response = await post({ reportId: ' B-10 ', userConfirmed: true })
    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(await response.json()).toEqual({
      report: { id: 'B-10', verification: { sentinel: { status: 'reviewed', summary: 'Evidence reviewed.' } } },
    })
    expect(reviewed).toEqual(['B-10'])
  })

  test('creates and updates Canvas tasks only with same-origin requests and validated fields', async () => {
    const server = new WebUIServer(0, '127.0.0.1')
    servers.push(server)
    const calls: unknown[] = []
    server.setHandlers({
      onWorkspaceCanvasTaskCreate: async (title, description) => {
        calls.push({ action: 'create', title, description })
        return { id: 'T-201', title, description, status: 'pending' }
      },
      onWorkspaceCanvasTaskUpdate: async (id, status) => {
        calls.push({ action: 'update', id, status })
        return { id, status }
      },
    })
    await server.start()
    const url = `http://127.0.0.1:${server.getListeningPort()}`
    const post = (path: string, body: unknown, origin = url) => fetch(`${url}${path}`, {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })

    const created = await post('/api/workspace/canvas/tasks', {
      title: ' Validar el MCP del Workspace ',
      description: ' Confirmar asignaciones, roles y respuestas desde el lienzo. ',
    })
    expect(created.status).toBe(201)
    expect(await created.json()).toMatchObject({
      task: {
        id: 'T-201',
        title: 'Validar el MCP del Workspace',
        description: 'Confirmar asignaciones, roles y respuestas desde el lienzo.',
        status: 'pending',
      },
    })

    const updated = await post('/api/workspace/canvas/tasks/status', {
      id: 'T-201',
      status: 'in_progress',
    })
    expect(updated.status).toBe(200)
    expect(await updated.json()).toEqual({ task: { id: 'T-201', status: 'in_progress' } })

    const invalid = await post('/api/workspace/canvas/tasks/status', {
      id: '../register',
      status: 'launch',
    })
    expect(invalid.status).toBe(400)
    const crossOrigin = await post('/api/workspace/canvas/tasks', {
      title: 'Cross-origin',
      description: 'Rejected',
    }, 'http://attacker.example')
    expect(crossOrigin.status).toBe(403)
    expect(calls).toEqual([
      {
        action: 'create',
        title: 'Validar el MCP del Workspace',
        description: 'Confirmar asignaciones, roles y respuestas desde el lienzo.',
      },
      { action: 'update', id: 'T-201', status: 'in_progress' },
    ])
  })

  test('creates and updates Canvas ideas with validated component links and same-origin protection', async () => {
    const server = new WebUIServer(0, '127.0.0.1')
    servers.push(server)
    const calls: unknown[] = []
    const idea: CanvasIdea = {
      id: 'I-001',
      title: 'Conectar las ideas',
      description: 'Relacionar componentes existentes.',
      status: 'captured',
      componentIds: ['project-plan'],
      assessment: '',
      createdAt: new Date().toISOString(),
      createdBy: 'test',
      updatedAt: new Date().toISOString(),
      updatedBy: 'test',
    }
    server.setHandlers({
      onWorkspaceCanvasIdeaCreate: async (title, description, componentIds) => {
        calls.push({ action: 'create', title, description, componentIds })
        return { ...idea, title, description, componentIds }
      },
      onWorkspaceCanvasIdeaUpdate: async (id, update) => {
        calls.push({ action: 'update', id, update })
        return { ...idea, ...update }
      },
    })
    await server.start()
    const url = `http://127.0.0.1:${server.getListeningPort()}`
    const post = (path: string, body: unknown, origin = url) => fetch(`${url}${path}`, {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })

    const created = await post('/api/workspace/canvas/ideas', {
      title: ' Conectar las ideas ',
      description: ' Relacionar componentes existentes. ',
      componentIds: ['project-plan'],
    })
    expect(created.status).toBe(201)
    expect(await created.json()).toMatchObject({
      idea: {
        id: 'I-001',
        title: 'Conectar las ideas',
        description: 'Relacionar componentes existentes.',
        componentIds: ['project-plan'],
      },
    })

    const updated = await post('/api/workspace/canvas/ideas/update', {
      id: 'I-001',
      status: 'evaluating',
      assessment: 'El Plan relaciona objetivos y ejecución.',
      componentIds: ['project-plan', 'workspace-instances'],
    })
    expect(updated.status).toBe(200)
    expect(await updated.json()).toMatchObject({
      idea: {
        id: 'I-001',
        status: 'evaluating',
        assessment: 'El Plan relaciona objetivos y ejecución.',
      },
    })

    const invalid = await post('/api/workspace/canvas/ideas', {
      title: 'Bad link',
      description: 'Reject invalid component IDs.',
      componentIds: ['unknown-component'],
    })
    expect(invalid.status).toBe(400)
    const crossOrigin = await post('/api/workspace/canvas/ideas/update', {
      id: 'I-001',
      status: 'accepted',
    }, 'http://attacker.example')
    expect(crossOrigin.status).toBe(403)
    expect(calls).toEqual([
      {
        action: 'create',
        title: 'Conectar las ideas',
        description: 'Relacionar componentes existentes.',
        componentIds: ['project-plan'],
      },
      {
        action: 'update',
        id: 'I-001',
        update: {
          status: 'evaluating',
          assessment: 'El Plan relaciona objetivos y ejecución.',
          componentIds: ['project-plan', 'workspace-instances'],
        },
      },
    ])
  })

  test('accepts only same-origin raster Canvas image uploads and serves attachments safely', async () => {
    const server = new WebUIServer(0, '127.0.0.1')
    servers.push(server)
    const imageData = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3])
    const image = {
      id: '12345678-1234-1234-1234-123456789abc',
      filename: 'diagram.png',
      mediaType: 'image/png' as const,
      bytes: imageData.length,
      altText: 'Workspace diagram',
      createdAt: new Date().toISOString(),
      createdBy: 'test',
    }
    const calls: unknown[] = []
    server.setHandlers({
      onWorkspaceCanvasImageCreate: async (taskId, filename, mediaType, altText, data) => {
        calls.push({ taskId, filename, mediaType, altText, data })
        return image
      },
      onWorkspaceCanvasImageRead: async (taskId, imageId) => {
        calls.push({ taskId, imageId })
        return { image, data: imageData }
      },
    })
    await server.start()
    const url = `http://127.0.0.1:${server.getListeningPort()}`
    const uploadUrl = `${url}/api/workspace/canvas/images?${new URLSearchParams({
      taskId: 'T-201',
      filename: 'diagram.png',
      altText: 'Workspace diagram',
    })}`
    const upload = (origin: string, mediaType = 'image/png') => fetch(uploadUrl, {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': mediaType },
      body: Uint8Array.from(imageData),
    })

    const uploaded = await upload(url)
    expect(uploaded.status).toBe(201)
    expect(await uploaded.json()).toEqual({ image })

    const unsupported = await upload(url, 'image/svg+xml')
    expect(unsupported.status).toBe(400)
    const crossOrigin = await upload('http://attacker.example')
    expect(crossOrigin.status).toBe(403)
    const oversized = await fetch(uploadUrl, {
      method: 'POST',
      headers: { Origin: url, 'Content-Type': 'image/png' },
      body: new Uint8Array(MAX_CANVAS_IMAGE_BYTES + 1),
    })
    expect(oversized.status).toBe(413)

    const served = await fetch(`${url}/api/workspace/canvas/images?taskId=T-201&imageId=${image.id}`, {
      headers: { Origin: url },
    })
    expect(served.status).toBe(200)
    expect(served.headers.get('content-type')).toBe('image/png')
    expect(served.headers.get('x-content-type-options')).toBe('nosniff')
    expect(Buffer.from(await served.arrayBuffer())).toEqual(imageData)
    expect(calls).toEqual([
      { taskId: 'T-201', filename: 'diagram.png', mediaType: 'image/png', altText: 'Workspace diagram', data: imageData },
      { taskId: 'T-201', imageId: image.id },
    ])
  })

  test('serves one Canvas acta by allowlisted filename only', async () => {
    const server = new WebUIServer(0, '127.0.0.1')
    servers.push(server)
    await server.start()
    const url = `http://127.0.0.1:${server.getListeningPort()}`

    const listResponse = await fetch(`${url}/api/workspace/canvas`, {
      headers: { Origin: url },
    })
    const listing = await listResponse.json()
    const file = listing.notes[0].file

    const contentResponse = await fetch(
      `${url}/api/workspace/canvas/content?file=${encodeURIComponent(file)}`,
      { headers: { Origin: url } },
    )
    const content = await contentResponse.json()
    expect(contentResponse.status).toBe(200)
    expect(content.summary.file).toBe(file)
    expect(content.text).toContain(content.summary.title)
    expect(contentResponse.headers.get('cache-control')).toBe('no-store')

    const invalid = await fetch(
      `${url}/api/workspace/canvas/content?file=${encodeURIComponent('..\\secret.txt')}`,
      { headers: { Origin: url } },
    )
    expect(invalid.status).toBe(400)
  })

  test('opens a requested local Antigravity conversation through the same-origin API', async () => {
    const server = new WebUIServer(0, '127.0.0.1')
    servers.push(server)
    const opened: Array<[string, string]> = []
    server.setHandlers({
      onLocalConversationOpen: async (instanceId, conversationId, model) => {
        opened.push([instanceId, `${conversationId}:${model || ''}`])
        return {
          conversationId,
          model: model || 'Gemini 3.8',
          availableModels: ['Gemini 3.8', 'Claude Opus 4.6'],
        }
      },
    })
    await server.start()
    const url = `http://127.0.0.1:${server.getListeningPort()}`

    const response = await fetch(`${url}/api/workspace/local-conversation/open`, {
      method: 'POST',
      headers: { Origin: url, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        instanceId: 'local-antigravity-1',
        conversationId: 'chat-id',
        model: 'Claude Opus 4.6',
      }),
    })

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      conversationId: 'chat-id',
      model: 'Claude Opus 4.6',
      availableModels: ['Gemini 3.8', 'Claude Opus 4.6'],
    })
    expect(opened).toEqual([['local-antigravity-1', 'chat-id:Claude Opus 4.6']])
  })

  test('passes the selected local conversation to prompt dispatch and validates its type', async () => {
    const server = new WebUIServer(0, '127.0.0.1')
    servers.push(server)
    const prompts: Array<[string, string, string | undefined, string | undefined]> = []
    server.setHandlers({
      onLocalPrompt: async (instanceId, prompt, conversationId, expectedModel) => {
        prompts.push([instanceId, prompt, conversationId, expectedModel])
        return { ok: true, delivery: 'submitted', durationMs: 1 }
      },
    })
    await server.start()
    const url = `http://127.0.0.1:${server.getListeningPort()}`
    const headers = { Origin: url, 'Content-Type': 'application/json' }

    const response = await fetch(`${url}/api/workspace/local-prompt`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        instanceId: 'local-antigravity-1',
        prompt: 'continue',
        conversationId: 'chat-id',
        expectedModel: 'Claude Opus 4.6',
      }),
    })
    const malformed = await fetch(`${url}/api/workspace/local-prompt`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ instanceId: 'local-antigravity-1', prompt: 'continue', conversationId: 42 }),
    })
    const malformedModel = await fetch(`${url}/api/workspace/local-prompt`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        instanceId: 'local-antigravity-1',
        prompt: 'continue',
        conversationId: 'chat-id',
        expectedModel: 42,
      }),
    })

    expect(response.status).toBe(200)
    expect(malformed.status).toBe(400)
    expect(malformedModel.status).toBe(400)
    expect(prompts).toEqual([['local-antigravity-1', 'continue', 'chat-id', 'Claude Opus 4.6']])
  })

  test('loads and sends an instance-scoped chat through same-origin routes', async () => {
    const server = new WebUIServer(0, '127.0.0.1')
    servers.push(server)
    const sends: Array<[string, string, string | undefined]> = []
    const message = {
      id: 'message-1',
      instanceId: 'relay-one',
      conversationId: 'main',
      role: 'assistant' as const,
      text: 'response',
      timestamp: 123,
    }
    server.setHandlers({
      onInstanceChatContext: async instanceId => {
        expect(instanceId).toBe('relay-one')
        return { conversationId: 'chat-123', ready: true }
      },
      onInstanceChatHistory: async (instanceId, conversationId, limit) => {
        expect([instanceId, conversationId, limit]).toEqual(['relay-one', 'main', 200])
        return [message]
      },
      onInstanceChatSend: async (instanceId, text, conversationId) => {
        sends.push([instanceId, text, conversationId])
        return { ok: true, messages: [message] }
      },
    })
    await server.start()
    const url = `http://127.0.0.1:${server.getListeningPort()}`
    const originHeaders = { Origin: url, 'Content-Type': 'application/json' }

    const history = await fetch(`${url}/api/workspace/instance-chat?instanceId=relay-one&conversationId=main`, {
      headers: { Origin: url },
    })
    const context = await fetch(`${url}/api/workspace/instance-chat/context?instanceId=relay-one`, {
      headers: { Origin: url },
    })
    const sent = await fetch(`${url}/api/workspace/instance-chat`, {
      method: 'POST',
      headers: originHeaders,
      body: JSON.stringify({ instanceId: 'relay-one', text: 'hello', conversationId: 'main' }),
    })
    const invalid = await fetch(`${url}/api/workspace/instance-chat`, {
      method: 'POST',
      headers: originHeaders,
      body: JSON.stringify({ instanceId: 'relay-one', text: '', conversationId: 'main' }),
    })
    const crossOrigin = await fetch(`${url}/api/workspace/instance-chat`, {
      method: 'POST',
      headers: { ...originHeaders, Origin: 'http://attacker.example' },
      body: JSON.stringify({ instanceId: 'relay-one', text: 'hello' }),
    })

    expect(history.status).toBe(200)
    expect(context.status).toBe(200)
    expect(await context.json()).toEqual({ conversationId: 'chat-123', ready: true })
    expect(await history.json()).toEqual({ messages: [message] })
    expect(sent.status).toBe(200)
    expect(await sent.json()).toEqual({ ok: true, messages: [message] })
    expect(invalid.status).toBe(400)
    expect(crossOrigin.status).toBe(403)
    expect(sends).toEqual([['relay-one', 'hello', 'main']])
  })

  test('serves bounded local Workspace activity for the launch alerts panel', async () => {
    const server = new WebUIServer(0, '127.0.0.1')
    servers.push(server)
    const requests: Array<[number, number]> = []
    server.setHandlers({
      onWorkspaceActivityRequest: async (afterSequence, limit) => {
        requests.push([afterSequence, limit])
        return { events: [], nextSequence: 12, truncated: false, retainedInMemory: true }
      },
    })
    await server.start()
    const url = `http://127.0.0.1:${server.getListeningPort()}`

    const response = await fetch(`${url}/api/workspace/activity?afterSequence=4&limit=20`, {
      headers: { Origin: url },
    })
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      events: [],
      nextSequence: 12,
      truncated: false,
      retainedInMemory: true,
    })
    expect(requests).toEqual([[4, 20]])
  })

  test('serves per-instance launch history only to same-origin requests', async () => {
    const server = new WebUIServer(0, '127.0.0.1')
    servers.push(server)
    const requests: Array<[string, number]> = []
    const event = {
      id: 'event-1',
      instanceId: 'relay-one',
      status: 'failed' as const,
      detail: 'SuperAssistant did not become ready',
      timestamp: 123,
    }
    server.setHandlers({
      onInstanceLaunchHistory: async (instanceId, limit) => {
        requests.push([instanceId, limit])
        return [event]
      },
    })
    await server.start()
    const url = `http://127.0.0.1:${server.getListeningPort()}`

    const response = await fetch(`${url}/api/workspace/instance-history?instanceId=relay-one&limit=20`, {
      headers: { Origin: url },
    })
    const malformed = await fetch(`${url}/api/workspace/instance-history?instanceId=relay-one&limit=101`, {
      headers: { Origin: url },
    })
    const crossOrigin = await fetch(`${url}/api/workspace/instance-history?instanceId=relay-one`, {
      headers: { Origin: 'http://attacker.example' },
    })

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ events: [event] })
    expect(malformed.status).toBe(400)
    expect(crossOrigin.status).toBe(403)
    expect(requests).toEqual([['relay-one', 20]])
  })

  test('rejects cross-origin and malformed Workspace activity requests', async () => {
    const server = new WebUIServer(0, '127.0.0.1')
    servers.push(server)
    server.setHandlers({ onWorkspaceActivityRequest: async () => ({ events: [] }) })
    await server.start()
    const url = `http://127.0.0.1:${server.getListeningPort()}`

    const crossOrigin = await fetch(`${url}/api/workspace/activity`, {
      headers: { Origin: 'http://attacker.example' },
    })
    expect(crossOrigin.status).toBe(403)

    const malformed = await fetch(`${url}/api/workspace/activity?afterSequence=-1&limit=101`, {
      headers: { Origin: url },
    })
    expect(malformed.status).toBe(400)
  })

  test('awaits Master launch and returns its success or failure to the HTTP client', async () => {
    const server = new WebUIServer(0, '127.0.0.1')
    servers.push(server)
    const launches: unknown[] = []
    server.setHandlers({
      onLaunch: async launch => {
        launches.push(launch)
        if (launch.masterSessionSourceIds?.includes('account-two')) {
          throw new Error('Master profile could not be opened.')
        }
      },
    })
    await server.start()
    const url = `http://127.0.0.1:${server.getListeningPort()}`
    const headers = { Origin: url, 'Content-Type': 'application/json' }

    const success = await fetch(`${url}/api/launch`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        target: 'master',
        platformId: 'master',
        masterSessionSourceIds: ['account-one'],
      }),
    })
    expect(success.status).toBe(200)
    expect(await success.json()).toEqual({ ok: true })

    const failure = await fetch(`${url}/api/launch`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        target: 'master',
        platformId: 'master',
        masterSessionSourceIds: ['account-two'],
      }),
    })
    expect(failure.status).toBe(500)
    expect(await failure.json()).toEqual({ error: 'Error: Master profile could not be opened.' })

    const crossOrigin = await fetch(`${url}/api/launch`, {
      method: 'POST',
      headers: { Origin: 'http://attacker.example', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        target: 'master',
        platformId: 'master',
        masterSessionSourceIds: ['account-one'],
      }),
    })
    expect(crossOrigin.status).toBe(403)
    expect(launches).toHaveLength(2)
  })

  test('guards instance-management actions by origin and reports action failures', async () => {
    const server = new WebUIServer(0, '127.0.0.1')
    servers.push(server)
    const actions: Array<{ action: string; agentId: string }> = []
    server.setHandlers({
      onAction: async (action, agentId) => {
        actions.push({ action, agentId })
        if (action === 'restart') throw new Error('Restart failed.')
      },
    })
    await server.start()
    const url = `http://127.0.0.1:${server.getListeningPort()}`
    const headers = { Origin: url, 'Content-Type': 'application/json' }

    const crossOrigin = await fetch(`${url}/api/action`, {
      method: 'POST',
      headers: { ...headers, Origin: 'http://attacker.example' },
      body: JSON.stringify({ action: 'close', agentId: 'master-session:account-one' }),
    })
    expect(crossOrigin.status).toBe(403)
    expect(actions).toHaveLength(0)

    const close = await fetch(`${url}/api/action`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ action: 'close', agentId: 'master-session:account-one' }),
    })
    expect(close.status).toBe(200)
    expect(await close.json()).toEqual({ ok: true })

    const restart = await fetch(`${url}/api/action`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ action: 'restart', agentId: 'relay-one' }),
    })
    expect(restart.status).toBe(500)
    expect(await restart.json()).toEqual({ error: 'Error: Restart failed.' })
    expect(actions).toEqual([
      { action: 'close', agentId: 'master-session:account-one' },
      { action: 'restart', agentId: 'relay-one' },
    ])
  })

  test('persists Master session restoration preferences through the local settings API', async () => {
    const server = new WebUIServer(0, '127.0.0.1')
    servers.push(server)
    const updates: Array<{
      restorePreviousMasterWorkers: boolean
      resumePreviousMasterSession: boolean
      saveCleanContext: boolean
      captureWebConversations: boolean
      sentinelAutoReview: boolean
      sentinelReviewAgentIds: string[]
    }> = []
    server.setHandlers({
      onWorkspaceSettingsUpdate: async settings => {
        updates.push(settings)
        if (settings.resumePreviousMasterSession) throw new Error('Settings could not be saved.')
      },
    })

    await server.start()
    const url = `http://127.0.0.1:${server.getListeningPort()}`
    const headers = { Origin: url, 'Content-Type': 'application/json' }

    const crossOrigin = await fetch(`${url}/api/workspace/settings`, {
      method: 'POST',
      headers: { ...headers, Origin: 'http://attacker.example' },
      body: JSON.stringify({ resumePreviousMasterSession: true }),
    })
    expect(crossOrigin.status).toBe(403)

    const invalid = await fetch(`${url}/api/workspace/settings`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        restorePreviousMasterWorkers: true,
        resumePreviousMasterSession: 'yes',
      }),
    })
    expect(invalid.status).toBe(400)

    const fresh = await fetch(`${url}/api/workspace/settings`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        restorePreviousMasterWorkers: false,
        resumePreviousMasterSession: false,
        saveCleanContext: true,
        captureWebConversations: false,
        sentinelAutoReview: true,
        sentinelReviewAgentIds: ['relay-a'],
      }),
    })
    expect(fresh.status).toBe(200)
    expect(await fresh.json()).toEqual({ ok: true })

    const failedSave = await fetch(`${url}/api/workspace/settings`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        restorePreviousMasterWorkers: true,
        resumePreviousMasterSession: true,
        saveCleanContext: false,
        captureWebConversations: false,
        sentinelAutoReview: false,
        sentinelReviewAgentIds: [],
      }),
    })
    expect(failedSave.status).toBe(500)
    expect(await failedSave.json()).toEqual({ error: 'Error: Settings could not be saved.' })
    expect(updates).toEqual([
      { restorePreviousMasterWorkers: false, resumePreviousMasterSession: false, saveCleanContext: true, captureWebConversations: false, sentinelAutoReview: true, sentinelReviewAgentIds: ['relay-a'] },
      { restorePreviousMasterWorkers: true, resumePreviousMasterSession: true, saveCleanContext: false, captureWebConversations: false, sentinelAutoReview: false, sentinelReviewAgentIds: [] },
    ])
  })

  test('exposes and explicitly clears shared Workspace context through same-origin endpoints', async () => {
    const server = new WebUIServer(0, '127.0.0.1')
    servers.push(server)
    const requests: Array<[number, number]> = []
    let cleared = false
    server.setHandlers({
      onWorkspaceContextRequest: async (offset, limit) => {
        requests.push([offset, limit])
        return { eventCount: 4, events: [] }
      },
      onWorkspaceContextClear: async () => {
        cleared = true
      },
    })
    await server.start()
    const url = `http://127.0.0.1:${server.getListeningPort()}`
    const originHeaders = { Origin: url }

    const denied = await fetch(`${url}/api/workspace/context`, {
      headers: { Origin: 'http://attacker.example' },
    })
    expect(denied.status).toBe(403)

    const invalidRange = await fetch(`${url}/api/workspace/context?offset=-1`, {
      headers: originHeaders,
    })
    expect(invalidRange.status).toBe(400)

    const page = await fetch(`${url}/api/workspace/context?offset=2&limit=5`, {
      headers: originHeaders,
    })
    expect(page.status).toBe(200)
    expect(await page.json()).toEqual({ eventCount: 4, events: [] })
    expect(requests).toEqual([[2, 5]])

    const clear = await fetch(`${url}/api/workspace/context`, {
      method: 'DELETE',
      headers: originHeaders,
    })
    expect(clear.status).toBe(200)
    expect(cleared).toBe(true)
  })

  test('serves bounded same-origin orchestrator history', async () => {
    const server = new WebUIServer(0, '127.0.0.1')
    servers.push(server)
    const requests: number[] = []
    server.setHandlers({
      onWorkspaceOrchestratorHistoryRequest: async limit => {
        requests.push(limit)
        return { captureEnabled: true, traces: [['trace-event']] }
      },
    })
    await server.start()
    const url = `http://127.0.0.1:${server.getListeningPort()}`
    const originHeaders = { Origin: url }

    const denied = await fetch(`${url}/api/workspace/orchestrator-history`, {
      headers: { Origin: 'http://attacker.example' },
    })
    expect(denied.status).toBe(403)

    const invalidLimit = await fetch(`${url}/api/workspace/orchestrator-history?limit=21`, {
      headers: originHeaders,
    })
    expect(invalidLimit.status).toBe(400)

    const history = await fetch(`${url}/api/workspace/orchestrator-history?limit=5`, {
      headers: originHeaders,
    })
    expect(history.status).toBe(200)
    expect(history.headers.get('cache-control')).toBe('no-store')
    expect(await history.json()).toEqual({ captureEnabled: true, traces: [['trace-event']] })
    expect(requests).toEqual([5])
  })

  test('registers the IDE and publishes its messages to the workspace registry', async () => {
    const participants = new WorkspaceParticipants()
    const server = new WebUIServer(0, '127.0.0.1')
    servers.push(server)
    server.setHandlers({
      onWorkspaceJoin: participant => participants.join(participant),
      onWorkspacePresence: presence => participants.updatePresence(presence),
      onWorkspaceMessage: message => participants.postMessage(message.id, message.text),
    })
    await server.start()
    const url = `http://127.0.0.1:${server.getListeningPort()}`
    const headers = {
      Origin: url,
      'Content-Type': 'application/json',
    }

    const joined = await fetch(`${url}/api/workspace/join`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        id: 'vscode-copilot',
        provider: 'copilot',
        displayName: 'Copilot en VS Code',
        capabilities: ['code', 'review'],
      }),
    })
    expect(joined.status).toBe(200)
    expect(await joined.json()).toMatchObject({ id: 'vscode-copilot', status: 'online' })

    const posted = await fetch(`${url}/api/workspace/message`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ id: 'vscode-copilot', text: 'Estoy participando en el workspace.' }),
    })
    expect(posted.status).toBe(200)
    expect(await posted.json()).toMatchObject({
      participantId: 'vscode-copilot',
      text: 'Estoy participando en el workspace.',
    })
    expect(participants.listMessages()).toHaveLength(1)
  })

  test('requires same-origin and explicit consent for Sentinel workspace monitoring', async () => {
    const server = new WebUIServer(0, '127.0.0.1')
    servers.push(server)
    const inspected: string[] = []
    const suggestions: string[] = []
    const chats: string[] = []
    const storedMessages: Array<{
      id: string
      instanceId: string
      conversationId: string
      role: 'user' | 'assistant' | 'status' | 'error'
      text: string
      timestamp: number
    }> = []
    let scanCount = 0
    server.setHandlers({
      onSentinelScan: async () => {
        scanCount++
        return { agentsChecked: 1, issuesFound: 0 }
      },
      onSentinelConversationReview: async agentId => {
        inspected.push(agentId)
        return 'Revisión solicitada.'
      },
      onSentinelChatHistory: async () => storedMessages,
      onSentinelChat: async text => {
        chats.push(text)
        storedMessages.push({
          id: `user-${storedMessages.length}`,
          instanceId: 'sentinel',
          conversationId: 'main',
          role: 'user',
          text,
          timestamp: Date.now(),
        }, {
          id: `assistant-${storedMessages.length + 1}`,
          instanceId: 'sentinel',
          conversationId: 'main',
          role: 'assistant',
          text: 'Hola. Puedo ayudarte con UX y explicar las acciones disponibles de Sentinel.',
          timestamp: Date.now(),
        })
        return { messages: storedMessages }
      },
      onSentinelChatEvent: async text => {
        storedMessages.push({
          id: `status-${storedMessages.length}`,
          instanceId: 'sentinel',
          conversationId: 'main',
          role: 'status',
          text,
          timestamp: Date.now(),
        })
        return storedMessages
      },
      onSentinelSuggestion: async text => {
        suggestions.push(text)
        return 'Sugerencia opcional.'
      },
    })
    await server.start()
    const url = `http://127.0.0.1:${server.getListeningPort()}`
    const headers = { Origin: url, 'Content-Type': 'application/json' }

    const history = await fetch(`${url}/api/workspace/sentinel-chat`, { headers: { Origin: url } })
    expect(history.status).toBe(200)
    expect(await history.json()).toEqual({ messages: [] })

    const scan = await fetch(`${url}/api/workspace/sentinel-scan`, {
      method: 'POST',
      headers,
      body: '{}',
    })
    expect(scan.status).toBe(200)
    expect(await scan.json()).toEqual({ agentsChecked: 1, issuesFound: 0 })

    const denied = await fetch(`${url}/api/workspace/sentinel-inspect`, {
      method: 'POST',
      headers: { ...headers, Origin: 'http://attacker.example' },
      body: JSON.stringify({ agentId: 'relay-1', userConfirmed: true }),
    })
    expect(denied.status).toBe(403)

    const unconfirmed = await fetch(`${url}/api/workspace/sentinel-inspect`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ agentId: 'relay-1', userConfirmed: false }),
    })
    expect(unconfirmed.status).toBe(400)

    const inspect = await fetch(`${url}/api/workspace/sentinel-inspect`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ agentId: 'relay-1', userConfirmed: true }),
    })
    expect(inspect.status).toBe(200)
    expect(await inspect.json()).toEqual({ suggestion: 'Revisión solicitada.' })

    const chat = await fetch(`${url}/api/workspace/sentinel-chat`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ text: 'Hola Sentinel, ¿qué puedes hacer?' }),
    })
    expect(chat.status).toBe(200)
    expect(await chat.json()).toEqual({
      messages: storedMessages,
    })
    expect(storedMessages.map(message => message.role)).toEqual(['user', 'assistant'])

    const tooLongChat = await fetch(`${url}/api/workspace/sentinel-chat`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ text: 'x'.repeat(4001) }),
    })
    expect(tooLongChat.status).toBe(400)

    const actionEvent = await fetch(`${url}/api/workspace/sentinel-chat/event`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ text: 'Lanzamiento confirmado.' }),
    })
    expect(actionEvent.status).toBe(200)
    expect((await actionEvent.json() as { messages: typeof storedMessages }).messages.at(-1)?.role).toBe('status')

    const suggestion = await fetch(`${url}/api/workspace/sentinel-suggestion`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ text: 'El Workspace no muestra el estado de monitoreo.' }),
    })
    expect(suggestion.status).toBe(200)
    expect(await suggestion.json()).toEqual({ suggestion: 'Sugerencia opcional.' })

    const tooLong = await fetch(`${url}/api/workspace/sentinel-suggestion`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ text: 'x'.repeat(4001) }),
    })
    expect(tooLong.status).toBe(400)
    expect(scanCount).toBe(1)
    expect(inspected).toEqual(['relay-1'])
    expect(chats).toEqual(['Hola Sentinel, ¿qué puedes hacer?'])
    expect(suggestions).toEqual(['El Workspace no muestra el estado de monitoreo.'])
  })

  test('does not replay stale agent lifecycle updates to reconnecting workspaces', async () => {
    const server = new WebUIServer(0, '127.0.0.1')
    servers.push(server)
    await server.start()
    server.broadcast({
      type: 'agent-update',
      timestamp: Date.now(),
      data: { agentId: 'old-agent', status: 'ready' },
    })
    server.broadcast({
      type: 'master-update',
      timestamp: Date.now(),
      data: { sourceId: 'old-master' },
    })
    server.broadcast({
      type: 'conversation',
      timestamp: Date.now(),
      data: { text: 'Keep workspace conversation history.' },
    })

    const url = `ws://127.0.0.1:${server.getListeningPort()}`
    const catchupPromise = new Promise<{ type: string; events: Array<{ type: string }> }>((resolve, reject) => {
      const socket = new WebSocket(url)
      socket.onerror = () => reject(new Error('WebSocket connection failed.'))
      socket.onmessage = event => {
        socket.close()
        resolve(JSON.parse(String(event.data)))
      }
    })
    const catchup = await catchupPromise

    expect(catchup.type).toBe('catchup')
    expect(catchup.events.map(event => event.type)).toEqual(['conversation'])
  })

  test('rejects cross-origin and malformed participant requests', async () => {
    const server = new WebUIServer(0, '127.0.0.1')
    servers.push(server)
    server.setHandlers({
      onWorkspaceJoin: () => ({ id: 'unexpected' }),
    })
    await server.start()
    const url = `http://127.0.0.1:${server.getListeningPort()}`

    const crossOrigin = await fetch(`${url}/api/workspace/join`, {
      method: 'POST',
      headers: { Origin: 'http://attacker.example', 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'attacker', provider: 'web', displayName: 'Attacker' }),
    })
    expect(crossOrigin.status).toBe(403)

    const malformed = await fetch(`${url}/api/workspace/join`, {
      method: 'POST',
      headers: { Origin: url, 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'vscode-copilot', capabilities: ['code', 1] }),
    })
    expect(malformed.status).toBe(400)
  })

  test('assigns, claims, and completes IDE workspace tasks over the local API', async () => {
    const participants = new WorkspaceParticipants()
    participants.join({ id: 'vscode-agent', provider: 'copilot', displayName: 'VS Code' })
    participants.join({ id: 'cursor-agent', provider: 'cursor', displayName: 'Cursor' })
    const events: string[] = []
    participants.subscribe(event => events.push(event.type))

    const server = new WebUIServer(0, '127.0.0.1')
    servers.push(server)
    server.setHandlers({
      onWorkspaceAssign: assignment =>
        participants.assignTaskToParticipants(assignment.participantIds, assignment.prompt),
      onWorkspaceClaim: participantId => participants.claimTasks(participantId),
      onWorkspaceComplete: completion => participants.completeTask(completion),
    })
    await server.start()
    const url = `http://127.0.0.1:${server.getListeningPort()}`
    const headers = { Origin: url, 'Content-Type': 'application/json' }

    const assigned = await fetch(`${url}/api/workspace/assign`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        participantIds: ['vscode-agent', 'cursor-agent'],
        prompt: 'Review the shared implementation',
      }),
    })
    expect(assigned.status).toBe(200)
    const tasks = await assigned.json() as Array<{
      id: string
      participantId: string
      collaborationId: string
      status: string
    }>
    expect(tasks).toHaveLength(2)
    expect(tasks[0].collaborationId).toBeTruthy()
    expect(tasks[1].collaborationId).toBe(tasks[0].collaborationId)

    const claimed = await fetch(`${url}/api/workspace/claim`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ participantId: 'vscode-agent' }),
    })
    expect(claimed.status).toBe(200)
    expect(await claimed.json()).toMatchObject([{ id: tasks[0].id, status: 'claimed' }])

    const completed = await fetch(`${url}/api/workspace/complete`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        participantId: 'vscode-agent',
        taskId: tasks[0].id,
        response: 'Review completed.',
      }),
    })
    expect(completed.status).toBe(200)
    expect(await completed.json()).toMatchObject({
      id: tasks[0].id,
      status: 'completed',
      response: 'Review completed.',
    })
    expect(events).toContain('task')
    expect(events).toContain('participant')
    expect(events).toContain('message')

    const invalidAssignment = await fetch(`${url}/api/workspace/assign`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        participantIds: ['vscode-agent', 'vscode-agent'],
        prompt: 'Duplicate target',
      }),
    })
    expect(invalidAssignment.status).toBe(400)
    expect(await invalidAssignment.json()).toMatchObject({ error: 'IDE participant IDs must be unique.' })
  })

  test('preserves flexible Relay and Master launch requests with optional worker registration', async () => {
    const launches: unknown[] = []
    const server = new WebUIServer(0, '127.0.0.1')
    servers.push(server)
    server.setHandlers({
      onLaunch: async launch => { launches.push(launch) },
    })
    await server.start()
    const url = `http://127.0.0.1:${server.getListeningPort()}`
    for (const viewUrl of [url, `${url}/?view=canvas`]) {
      const page = await fetch(viewUrl)
      expect(page.status).toBe(200)
      const html = await page.text()
      const workspaceCore = await (await fetch(`${url}/workspaceCore.js`)).text()
      expect(html).toContain('/launchDialog.js')
      expect(workspaceCore).toContain("d.type==='master-update'")
      expect(workspaceCore).toContain('function updateMasterWorkerPanels')
      expect(workspaceCore).toContain("const agentId='master-session:'+master.id")
      expect(html).toContain('Continuar donde lo dejaste en las Master Sessions')
      expect(html).toContain('Restaurar el registro anterior de Masters worker')
      expect(html).toContain('Relay Clean sigue usando un perfil aislado')
      expect(html).toContain('Incluir mensajes visibles de las instancias web (Clean y Master)')
      expect(workspaceCore).toContain('instance-kind-badge')
      expect(workspaceCore).toContain('instance-coordinator')
      expect(workspaceCore).toContain('Orquestador Web')
      expect(workspaceCore).toContain("severity-'+severity")
      expect(workspaceCore).toContain('Análisis de IA pendiente')
      expect(workspaceCore).toContain('panel-close')
      expect(workspaceCore).toContain('panelAction')
      expect(workspaceCore).toContain('Se conservarán el perfil, las credenciales y su registro como worker')
      expect(workspaceCore).toContain('Detenida · configuración conservada')
      expect(workspaceCore).toContain('Sesión no verificada')
      expect(workspaceCore).toContain('Requiere iniciar sesión')
      expect(workspaceCore).toContain('Direct Chat disponible; autenticación no verificada')
      expect(html).toContain('Logs del orquestador')
      expect(workspaceCore).toContain('Asignar revisión a IDEs seleccionadas')
      expect(html).toContain('data-orchestrator-launch-operations')
      expect(html).toContain('data-orchestrator-launch-events')
      expect(html).not.toContain('id="workspace-alerts"')
    }
    const launchScript = await fetch(`${url}/launchDialog.js`)
    expect(launchScript.status).toBe(200)
    const launchDialog = await launchScript.text()
    expect(launchDialog).toContain('window.createLaunchDialog')
    expect(launchDialog).toContain('requiere modo Web')
    expect(launchDialog).toContain('Registrar las cuentas seleccionadas como agentes disponibles para tareas')
    expect(launchDialog).toContain('Preparar y verificar SuperAssistant en las cuentas seleccionadas')
    expect(launchDialog).toContain('inicia un Relay orquestador Web con esa cuenta como sesión autenticada')
    expect(launchDialog).toContain('Equipo de trabajo web (Relay)')
    expect(launchDialog).toContain('Una Master de ChatGPT o Claude puede aportar su sesión a un Relay orquestador')
    expect(launchDialog).toContain('Abrir cuentas y registrarlas')
    expect(launchDialog).toContain('Una ventana Relay solo se considera lista después de completar la preparación y verificación de SuperAssistant')
    expect(launchDialog).toContain('Orquestador API — modelo de proveedor, sin ventana propia')
    expect(launchDialog).toContain('Orquestador Web — Relay con SuperAssistant')
    expect(launchDialog).toContain('Cantidad de agentes de trabajo')
    expect(launchDialog).toContain('Sesión de cada agente de trabajo')
    expect(launchDialog).toContain('Sesión del orquestador Relay')
    expect(launchDialog).toContain('Ventanas candidatas a orquestador')
    expect(launchDialog).toContain('Un orquestador Web coordinará cada tarea')
    expect(launchDialog).toContain('Modo agente — equipo de trabajo coordinado')
    expect(launchDialog).toContain('Modo manual — conversación sin asignación de tareas')
    expect(launchDialog).toContain('Resumen antes de iniciar')
    expect(launchDialog).toContain('Una ventana Relay solo se considera lista después de completar la preparación')
    expect(launchDialog).toContain('Copiar perfil Chrome (sesiones web, incluido Google)')
    expect(launchDialog).toContain(
      'Autorizo copiar cookies, almacenamiento y preferencias de todos los sitios del perfil Chrome seleccionado',
    )
    expect(launchDialog).toContain('launchCoordinator')
    expect(launchDialog).not.toContain('La primera instancia será el orquestador Web')
    expect(launchDialog).not.toContain('Solo workers — envío directo')

    const relayLaunch = await fetch(`${url}/api/launch`, {
      method: 'POST',
      headers: { Origin: url, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        target: 'relay',
        platformId: 'chatgpt',
        purpose: 'agent',
        count: 2,
        instances: [
          { sessionMode: 'clean' },
          { sessionMode: 'authenticated', masterSessionSourceId: 'account-two' },
        ],
      }),
    })
    expect(relayLaunch.status).toBe(200)
    expect(await relayLaunch.json()).toEqual({ ok: true })

    const chromeProfileLaunch = await fetch(`${url}/api/launch`, {
      method: 'POST',
      headers: { Origin: url, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        target: 'relay',
        platformId: 'chatx',
        purpose: 'user',
        count: 1,
        allowChromeProfileCopy: true,
        instances: [{ sessionMode: 'chrome-profile', chromeProfileDirectory: 'Profile 2' }],
      }),
    })
    expect(chromeProfileLaunch.status).toBe(200)
    expect(await chromeProfileLaunch.json()).toEqual({ ok: true })

    const masterLaunch = await fetch(`${url}/api/launch`, {
      method: 'POST',
      headers: { Origin: url, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        target: 'master',
        platformId: 'master',
        masterSessionSourceIds: ['account-one', 'account-two'],
        registerAsWorkspaceWorker: true,
      }),
    })
    expect(masterLaunch.status).toBe(200)
    expect(await masterLaunch.json()).toEqual({ ok: true })

    const masterWithoutWorkerRegistration = await fetch(`${url}/api/launch`, {
      method: 'POST',
      headers: { Origin: url, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        target: 'master',
        platformId: 'master',
        masterSessionSourceIds: ['account-one'],
        registerAsWorkspaceWorker: false,
      }),
    })
    expect(masterWithoutWorkerRegistration.status).toBe(200)
    expect(await masterWithoutWorkerRegistration.json()).toEqual({ ok: true })

    const profileMasterLaunch = await fetch(`${url}/api/launch`, {
      method: 'POST',
      headers: { Origin: url, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        target: 'profile-master',
        platformId: 'google-profile-master',
      }),
    })
    expect(profileMasterLaunch.status).toBe(200)
    expect(await profileMasterLaunch.json()).toEqual({ ok: true })

    const legacyLaunch = await fetch(`${url}/api/launch`, {
      method: 'POST',
      headers: { Origin: url, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        platformId: 'gemini',
        count: 2,
        purpose: 'agent',
        sessionMode: 'clean',
      }),
    })
    expect(legacyLaunch.status).toBe(200)
    expect(await legacyLaunch.json()).toEqual({ ok: true })

    const workerOnlyLaunch = await fetch(`${url}/api/launch`, {
      method: 'POST',
      headers: { Origin: url, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        target: 'relay',
        platformId: 'chatgpt',
        purpose: 'agent',
        launchCoordinator: false,
        count: 1,
        instances: [{ sessionMode: 'clean' }],
      }),
    })
    expect(workerOnlyLaunch.status).toBe(200)
    expect(await workerOnlyLaunch.json()).toEqual({ ok: true })

    const apiCoordinatorLaunch = await fetch(`${url}/api/launch`, {
      method: 'POST',
      headers: { Origin: url, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        target: 'relay',
        platformId: 'chatgpt',
        purpose: 'agent',
        coordinateTasks: true,
        orchestratorBrain: 'api',
        launchCoordinator: false,
        count: 1,
        instances: [{ sessionMode: 'clean' }],
      }),
    })
    expect(apiCoordinatorLaunch.status).toBe(200)
    expect(await apiCoordinatorLaunch.json()).toEqual({ ok: true })
    expect(launches).toEqual([
      {
        target: 'relay',
        platformId: 'chatgpt',
        purpose: 'agent',
        count: 2,
        instances: [
          { sessionMode: 'clean' },
          { sessionMode: 'authenticated', masterSessionSourceId: 'account-two' },
        ],
      },
      {
        target: 'relay',
        platformId: 'chatx',
        purpose: 'user',
        count: 1,
        allowChromeProfileCopy: true,
        instances: [{ sessionMode: 'chrome-profile', chromeProfileDirectory: 'Profile 2' }],
      },
      {
        target: 'master',
        platformId: 'master',
        masterSessionSourceIds: ['account-one', 'account-two'],
        registerAsWorkspaceWorker: true,
      },
      {
        target: 'master',
        platformId: 'master',
        masterSessionSourceIds: ['account-one'],
        registerAsWorkspaceWorker: false,
      },
      {
        target: 'profile-master',
        platformId: 'google-profile-master',
      },
      {
        platformId: 'gemini',
        count: 2,
        purpose: 'agent',
        sessionMode: 'clean',
      },
      {
        target: 'relay',
        platformId: 'chatgpt',
        purpose: 'agent',
        launchCoordinator: false,
        count: 1,
        instances: [{ sessionMode: 'clean' }],
      },
      {
        target: 'relay',
        platformId: 'chatgpt',
        purpose: 'agent',
        coordinateTasks: true,
        orchestratorBrain: 'api',
        launchCoordinator: false,
        count: 1,
        instances: [{ sessionMode: 'clean' }],
      },
    ])

    const malformed = await fetch(`${url}/api/launch`, {
      method: 'POST',
      headers: { Origin: url, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        target: 'relay',
        platformId: 'chatgpt',
        instances: [{ sessionMode: 'unknown' }],
      }),
    })
    expect(malformed.status).toBe(400)

    const malformedCoordinator = await fetch(`${url}/api/launch`, {
      method: 'POST',
      headers: { Origin: url, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        target: 'relay',
        platformId: 'chatgpt',
        purpose: 'agent',
        launchCoordinator: 'false',
      }),
    })
    expect(malformedCoordinator.status).toBe(400)

    const malformedMemoryOverride = await fetch(`${url}/api/launch`, {
      method: 'POST',
      headers: { Origin: url, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        target: 'relay',
        platformId: 'chatgpt',
        allowLowMemoryLaunch: 'true',
      }),
    })
    expect(malformedMemoryOverride.status).toBe(400)

    const confirmedMemoryOverride = await fetch(`${url}/api/launch`, {
      method: 'POST',
      headers: { Origin: url, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        target: 'relay',
        platformId: 'chatgpt',
        allowLowMemoryLaunch: true,
      }),
    })
    expect(confirmedMemoryOverride.status).toBe(200)
    expect(launches.at(-1)).toMatchObject({ allowLowMemoryLaunch: true })

    const malformedCoordinatorCount = await fetch(`${url}/api/launch`, {
      method: 'POST',
      headers: { Origin: url, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        target: 'relay',
        platformId: 'chatgpt',
        purpose: 'agent',
        coordinatorCount: 20,
      }),
    })
    expect(malformedCoordinatorCount.status).toBe(400)

    const malformedBrain = await fetch(`${url}/api/launch`, {
      method: 'POST',
      headers: { Origin: url, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        target: 'relay',
        platformId: 'chatgpt',
        purpose: 'agent',
        orchestratorBrain: 'mcp',
      }),
    })
    expect(malformedBrain.status).toBe(400)

    const malformedMasterWorkerRegistration = await fetch(`${url}/api/launch`, {
      method: 'POST',
      headers: { Origin: url, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        target: 'master',
        platformId: 'master',
        masterSessionSourceIds: ['account-one'],
        registerAsWorkspaceWorker: 'enabled',
      }),
    })
    expect(malformedMasterWorkerRegistration.status).toBe(400)
  })
})
