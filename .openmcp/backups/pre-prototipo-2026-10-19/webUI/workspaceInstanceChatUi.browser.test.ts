import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import puppeteer, { type Browser } from 'puppeteer-core'

let browser: Browser
let server: ReturnType<typeof Bun.serve>
const messages = new Map<string, Array<Record<string, unknown>>>()
const sent: Array<{ instanceId: string; text: string; conversationId: string }> = []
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
          masterSessions: [],
          localInstances: [],
          workspaceParticipants: [],
          workspaceTasks: [],
          workspaceMessages: [],
        })
      }
      if (url.pathname === '/api/canvas') {
        return Response.json({
          snapshot: { findings: 0, activeWorkers: 0 },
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
      if (url.pathname === '/api/workspace/instance-chat') {
        const instanceId = url.searchParams.get('instanceId') || ''
        const conversationId = url.searchParams.get('conversationId') || 'main'
        const key = `${instanceId}\0${conversationId}`
        if (request.method === 'GET') return Response.json({ messages: messages.get(key) || [] })
        const body = await request.json() as { instanceId: string; text: string; conversationId: string }
        sent.push(body)
        const history = [
          { id: 'user-1', instanceId, conversationId, role: 'user', text: body.text, timestamp: 1 },
          { id: 'assistant-1', instanceId, conversationId, role: 'assistant', text: 'Respuesta fixture', timestamp: 2 },
        ]
        messages.set(key, history)
        return Response.json({ ok: true, response: 'Respuesta fixture', messages: history })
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
        await page.evaluate(() => Reflect.get(window, 'workspaceLayout').preset('work'))
        await page.waitForFunction(() => [...document.querySelectorAll<HTMLElement>('.instance-chat-panel')]
          .some(panel => panel.getClientRects().length > 0))
        expect(await page.evaluate(() => [...document.querySelectorAll<HTMLElement>('.instance-chat-panel')]
          .some(panel => panel.getClientRects().length > 0))).toBe(true)
        await page.evaluate(() => {
          const panel = [...document.querySelectorAll<HTMLElement>('.instance-chat-panel')]
            .find(element => element.getClientRects().length > 0)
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
          conversationId: 'main',
        }])
        const historyText = await page.evaluate(() => document.querySelector('.instance-chat-history')?.textContent)
        expect(historyText).toContain('Continúa este trabajo')
        expect(historyText).toContain('Respuesta fixture')
      } finally {
        await page.close()
      }
    })
  }
})
