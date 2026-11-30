import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import puppeteer, { type Browser, type Page } from 'puppeteer-core'

let browser: Browser
let page: Page
const source = readFileSync(new URL('./launchDialog.js', import.meta.url), 'utf8')
const workspaceCoreSource = readFileSync(new URL('./workspaceCore.js', import.meta.url), 'utf8')
beforeAll(async () => {
  const executablePath = [
    process.env.CHROME_PATH,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    join(process.env.LOCALAPPDATA || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
  ].find(path => path && existsSync(path))
  if (!executablePath) throw new Error('Chrome executable unavailable')
  browser = await puppeteer.launch({ executablePath, headless: true,
    args: ['--disable-background-networking', '--disable-component-update', '--disable-sync', '--no-first-run'],
  })
}, 30000)
afterAll(async () => { await browser?.close() })
beforeEach(async () => {
  page = await browser.newPage()
  await page.setRequestInterception(true)
  page.on('request', request => {
    void request.respond({ status: 200, contentType: 'text/html', body: '<!doctype html><html><body></body></html>' })
  })
  await page.goto('http://127.0.0.1:39999/test')
  await page.evaluate(() => {
    localStorage.clear()
    const state = {
      operations: [] as any[],
      posts: [] as any[],
      reconciliations: [] as any[],
      mcpLoads: 0,
      agents: [] as any[],
      failHistory: false,
      failLaunchResponseAfterAccept: false,
      memory: null as any,
      mcpExecutionMode: 'web',
      arenaMasterActive: false,
      useAiMasterActive: false,
      completeMasterOnLaunch: false,
      statusRequests: 0,
      localInstances: [{
        id: 'local-antigravity-1',
        platformId: 'antigravity',
        platformName: 'Antigravity',
        status: 'ready',
        pid: 1234,
      }],
    }
    ;(window as any).__launchTest = state
    ;(window as any).loadWorkspaceMcpConnections = () => { state.mcpLoads++ }
    Object.defineProperty(window, 'fetch', {
      configurable: true,
      value: async (input: URL | RequestInfo, init?: RequestInit) => {
      const url = String(input)
    if (url === '/api/master-sessions') return new Response(JSON.stringify({
      masterSessions: [{
        id: 'astra-gpt', name: 'Astra GPT', platformId: 'chatx',
        debugPort: 9400, workspaceWorker: false, statusPending: true,
      }, {
        id: 'another-master', name: 'Another Master', platformId: 'chatgpt',
        debugPort: 9401, workspaceWorker: false, statusPending: true,
      }, {
        id: 'geral83-arena', name: 'Geral83-Arena', platformId: 'arena',
        debugPort: 9432, workspaceWorker: false, statusPending: true,
      }, {
        id: 'useai-master', name: 'Use AI Personal', platformId: 'useai',
        debugPort: 9433, workspaceWorker: false, statusPending: true,
      }],
    }), { status: 200 })
    if (url === '/api/status') {
      state.statusRequests++
      return new Response(JSON.stringify({
        agents: state.agents,
        mcpExecutionMode: state.mcpExecutionMode,
        platforms: [
          { id: 'chatgpt', name: 'ChatGPT' },
          {
            id: 'chatx',
            name: 'ChatX',
            description: 'ChatX web chat; choose an available model in ChatX. Gemini 3.8 Flash may require registration',
          },
        ],
        masterSessions: [{
          id: 'astra-gpt', name: 'Astra GPT', platformId: 'chatx',
          debugPort: 9400, active: false, authenticated: false,
        }, {
          id: 'another-master', name: 'Another Master', platformId: 'chatgpt',
          debugPort: 9401, active: false, authenticated: false,
        }, {
          id: 'geral83-arena', name: 'Geral83-Arena', platformId: 'arena',
          debugPort: 9432, active: state.arenaMasterActive, authenticated: false,
          canConverse: true, authenticationState: 'unverified',
        }, {
          id: 'useai-master', name: 'Use AI Personal', platformId: 'useai',
          debugPort: 9433, active: state.useAiMasterActive, authenticated: false,
          canConverse: true, authenticationState: 'unverified',
        }], chromeProfiles: [{ id: 'Profile 2', name: 'Elias Google' }],
        apiOrchestratorModels: [
          { id: 'gemini-3.8-flash', label: 'Gemini 3.8 Flash' },
          { id: 'gemini-2.5-flash', label: 'Gemini 2.5 Flash' },
          { id: 'gemini-2.5-flash-lite', label: 'Gemini 2.5 Flash-Lite' },
        ],
        apiOrchestratorModel: 'gemini-3.8-flash',
        memory: state.memory,
        localInstances: state.localInstances,
        localPlatforms: [{
          id: 'antigravity', name: 'Antigravity', description: 'Google Antigravity',
          installed: true, launchMethod: 'spawn',
        }],
      }), { status: 200 })
    }
      if (url === '/api/launch-operations') {
        if (state.failHistory) throw new Error('simulated connection loss')
        return new Response(JSON.stringify({ operations: state.operations }), { status: 200 })
      }
      if (url === '/api/launch-operations/reconcile') {
        const body = JSON.parse(String(init?.body))
        state.reconciliations.push(body)
        state.operations = state.operations.map((operation: any) =>
          operation.id === body.operationId
            ? { ...operation, status: 'reconciled', error: 'Inspected and reconciled.' }
            : operation,
        )
        return new Response(JSON.stringify({
          operation: state.operations.find((operation: any) => operation.id === body.operationId),
        }), { status: 200 })
      }
      if (url === '/api/launch?async=1') {
        const body = JSON.parse(String(init?.body))
        state.posts.push(body)
        const completesMasterLaunch = body.target === 'master' && state.completeMasterOnLaunch
        if (completesMasterLaunch) state.useAiMasterActive = true
        const operation = {
          id: body.requestId,
          status: body.target === 'local' || completesMasterLaunch ? 'succeeded' : 'running',
          createdAt: Date.now(),
          target: body.target,
          platformId: body.platformId,
        }
        state.operations = [operation]
        if (body.target === 'local') {
          state.localInstances.push({
            id: 'local-antigravity-new',
            platformId: 'antigravity',
            platformName: 'Antigravity',
            status: 'ready',
            pid: 6789,
          })
        }
        if (state.failLaunchResponseAfterAccept) {
          state.failLaunchResponseAfterAccept = false
          throw new Error('signal timed out')
        }
        return new Response(JSON.stringify({ operation }), { status: 202 })
      }
      if (url === '/api/workspace/local-conversations?platform=antigravity') {
        return new Response(JSON.stringify({
          platformId: 'antigravity',
          conversations: [{ id: 'chat-123', title: 'Conversación del proyecto', isActive: false }],
        }), { status: 200 })
      }
      if (url === '/api/workspace/local-conversation/open') {
        const body = JSON.parse(String(init?.body))
        return new Response(JSON.stringify({ conversationId: body.conversationId, model: 'Gemini 3.8' }), { status: 200 })
      }
      throw new Error('Unexpected test request: ' + url)
      },
    })
  })
  await page.addScriptTag({ content: source })
})
afterEach(async () => { await page?.close() })
async function open() { await page.evaluate(() => (window as any).createLaunchDialog()) }
async function text() { return page.$eval('#launch-modal', node => node.textContent || '') }
async function disabled() { return page.$eval('#launch-submit', node => (node as HTMLButtonElement).disabled) }

describe('recoverable launch dialog', () => {
  test('shows and enables Master Sessions while the full workspace status is still loading', async () => {
    await page.evaluate(() => {
      const originalFetch = window.fetch.bind(window)
      ;(window as any).__releaseWorkspaceStatus = undefined
      window.fetch = ((input: URL | RequestInfo, init?: RequestInit) => {
        if (String(input) !== '/api/status') return originalFetch(input, init)
        return new Promise<Response>(resolve => {
          ;(window as any).__releaseWorkspaceStatus = () => {
            void originalFetch(input, init).then(resolve)
          }
        })
      }) as typeof window.fetch
    })

    await open()
    await page.select('#launch-target', 'master')
    await page.waitForSelector('#launch-masters input[value="astra-gpt"]')
    expect(await page.$eval('#launch-masters', node => node.textContent))
      .toContain('comprobando estado…')

    await page.click('#launch-masters input[value="astra-gpt"]')
    await page.waitForFunction(() => !(document.querySelector('#launch-submit') as HTMLButtonElement).disabled)
    await page.click('#launch-submit')
    await page.waitForFunction(() => (window as any).__launchTest.posts.length === 1)
    expect(await page.evaluate(() => (window as any).__launchTest.posts[0])).toMatchObject({
      target: 'master',
      masterSessionSourceIds: ['astra-gpt'],
    })
    await page.evaluate(() => (window as any).__releaseWorkspaceStatus?.())
  })

  test('does not present Arena Direct Chat availability as verified account authentication', async () => {
    await page.evaluate(() => { (window as any).__launchTest.arenaMasterActive = true })
    await open()
    await page.select('#launch-target', 'master')
    await page.waitForFunction(() =>
      document.querySelector('#launch-masters')?.textContent?.includes('Geral83-Arena'),
    )
    const masterList = await page.$eval('#launch-masters', node => node.textContent || '')
    expect(masterList).toContain('Direct Chat disponible; autenticación no verificada')
    expect(masterList).not.toContain('Geral83-Arena · arena · :9432 · autenticada')
  })

  test('lists and launches a ready Use AI Master without claiming authentication', async () => {
    await page.evaluate(() => { (window as any).__launchTest.useAiMasterActive = true })
    await open()
    await page.select('#launch-target', 'master')
    await page.waitForFunction(() =>
      document.querySelector('#launch-masters')?.textContent?.includes('Use AI composer disponible'),
    )
    const masterList = await page.$eval('#launch-masters', node => node.textContent || '')
    expect(masterList).toContain('Use AI Personal · useai · :9433 · Use AI composer disponible; autenticación no verificada')
    expect(masterList).not.toContain('Use AI Personal · useai · :9433 · autenticada')

    await page.click('#launch-masters input[value="useai-master"]')
    await page.waitForFunction(() => !(document.querySelector('#launch-submit') as HTMLButtonElement).disabled)
    await page.click('#launch-submit')
    await page.waitForFunction(() => (window as any).__launchTest.posts.length === 1)
    expect(await page.evaluate(() => (window as any).__launchTest.posts[0])).toMatchObject({
      target: 'master',
      masterSessionSourceIds: ['useai-master'],
    })
  })

  test('refreshes the Use AI source status after a Master launch completes', async () => {
    await page.evaluate(() => { (window as any).__launchTest.completeMasterOnLaunch = true })
    await open()
    await page.select('#launch-target', 'master')
    await page.waitForFunction(() =>
      document.querySelector('#launch-masters input[value="useai-master"]') &&
      document.querySelector('#launch-masters')?.textContent?.includes('se abrirá al lanzar'),
    )
    const statusRequestsBeforeLaunch = await page.evaluate(() =>
      (window as any).__launchTest.statusRequests as number,
    )

    await page.click('#launch-masters input[value="useai-master"]')
    await page.click('#launch-submit')
    await page.waitForFunction(() =>
      document.querySelector('#launch-masters')?.textContent
        ?.includes('Use AI composer disponible; autenticación no verificada'),
    )

    const result = await page.evaluate(() => ({
      masterText: document.querySelector('#launch-masters input[value="useai-master"]')
        ?.closest('label')?.textContent?.trim() || '',
      statusRequests: (window as any).__launchTest.statusRequests as number,
      launchCount: (window as any).__launchTest.posts.length as number,
    }))
    expect(result.masterText).toContain('Use AI composer disponible; autenticación no verificada')
    expect(result.masterText).not.toContain('se abrirá al lanzar')
    expect(result.statusRequests).toBeGreaterThan(statusRequestsBeforeLaunch)
    expect(result.launchCount).toBe(1)
  })

  test('opens the persistent browser Profile Master independently from provider Master Sessions', async () => {
    await open()
    await page.waitForFunction(() =>
      document.querySelector('#launch-mode-choices [data-launch-target="profile-master"]'),
    )
    await page.click('[data-launch-target="profile-master"]')
    await page.waitForFunction(() =>
      !(document.querySelector('#launch-browser-profile-master-settings') as HTMLElement).hidden &&
      !(document.querySelector('#launch-submit') as HTMLButtonElement).disabled,
    )
    expect(await page.$eval('#launch-browser-profile-master-settings', node =>
      node.textContent?.includes('Inicia sesión manualmente en Google') &&
      node.textContent?.includes('Copiar perfil Chrome'),
    )).toBe(true)

    await page.click('#launch-submit')
    await page.waitForFunction(() => (window as any).__launchTest.posts.length === 1)
    expect(await page.evaluate(() => (window as any).__launchTest.posts[0])).toMatchObject({
      target: 'profile-master',
      platformId: 'google-profile-master',
    })
  })

  test('adapt mode shows MCP connections and cannot submit a launch', async () => {
    await open()
    await page.waitForFunction(() =>
      document.querySelector('#launch-mode-choices [data-launch-target="adapt"]'),
    )
    await page.click('[data-launch-target="adapt"]')
    await page.waitForFunction(() =>
      !(document.querySelector('#launch-adapt-settings') as HTMLElement).hidden &&
      (window as any).__launchTest.mcpLoads === 1,
    )
    expect(await page.$eval('.mcp-tools-details summary', node => node.textContent))
      .toContain('adaptador MCP IDE')
    expect(await page.$eval('#launch-adapt-settings', node => node.textContent))
      .toContain('ejecuta sus acciones contra este endpoint MCP')

    const state = await page.evaluate(() => {
      const submit = document.querySelector<HTMLButtonElement>('#launch-submit')!
      submit.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      return {
        title: document.querySelector('#launch-title')?.textContent,
        adaptVisible: !(document.querySelector('#launch-adapt-settings') as HTMLElement).hidden,
        relayHidden: (document.querySelector('#launch-relay-settings') as HTMLElement).hidden,
        launchHidden: submit.hidden,
        launches: (window as any).__launchTest.posts.length,
      }
    })
    expect(state).toEqual({
      title: 'Gestionar instancias y conexiones existentes',
      adaptVisible: true,
      relayHidden: true,
      launchHidden: true,
      launches: 0,
    })
  })

  test('distinguishes access from presence and edits an active grant without relinking', async () => {
    await open()
    await page.waitForFunction(() =>
      document.querySelector('#launch-mode-choices [data-launch-target="adapt"]'),
    )
    await page.click('[data-launch-target="adapt"]')
    await page.waitForFunction(() =>
      !(document.querySelector('#launch-adapt-settings') as HTMLElement).hidden,
    )
    await page.addScriptTag({ content: workspaceCoreSource })
    await page.evaluate(() => {
      ;(window as any).renderWorkspaceMcpAccessRecords([{
        participantId: 'vscode-copilot',
        provider: 'vscode-copilot',
        displayName: 'Copilot in VS Code',
        capabilities: ['workspace.read'],
        createdAt: Date.now() - 60_000,
        lastSeenAt: Date.now() - 60_000,
      }], [{
        id: 'vscode-copilot',
        origin: 'mcp-self-registered',
        status: 'offline',
        lastSeenAt: Date.now() - 61_000,
      }])
    })

    let text = await page.$eval('#workspace-mcp-access-list', node => node.textContent)
    expect(text).toContain('permiso: vigente')
    expect(text).toContain('presencia: desconectado')
    expect(text).toContain('última validación:')
    expect(text).not.toContain('autorizado · permisos:')

    await page.evaluate(() => {
      ;(window as any).renderWorkspaceMcpAccessRecords([{
        participantId: 'vscode-copilot',
        provider: 'vscode-copilot',
        displayName: 'Copilot in VS Code',
        capabilities: ['workspace.read'],
        createdAt: Date.now() - 60_000,
      }], [])
    })
    text = await page.$eval('#workspace-mcp-access-list', node => node.textContent)
    expect(text).toContain('permiso: vigente')
    expect(text).toContain('presencia: sin presencia registrada en este proceso')

    await page.evaluate(() => {
      ;(window as any).__permissionsUpdate = null
      Object.defineProperty(window, 'fetch', {
        configurable: true,
        value: async (input: URL | RequestInfo, init?: RequestInit) => {
          if (String(input) === '/api/workspace/mcp-access/update') {
            const body = JSON.parse(String(init?.body))
            ;(window as any).__permissionsUpdate = body
            return new Response(JSON.stringify({ access: { ...body } }), { status: 200 })
          }
          if (String(input) === '/api/workspace/mcp-connections') return new Response(JSON.stringify({
            endpoint: 'http://127.0.0.1:3006/mcp',
            reachable: true,
            owner: 'this-process',
            transportConnections: 0,
            participants: [{
              id: 'vscode-copilot',
              provider: 'vscode-copilot',
              displayName: 'Copilot in VS Code',
              origin: 'mcp-self-registered',
              status: 'online',
              lastSeenAt: Date.now(),
              capabilities: ['workspace.read', 'instances.interact'],
            }],
            accessRecords: [{
              participantId: 'vscode-copilot',
              provider: 'vscode-copilot',
              displayName: 'Copilot in VS Code',
              capabilities: ['workspace.read', 'instances.interact'],
              lastSeenAt: Date.now(),
            }],
            toolNames: [],
            safeMode: { enabled: false },
          }), { status: 200 })
          throw new Error('Unexpected request: ' + String(input))
        },
      })
      ;(window as any).renderWorkspaceMcpAccessRecords([{
        participantId: 'vscode-copilot',
        provider: 'vscode-copilot',
        displayName: 'Copilot in VS Code',
        capabilities: ['workspace.read'],
        createdAt: Date.now(),
      }], [])
    })
    await page.click('#workspace-mcp-access-list button')
    await page.$eval(
      '#workspace-mcp-access-list input[value="instances.interact"]',
      node => { (node as HTMLInputElement).checked = true },
    )
    await page.click('#workspace-mcp-access-list .mcp-access-editor button')
    await page.waitForFunction(() => (window as any).__permissionsUpdate !== null)
    expect(await page.evaluate(() => (window as any).__permissionsUpdate))
      .toEqual({
        participantId: 'vscode-copilot',
        capabilities: ['workspace.read', 'instances.interact'],
      })
    expect(await page.$eval('#workspace-mcp-access-list', node => node.textContent))
      .toContain('Enviar mensajes a instancias web')
  })

  test('adapts a detected VS Code through the native extension instead of making an invitation', async () => {
    await open()
    await page.waitForFunction(() =>
      document.querySelector('#launch-mode-choices [data-launch-target="adapt"]'),
    )
    await page.click('[data-launch-target="adapt"]')
    await page.waitForFunction(() =>
      !(document.querySelector('#launch-adapt-settings') as HTMLElement).hidden,
    )
    await page.addScriptTag({ content: workspaceCoreSource })
    await page.evaluate(() => {
      ;(window as any).__adaptRequest = null
      ;(window as any).__safeModeRequest = null
      let safeModeEnabled = false
      let adaptationCompleted = false
      Object.defineProperty(window, 'fetch', {
        configurable: true,
        value: async (input: URL | RequestInfo, init?: RequestInit) => {
          const url = String(input)
          if (url === '/api/workspace/mcp-connections') return new Response(JSON.stringify({
            endpoint: 'http://127.0.0.1:3006/mcp',
            reachable: true,
            transportConnections: 0,
            owner: 'this-process',
            participants: adaptationCompleted ? [{
              id: 'vscode-copilot',
              provider: 'vscode-copilot',
              displayName: 'Copilot in VS Code',
              origin: 'mcp-self-registered',
              status: 'online',
              lastSeenAt: Date.now(),
              capabilities: ['workspace.read'],
            }] : [],
            accessRecords: adaptationCompleted ? [{
              participantId: 'vscode-copilot',
              provider: 'vscode-copilot',
              displayName: 'Copilot in VS Code',
              capabilities: ['workspace.read'],
              lastSeenAt: Date.now(),
              expiresAt: Date.now() + 60_000,
            }] : [],
            toolNames: ['workspace_join'],
            clientIdentityNote: 'No verified client identity.',
            safeMode: { enabled: safeModeEnabled },
          }), { status: 200 })
          if (url === '/api/workspace/mcp-safe-mode') {
            const body = JSON.parse(String(init?.body)) as { enabled: boolean }
            ;(window as any).__safeModeRequest = body
            safeModeEnabled = body.enabled
            return new Response(JSON.stringify({ enabled: safeModeEnabled }), { status: 200 })
          }
          if (url === '/api/workspace/mcp-conversations') return new Response(JSON.stringify({
            instances: [{
              id: 'local-vscode-1',
              name: 'VS Code',
              platformId: 'vscode',
              attached: true,
              conversationAccess: 'discovery-only',
            }],
            conversations: [],
          }), { status: 200 })
          if (url === '/api/workspace/vscode-adapt') {
            const body = JSON.parse(String(init?.body))
            ;(window as any).__adaptRequest = body
            adaptationCompleted = true
            return new Response(JSON.stringify({
              extensionId: 'openmcp.openmcp-workspace-join',
              alreadyInstalled: false,
              installedVersion: null,
              targetVersion: '0.1.10',
              verifiedInstalledVersion: '0.1.10',
              activationWindowRequested: true,
              mode: body.mode,
            }), { status: 200 })
          }
          throw new Error('Unexpected request: ' + url)
        },
      })
    })
    await page.evaluate(() => (window as any).loadWorkspaceMcpConnections())
    await page.waitForFunction(() =>
      document.querySelector('#workspace-mcp-client-status')?.textContent?.includes('0 sesión(es) abierta(s) ahora'),
    )
    expect(await page.$eval('#workspace-mcp-client-status', node => node.textContent))
      .toContain('Transporte MCP Streamable HTTP/SSE')
    expect(await page.$eval('#workspace-mcp-client-status', node => node.textContent))
      .toContain('ninguna verifica qué persona o proceso controla el cliente')
    expect(await page.evaluate(() =>
      document.querySelector('#workspace-mcp-local-instances')?.closest('.mcp-conversation-link') === null,
    )).toBe(true)
    expect(await page.$eval('#workspace-mcp-safe-mode', node => (node as HTMLInputElement).checked))
      .toBe(false)
    await page.evaluate(() => (window as any).setWorkspaceMcpSafeMode(true))
    expect(await page.$eval('#workspace-mcp-safe-mode-status', node => node.textContent))
      .toContain('Sentinel Gemini')
    expect(await page.evaluate(() => (window as any).__safeModeRequest))
      .toEqual({ enabled: true })
    await page.waitForSelector('#workspace-mcp-local-instances button')
    expect(await page.$eval('#workspace-mcp-local-instances button', node => node.textContent))
      .toBe('Instalar extensión en VS Code')
    expect(await page.$eval(
      '#workspace-mcp-local-instances select[aria-label="Duración de adaptación"]',
      node => (node as HTMLSelectElement).value,
    )).toBe('permanent')
    expect(await page.$$eval(
      '#workspace-mcp-local-instances select[aria-label="Duración de adaptación"] option',
      nodes => nodes.map(node => (node as HTMLOptionElement).value),
    )).toEqual(['temporary', 'permanent'])
    await page.select('#workspace-mcp-local-instances select[aria-label="Duración de adaptación"]', 'temporary')
    await page.evaluate(() => {
      const button = document.querySelector('#workspace-mcp-local-instances button')
      if (!button) throw new Error('The detected VS Code adaptation button was not rendered.')
      const rect = button.getBoundingClientRect()
      const notice = document.createElement('div')
      notice.className = 'workspace-mcp-join-notices'
      Object.assign(notice.style, {
        position: 'fixed',
        zIndex: '10000',
        left: `${rect.left}px`,
        top: `${rect.top}px`,
        width: `${rect.width}px`,
        height: `${rect.height}px`,
      })
      document.body.append(notice)
      const modal = document.querySelector<HTMLElement>('#launch-modal')
      if (!modal || Number(getComputedStyle(modal).zIndex) <= Number(getComputedStyle(notice).zIndex)) {
        throw new Error('The adaptation dialog must be above the Workspace request notices.')
      }
      const topElement = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2)
      if (topElement !== button) {
        throw new Error(`The adaptation button is covered by ${topElement?.outerHTML || 'no element'}.`)
      }
    })
    await page.click('#workspace-mcp-local-instances button')
    await page.waitForFunction(() => (window as any).__adaptRequest !== null)
    await page.waitForFunction(() =>
      document.querySelector('#workspace-mcp-local-instances')?.textContent?.includes('Se solicitó abrir una ventana nueva'),
    )
    expect(await page.evaluate(() => (window as any).__adaptRequest))
      .toEqual({ instanceId: 'local-vscode-1', mode: 'temporary' })
    expect(await page.$eval('#workspace-mcp-local-instances', node => node.textContent))
      .toContain('Extensión OpenMCP Workspace Join instalada.')
    expect(await page.$eval('#workspace-mcp-local-instances', node => node.textContent))
      .toContain('Versión previa: no detectada; versión objetivo: 0.1.10; versión verificada en el perfil predeterminado del CLI: 0.1.10.')
    expect(await page.$eval('#workspace-mcp-local-instances', node => node.textContent))
      .toContain('La versión cargada en memoria se confirma en la respuesta de la extensión')
    expect(await page.$eval('#workspace-mcp-local-instances', node => node.textContent))
      .toContain('El CLI confirmó la instalación o actualización')
    expect(await page.$eval('#workspace-mcp-local-instances button', node => node.textContent))
      .toBe('Ventana nueva solicitada')
    expect(await page.$eval('#workspace-mcp-local-instances button', node =>
      (node as HTMLButtonElement).classList.contains('mcp-adaptation-complete'),
    )).toBe(true)
    expect(await page.$eval('#workspace-mcp-local-instances', node => node.textContent))
      .not.toContain('La conexión aún no está activa')
    expect(await page.$eval('#workspace-mcp-local-instances', node => node.textContent))
      .toContain('Se solicitó abrir una ventana nueva de VS Code')
    expect(await page.$eval('#workspace-mcp-access-list', node => node.textContent))
      .toContain('presencia: conectado')
    expect(await page.$eval('#workspace-mcp-local-instances', node => node.textContent))
      .toContain('Modo temporal')
    expect(await page.$eval('#workspace-mcp-local-instances', node => node.textContent))
      .toContain('revocará el permiso')
    expect(await page.$eval('#workspace-mcp-invite', node => node.textContent))
      .not.toContain('Invitación manual para')
  })

  test('shows agent-initiated join requests globally and approves only the displayed permissions', async () => {
    await page.addScriptTag({ content: workspaceCoreSource })
    await page.evaluate(() => {
      const state = {
        requests: [{
          id: 'join-request-1',
          participantId: 'vscode-copilot',
          provider: 'vscode-copilot',
          displayName: 'Copilot',
          capabilities: ['workspace.read'],
          createdAt: Date.now(),
          expiresAt: Date.now() + 60_000,
        }],
        approval: null as any,
      }
      ;(window as any).__joinRequestTest = state
      Object.defineProperty(window, 'fetch', {
        configurable: true,
        value: async (input: URL | RequestInfo, init?: RequestInit) => {
          const url = String(input)
          if (url === '/api/workspace/mcp-join-requests' && !init?.method) {
            return new Response(JSON.stringify({ requests: state.requests }), { status: 200 })
          }
          if (url === '/api/workspace/mcp-join-requests/approve') {
            state.approval = JSON.parse(String(init?.body))
            state.requests = []
            return new Response(JSON.stringify({ participantId: 'vscode-copilot' }), { status: 200 })
          }
          throw new Error('Unexpected request: ' + url)
        },
      })
    })

    await page.evaluate(() => (window as any).loadWorkspaceMcpJoinRequests())
    await page.waitForSelector('#workspace-mcp-join-notices:not([hidden])')
    expect(await page.$eval('#workspace-mcp-join-notices', node => node.textContent))
      .toContain('workspace.read')
    expect(await page.$eval('#workspace-mcp-join-notices', node => node.textContent))
      .toContain('Identidad declarada, no verificada')

    await page.click('.workspace-mcp-join-actions button:first-child')
    await page.waitForFunction(() => (window as any).__joinRequestTest.approval !== null)
    expect(await page.evaluate(() => (window as any).__joinRequestTest.approval))
      .toEqual({ requestId: 'join-request-1', capabilities: ['workspace.read'] })
    await page.waitForFunction(() =>
      (document.querySelector('#workspace-mcp-join-notices') as HTMLElement).hidden,
    )
  })

  test('closes a duplicate join request with active access and explains how to reconnect', async () => {
    await page.addScriptTag({ content: workspaceCoreSource })
    await page.evaluate(() => {
      const state = {
        requests: [{
          id: 'duplicate-request',
          participantId: 'vscode-copilot',
          provider: 'vscode-copilot',
          displayName: 'Copilot in VS Code',
          capabilities: ['workspace.read'],
          createdAt: Date.now(),
          expiresAt: Date.now() + 60_000,
        }],
      }
      ;(window as any).__duplicateJoinTest = state
      Object.defineProperty(window, 'fetch', {
        configurable: true,
        value: async (input: URL | RequestInfo, init?: RequestInit) => {
          const url = String(input)
          if (url === '/api/workspace/mcp-join-requests' && !init?.method) {
            return new Response(JSON.stringify({ requests: state.requests }), { status: 200 })
          }
          if (url === '/api/workspace/mcp-join-requests/approve') {
            state.requests = []
            return new Response(JSON.stringify({
              participantId: 'vscode-copilot',
              status: 'already-authorized',
            }), { status: 200 })
          }
          throw new Error('Unexpected request: ' + url)
        },
      })
    })

    await page.evaluate(() => (window as any).loadWorkspaceMcpJoinRequests())
    await page.waitForSelector('#workspace-mcp-join-notices:not([hidden])')
    await page.click('.workspace-mcp-join-actions button:first-child')
    await page.waitForFunction(() =>
      (document.querySelector('#workspace-mcp-join-notices') as HTMLElement).textContent
        ?.includes('Esta solicitud duplicada se cerró'),
    )

    const notice = await page.$eval('#workspace-mcp-join-notices', node => node.textContent)
    expect(notice).toContain('El permiso existente no entrega su token a este cliente')
    expect(notice).toContain('Reconecta el cliente que hizo el pairing')
  })

  test('adapt mode keeps an existing-conversation selector inside the viewport', async () => {
    await page.setViewport({ width: 360, height: 480 })
    await open()
    await page.waitForFunction(() =>
      document.querySelector('#launch-mode-choices [data-launch-target="adapt"]'),
    )
    await page.click('[data-launch-target="adapt"]')
    await page.waitForFunction(() =>
      !(document.querySelector('#launch-adapt-settings') as HTMLElement).hidden,
    )
    await page.addScriptTag({ content: workspaceCoreSource })
    await page.evaluate(() => {
      Object.defineProperty(window, 'fetch', {
        configurable: true,
        value: async (input: URL | RequestInfo) => {
          if (String(input) !== '/api/workspace/mcp-conversations') {
            throw new Error('Unexpected request: ' + String(input))
          }
          return new Response(JSON.stringify({
            instances: [{
              id: 'local-antigravity-1',
              name: 'Antigravity',
              platformId: 'antigravity',
              attached: true,
              conversationAccess: 'verified',
            }],
            conversations: [{
              id: 'conversation-with-a-long-label',
              title: 'Conversación del proyecto · '.repeat(12),
              projectPath: 'C:\\Users\\elias\\Gits\\openMCPWEBLOCK\\'.repeat(12),
              isCurrentProject: true,
            }],
          }), { status: 200 })
        },
      })
    })
    await page.evaluate(() => (window as any).loadWorkspaceMcpConversationOptions())

    const layout = await page.evaluate(() => {
      const panel = document.querySelector<HTMLElement>('.launch-panel')!.getBoundingClientRect()
      const conversation = document.querySelector<HTMLElement>('.mcp-conversation-link')!.getBoundingClientRect()
      const select = document.querySelector<HTMLSelectElement>('#workspace-mcp-link-conversation')!
      const option = select.querySelector<HTMLOptionElement>('option')!
      return {
        panelInsideViewport: panel.left >= 0 && panel.right <= innerWidth &&
          panel.top >= 0 && panel.bottom <= innerHeight,
        conversationInsidePanel: conversation.left >= panel.left && conversation.right <= panel.right,
        selectInsideConversation: select.getBoundingClientRect().right <= conversation.right,
        optionLabelIsBounded: option.textContent!.length <= 72,
        fullLabelIsPreserved: option.title.length > 72,
      }
    })
    expect(layout).toEqual({
      panelInsideViewport: true,
      conversationInsidePanel: true,
      selectInsideConversation: true,
      optionLabelIsBounded: true,
      fullLabelIsPreserved: true,
    })
  })

  test('copies a Chrome profile for a non-ChatGPT web platform with explicit consent', async () => {
    await open()
    await page.waitForFunction(() => document.querySelector('#launch-platform option[value="chatx"]'))
    expect(await page.$eval('#launch-mode-choices', node =>
      node.textContent?.includes('Copiar perfil Chrome') &&
      node.textContent?.includes('Adaptar instancia') &&
      node.textContent?.includes('Perfil Maestro'),
    )).toBe(true)
    await page.click('[data-launch-target="chrome-profile"]')
    expect(await page.$eval('[data-launch-target="chrome-profile"]', node =>
      node.getAttribute('aria-pressed'),
    )).toBe('true')
    await page.select('#launch-platform', 'chatx')
    await page.$eval('#launch-count', node => {
      ;(node as HTMLInputElement).value = '1'
      node.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await page.waitForFunction(() =>
      document.querySelector('#launch-profiles select[aria-label="Perfil local de Chrome de instancia 1"]'),
    )
    await page.select('#launch-profiles select[aria-label="Perfil local de Chrome de instancia 1"]', 'Profile 2')
    expect(await page.$eval('#launch-profile-copy-consent', node => (node as HTMLElement).hidden)).toBe(false)
    await page.click('#launch-profile-copy-approved')
    await page.waitForFunction(() => !(document.querySelector('#launch-submit') as HTMLButtonElement).disabled)
    await page.click('#launch-submit')
    await page.waitForFunction(() => (window as any).__launchTest.posts.length === 1)

    expect(await page.evaluate(() => (window as any).__launchTest.posts[0])).toMatchObject({
      target: 'relay',
      platformId: 'chatx',
      allowChromeProfileCopy: true,
      instances: [{ sessionMode: 'chrome-profile', chromeProfileDirectory: 'Profile 2' }],
    })
  })

  test('coordinator launch dialog keeps its own log window fixed while the form scrolls', async () => {
    await page.evaluate(() => (window as any).createCoordinatorLaunchDialog())
    await page.waitForFunction(() => document.querySelector('#launch-orchestrator-logs'))
    const result = await page.evaluate(async () => {
      const button = document.querySelector<HTMLButtonElement>('#launch-orchestrator-logs')!
      button.click()
      const panel = document.querySelector<HTMLElement>('.launch-panel')!
      const heading = document.querySelector<HTMLElement>('.launch-heading')!
      const popup = document.querySelector<HTMLElement>('#launch-orchestrator-log-popup')!
      const before = popup.getBoundingClientRect()
      panel.style.height = '220px'
      panel.style.maxHeight = '220px'
      panel.scrollTop = 300
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
      const headingTop = heading.getBoundingClientRect().top
      const panelTop = panel.getBoundingClientRect().top
      const after = popup.getBoundingClientRect()
      return {
        visible: !button.hidden,
        expanded: button.getAttribute('aria-expanded'),
        popupBelongsToLaunchWindow: popup.closest('#launch-modal') !== null,
        popupIsFixed: getComputedStyle(popup).position === 'fixed',
        popupStaysVisible: !popup.hidden && after.top === before.top && after.left === before.left,
        popupHasLogLists: !!popup.querySelector('[data-orchestrator-launch-operations]') &&
          !!popup.querySelector('[data-orchestrator-launch-events]'),
        headingStaysAccessible: getComputedStyle(heading).position === 'sticky' && headingTop-panelTop < 4,
        dialogContainsHistoricalRecords: document.querySelector('#launch-modal')!.textContent!.includes('old-chatx-failure'),
      }
    })
    expect(result).toEqual({
      visible: true,
      expanded: 'true',
      popupBelongsToLaunchWindow: true,
      popupIsFixed: true,
      popupStaysVisible: true,
      popupHasLogLists: true,
      headingStaysAccessible: true,
      dialogContainsHistoricalRecords: false,
    })
  })

  test('blocks a duplicate Web coordinator launch and identifies the active pool', async () => {
    await page.evaluate(() => {
      ;(window as any).__launchTest.agents = [{
        agentId: 'web-chatgpt-agent-active',
        role: 'primary',
        platformId: 'chatgpt',
        status: 'ready',
        inWebRelayPool: true,
      }]
    })
    await page.evaluate(() => (window as any).createCoordinatorLaunchDialog())
    await page.waitForFunction(() => document.querySelector('#launch-platform option[value="chatgpt"]'))

    expect(await page.$eval('#launch-existing-web-coordinator', node => (node as HTMLElement).hidden)).toBe(false)
    expect(await page.$eval('#launch-existing-web-coordinator', node => node.textContent))
      .toContain('web-chatgpt-agent-active, chatgpt, estado ready')
    expect(await disabled()).toBe(true)

    await page.select('#launch-coordinator', 'api')
    expect(await page.$eval('#launch-existing-web-coordinator', node => (node as HTMLElement).hidden)).toBe(true)
    expect(await disabled()).toBe(false)
  })

  test('does not treat a ready but unreachable coordinator registry entry as an active pool', async () => {
    await page.evaluate(() => {
      ;(window as any).__launchTest.agents = [{
        agentId: 'web-chatgpt-agent-stale',
        role: 'primary',
        platformId: 'chatgpt',
        status: 'ready',
        cdpAlive: false,
        inWebRelayPool: true,
      }]
    })
    await page.evaluate(() => (window as any).createCoordinatorLaunchDialog())
    await page.waitForFunction(() => document.querySelector('#launch-platform option[value="chatgpt"]'))

    expect(await page.$eval('#launch-existing-web-coordinator', node => (node as HTMLElement).hidden)).toBe(true)
    expect(await disabled()).toBe(false)
  })

  test('places coordinator selection and its mode-specific controls before Relay platform options', async () => {
    await open()
    await page.waitForFunction(() => document.querySelector('#launch-platform option[value="chatgpt"]'))

    const ordering = await page.evaluate(() => {
      const coordinator = document.querySelector('#launch-coordinator-field')!
      const platform = document.querySelector('#launch-platform')!
      const follows = (first: Element, second: Element) =>
        Boolean(first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING)
      return {
        coordinatorBeforePlatform: follows(coordinator, platform),
        apiModelBeforePlatform: follows(document.querySelector('#launch-api-model-field')!, platform),
        webSessionBeforePlatform: follows(document.querySelector('#launch-coordinator-session-section')!, platform),
        localSettingsBeforePlatform: follows(document.querySelector('#launch-local-coordinator-fields')!, platform),
      }
    })
    expect(ordering).toEqual({
      coordinatorBeforePlatform: true,
      apiModelBeforePlatform: true,
      webSessionBeforePlatform: true,
      localSettingsBeforePlatform: true,
    })
    expect(await page.$eval('#launch-api-model-field', node => getComputedStyle(node).display)).not.toBe('none')

    await page.select('#launch-coordinator', 'web')
    expect(await page.$eval('#launch-api-model-field', node => getComputedStyle(node).display)).toBe('none')
    expect(await page.$eval('#launch-coordinator-session-section', node => getComputedStyle(node).display)).not.toBe('none')
    expect(await page.$eval('#launch-local-coordinator-fields', node => getComputedStyle(node).display)).toBe('none')

    await page.select('#launch-coordinator', 'local')
    expect(await page.$eval('#launch-api-model-field', node => getComputedStyle(node).display)).toBe('none')
    expect(await page.$eval('#launch-coordinator-session-section', node => getComputedStyle(node).display)).toBe('none')
    expect(await page.$eval('#launch-local-coordinator-fields', node => getComputedStyle(node).display)).not.toBe('none')
  })

  test('summarizes the API-orchestrated launch and keeps the launch action explicit', async () => {
    await open()
    await page.waitForFunction(() =>
      document.querySelector('#launch-platform option[value="chatgpt"]') &&
      !(document.querySelector('#launch-submit') as HTMLButtonElement).disabled,
    )

    const summary = await page.$eval('#launch-summary', node => node.textContent || '')
    expect(summary).toContain('2 agente(s) de trabajo Relay de ChatGPT')
    expect(summary).toContain('El orquestador API usará Gemini 3.8 Flash, sin abrir una ventana propia.')
    expect(summary).toContain('no se garantiza acceso gratuito')
    expect(summary).toContain('perfil limpio')
    expect(await page.$eval('#launch-submit', node => node.textContent)).toBe(
      'Iniciar agentes de trabajo con orquestador API',
    )
    expect(await disabled()).toBe(false)
  })

  test('summarizes Web coordinator candidates separately from workers and updates counts', async () => {
    await open()
    await page.waitForFunction(() => document.querySelector('#launch-platform option[value="chatgpt"]'))
    await page.select('#launch-coordinator', 'web')
    expect(await page.$eval('#launch-api-model-field', node => getComputedStyle(node).display)).toBe('none')
    expect(await page.$eval('#launch-coordinator-session-section', node => getComputedStyle(node).display))
      .not.toBe('none')

    let summary = await page.$eval('#launch-summary', node => node.textContent || '')
    expect(summary).toContain('1 ventana(s) candidatas a orquestador Web y 1 agente(s) de trabajo de ChatGPT (2 en total).')
    expect(summary).toContain('los candidatos adicionales no ejecutan tareas como agentes de trabajo')
    expect(await page.$eval('#launch-submit', node => node.textContent)).toBe(
      'Iniciar orquestador Web y agentes de trabajo',
    )

    await page.$eval('#launch-count', node => {
      const input = node as HTMLInputElement
      input.value = '3'
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    summary = await page.$eval('#launch-summary', node => node.textContent || '')
    expect(summary).toContain('1 ventana(s) candidatas a orquestador Web y 3 agente(s) de trabajo de ChatGPT (4 en total).')
    await page.click('#launch-submit')
    await page.waitForFunction(() => (window as any).__launchTest.posts.length === 1)
    expect(await page.evaluate(() => (window as any).__launchTest.posts[0])).toMatchObject({
      target: 'relay',
      purpose: 'agent',
      orchestratorBrain: 'web',
      launchCoordinator: true,
      coordinatorCount: 1,
      count: 4,
      instances: [
        { sessionMode: 'clean' },
        { sessionMode: 'clean' },
        { sessionMode: 'clean' },
        { sessionMode: 'clean' },
      ],
    })
  })

  test('allows launching only one Web coordinator and describes direct conversation', async () => {
    await open()
    await page.waitForFunction(() => document.querySelector('#launch-platform option[value="chatgpt"]'))
    await page.select('#launch-coordinator', 'web')
    await page.$eval('#launch-count', node => {
      const input = node as HTMLInputElement
      input.value = '0'
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })

    const summary = await page.$eval('#launch-summary', node => node.textContent || '')
    expect(summary).toContain('1 ventana(s) candidatas a orquestador Web y 0 agente(s) de trabajo')
    expect(summary).toContain('El Pool Workspace conversará directamente con él')
    expect(await disabled()).toBe(false)
    expect(await page.$eval('#launch-submit', node => node.textContent)).toBe('Iniciar solo orquestador Web')

    await page.click('#launch-submit')
    await page.waitForFunction(() => (window as any).__launchTest.posts.length === 1)
    expect(await page.evaluate(() => (window as any).__launchTest.posts[0])).toMatchObject({
      target: 'relay',
      purpose: 'agent',
      orchestratorBrain: 'web',
      launchCoordinator: true,
      coordinatorCount: 1,
      count: 1,
      instances: [{ sessionMode: 'clean' }],
    })
  })

  test('can use an associated Master account for a Web coordinator Relay', async () => {
    await open()
    await page.waitForFunction(() => document.querySelector('#launch-platform option[value="chatgpt"]'))
    await page.select('#launch-coordinator', 'web')
    const sessionMode = '#launch-coordinator-session select[aria-label="Sesión de orquestador web 1"]'
    await page.waitForSelector(sessionMode)
    await page.select(sessionMode, 'authenticated')
    const sourceSelect = '#launch-coordinator-session select[aria-label="Master Session de orquestador web 1"]'
    await page.waitForSelector(sourceSelect)
    await page.select(sourceSelect, 'another-master')
    await page.$eval('#launch-count', node => {
      const input = node as HTMLInputElement
      input.value = '0'
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })

    const sessionHelp = await page.$eval('#launch-session-help', node => node.textContent || '')
    expect(sessionHelp).toContain('La Master administra esa sesión persistente')
    expect(await page.$eval('#launch-submit', node => (node as HTMLButtonElement).disabled)).toBe(false)
    await page.click('#launch-submit')
    await page.waitForFunction(() => (window as any).__launchTest.posts.length === 1)
    expect(await page.evaluate(() => (window as any).__launchTest.posts[0])).toMatchObject({
      orchestratorBrain: 'web',
      launchCoordinator: true,
      instances: [{ sessionMode: 'authenticated', masterSessionSourceId: 'another-master' }],
    })
  })

  test('shows the API model selector only for the API coordinator and names agent mode explicitly', async () => {
    await open()
    await page.waitForFunction(() => document.querySelector('#launch-platform option[value="chatgpt"]'))
    expect(await page.$eval('#launch-api-model-field', node => getComputedStyle(node).display))
      .not.toBe('none')
    expect(await page.$eval('#launch-purpose option[value="agent"]', node => node.textContent))
      .toContain('Modo agente')

    await page.select('#launch-coordinator', 'local')
    expect(await page.$eval('#launch-api-model-field', node => getComputedStyle(node).display)).toBe('none')
    expect(await page.$eval('#launch-local-coordinator-fields', node => getComputedStyle(node).display))
      .not.toBe('none')
  })

  test('opens the dedicated coordinator flow with Web selected and no workers', async () => {
    await page.evaluate(() => (window as any).createCoordinatorLaunchDialog())
    await page.waitForFunction(() =>
      document.querySelector('#launch-platform option[value="chatgpt"]') &&
      !(document.querySelector('#launch-submit') as HTMLButtonElement).disabled,
    )

    expect(await page.$eval('#launch-title', node => node.textContent)).toBe('Iniciar coordinador')
    expect(await page.$eval('#launch-target-field', node => (node as HTMLElement).hidden)).toBe(true)
    expect(await page.$eval('#launch-purpose', node => (node as HTMLSelectElement).value)).toBe('agent')
    expect(await page.$eval('#launch-coordinator', node => (node as HTMLSelectElement).value)).toBe('web')
    expect(await page.$eval('#launch-count', node => (node as HTMLInputElement).value)).toBe('0')
    expect(await page.$eval('#launch-submit', node => node.textContent)).toBe('Iniciar solo orquestador Web')

    await page.click('#launch-submit')
    await page.waitForFunction(() => (window as any).__launchTest.posts.length === 1)
    expect(await page.evaluate(() => (window as any).__launchTest.posts[0])).toMatchObject({
      target: 'relay',
      purpose: 'agent',
      orchestratorBrain: 'web',
      launchCoordinator: true,
      coordinatorCount: 1,
      count: 1,
      instances: [{ sessionMode: 'clean' }],
    })
  })

  test('allows preparing only the API orchestrator without Relay windows', async () => {
    await open()
    await page.waitForFunction(() =>
      document.querySelector('#launch-platform option[value="chatgpt"]') &&
      !(document.querySelector('#launch-submit') as HTMLButtonElement).disabled,
    )
    await page.$eval('#launch-count', node => {
      const input = node as HTMLInputElement
      input.value = '0'
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })

    const summary = await page.$eval('#launch-summary', node => node.textContent || '')
    expect(summary).toContain('No se abrirán ventanas Relay')
    expect(summary).toContain('Gemini 3.8 Flash conversará directamente desde Pool Workspace')
    expect(await page.$eval('#launch-submit', node => node.textContent)).toBe(
      'Preparar solo orquestador API',
    )
    expect(await disabled()).toBe(false)

    await page.click('#launch-submit')
    await page.waitForFunction(() => (window as any).__launchTest.posts.length === 1)
    expect(await page.evaluate(() => (window as any).__launchTest.posts[0])).toMatchObject({
      orchestratorBrain: 'api',
      apiOrchestratorModel: 'gemini-3.8-flash',
      launchCoordinator: false,
      count: 0,
      instances: [],
    })
  })

  test('manual windows are clearly distinguished from coordinated workers', async () => {
    await open()
    await page.waitForFunction(() => document.querySelector('#launch-platform option[value="chatgpt"]'))
    await page.select('#launch-purpose', 'user')

    expect(await page.$eval('#launch-api-model-field', node => getComputedStyle(node).display)).toBe('none')
    const summary = await page.$eval('#launch-summary', node => node.textContent || '')
    expect(summary).toContain('2 ventana(s) Relay de ChatGPT para conversación manual.')
    expect(summary).toContain('no recibirán tareas coordinadas')
    expect(summary).not.toContain('orquestador API')
    expect(await page.$eval('#launch-submit', node => node.textContent)).toBe('Abrir ventanas manuales')
  })

  test('API launch summary preserves the existing agent-launch request semantics', async () => {
    await open()
    await page.waitForFunction(() =>
      document.querySelector('#launch-platform option[value="chatgpt"]') &&
      !(document.querySelector('#launch-submit') as HTMLButtonElement).disabled,
    )
    await page.click('#launch-submit')
    await page.waitForFunction(() => (window as any).__launchTest.posts.length === 1)

    expect(await page.evaluate(() => (window as any).__launchTest.posts[0])).toMatchObject({
      target: 'relay',
      platformId: 'chatgpt',
      purpose: 'agent',
      coordinateTasks: true,
      orchestratorBrain: 'api',
      launchCoordinator: false,
      count: 2,
      instances: [{ sessionMode: 'clean' }, { sessionMode: 'clean' }],
    })

  })

  test('allows selecting and submits an alternate Gemini API model', async () => {
    await open()
    await page.waitForFunction(() =>
      document.querySelector('#launch-platform option[value="chatgpt"]') &&
      !(document.querySelector('#launch-submit') as HTMLButtonElement).disabled,
    )
    await page.select('#launch-api-model', 'gemini-2.5-flash-lite')
    const summary = await page.$eval('#launch-summary', node => node.textContent || '')
    expect(summary).toContain('El orquestador API usará Gemini 2.5 Flash-Lite')

    await page.click('#launch-submit')
    await page.waitForFunction(() => (window as any).__launchTest.posts.length === 1)
    expect(await page.evaluate(() => (window as any).__launchTest.posts[0])).toMatchObject({
      orchestratorBrain: 'api',
      apiOrchestratorModel: 'gemini-2.5-flash-lite',
    })
  })

  test('requires a verified Antigravity chat and submits its model-bound local coordinator', async () => {
    await open()
    await page.waitForFunction(() => document.querySelector('#launch-platform option[value="chatgpt"]'))
    await page.select('#launch-coordinator', 'local')
    await page.waitForFunction(() =>
      document.querySelector('#launch-local-coordinator-conversation option[value="chat-123"]'),
    )
    await page.select('#launch-local-coordinator-conversation', 'chat-123')
    expect(await disabled()).toBe(true)

    await page.click('#launch-local-coordinator-verify')
    await page.waitForFunction(() => (window as any).__launchTest.posts.length === 0 &&
      document.querySelector('#launch-local-coordinator-status')?.textContent?.includes('Gemini 3.8'))
    expect(await disabled()).toBe(false)

    await page.$eval('#launch-count', node => {
      const input = node as HTMLInputElement
      input.value = '0'
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await page.click('#launch-submit')
    await page.waitForFunction(() => (window as any).__launchTest.posts.length === 1)
    expect(await page.evaluate(() => (window as any).__launchTest.posts[0])).toMatchObject({
      orchestratorBrain: 'local',
      localCoordinatorInstanceId: 'local-antigravity-1',
      localCoordinatorConversationId: 'chat-123',
      localCoordinatorModel: 'Gemini 3.8',
      launchCoordinator: false,
      count: 0,
      instances: [],
    })
  })

  test('defaults the local coordinator to a dedicated new chat and verifies it without sending', async () => {
    await open()
    await page.select('#launch-coordinator', 'local')
    await page.waitForFunction(() =>
      document.querySelector('#launch-local-coordinator-conversation option[value="new"]'),
    )
    await page.waitForFunction(() =>
      (document.querySelector('#launch-local-coordinator-conversation') as HTMLSelectElement).value === 'new',
    )

    await page.click('#launch-local-coordinator-verify')
    await page.waitForFunction(() => document.querySelector('#launch-local-coordinator-status')
      ?.textContent?.includes('Verificado: Gemini 3.8'))
    expect((await page.evaluate(() => (window as any).__launchTest.posts))).toHaveLength(0)

    await page.$eval('#launch-count', node => {
      const input = node as HTMLInputElement
      input.value = '0'
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await page.click('#launch-submit')
    await page.waitForFunction(() => (window as any).__launchTest.posts.length === 1)
    expect(await page.evaluate(() => (window as any).__launchTest.posts[0])).toMatchObject({
      orchestratorBrain: 'local',
      localCoordinatorConversationId: 'new',
      localCoordinatorModel: 'Gemini 3.8',
      launchCoordinator: false,
      count: 0,
      instances: [],
    })
  })

  test('can launch Antigravity from the coordinator setup and then select its chat', async () => {
    await open()
    await page.waitForFunction(() => document.querySelector('#launch-platform option[value="chatgpt"]'))
    await page.select('#launch-coordinator', 'local')
    await page.click('#launch-local-coordinator-launch')

    await page.waitForFunction(() =>
      document.querySelector('#launch-local-coordinator-instance option[value="local-antigravity-new"]') &&
      document.querySelector('#launch-local-coordinator-conversation option[value="new"]') &&
      document.querySelector('#launch-local-coordinator-conversation option[value="chat-123"]'),
    )
    expect(await page.evaluate(() => (window as any).__launchTest.posts[0])).toMatchObject({
      target: 'local',
      platformId: 'antigravity',
    })
    expect(await page.$eval('#launch-local-coordinator-status', node => node.textContent))
      .toContain('Chat nuevo dedicado seleccionado')
  })

  test('recognizes Antigravity when the launch acknowledgement times out after the server accepted it', async () => {
    await open()
    await page.waitForFunction(() => document.querySelector('#launch-platform option[value="chatgpt"]'))
    await page.select('#launch-coordinator', 'local')
    await page.evaluate(() => { (window as any).__launchTest.failLaunchResponseAfterAccept = true })
    await page.click('#launch-local-coordinator-launch')

    await page.waitForFunction(() =>
      document.querySelector('#launch-local-coordinator-instance option[value="local-antigravity-new"]') &&
      document.querySelector('#launch-local-coordinator-conversation option[value="new"]') &&
      document.querySelector('#launch-local-coordinator-conversation option[value="chat-123"]'),
    )
    expect(await page.$eval('#launch-local-coordinator-status', node => node.textContent))
      .toContain('Chat nuevo dedicado seleccionado')
    expect(await page.evaluate(() => (window as any).__launchTest.posts)).toHaveLength(1)
    expect(await page.$eval('#launch-error', node => node.textContent)).toBe('')
  })

  test('does not impose an automatic RAM gate on a user-confirmed initial launch', async () => {
    await page.evaluate(() => {
      (window as any).__launchTest.memory = {
        availableBytes: 1024 ** 3,
        totalBytes: 16 * 1024 ** 3,
        approximateBytesPerInstance: 1536 * 1024 ** 2,
        minimumFreeReserveBytes: 1024 ** 3,
      }
    })
    await open()
    await page.waitForFunction(() => document.querySelector('#launch-platform option[value="chatgpt"]'))

    expect(await disabled()).toBe(false)
    await page.click('#launch-submit')
    await page.waitForFunction(() => (window as any).__launchTest.posts.length === 1)
    expect(await page.evaluate(() => (window as any).__launchTest.posts[0])).toMatchObject({
      count: 2,
    })
    expect(await page.evaluate(() => (window as any).__launchTest.posts[0].allowLowMemoryLaunch)).toBeUndefined()
  })

  test('reopening shows the running operation without resending it', async () => {
    await page.evaluate(() => { (window as any).__launchTest.operations = [
      { id: 'running-request-0001', status: 'running', createdAt: Date.now() - 5000 },
    ] })
    await open()
    await page.waitForFunction(() => document.querySelector('#launch-modal')?.textContent?.includes('1 lanzamiento(s) siguen en curso'))
    expect(await disabled()).toBe(true)
    expect(await text()).not.toContain('running-request-0001')
    await page.click('#launch-cancel')
    expect(await page.$('#launch-modal')).toBeNull()
    await open()
    await page.waitForFunction(() => document.querySelector('#launch-modal')?.textContent?.includes('1 lanzamiento(s) siguen en curso'))
    expect(await disabled()).toBe(true)
    expect(await page.evaluate(() => (window as any).__launchTest.posts.length)).toBe(0)
  })

  test('unknown outcomes remain visible and block another launch', async () => {
    await page.evaluate(() => { (window as any).__launchTest.operations = [
      { id: 'unknown-request-001', status: 'unknown', createdAt: Date.now(), error: 'Inspect existing instances.' },
    ] })
    await open()
    await page.waitForFunction(() => document.querySelector('#launch-modal')?.textContent?.includes('1 resultado(s) sin confirmar'))
    expect(await disabled()).toBe(true)
    expect(await text()).not.toContain('Inspect existing instances.')
    expect(await text()).not.toContain('unknown-request-001')
  })

  test('requires explicit inspection before releasing an unknown launch block', async () => {
    await page.evaluate(() => { (window as any).__launchTest.operations = [
      { id: 'unknown-request-reconcile-01', status: 'unknown', createdAt: Date.now(), error: 'Inspect the Relay.' },
      { id: 'unknown-request-reconcile-02', status: 'unknown', createdAt: Date.now(), error: 'Inspect the worker.' },
    ] })
    page.on('dialog', dialog => { void dialog.accept() })
    await open()
    await page.waitForFunction(() =>
      [...document.querySelectorAll('button')].some(button =>
        button.textContent?.includes('liberar bloqueo (2)') && !button.hidden,
      ),
    )
    expect(await disabled()).toBe(true)
    expect(await text()).toContain('2 resultado(s) sin confirmar')
    expect(await text()).not.toContain('Inspect the Relay.')
    expect(await text()).not.toContain('Inspect the worker.')
    expect(await page.$eval('#launch-submit', node => node.textContent)).toBe('Bloqueado · revisar resultado')
    await page.evaluate(() => [...document.querySelectorAll('button')]
      .find(button => button.textContent?.includes('liberar bloqueo (2)'))?.click())
    await page.waitForFunction(() => !(document.querySelector('#launch-submit') as HTMLButtonElement).disabled)
    expect(await disabled()).toBe(false)
    expect(await page.evaluate(() => (window as any).__launchTest.operations.every((operation: any) => operation.status === 'reconciled'))).toBe(true)
    expect(await text()).not.toContain('Inspect the Relay.')
    expect(await text()).not.toContain('Inspect the worker.')
    expect(await page.evaluate(() => (window as any).__launchTest.reconciliations)).toEqual([
      { operationId: 'unknown-request-reconcile-01', inspected: true },
      { operationId: 'unknown-request-reconcile-02', inspected: true },
    ])
  })

  test('an unknown Master launch does not block a different selected account', async () => {
    await page.evaluate(() => { (window as any).__launchTest.operations = [
      {
        id: 'old-master-unknown-002',
        target: 'master',
        platformId: 'master',
        masterSessionSourceIds: ['removed-master-account'],
        status: 'unknown',
        createdAt: Date.now() - 116000000,
        error: 'Workspace restarted before the launch outcome was confirmed.',
      },
    ] })
    await open()
    await page.select('#launch-target', 'master')
    await page.waitForFunction(() => document.querySelector('#launch-masters input[value="astra-gpt"]'))
    await page.click('#launch-masters input[value="astra-gpt"]')
    await page.waitForFunction(() => !(document.querySelector('#launch-submit') as HTMLButtonElement).disabled)
    expect(await text()).not.toContain('old-master-unknown-002')
    await page.click('#launch-submit')
    await page.waitForFunction(() => (window as any).__launchTest.posts.length === 1)
    expect(await page.evaluate(() => (window as any).__launchTest.posts[0])).toMatchObject({
      target: 'master',
      masterSessionSourceIds: ['astra-gpt'],
    })
  })

  test('an unknown Master launch still blocks the same selected account', async () => {
    await page.evaluate(() => { (window as any).__launchTest.operations = [
      {
        id: 'old-master-unknown-003',
        target: 'master',
        platformId: 'master',
        masterSessionSourceIds: ['astra-gpt'],
        status: 'unknown',
        createdAt: Date.now() - 116000000,
        error: 'Inspect existing instances.',
      },
    ] })
    await open()
    await page.select('#launch-target', 'master')
    await page.waitForFunction(() => document.querySelector('#launch-masters input[value="astra-gpt"]'))
    await page.click('#launch-masters input[value="astra-gpt"]')
    await page.waitForFunction(() => document.querySelector('#launch-modal')?.textContent?.includes('1 resultado(s) sin confirmar'))
    expect(await disabled()).toBe(true)
    expect(await text()).not.toContain('old-master-unknown-003')
    expect(await page.evaluate(() => (window as any).__launchTest.posts.length)).toBe(0)
  })

  test('migrates an old pending Master request and keeps its account scope isolated', async () => {
    await page.evaluate(() => localStorage.setItem('workspace.pending-launch.v1:master:master', JSON.stringify({
      id: 'saved-master-request-0001',
      payload: {
        target: 'master',
        platformId: 'master',
        masterSessionSourceIds: ['astra-gpt'],
      },
    })))
    await open()
    await page.select('#launch-target', 'master')
    await page.waitForFunction(() => document.querySelector('#launch-masters input[value="astra-gpt"]'))
    await page.click('#launch-masters input[value="astra-gpt"]')
    await page.waitForFunction(() =>
      document.querySelector('#launch-modal')?.textContent?.includes('Recuperar solicitud pendiente'),
    )
    expect(await disabled()).toBe(true)
    expect(await page.evaluate(() => localStorage.getItem('workspace.pending-launch.v1:master:master'))).toBeNull()

    await page.click('#launch-masters input[value="astra-gpt"]')
    await page.click('#launch-masters input[value="another-master"]')
    await page.waitForFunction(() => !(document.querySelector('#launch-submit') as HTMLButtonElement).disabled)
    expect(await text()).not.toContain('saved-master-request-0001')
    expect(await page.evaluate(() => (window as any).__launchTest.posts.length)).toBe(0)
  })

  test('historical launch records stay out of the launch dialog', async () => {
    await page.evaluate(() => { (window as any).__launchTest.operations = [
      {
        id: 'old-chatx-failure-001', target: 'relay', platformId: 'chatx',
        status: 'failed', createdAt: Date.now() - 60000, error: 'Old ChatX failure.',
      },
      {
        id: 'antigravity-launch-001', target: 'local', platformId: 'antigravity',
        status: 'succeeded', createdAt: Date.now() - 30000, finishedAt: Date.now() - 29000,
      },
    ] })
    await open()
    await page.waitForFunction(() => document.querySelector('#launch-local-platform option[value="antigravity"]'))
    await page.select('#launch-target', 'local')
    await page.select('#launch-local-platform', 'antigravity')
    expect(await text()).not.toContain('antigravity-launch-001')
    expect(await text()).not.toContain('old-chatx-failure-001')
    expect(await text()).not.toContain('Old ChatX failure.')
    expect(await disabled()).toBe(false)
  })

  test('an unrelated unconfirmed ChatX launch does not block a local coordinator launch', async () => {
    await page.evaluate(() => { (window as any).__launchTest.operations = [
      {
        id: 'chatx-running-request-01', target: 'relay', platformId: 'chatx',
        status: 'running', createdAt: Date.now(),
      },
    ] })
    await open()
    await page.waitForFunction(() => document.querySelector('#launch-local-platform option[value="antigravity"]'))
    await page.select('#launch-target', 'local')
    await page.select('#launch-local-platform', 'antigravity')
    await page.waitForFunction(() => document.querySelector('#launch-modal')?.textContent?.includes('chatx-running-request-01') !== true)
    expect(await disabled()).toBe(false)
    expect(await text()).not.toContain('Relay · ChatX')
  })

  test('coordinator-only flow launches Antigravity locally despite an unrelated unknown Master launch', async () => {
    await page.evaluate(() => {
      const state = (window as any).__launchTest
      state.operations = [{
        id: 'old-master-unknown-001',
        target: 'master',
        platformId: 'master',
        status: 'unknown',
        createdAt: Date.now() - 116000000,
        error: 'Workspace restarted before the launch outcome was confirmed.',
      }]
      state.localInstances = []
      ;(window as any).createCoordinatorLaunchDialog()
    })
    await page.waitForFunction(() =>
      document.querySelector('#launch-platform option[value="chatgpt"]') &&
      document.querySelector('#launch-local-coordinator-fields') &&
      !(document.querySelector('#launch-submit') as HTMLButtonElement).disabled,
    )
    expect(await page.$eval('#launch-target-field', node => (node as HTMLElement).hidden)).toBe(true)
    await page.select('#launch-coordinator', 'local')
    await page.click('#launch-local-coordinator-launch')
    await page.waitForFunction(() =>
      (window as any).__launchTest.posts.some((post: any) =>
        post.target === 'local' && post.platformId === 'antigravity',
      ),
    )
    await page.waitForFunction(() =>
      (document.querySelector('#launch-local-coordinator-instance') as HTMLSelectElement)
        .querySelector('option[value="local-antigravity-new"]') !== null,
    )
    await page.click('#launch-local-coordinator-verify')
    await page.waitForFunction(() => document.querySelector('#launch-local-coordinator-status')
      ?.textContent?.includes('Verificado: Gemini 3.8'))
    expect(await disabled()).toBe(false)
    await page.click('#launch-submit')
    await page.waitForFunction(() => (window as any).__launchTest.posts.length === 2)
    const posts = await page.evaluate(() => (window as any).__launchTest.posts)
    expect(posts[0]).toMatchObject({
      target: 'local',
      platformId: 'antigravity',
      registerAsWorkspaceWorker: true,
    })
    expect(posts[1]).toMatchObject({
      target: 'relay',
      platformId: 'chatgpt',
      purpose: 'agent',
      orchestratorBrain: 'local',
      localCoordinatorInstanceId: 'local-antigravity-new',
      localCoordinatorConversationId: 'new',
      localCoordinatorModel: 'Gemini 3.8',
      launchCoordinator: false,
      count: 0,
      instances: [],
    })
    expect(await text()).not.toContain('old-master-unknown-001')
  })

  test('recovers a locally saved request using exactly the original identity', async () => {
    await page.evaluate(() => localStorage.setItem('workspace.pending-launch.v1', JSON.stringify({
      id: 'saved-request-00001', payload: { platformId: 'chatgpt', purpose: 'user', count: 1 },
    })))
    await open()
    await page.waitForFunction(() => [...document.querySelectorAll('button')].some(button => button.textContent === 'Recuperar solicitud pendiente'))
    expect(await disabled()).toBe(true)
    await page.evaluate(() => [...document.querySelectorAll('button')].find(button => button.textContent === 'Recuperar solicitud pendiente')?.click())
    await page.waitForFunction(() => localStorage.getItem('workspace.pending-launch.v1') === null)
    await page.waitForFunction(() => (window as any).__launchTest.posts.length === 1)
    expect(await page.evaluate(() => (window as any).__launchTest.posts)).toEqual([
      { platformId: 'chatgpt', purpose: 'user', count: 1, requestId: 'saved-request-00001' },
    ])
    expect(await disabled()).toBe(true)
  })

  test('connection loss blocks launch, then a confirmed completion enables it', async () => {
    await page.evaluate(() => { (window as any).__launchTest.failHistory = true })
    await open()
    await page.waitForFunction(() => document.querySelector('#launch-error')?.textContent?.includes('simulated connection loss'))
    expect(await disabled()).toBe(true)
    await page.evaluate(() => {
      const state = (window as any).__launchTest
      state.failHistory = false
      state.operations = [{ id: 'finished-request-001', status: 'succeeded', createdAt: Date.now(), finishedAt: Date.now() }]
      ;[...document.querySelectorAll('button')].find(button => button.textContent === 'Consultar estado')?.click()
    })
    await page.waitForFunction(() => !(document.querySelector('#launch-submit') as HTMLButtonElement).disabled)
    expect(await disabled()).toBe(false)
    expect(await text()).not.toContain('Completado')
    expect(await text()).not.toContain('finished-request-001')
    expect(await page.evaluate(() => (window as any).__launchTest.posts.length)).toBe(0)
  })

  test('Antigravity launch explains that model choice remains per conversation', async () => {
    await open()
    await page.waitForFunction(() => document.querySelector('#launch-local-platform option[value="antigravity"]'))
    await page.select('#launch-target', 'local')
    await page.select('#launch-local-platform', 'antigravity')
    const modelHelp = await page.$eval('#launch-local-model-help', node => ({
      hidden: (node as HTMLElement).hidden,
      text: node.textContent || '',
    }))
    expect(modelHelp.hidden).toBe(false)
    expect(modelHelp.text).toContain('tarjeta Orquestador')
    expect(modelHelp.text).toContain('no envía un mensaje')
    const launchSummary = await page.$eval('#launch-summary', node => node.textContent || '')
    expect(launchSummary).toContain('Se iniciará: Antigravity.')
    expect(launchSummary).toContain('no se abrirá un Relay web ni un orquestador dedicado')
  })

  test('exposes ChatX in the Web Relay launch selector and shows its model-selection guidance', async () => {
    await open()
    await page.waitForFunction(() => document.querySelector('#launch-platform option[value="chatx"]'))
    await page.select('#launch-platform', 'chatx')
    const platformHelp = await page.$eval('#launch-platform-help', node => node.textContent || '')
    expect(platformHelp).toContain('choose an available model in ChatX')
    expect(platformHelp).toContain('Gemini 3.8 Flash may require registration')
  })

  test('prepares SuperAssistant by default without registering a Master as a worker', async () => {
    await open()
    await page.waitForFunction(() => document.querySelector('#launch-target'))
    await page.select('#launch-target', 'master')
    await page.waitForFunction(() => document.querySelector('#launch-masters input[value="astra-gpt"]'))
    expect(await text()).toContain('ChatX')
    expect(await text()).toContain('ChatGPT o Claude puede aportar su sesión')

    await page.click('#launch-masters input[value="astra-gpt"]')
    const launchSummary = await page.$eval('#launch-summary', node => node.textContent || '')
    expect(launchSummary).toContain('Se abrirán: 1 cuenta(s) Master.')
    expect(launchSummary).toContain('inicia un Relay orquestador Web con esa cuenta como sesión autenticada')
    expect(launchSummary).toContain('Se preparará y verificará SuperAssistant')
    await page.click('#launch-submit')
    await page.waitForFunction(() => (window as any).__launchTest.posts.length > 0)
    expect(await page.evaluate(() => (window as any).__launchTest.posts[0])).toMatchObject({
      target: 'master',
      masterSessionSourceIds: ['astra-gpt'],
      prepareSuperAssistant: true,
      registerAsWorkspaceWorker: false,
    })
  })

  test('keeps SuperAssistant preparation mandatory even if the UI value is changed', async () => {
    await open()
    await page.select('#launch-target', 'master')
    await page.waitForFunction(() => document.querySelector('#launch-masters input[value="astra-gpt"]'))
    expect(await page.$eval('#launch-master-prepare-sa', node => (node as HTMLInputElement).disabled)).toBe(true)
    await page.click('#launch-masters input[value="astra-gpt"]')
    await page.evaluate(() => {
      const checkbox = document.querySelector<HTMLInputElement>('#launch-master-prepare-sa')
      if (checkbox) checkbox.checked = false
    })
    await page.click('#launch-submit')
    await page.waitForFunction(() => (window as any).__launchTest.posts.length > 0)
    expect(await page.evaluate(() => (window as any).__launchTest.posts[0])).toMatchObject({
      target: 'master',
      masterSessionSourceIds: ['astra-gpt'],
      prepareSuperAssistant: true,
      registerAsWorkspaceWorker: false,
    })
  })

  test('allows explicitly registering a Master Session as a worker', async () => {
    await open()
    await page.select('#launch-target', 'master')
    await page.waitForFunction(() => document.querySelector('#launch-masters input[value="astra-gpt"]'))
    await page.click('#launch-masters input[value="astra-gpt"]')
    await page.click('#launch-master-register-worker')

    const launchSummary = await page.$eval('#launch-summary', node => node.textContent || '')
    expect(launchSummary).toContain('requiere modo Web')
    await page.click('#launch-submit')
    await page.waitForFunction(() => (window as any).__launchTest.posts.length > 0)
    expect(await page.evaluate(() => (window as any).__launchTest.posts[0])).toMatchObject({
      target: 'master',
      masterSessionSourceIds: ['astra-gpt'],
      prepareSuperAssistant: true,
      registerAsWorkspaceWorker: true,
    })
  })

  test('keeps SuperAssistant preparation enabled and disables worker registration outside Web mode', async () => {
    await page.evaluate(() => { (window as any).__launchTest.mcpExecutionMode = 'api' })
    await open()
    await page.select('#launch-target', 'master')
    await page.waitForFunction(() => document.querySelector('#launch-masters input[value="astra-gpt"]'))
    expect(await page.$eval('#launch-master-prepare-sa', node => (node as HTMLInputElement).disabled)).toBe(true)
    expect(await page.$eval('#launch-master-prepare-sa', node => (node as HTMLInputElement).checked)).toBe(true)
    expect(await page.$eval('#launch-master-register-worker', node => (node as HTMLInputElement).disabled)).toBe(true)
    await page.click('#launch-masters input[value="astra-gpt"]')
    await page.click('#launch-submit')
    await page.waitForFunction(() => (window as any).__launchTest.posts.length > 0)
    expect(await page.evaluate(() => (window as any).__launchTest.posts[0])).toMatchObject({
      target: 'master',
      prepareSuperAssistant: true,
      registerAsWorkspaceWorker: false,
    })
  })
})

describe('Master Session extension version selector', () => {
  const versions = [
    { id: 'estable-1', label: 'Estable', manifestVersion: '1.2.3', supportsArena: true },
    { id: 'vieja-sin-arena', label: 'Vieja', manifestVersion: '0.9.0', supportsArena: false },
  ]
  const selectorFor = (id: string) => '#launch-masters select[data-extension-for="' + id + '"]'
  const valueOf = (id: string) => page.$eval(selectorFor(id), node => (node as HTMLSelectElement).value)
  const isDisabled = (id: string) => page.$eval(selectorFor(id), node => (node as HTMLSelectElement).disabled)
  const mastersText = () => page.$eval('#launch-masters', node => node.textContent || '')

  // Envuelve el fetch simulado de la pagina: los endpoints nuevos responden aqui y las listas de sesiones
  // Master vuelven con la build a la que cada fuente esta fijada (el servidor real siempre envia
  // extensionVersion, con 'default' cuando no hay ninguna fijada).
  async function mockExtensionVersions(options: {
    versions?: any[]
    versionsStatus?: number
    pinned?: Record<string, string>
    saveStatus?: number
    saveError?: string
  } = {}) {
    await page.evaluate(opts => {
      const state = (window as any).__launchTest
      state.extensionVersionPosts = []
      const originalFetch = window.fetch.bind(window)
      window.fetch = (async (input: URL | RequestInfo, init?: RequestInit) => {
        const url = String(input)
        if (url === '/api/sa-extension-versions') {
          const failed = Boolean(opts.versionsStatus) && opts.versionsStatus !== 200
          return new Response(
            JSON.stringify(failed ? { error: 'catalog unavailable' } : { extensionVersions: opts.versions || [] }),
            { status: opts.versionsStatus || 200 },
          )
        }
        if (url === '/api/master-sessions/extension-version') {
          const body = JSON.parse(String(init?.body))
          state.extensionVersionPosts.push(body)
          if (opts.saveStatus && opts.saveStatus !== 200) {
            return new Response(JSON.stringify({ error: opts.saveError || 'rejected' }), { status: opts.saveStatus })
          }
          return new Response(JSON.stringify({
            ok: true,
            masterSession: { id: body.sourceId, extensionVersion: body.extensionVersion || 'default' },
          }), { status: 200 })
        }
        const response = await originalFetch(input, init)
        if (url === '/api/master-sessions' || url === '/api/status') {
          const data = await response.json()
          const pinned = opts.pinned || {}
          return new Response(JSON.stringify({
            ...data,
            masterSessions: (data.masterSessions || []).map((session: any) => ({
              ...session,
              extensionVersion: pinned[session.id] || 'default',
            })),
          }), { status: response.status })
        }
        return response
      }) as typeof window.fetch
    }, options)
  }

  async function openMasterList() {
    await open()
    await page.select('#launch-target', 'master')
    await page.waitForSelector('#launch-masters input[value="astra-gpt"]')
    await page.waitForFunction(() => !document.querySelector('#launch-masters')?.textContent?.includes('comprobando estado…'))
  }

  async function waitUntilSelectorEnabled(id: string) {
    await page.waitForFunction(
      (selector: string) => (document.querySelector(selector) as HTMLSelectElement | null)?.disabled === false,
      {},
      selectorFor(id),
    )
  }

  test('offers the default and every saved build for each Master Session and saves the chosen one', async () => {
    await mockExtensionVersions({ versions })
    await openMasterList()
    await waitUntilSelectorEnabled('astra-gpt')

    expect(await page.$$eval(selectorFor('astra-gpt') + ' option', options =>
      options.map(option => (option as HTMLOptionElement).value))).toEqual(['default', 'estable-1', 'vieja-sin-arena'])
    expect(await page.$eval(selectorFor('astra-gpt') + ' option[value="estable-1"]', node => node.textContent))
      .toBe('Estable · v1.2.3')
    expect(await valueOf('astra-gpt')).toBe('default')

    await page.select(selectorFor('astra-gpt'), 'estable-1')
    await page.waitForFunction(() => (window as any).__launchTest.extensionVersionPosts.length === 1)
    expect(await page.evaluate(() => (window as any).__launchTest.extensionVersionPosts[0]))
      .toEqual({ sourceId: 'astra-gpt', extensionVersion: 'estable-1' })
    await page.waitForFunction(() => document.querySelector('#launch-masters')?.textContent?.includes('Guardado.'))
    expect(await mastersText()).toContain('Se usará la próxima vez que se abra esta sesión.')
    expect(await valueOf('astra-gpt')).toBe('estable-1')
    expect(await valueOf('another-master')).toBe('default')

    await page.select(selectorFor('astra-gpt'), 'default')
    await page.waitForFunction(() => (window as any).__launchTest.extensionVersionPosts.length === 2)
    expect(await page.evaluate(() => (window as any).__launchTest.extensionVersionPosts[1]))
      .toEqual({ sourceId: 'astra-gpt', extensionVersion: null })
  })

  test('shows the build already saved for each Master Session, even when it left the catalog', async () => {
    await mockExtensionVersions({ versions, pinned: { 'another-master': 'estable-1', 'useai-master': 'borrada' } })
    await openMasterList()
    await waitUntilSelectorEnabled('astra-gpt')

    expect(await valueOf('another-master')).toBe('estable-1')
    expect(await valueOf('astra-gpt')).toBe('default')
    expect(await valueOf('useai-master')).toBe('borrada')
    expect(await page.$eval(selectorFor('useai-master') + ' option:checked', node => node.textContent))
      .toBe('borrada (ya no está en el catálogo)')
  })

  test('explains that no builds are saved yet and leaves the selector off without blocking the launch', async () => {
    await mockExtensionVersions({ versions: [] })
    await openMasterList()
    await page.waitForFunction(() =>
      document.querySelector('#launch-masters')?.textContent?.includes('Todavía no hay versiones guardadas'))

    expect(await isDisabled('astra-gpt')).toBe(true)
    expect(await page.$$eval(selectorFor('astra-gpt') + ' option', options => options.length)).toBe(1)
    await page.click('#launch-masters input[value="astra-gpt"]')
    await page.waitForFunction(() => !(document.querySelector('#launch-submit') as HTMLButtonElement).disabled)
  })

  test('does not offer a build without Arena Direct Chat to an Arena session', async () => {
    await mockExtensionVersions({ versions })
    await openMasterList()
    await waitUntilSelectorEnabled('geral83-arena')

    const disabledValues = (id: string) => page.$$eval(selectorFor(id) + ' option:disabled', options =>
      options.map(option => (option as HTMLOptionElement).value))
    expect(await disabledValues('geral83-arena')).toEqual(['vieja-sin-arena'])
    expect(await disabledValues('astra-gpt')).toEqual([])
    expect(await page.$eval(selectorFor('geral83-arena') + ' option[value="vieja-sin-arena"]', node => node.textContent))
      .toBe('Vieja · v0.9.0 · sin Arena Direct Chat')
  })

  test('restores the previous choice and shows the server message when saving fails', async () => {
    await mockExtensionVersions({
      versions,
      saveStatus: 400,
      saveError: 'La versión "estable-1" no existe en el catálogo.',
    })
    await openMasterList()
    await waitUntilSelectorEnabled('astra-gpt')

    await page.select(selectorFor('astra-gpt'), 'estable-1')
    await page.waitForFunction(() => (window as any).__launchTest.extensionVersionPosts.length === 1)
    await page.waitForFunction(() =>
      document.querySelector('#launch-error')?.textContent?.includes('no existe en el catálogo'))

    expect(await valueOf('astra-gpt')).toBe('default')
    expect(await isDisabled('astra-gpt')).toBe(false)
    expect(await mastersText()).not.toContain('Guardado.')
  })

  test('tells the user to reopen a session that is already open', async () => {
    await page.evaluate(() => { (window as any).__launchTest.arenaMasterActive = true })
    await mockExtensionVersions({ versions })
    await openMasterList()
    await waitUntilSelectorEnabled('geral83-arena')
    expect(await mastersText()).toContain('Direct Chat disponible')

    await page.select(selectorFor('geral83-arena'), 'estable-1')
    await page.waitForFunction(() =>
      document.querySelector('#launch-masters')?.textContent?.includes('Cierra y vuelve a abrir esta sesión'))
  })

  test('keeps the launch usable when the saved builds cannot be loaded', async () => {
    await mockExtensionVersions({ versionsStatus: 500 })
    await openMasterList()
    await page.waitForFunction(() =>
      document.querySelector('#launch-masters')?.textContent?.includes('No se pudieron cargar las versiones.'))

    expect(await isDisabled('astra-gpt')).toBe(true)
    expect(await page.$eval('#launch-error', node => node.textContent || '')).not.toContain('versiones')
    await page.click('#launch-masters input[value="astra-gpt"]')
    await page.waitForFunction(() => !(document.querySelector('#launch-submit') as HTMLButtonElement).disabled)
  })
})
