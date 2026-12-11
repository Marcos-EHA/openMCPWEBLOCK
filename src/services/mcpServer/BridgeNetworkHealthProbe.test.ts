import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'http'
import {
  probeBridgeNetworkHealth,
  healBridgeServerNetwork,
  type BridgeNetworkHealthProbeReport,
} from './BridgeNetworkHealthProbe.js'

interface TestServerHandle {
  server: Server
  port: number
  close: () => Promise<void>
}

async function startTestHttpServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<TestServerHandle> {
  return new Promise((resolve, reject) => {
    const srv = createServer(handler)
    srv.on('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      resolve({
        server: srv,
        port,
        close: () =>
          new Promise<void>((resClose) => {
            srv.close(() => resClose())
          }),
      })
    })
  })
}

async function loadContentNetworkDiagnosticsModule(): Promise<any> {
  const dynamicPath = [
    '..',
    '..',
    '..',
    'chrome-extension',
    'source',
    'pages',
    'content',
    'src',
    'services',
    'bridgeNetworkDiagnostics.ts',
  ].join('/')
  return import(dynamicPath)
}

describe('BridgeNetworkHealthProbe (Server-Side Probe)', () => {
  const activeServers: TestServerHandle[] = []

  afterEach(async () => {
    while (activeServers.length > 0) {
      const handle = activeServers.pop()
      if (handle) {
        await handle.close()
      }
    }
  })

  it('classifies as healthy when MCP /status and CDP /json/version + /json/list respond with active Service Worker', async () => {
    const mcpSrv = await startTestHttpServer((req, res) => {
      if (req.url === '/status') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            running: true,
            port: 3006,
            connections: 2,
            tools: 18,
          }),
        )
        return
      }
      res.writeHead(404)
      res.end('Not Found')
    })
    activeServers.push(mcpSrv)

    const cdpSrv = await startTestHttpServer((req, res) => {
      if (req.url === '/json/version') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            Browser: 'Chrome/134.0.0.0',
            'Protocol-Version': '1.3',
            webSocketDebuggerUrl: 'ws://127.0.0.1/devtools/browser/mock-id',
          }),
        )
        return
      }
      if (req.url === '/json/list') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify([
            {
              id: 'page-1',
              type: 'page',
              title: 'ChatGPT',
              url: 'https://chatgpt.com/',
            },
            {
              id: 'sw-1',
              type: 'service_worker',
              title: 'openMCPWEBLOCK Background SW',
              url: 'chrome-extension://abcdefghijklmnopabcdefghijklmnop/background.js',
              webSocketDebuggerUrl: 'ws://127.0.0.1/devtools/page/sw-1',
            },
          ]),
        )
        return
      }
      res.writeHead(404)
      res.end('Not Found')
    })
    activeServers.push(cdpSrv)

    const report = await probeBridgeNetworkHealth({
      mcpPort: mcpSrv.port,
      debugPort: cdpSrv.port,
    })

    expect(report.classification).toBe('healthy')
    expect(report.status).toBe('ok')
    expect(report.mcpServer.reachable).toBe(true)
    expect(report.mcpServer.running).toBe(true)
    expect(report.mcpServer.connections).toBe(2)
    expect(report.mcpServer.latencyMs).toBeGreaterThanOrEqual(0)
    expect(report.cdp.attempted).toBe(true)
    expect(report.cdp.reachable).toBe(true)
    expect(report.cdp.serviceWorkerTargetsCount).toBe(1)
    expect(report.cdp.serviceWorkerActive).toBe(true)
    expect(report.rootCause.confidence).toBeGreaterThan(0.9)
  })

  it('classifies as mcp_server_unreachable when MCP port is closed or unreachable', async () => {
    const tempSrv = await startTestHttpServer((_req, res) => {
      res.writeHead(200)
      res.end()
    })
    const closedPort = tempSrv.port
    await tempSrv.close()

    const report = await probeBridgeNetworkHealth({
      mcpPort: closedPort,
      timeoutMs: 600,
    })

    expect(report.classification).toBe('mcp_server_unreachable')
    expect(report.status).toBe('critical')
    expect(report.mcpServer.reachable).toBe(false)
    expect(report.mcpServer.error).toBeTruthy()
    expect(report.rootCause.affectedLayer).toBe('mcp_local')
  })

  it('classifies as cdp_port_unreachable when MCP is healthy but debugPort is closed', async () => {
    const mcpSrv = await startTestHttpServer((req, res) => {
      if (req.url === '/status') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ running: true, port: 3006, connections: 1, tools: 12 }))
        return
      }
      res.writeHead(404)
      res.end()
    })
    activeServers.push(mcpSrv)

    const tempCdp = await startTestHttpServer((_req, res) => {
      res.writeHead(200)
      res.end()
    })
    const closedDebugPort = tempCdp.port
    await tempCdp.close()

    const report = await probeBridgeNetworkHealth({
      mcpPort: mcpSrv.port,
      debugPort: closedDebugPort,
      timeoutMs: 600,
    })

    expect(report.classification).toBe('cdp_port_unreachable')
    expect(report.status).toBe('critical')
    expect(report.mcpServer.reachable).toBe(true)
    expect(report.cdp.attempted).toBe(true)
    expect(report.cdp.reachable).toBe(false)
    expect(report.rootCause.affectedLayer).toBe('cdp_local')
  })

  it('classifies as service_worker_suspended when CDP /json/list has page targets but no active MV3 Service Worker and 0 MCP connections', async () => {
    const mcpSrv = await startTestHttpServer((req, res) => {
      if (req.url === '/status') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ running: true, port: 3006, connections: 0, tools: 15 }))
        return
      }
      res.writeHead(404)
      res.end()
    })
    activeServers.push(mcpSrv)

    const cdpSrv = await startTestHttpServer((req, res) => {
      if (req.url === '/json/version') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ Browser: 'Chrome/134.0.0.0', 'Protocol-Version': '1.3' }))
        return
      }
      if (req.url === '/json/list') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify([
            {
              id: 'page-1',
              type: 'page',
              title: 'Claude',
              url: 'https://claude.ai/new',
            },
          ]),
        )
        return
      }
      res.writeHead(404)
      res.end()
    })
    activeServers.push(cdpSrv)

    const report = await probeBridgeNetworkHealth({
      mcpPort: mcpSrv.port,
      debugPort: cdpSrv.port,
    })

    expect(report.classification).toBe('service_worker_suspended')
    expect(report.status).toBe('warning')
    expect(report.cdp.reachable).toBe(true)
    expect(report.cdp.pageTargetsCount).toBe(1)
    expect(report.cdp.serviceWorkerTargetsCount).toBe(0)
    expect(report.anomalies.zombieServiceWorkerSuspected).toBe(true)
    expect(report.anomalies.splitBrainLocalHost).toBe(true)
  })

  it('classifies as internet_degraded when local endpoints are healthy or slow and upstream telemetry indicates offline/degraded link', async () => {
    const mcpSrv = await startTestHttpServer((req, res) => {
      if (req.url === '/status') {
        setTimeout(() => {
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ running: true, port: 3006, connections: 1, tools: 10 }))
        }, 120)
        return
      }
      res.writeHead(404)
      res.end()
    })
    activeServers.push(mcpSrv)

    const report = await probeBridgeNetworkHealth({
      mcpPort: mcpSrv.port,
      degradedLatencyThresholdMs: 50,
      telemetry: {
        online: false,
        failedResourceCount: 4,
      },
    })

    expect(report.classification).toBe('internet_degraded')
    expect(report.mcpServer.reachable).toBe(true)
    expect(report.rootCause.affectedLayer).toBe('internet_upstream')
  })

  it('never throws unhandled exceptions even if fetchImpl throws synchronously or rejects', async () => {
    const brokenFetch = (() => {
      throw new Error('Simulated catastrophic network stack failure')
    }) as unknown as typeof fetch

    let report: BridgeNetworkHealthProbeReport | null = null
    expect(async () => {
      report = await probeBridgeNetworkHealth({
        mcpPort: 3006,
        debugPort: 9222,
        fetchImpl: brokenFetch,
      })
    }).not.toThrow()

    report = await probeBridgeNetworkHealth({
      mcpPort: 3006,
      debugPort: 9222,
      fetchImpl: brokenFetch,
    })
    expect(report).toBeDefined()
    expect(report.classification).toBe('mcp_server_unreachable')
    expect(report.status).toBe('critical')
  })

  it('supports non-destructive server-side self-healing via healBridgeServerNetwork when SW is suspended', async () => {
    let swAwake = false

    const mcpSrv = await startTestHttpServer((req, res) => {
      if (req.url === '/status') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            running: true,
            port: 3006,
            connections: swAwake ? 1 : 0,
            tools: 10,
          }),
        )
        return
      }
      res.writeHead(404)
      res.end()
    })
    activeServers.push(mcpSrv)

    const cdpSrv = await startTestHttpServer((req, res) => {
      if (req.url === '/json/version') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ Browser: 'Chrome/134.0.0.0', 'Protocol-Version': '1.3' }))
        return
      }
      if (req.url === '/json/list') {
        const list: any[] = [
          { id: 'page-1', type: 'page', title: 'Gemini', url: 'https://gemini.google.com/app' },
        ]
        if (swAwake) {
          list.push({
            id: 'sw-1',
            type: 'service_worker',
            title: 'Extension SW',
            url: 'chrome-extension://abcdefghijklmnopabcdefghijklmnop/background.js',
            webSocketDebuggerUrl: 'ws://127.0.0.1/devtools/page/sw-1',
          })
        } else {
          swAwake = true
        }
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify(list))
        return
      }
      res.writeHead(404)
      res.end()
    })
    activeServers.push(cdpSrv)

    const healResult = await healBridgeServerNetwork({
      mcpPort: mcpSrv.port,
      debugPort: cdpSrv.port,
    })

    expect(healResult.attempted).toBe(true)
    expect(healResult.previousClassification).toBe('service_worker_suspended')
    expect(healResult.newClassification).toBe('healthy')
    expect(healResult.recovered).toBe(true)
  })
})

