import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import puppeteer, { type Browser } from 'puppeteer-core'

let browser: Browser
let server: ReturnType<typeof Bun.serve>
const messages = new Map<string, Array<Record<string, unknown>>>()
const sent: Array<{ instanceId: string; text: string; conversationId: string; expectedModel?: string }> = []
const instanceContextRequests: string[] = []
let masterSessionsFixture: Array<Record<string, unknown>> = []
let instanceChatContextFixture: Record<string, unknown> = {
  conversationId: 'chat-fixture',
  ready: true,
  observedMessages: [
    { role: 'user', text: 'Sigue el plan original' },
    { role: 'assistant', text: 'Respuesta reconocida desde la aplicación web' },
  ],
  observedCapturedAt: '2026-10-20T00:00:00.000Z',
}
const openedLocalConversations: Array<{ conversationId: string; model?: string }> = []
let localInstancesFixture: Array<Record<string, unknown>> = []
let localCoordinatorFixture: { instanceId: string; conversationId: string; model: string } | undefined
let orchestratorBrainFixture: 'api' | 'web' = 'api'
let localConversationListRequests = 0
let transcriptHistoryFixture: Array<Record<string, unknown>> = []
const sentinelChats: string[] = []
const handoffRequests: Array<{ instanceId: string; mode: string; targetInstanceId: string; objective: string }> = []
const canvasTaskPosts: Array<{ title: string; description: string }> = []
const sentinelThread: Array<Record<string, unknown>> = []
const confirmedSentinelLaunches: Array<Record<string, unknown>> = []
let failSentinelHistoryRequest = false
let failNextLocalConversationOpen = false
let stallNextLocalConversationOpen = false
let orchestratorHistoryFixture: { captureEnabled: boolean; traces: Array<Array<Record<string, unknown>>> } = {
  captureEnabled: false,
  traces: [],
}
const base = import.meta.dir

beforeAll(async () => {
  const executablePath = [
    process.env.CHROME_PATH,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    join(process.env.LOCALAPPDATA || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
  ].find(path => path && existsSync(path))
  if (!executablePath) throw new Error('Chrome unavailable for isolated Workspace chat tests.')
  server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const url = new URL(request.url)
      if (['/launchDialog.js', '/workspaceLayout.js', '/orchestratorCard.js', '/sessionContext.js', '/workspaceCore.js', '/workspaceComponents.js', '/projectDocs.js', '/workspaceStyles.css'].includes(url.pathname)) {
        return new Response(readFileSync(join(base, url.pathname.slice(1))), {
          headers: { 'content-type': url.pathname.endsWith('.css') ? 'text/css; charset=utf-8' : 'application/javascript' },
        })
      }
      if (url.pathname === '/launchDialog.js') {
        return new Response(readFileSync(join(base, 'launchDialog.js')), {
          headers: { 'content-type': 'application/javascript' },
        })
      }
      if (url.pathname === '/workspaceLayout.js') {
        return new Response(readFileSync(join(base, 'workspaceLayout.js')), {
          headers: { 'content-type': 'application/javascript' },
        })
      }
      if (url.pathname === '/api/status') {
        return Response.json({
          agents: [{
            agentId: 'relay-fixture',
            role: 'worker-chatgpt',
            status: 'ready',
            platformId: 'chatgpt',
            sessionMode: 'authenticated',
            inWebRelayPool: true,
          }],
          masterSessions: masterSessionsFixture,
          localInstances: localInstancesFixture,
          orchestratorBrain: localCoordinatorFixture ? 'local' : orchestratorBrainFixture,
          localCoordinator: localCoordinatorFixture,
          memory: {
            availableBytes: 1024 ** 3,
            totalBytes: 16 * 1024 ** 3,
            approximateBytesPerInstance: 1536 * 1024 ** 2,
            minimumFreeReserveBytes: 1024 ** 3,
          },
          workspaceParticipants: localInstancesFixture.map(instance => ({
            id: instance.id,
            provider: instance.platformName,
            displayName: `${instance.platformName} (local)`,
            status: 'offline',
          })),
          workspaceTasks: [],
          workspaceMessages: [],
        })
      }
      if (url.pathname === '/api/canvas') {
        return Response.json({
          snapshot: { findings: 0, contributingWorkers: 0 },
          convergence: [],
          divergence: [],
          pendingRequests: [],
          openIssues: [],
          findings: [],
        })
      }
      if (url.pathname === '/api/workspace/activity') {
        return Response.json({ events: [], nextSequence: 0, truncated: false })
      }
      if (url.pathname === '/api/workspace/local-conversations') {
        localConversationListRequests++
        return Response.json({
          platformId: 'antigravity',
          conversations: [{
            id: 'chat-coordinator',
            title: 'Plan del proyecto',
            isCurrentProject: true,
            lastActiveAt: 1_800_000_000_000,
          }, {
            id: 'chat-other-project',
            title: 'Otro proyecto',
            isCurrentProject: false,
            lastActiveAt: 1_700_000_000_000,
          }, {
            id: 'agent-chat',
            title: 'Subagente · research',
            parentConversationId: 'chat-coordinator',
            parentConversationTitle: 'Plan del proyecto',
            agentName: 'research',
            lastActiveAt: 1_650_000_000_000,
          }],
        })
      }
      if (url.pathname === '/api/workspace/local-conversation/history') {
        const conversationId = url.searchParams.get('conversationId') || ''
        const offset = Number(url.searchParams.get('offset') || 0)
        const limit = Number(url.searchParams.get('limit') || 50)
        const end = offset === 0
          ? transcriptHistoryFixture.length
          : Math.max(0, transcriptHistoryFixture.length - offset)
        const start = Math.max(0, end - limit)
        const messages = transcriptHistoryFixture.slice(start, end)
        const nextOffset = offset + messages.length
        return Response.json({
          conversationId,
          messages,
          totalMessages: transcriptHistoryFixture.length,
          offset,
          nextOffset,
          hasMore: nextOffset < transcriptHistoryFixture.length,
          skippedRecords: 0,
          truncated: false,
        })
      }
      if (url.pathname === '/api/workspace/local-conversation/open' && request.method === 'POST') {
        if (stallNextLocalConversationOpen) {
          stallNextLocalConversationOpen = false
          await new Promise(resolve => setTimeout(resolve, 500))
          return Response.json({ error: 'late fixture response' })
        }
        if (failNextLocalConversationOpen) {
          failNextLocalConversationOpen = false
          return Response.json({ error: 'CDP fixture unavailable' }, { status: 500 })
        }
        const body = await request.json() as { conversationId: string; model?: string }
        openedLocalConversations.push(body)
        return Response.json({
          conversationId: body.conversationId,
          model: body.model || (body.conversationId === 'new' ? 'No Model Selected' : 'Gemini 3.8 Flash Medium'),
          availableModels: ['Gemini 3.8 Flash Medium', 'Claude Opus 4.6'],
        })
      }
      if (url.pathname === '/api/workspace/orchestrator-history') {
        return Response.json(orchestratorHistoryFixture, { headers: { 'Cache-Control': 'no-store' } })
      }
      if (url.pathname === '/api/workspace/context' && request.method === 'DELETE') {
        orchestratorHistoryFixture = { ...orchestratorHistoryFixture, traces: [] }
        return Response.json({ ok: true })
      }
      if (url.pathname === '/api/workspace/instance-history') {
        return Response.json({
          events: [{
            id: 'launch-1',
            instanceId: 'relay-fixture',
            status: 'failed',
            detail: 'Respuesta de lanzamiento fixture',
            timestamp: 1_800_000_000_000,
          }],
        })
      }
      if (url.pathname === '/api/workspace/instance-context') {
        const instanceId = url.searchParams.get('instanceId') || ''
        instanceContextRequests.push(instanceId)
        return Response.json({
          session: {
            id: instanceId,
            name: 'worker-chatgpt · chatgpt',
            platformId: 'chatgpt',
            active: true,
            authenticated: true,
            sessionMode: 'authenticated',
          },
          contextSummary: 'worker-chatgpt · chatgpt · 2 conversaciones visibles',
          liveSnapshot: {
            sourceId: instanceId,
            platformId: 'chatgpt',
            conversationUrl: 'https://chatgpt.com/c/chat-fixture',
            messages: [{ role: 'user', text: 'Sigue el plan original' }],
            capturedAt: new Date().toISOString(),
            pageTitle: 'Plan original',
            truncated: false,
            tabs: [{
              tabUrl: 'https://chatgpt.com/c/chat-fixture',
              tabTitle: 'Plan original',
              messages: [{ role: 'user', text: 'Sigue el plan original' }],
            }, {
              tabUrl: 'https://chatgpt.com/c/other-fixture',
              tabTitle: 'Investigación separada',
              messages: [{ role: 'assistant', text: 'Contexto de otro chat' }],
            }],
          },
          chatHistory: [],
          journalEvents: [],
          lienzoTasks: [],
          lienzoBlockers: [],
          timeline: [],
          allConversations: [{
            sourceId: instanceId,
            platformId: 'chatgpt',
            conversationUrl: 'https://arena.ai/c/saved-arena-conv',
            pageTitle: 'Conversación previa guardada',
            capturedAt: '2026-10-19T18:00:00.000Z',
            messages: [
              { role: 'user', text: 'Pregunta de sesión anterior' },
              { role: 'assistant', text: 'Respuesta larga guardada: ' + 'A'.repeat(420) + ' FIN_COMPLETO' },
            ],
          }],
          canResume: true,
        })
      }
      if (url.pathname === '/api/workspace/instance-context/handoff') {
        const instanceId = url.searchParams.get('instanceId') || ''
        const conversationId = url.searchParams.get('conversationId') || ''
        const mode = url.searchParams.get('mode') || 'compact-bar'
        const targetInstanceId = url.searchParams.get('targetInstanceId') || ''
        const objective = url.searchParams.get('objective') || ''
        handoffRequests.push({ instanceId, mode, targetInstanceId, objective, ...(conversationId ? { conversationId } : {}) } as any)
        const text = `[RELEVO VERIFICADO ${mode}] origen=${instanceId} conv=${conversationId || 'default'} destino=${targetInstanceId} obj=${objective} [LITERAL COMPLETO]`
        return Response.json({
          text,
          charCount: text.length,
          canvasTitle: `[Relevo ${instanceId}] Continuar en ${targetInstanceId || 'destino'}`,
          canvasDescription: text,
        })
      }
      if (url.pathname === '/api/workspace/canvas/tasks' && request.method === 'POST') {
        const body = await request.json() as { title: string; description: string }
        canvasTaskPosts.push(body)
        return Response.json({ task: { id: 'T-101', title: body.title, description: body.description, status: 'pending' } })
      }
      if (url.pathname === '/api/workspace/instance-chat/context') {
        const requestedConv = url.searchParams.get('conversationId') || ''
        if (requestedConv && typeof instanceChatContextFixture.byConversation === 'object' && instanceChatContextFixture.byConversation) {
          const map = instanceChatContextFixture.byConversation as Record<string, Record<string, unknown>>
          if (map[requestedConv]) {
            return Response.json(map[requestedConv])
          }
        }
        return Response.json(instanceChatContextFixture)
      }
      if (url.pathname === '/api/workspace/instance-chat') {
        if (request.method === 'GET') {
          const instanceId = url.searchParams.get('instanceId') || ''
          const conversationId = url.searchParams.get('conversationId') || 'main'
          return Response.json({ messages: messages.get(`${instanceId}\0${conversationId}`) || [] })
        }
        const body = await request.json() as {
          instanceId: string
          text: string
          conversationId: string
          expectedModel?: string
        }
        sent.push(body)
        const assistantText = body.instanceId === 'local-antigravity-coordinator'
          ? 'Ya revisé el estado y continuaré con el siguiente paso.'
          : 'Respuesta fixture'
        const key = `${body.instanceId}\0${body.conversationId}`
        const history = [
          { id: 'user-1', instanceId: body.instanceId, conversationId: body.conversationId, role: 'user', text: body.text, timestamp: 1 },
          {
            id: 'assistant-1',
            instanceId: body.instanceId,
            conversationId: body.conversationId,
            role: 'assistant',
            text: assistantText,
            ...(body.expectedModel ? { model: body.expectedModel } : {}),
            ...(body.instanceId === 'local-antigravity-coordinator' ? { platformId: 'antigravity' } : {}),
            timestamp: 2,
          },
        ]
        messages.set(key, history)
        return Response.json({ ok: true, response: assistantText, messages: history })
      }
      if (url.pathname === '/api/workspace/sentinel-chat') {
        if (request.method === 'GET') {
          if (failSentinelHistoryRequest) return Response.json({ error: 'History fixture unavailable' }, { status: 503 })
          return Response.json({ messages: sentinelThread })
        }
        const body = await request.json() as { text: string }
        sentinelChats.push(body.text)
        if (body.text.startsWith('LENTO_SIMULADO')) {
          sentinelThread.push({ id: 'slow-user-'+sentinelThread.length, instanceId: 'sentinel', conversationId: 'main', role: 'user', text: body.text, timestamp: Date.now() })
          await new Promise(resolve => setTimeout(resolve, 1500))
          sentinelThread.push({ id: 'slow-assistant-'+sentinelThread.length, instanceId: 'sentinel', conversationId: 'main', role: 'assistant', text: 'Respuesta tardía simulada', timestamp: Date.now() })
          return Response.json({ messages: sentinelThread })
        }
        if (body.text.startsWith('FALLO_SIMULADO')) {
          return Response.json({ error: 'Fallo simulado del envío' }, { status: 500 })
        }
        sentinelThread.push(
          { id: 'sentinel-user-'+sentinelThread.length, instanceId: 'sentinel', conversationId: 'main', role: 'user', text: body.text, timestamp: Date.now() },
          { id: 'sentinel-assistant-'+sentinelThread.length, instanceId: 'sentinel', conversationId: 'main', role: 'assistant', text: 'Hola. Puedo conversar y explicar las acciones disponibles de Sentinel.', timestamp: Date.now() },
        )
        const launchProposal = /lanz|inici|despl/i.test(body.text)
          ? {
            target: 'relay',
            platformId: 'chatgpt',
            count: 1,
            purpose: 'agent',
            registerAsWorkspaceWorker: true,
            memoryApprovalRequired: true,
          }
          : null
        return Response.json({ messages: sentinelThread, ...(launchProposal?{launchProposal}:{}) })
      }
      if (url.pathname === '/api/workspace/sentinel-chat/event' && request.method === 'POST') {
        const body=await request.json() as {text:string}
        sentinelThread.push({
          id:'sentinel-status-'+sentinelThread.length,instanceId:'sentinel',conversationId:'main',
          role:'status',text:body.text,timestamp:Date.now(),
        })
        return Response.json({messages:sentinelThread})
      }
      if (url.pathname === '/api/launch' && request.method === 'POST') {
        const body=await request.json() as Record<string,unknown>
        confirmedSentinelLaunches.push(body)
        return Response.json({
          operation:{id:body.requestId,status:'succeeded',createdAt:Date.now(),target:'relay',platformId:body.platformId},
        },{status:202})
      }
      if (url.pathname === '/api/launch-operations') {
        return Response.json({
          operation:{id:url.searchParams.get('id'),status:'succeeded',createdAt:Date.now(),target:'relay',platformId:'chatgpt'},
        })
      }
      const file = url.searchParams.get('view') === 'canvas' ? 'workspace-canvas.html' : 'workspace.html'
      return new Response(readFileSync(join(base, file)), {
        headers: { 'content-type': 'text/html; charset=utf-8' },
      })
    },
  })
  browser = await puppeteer.launch({
    executablePath,
    headless: true,
    args: ['--disable-background-networking', '--disable-sync', '--no-first-run'],
  })
}, 30000)

afterAll(async () => {
  await browser?.close()
  await server?.stop(true)
})

