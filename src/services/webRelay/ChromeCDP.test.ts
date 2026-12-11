import { createServer } from 'node:http'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, test } from 'bun:test'
// @ts-ignore — ws types are not installed in this workspace
import { WebSocketServer } from 'ws'
import {
  buildChromeLaunchArgs,
  captureRelayScreenshot,
  CDPConnection,
  ensureSAExtensionLoaded,
  findSAExtensionId,
  findExistingSAExtensionContext,
  USEAI_COMPACT_EXTENSION_MARKER,
  inspectConversationFlowSurface,
  waitForPlatformPageTarget,
  getInstanceIdentity,
  shouldStartChromeMinimized,
  shouldTransferMasterSession,
} from './ChromeCDP.js'
import { freezeSAExtensionVersion } from './SAExtensionCatalog.js'

interface FakeChromeOptions {
  contexts?: Array<{ id: number; name: string; origin: string; frameId?: string }>
  evaluate?: (expression: string, contextId?: number) => unknown
  loadedExtensionId?: string
  initialServiceWorkerId?: string
  serviceWorkerManifestName?: string
  serviceWorkerManifest?: Record<string, unknown>
  serviceWorkerIdentity?: Record<string, unknown> | null
}

async function startFakeChrome(
  tabs: Array<{ id: string; url: string }>,
  options: FakeChromeOptions = {},
) {
  let loadedExtensionId: string | undefined
  const server = createServer((request, response) => {
    if (request.url === '/json/version') {
      const address = server.address()
      if (!address || typeof address === 'string') {
        response.writeHead(500).end()
        return
      }
      response.writeHead(200, { 'Content-Type': 'application/json' })
      response.end(JSON.stringify({
        webSocketDebuggerUrl: `ws://127.0.0.1:${address.port}/devtools/browser`,
      }))
      return
    }
    if (request.url !== '/json/list' && request.url !== '/json') {
      response.writeHead(404).end()
      return
    }
    const address = server.address()
    if (!address || typeof address === 'string') {
      response.writeHead(500).end()
      return
    }
    response.writeHead(200, { 'Content-Type': 'application/json' })
    const pageTargets = tabs.map(tab => ({
      ...tab,
      type: 'page',
      title: 'test page',
      webSocketDebuggerUrl: `ws://127.0.0.1:${address.port}/devtools/page/${tab.id}`,
    }))
    const activeExtensionId = loadedExtensionId ?? options.initialServiceWorkerId
    const serviceWorkerTarget = activeExtensionId && {
      type: 'service_worker',
      targetId: 'test-service-worker',
      title: options.initialServiceWorkerId ? 'Service Worker' : 'MCP SuperAssistant',
      url: `chrome-extension://${activeExtensionId}/background.js`,
    }
    response.end(JSON.stringify(request.url === '/json' && serviceWorkerTarget
      ? [...pageTargets, serviceWorkerTarget]
      : pageTargets))
  })
  const webSocketServer = new WebSocketServer({ noServer: true })
  const methods: string[] = []
  // Folder received by each Extensions.loadUnpacked, in order: tells WHICH build Chrome was asked to load.
  const loadUnpackedPaths: string[] = []
  webSocketServer.on('connection', socket => {
    socket.on('message', (raw: Buffer) => {
      const message = JSON.parse(raw.toString()) as {
        id: number
        method: string
        params?: Record<string, unknown>
        sessionId?: string
      }
      methods.push(message.method)
      if (message.method === 'Extensions.loadUnpacked') {
        loadedExtensionId = options.loadedExtensionId
        loadUnpackedPaths.push(String(message.params?.path))
      }
      if (message.method === 'Runtime.enable') {
        for (const context of options.contexts ?? [{
          id: 7,
          name: 'MCP SuperAssistant',
          origin: 'chrome-extension://test-extension',
        }]) {
          socket.send(JSON.stringify({
            method: 'Runtime.executionContextCreated',
            params: {
              context: {
                ...context,
                auxData: { isDefault: false, frameId: context.frameId ?? 'test-page' },
              },
            },
          }))
        }
      }
      const result = message.method === 'Page.captureScreenshot'
        ? { data: '/9j/2Q==' }
        : message.method === 'Page.getFrameTree'
          ? { frameTree: { frame: { id: 'arena-main' } } }
        : message.method === 'Target.getTargets'
          ? {
            targetInfos: [
              ...tabs.map(tab => ({
                targetId: tab.id,
                type: 'page',
                url: tab.url,
                title: 'test page',
              })),
              ...(loadedExtensionId ?? options.initialServiceWorkerId
                ? [{
                  targetId: 'test-service-worker',
                  type: 'service_worker',
                  url: `chrome-extension://${loadedExtensionId ?? options.initialServiceWorkerId}/background.js`,
                  title: 'Service Worker',
                }]
                : []),
            ],
          }
          : message.method === 'Target.attachToTarget'
            ? { sessionId: 'test-worker-session' }
            : message.method === 'Runtime.evaluate'
              ? {
                result: {
                  value: (JSON.parse(raw.toString()) as { params?: { expression?: string } })
                    .params?.expression?.includes('chrome.runtime.getManifest()')
                    ? JSON.stringify({
                      id: loadedExtensionId ?? options.initialServiceWorkerId,
                      name: options.serviceWorkerManifestName ?? 'MCP SuperAssistant',
                      ...options.serviceWorkerManifest,
                    })
                    : (JSON.parse(raw.toString()) as { params?: { expression?: string } })
                      .params?.expression?.includes("chrome.storage.local.get('mcp:instance-identity')")
                      ? JSON.stringify(options.serviceWorkerIdentity ?? null)
                    : options.evaluate?.(
                      (JSON.parse(raw.toString()) as { params?: { expression?: string } }).params?.expression ?? '',
                      (JSON.parse(raw.toString()) as { params?: { contextId?: number } }).params?.contextId,
                    ) ?? null,
                },
              }
              : message.method === 'Extensions.loadUnpacked'
                ? { id: options.loadedExtensionId }
                : {}
      socket.send(JSON.stringify({
        id: message.id,
        result,
      }))
    })
  })
  server.on('upgrade', (request, socket, head) => {
    webSocketServer.handleUpgrade(request, socket, head, connection => {
      webSocketServer.emit('connection', connection, request)
    })
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  if (!address || typeof address === 'string') {
    await new Promise<void>(resolve => server.close(() => resolve()))
    throw new Error('Could not start fake Chrome CDP server.')
  }
  return {
    port: address.port,
    methods,
    loadUnpackedPaths,
    close: async () => {
      await new Promise<void>(resolve => webSocketServer.close(() => resolve()))
      await new Promise<void>((resolve, reject) => {
        server.close(error => error ? reject(error) : resolve())
      })
    },
  }
}

describe('Relay conversation flow inspection', () => {
  test('uses the connected platform tab to inspect structural conversation signals', async () => {
    const chrome = await startFakeChrome(
      [{ id: 'platform', url: 'https://chatgpt.com/' }],
      {
        evaluate: () => ({
          preElementCount: 2,
          codeElementCount: 1,
          completeFunctionCallCandidateCount: 1,
          renderedFunctionCallCount: 1,
          executableFunctionCallCount: 1,
          unrenderedFunctionCallCount: 0,
          candidateTags: ['PRE'],
        }),
      },
    )
    try {
      const result = await inspectConversationFlowSurface(chrome.port, 'chatgpt')
      expect(result).toEqual({
        available: true,
        platformTabCount: 1,
        preElementCount: 2,
        codeElementCount: 1,
        completeFunctionCallCandidateCount: 1,
        renderedFunctionCallCount: 1,
        executableFunctionCallCount: 1,
        unrenderedFunctionCallCount: 0,
        candidateTags: ['PRE'],
      })
    } finally {
      await chrome.close()
    }
  })
})

describe('CDP execution-context inspection', () => {
  test('discovers locally loaded SuperAssistant by its manifest when Chrome gives it a dynamic ID', async () => {
    const chrome = await startFakeChrome(
      [{ id: 'platform', url: 'https://chatgpt.com/' }],
      {
        initialServiceWorkerId: 'aklgcdphknfhpmhdplmkgmjemojchcea',
        serviceWorkerManifestName: 'MCP SuperAssistant',
      },
    )
    try {
      await expect(findSAExtensionId(chrome.port)).resolves.toBe('aklgcdphknfhpmhdplmkgmjemojchcea')
    } finally {
      await chrome.close()
    }
  })

  test('recovers a Relay identity from a dynamic SuperAssistant extension ID', async () => {
    const identity = {
      schema: 1 as const,
      instanceId: 'web-5640c370-3e4d-4212-bd30-2718cbbb2457',
      agentId: 'web-chatgpt-user-df9bdf6b-1d28-4e22-b6fe-cdab22774890',
      role: 'manual-user-1',
      platformId: 'chatgpt',
      profileDir: 'web-5640c370-3e4d-4212-bd30-2718cbbb2457',
      sessionMode: 'chrome-profile' as const,
      chromeProfileDirectory: 'Profile 16',
      stampedAt: 1,
    }
    const chrome = await startFakeChrome(
      [{ id: 'platform', url: 'https://chatgpt.com/' }],
      {
        initialServiceWorkerId: 'aklgcdphknfhpmhdplmkgmjemojchcea',
        serviceWorkerManifestName: 'MCP SuperAssistant',
        serviceWorkerIdentity: identity,
      },
    )
    try {
      await expect(getInstanceIdentity(chrome.port)).resolves.toEqual(identity)
    } finally {
      await chrome.close()
    }
  })

  test('lists contexts for the connected page without evaluating page content', async () => {
    const chrome = await startFakeChrome([
      { id: 'platform', url: 'https://chatgpt.com/' },
    ])
    const connection = new CDPConnection(chrome.port)
    try {
      await connection.connect('platform')

      const contexts = await connection.listExecutionContexts()

      expect(contexts).toContainEqual(expect.objectContaining({
        id: 7,
        name: 'MCP SuperAssistant',
        origin: 'chrome-extension://test-extension',
      }))
      expect(chrome.methods).toContain('Runtime.enable')
    } finally {
      connection.close()
      await chrome.close()
    }
  })

  test('reuses a responsive SuperAssistant page context without reloading the extension', async () => {
    const chrome = await startFakeChrome(
      [{ id: 'platform', url: 'https://chatgpt.com/' }],
      {
        contexts: [{
          id: 7,
          name: 'MCP SuperAssistant',
          origin: 'chrome-extension://aklgcdphknfhpmhdplmkgmjemojchcea',
        }],
        evaluate: expression => expression.includes('mcp:get-server-config')
          ? { available: true }
          : null,
      },
    )
    try {
      await expect(findExistingSAExtensionContext(chrome.port, 'chatgpt')).resolves.toEqual({
        extensionId: 'aklgcdphknfhpmhdplmkgmjemojchcea',
        requiresPageReload: false,
      })
      expect(chrome.methods).toContain('Runtime.enable')
      expect(chrome.methods).toContain('Runtime.evaluate')
    } finally {
      await chrome.close()
    }
  })

  test('selects the requested SuperAssistant context when another extension is also present', async () => {
    const chrome = await startFakeChrome(
      [{ id: 'platform', url: 'https://use.ai/es' }],
      {
        contexts: [
          {
            id: 7,
            name: 'MCP SuperAssistant',
            origin: 'chrome-extension://aklgcdphknfhpmhdplmkgmjemojchcea',
          },
          {
            id: 8,
            name: 'MCP SuperAssistant',
            origin: 'chrome-extension://bcdefghijklmnopaabcdefghijklmnop',
          },
        ],
        evaluate: (_expression, contextId) => contextId === 8
          ? { available: true }
          : { available: false },
      },
    )
    try {
      await expect(findExistingSAExtensionContext(
        chrome.port,
        'useai',
        'bcdefghijklmnopaabcdefghijklmnop',
      )).resolves.toEqual({
        extensionId: 'bcdefghijklmnopaabcdefghijklmnop',
        requiresPageReload: false,
      })
    } finally {
      await chrome.close()
    }
  })

  test('Arena reuses the SuperAssistant context from the main frame, not an iframe', async () => {
    const evaluatedContexts: number[] = []
    const chrome = await startFakeChrome(
      [{ id: 'platform', url: 'https://arena.ai/text/direct?model_a=max' }],
      {
        contexts: [
          {
            id: 41,
            name: 'MCP SuperAssistant',
            origin: 'chrome-extension://aklgcdphknfhpmhdplmkgmjemojchcea',
            frameId: 'arena-recaptcha',
          },
          {
            id: 42,
            name: 'MCP SuperAssistant',
            origin: 'chrome-extension://aklgcdphknfhpmhdplmkgmjemojchcea',
            frameId: 'arena-main',
          },
        ],
        evaluate: (_expression, contextId) => {
          if (contextId !== undefined) evaluatedContexts.push(contextId)
          return contextId === 42 ? { available: true } : { available: false }
        },
      },
    )
    try {
      await expect(findExistingSAExtensionContext(chrome.port, 'arena')).resolves.toEqual({
        extensionId: 'aklgcdphknfhpmhdplmkgmjemojchcea',
        requiresPageReload: false,
      })
      expect(evaluatedContexts).toEqual([42])
      expect(chrome.methods).toContain('Page.getFrameTree')
    } finally {
      await chrome.close()
    }
  })

  test('Arena forces a reload when SuperAssistant is only present in an iframe', async () => {
    const chrome = await startFakeChrome(
      [{ id: 'platform', url: 'https://arena.ai/text/direct?model_a=max' }],
      {
        contexts: [{
          id: 41,
          name: 'MCP SuperAssistant',
          origin: 'chrome-extension://aklgcdphknfhpmhdplmkgmjemojchcea',
          frameId: 'arena-recaptcha',
        }],
        evaluate: () => ({ available: true }),
      },
    )
    try {
      await expect(findExistingSAExtensionContext(chrome.port, 'arena')).resolves.toEqual({
        extensionId: 'aklgcdphknfhpmhdplmkgmjemojchcea',
        requiresPageReload: true,
      })
      expect(chrome.methods).not.toContain('Runtime.evaluate')
      expect(chrome.methods).toContain('Page.getFrameTree')
    } finally {
      await chrome.close()
    }
  })

  test('requests a page reload for an installed but invalidated SuperAssistant context', async () => {
    const chrome = await startFakeChrome(
      [{ id: 'platform', url: 'https://chatgpt.com/' }],
      {
        contexts: [{
          id: 7,
          name: 'MCP SuperAssistant',
          origin: 'chrome-extension://aklgcdphknfhpmhdplmkgmjemojchcea',
        }],
        evaluate: () => ({ available: false }),
      },
    )
    try {
      await expect(findExistingSAExtensionContext(chrome.port, 'chatgpt')).resolves.toEqual({
        extensionId: 'aklgcdphknfhpmhdplmkgmjemojchcea',
        requiresPageReload: true,
      })
    } finally {
      await chrome.close()
    }
  })

  test('waits briefly for the exact platform tab to appear during Chrome startup', async () => {
    const tabs: Array<{ id: string; url: string }> = []
    const chrome = await startFakeChrome(tabs, {
      contexts: [{
        id: 7,
        name: 'MCP SuperAssistant',
        origin: 'chrome-extension://aklgcdphknfhpmhdplmkgmjemojchcea',
      }],
      evaluate: expression => expression.includes('mcp:get-server-config')
        ? { available: true }
        : null,
    })
    const opening = findExistingSAExtensionContext(chrome.port, 'claude')
    const timer = setTimeout(() => tabs.push({ id: 'claude', url: 'https://claude.ai/' }), 100)
    try {
      await expect(opening).resolves.toEqual({
        extensionId: 'aklgcdphknfhpmhdplmkgmjemojchcea',
        requiresPageReload: false,
      })
    } finally {
      clearTimeout(timer)
      await chrome.close()
    }
  })

  test('reports observed page hosts when the requested platform tab never appears', async () => {
    const chrome = await startFakeChrome([
      { id: 'wrong-platform', url: 'https://chatgpt.com/' },
    ])
    try {
      await expect(waitForPlatformPageTarget(chrome.port, 'claude', 40, 10))
        .rejects.toThrow('observed page hosts: chatgpt.com')
    } finally {
      await chrome.close()
    }
  })

  test('selects Arena Direct Chat over an earlier Arena tab on another route', async () => {
    const chrome = await startFakeChrome([
      { id: 'arena-home', url: 'https://arena.ai/' },
      { id: 'arena-direct', url: 'https://arena.ai/text/direct?model_a=max' },
    ])
    try {
      await expect(waitForPlatformPageTarget(chrome.port, 'arena'))
        .resolves.toMatchObject({ id: 'arena-direct' })
    } finally {
      await chrome.close()
    }
  })

  test('selects a saved Arena conversation route for SuperAssistant setup', async () => {
    const chrome = await startFakeChrome([
      { id: 'arena-home', url: 'https://arena.ai/' },
      { id: 'arena-conversation', url: 'https://arena.ai/c/conversation-id' },
    ])
    try {
      await expect(waitForPlatformPageTarget(chrome.port, 'arena'))
        .resolves.toMatchObject({ id: 'arena-conversation' })
    } finally {
      await chrome.close()
    }
  })

  test('does not mistake an Arena page outside Direct Chat for the platform target', async () => {
    const chrome = await startFakeChrome([
      { id: 'arena-home', url: 'https://arena.ai/' },
    ])
    try {
      await expect(waitForPlatformPageTarget(chrome.port, 'arena', 40, 10))
        .rejects.toThrow('observed page routes: arena.ai/')
    } finally {
      await chrome.close()
    }
  })

  test('does not mistake an Arena Battle route for a saved conversation', async () => {
    const chrome = await startFakeChrome([
      { id: 'arena-battle', url: 'https://arena.ai/battle' },
    ])
    try {
      await expect(waitForPlatformPageTarget(chrome.port, 'arena', 40, 10))
        .rejects.toThrow('observed page routes: arena.ai/battle')
    } finally {
      await chrome.close()
    }
  })

  test('requests a page reload after loading SuperAssistant into a new Chrome profile', async () => {
    const chrome = await startFakeChrome(
      [{ id: 'platform', url: 'https://chatgpt.com/' }],
      {
        contexts: [],
        loadedExtensionId: 'aklgcdphknfhpmhdplmkgmjemojchcea',
      },
    )
    const extensionDir = mkdtempSync(join(tmpdir(), 'openmcp-chrome-extension-test-'))
    const previousSAPath = process.env.OPENMCP_SA_PATH
    writeFileSync(join(extensionDir, 'manifest.json'), '{}')
    process.env.OPENMCP_SA_PATH = extensionDir
    try {
      const context = await ensureSAExtensionLoaded(chrome.port, 'chatgpt')
      expect(context).toEqual({
        extensionId: 'aklgcdphknfhpmhdplmkgmjemojchcea',
        requiresPageReload: true,
      })
      expect(chrome.methods).toContain('Extensions.loadUnpacked')
    } finally {
      if (previousSAPath === undefined) delete process.env.OPENMCP_SA_PATH
      else process.env.OPENMCP_SA_PATH = previousSAPath
      rmSync(extensionDir, { recursive: true, force: true })
      await chrome.close()
    }
  })

  test('does not wait for a platform page when navigation will follow extension setup', async () => {
    const chrome = await startFakeChrome(
      [{ id: 'blank', url: 'about:blank' }],
      {
        initialServiceWorkerId: 'aklgcdphknfhpmhdplmkgmjemojchcea',
        serviceWorkerManifest: {
          version_name: USEAI_COMPACT_EXTENSION_MARKER,
          content_scripts: [{ matches: ['*://use.ai/*', '*://*.use.ai/*'] }],
        },
      },
    )
    try {
      await expect(ensureSAExtensionLoaded(chrome.port, 'useai', true)).resolves.toEqual({
        extensionId: 'aklgcdphknfhpmhdplmkgmjemojchcea',
        requiresPageReload: true,
      })
      expect(chrome.methods).not.toContain('Runtime.enable')
    } finally {
      await chrome.close()
    }
  })

  test('loads the current local extension instead of reusing an older Use AI build', async () => {
    const chrome = await startFakeChrome(
      [{ id: 'blank', url: 'about:blank' }],
      {
        initialServiceWorkerId: 'aklgcdphknfhpmhdplmkgmjemojchcea',
        serviceWorkerManifest: {
          content_scripts: [{ matches: ['*://use.ai/*'] }],
        },
        contexts: [],
        loadedExtensionId: 'local-useai-extension',
      },
    )
    const extensionDir = mkdtempSync(join(tmpdir(), 'openmcp-chrome-extension-test-'))
    const previousSAPath = process.env.OPENMCP_SA_PATH
    writeFileSync(join(extensionDir, 'manifest.json'), JSON.stringify({
      version_name: USEAI_COMPACT_EXTENSION_MARKER,
      content_scripts: [{ matches: ['*://use.ai/*', '*://*.use.ai/*'] }],
    }))
    process.env.OPENMCP_SA_PATH = extensionDir
    try {
      const context = await ensureSAExtensionLoaded(chrome.port, 'useai', true)
      expect(context).toEqual({
        extensionId: 'local-useai-extension',
        requiresPageReload: true,
      })
      expect(chrome.methods).toContain('Extensions.loadUnpacked')
    } finally {
      if (previousSAPath === undefined) delete process.env.OPENMCP_SA_PATH
      else process.env.OPENMCP_SA_PATH = previousSAPath
      rmSync(extensionDir, { recursive: true, force: true })
      await chrome.close()
    }
  })

  test('rejects a local Use AI build without the compact-composer marker or content script', async () => {
    const chrome = await startFakeChrome(
      [{ id: 'platform', url: 'https://use.ai/es' }],
      { contexts: [], loadedExtensionId: 'local-useai-extension' },
    )
    const extensionDir = mkdtempSync(join(tmpdir(), 'openmcp-chrome-extension-test-'))
    const previousSAPath = process.env.OPENMCP_SA_PATH
    writeFileSync(join(extensionDir, 'manifest.json'), JSON.stringify({
      content_scripts: [{ matches: ['*://use.ai/*'] }],
    }))
    process.env.OPENMCP_SA_PATH = extensionDir
    try {
      await expect(ensureSAExtensionLoaded(chrome.port, 'useai'))
        .rejects.toThrow('does not include the current Use AI compact-composer support')
      expect(chrome.methods).not.toContain('Extensions.loadUnpacked')
    } finally {
      if (previousSAPath === undefined) delete process.env.OPENMCP_SA_PATH
      else process.env.OPENMCP_SA_PATH = previousSAPath
      rmSync(extensionDir, { recursive: true, force: true })
      await chrome.close()
    }
  })

  test('loads the Arena-compatible local extension instead of reusing an older service worker', async () => {
    const chrome = await startFakeChrome(
      [{ id: 'platform', url: 'https://arena.ai/text/direct?model_a=max' }],
      {
        initialServiceWorkerId: 'aklgcdphknfhpmhdplmkgmjemojchcea',
        serviceWorkerManifestName: 'MCP SuperAssistant',
        serviceWorkerManifest: { content_scripts: [] },
        contexts: [],
        loadedExtensionId: 'local-arena-extension',
      },
    )
    const extensionDir = mkdtempSync(join(tmpdir(), 'openmcp-chrome-extension-test-'))
    const previousSAPath = process.env.OPENMCP_SA_PATH
    writeFileSync(join(extensionDir, 'manifest.json'), JSON.stringify({
      content_scripts: [{
        matches: ['*://arena.ai/text/direct*', '*://arena.ai/c/*'],
      }],
    }))
    process.env.OPENMCP_SA_PATH = extensionDir
    try {
      const context = await ensureSAExtensionLoaded(chrome.port, 'arena')
      expect(context).toEqual({
        extensionId: 'local-arena-extension',
        requiresPageReload: true,
      })
      expect(chrome.methods).toContain('Extensions.loadUnpacked')
    } finally {
      if (previousSAPath === undefined) delete process.env.OPENMCP_SA_PATH
      else process.env.OPENMCP_SA_PATH = previousSAPath
      rmSync(extensionDir, { recursive: true, force: true })
      await chrome.close()
    }
  })

  test('reuses an active extension when its manifest supports Arena Direct Chat and conversations', async () => {
    const chrome = await startFakeChrome(
      [{ id: 'platform', url: 'https://arena.ai/text/direct?model_a=max' }],
      {
        initialServiceWorkerId: 'aklgcdphknfhpmhdplmkgmjemojchcea',
        serviceWorkerManifestName: 'MCP SuperAssistant',
        serviceWorkerManifest: {
          content_scripts: [{
            matches: ['*://arena.ai/text/direct*', '*://arena.ai/c/*'],
          }],
        },
        contexts: [],
      },
    )
    try {
      const context = await ensureSAExtensionLoaded(chrome.port, 'arena')
      expect(context).toEqual({
        extensionId: 'aklgcdphknfhpmhdplmkgmjemojchcea',
        requiresPageReload: true,
      })
      expect(chrome.methods).not.toContain('Extensions.loadUnpacked')
    } finally {
      await chrome.close()
    }
  })

  test('rejects a local extension bundle without Arena Direct Chat support', async () => {
    const chrome = await startFakeChrome(
      [{ id: 'platform', url: 'https://arena.ai/text/direct?model_a=max' }],
      { contexts: [], loadedExtensionId: 'local-extension' },
    )
    const extensionDir = mkdtempSync(join(tmpdir(), 'openmcp-chrome-extension-test-'))
    const previousSAPath = process.env.OPENMCP_SA_PATH
    writeFileSync(join(extensionDir, 'manifest.json'), JSON.stringify({ content_scripts: [] }))
    process.env.OPENMCP_SA_PATH = extensionDir
    try {
      await expect(ensureSAExtensionLoaded(chrome.port, 'arena'))
        .rejects.toThrow('does not include the Arena Direct Chat content script')
      expect(chrome.methods).not.toContain('Extensions.loadUnpacked')
    } finally {
      if (previousSAPath === undefined) delete process.env.OPENMCP_SA_PATH
      else process.env.OPENMCP_SA_PATH = previousSAPath
      rmSync(extensionDir, { recursive: true, force: true })
      await chrome.close()
    }
  })

  test('rejects a local extension that injects on Direct Chat but not conversations', async () => {
    const chrome = await startFakeChrome(
      [{ id: 'platform', url: 'https://arena.ai/text/direct?model_a=max' }],
      { contexts: [], loadedExtensionId: 'local-extension' },
    )
    const extensionDir = mkdtempSync(join(tmpdir(), 'openmcp-chrome-extension-test-'))
    const previousSAPath = process.env.OPENMCP_SA_PATH
    writeFileSync(join(extensionDir, 'manifest.json'), JSON.stringify({
      content_scripts: [{ matches: ['*://arena.ai/text/direct*'] }],
    }))
    process.env.OPENMCP_SA_PATH = extensionDir
    try {
      await expect(ensureSAExtensionLoaded(chrome.port, 'arena'))
        .rejects.toThrow('does not include the Arena Direct Chat content script')
      expect(chrome.methods).not.toContain('Extensions.loadUnpacked')
    } finally {
      if (previousSAPath === undefined) delete process.env.OPENMCP_SA_PATH
      else process.env.OPENMCP_SA_PATH = previousSAPath
      rmSync(extensionDir, { recursive: true, force: true })
      await chrome.close()
    }
  })
})

describe('background Chrome launch policy', () => {
  test('keeps copied Chrome profiles visible for possible account sign-in', () => {
    expect(shouldStartChromeMinimized('chrome-profile')).toBe(false)
    expect(shouldStartChromeMinimized('clean')).toBe(true)
    expect(shouldStartChromeMinimized('chrome-profile', true)).toBe(true)
  })

  test('starts relays minimized with background execution throttling disabled', () => {
    const args = buildChromeLaunchArgs(9222, 'C:\\relay-profile')

    expect(args).toContain('--start-minimized')
    expect(args).toContain('--disable-background-timer-throttling')
    expect(args).toContain('--disable-backgrounding-occluded-windows')
    expect(args).toContain('--disable-renderer-backgrounding')
    expect(args).toContain('--disable-features=IntensiveWakeUpThrottling')
    expect(args).toContain('--disable-background-mode')
  })

  test('allows an explicitly interactive relay without relaxing background timer protections', () => {
    const args = buildChromeLaunchArgs(9223, 'C:\\relay-profile', false)

    expect(args).not.toContain('--start-minimized')
    expect(args).toContain('--disable-background-timer-throttling')
    expect(args).toContain('--disable-backgrounding-occluded-windows')
    expect(args).toContain('--disable-renderer-backgrounding')
    expect(args).toContain('--disable-features=IntensiveWakeUpThrottling')
  })
})

describe('Master Session transfer policy', () => {
  test('does not transfer account cookies when session mode is omitted', () => {
    expect(shouldTransferMasterSession('https://chatgpt.com/')).toBe(false)
  })

  test('does not transfer account cookies to clean guest relays', () => {
    expect(shouldTransferMasterSession('https://chatgpt.com/', 'clean')).toBe(false)
  })

  test('transfers account cookies only when authentication is explicitly selected', () => {
    expect(shouldTransferMasterSession('https://chatgpt.com/', 'authenticated')).toBe(true)
  })

  test('does not transfer Master cookies when using an isolated Chrome profile copy', () => {
    expect(shouldTransferMasterSession('https://chatgpt.com/', 'chrome-profile')).toBe(false)
  })

  test('never transfers ChatGPT cookies to a different platform URL', () => {
    expect(shouldTransferMasterSession('https://gemini.google.com/', 'authenticated')).toBe(false)
  })
})

describe('Relay viewport capture', () => {
  test('captures one supported platform tab without issuing navigation or focus commands', async () => {
    const chrome = await startFakeChrome([
      { id: 'chat-page', url: 'https://chatgpt.com/' },
    ])
    try {
      const screenshot = await captureRelayScreenshot('relay-test', chrome.port, 'chatgpt')
      expect(screenshot).toMatchObject({
        agentId: 'relay-test',
        platformId: 'chatgpt',
        mimeType: 'image/jpeg',
        data: '/9j/2Q==',
      })
      expect(chrome.methods).toEqual(['Page.captureScreenshot'])
    } finally {
      await chrome.close()
    }
  })

  test('refuses to choose between multiple tabs for the selected platform', async () => {
    const chrome = await startFakeChrome([
      { id: 'chat-page-one', url: 'https://chatgpt.com/' },
      { id: 'chat-page-two', url: 'https://chat.openai.com/' },
    ])
    try {
      await expect(captureRelayScreenshot('relay-test', chrome.port, 'chatgpt'))
        .rejects.toThrow(/Multiple ChatGPT pages found/i)
      expect(chrome.methods).toEqual([])
    } finally {
      await chrome.close()
    }
  })
})

describe('ensureSAExtensionLoaded with a pinned extension version', () => {
  const ARENA_MANIFEST = {
    name: 'MCP SuperAssistant',
    version: '0.6.0',
    content_scripts: [{ matches: ['*://arena.ai/text/direct*', '*://arena.ai/c/*'] }],
  }
  const OTHER_BUILD_ID = 'aklgcdphknfhpmhdplmkgmjemojchcea'
  const UNEXPECTED_ID = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'
  const pinned = { extensionVersion: 'pinned-test' }

  // One frozen build ("pinned-test") in a temporary catalog wired through OPENMCP_SA_CATALOG_DIR.
  // restore() puts the environment back and removes the temporary folders.
  function withFrozenBuild(manifest: Record<string, unknown> = ARENA_MANIFEST) {
    const root = mkdtempSync(join(tmpdir(), 'openmcp-sa-catalog-test-'))
    const source = mkdtempSync(join(tmpdir(), 'openmcp-sa-source-test-'))
    writeFileSync(join(source, 'manifest.json'), JSON.stringify(manifest))
    const frozen = freezeSAExtensionVersion({ id: 'pinned-test', sourceDir: source, root })
    const previousCatalogDir = process.env.OPENMCP_SA_CATALOG_DIR
    const previousSAPath = process.env.OPENMCP_SA_PATH
    process.env.OPENMCP_SA_CATALOG_DIR = root
    return {
      frozen,
      restore: () => {
        if (previousCatalogDir === undefined) delete process.env.OPENMCP_SA_CATALOG_DIR
        else process.env.OPENMCP_SA_CATALOG_DIR = previousCatalogDir
        if (previousSAPath === undefined) delete process.env.OPENMCP_SA_PATH
        else process.env.OPENMCP_SA_PATH = previousSAPath
        rmSync(root, { recursive: true, force: true })
        rmSync(source, { recursive: true, force: true })
      },
    }
  }

  test('a clean start loads the frozen folder and never the global build', async () => {
    const { frozen, restore } = withFrozenBuild()
    const globalDir = mkdtempSync(join(tmpdir(), 'openmcp-chrome-extension-test-'))
    writeFileSync(join(globalDir, 'manifest.json'), JSON.stringify(ARENA_MANIFEST))
    process.env.OPENMCP_SA_PATH = globalDir
    const chrome = await startFakeChrome(
      [{ id: 'platform', url: 'https://arena.ai/text/direct?model_a=max' }],
      { contexts: [], loadedExtensionId: frozen.extensionId },
    )
    try {
      const context = await ensureSAExtensionLoaded(chrome.port, 'arena', true, pinned)
      expect(context).toEqual({ extensionId: frozen.extensionId, requiresPageReload: true })
      expect(chrome.loadUnpackedPaths).toEqual([frozen.dir])
    } finally {
      rmSync(globalDir, { recursive: true, force: true })
      restore()
      await chrome.close()
    }
  })

  test('reports the ID Chrome really assigned when it differs from the one the catalog predicted', async () => {
    const { frozen, restore } = withFrozenBuild()
    const chrome = await startFakeChrome(
      [{ id: 'blank', url: 'about:blank' }],
      { contexts: [], loadedExtensionId: UNEXPECTED_ID },
    )
    const originalWarn = console.warn
    const warnings: string[] = []
    console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(' ')) }
    try {
      const context = await ensureSAExtensionLoaded(chrome.port, 'arena', true, pinned)
      expect(context).toEqual({ extensionId: UNEXPECTED_ID, requiresPageReload: true })
      expect(warnings.some(line => line.includes(UNEXPECTED_ID) && line.includes(frozen.extensionId))).toBe(true)
    } finally {
      console.warn = originalWarn
      restore()
      await chrome.close()
    }
  })

  test('reuses the running SuperAssistant when it already is the pinned build', async () => {
    const { frozen, restore } = withFrozenBuild()
    const chrome = await startFakeChrome(
      [{ id: 'blank', url: 'about:blank' }],
      { initialServiceWorkerId: frozen.extensionId },
    )
    try {
      await expect(ensureSAExtensionLoaded(chrome.port, 'arena', true, pinned))
        .resolves.toEqual({ extensionId: frozen.extensionId, requiresPageReload: true })
      expect(chrome.methods).not.toContain('Extensions.loadUnpacked')
    } finally {
      restore()
      await chrome.close()
    }
  })

  test('keeps a live page context only when it belongs to the pinned build', async () => {
    const { frozen, restore } = withFrozenBuild()
    const chrome = await startFakeChrome(
      [{ id: 'platform', url: 'https://chatgpt.com/' }],
      {
        initialServiceWorkerId: frozen.extensionId,
        contexts: [{ id: 7, name: 'MCP SuperAssistant', origin: `chrome-extension://${frozen.extensionId}` }],
        evaluate: () => ({ available: true }),
      },
    )
    try {
      await expect(ensureSAExtensionLoaded(chrome.port, 'chatgpt', false, pinned))
        .resolves.toEqual({ extensionId: frozen.extensionId, requiresPageReload: false })
      expect(chrome.methods).not.toContain('Extensions.loadUnpacked')
    } finally {
      restore()
      await chrome.close()
    }
  })

  test('does not mistake the live page context of another build for the pinned one', async () => {
    const { frozen, restore } = withFrozenBuild()
    const chrome = await startFakeChrome(
      [{ id: 'platform', url: 'https://chatgpt.com/' }],
      {
        initialServiceWorkerId: frozen.extensionId,
        contexts: [{ id: 7, name: 'MCP SuperAssistant', origin: `chrome-extension://${OTHER_BUILD_ID}` }],
        evaluate: () => ({ available: true }),
      },
    )
    try {
      await expect(ensureSAExtensionLoaded(chrome.port, 'chatgpt', false, pinned))
        .resolves.toEqual({ extensionId: frozen.extensionId, requiresPageReload: true })
      expect(chrome.methods).not.toContain('Extensions.loadUnpacked')
    } finally {
      restore()
      await chrome.close()
    }
  })

  test('refuses to add the pinned build next to a different SuperAssistant that is running', async () => {
    const { restore } = withFrozenBuild()
    const chrome = await startFakeChrome(
      [{ id: 'blank', url: 'about:blank' }],
      { initialServiceWorkerId: OTHER_BUILD_ID, loadedExtensionId: UNEXPECTED_ID },
    )
    try {
      await expect(ensureSAExtensionLoaded(chrome.port, 'arena', true, pinned))
        .rejects.toThrow('ya ejecuta otra build de SuperAssistant')
      expect(chrome.methods).not.toContain('Extensions.loadUnpacked')
    } finally {
      restore()
      await chrome.close()
    }
  })

  test('an unknown or malformed pinned version is an explicit error and never falls back to the global build', async () => {
    const { restore } = withFrozenBuild()
    const globalDir = mkdtempSync(join(tmpdir(), 'openmcp-chrome-extension-test-'))
    writeFileSync(join(globalDir, 'manifest.json'), JSON.stringify(ARENA_MANIFEST))
    process.env.OPENMCP_SA_PATH = globalDir
    const chrome = await startFakeChrome(
      [{ id: 'blank', url: 'about:blank' }],
      { contexts: [], loadedExtensionId: OTHER_BUILD_ID },
    )
    try {
      await expect(ensureSAExtensionLoaded(chrome.port, 'arena', true, { extensionVersion: 'does-not-exist' }))
        .rejects.toThrow('no existe o está incompleta')
      await expect(ensureSAExtensionLoaded(chrome.port, 'arena', true, { extensionVersion: '../escape' }))
        .rejects.toThrow('no es válido')
      expect(chrome.loadUnpackedPaths).toEqual([])
    } finally {
      rmSync(globalDir, { recursive: true, force: true })
      restore()
      await chrome.close()
    }
  })

  test('a frozen build without Arena Direct Chat is rejected for Arena before anything is loaded', async () => {
    const { restore } = withFrozenBuild({ name: 'MCP SuperAssistant', version: '0.1.0', content_scripts: [] })
    const chrome = await startFakeChrome(
      [{ id: 'blank', url: 'about:blank' }],
      { contexts: [], loadedExtensionId: UNEXPECTED_ID },
    )
    try {
      await expect(ensureSAExtensionLoaded(chrome.port, 'arena', true, pinned))
        .rejects.toThrow('no incluye el content script de Arena Direct Chat')
      expect(chrome.loadUnpackedPaths).toEqual([])
    } finally {
      restore()
      await chrome.close()
    }
  })

  test('Use AI needs the compact-composer marker in the frozen manifest', async () => {
    const { restore } = withFrozenBuild({
      name: 'MCP SuperAssistant',
      version: '0.1.0',
      content_scripts: [{ matches: ['*://use.ai/*'] }],
    })
    const chrome = await startFakeChrome(
      [{ id: 'blank', url: 'about:blank' }],
      { contexts: [], loadedExtensionId: UNEXPECTED_ID },
    )
    try {
      await expect(ensureSAExtensionLoaded(chrome.port, 'useai', true, pinned))
        .rejects.toThrow('no incluye el compact-composer actual de Use AI')
      expect(chrome.loadUnpackedPaths).toEqual([])
    } finally {
      restore()
      await chrome.close()
    }
  })

  test('a frozen Use AI build that carries the compact-composer marker is loaded', async () => {
    const { frozen, restore } = withFrozenBuild({
      name: 'MCP SuperAssistant',
      version: '0.1.0',
      version_name: USEAI_COMPACT_EXTENSION_MARKER,
      content_scripts: [{ matches: ['*://use.ai/*'] }],
    })
    const chrome = await startFakeChrome(
      [{ id: 'blank', url: 'about:blank' }],
      { contexts: [], loadedExtensionId: frozen.extensionId },
    )
    try {
      await expect(ensureSAExtensionLoaded(chrome.port, 'useai', true, pinned))
        .resolves.toEqual({ extensionId: frozen.extensionId, requiresPageReload: true })
      expect(chrome.loadUnpackedPaths).toEqual([frozen.dir])
    } finally {
      restore()
      await chrome.close()
    }
  })

  test('"default" and blank selections keep the historical behaviour: the global build, no catalog lookup', async () => {
    const { restore } = withFrozenBuild()
    const globalDir = mkdtempSync(join(tmpdir(), 'openmcp-chrome-extension-test-'))
    writeFileSync(join(globalDir, 'manifest.json'), '{}')
    process.env.OPENMCP_SA_PATH = globalDir
    try {
      for (const extensionVersion of ['default', '   ']) {
        const chrome = await startFakeChrome(
          [{ id: 'platform', url: 'https://chatgpt.com/' }],
          { contexts: [], loadedExtensionId: OTHER_BUILD_ID },
        )
        try {
          await expect(ensureSAExtensionLoaded(chrome.port, 'chatgpt', false, { extensionVersion }))
            .resolves.toEqual({ extensionId: OTHER_BUILD_ID, requiresPageReload: true })
          expect(chrome.loadUnpackedPaths).toEqual([globalDir])
        } finally {
          await chrome.close()
        }
      }
    } finally {
      rmSync(globalDir, { recursive: true, force: true })
      restore()
    }
  })

  test('reports an explicit error when Chrome returns no ID for the frozen folder', async () => {
    const { frozen, restore } = withFrozenBuild()
    const chrome = await startFakeChrome([{ id: 'blank', url: 'about:blank' }], { contexts: [] })
    const originalWarn = console.warn
    console.warn = () => {}
    try {
      await expect(ensureSAExtensionLoaded(chrome.port, 'arena', true, pinned))
        .rejects.toThrow('No se pudo cargar la versión de extensión "pinned-test"')
      expect(chrome.loadUnpackedPaths).toEqual([frozen.dir])
    } finally {
      console.warn = originalWarn
      restore()
      await chrome.close()
    }
  })
})