describe('bridgeNetworkDiagnostics (Content-Script 3-Layer Diagnostics & Sanitization)', () => {
  const originalNavigator = globalThis.navigator
  const originalPerformance = globalThis.performance
  const originalChrome = (globalThis as any).chrome
  const originalWindow = (globalThis as any).window
  const originalLocalStorage = (globalThis as any).localStorage

  beforeEach(() => {
    const store = new Map<string, string>()
    ;(globalThis as any).localStorage = {
      getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
      setItem: (k: string, v: string) => store.set(k, String(v)),
      removeItem: (k: string) => store.delete(k),
      clear: () => store.clear(),
    }
    ;(globalThis as any).window = {
      location: { origin: 'https://chatgpt.com' },
    }
  })

  afterEach(() => {
    Object.defineProperty(globalThis, 'navigator', {
      value: originalNavigator,
      configurable: true,
      writable: true,
    })
    Object.defineProperty(globalThis, 'performance', {
      value: originalPerformance,
      configurable: true,
      writable: true,
    })
    ;(globalThis as any).chrome = originalChrome
    ;(globalThis as any).window = originalWindow
    ;(globalThis as any).localStorage = originalLocalStorage
  })

  it('strictly redacts paths, query strings, and tokens from URLs via sanitizeUrlToOriginOnly', async () => {
    const { sanitizeUrlToOriginOnly } = await loadContentNetworkDiagnosticsModule()

    const rawWithSecret =
      'https://api.openai.com/v1/chat/completions?api_key=sk-secret-12345&token=eyJhbGciOiJIUzI1NiJ9#frag'
    expect(sanitizeUrlToOriginOnly(rawWithSecret)).toBe('https://api.openai.com')

    const wsWithToken = 'wss://realtime.openai.com:8443/v1/realtime?session_token=secret999'
    expect(sanitizeUrlToOriginOnly(wsWithToken)).toBe('wss://realtime.openai.com:8443')

    const extUrl = 'chrome-extension://abcdefghijklmnopabcdefghijklmnop/pages/content.js?secret=1'
    expect(sanitizeUrlToOriginOnly(extUrl)).toBe('chrome-extension://[redacted]')
  })

  it('satisfies bridgeSelfDiagnostics synchronous contract on window.__openmcpNetworkDiagnostics.inspect()', async () => {
    const { installBridgeNetworkDiagnostics } = await loadContentNetworkDiagnosticsModule()

    Object.defineProperty(globalThis, 'navigator', {
      value: {
        onLine: true,
        connection: { effectiveType: '4g', rtt: 35, downlink: 25, saveData: false },
      },
      configurable: true,
    })
    ;(globalThis as any).chrome = {
      runtime: {
        id: 'abcdefghijklmnopabcdefghijklmnop',
        sendMessage: (_msg: any, cb?: (resp: any) => void) => {
          if (cb) cb({ data: { isConnected: true, timestamp: Date.now() } })
        },
      },
    }

    installBridgeNetworkDiagnostics()
    const netSub = (globalThis as any).window.__openmcpNetworkDiagnostics?.inspect?.()

    expect(netSub).toBeDefined()
    // Must NOT be a Promise so bridgeSelfDiagnostics.ts (line 804) accepts it!
    expect(typeof (netSub as any).then).not.toBe('function')
    expect(typeof netSub.summary).toBe('string')
    expect(typeof netSub.rootCause).toBe('string')
    expect(Array.isArray(netSub.recommendations)).toBe(true)
    expect(netSub.status).toBe('ok')
    expect(netSub.rootCauseAnalysis.code).toBe('healthy')
  })

  it('reports pending_measurement (no fabricated success, no false zombie) when sendMessage is async and no cached ping exists', async () => {
    const mod = await loadContentNetworkDiagnosticsModule()
    mod.resetBridgeNetworkDiagnosticsPingState()

    Object.defineProperty(globalThis, 'navigator', {
      value: { onLine: true },
      configurable: true,
    })

    const pendingResolvers: Array<() => void> = []
    ;(globalThis as any).chrome = {
      runtime: {
        id: 'abcdefghijklmnopabcdefghijklmnop',
        sendMessage: (_msg: any, cb?: (resp: any) => void) =>
          new Promise((resolve) => {
            pendingResolvers.push(() => {
              const resp = { data: { isConnected: true } }
              if (cb) cb(resp)
              resolve(resp)
            })
          }),
      },
    }

    mod.installBridgeNetworkDiagnostics()
    const first = (globalThis as any).window.__openmcpNetworkDiagnostics.inspect()

    const sw = first.layers.serviceWorkerBridge
    expect(sw.wakeState).toBe('pending_measurement')
    expect(sw.pingSucceeded).toBe(false)
    expect(sw.pingMs).toBeNull()
    expect(first.rootCauseAnalysis.code).not.toBe('service_worker_zombie')
    expect(first.summary).toContain('SW ping pendiente')

    // Real response arrives: the measured result must replace the pending state.
    for (const resolvePing of pendingResolvers) resolvePing()
    await new Promise((r) => setTimeout(r, 0))

    const second = (globalThis as any).window.__openmcpNetworkDiagnostics.inspect()
    const sw2 = second.layers.serviceWorkerBridge
    expect(sw2.wakeState).not.toBe('pending_measurement')
    expect(sw2.pingSucceeded).toBe(true)
    expect(typeof sw2.pingMs).toBe('number')

    for (const resolvePing of pendingResolvers) resolvePing()
    mod.resetBridgeNetworkDiagnosticsPingState()
  })

  it('does not send a new heartbeat while one is in flight or the last measurement is recent', async () => {
    const mod = await loadContentNetworkDiagnosticsModule()
    mod.resetBridgeNetworkDiagnosticsPingState()

    Object.defineProperty(globalThis, 'navigator', {
      value: { onLine: true },
      configurable: true,
    })

    let sends = 0
    const resolvers: Array<() => void> = []
    ;(globalThis as any).chrome = {
      runtime: {
        id: 'abcdefghijklmnopabcdefghijklmnop',
        sendMessage: (_msg: any, cb?: (resp: any) => void) => {
          sends += 1
          return new Promise((resolve) => {
            resolvers.push(() => {
              const resp = { data: { isConnected: true } }
              if (cb) cb(resp)
              resolve(resp)
            })
          })
        },
      },
    }

    mod.installBridgeNetworkDiagnostics()
    mod.resetBridgeNetworkDiagnosticsPingState()
    sends = 0

    const api = (globalThis as any).window.__openmcpNetworkDiagnostics
    api.inspect()
    api.inspect()
    api.inspect()
    // One heartbeat in flight: the next inspections must not pile more messages on the Service Worker.
    expect(sends).toBe(1)

    for (const resolvePing of resolvers) resolvePing()
    await new Promise((r) => setTimeout(r, 0))

    api.inspect()
    api.inspect()
    // The reply is recent (< 10 s): still no new message, and the measurement is reported.
    expect(sends).toBe(1)
    const report = api.inspect()
    expect(report.layers.serviceWorkerBridge.pingSucceeded).toBe(true)
    expect(sends).toBe(1)

    mod.resetBridgeNetworkDiagnosticsPingState()
  })

  it('declares a heartbeat whose callback never arrives as a failed ping (zombie) and recovers when the late reply comes', async () => {
    const mod = await loadContentNetworkDiagnosticsModule()
    mod.resetBridgeNetworkDiagnosticsPingState()

    Object.defineProperty(globalThis, 'navigator', {
      value: { onLine: true },
      configurable: true,
    })

    let sends = 0
    const callbacks: Array<(resp: any) => void> = []
    ;(globalThis as any).chrome = {
      runtime: {
        id: 'abcdefghijklmnopabcdefghijklmnop',
        sendMessage: (_msg: any, cb?: (resp: any) => void) => {
          sends += 1
          if (cb) callbacks.push(cb)
          // No promise and no synchronous callback: only the no-reply check can detect the hang.
          return undefined
        },
      },
    }

    mod.installBridgeNetworkDiagnostics()
    mod.resetBridgeNetworkDiagnosticsPingState()
    sends = 0

    const realNow = Date.now
    let fakeNow = 5_000_000
    Date.now = () => fakeNow
    try {
      const api = (globalThis as any).window.__openmcpNetworkDiagnostics

      const first = api.inspect()
      expect(sends).toBe(1)
      expect(first.layers.serviceWorkerBridge.wakeState).toBe('pending_measurement')

      // Still inside the timeout window: pending, and no second message.
      fakeNow += 800
      const stillPending = api.inspect()
      expect(sends).toBe(1)
      expect(stillPending.layers.serviceWorkerBridge.wakeState).toBe('pending_measurement')

      // Past pingTimeoutMs (1500 ms) without a reply: declared failed, not "pending" forever.
      fakeNow += 1500
      const timedOut = api.inspect()
      expect(sends).toBe(1)
      const sw = timedOut.layers.serviceWorkerBridge
      expect(sw.wakeState).not.toBe('pending_measurement')
      expect(sw.pingSucceeded).toBe(false)
      expect(timedOut.rootCauseAnalysis.code).toBe('service_worker_zombie')

      // The late reply finally arrives: the real measurement replaces the provisional failure.
      expect(callbacks.length).toBe(1)
      callbacks[0]({ data: { isConnected: true } })
      const recovered = api.inspect()
      expect(sends).toBe(1)
      expect(recovered.layers.serviceWorkerBridge.pingSucceeded).toBe(true)
      expect(recovered.rootCauseAnalysis.code).not.toBe('service_worker_zombie')
    } finally {
      Date.now = realNow
      mod.resetBridgeNetworkDiagnosticsPingState()
    }
  })

  it('detects split-brain using the real window.mcpClient.getConnectionStatus() store state versus the Service Worker', async () => {
    const mod = await loadContentNetworkDiagnosticsModule()
    mod.resetBridgeNetworkDiagnosticsPingState()

    Object.defineProperty(globalThis, 'navigator', {
      value: { onLine: true },
      configurable: true,
    })
    ;(globalThis as any).chrome = {
      runtime: {
        id: 'abcdefghijklmnopabcdefghijklmnop',
        sendMessage: (_msg: any, cb?: (resp: any) => void) => {
          if (cb) cb({ data: { isConnected: true } })
        },
      },
    }
    ;(globalThis as any).window.mcpClient = {
      getConnectionStatus: () => 'disconnected',
    }

    const report = await mod.runBridgeNetworkDiagnostics({ now: 300_000 })
    expect(report.layers.mcpTransport.splitBrainDetected).toBe(true)
    expect(report.rootCauseAnalysis.code).toBe('split_brain_desync')

    // A throwing or async client must be ignored safely, never break the report.
    ;(globalThis as any).window.mcpClient = {
      getConnectionStatus: () => {
        throw new Error('store not ready')
      },
    }
    const safeReport = await mod.runBridgeNetworkDiagnostics({ now: 300_000 })
    expect(safeReport.layers.mcpTransport.splitBrainDetected).toBe(false)

    ;(globalThis as any).window.mcpClient = {
      getConnectionStatus: () => Promise.resolve('disconnected'),
    }
    const asyncReport = await mod.runBridgeNetworkDiagnostics({ now: 300_000 })
    expect(asyncReport.layers.mcpTransport.splitBrainDetected).toBe(false)

    mod.resetBridgeNetworkDiagnosticsPingState()
  })

  it('interprets the real background response envelope ({ payload, success, processingTime }) for mcp:heartbeat', async () => {
    const mod = await loadContentNetworkDiagnosticsModule()
    mod.resetBridgeNetworkDiagnosticsPingState()

    Object.defineProperty(globalThis, 'navigator', {
      value: { onLine: true },
      configurable: true,
    })

    const successEnvelope = (isConnected: boolean) => ({
      type: 'mcp:heartbeat:response',
      payload: { timestamp: 1, isConnected, receivedTimestamp: 1 },
      success: true,
      timestamp: 1,
      processingTime: 2,
      origin: 'background',
      id: 'hb-1',
    })
    ;(globalThis as any).chrome = {
      runtime: {
        id: 'abcdefghijklmnopabcdefghijklmnop',
        sendMessage: (_msg: any, cb?: (resp: any) => void) => {
          if (cb) cb(successEnvelope(false))
        },
      },
    }

    const report = await mod.runBridgeNetworkDiagnostics({ now: 400_000 })
    expect(report.layers.serviceWorkerBridge.pingSucceeded).toBe(true)
    expect(report.layers.serviceWorkerBridge.backgroundMcpConnected).toBe(false)
    expect(report.layers.mcpTransport.currentState).toBe('disconnected')
    expect(report.rootCauseAnalysis.code).toBe('mcp_server_disconnected')

    // Real error envelope: the Service Worker is alive but reports no connection info.
    ;(globalThis as any).chrome = {
      runtime: {
        id: 'abcdefghijklmnopabcdefghijklmnop',
        sendMessage: (_msg: any, cb?: (resp: any) => void) => {
          if (cb)
            cb({
              type: 'mcp:heartbeat:response',
              error: 'boom',
              success: false,
              timestamp: 1,
              processingTime: 2,
              origin: 'background',
              id: 'hb-2',
            })
        },
      },
    }
    const errReport = await mod.runBridgeNetworkDiagnostics({ now: 400_000 })
    expect(errReport.layers.serviceWorkerBridge.pingSucceeded).toBe(true)
    expect(errReport.layers.serviceWorkerBridge.backgroundMcpConnected).toBeNull()

    mod.resetBridgeNetworkDiagnosticsPingState()
  })

  it('drops duplicate deliveries of the same MCP transition so multiple sources do not inflate flapping', async () => {
    const mod = await loadContentNetworkDiagnosticsModule()
    mod.resetBridgeNetworkDiagnosticsPingState()
    ;(globalThis as any).localStorage.clear()

    // Same disconnect delivered by store + mcp-client within the dedup window: counted once.
    expect(mod.recordObservedMcpTransition('disconnected', 'socket hang up', 10_000)).toBe(true)
    expect(mod.recordObservedMcpTransition('disconnected', undefined, 10_500)).toBe(false)

    // A real state change is always recorded.
    expect(mod.recordObservedMcpTransition('connected', undefined, 11_000)).toBe(true)
    // Repeating 'connected' is never a transition, even long after.
    expect(mod.recordObservedMcpTransition('connected', undefined, 60_000)).toBe(false)

    // The same failing state outside the dedup window is a genuine new failed attempt.
    expect(mod.recordObservedMcpTransition('disconnected', 'retry failed', 70_000)).toBe(true)
    expect(mod.recordObservedMcpTransition('disconnected', undefined, 70_400)).toBe(false)

    const stored = JSON.parse((globalThis as any).localStorage.getItem('mcp:connection-state'))
    expect(stored.history.map((h: any) => h.state)).toEqual(['disconnected', 'connected', 'disconnected'])

    mod.resetBridgeNetworkDiagnosticsPingState()
    ;(globalThis as any).localStorage.clear()
  })

  it('records real eventBus connection:status-changed events once through the dedup gate and ignores invalid payloads', async () => {
    const mod = await loadContentNetworkDiagnosticsModule()
    const busPath = [
      '..',
      '..',
      '..',
      'chrome-extension',
      'source',
      'pages',
      'content',
      'src',
      'events',
      'event-bus.ts',
    ].join('/')
    const { eventBus } = await import(busPath)

    mod.resetBridgeNetworkDiagnosticsPingState()
    ;(globalThis as any).localStorage.clear()

    // Ensure the subscription is installed (it retries if an earlier dynamic import failed),
    // then give the dynamic import time to resolve.
    mod.installBridgeNetworkDiagnostics()
    await new Promise((r) => setTimeout(r, 50))

    // Store and mcp-client both emit the same disconnect: must be counted once.
    eventBus.emit('connection:status-changed', { status: 'disconnected', error: 'socket hang up' })
    eventBus.emit('connection:status-changed', { status: 'disconnected' })

    // A real change of state is recorded.
    eventBus.emit('connection:status-changed', { status: 'connected' })

    // Payload without a valid status must be ignored and must never throw into the bus.
    expect(() =>
      eventBus.emit('connection:status-changed', { status: undefined as any }),
    ).not.toThrow()

    const stored = JSON.parse((globalThis as any).localStorage.getItem('mcp:connection-state'))
    expect(stored.history.map((h: any) => h.state)).toEqual(['disconnected', 'connected'])
    expect(stored.history[0].reason).toBe('socket hang up')

    mod.resetBridgeNetworkDiagnosticsPingState()
    ;(globalThis as any).localStorage.clear()
  })

  it('registers window.__openmcpNetworkDiagnostics and reports ok when all 3 layers are healthy', async () => {
    const { installBridgeNetworkDiagnostics, runBridgeNetworkDiagnostics } =
      await loadContentNetworkDiagnosticsModule()

    Object.defineProperty(globalThis, 'navigator', {
      value: {
        onLine: true,
        connection: { effectiveType: '4g', rtt: 40, downlink: 20, saveData: false },
      },
      configurable: true,
    })

    Object.defineProperty(globalThis, 'performance', {
      value: {
        now: () => 5000,
        getEntriesByType: () => [
          {
            name: 'https://chatgpt.com/backend-api/conversation?token=secret123',
            initiatorType: 'fetch',
            startTime: 4800,
            duration: 180,
            responseStatus: 200,
            transferSize: 1024,
            encodedBodySize: 900,
            responseEnd: 4980,
          },
        ],
      },
      configurable: true,
    })

    ;(globalThis as any).chrome = {
      runtime: {
        id: 'abcdefghijklmnopabcdefghijklmnop',
        sendMessage: (_msg: any, cb?: (resp: any) => void) => {
          if (cb) cb({ data: { isConnected: true } })
        },
      },
    }

    ;(globalThis as any).localStorage.setItem(
      'mcp:connection-state',
      JSON.stringify({ status: 'connected', lastConnectedAt: 100000, history: [] }),
    )

    installBridgeNetworkDiagnostics()
    expect((globalThis as any).window.__openmcpNetworkDiagnostics).toBeDefined()

    const report = await runBridgeNetworkDiagnostics({ now: 105000 })
    expect(report.status).toBe('ok')
    expect(report.rootCauseAnalysis.code).toBe('healthy')
    expect(report.layers.internetPlatform.resourceAnalysis.samples[0].origin).toBe(
      'https://chatgpt.com',
    )
    expect(JSON.stringify(report)).not.toContain('secret123')
  })

  it('does not report a fabricated repair: heal on a healthy network returns an empty actionsTaken list', async () => {
    const mod = await loadContentNetworkDiagnosticsModule()
    mod.resetBridgeNetworkDiagnosticsPingState()

    Object.defineProperty(globalThis, 'navigator', {
      value: {
        onLine: true,
        connection: { effectiveType: '4g', rtt: 40, downlink: 20, saveData: false },
      },
      configurable: true,
    })

    Object.defineProperty(globalThis, 'performance', {
      value: {
        now: () => 5000,
        getEntriesByType: () => [
          {
            name: 'https://chatgpt.com/backend-api/conversation?token=secret123',
            initiatorType: 'fetch',
            startTime: 4800,
            duration: 180,
            responseStatus: 200,
            transferSize: 1024,
            encodedBodySize: 900,
            responseEnd: 4980,
          },
        ],
      },
      configurable: true,
    })

    ;(globalThis as any).chrome = {
      runtime: {
        id: 'abcdefghijklmnopabcdefghijklmnop',
        sendMessage: (_msg: any, cb?: (resp: any) => void) => {
          if (cb) cb({ data: { isConnected: true } })
        },
      },
    }

    ;(globalThis as any).localStorage.setItem(
      'mcp:connection-state',
      JSON.stringify({ status: 'connected', lastConnectedAt: 100000, history: [] }),
    )

    const result = await mod.healBridgeNetwork({ now: 105000, reason: 'test_healthy' })

    expect(result.attempted).toBe(false)
    expect(result.recovered).toBe(true)
    // The watchdog copies these entries into its own list and treats a non-empty list as "a repair was applied".
    expect(result.actionsTaken).toEqual([])
    expect(typeof result.summary).toBe('string')
    expect(result.summary.length).toBeGreaterThan(0)
    expect(JSON.stringify(result)).not.toContain('secret123')

    mod.resetBridgeNetworkDiagnosticsPingState()
  })

  it('memoizes the sanitized origin per performance entry while recomputing age and outcome on every call', async () => {
    const mod = await loadContentNetworkDiagnosticsModule()
    mod.resetBridgeNetworkDiagnosticsPingState()

    let perfNow = 2000
    let nameReads = 0
    const entry = {
      get name() {
        nameReads += 1
        return 'https://chatgpt.com/backend-api/conversation?token=secret123'
      },
      initiatorType: 'fetch',
      startTime: 1900,
      duration: 100,
      responseStatus: 200,
      transferSize: 1024,
      encodedBodySize: 0,
      responseEnd: 0,
    }

    Object.defineProperty(globalThis, 'navigator', {
      value: {
        onLine: true,
        connection: { effectiveType: '4g', rtt: 40, downlink: 20, saveData: false },
      },
      configurable: true,
    })

    Object.defineProperty(globalThis, 'performance', {
      value: {
        now: () => perfNow,
        getEntriesByType: () => [entry],
      },
      configurable: true,
    })

    ;(globalThis as any).chrome = {
      runtime: {
        id: 'abcdefghijklmnopabcdefghijklmnop',
        sendMessage: (_msg: any, cb?: (resp: any) => void) => {
          if (cb) cb({ data: { isConnected: true } })
        },
      },
    }

    const first = await mod.runBridgeNetworkDiagnostics({ now: 105000 })
    const readsAfterFirst = nameReads
    expect(readsAfterFirst).toBeGreaterThan(0)
    expect(first.layers.internetPlatform.resourceAnalysis.samples[0].outcome).toBe('ok')
    expect(first.layers.internetPlatform.resourceAnalysis.samples[0].origin).toBe('https://chatgpt.com')

    perfNow = 9000
    const second = await mod.runBridgeNetworkDiagnostics({ now: 110000 })

    // The URL is not parsed again for the same entry object...
    expect(nameReads).toBe(readsAfterFirst)
    // ...but age and classification follow the clock, so a stream that stalls is seen at once.
    const secondSample = second.layers.internetPlatform.resourceAnalysis.samples[0]
    expect(secondSample.ageMs).toBe(7100)
    expect(secondSample.outcome).toBe('stalled_stream')
    expect(secondSample.origin).toBe('https://chatgpt.com')
    expect(JSON.stringify(first)).not.toContain('secret123')
    expect(JSON.stringify(second)).not.toContain('secret123')

    mod.resetBridgeNetworkDiagnosticsPingState()
  })

  it('flags a saturated resource timing buffer as limited visibility without raising the status or leaking URLs', async () => {
    const mod = await loadContentNetworkDiagnosticsModule()
    mod.resetBridgeNetworkDiagnosticsPingState()

    const perfNow = 1_000_000
    const makeEntry = (startTime: number) => ({
      name: 'https://chatgpt.com/backend-api/conversation?token=secret123',
      initiatorType: 'fetch',
      startTime,
      duration: 100,
      responseStatus: 200,
      transferSize: 1024,
      encodedBodySize: 0,
      responseEnd: startTime + 100,
    })

    let entries: any[] = []

    Object.defineProperty(globalThis, 'navigator', {
      value: {
        onLine: true,
        connection: { effectiveType: '4g', rtt: 40, downlink: 20, saveData: false },
      },
      configurable: true,
    })

    Object.defineProperty(globalThis, 'performance', {
      value: {
        now: () => perfNow,
        getEntriesByType: () => entries,
      },
      configurable: true,
    })

    ;(globalThis as any).chrome = {
      runtime: {
        id: 'abcdefghijklmnopabcdefghijklmnop',
        sendMessage: (_msg: any, cb?: (resp: any) => void) => {
          if (cb) cb({ data: { isConnected: true } })
        },
      },
    }

    // Case 1: buffer full (>= 250) and every entry is far older than the 120 s window.
    entries = Array.from({ length: 260 }, () => makeEntry(1000))
    const saturated = await mod.runBridgeNetworkDiagnostics({ now: 105000 })
    const saturatedAnalysis = saturated.layers.internetPlatform.resourceAnalysis
    expect(saturatedAnalysis.bufferEntryCount).toBe(260)
    expect(saturatedAnalysis.totalInspected).toBe(0)
    expect(saturatedAnalysis.bufferSaturated).toBe(true)
    expect(JSON.stringify(saturated)).toContain('buffer de resource timing')
    // Informational only: an idle page looks the same, so it must not trigger alarms or healing.
    expect(saturated.status).toBe('ok')
    expect(JSON.stringify(saturated)).not.toContain('secret123')

    // Case 2: buffer full but with recent traffic visible, so visibility is not limited.
    entries = Array.from({ length: 260 }, (_v, i) => makeEntry(i < 200 ? 1000 : perfNow - 5000))
    const withRecent = await mod.runBridgeNetworkDiagnostics({ now: 110000 })
    const recentAnalysis = withRecent.layers.internetPlatform.resourceAnalysis
    expect(recentAnalysis.bufferEntryCount).toBe(260)
    expect(recentAnalysis.totalInspected).toBeGreaterThan(0)
    expect(recentAnalysis.bufferSaturated).toBe(false)
    expect(JSON.stringify(withRecent)).not.toContain('buffer de resource timing')

    // Case 3: old entries only, but the buffer is far from full.
    entries = Array.from({ length: 100 }, () => makeEntry(1000))
    const notFull = await mod.runBridgeNetworkDiagnostics({ now: 115000 })
    const notFullAnalysis = notFull.layers.internetPlatform.resourceAnalysis
    expect(notFullAnalysis.bufferEntryCount).toBe(100)
    expect(notFullAnalysis.totalInspected).toBe(0)
    expect(notFullAnalysis.bufferSaturated).toBe(false)
    expect(JSON.stringify(notFull)).not.toContain('buffer de resource timing')

    mod.resetBridgeNetworkDiagnosticsPingState()
  })

  it('detects MCP reconnection flapping within a 60s window and zombie/invalidated Service Worker states', async () => {
    const { runBridgeNetworkDiagnostics } = await loadContentNetworkDiagnosticsModule()
    const now = 200_000

    Object.defineProperty(globalThis, 'navigator', {
      value: { onLine: true },
      configurable: true,
    })

    ;(globalThis as any).chrome = {
      runtime: {
        id: 'abcdefghijklmnopabcdefghijklmnop',
        sendMessage: (_msg: any, cb?: (resp: any) => void) => {
          if (cb) cb({ data: { isConnected: true } })
        },
      },
    }

    ;(globalThis as any).localStorage.setItem(
      'mcp:connection-state',
      JSON.stringify({
        status: 'connected',
        history: [
          { timestamp: now - 45_000, state: 'disconnected', reason: 'socket hang up' },
          { timestamp: now - 30_000, state: 'reconnecting' },
          { timestamp: now - 15_000, state: 'disconnected', reason: 'timeout' },
          { timestamp: now - 5_000, state: 'reconnecting' },
        ],
      }),
    )

    const flappingReport = await runBridgeNetworkDiagnostics({ now, flappingThreshold: 3 })
    expect(flappingReport.layers.mcpTransport.flappingDetected).toBe(true)
    expect(flappingReport.layers.mcpTransport.reconnectionsLast60s).toBe(4)
    expect(flappingReport.rootCauseAnalysis.code).toBe('mcp_connection_flapping')
    expect(flappingReport.status).toBe('warning')

    // Simulate invalidated extension context (missing chrome.runtime.id)
    ;(globalThis as any).chrome = {
      runtime: {
        id: undefined,
        sendMessage: () => {},
      },
    }
    const invalidatedReport = await runBridgeNetworkDiagnostics({ now })
    expect(invalidatedReport.status).toBe('critical')
    expect(invalidatedReport.layers.serviceWorkerBridge.wakeState).toBe('context_invalidated')
    expect(invalidatedReport.rootCauseAnalysis.code).toBe('extension_context_invalidated')
  })
})