describe('Workspace instance chat experience', () => {
  test('shows a usable Arena Master as ready without claiming authentication', async () => {
    masterSessionsFixture = [{
      id: 'arena-master',
      name: 'Arena Master',
      platformId: 'arena',
      active: true,
      authenticated: true,
      canConverse: true,
      authenticationState: 'unverified',
      debugPort: 9426,
    }]
    try {
      for (const canvas of [false, true]) {
        const page = await browser.newPage()
        try {
          await page.evaluateOnNewDocument(() => {
            class LocalWebSocket {
              readyState = 0
              onopen: (() => void) | null = null
              onclose: (() => void) | null = null
              onmessage: ((event: { data: string }) => void) | null = null
              constructor() {
                setTimeout(() => {
                  this.readyState = 1
                  this.onopen?.()
                }, 0)
              }
              send() {}
              close() {
                this.readyState = 3
                this.onclose?.()
              }
            }
            Object.defineProperty(window, 'WebSocket', { configurable: true, value: LocalWebSocket })
          })
          await page.goto(`http://127.0.0.1:${server.port}/${canvas ? '?view=canvas' : ''}`)
          await page.waitForFunction(() => [...document.querySelectorAll<HTMLElement>('.panel')].some(panel =>
            panel.querySelector('.panel-name')?.textContent?.includes('Arena Master') &&
            panel.querySelector('.panel-status')?.textContent?.includes('Direct Chat disponible'),
          ))
          const status = await page.evaluate(() => {
            const panel = [...document.querySelectorAll<HTMLElement>('.panel')].find(item =>
              item.querySelector('.panel-name')?.textContent?.includes('Arena Master'),
            )
            const badge = panel?.querySelector<HTMLElement>('.panel-status')
            return { text: badge?.textContent, className: badge?.className }
          })
          expect(status.text).toBe('Direct Chat disponible; autenticación no verificada')
          expect(status.className).toContain('ok')
        } finally {
          await page.close()
        }
      }
    } finally {
      masterSessionsFixture = []
    }
  })

  test('shows a usable Use AI Master as ready without claiming authentication', async () => {
    masterSessionsFixture = [{
      id: 'useai-master',
      name: 'Use AI Master',
      platformId: 'useai',
      active: true,
      authenticated: false,
      canConverse: true,
      authenticationState: 'unverified',
      debugPort: 9427,
    }]
    try {
      for (const canvas of [false, true]) {
        sent.length = 0
        messages.clear()
        const page = await browser.newPage()
        try {
          await page.evaluateOnNewDocument(() => {
            class LocalWebSocket {
              readyState = 0
              onopen: (() => void) | null = null
              onclose: (() => void) | null = null
              onmessage: ((event: { data: string }) => void) | null = null
              constructor() {
                setTimeout(() => {
                  this.readyState = 1
                  this.onopen?.()
                }, 0)
              }
              send() {}
              close() {
                this.readyState = 3
                this.onclose?.()
              }
            }
            Object.defineProperty(window, 'WebSocket', { configurable: true, value: LocalWebSocket })
          })
          await page.goto(`http://127.0.0.1:${server.port}/${canvas ? '?view=canvas' : ''}`)
          await page.waitForFunction(() => [...document.querySelectorAll<HTMLElement>('.panel')].some(panel =>
            panel.querySelector('.panel-name')?.textContent?.includes('Use AI Master') &&
            panel.querySelector('.panel-status')?.textContent?.includes('Use AI listo'),
          ))
          const status = await page.evaluate(() => {
            const panel = [...document.querySelectorAll<HTMLElement>('.panel')].find(item =>
              item.querySelector('.panel-name')?.textContent?.includes('Use AI Master'),
            )
            const badge = panel?.querySelector<HTMLElement>('.panel-status')
            return { text: badge?.textContent, className: badge?.className }
          })
          expect(status.text).toBe('Use AI listo; autenticación no verificada')
          expect(status.className).toContain('ok')
          await page.waitForFunction(() => document.querySelector('#conn')?.textContent === 'Conectado')
          const destinationOption = await page.$eval('#destination', select => {
            const option = [...(select as HTMLSelectElement).options].find(item => item.value === 'master:useai-master')
            return { disabled: option?.disabled, text: option?.textContent }
          })
          expect(destinationOption.disabled).toBe(false)
          expect(destinationOption.text).toContain('composer disponible; autenticación no verificada')
          await page.evaluate(() => {
            const destination = document.querySelector<HTMLSelectElement>('#destination')!
            destination.value = 'master:useai-master'
            destination.dispatchEvent(new Event('change', { bubbles: true }))
            const prompt = document.querySelector<HTMLInputElement>('#prompt')!
            prompt.value = 'Mensaje fixture a Use AI'
            document.querySelector<HTMLButtonElement>('#inputbar button[onclick="send()"]')!.click()
          })
          await page.waitForFunction(() => document.querySelector<HTMLInputElement>('#prompt')?.value === '')
          expect(sent).toContainEqual({
            instanceId: 'master-session:useai-master',
            text: 'Mensaje fixture a Use AI',
            conversationId: 'main',
          })
          await page.waitForFunction(() => {
            const card = document.querySelector<HTMLElement>(
              '.workspace-instance.master[data-roster-key="master:useai-master"]',
            )
            const input = card?.querySelector<HTMLTextAreaElement>('.instance-chat-input')
            return card?.querySelector<HTMLElement>('.instance-status')?.textContent
                ?.includes('Use AI listo') === true &&
              card.querySelector<HTMLElement>('.instance-status')?.classList.contains('ok') === true &&
              input !== null && input !== undefined && !input.disabled
          })
          const compactStatus = await page.$eval(
            '.workspace-instance.master[data-roster-key="master:useai-master"]',
            card => ({
              text: card.querySelector('.instance-status')?.textContent,
              inputDisabled: (card.querySelector('.instance-chat-input') as HTMLTextAreaElement).disabled,
            }),
          )
          expect(compactStatus.text).toBe('Use AI listo; autenticación no verificada')
          expect(compactStatus.inputDisabled).toBe(false)
        } finally {
          await page.close()
        }
      }
    } finally {
      masterSessionsFixture = []
    }
  })

  test('reveals an active Use AI compact card on first visit and preserves an explicitly hidden roster', async () => {
    masterSessionsFixture = [{
      id: 'useai-master',
      name: 'Use AI Master',
      platformId: 'useai',
      active: true,
      authenticated: false,
      canConverse: true,
      authenticationState: 'unverified',
      debugPort: 9427,
    }]
    try {
      for (const hidden of [false, true]) {
        const page = await browser.newPage()
        try {
          await page.evaluateOnNewDocument((persistHidden: boolean) => {
            try {
              localStorage.setItem('openmcp-workspace-layout-v1', JSON.stringify(
                persistHidden
                  ? { __preset: 'conversation', 'instance-roster': { hidden: true } }
                  : {},
              ))
            } catch {}
            class LocalWebSocket {
              readyState = 0
              onopen: (() => void) | null = null
              onclose: (() => void) | null = null
              onmessage: ((event: { data: string }) => void) | null = null
              constructor() {
                setTimeout(() => {
                  this.readyState = 1
                  this.onopen?.()
                }, 0)
              }
              send() {}
              close() {}
            }
            Object.defineProperty(window, 'WebSocket', { configurable: true, value: LocalWebSocket })
          }, hidden)
          await page.goto(`http://127.0.0.1:${server.port}/`)
          await page.waitForFunction(() => document.querySelector('#conn')?.textContent === 'Conectado')
          await page.waitForFunction(() => {
            const roster = document.querySelector<HTMLElement>('#instance-roster')?.closest<HTMLElement>('.wl-component')
            const card = document.querySelector<HTMLElement>(
              '.workspace-instance.master[data-roster-key="master:useai-master"]',
            )
            const chat = card?.querySelector<HTMLElement>('.instance-chat-panel')
            return roster !== null && roster !== undefined && card !== null && chat !== null && chat !== undefined &&
              (roster.hidden || chat.dataset.contextReady === 'true')
          })
          const result = await page.$eval('#instance-roster', roster => {
            const component = roster.closest<HTMLElement>('.wl-component')
            const card = roster.querySelector<HTMLElement>(
              '.workspace-instance.master[data-roster-key="master:useai-master"]',
            )
            const chat = card?.querySelector<HTMLElement>('.instance-chat-panel')
            return {
              componentHidden: component?.hidden,
              cardVisible: Boolean(card && card.getClientRects().length),
              contextReady: chat?.dataset.contextReady,
              inputDisabled: chat?.querySelector<HTMLTextAreaElement>('.instance-chat-input')?.disabled,
            }
          })
          expect(result.componentHidden).toBe(hidden)
          expect(result.cardVisible).toBe(!hidden)
          if (!hidden) {
            expect(result.contextReady).toBe('true')
            expect(result.inputDisabled).toBe(false)
          }
        } finally {
          await page.close()
        }
      }
    } finally {
      masterSessionsFixture = []
    }
  })

  for (const canvas of [false, true]) {
    test(`keeps the draft in the Sentinel card when sending fails (${canvas ? 'Canvas' : 'Clásica'})`, async () => {
      sentinelChats.length = 0
      sentinelThread.length = 0
      const page = await browser.newPage()
      try {
        await page.evaluateOnNewDocument(() => {
          class LocalWebSocket {
            readyState = 0
            onopen: (() => void) | null = null
            onclose: (() => void) | null = null
            onmessage: ((event: { data: string }) => void) | null = null
            constructor() {
              setTimeout(() => {
                this.readyState = 1
                this.onopen?.()
              }, 0)
            }
            send() {}
            close() {}
          }
          Object.defineProperty(window, 'WebSocket', { configurable: true, value: LocalWebSocket })
        })
        await page.goto(`http://127.0.0.1:${server.port}/${canvas ? '?view=canvas' : ''}`)
        await page.waitForFunction(() => document.querySelector('#conn')?.textContent === 'Conectado')
        await page.waitForFunction(() => document.querySelector('[data-sentinel-chat-status]')
          ?.textContent?.includes('Historial local del proyecto') === true)
        await page.evaluate(() => {
          const prompt = document.querySelector<HTMLTextAreaElement>('[data-sentinel-chat-input]')!
          prompt.value = 'FALLO_SIMULADO borrador importante'
          prompt.closest('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
        })
        await page.waitForFunction(() => document.querySelector('[data-sentinel-chat-status]')
          ?.textContent?.includes('Error de conversación') === true)
        expect(await page.$eval('[data-sentinel-chat-input]', element => (element as HTMLTextAreaElement).value))
          .toBe('FALLO_SIMULADO borrador importante')
        expect(sentinelChats).toEqual(['FALLO_SIMULADO borrador importante'])
      } finally {
        await page.close()
      }
    })
  }

  for (const canvas of [false, true]) {
    test(`Sentinel status indicator reflects the real chat state (${canvas ? 'Canvas' : 'Clásica'})`, async () => {
      sentinelChats.length = 0
      sentinelThread.length = 0
      const page = await browser.newPage()
      const allStates = (text: string) => page.evaluate((expected: string) => {
        const nodes = [...document.querySelectorAll('[data-sentinel-state]')]
        return nodes.length > 0 && nodes.every(node => node.textContent === expected)
      }, text)
      try {
        await page.evaluateOnNewDocument(() => {
          class LocalWebSocket {
            readyState = 0
            onopen: (() => void) | null = null
            onclose: (() => void) | null = null
            onmessage: ((event: { data: string }) => void) | null = null
            constructor() {
              setTimeout(() => {
                this.readyState = 1
                this.onopen?.()
              }, 0)
            }
            send() {}
            close() {}
          }
          Object.defineProperty(window, 'WebSocket', { configurable: true, value: LocalWebSocket })
        })
        await page.goto(`http://127.0.0.1:${server.port}/${canvas ? '?view=canvas' : ''}`)
        await page.waitForFunction(() => document.querySelector('#conn')?.textContent === 'Conectado')
        await page.waitForFunction(() => document.querySelector('[data-sentinel-chat-status]')
          ?.textContent?.includes('Historial local del proyecto') === true)
        expect(await allStates('Listo')).toBe(true)
        await page.evaluate(() => {
          const prompt = document.querySelector<HTMLTextAreaElement>('[data-sentinel-chat-input]')!
          prompt.value = 'FALLO_SIMULADO estado del indicador'
          prompt.closest('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
        })
        await page.waitForFunction(() => document.querySelector('[data-sentinel-chat-status]')
          ?.textContent?.includes('Error de conversación') === true)
        expect(await allStates('Error')).toBe(true)
      } finally {
        await page.close()
      }
    })
  }

  for (const canvas of [false, true]) {
    test(`Sentinel card is readable and separate from the technical monitor (${canvas ? 'Canvas' : 'Clásica'})`, async () => {
      sentinelChats.length = 0
      sentinelThread.length = 0
      sentinelThread.push(
        { id: 'readable-user', instanceId: 'sentinel', conversationId: 'main', role: 'user', text: 'Mensaje de lectura', timestamp: 1 },
        { id: 'readable-assistant', instanceId: 'sentinel', conversationId: 'main', role: 'assistant', text: 'Respuesta de lectura', timestamp: 2 },
      )
      const page = await browser.newPage()
      try {
        await page.evaluateOnNewDocument(() => {
          class LocalWebSocket {
            readyState = 0
            onopen: (() => void) | null = null
            onclose: (() => void) | null = null
            onmessage: ((event: { data: string }) => void) | null = null
            constructor() {
              setTimeout(() => {
                this.readyState = 1
                this.onopen?.()
              }, 0)
            }
            send() {}
            close() {}
          }
          Object.defineProperty(window, 'WebSocket', { configurable: true, value: LocalWebSocket })
        })
        await page.goto(`http://127.0.0.1:${server.port}/${canvas ? '?view=canvas' : ''}`)
        await page.waitForFunction(() => document.querySelector('[data-sentinel-chat-history]')
          ?.textContent?.includes('Respuesta de lectura') === true)
        const metrics = await page.evaluate(() => {
          const px = (element: Element | null, property: 'fontSize' | 'maxHeight') =>
            element ? parseFloat(getComputedStyle(element)[property]) : 0
          return {
            message: px(document.querySelector('[data-sentinel-chat-history] .instance-chat-message.assistant'), 'fontSize'),
            historyMaxHeight: px(document.querySelector('[data-sentinel-chat-history]'), 'maxHeight'),
            note: px(document.querySelector('.sentinel-chat-note'), 'fontSize'),
            status: px(document.querySelector('[data-sentinel-chat-status]'), 'fontSize'),
            monitorTitle: document.querySelector('[data-sentinel-monitor-title]')?.textContent ?? null,
          }
        })
        expect(metrics.message).toBeGreaterThanOrEqual(12)
        expect(metrics.historyMaxHeight).toBeGreaterThanOrEqual(280)
        expect(metrics.note).toBeGreaterThanOrEqual(11)
        expect(metrics.status).toBeGreaterThanOrEqual(11)
        expect(metrics.monitorTitle).toContain('Monitor técnico')
      } finally {
        await page.close()
      }
    })
  }

  for (const canvas of [false, true]) {
    test(`warns about a slow Sentinel reply and checks the history without resending (${canvas ? 'Canvas' : 'Clásica'})`, async () => {
      sentinelChats.length = 0
      sentinelThread.length = 0
      const page = await browser.newPage()
      try {
        await page.evaluateOnNewDocument(() => {
          Object.defineProperty(window, 'SENTINEL_SLOW_AFTER_MS', { configurable: true, value: 300 })
          class LocalWebSocket {
            readyState = 0
            onopen: (() => void) | null = null
            onclose: (() => void) | null = null
            onmessage: ((event: { data: string }) => void) | null = null
            constructor() {
              setTimeout(() => {
                this.readyState = 1
                this.onopen?.()
              }, 0)
            }
            send() {}
            close() {}
          }
          Object.defineProperty(window, 'WebSocket', { configurable: true, value: LocalWebSocket })
        })
        await page.goto(`http://127.0.0.1:${server.port}/${canvas ? '?view=canvas' : ''}`)
        await page.waitForFunction(() => document.querySelector('#conn')?.textContent === 'Conectado')
        await page.waitForFunction(() => document.querySelector('[data-sentinel-chat-status]')
          ?.textContent?.includes('Historial local del proyecto') === true)
        await page.evaluate(() => {
          const prompt = document.querySelector<HTMLTextAreaElement>('[data-sentinel-chat-input]')!
          prompt.value = 'LENTO_SIMULADO consulta lenta'
          prompt.closest('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
        })
        await page.waitForFunction(() => document.querySelector('[data-sentinel-slow-notice]')
          ?.textContent?.includes('más de lo normal') === true)
        expect(sentinelChats).toEqual(['LENTO_SIMULADO consulta lenta'])
        await page.click('[data-sentinel-check-history]')
        await page.waitForFunction(() => document.querySelector('[data-sentinel-check-result]')
          ?.textContent?.includes('Historial comprobado') === true)
        expect(sentinelChats).toEqual(['LENTO_SIMULADO consulta lenta'])
        await page.waitForFunction(() => document.querySelector('[data-sentinel-chat-status]')
          ?.textContent?.includes('Respuesta recibida') === true)
        expect(await page.$('[data-sentinel-slow-notice]')).toBeNull()
      } finally {
        await page.close()
      }
    })
  }

  for (const canvas of [false, true]) {
    test(`firstvisit: the Sentinel card is visible without a saved layout (${canvas ? 'Canvas' : 'Clásica'})`, async () => {
      sentinelThread.length = 0
      const page = await browser.newPage()
      try {
        await page.evaluateOnNewDocument(() => {
          try {
            localStorage.removeItem('openmcp-workspace-layout-v1')
            localStorage.removeItem('workspace-view')
          } catch {}
          class LocalWebSocket {
            readyState = 0
            onopen: (() => void) | null = null
            onclose: (() => void) | null = null
            onmessage: ((event: { data: string }) => void) | null = null
            constructor() {
              setTimeout(() => {
                this.readyState = 1
                this.onopen?.()
              }, 0)
            }
            send() {}
            close() {}
          }
          Object.defineProperty(window, 'WebSocket', { configurable: true, value: LocalWebSocket })
        })
        await page.goto(`http://127.0.0.1:${server.port}/${canvas ? '?view=canvas' : ''}`)
        await page.waitForFunction(() => document.querySelector('#conn')?.textContent === 'Conectado')
        await page.waitForFunction(() => document.querySelector('.wl-component') !== null)
        const visible = await page.evaluate(() =>
          [...document.querySelectorAll('[data-sentinel-chat-input]')]
            .some(node => (node as HTMLElement).offsetParent !== null))
        expect(visible).toBe(true)
      } finally {
        await page.close()
      }
    })
  }

  for (const canvas of [false, true]) {
    test(`authorlabels: each Sentinel bubble says who is speaking (${canvas ? 'Canvas' : 'Clásica'})`, async () => {
      sentinelThread.length = 0
      sentinelThread.push(
        { id: 'author-user', instanceId: 'sentinel', conversationId: 'main', role: 'user', text: 'Pregunta de autor', timestamp: 1 },
        { id: 'author-assistant', instanceId: 'sentinel', conversationId: 'main', role: 'assistant', text: 'Respuesta de autor', timestamp: 2 },
      )
      const page = await browser.newPage()
      try {
        await page.evaluateOnNewDocument(() => {
          class LocalWebSocket {
            readyState = 0
            onopen: (() => void) | null = null
            onclose: (() => void) | null = null
            onmessage: ((event: { data: string }) => void) | null = null
            constructor() {
              setTimeout(() => {
                this.readyState = 1
                this.onopen?.()
              }, 0)
            }
            send() {}
            close() {}
          }
          Object.defineProperty(window, 'WebSocket', { configurable: true, value: LocalWebSocket })
        })
        await page.goto(`http://127.0.0.1:${server.port}/${canvas ? '?view=canvas' : ''}`)
        await page.waitForFunction(() => document.querySelector('[data-sentinel-chat-history]')
          ?.textContent?.includes('Respuesta de autor') === true)
        const authors = await page.evaluate(() => {
          const history = document.querySelector('[data-sentinel-chat-history]')!
          const label = (selector: string) =>
            history.querySelector(selector + ' [data-sentinel-author]')?.textContent ?? null
          return { user: label('.instance-chat-message.user'), assistant: label('.instance-chat-message.assistant') }
        })
        expect(authors.user).toBe('Tú')
        expect(authors.assistant).toBe('Sentinel')
      } finally {
        await page.close()
      }
    })
  }

  for (const canvas of [false, true]) {
    test(`approvals: the Sentinel card says what needs confirmation (${canvas ? 'Canvas' : 'Clásica'})`, async () => {
      sentinelThread.length = 0
      const page = await browser.newPage()
      try {
        await page.evaluateOnNewDocument(() => {
          try {
            localStorage.removeItem('openmcp-workspace-layout-v1')
            localStorage.removeItem('workspace-view')
          } catch {}
        })
        await page.goto(`http://127.0.0.1:${server.port}/${canvas ? '?view=canvas' : ''}`)
        await page.waitForFunction(() => document.querySelector('.wl-component') !== null)
        const result = await page.evaluate(() => {
          const notes = [...document.querySelectorAll<HTMLElement>('[data-sentinel-approvals]')]
          return {
            forms: document.querySelectorAll('[data-sentinel-chat-form]').length,
            notes: notes.length,
            visible: notes.filter(node => node.offsetParent !== null).length,
            texts: notes.map(node => node.textContent ?? ''),
            sizes: notes.map(node => parseFloat(getComputedStyle(node).fontSize)),
          }
        })
        expect(result.forms).toBeGreaterThan(0)
        expect(result.notes).toBe(result.forms)
        expect(result.visible).toBeGreaterThanOrEqual(1)
        for (const text of result.texts) {
          expect(text).toContain('confirmación')
          expect(text).toContain('lanzar')
          expect(text).toContain('Pedir sugerencia')
          expect(text).toContain('Revisar chat con Sentinel')
        }
        for (const size of result.sizes) expect(size).toBeGreaterThanOrEqual(11)
      } finally {
        await page.close()
      }
    })
  }

  test('shows the same Sentinel thread after switching to Canvas with the in-page button', async () => {
    sentinelChats.length = 0
    sentinelThread.length = 0
    sentinelThread.push(
      { id: 'canvas-switch-user', instanceId: 'sentinel', conversationId: 'main', role: 'user', text: 'Mensaje previo del hilo', timestamp: 1 },
      { id: 'canvas-switch-assistant', instanceId: 'sentinel', conversationId: 'main', role: 'assistant', text: 'Respuesta previa del hilo', timestamp: 2 },
    )
    const page = await browser.newPage()
    try {
      await page.evaluateOnNewDocument(() => {
        class LocalWebSocket {
          readyState = 0
          onopen: (() => void) | null = null
          onclose: (() => void) | null = null
          onmessage: ((event: { data: string }) => void) | null = null
          constructor() {
            setTimeout(() => {
              this.readyState = 1
              this.onopen?.()
            }, 0)
          }
          send() {}
          close() {}
        }
        Object.defineProperty(window, 'WebSocket', { configurable: true, value: LocalWebSocket })
      })
      await page.goto(`http://127.0.0.1:${server.port}/`)
      await page.waitForFunction(() => document.querySelector('#conn')?.textContent === 'Conectado')
      await page.waitForFunction(() => document.querySelector('#classic-b-sentinel [data-sentinel-chat-history]')
        ?.textContent?.includes('Respuesta previa del hilo') === true)
      await page.click('#btn-canvas')
      const canvasThread = await page.evaluate(() =>
        document.querySelector('#canvas-b-sentinel [data-sentinel-chat-history]')?.textContent ?? null)
      expect(canvasThread).not.toBeNull()
      expect(canvasThread).toContain('Mensaje previo del hilo')
      expect(canvasThread).toContain('Respuesta previa del hilo')
    } finally {
      await page.evaluate(() => localStorage.removeItem('workspace-view')).catch(() => undefined)
      await page.close()
    }
  })

  for (const canvas of [false, true]) {
    test(`shows and restores the persistent Sentinel conversation (${canvas ? 'Canvas' : 'Clásica'})`, async () => {
      sentinelChats.length = 0
      sentinelThread.length = 0
      const page = await browser.newPage()
      try {
        await page.evaluateOnNewDocument(() => {
          class LocalWebSocket {
            readyState = 0
            onopen: (() => void) | null = null
            onclose: (() => void) | null = null
            onmessage: ((event: { data: string }) => void) | null = null
            constructor() {
              Object.defineProperty(window, '__workspaceSocket', { configurable: true, value: this })
              setTimeout(() => {
                this.readyState = 1
                this.onopen?.()
              }, 0)
            }
            send() {}
            close() {}
          }
          Object.defineProperty(window, 'WebSocket', { configurable: true, value: LocalWebSocket })
        })
        await page.goto(`http://127.0.0.1:${server.port}/${canvas ? '?view=canvas' : ''}`)
        await page.waitForFunction(() => document.querySelector('#conn')?.textContent === 'Conectado')
        await page.evaluate(() => {
          let confirmationCount = 0
          window.confirm = () => {
            confirmationCount++
            return false
          }
          Reflect.set(window, '__confirmationCount', () => confirmationCount)
          const prompt = document.querySelector<HTMLTextAreaElement>('[data-sentinel-chat-input]')!
          prompt.value = 'Hola Sentinel, ¿qué puedes hacer?'
          const form=prompt.closest('form')!
          form.dispatchEvent(new Event('submit',{bubbles:true,cancelable:true}))
        })
        await page.waitForFunction(() => document.body.textContent
          ?.includes('Puedo conversar y explicar las acciones disponibles de Sentinel.') === true)

        expect(sentinelChats).toEqual(['Hola Sentinel, ¿qué puedes hacer?'])
        const result = await page.evaluate(() => ({
          confirmationCount: (Reflect.get(window, '__confirmationCount') as () => number)(),
          conversation: document.body.textContent || '',
        }))
        expect(result.confirmationCount).toBe(0)
        expect(result.conversation).toContain('Hola Sentinel, ¿qué puedes hacer?')
        expect(result.conversation).not.toContain('[Sugerencia sobre el mensaje seleccionado]')
        expect(sentinelThread.map(message=>message.role)).toEqual(['user','assistant'])
        await page.reload()
        await page.waitForFunction(() => document.querySelector('[data-sentinel-chat-history]')?.textContent
          ?.includes('Hola Sentinel, ¿qué puedes hacer?') === true)
        expect(await page.$eval('[data-sentinel-chat-history]',element=>element.textContent))
          .toContain('Puedo conversar y explicar las acciones disponibles de Sentinel.')
      } finally {
        await page.close()
      }
    })
  }

  for (const canvas of [false, true]) {
    test(`requires confirmation for a Sentinel-proposed launch (${canvas ? 'Canvas' : 'Clásica'})`, async () => {
      sentinelThread.length=0
      confirmedSentinelLaunches.length=0
      const page=await browser.newPage()
      try{
        await page.evaluateOnNewDocument(()=>{
          class LocalWebSocket {
            readyState=0
            onopen:(()=>void)|null=null
            onclose:(()=>void)|null=null
            onmessage:((event:{data:string})=>void)|null=null
            constructor(){setTimeout(()=>{this.readyState=1;this.onopen?.()},0)}
            send(){}
            close(){}
          }
          Object.defineProperty(window,'WebSocket',{configurable:true,value:LocalWebSocket})
        })
        await page.goto(`http://127.0.0.1:${server.port}/${canvas?'?view=canvas':''}`)
        await page.waitForFunction(()=>document.querySelector('#conn')?.textContent==='Conectado')
        await page.evaluate(() => Reflect.get(window, 'workspaceLayout').preset('work'))
        await page.waitForFunction(() => [...document.querySelectorAll<HTMLElement>('[data-sentinel-chat-history]')]
          .some(history => history.getClientRects().length > 0))
        await page.evaluate(()=>{
          ;(window as any).__confirmMessages=[]
          window.confirm=(message)=>{(window as any).__confirmMessages.push(message);return true}
          const input=document.querySelector<HTMLTextAreaElement>('[data-sentinel-chat-input]')!
          input.value='Lanza un Relay ChatGPT'
          input.closest('form')!.dispatchEvent(new Event('submit',{bubbles:true,cancelable:true}))
        })
        await page.waitForSelector('.sentinel-launch-proposal button')
        expect(confirmedSentinelLaunches).toHaveLength(0)
        await page.evaluate(()=>{
          const button=[...document.querySelectorAll<HTMLButtonElement>('.sentinel-launch-proposal button')]
            .find(item=>item.getClientRects().length>0)
          if(!button)throw new Error('Visible confirmation action was not rendered.')
          button.click()
        })
        await page.waitForFunction(()=>document.querySelector('[data-sentinel-chat-status]')?.textContent
          ?.includes('Lanzamiento completado')===true)
        expect(confirmedSentinelLaunches).toHaveLength(1)
        expect(confirmedSentinelLaunches[0]).toMatchObject({
          target:'relay',platformId:'chatgpt',count:1,purpose:'agent',registerAsWorkspaceWorker:true,
          memoryApprovalRequired:true,allowLowMemoryLaunch:true,
        })
        expect(await page.evaluate(()=>((window as any).__confirmMessages as string[]).join('\n')))
          .toContain('Memoria libre aproximada')
        expect(sentinelThread.at(-1)?.role).toBe('status')
        expect(sentinelThread.at(-1)?.text).toContain('Lanzamiento completado')
      }finally{await page.close()}
    })
  }

  for (const canvas of [false, true]) {
    test(`Orchestrator card shows a dedicated coordinator launch action (${canvas ? 'Canvas' : 'Clásica'})`, async () => {
      const page = await browser.newPage()
      try {
        await page.evaluateOnNewDocument(() => {
          class LocalWebSocket {
            readyState = 0
            onopen: (() => void) | null = null
            onclose: (() => void) | null = null
            onmessage: ((event: { data: string }) => void) | null = null
            constructor() { setTimeout(() => { this.readyState = 1; this.onopen?.() }, 0) }
            send() {}
            close() {}
          }
          Object.defineProperty(window, 'WebSocket', { configurable: true, value: LocalWebSocket })
        })
        await page.goto(`http://127.0.0.1:${server.port}/${canvas ? '?view=canvas' : ''}`)
        await page.waitForFunction(() => document.querySelector('#conn')?.textContent === 'Conectado')
        await page.evaluate(() => {
          const buttons = [...document.querySelectorAll<HTMLButtonElement>(
            '[data-orchestrator-panel] .orchestrator-launch',
          )].filter(button => button.getClientRects().length > 0)
          if (buttons.length !== 1 || buttons[0]?.textContent?.trim() !== 'Iniciar coordinador') {
            throw new Error('Expected one visible, dedicated coordinator launch action.')
          }
          buttons[0]!.click()
        })
        await page.waitForSelector('#launch-title')
        expect(await page.$eval('#launch-title', node => node.textContent)).toBe('Iniciar coordinador')
        expect(await page.$eval('#launch-coordinator', node => (node as HTMLSelectElement).value)).toBe('web')
        expect(await page.$eval('#launch-count', node => (node as HTMLInputElement).value)).toBe('0')
      } finally {
        await page.close()
      }
    })
  }

  for (const canvas of [false, true]) {
    test(`requires confirmation for an Orchestrator worker proposal (${canvas ? 'Canvas' : 'Clásica'})`, async () => {
      confirmedSentinelLaunches.length = 0
      const page = await browser.newPage()
      try {
        await page.evaluateOnNewDocument(() => {
          class LocalWebSocket {
            readyState = 0
            onopen: (() => void) | null = null
            onclose: (() => void) | null = null
            onmessage: ((event: { data: string }) => void) | null = null
            constructor() { setTimeout(() => { this.readyState = 1; this.onopen?.() }, 0) }
            send() {}
            close() {}
          }
          Object.defineProperty(window, 'WebSocket', { configurable: true, value: LocalWebSocket })
        })
        await page.goto(`http://127.0.0.1:${server.port}/${canvas ? '?view=canvas' : ''}`)
        await page.waitForFunction(() => document.querySelector('#conn')?.textContent === 'Conectado')
        await page.evaluate(() => {
          ;(window as any).__confirmMessages = []
          window.confirm = message => {
            ;(window as any).__confirmMessages.push(message)
            return true
          }
          ;(window as any).handleOrchestratorUpdate({
            taskId: 'task-proposal-fixture',
            type: 'launch-proposal',
            orchestratorBrain: 'api',
            request: 'Preparar nuevos workers.',
            agentId: 'orchestrator-api',
            proposal: { platformId: 'chatgpt', count: 2 },
          })
        })
        await page.waitForSelector('[data-orchestrator-panel] .sentinel-launch-proposal')
        expect(confirmedSentinelLaunches).toHaveLength(0)
        expect(await page.$$('[data-orchestrator-panel] .sentinel-launch-proposal button')).toHaveLength(0)
        await page.evaluate(() => {
          ;(window as any).handleOrchestratorUpdate({
            taskId: 'task-proposal-fixture',
            type: 'task-finished',
            orchestratorBrain: 'api',
            agentId: 'orchestrator-api',
            status: 'complete',
          })
        })
        await page.waitForSelector('[data-orchestrator-panel] .sentinel-launch-proposal button')
        await page.evaluate(() => {
          const button = [...document.querySelectorAll<HTMLButtonElement>(
            '[data-orchestrator-panel] .sentinel-launch-proposal button',
          )].find(item => item.getClientRects().length > 0)
          if (!button) throw new Error('Visible Orchestrator confirmation action was not rendered.')
          button.click()
        })
        await page.waitForFunction(() => document.querySelector('[data-orchestrator-history-status]')
          ?.textContent?.includes('Lanzamiento completado') === true)
        expect(confirmedSentinelLaunches).toHaveLength(1)
        expect(confirmedSentinelLaunches[0]).toMatchObject({
          target: 'relay',
          platformId: 'chatgpt',
          count: 2,
          purpose: 'agent',
          registerAsWorkspaceWorker: true,
          memoryApprovalRequired: true,
          allowLowMemoryLaunch: true,
        })
        expect(await page.evaluate(() =>
          ((window as any).__confirmMessages as string[]).join('\n'),
        )).toContain('Memoria libre aproximada')
      } finally {
        await page.close()
      }
    })
  }

  for (const canvas of [false, true]) {
    test(`keeps the Sentinel card usable when history is unavailable (${canvas ? 'Canvas' : 'Clásica'})`, async () => {
      sentinelThread.length = 0
      failSentinelHistoryRequest = true
      const page = await browser.newPage()
      try {
        await page.evaluateOnNewDocument(() => {
          class LocalWebSocket {
            readyState = 0
            onopen: (() => void) | null = null
            onclose: (() => void) | null = null
            onmessage: ((event: { data: string }) => void) | null = null
            constructor() {
              setTimeout(() => {
                this.readyState = 1
                this.onopen?.()
              }, 0)
            }
            send() {}
            close() {}
          }
          Object.defineProperty(window, 'WebSocket', { configurable: true, value: LocalWebSocket })
        })
        await page.goto(`http://127.0.0.1:${server.port}/${canvas ? '?view=canvas' : ''}`)
        await page.waitForFunction(() => document.querySelector('[data-sentinel-chat-status]')?.textContent
          ?.includes('Puedes enviar un mensaje nuevo.') === true)
        expect(await page.$eval('[data-sentinel-chat-send]', button => (button as HTMLButtonElement).disabled))
          .toBe(false)
        await page.evaluate(() => {
          const input = document.querySelector<HTMLTextAreaElement>('[data-sentinel-chat-input]')!
          input.value = 'Saludo desde la tarjeta'
          input.closest('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
        })
        await page.waitForFunction(() => document.querySelector('[data-sentinel-chat-history]')?.textContent
          ?.includes('Puedo conversar y explicar las acciones disponibles de Sentinel.') === true)
        expect(sentinelChats).toContain('Saludo desde la tarjeta')
      } finally {
        failSentinelHistoryRequest = false
        await page.close()
      }
    })
  }

  for (const canvas of [false, true]) {
    test(`sends from the bottom composer with Workspace WebSocket disconnected (${canvas ? 'Canvas' : 'Clásica'})`, async () => {
      sentinelThread.length = 0
      sentinelChats.length = 0
      const page = await browser.newPage()
      try {
        await page.evaluateOnNewDocument(() => {
          class LocalWebSocket {
            readyState = 0
            onopen: (() => void) | null = null
            onclose: (() => void) | null = null
            onmessage: ((event: { data: string }) => void) | null = null
            constructor() {
              Reflect.set(window, '__workspaceSocket', this)
              setTimeout(() => {
                this.readyState = 1
                this.onopen?.()
              }, 0)
            }
            send() {}
            close() {
              this.readyState = 3
              this.onclose?.()
            }
          }
          Object.defineProperty(window, 'WebSocket', { configurable: true, value: LocalWebSocket })
        })
        await page.goto(`http://127.0.0.1:${server.port}/${canvas ? '?view=canvas' : ''}`)
        await page.waitForFunction(() => document.querySelector('#conn')?.textContent === 'Conectado')
        await page.evaluate(() => {
          Reflect.get(window, '__workspaceSocket').close()
          const destination = document.querySelector<HTMLSelectElement>('#destination')!
          destination.value = 'sentinel'
          destination.dispatchEvent(new Event('change', { bubbles: true }))
          const prompt = document.querySelector<HTMLInputElement>('#prompt')!
          prompt.value = 'Saludo desde el compositor inferior'
          document.querySelector<HTMLButtonElement>('#inputbar button[onclick="send()"]')!.click()
        })
        await page.waitForFunction(() => document.querySelector('[data-sentinel-chat-history]')?.textContent
          ?.includes('Puedo conversar y explicar las acciones disponibles de Sentinel.') === true)
        expect(sentinelChats).toEqual(['Saludo desde el compositor inferior'])
        expect(await page.$eval('#conn', element => element.textContent)).toBe('Desconectado')
      } finally {
        await page.close()
      }
    })
  }

  for (const canvas of [false, true]) {
    test(`recovers context from the exact instance card (${canvas ? 'Canvas' : 'Clásica'})`, async () => {
      instanceContextRequests.length = 0
      const page = await browser.newPage()
      try {
        await page.evaluateOnNewDocument(() => {
          class LocalWebSocket {
            readyState = 0
            onopen: (() => void) | null = null
            onclose: (() => void) | null = null
            onmessage: ((event: { data: string }) => void) | null = null
            constructor() {
              setTimeout(() => {
                this.readyState = 1
                this.onopen?.()
              }, 0)
            }
            send() {}
            close() {}
          }
          Object.defineProperty(window, 'WebSocket', { configurable: true, value: LocalWebSocket })
        })
        await page.goto(`http://127.0.0.1:${server.port}/${canvas ? '?view=canvas' : ''}`)
        await page.waitForFunction(() => document.querySelector('#conn')?.textContent === 'Conectado')
        const card = '.workspace-instance[data-instance-id="relay-fixture"]'
        await page.waitForSelector(card)
        expect(await page.$eval(card, node => node.getAttribute('data-platform-id'))).toBe('chatgpt')
        expect(await page.$eval(card, node => node.getAttribute('data-session-mode'))).toBe('authenticated')
        expect(await page.$eval(`${card} .instance-facts`, node => node.textContent)).toContain('worker-chatgpt')

        await page.click(`${card} .instance-context-recovery`)
        await page.waitForFunction(() =>
          [...document.querySelectorAll<HTMLElement>('.session-context-panel')]
            .some(panel => panel.classList.contains('open') &&
              panel.closest('.panel')?.id.endsWith('p-relay-fixture') &&
              panel.textContent?.includes('Investigación separada')),
        )
        expect(instanceContextRequests).toEqual(['relay-fixture'])
        const recoveredContext = await page.$eval(
          '.session-context-panel.open',
          node => node.textContent || '',
        )
        expect(recoveredContext).toContain('worker-chatgpt · chatgpt')
        expect(recoveredContext).toContain('Plan original')
        expect(recoveredContext).toContain('Investigación separada')
      } finally {
        await page.close()
      }
    })
  }

  for (const canvas of [false, true]) {
    test(`sends and reflects the response in the exact instance card (${canvas ? 'Canvas' : 'Clásica'})`, async () => {
      messages.clear()
      sent.length = 0
      const page = await browser.newPage()
      try {
        await page.setViewport({ width: 1440, height: 1000 })
        await page.evaluateOnNewDocument(() => {
          class LocalWebSocket {
            readyState = 0
            onopen: (() => void) | null = null
            onclose: (() => void) | null = null
            onmessage: ((event: { data: string }) => void) | null = null
            constructor() {
              Object.defineProperty(window, '__workspaceSocket', { configurable: true, value: this })
              setTimeout(() => {
                this.readyState = 1
                this.onopen?.()
              }, 0)
            }
            send() {}
            close() {
              this.readyState = 3
              this.onclose?.()
            }
          }
          Object.defineProperty(window, 'WebSocket', { configurable: true, value: LocalWebSocket })
        })
        await page.goto(`http://127.0.0.1:${server.port}/${canvas ? '?view=canvas' : ''}`)
        await page.waitForSelector('.instance-chat-panel')
        await page.waitForFunction(() => [...document.querySelectorAll<HTMLElement>('.instance-chat-panel')]
          .some(panel => panel.dataset.instanceChatId === 'relay-fixture' && panel.dataset.contextReady === 'true'))
        await page.evaluate(() => Reflect.get(window, 'workspaceLayout').preset('work'))
        await page.waitForFunction(() => [...document.querySelectorAll<HTMLElement>('.instance-chat-panel')]
          .some(panel => panel.dataset.instanceChatId === 'relay-fixture' && panel.getClientRects().length > 0))
        expect(await page.evaluate(() => [...document.querySelectorAll<HTMLElement>('.instance-chat-panel')]
          .some(panel => panel.dataset.instanceChatId === 'relay-fixture' && panel.getClientRects().length > 0))).toBe(true)
        await page.evaluate(() => {
          const panel = [...document.querySelectorAll<HTMLElement>('.instance-chat-panel')]
            .find(element => element.dataset.instanceChatId === 'relay-fixture' && element.getClientRects().length > 0)
          if (!panel) throw new Error('No visible instance chat card was rendered.')
          const input = panel.querySelector<HTMLTextAreaElement>('.instance-chat-input')!
          input.value = 'Continúa este trabajo'
          input.dispatchEvent(new Event('input', { bubbles: true }))
          panel.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
        })
        await page.waitForFunction(() =>
          [...document.querySelectorAll('.instance-chat-history')]
            .some(history => history.textContent?.includes('Respuesta fixture')),
        )

        expect(sent).toEqual([{
          instanceId: 'relay-fixture',
          text: 'Continúa este trabajo',
          conversationId: 'chat-fixture',
        }])
        const historyText = await page.evaluate(() =>
          document.querySelector<HTMLElement>('[data-instance-chat-id="relay-fixture"] .instance-chat-history')?.textContent)
        expect(historyText).toContain('Continúa este trabajo')
        expect(historyText).toContain('Respuesta fixture')
        expect(historyText).toContain('Respuesta reconocida desde la aplicación web')
        expect(historyText).toContain('Conversación web observada')
        await page.locator('[data-instance-launch-history] summary').click()
        await page.waitForFunction(() =>
          document.querySelector('[data-instance-launch-history-list]')?.textContent
            ?.includes('Respuesta de lanzamiento fixture') === true,
        )
      } finally {
        await page.close()
      }
    })
  }

  test('keeps sending disabled when the instance conversation cannot be identified', async () => {
    sent.length = 0
    messages.set('relay-fixture\0main', [{
      id: 'legacy-main',
      instanceId: 'relay-fixture',
      conversationId: 'main',
      role: 'error',
      text: 'Error histórico sin asociación',
      timestamp: 1,
    }])
    instanceChatContextFixture = {
      ready: false,
      reason: 'La instancia está desconectada; abre esta tarjeta para reconectarla.',
      unassociatedConversations: [{
        tabUrl: 'https://chatgpt.com/c/ambiguous-chat',
        tabTitle: 'Actividad visible no asociada',
        capturedAt: '2026-11-01T14:00:00.000Z',
        messages: [{ role: 'assistant', text: 'Respuesta vista en navegador pero sin identidad segura' }],
      }],
    }
    const page = await browser.newPage()
    try {
      await page.evaluateOnNewDocument(() => {
        class LocalWebSocket {
          readyState = 0
          onopen: (() => void) | null = null
          onclose: (() => void) | null = null
          onmessage: ((event: { data: string }) => void) | null = null
          constructor() {
            setTimeout(() => {
              this.readyState = 1
              this.onopen?.()
            }, 0)
          }
          send() {}
          close() {
            this.readyState = 3
            this.onclose?.()
          }
        }
        Object.defineProperty(window, 'WebSocket', { configurable: true, value: LocalWebSocket })
      })
      await page.goto(`http://127.0.0.1:${server.port}/`)
      await page.waitForFunction(() => {
        const panel = document.querySelector<HTMLElement>('[data-instance-chat-id="relay-fixture"]')
        return panel?.dataset.contextReady === 'false'
      })
      const state = await page.evaluate(() => {
        const panel = document.querySelector<HTMLElement>('[data-instance-chat-id="relay-fixture"]')
        if (!panel) throw new Error('The Relay fixture card was not rendered.')
        return {
          inputDisabled: panel.querySelector<HTMLTextAreaElement>('.instance-chat-input')!.disabled,
          sendDisabled: panel.querySelector<HTMLButtonElement>('.instance-chat-send[type="submit"]')!.disabled,
          status: panel.querySelector<HTMLElement>('.instance-chat-status')!.textContent || '',
        }
      })
      expect(state.inputDisabled).toBe(true)
      expect(state.sendDisabled).toBe(true)
      expect(state.status).toContain('abre esta tarjeta')
      const history = await page.$eval(
        '[data-instance-chat-id="relay-fixture"] .instance-chat-history',
        element => ({
          text: element.textContent || '',
          unmarkedErrors: [...element.querySelectorAll('.instance-chat-message.error')]
            .filter(message => !message.classList.contains('legacy')).length,
        }),
      )
      expect(history.text).toContain('Historial antiguo “main” sin asociación segura')
      expect(history.text).toContain('Error histórico sin asociación')
      expect(history.text).toContain('Actividad web capturada; conversación no identificada')
      expect(history.text).toContain('Respuesta vista en navegador pero sin identidad segura')
      expect(history.unmarkedErrors).toBe(0)
      expect(sent).toEqual([])
    } finally {
      messages.delete('relay-fixture\0main')
      instanceChatContextFixture = {
        conversationId: 'chat-fixture',
        ready: true,
        observedMessages: [
          { role: 'user', text: 'Sigue el plan original' },
          { role: 'assistant', text: 'Respuesta reconocida desde la aplicación web' },
        ],
        observedCapturedAt: '2026-10-20T00:00:00.000Z',
      }
      await page.close()
    }
  })

  for (const canvas of [false, true]) {
    test(`shows coordinated task stages in the Orchestrator card (${canvas ? 'Canvas' : 'Clásica'})`, async () => {
      sentinelThread.length = 0
      const page = await browser.newPage()
      try {
        await page.evaluateOnNewDocument(() => {
          class LocalWebSocket {
            readyState = 0
            onopen: (() => void) | null = null
            onclose: (() => void) | null = null
            onmessage: ((event: { data: string }) => void) | null = null
            constructor() {
              setTimeout(() => {
                this.readyState = 1
                this.onopen?.()
              }, 0)
            }
            send() {}
            close() {}
          }
          Object.defineProperty(window, 'WebSocket', { configurable: true, value: LocalWebSocket })
        })
        await page.goto(`http://127.0.0.1:${server.port}/${canvas ? '?view=canvas' : ''}`)
        await page.waitForFunction(() => document.querySelector('#conn')?.textContent === 'Conectado')
        const bodySelector = canvas ? '#b-coordinator' : '#classic-b-coordinator'
        const sendEvent = async (event: Record<string, unknown>) => page.evaluate(
          ({ body, details }) => {
            const handle = Reflect.get(window, 'handle') as (message: unknown) => void
            const update = {
              type: 'orchestrator-update',
              timestamp: Date.now(),
              data: { taskId: 'coord-fixture', orchestratorBrain: 'api', ...details },
            }
            if (details.type === 'task-started') handle({ type: 'catchup', events: [update] })
            else handle(update)
            return document.querySelector(body)?.textContent ?? ''
          },
          { body: bodySelector, details: event },
        )

        await sendEvent({ type: 'task-started', agentId: 'orchestrator-api', request: 'Organiza esta tarea' })
        await sendEvent({ type: 'planning-started', agentId: 'orchestrator-api' })
        await sendEvent({ type: 'plan-ready', agentId: 'orchestrator-api', response: '<img src=x onerror=alert(1)> Plan de prueba' })
        await sendEvent({ type: 'worker-started', agentId: 'worker-fixture', prompt: 'Implementa el cambio' })
        await sendEvent({ type: 'worker-response', agentId: 'worker-fixture', response: 'Trabajo terminado' })
        await sendEvent({ type: 'review-started', agentId: 'orchestrator-api' })
        await sendEvent({ type: 'review-response', agentId: 'orchestrator-api', response: 'Revisión correcta' })
        const finalText = await sendEvent({ type: 'task-finished', agentId: 'orchestrator-api', status: 'complete' })

        expect(finalText).toContain('Plan de prueba')
        expect(finalText).toContain('worker-fixture')
        expect(finalText).toContain('Implementa el cambio')
        expect(finalText).toContain('Trabajo terminado')
        expect(finalText).toContain('Revisión correcta')
        expect(finalText).toContain('coord-fixture')
        expect(finalText).toContain('Organiza esta tarea')
        expect(await page.$(`${bodySelector} img`)).toBeNull()
        expect(await page.$eval(
          canvas ? '#p-coordinator [data-orchestrator-status]' : '#classic-p-coordinator [data-orchestrator-status]',
          node => node.textContent,
        )).toBe('API · Completada')

        await sendEvent({
          type: 'task-started',
          taskId: 'coordinator-chat-fixture',
          orchestratorBrain: 'web',
          agentId: 'relay-primary',
          request: 'Ayúdame a ordenar la idea antes de lanzar workers',
        })
        await sendEvent({
          type: 'direct-response',
          taskId: 'coordinator-chat-fixture',
          orchestratorBrain: 'web',
          agentId: 'relay-primary',
          response: 'Primero aclaremos el objetivo; todavía no hacen falta workers.',
        })
        await sendEvent({
          type: 'task-finished',
          taskId: 'coordinator-chat-fixture',
          orchestratorBrain: 'web',
          agentId: 'relay-primary',
          status: 'complete',
        })
        const coordinatorChatText = await page.$eval(bodySelector, node =>
          Array.from(node.querySelectorAll('.orchestrator-run'))
            .find(run => run.textContent?.includes('coordinator-chat-fixture'))?.textContent ?? '',
        )
        expect(coordinatorChatText).toContain('Conversación directa con el coordinador')
        expect(coordinatorChatText).toContain('Primero aclaremos el objetivo')
        expect(coordinatorChatText).not.toContain('Plan')

        await sendEvent({ type: 'task-started', taskId: 'blocked-fixture', agentId: 'orchestrator-api' })
        await sendEvent({
          type: 'worker-blocked',
          taskId: 'blocked-fixture',
          agentId: 'worker-blocked',
          dependencies: ['worker-prerequisite'],
          reason: 'No se ejecutó porque la dependencia no terminó.',
        })
        const blockedText = await page.$eval(bodySelector, node => node.textContent)
        expect(blockedText).toContain('worker-blocked')
        expect(blockedText).toContain('Bloqueado')
        expect(blockedText).toContain('worker-prerequisite')
        expect(blockedText).toContain('No se ejecutó porque la dependencia no terminó.')

        await sendEvent({ type: 'task-started', taskId: 'failed-fixture', agentId: 'orchestrator-api' })
        await sendEvent({ type: 'worker-started', taskId: 'failed-fixture', agentId: 'worker-fixture', prompt: 'Encargo fallido' })
        await page.evaluate((body) => {
          const handle = Reflect.get(window, 'handle') as (message: unknown) => void
          handle({
            type: 'orchestrator-update',
            timestamp: Date.now(),
            data: { taskId: 'failed-fixture', orchestratorBrain: 'api', type: 'worker-error', agentId: 'worker-fixture', error: 'Fallo simulado' },
          })
          handle({
            type: 'orchestrator-update',
            timestamp: Date.now(),
            data: { taskId: 'failed-fixture', orchestratorBrain: 'api', type: 'task-finished', agentId: 'orchestrator-api', status: 'failed', error: 'No se pudo completar' },
          })
          return document.querySelector(body)?.textContent ?? ''
        }, bodySelector)
        const failedText = await page.$eval(bodySelector, node => node.textContent)
        expect(failedText).toContain('Fallo simulado')
        expect(failedText).toContain('No se pudo completar')
        expect(await page.$eval(
          canvas ? '#p-coordinator [data-orchestrator-status]' : '#classic-p-coordinator [data-orchestrator-status]',
          node => node.textContent,
        )).toBe('API · Fallida')

        await sendEvent({ type: 'task-started', taskId: 'uncertain-fixture', agentId: 'orchestrator-api' })
        await sendEvent({ type: 'worker-started', taskId: 'uncertain-fixture', agentId: 'worker-uncertain', prompt: 'Tarea de entrega incierta' })
        await page.evaluate(() => {
          const handle = Reflect.get(window, 'handle') as (message: unknown) => void
          handle({
            type: 'orchestrator-update',
            timestamp: Date.now(),
            data: {
              taskId: 'uncertain-fixture',
              orchestratorBrain: 'api',
              type: 'worker-uncertain',
              agentId: 'worker-uncertain',
              error: 'Inspecciona la conversación antes de reintentar.',
            },
          })
          handle({
            type: 'orchestrator-update',
            timestamp: Date.now(),
            data: {
              taskId: 'uncertain-fixture',
              orchestratorBrain: 'api',
              type: 'task-finished',
              agentId: 'orchestrator-api',
              status: 'partial',
            },
          })
        })
        const uncertainText = await page.$eval(bodySelector, node => node.textContent)
        expect(uncertainText).toContain('Entrega sin confirmar')
        expect(uncertainText).toContain('No se reenviará automáticamente')
        expect(uncertainText).toContain('Inspecciona la conversación antes de reintentar.')
      } finally {
        await page.close()
      }
    })
  }

  for (const canvas of [false, true]) {
    test(`restores a saved orchestrator execution on load (${canvas ? 'Canvas' : 'Clásica'})`, async () => {
      const time = '2026-10-23T16:00:00.000Z'
      orchestratorHistoryFixture = {
        captureEnabled: true,
        traces: [[
          { id: 'start', timestamp: time, type: 'task-started', source: 'workspace', role: 'orchestrator', platformId: 'chatgpt', taskId: 'saved-task', agentId: 'orchestrator-api', orchestratorBrain: 'api', text: 'Continúa la tarea guardada' },
          { id: 'plan-prompt', timestamp: time, type: 'agent-task', source: 'workspace', taskId: 'saved-task', agentId: 'orchestrator-api', text: 'Prompt interno de planificación' },
          { id: 'plan', timestamp: time, type: 'agent-message', source: 'workspace', taskId: 'saved-task', agentId: 'orchestrator-api', text: 'Plan recuperado' },
          { id: 'worker-prompt', timestamp: time, type: 'agent-task', source: 'web-relay', taskId: 'saved-task', agentId: 'worker-saved', text: 'Encargo guardado' },
          { id: 'worker-response', timestamp: time, type: 'agent-message', source: 'web-relay', taskId: 'saved-task', agentId: 'worker-saved', text: 'Respuesta guardada' },
          { id: 'blocked-prompt', timestamp: time, type: 'agent-task', source: 'web-relay', taskId: 'saved-task', agentId: 'worker-blocked', dependencyIds: ['worker-saved'], text: 'Encargo dependiente guardado' },
          { id: 'blocked-result', timestamp: time, type: 'agent-blocked', source: 'web-relay', taskId: 'saved-task', agentId: 'worker-blocked', dependencyIds: ['worker-saved'], text: 'No se ejecutó: la dependencia falló' },
          { id: 'uncertain-prompt', timestamp: time, type: 'agent-task', source: 'web-relay', taskId: 'saved-task', agentId: 'worker-uncertain', text: 'Encargo con entrega incierta' },
          { id: 'uncertain-result', timestamp: time, type: 'agent-uncertain', source: 'web-relay', taskId: 'saved-task', agentId: 'worker-uncertain', text: 'Entrega no confirmada; inspecciona su conversación antes de reintentar.' },
          { id: 'review-prompt', timestamp: time, type: 'agent-task', source: 'workspace', taskId: 'saved-task', agentId: 'orchestrator-api', text: 'Prompt interno de revisión' },
          { id: 'review', timestamp: time, type: 'agent-message', source: 'workspace', taskId: 'saved-task', agentId: 'orchestrator-api', text: 'Revisión recuperada' },
          { id: 'finish', timestamp: time, type: 'task-finished', source: 'workspace', taskId: 'saved-task', agentId: 'orchestrator-api', success: false, taskStatus: 'partial', text: '1 tarea quedó bloqueada por dependencias' },
        ]],
      }
      const page = await browser.newPage()
      try {
        await page.evaluateOnNewDocument(() => {
          class LocalWebSocket {
            readyState = 0
            onopen: (() => void) | null = null
            onclose: (() => void) | null = null
            onmessage: ((event: { data: string }) => void) | null = null
            constructor() {
              setTimeout(() => {
                this.readyState = 1
                this.onopen?.()
              }, 0)
            }
            send() {}
            close() {}
          }
          Object.defineProperty(window, 'WebSocket', { configurable: true, value: LocalWebSocket })
        })
        await page.goto(`http://127.0.0.1:${server.port}/${canvas ? '?view=canvas' : ''}`)
        const selector = canvas ? '#b-coordinator' : '#classic-b-coordinator'
        await page.waitForFunction(target =>
          document.querySelector(target)?.textContent?.includes('Revisión recuperada') === true,
        {}, selector)
        const text = await page.$eval(selector, node => node.textContent)
        expect(text).toContain('Guardada')
        expect(text).toContain('Continúa la tarea guardada')
        expect(text).toContain('Plan recuperado')
        expect(text).toContain('worker-saved')
        expect(text).toContain('Encargo guardado')
        expect(text).toContain('Respuesta guardada')
        expect(text).toContain('worker-blocked')
        expect(text).toContain('Bloqueado')
        expect(text).toContain('worker-saved')
        expect(text).toContain('No se ejecutó: la dependencia falló')
        expect(text).toContain('worker-uncertain')
        expect(text).toContain('Entrega sin confirmar')
        expect(text).toContain('No se reenviará automáticamente')
        expect(await page.$eval('[data-orchestrator-history-status]', node => node.textContent))
          .toContain('1 ejecuciones guardadas')
        expect(await page.$eval(
          canvas ? '#p-coordinator [data-orchestrator-status]' : '#classic-p-coordinator [data-orchestrator-status]',
          node => node.textContent,
        )).toBe('API · Completada parcialmente')
        await page.evaluate(async () => {
          window.confirm = () => true
          await (Reflect.get(window, 'clearWorkspaceContext') as () => Promise<void>)()
        })
        await page.waitForFunction(target => !document.querySelector(target)?.textContent?.includes('saved-task'),
          {}, selector)
        expect(await page.$eval('[data-orchestrator-history-status]', node => node.textContent))
          .toContain('todavía no hay ejecuciones')
      } finally {
        orchestratorHistoryFixture = { captureEnabled: false, traces: [] }
        await page.close()
      }
    })

    test(`restores an explicit failed result even when a plan exists (${canvas ? 'Canvas' : 'Clásica'})`, async () => {
      const time = '2026-10-23T16:00:00.000Z'
      orchestratorHistoryFixture = {
        captureEnabled: true,
        traces: [[
          { id: 'start', timestamp: time, type: 'task-started', source: 'workspace', role: 'orchestrator', platformId: 'chatgpt', taskId: 'failed-plan-task', agentId: 'orchestrator-web', orchestratorBrain: 'web', text: 'Tarea con plan inválido' },
          { id: 'plan-prompt', timestamp: time, type: 'agent-task', source: 'web-relay', taskId: 'failed-plan-task', agentId: 'orchestrator-web', text: 'Prompt de planificación' },
          { id: 'plan', timestamp: time, type: 'agent-message', source: 'web-relay', taskId: 'failed-plan-task', agentId: 'orchestrator-web', text: 'Respuesta que no contiene un plan válido' },
          { id: 'finish', timestamp: time, type: 'task-finished', source: 'workspace', taskId: 'failed-plan-task', agentId: 'orchestrator-web', success: false, taskStatus: 'failed', text: 'El plan no es válido' },
        ]],
      }
      const page = await browser.newPage()
      try {
        await page.evaluateOnNewDocument(() => {
          class LocalWebSocket {
            readyState = 0
            onopen: (() => void) | null = null
            onclose: (() => void) | null = null
            onmessage: ((event: { data: string }) => void) | null = null
            constructor() {
              setTimeout(() => {
                this.readyState = 1
                this.onopen?.()
              }, 0)
            }
            send() {}
            close() {}
          }
          Object.defineProperty(window, 'WebSocket', { configurable: true, value: LocalWebSocket })
        })
        await page.goto(`http://127.0.0.1:${server.port}/${canvas ? '?view=canvas' : ''}`)
        const selector = canvas ? '#p-coordinator [data-orchestrator-status]' : '#classic-p-coordinator [data-orchestrator-status]'
        await page.waitForFunction(target => document.querySelector(target)?.textContent?.includes('Fallida') === true,
          {}, selector)
        expect(await page.$eval(selector, node => node.textContent)).toBe('Web · Fallida')
      } finally {
        orchestratorHistoryFixture = { captureEnabled: false, traces: [] }
        await page.close()
      }
    })

    test(`does not present a trace without a saved close as active (${canvas ? 'Canvas' : 'Clásica'})`, async () => {
      const time = '2026-10-23T16:00:00.000Z'
      orchestratorHistoryFixture = {
        captureEnabled: true,
        traces: [[
          { id: 'start', timestamp: time, type: 'task-started', source: 'workspace', role: 'orchestrator', platformId: 'chatgpt', taskId: 'unfinished-task', agentId: 'orchestrator-web', orchestratorBrain: 'web', text: 'Tarea sin cierre registrado' },
        ]],
      }
      const page = await browser.newPage()
      try {
        await page.evaluateOnNewDocument(() => {
          class LocalWebSocket {
            readyState = 0
            onopen: (() => void) | null = null
            onclose: (() => void) | null = null
            onmessage: ((event: { data: string }) => void) | null = null
            constructor() {
              setTimeout(() => {
                this.readyState = 1
                this.onopen?.()
              }, 0)
            }
            send() {}
            close() {}
          }
          Object.defineProperty(window, 'WebSocket', { configurable: true, value: LocalWebSocket })
        })
        await page.goto(`http://127.0.0.1:${server.port}/${canvas ? '?view=canvas' : ''}`)
        const selector = canvas ? '#p-coordinator [data-orchestrator-status]' : '#classic-p-coordinator [data-orchestrator-status]'
        await page.waitForFunction(target => document.querySelector(target)?.textContent?.includes('Resultado no registrado') === true,
          {}, selector)
        expect(await page.$eval(selector, node => node.textContent)).toBe('Web · Resultado no registrado')
        expect(await page.$eval(selector, node => node.className)).toContain('off')
      } finally {
        orchestratorHistoryFixture = { captureEnabled: false, traces: [] }
        await page.close()
      }
    })
  }

  for (const canvas of [false, true]) {
    for (const brain of ['api', 'web'] as const) {
      test(`shows the selected ${brain.toUpperCase()} coordinator without Antigravity controls (${canvas ? 'Canvas' : 'Clásica'})`, async () => {
        localInstancesFixture = []
        localCoordinatorFixture = undefined
        orchestratorBrainFixture = brain
        localConversationListRequests = 0
        const page = await browser.newPage()
        try {
          await page.evaluateOnNewDocument(() => {
            class LocalWebSocket {
              readyState = 0
              onopen: (() => void) | null = null
              onclose: (() => void) | null = null
              onmessage: ((event: { data: string }) => void) | null = null
              constructor() {
                setTimeout(() => {
                  this.readyState = 1
                  this.onopen?.()
                }, 0)
              }
              send() {}
              close() {}
            }
            Object.defineProperty(window, 'WebSocket', { configurable: true, value: LocalWebSocket })
          })
          await page.goto(`http://127.0.0.1:${server.port}/${canvas ? '?view=canvas' : ''}`)
          await page.waitForFunction(() => document.querySelector('#conn')?.textContent === 'Conectado')
          const coordinatorCard = canvas ? '#p-coordinator' : '#classic-p-coordinator'
          const expectedStatus = brain === 'api'
            ? 'Coordinador API · sin actividad'
            : 'Coordinador web · sin actividad'
          await page.waitForFunction((selector, expected) =>
            document.querySelector(selector)?.textContent === expected,
          {}, `${coordinatorCard} [data-orchestrator-status]`, expectedStatus)
          expect(await page.$eval(
            `${coordinatorCard} [data-local-coordinator-session]`,
            node => (node as HTMLElement).hidden,
          )).toBe(true)
          expect(localConversationListRequests).toBe(0)
        } finally {
          orchestratorBrainFixture = 'api'
          await page.close()
        }
      })
    }
  }

  for (const canvas of [false, true]) {
    test(`hides Antigravity chat controls when its saved coordinator is not running (${canvas ? 'Canvas' : 'Clásica'})`, async () => {
      localCoordinatorFixture = {
        instanceId: 'local-antigravity-coordinator',
        conversationId: 'chat-coordinator',
        model: '',
      }
      localInstancesFixture = [{
        id: localCoordinatorFixture.instanceId,
        platformId: 'antigravity',
        platformName: 'Antigravity',
        status: 'stopped',
        workspaceWorker: false,
        attached: true,
      }]
      localConversationListRequests = 0
      const page = await browser.newPage()
      try {
        await page.evaluateOnNewDocument(() => {
          class LocalWebSocket {
            readyState = 0
            onopen: (() => void) | null = null
            onclose: (() => void) | null = null
            onmessage: ((event: { data: string }) => void) | null = null
            constructor() {
              setTimeout(() => {
                this.readyState = 1
                this.onopen?.()
              }, 0)
            }
            send() {}
            close() {}
          }
          Object.defineProperty(window, 'WebSocket', { configurable: true, value: LocalWebSocket })
        })
        await page.goto(`http://127.0.0.1:${server.port}/${canvas ? '?view=canvas' : ''}`)
        await page.waitForFunction(() => document.querySelector('#conn')?.textContent === 'Conectado')
        const coordinatorCard = canvas ? '#p-coordinator' : '#classic-p-coordinator'
        await page.waitForFunction(selector =>
          document.querySelector(selector)?.textContent === 'Antigravity local · no disponible',
        {}, `${coordinatorCard} [data-orchestrator-status]`)
        expect(await page.$eval(
          `${coordinatorCard} [data-local-coordinator-session]`,
          node => (node as HTMLElement).hidden,
        )).toBe(true)
        expect(await page.$eval(
          `${coordinatorCard} [data-local-coordinator-chat]`,
          node => (node as HTMLButtonElement).hidden,
        )).toBe(true)
      } finally {
        localCoordinatorFixture = undefined
        localInstancesFixture = []
        await page.close()
      }
    })
  }

  for (const canvas of [false, true]) {
    test(`recognizes local Antigravity and declares its direct controls (${canvas ? 'Canvas' : 'Clásica'})`, async () => {
      localInstancesFixture = [{
        id: 'local-antigravity-fixture',
        platformId: 'antigravity',
        platformName: 'Antigravity',
        status: 'ready',
        pid: 4321,
        workspaceWorker: false,
        attached: true,
      }]
      const page = await browser.newPage()
      try {
        await page.evaluateOnNewDocument(() => {
          class LocalWebSocket {
            readyState = 0
            onopen: (() => void) | null = null
            onclose: (() => void) | null = null
            onmessage: ((event: { data: string }) => void) | null = null
            constructor() {
              setTimeout(() => {
                this.readyState = 1
                this.onopen?.()
              }, 0)
            }
            send() {}
            close() {}
          }
          Object.defineProperty(window, 'WebSocket', { configurable: true, value: LocalWebSocket })
        })
        await page.goto(`http://127.0.0.1:${server.port}/${canvas ? '?view=canvas' : ''}`)
        await page.waitForFunction(() => document.querySelector('[data-roster-key="local:local-antigravity-fixture"]'))
        const facts = await page.$eval(
          '[data-roster-key="local:local-antigravity-fixture"] .instance-facts',
          node => node.textContent || '',
        )
        expect(facts).toContain('Aplicación local reconocida')
        expect(facts).toContain('identifica chats locales')
        expect(facts).toContain('verifica el modelo')
        expect(facts).toContain('refleja respuestas observadas')
      } finally {
        localInstancesFixture = []
        await page.close()
      }
    })
  }

  for (const canvas of [false, true]) {
    test(`lets Workspace chat with its local coordinator and reflects the exchange (${canvas ? 'Canvas' : 'Clásica'})`, async () => {
      sent.length = 0
      openedLocalConversations.length = 0
      localCoordinatorFixture = {
        instanceId: 'local-antigravity-coordinator',
        conversationId: 'chat-coordinator',
        model: 'Gemini 3.8 Flash Medium',
      }
      localInstancesFixture = [{
        id: localCoordinatorFixture.instanceId,
        platformId: 'antigravity',
        platformName: 'Antigravity',
        status: 'ready',
        pid: 4321,
        workspaceWorker: true,
        attached: true,
      }]
      const page = await browser.newPage()
      try {
        await page.evaluateOnNewDocument(() => {
          class LocalWebSocket {
            readyState = 0
            onopen: (() => void) | null = null
            onclose: (() => void) | null = null
            onmessage: ((event: { data: string }) => void) | null = null
            constructor() {
              setTimeout(() => {
                this.readyState = 1
                this.onopen?.()
              }, 0)
            }
            send() {}
            close() {}
          }
          Object.defineProperty(window, 'WebSocket', { configurable: true, value: LocalWebSocket })
        })
        await page.goto(`http://127.0.0.1:${server.port}/${canvas ? '?view=canvas' : ''}`)
        if (!canvas) {
          await page.evaluate(() => {
            document.querySelector<HTMLElement>('#view-classic')!.style.display='flex'
            document.querySelector<HTMLElement>('#view-canvas')!.style.display='none'
          })
        }
        await page.waitForFunction(() => document.querySelector('#conn')?.textContent === 'Conectado')
        const coordinatorButton=canvas
          ?'#p-coordinator [data-local-coordinator-chat]'
          :'#classic-p-coordinator [data-local-coordinator-chat]'
        await page.waitForFunction(selector =>
          document.querySelector<HTMLButtonElement>(selector)?.hidden===false,
        {}, coordinatorButton)
        await page.evaluate(selector => document.querySelector<HTMLButtonElement>(selector)?.click(), coordinatorButton)
        expect(await page.$eval('#destination', element => (element as HTMLSelectElement).value))
          .toBe('local:local-antigravity-coordinator')
        expect(await page.$eval('#destination', element => (element as HTMLSelectElement).selectedOptions[0]!.textContent!))
          .toContain('Gemini 3.8 Flash Medium')

        const coordinatorCard = canvas ? '#p-coordinator' : '#classic-p-coordinator'
        const modelSelect=`${coordinatorCard} [data-local-coordinator-model]`
        expect(await page.$eval(modelSelect, node => ({
          disabled:(node as HTMLSelectElement).disabled,
          cursor:getComputedStyle(node).cursor,
        }))).toEqual({disabled:true,cursor:'not-allowed'})
        expect(await page.$eval(
          `${coordinatorCard} [data-orchestrator-status]`,
          node => node.textContent || '',
        )).toBe('Antigravity local · verificar')
        expect(await page.$eval(
          `${coordinatorCard} [data-local-coordinator-input]`,
          node => (node as HTMLTextAreaElement).disabled,
        )).toBe(true)
        await page.$eval(`${coordinatorCard} [data-local-coordinator-refresh]`, button => {
          (button as HTMLButtonElement).click()
        })
        await page.waitForFunction(selector =>
          document.querySelector(selector)?.textContent?.includes('Chat verificado · Gemini 3.8 Flash Medium') === true,
        { timeout: 2000 }, `${coordinatorCard} [data-local-coordinator-runtime]`)
        expect(await page.$eval(
          `${coordinatorCard} [data-local-coordinator-runtime]`,
          node => node.textContent || '',
        )).toContain('Chat verificado · Gemini 3.8 Flash Medium')
        expect(await page.$eval(
          `${coordinatorCard} [data-orchestrator-status]`,
          node => node.textContent || '',
        )).toBe('Antigravity local · chat listo')
        expect(await page.$eval(
          `${coordinatorCard} [data-local-coordinator-conversation]`,
          node => (node as HTMLSelectElement).selectedOptions[0]?.textContent || '',
        )).toContain('Plan del proyecto')
        expect(await page.$eval(
          `${coordinatorCard} [data-local-coordinator-conversation]`,
          node => ({
            groups: Array.from(node.querySelectorAll('optgroup')).map(group => group.label),
            subagent: Array.from((node as HTMLSelectElement).options)
              .find(option => option.value === 'agent-chat')?.textContent,
          }),
        )).toMatchObject({
          groups: expect.arrayContaining(['Subagentes de Antigravity']),
          subagent: 'Subagente · research · Plan del proyecto',
        })
        expect(await page.$eval(
          `${coordinatorCard} [data-local-coordinator-model]`,
          node => Array.from((node as HTMLSelectElement).options).map(option => option.textContent),
        )).toContain('Claude Opus 4.6')
        await page.select(`${coordinatorCard} [data-local-coordinator-model]`, 'Claude Opus 4.6')
        await page.waitForFunction(selector =>
          document.querySelector(selector)?.textContent?.includes('Chat verificado · Claude Opus 4.6') === true,
        { timeout: 2000 }, `${coordinatorCard} [data-local-coordinator-runtime]`)
        expect(openedLocalConversations.at(-1)).toMatchObject({
          instanceId: 'local-antigravity-coordinator',
          conversationId: 'chat-coordinator',
          model: 'Claude Opus 4.6',
        })
        await page.select(`${coordinatorCard} [data-local-coordinator-model]`, 'Gemini 3.8 Flash Medium')
        await page.waitForFunction(selector =>
          document.querySelector(selector)?.textContent?.includes('Chat verificado · Gemini 3.8 Flash Medium') === true,
        { timeout: 2000 }, `${coordinatorCard} [data-local-coordinator-runtime]`)
        await page.select(`${coordinatorCard} [data-local-coordinator-conversation]`, 'chat-other-project')
        await page.waitForFunction(selector =>
          document.querySelector(selector)?.textContent?.includes('Antigravity · Otro proyecto') === true,
        { timeout: 2000 }, `${coordinatorCard} [data-local-coordinator-title]`)
        await page.select(`${coordinatorCard} [data-local-coordinator-conversation]`, 'chat-coordinator')
        await page.waitForFunction(selector =>
          document.querySelector(selector)?.textContent?.includes('Antigravity · Plan del proyecto') === true,
        { timeout: 2000 }, `${coordinatorCard} [data-local-coordinator-title]`)
        await page.select(`${coordinatorCard} [data-local-coordinator-conversation]`, 'new')
        await page.waitForFunction(selector =>
          document.querySelector(selector)?.textContent?.includes('elige un modelo') === true,
        { timeout: 2000 }, `${coordinatorCard} [data-local-coordinator-runtime]`)
        expect(await page.$eval(
          `${coordinatorCard} [data-local-coordinator-input]`,
          node => (node as HTMLTextAreaElement).disabled,
        )).toBe(true)
        await page.select(`${coordinatorCard} [data-local-coordinator-model]`, 'Gemini 3.8 Flash Medium')
        await page.waitForFunction(selector =>
          document.querySelector(selector)?.textContent?.includes('Chat verificado · Gemini 3.8 Flash Medium') === true,
        { timeout: 2000 }, `${coordinatorCard} [data-local-coordinator-runtime]`)
        expect(await page.$eval(
          `${coordinatorCard} [data-local-coordinator-input]`,
          node => (node as HTMLTextAreaElement).disabled,
        )).toBe(false)
        await page.select(`${coordinatorCard} [data-local-coordinator-conversation]`, 'chat-coordinator')
        await page.waitForFunction(selector =>
          document.querySelector(selector)?.textContent?.includes('Chat verificado · Gemini 3.8 Flash Medium') === true,
        { timeout: 2000 }, `${coordinatorCard} [data-local-coordinator-runtime]`)
        expect(await page.$eval(
          `${coordinatorCard} [data-local-coordinator-input]`,
          node => (node as HTMLTextAreaElement).disabled,
        )).toBe(false)
        await page.$eval(`${coordinatorCard} [data-local-coordinator-input]`, element => {
          (element as HTMLTextAreaElement).value = 'Continúa el trabajo desde Workspace'
          element.dispatchEvent(new Event('input', { bubbles: true }))
        })
        await page.$eval(`${coordinatorCard} [data-local-coordinator-form]`, form => {
          form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
        })
        const dispatchDeadline = Date.now() + 1500
        while (!sent.some(message => message.text === 'Continúa el trabajo desde Workspace') &&
          Date.now() < dispatchDeadline) {
          await new Promise(resolve => setTimeout(resolve, 20))
        }
        expect(sent.some(message => message.text === 'Continúa el trabajo desde Workspace')).toBe(true)
        expect(sent.at(-1)).toEqual({
          instanceId: 'local-antigravity-coordinator',
          text: 'Continúa el trabajo desde Workspace',
          conversationId: 'chat-coordinator',
          expectedModel: 'Gemini 3.8 Flash Medium',
        })

        await page.evaluate(() => {
          const receive = Reflect.get(window, 'receiveInstanceChatMessage') as (message: unknown) => void
          receive({
            id: 'coordinator-user-message',
            instanceId: 'local-antigravity-coordinator',
            conversationId: 'chat-coordinator',
            role: 'user',
            text: 'Continúa el trabajo desde Workspace',
            platformId: 'antigravity',
            model: 'Gemini 3.8 Flash Medium',
            timestamp: 1_800_000_000_001,
          })
          receive({
            id: 'coordinator-assistant-message',
            instanceId: 'local-antigravity-coordinator',
            conversationId: 'chat-coordinator',
            role: 'assistant',
            text: 'Ya revisé el estado y continuaré con el siguiente paso.',
            platformId: 'antigravity',
            model: 'Gemini 3.8 Flash Medium',
            timestamp: 1_800_000_000_002,
          })
        })
        const sharedMessages = canvas ? '#msgs' : '#classic-msgs'
        await page.waitForFunction(selector =>
          document.querySelector(selector)?.textContent?.includes('Ya revisé el estado y continuaré con el siguiente paso.') === true,
        { timeout: 2000 }, sharedMessages)
        const reflected = await page.$eval(sharedMessages, node => node.textContent || '')
        expect(reflected).toContain('[→ Orquestador local · Antigravity · Gemini 3.8 Flash Medium]')
        expect(reflected).toContain('[Orquestador local · Antigravity · Gemini 3.8 Flash Medium]')
        const activityText = await page.$eval(
          `${coordinatorCard} [data-local-coordinator-activity]`,
          node => node.textContent || '',
        )
        expect(activityText).toContain('Workspace: Continúa el trabajo desde Workspace')
        expect(activityText).toContain('Antigravity: Ya revisé el estado y continuaré con el siguiente paso.')
        expect(await page.$eval(
          `${coordinatorCard} [data-local-coordinator-status]`,
          node => node.textContent || '',
        )).toContain('respuesta observada y registrada')
        expect(await page.$eval(
          `${coordinatorCard} .orchestrator-local-activity-scope`,
          node => node.textContent || '',
        )).toContain('no se comparte ni se envía a otras instancias automáticamente')
        await page.evaluate(() => {
          const receive = Reflect.get(window, 'receiveInstanceChatMessage') as (message: unknown) => void
          receive({
            id: 'coordinator-pending-message',
            instanceId: 'local-antigravity-coordinator',
            conversationId: 'chat-coordinator',
            role: 'status',
            text: 'Antigravity sigue generando la respuesta.',
            responseState: 'pending',
            timestamp: 1_800_000_000_003,
          })
          receive({
            id: 'coordinator-error-message',
            instanceId: 'local-antigravity-coordinator',
            conversationId: 'chat-coordinator',
            role: 'error',
            text: 'La conexión CDP se interrumpió antes de confirmar la respuesta.',
            responseState: 'indeterminate',
            delivery: 'unknown',
            timestamp: 1_800_000_000_004,
          })
          receive({
            id: 'coordinator-model-mismatch',
            instanceId: 'local-antigravity-coordinator',
            conversationId: 'chat-coordinator',
            role: 'error',
            platformId: 'antigravity',
            text: 'This conversation was last verified with "Gemini 3.8 Flash Medium", but Antigravity currently shows "No Model Selected". Reload the conversation details before sending; no prompt was entered or sent.',
            delivery: 'not-sent',
            responseState: 'failed',
            timestamp: 1_800_000_000_005,
          })
        })
        const updatedActivity = await page.$eval(
          `${coordinatorCard} [data-local-coordinator-activity]`,
          node => node.textContent || '',
        )
        expect(updatedActivity).toContain('Actividad: Antigravity sigue generando la respuesta.')
        expect(updatedActivity).toContain('Error: La conexión CDP se interrumpió antes de confirmar la respuesta.')
        expect(updatedActivity).toContain('No enviado: el modelo seleccionado en Antigravity cambió.')
        expect(await page.$eval(
          `${coordinatorCard} .orchestrator-local-error-details`,
          node => node.textContent || '',
        )).toContain('No Model Selected')
        const sharedErrorText = await page.$eval(sharedMessages, node => node.textContent || '')
        expect(sharedErrorText).toContain('No enviado · Orquestador local · Antigravity')
        expect(sharedErrorText).not.toContain('no prompt was entered or sent')
        expect(await page.$eval(
          `${coordinatorCard} [data-local-coordinator-status]`,
          node => node.textContent || '',
        )).toBe('Última actividad registrada: error.')
      } finally {
        localInstancesFixture = []
        localCoordinatorFixture = undefined
        await page.close()
      }
    })
  }

  for (const canvas of [false, true]) {
    test(`loads and paginates Antigravity conversation context in the coordinator card (${canvas ? 'Canvas' : 'Clásica'})`, async () => {
      localCoordinatorFixture = {
        instanceId: 'local-antigravity-coordinator',
        conversationId: 'chat-coordinator',
        model: 'Gemini 3.8 Flash Medium',
      }
      localInstancesFixture = [{
        id: localCoordinatorFixture.instanceId,
        platformId: 'antigravity',
        platformName: 'Antigravity',
        status: 'ready',
        pid: 4321,
        workspaceWorker: true,
        attached: true,
      }]
      transcriptHistoryFixture = Array.from({ length: 55 }, (_, index) => ({
        id: `transcript-${index}`,
        conversationId: 'chat-coordinator',
        role: index % 2 ? 'assistant' : 'user',
        text: `Prior turn ${index}`,
        timestamp: 1_800_000_000_000 + index,
        source: 'antigravity',
        eventType: index % 2 ? 'GENERIC' : 'USER_INPUT',
      }))
      const page = await browser.newPage()
      try {
        await page.evaluateOnNewDocument(() => {
          class LocalWebSocket {
            readyState = 0
            onopen: (() => void) | null = null
            onclose: (() => void) | null = null
            onmessage: ((event: { data: string }) => void) | null = null
            constructor() {
              setTimeout(() => {
                this.readyState = 1
                this.onopen?.()
              }, 0)
            }
            send() {}
            close() {}
          }
          Object.defineProperty(window, 'WebSocket', { configurable: true, value: LocalWebSocket })
        })
        await page.goto(`http://127.0.0.1:${server.port}/${canvas ? '?view=canvas' : ''}`)
        if (!canvas) {
          await page.evaluate(() => {
            document.querySelector<HTMLElement>('#view-classic')!.style.display = 'flex'
            document.querySelector<HTMLElement>('#view-canvas')!.style.display = 'none'
          })
        }
        await page.waitForFunction(() => document.querySelector('#conn')?.textContent === 'Conectado', { timeout: 5000 })
        const coordinatorCard = canvas ? '#p-coordinator' : '#classic-p-coordinator'
        const historySelector = `${coordinatorCard} [data-local-coordinator-activity]`
        await page.waitForFunction(selector =>
          document.querySelector(selector)?.textContent?.includes('Prior turn 54') === true,
        { timeout: 5000 }, historySelector)
        const firstPage = await page.$eval(historySelector, node => node.textContent || '')
        expect(firstPage).toContain('Prior turn 5')
        expect(firstPage).toContain('Prior turn 54')
        const firstPageMessages = await page.$$eval(
          `${historySelector} .instance-chat-message[data-source="antigravity"]`,
          nodes => nodes.map(node => node.textContent || ''),
        )
        expect(firstPageMessages.some(message => message.endsWith(': Prior turn 4'))).toBe(false)
        expect(await page.$eval(
          `${coordinatorCard} [data-local-coordinator-context-source]`,
          node => node.textContent || '',
        )).toContain('Transcripción local de Antigravity · 55 mensajes registrados')
        const olderButton = `${coordinatorCard} [data-local-coordinator-history-older]`
        expect(await page.$eval(olderButton, node => (node as HTMLButtonElement).hidden)).toBe(false)
        await page.$eval(olderButton, button => (button as HTMLButtonElement).click())
        await page.waitForFunction(selector =>
          document.querySelector(selector)?.textContent?.includes('Prior turn 0') === true,
        { timeout: 5000 }, historySelector)
        const fullHistory = await page.$eval(historySelector, node => node.textContent || '')
        expect(fullHistory).toContain('Prior turn 0')
        expect(fullHistory).toContain('Prior turn 54')
        expect(await page.$eval(olderButton, node => (node as HTMLButtonElement).hidden)).toBe(true)
        expect(await page.$$eval(
          `${historySelector} [data-source="antigravity"]`,
          nodes => nodes.length,
        )).toBe(55)
      } finally {
        localCoordinatorFixture = undefined
        localInstancesFixture = []
        transcriptHistoryFixture = []
        await page.close()
      }
    })
  }

  for (const canvas of [false, true]) {
    test(`releases local coordinator controls after Antigravity verification fails (${canvas ? 'Canvas' : 'Clásica'})`, async () => {
      localCoordinatorFixture = {
        instanceId: 'local-antigravity-coordinator',
        conversationId: 'chat-coordinator',
        model: 'Gemini 3.8 Flash Medium',
      }
      localInstancesFixture = [{
        id: localCoordinatorFixture.instanceId,
        platformId: 'antigravity',
        platformName: 'Antigravity',
        status: 'ready',
        pid: 4321,
        workspaceWorker: true,
        attached: true,
      }]
      const page = await browser.newPage()
      try {
        await page.evaluateOnNewDocument(() => {
          const nativeSetTimeout = window.setTimeout.bind(window)
          window.setTimeout = ((handler: TimerHandler, timeout?: number, ...args: unknown[]) =>
            nativeSetTimeout(handler, timeout === 15000 ? 25 : timeout, ...args)) as typeof window.setTimeout
          class LocalWebSocket {
            readyState = 0
            onopen: (() => void) | null = null
            onclose: (() => void) | null = null
            onmessage: ((event: { data: string }) => void) | null = null
            constructor() {
              setTimeout(() => {
                this.readyState = 1
                this.onopen?.()
              }, 0)
            }
            send() {}
            close() {}
          }
          Object.defineProperty(window, 'WebSocket', { configurable: true, value: LocalWebSocket })
        })
        await page.goto(`http://127.0.0.1:${server.port}/${canvas ? '?view=canvas' : ''}`)
        await page.waitForFunction(() => document.querySelector('#conn')?.textContent === 'Conectado')
        const coordinatorCard = canvas ? '#p-coordinator' : '#classic-p-coordinator'
        const refresh = `${coordinatorCard} [data-local-coordinator-refresh]`
        await page.click(refresh)
        await page.waitForFunction(selector =>
          document.querySelector(selector)?.textContent?.includes('Chat verificado · Gemini 3.8 Flash Medium') === true,
        { timeout: 2000 }, `${coordinatorCard} [data-local-coordinator-runtime]`)

        failNextLocalConversationOpen = true
        await page.select(`${coordinatorCard} [data-local-coordinator-model]`, 'Claude Opus 4.6')
        await page.waitForFunction(selector =>
          document.querySelector(selector)?.textContent?.includes('No se pudo verificar Antigravity') === true,
        { timeout: 2000 }, `${coordinatorCard} [data-local-coordinator-status]`)
        expect(await page.$eval(
          `${coordinatorCard} [data-local-coordinator-model]`,
          node => (node as HTMLSelectElement).disabled,
        )).toBe(false)
        expect(await page.$eval(
          `${coordinatorCard} [data-local-coordinator-conversation]`,
          node => (node as HTMLSelectElement).disabled,
        )).toBe(false)
        expect(await page.$eval(
          `${coordinatorCard} [data-local-coordinator-refresh]`,
          node => (node as HTMLButtonElement).disabled,
        )).toBe(false)
        expect(await page.$eval(
          `${coordinatorCard} [data-local-coordinator-model]`,
          node => Array.from((node as HTMLSelectElement).options).map(option => option.textContent),
        )).toContain('Claude Opus 4.6')

        stallNextLocalConversationOpen = true
        await page.select(`${coordinatorCard} [data-local-coordinator-model]`, 'Claude Opus 4.6')
        await page.waitForFunction(selector =>
          document.querySelector(selector)?.textContent?.includes('superó 15 segundos') === true,
        { timeout: 2000 }, `${coordinatorCard} [data-local-coordinator-status]`)
        expect(await page.$eval(
          `${coordinatorCard} [data-local-coordinator-model]`,
          node => (node as HTMLSelectElement).disabled,
        )).toBe(false)
        expect(await page.$eval(
          `${coordinatorCard} [data-local-coordinator-conversation]`,
          node => (node as HTMLSelectElement).disabled,
        )).toBe(false)
      } finally {
        failNextLocalConversationOpen = false
        stallNextLocalConversationOpen = false
        localInstancesFixture = []
        localCoordinatorFixture = undefined
        await page.close()
      }
    })
  }

  test('ejecuta relevo inteligente hacia barras compactas, Sentinel y Lienzo sin sobrescribir barras bloqueadas ni borradores', async () => {
    handoffRequests.length = 0
    canvasTaskPosts.length = 0
    sentinelChats.length = 0
    const page = await browser.newPage()
    try {
      await page.setViewport({ width: 1440, height: 1000 })
      await page.evaluateOnNewDocument(() => {
        class LocalWebSocket {
          readyState = 0
          onopen: (() => void) | null = null
          onclose: (() => void) | null = null
          onmessage: ((event: { data: string }) => void) | null = null
          constructor() {
            setTimeout(() => {
              this.readyState = 1
              this.onopen?.()
            }, 0)
          }
          send() {}
          close() {}
        }
        Object.defineProperty(window, 'WebSocket', { configurable: true, value: LocalWebSocket })
      })
      await page.goto(`http://127.0.0.1:${server.port}/`)
      await page.waitForFunction(() => document.querySelector('#conn')?.textContent === 'Conectado')
      await page.waitForFunction(() => [...document.querySelectorAll<HTMLElement>('.instance-chat-panel')]
        .some(panel => panel.dataset.instanceChatId === 'relay-fixture' && panel.dataset.contextReady === 'true'))
      await page.evaluate(() => {
        document.querySelector<HTMLElement>('.workspace-instance[data-instance-id="relay-fixture"] .instance-context-recovery')?.click()
      })
      await page.waitForFunction(() =>
        [...document.querySelectorAll<HTMLElement>('.session-context-panel.open .session-intelligent-handoff')].length > 0,
      )

      await page.evaluate(() => {
        const box = document.querySelector<HTMLElement>('.session-context-panel.open .session-intelligent-handoff')!
        const obj = box.querySelector<HTMLInputElement>('[data-handoff-objective]')!
        obj.value = 'Evitar tocar src/services/webUI/WebUIServer.ts en paralelo'
        const targetSel = box.querySelector<HTMLSelectElement>('[data-handoff-target]')!
        targetSel.value = 'relay-fixture'
      })

      // 1. Verificar con Sentinel envía el paquete usando sendSentinelChatMessage(text, sentinelInput)
      await page.evaluate(() => {
        const buttons = [...document.querySelectorAll<HTMLButtonElement>('.session-context-panel.open .session-intelligent-handoff button')]
        buttons.find(b => b.textContent?.includes('Verificar con Sentinel'))?.click()
      })
      await page.waitForFunction(() =>
        document.querySelector('.session-context-panel.open .session-intelligent-handoff')?.textContent?.includes('Enviado a Sentinel') === true,
      )
      expect(sentinelChats.length).toBe(1)
      expect(sentinelChats[0]).toContain('[RELEVO VERIFICADO sentinel-verify]')

      // 2. Proteger borrador manual sin enviar en la barra destino
      await page.evaluate(() => {
        const panel = [...document.querySelectorAll<HTMLElement>('.instance-chat-panel')]
          .find(el => el.dataset.instanceChatId === 'relay-fixture')!
        const inp = panel.querySelector<HTMLTextAreaElement>('.instance-chat-input')!
        inp.value = 'Borrador manual del usuario'
        const buttons = [...document.querySelectorAll<HTMLButtonElement>('.session-context-panel.open .session-intelligent-handoff button')]
        buttons.find(b => b.textContent?.includes('Inyectar en barra destino'))?.click()
      })
      await page.waitForFunction(() =>
        document.querySelector('.session-context-panel.open .session-intelligent-handoff')?.textContent?.includes('borrador sin enviar') === true,
      )
      const keptDraft = await page.evaluate(() => {
        const panel = [...document.querySelectorAll<HTMLElement>('.instance-chat-panel')]
          .find(el => el.dataset.instanceChatId === 'relay-fixture')!
        return panel.querySelector<HTMLTextAreaElement>('.instance-chat-input')!.value
      })
      expect(keptDraft).toBe('Borrador manual del usuario')

      // 3. Proteger barra destino bloqueada (disabled)
      await page.evaluate(() => {
        const panel = [...document.querySelectorAll<HTMLElement>('.instance-chat-panel')]
          .find(el => el.dataset.instanceChatId === 'relay-fixture')!
        const inp = panel.querySelector<HTMLTextAreaElement>('.instance-chat-input')!
        inp.value = ''
        inp.disabled = true
        const buttons = [...document.querySelectorAll<HTMLButtonElement>('.session-context-panel.open .session-intelligent-handoff button')]
        buttons.find(b => b.textContent?.includes('Inyectar en barra destino'))?.click()
      })
      await page.waitForFunction(() =>
        document.querySelector('.session-context-panel.open .session-intelligent-handoff')?.textContent?.includes('Barra destino bloqueada') === true,
      )
      const disabledVal = await page.evaluate(() => {
        const panel = [...document.querySelectorAll<HTMLElement>('.instance-chat-panel')]
          .find(el => el.dataset.instanceChatId === 'relay-fixture')!
        return panel.querySelector<HTMLTextAreaElement>('.instance-chat-input')!.value
      })
      expect(disabledVal).toBe('')

      // 4. Inyectar en barra destino cuando está habilitada y libre
      await page.evaluate(() => {
        const panel = [...document.querySelectorAll<HTMLElement>('.instance-chat-panel')]
          .find(el => el.dataset.instanceChatId === 'relay-fixture')!
        const inp = panel.querySelector<HTMLTextAreaElement>('.instance-chat-input')!
        inp.disabled = false
        const buttons = [...document.querySelectorAll<HTMLButtonElement>('.session-context-panel.open .session-intelligent-handoff button')]
        buttons.find(b => b.textContent?.includes('Inyectar en barra destino'))?.click()
      })
      await page.waitForFunction(() =>
        document.querySelector('.session-context-panel.open .session-intelligent-handoff')?.textContent?.includes('Inyectado en') === true,
      )
      const injectedVal = await page.evaluate(() => {
        const panel = [...document.querySelectorAll<HTMLElement>('.instance-chat-panel')]
          .find(el => el.dataset.instanceChatId === 'relay-fixture')!
        return panel.querySelector<HTMLTextAreaElement>('.instance-chat-input')!.value
      })
      expect(injectedVal).toContain('[RELEVO VERIFICADO compact-bar]')

      // 5. Publicar alcance y tarea en el Lienzo compartido
      await page.evaluate(() => {
        const buttons = [...document.querySelectorAll<HTMLButtonElement>('.session-context-panel.open .session-intelligent-handoff button')]
        buttons.find(b => b.textContent?.includes('Pasar al Lienzo'))?.click()
      })
      await page.waitForFunction(() =>
        document.querySelector('.session-context-panel.open .session-intelligent-handoff')?.textContent?.includes('Publicado en el Lienzo compartido') === true,
      )
      expect(canvasTaskPosts.length).toBe(1)
      expect(canvasTaskPosts[0].title.length).toBeLessThanOrEqual(160)
      expect(canvasTaskPosts[0].description).toContain('[RELEVO VERIFICADO canvas-brief]')
    } finally {
      await page.close()
    }
  })

  test('permite alternar entre Seguir en vivo y Explorar en tarjeta y usar conversaciones reconocidas en relevos', async () => {
    handoffRequests.length = 0
    sentinelChats.length = 0
    const recognizedConversations = [
      {
        conversationId: 'chat-fixture',
        title: 'Auditoría en vivo',
        url: 'https://arena.ai/c/chat-fixture',
        messageCount: 2,
        isActiveInBrowser: true,
        isSelected: true,
        hasSnapshot: true,
        source: 'live-tab',
      },
      {
        conversationId: 'saved-arena-conv',
        title: 'Conversación previa guardada',
        url: 'https://arena.ai/c/saved-arena-conv',
        messageCount: 2,
        isActiveInBrowser: false,
        isSelected: false,
        hasSnapshot: true,
        source: 'persisted',
      },
      {
        conversationId: 'sidebar-only-conv',
        title: 'Idea en barra lateral',
        url: 'https://arena.ai/c/sidebar-only-conv',
        messageCount: 0,
        isActiveInBrowser: false,
        isSelected: false,
        hasSnapshot: false,
        source: 'sidebar',
      },
    ]
    instanceChatContextFixture = {
      activeConversationId: 'chat-fixture',
      conversationId: 'chat-fixture',
      ready: true,
      recognizedConversations,
      observedMessages: [
        { role: 'user', text: 'Sigue el plan original' },
        { role: 'assistant', text: 'Respuesta reconocida desde la aplicación web' },
      ],
      observedCapturedAt: '2026-10-20T00:00:00.000Z',
      byConversation: {
        'saved-arena-conv': {
          activeConversationId: 'chat-fixture',
          conversationId: 'saved-arena-conv',
          ready: false,
          recognizedConversations,
          observedMessages: [
            { role: 'user', text: 'Pregunta de sesión anterior' },
            { role: 'assistant', text: 'Respuesta guardada en disco de sesión anterior' },
          ],
          observedCapturedAt: '2026-10-19T18:00:00.000Z',
        },
        'sidebar-only-conv': {
          activeConversationId: 'chat-fixture',
          conversationId: 'sidebar-only-conv',
          ready: false,
          recognizedConversations,
          observedMessages: [],
        },
      },
    }
    const page = await browser.newPage()
    try {
      await page.setViewport({ width: 1440, height: 1000 })
      await page.evaluateOnNewDocument(() => {
        class LocalWebSocket {
          readyState = 0
          onopen: (() => void) | null = null
          onclose: (() => void) | null = null
          onmessage: ((event: { data: string }) => void) | null = null
          constructor() {
            setTimeout(() => {
              this.readyState = 1
              this.onopen?.()
            }, 0)
          }
          send() {}
          close() {}
        }
        Object.defineProperty(window, 'WebSocket', { configurable: true, value: LocalWebSocket })
      })
      await page.goto(`http://127.0.0.1:${server.port}/`)
      await page.waitForFunction(() => document.querySelector('#conn')?.textContent === 'Conectado')
      await page.waitForFunction(() => [...document.querySelectorAll<HTMLElement>('.instance-chat-panel')]
        .some(panel => panel.dataset.instanceChatId === 'relay-fixture' && panel.dataset.contextReady === 'true'))

      // Verificar que inicia en modo Seguir en vivo y con las 3 conversaciones en el selector
      const initialState = await page.evaluate(() => {
        const panel = [...document.querySelectorAll<HTMLElement>('.instance-chat-panel')]
          .find(el => el.dataset.instanceChatId === 'relay-fixture')!
        const modeBtn = panel.querySelector<HTMLButtonElement>('[data-instance-chat-mode-toggle]')!
        const select = panel.querySelector<HTMLSelectElement>('[data-instance-chat-conv-select]')!
        return {
          modeText: modeBtn.textContent || '',
          followMode: panel.dataset.followMode || '',
          options: Array.from(select.options).map(o => ({ value: o.value, text: o.textContent || '' })),
        }
      })
      expect(initialState.followMode).toBe('live')
      expect(initialState.modeText).toContain('Seguir en vivo')
      expect(initialState.options.map(o => o.value)).toEqual(['chat-fixture', 'saved-arena-conv', 'sidebar-only-conv'])

      // Seleccionar 'saved-arena-conv' cambia a modo Explorar en tarjeta y muestra sus mensajes guardados
      await page.evaluate(() => {
        const panel = [...document.querySelectorAll<HTMLElement>('.instance-chat-panel')]
          .find(el => el.dataset.instanceChatId === 'relay-fixture')!
        const select = panel.querySelector<HTMLSelectElement>('[data-instance-chat-conv-select]')!
        select.value = 'saved-arena-conv'
        select.dispatchEvent(new Event('change', { bubbles: true }))
      })
      await page.waitForFunction(() => {
        const panel = [...document.querySelectorAll<HTMLElement>('.instance-chat-panel')]
          .find(el => el.dataset.instanceChatId === 'relay-fixture')
        return panel?.textContent?.includes('Respuesta guardada en disco de sesión anterior') === true
      })
      const pinnedState = await page.evaluate(() => {
        const panel = [...document.querySelectorAll<HTMLElement>('.instance-chat-panel')]
          .find(el => el.dataset.instanceChatId === 'relay-fixture')!
        const modeBtn = panel.querySelector<HTMLButtonElement>('[data-instance-chat-mode-toggle]')!
        const status = panel.querySelector<HTMLElement>('.instance-chat-status')!
        const input = panel.querySelector<HTMLTextAreaElement>('.instance-chat-input')!
        return {
          followMode: panel.dataset.followMode,
          modeText: modeBtn.textContent || '',
          statusText: status.textContent || '',
          inputDisabled: input.disabled,
        }
      })
      expect(pinnedState.followMode).toBe('pinned')
      expect(pinnedState.modeText).toContain('Explorar en tarjeta')
      expect(pinnedState.statusText).toContain('Explorando en tarjeta')
      expect(pinnedState.inputDisabled).toBe(true)

      // Abrir Contexto y enviar relevo a Sentinel usa automáticamente 'saved-arena-conv'
      await page.evaluate(() => {
        document.querySelector<HTMLElement>('.workspace-instance[data-instance-id="relay-fixture"] .instance-context-recovery')?.click()
      })
      await page.waitForFunction(() =>
        [...document.querySelectorAll<HTMLElement>('.session-context-panel.open .session-intelligent-handoff')].length > 0,
      )
      await page.evaluate(() => {
        const buttons = [...document.querySelectorAll<HTMLButtonElement>('.session-context-panel.open .session-intelligent-handoff button')]
        buttons.find(b => b.textContent?.includes('Verificar con Sentinel'))?.click()
      })
      await page.waitForFunction(() =>
        document.querySelector('.session-context-panel.open .session-intelligent-handoff')?.textContent?.includes('Enviado a Sentinel') === true,
      )
      expect(sentinelChats.at(-1)).toContain('conv=saved-arena-conv')

      const ctxPanelState = await page.evaluate(function() {
        const ctx = document.querySelector('.session-context-panel.open')
        if (!ctx) return { beforeExpand: true, afterExpand: false, hasSelectConvBtn: false, hasSelectedConvHeader: false }
        const prevHeader = [...ctx.querySelectorAll('.session-context-section-title')].find(function(el) { return el.textContent?.includes('Conversaciones previas') })
        if (prevHeader) (prevHeader as any).click()
        const expandBtn = ctx.querySelector('.session-context-expand-msg')
        const beforeExpand = ctx.textContent?.includes('FIN_COMPLETO') === true
        if (expandBtn) (expandBtn as any).click()
        const afterExpand = ctx.textContent?.includes('FIN_COMPLETO') === true
        const hasSelectConvBtn = Boolean(ctx.querySelector('.session-context-select-conv-btn'))
        return { beforeExpand, afterExpand, hasSelectConvBtn, hasSelectedConvHeader: ctx.textContent?.includes('Conversación en navegador') === true }
      })
      expect(ctxPanelState.hasSelectedConvHeader).toBe(true)
      expect(ctxPanelState.beforeExpand).toBe(false)
      expect(ctxPanelState.afterExpand).toBe(true)
      expect(ctxPanelState.hasSelectConvBtn).toBe(true)

      // Pulsar el botón de modo vuelve a Seguir en vivo y recupera la conversación activa en el navegador
      await page.evaluate(() => {
        const panel = [...document.querySelectorAll<HTMLElement>('.instance-chat-panel')]
          .find(el => el.dataset.instanceChatId === 'relay-fixture')!
        panel.querySelector<HTMLButtonElement>('[data-instance-chat-mode-toggle]')!.click()
      })
      await page.waitForFunction(() => {
        const panel = [...document.querySelectorAll<HTMLElement>('.instance-chat-panel')]
          .find(el => el.dataset.instanceChatId === 'relay-fixture')
        return panel?.dataset.followMode === 'live' && panel?.dataset.contextReady === 'true' && panel?.dataset.contextRefreshing === 'false'
      })

      // Verificar que una conversación con >30 mensajes muestra la sección desplegable y no se borra ante un poll vacío
      const thirtyFiveMessages = Array.from({ length: 35 }, (_, idx) => ({
        role: idx % 2 === 0 ? 'user' : 'assistant',
        text: `Turno acumulado #${idx + 1}`,
      }))
      instanceChatContextFixture = {
        activeConversationId: 'chat-fixture',
        conversationId: 'chat-fixture',
        ready: true,
        recognizedConversations,
        observedMessages: thirtyFiveMessages,
        observedCapturedAt: '2026-10-20T00:05:00.000Z',
      }
      await page.evaluate(() => {
        const panel = [...document.querySelectorAll<HTMLElement>('.instance-chat-panel')]
          .find(el => el.dataset.instanceChatId === 'relay-fixture')!
        panel.querySelector<HTMLButtonElement>('.instance-chat-refresh')!.click()
      })
      await page.waitForFunction(() => {
        const panel = [...document.querySelectorAll<HTMLElement>('.instance-chat-panel')]
          .find(el => el.dataset.instanceChatId === 'relay-fixture')
        return panel?.dataset.contextRefreshing === 'false' && Boolean(panel?.querySelector('details.instance-chat-observed-older'))
      })
      const olderSummaryText = await page.evaluate(() => {
        const panel = [...document.querySelectorAll<HTMLElement>('.instance-chat-panel')]
          .find(el => el.dataset.instanceChatId === 'relay-fixture')!
        return panel.querySelector('details.instance-chat-observed-older summary')?.textContent || ''
      })
      expect(olderSummaryText).toContain('Ver los 5 mensajes anteriores capturados')

      // Simular un poll transitorio vacío ([]) en la misma conversación: debe conservar los 35 mensajes
      instanceChatContextFixture = {
        activeConversationId: 'chat-fixture',
        conversationId: 'chat-fixture',
        ready: true,
        recognizedConversations,
        observedMessages: [],
        observedCapturedAt: '2026-10-20T00:06:00.000Z',
      }
      await page.evaluate(() => {
        const panel = [...document.querySelectorAll<HTMLElement>('.instance-chat-panel')]
          .find(el => el.dataset.instanceChatId === 'relay-fixture')!
        panel.querySelector<HTMLButtonElement>('.instance-chat-refresh')!.click()
      })
      await page.waitForFunction(() => {
        const panel = [...document.querySelectorAll<HTMLElement>('.instance-chat-panel')]
          .find(el => el.dataset.instanceChatId === 'relay-fixture')
        return panel?.dataset.contextRefreshing === 'false'
      })
      const preservedAfterEmptyPoll = await page.evaluate(() => {
        const panel = [...document.querySelectorAll<HTMLElement>('.instance-chat-panel')]
          .find(el => el.dataset.instanceChatId === 'relay-fixture')!
        return {
          hasOlderDetails: Boolean(panel.querySelector('details.instance-chat-observed-older')),
          hasLatestTurn: panel.textContent?.includes('Turno acumulado #35') === true,
          statusText: panel.querySelector('.instance-chat-status')?.textContent || '',
        }
      })
      expect(preservedAfterEmptyPoll.hasOlderDetails).toBe(true)
      expect(preservedAfterEmptyPoll.hasLatestTurn).toBe(true)
      expect(preservedAfterEmptyPoll.statusText).toContain('35 mensajes reconocidos en la web')
    } finally {
      instanceChatContextFixture = {
        conversationId: 'chat-fixture',
        ready: true,
        observedMessages: [
          { role: 'user', text: 'Sigue el plan original' },
          { role: 'assistant', text: 'Respuesta reconocida desde la aplicación web' },
        ],
        observedCapturedAt: '2026-10-20T00:00:00.000Z',
      }
      await page.close()
    }
  })
})
