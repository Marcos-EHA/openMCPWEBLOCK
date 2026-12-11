import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import puppeteer, { type Browser, type Page } from 'puppeteer-core'

// Pruebas del panel «Revisión previa» del diálogo de lanzamiento.
// Archivo aparte: no modifica la preparación ni las pruebas de launchDialog.browser.test.ts.

let browser: Browser
let page: Page
const source = readFileSync(new URL('./launchDialog.js', import.meta.url), 'utf8')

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
      requests: [] as any[],
      reply: { status: 200, body: {} } as { status: number, body: any },
      hold: false,
      release: null as null | (() => void),
    }
    ;(window as any).__preflight = state
    ;(window as any).loadWorkspaceMcpConnections = () => {}
    const json = (body: any, status = 200) => new Response(JSON.stringify(body), { status })
    Object.defineProperty(window, 'fetch', {
      configurable: true,
      value: async (input: URL | RequestInfo, init?: RequestInit) => {
        const url = String(input)
        if (url === '/api/master-sessions') return json({
          masterSessions: [{
            id: 'astra-gpt', name: 'Astra GPT', platformId: 'chatx',
            debugPort: 9400, workspaceWorker: false, statusPending: true,
          }],
        })
        if (url === '/api/status') return json({
          agents: [],
          mcpExecutionMode: 'web',
          platforms: [{ id: 'chatgpt', name: 'ChatGPT' }, { id: 'chatx', name: 'ChatX' }],
          masterSessions: [{
            id: 'astra-gpt', name: 'Astra GPT', platformId: 'chatx',
            debugPort: 9400, active: false, authenticated: false,
          }],
          chromeProfiles: [{ id: 'Profile 2', name: 'Elias Google' }],
          apiOrchestratorModels: [{ id: 'gemini-3.8-flash', label: 'Gemini 3.8 Flash' }],
          apiOrchestratorModel: 'gemini-3.8-flash',
          memory: null,
          localInstances: [],
          localPlatforms: [{
            id: 'antigravity', name: 'Antigravity', description: 'Google Antigravity',
            installed: true, launchMethod: 'spawn',
          }],
        })
        if (url === '/api/launch-operations') return json({ operations: [] })
        if (url === '/api/launch-preflight') {
          state.requests.push(JSON.parse(String(init?.body)))
          if (state.hold) await new Promise<void>(resolve => { state.release = resolve })
          return json(state.reply.body, state.reply.status)
        }
        throw new Error('Unexpected test request: ' + url)
      },
    })
  })
  await page.addScriptTag({ content: source })
})
afterEach(async () => { await page?.close() })

const sampleReport = {
  generatedAt: '2026-12-10T10:00:00.000Z',
  durationMs: 12,
  target: 'local',
  verdict: 'caution',
  summary: '1 aviso',
  counts: { ok: 1, warning: 1, error: 0 },
  sources: [],
  checks: [
    { id: 'general.memory', subject: 'general', level: 'ok', title: 'Memoria disponible', detail: 'Hay 8 GB libres' },
    {
      id: 'antigravity.port', subject: 'antigravity', level: 'warning', title: 'Puerto ocupado',
      detail: 'El puerto 9300 está en uso', action: 'Cierra el otro proceso', technical: 'EADDRINUSE 9300',
    },
  ],
}

async function open() { await page.evaluate(() => (window as any).createLaunchDialog()) }
async function setReply(status: number, body: unknown) {
  await page.evaluate((s, b) => { (window as any).__preflight.reply = { status: s, body: b } }, status, body as any)
}
async function holdReplies() { await page.evaluate(() => { (window as any).__preflight.hold = true }) }
async function releaseReplies() {
  await page.evaluate(() => {
    const state = (window as any).__preflight
    state.hold = false
    state.release?.()
  })
}
async function waitForRequests(count: number) {
  await page.waitForFunction(n => (window as any).__preflight.requests.length === n, {}, count)
}
async function waitForPanel() {
  await page.waitForFunction(() => !(document.querySelector('#launch-preflight') as HTMLElement).hidden)
}
async function waitForIdleButton() {
  await page.waitForFunction(() => {
    const button = document.querySelector('#launch-preflight-button') as HTMLButtonElement
    return !button.disabled && button.textContent === 'Revisar antes de lanzar'
  })
}
async function panelHidden() { return page.$eval('#launch-preflight', node => (node as HTMLElement).hidden) }
async function bodyChildren() { return page.$eval('#launch-preflight-body', node => node.children.length) }
async function errorText() { return page.$eval('#launch-error', node => node.textContent || '') }

describe('launch dialog preflight panel', () => {
  test('starts hidden and draws the report with verdict, levels, action and technical detail', async () => {
    await open()
    expect(await panelHidden()).toBe(true)
    await page.select('#launch-target', 'local')
    await setReply(200, sampleReport)
    await page.click('#launch-preflight-button')
    await waitForPanel()
    await waitForIdleButton()

    expect(await page.evaluate(() => (window as any).__preflight.requests)).toEqual([{ target: 'local' }])
    expect(await page.$eval('#launch-preflight', node => (node as HTMLElement).dataset.verdict)).toBe('caution')
    expect(await page.$eval('.launch-preflight-summary', node => node.textContent)).toBe('CON AVISOS · 1 aviso')
    const checks = await page.$$eval('.launch-preflight-check', nodes => nodes.map(node => ({
      cls: node.className,
      title: node.querySelector('strong')?.textContent ?? null,
      action: node.querySelector('.launch-preflight-action')?.textContent ?? null,
      technical: node.querySelector('code')?.textContent ?? null,
    })))
    expect(checks).toEqual([
      { cls: 'launch-preflight-check ok', title: '✔ Memoria disponible', action: null, technical: null },
      {
        cls: 'launch-preflight-check warning',
        title: '⚠ [antigravity] Puerto ocupado',
        action: '→ Cierra el otro proceso',
        technical: 'EADDRINUSE 9300',
      },
    ])
    expect(await errorText()).toBe('')
  })

  test('the report is informational and does not disable the launch button', async () => {
    await open()
    await page.waitForFunction(() => document.querySelector('#launch-local-platform option[value="antigravity"]'))
    await page.select('#launch-target', 'local')
    await page.select('#launch-local-platform', 'antigravity')
    await page.waitForFunction(() => !(document.querySelector('#launch-submit') as HTMLButtonElement).disabled)
    await setReply(200, { ...sampleReport, verdict: 'blocked', summary: '1 problema' })
    await page.click('#launch-preflight-button')
    await waitForPanel()
    expect(await page.$eval('#launch-preflight', node => (node as HTMLElement).dataset.verdict)).toBe('blocked')
    expect(await page.$eval('.launch-preflight-summary', node => node.textContent)).toBe('CON PROBLEMAS · 1 problema')
    expect(await page.$eval('#launch-submit', node => (node as HTMLButtonElement).disabled)).toBe(false)
  })

  test('clears the report when the launch type changes', async () => {
    await open()
    await page.select('#launch-target', 'local')
    await setReply(200, sampleReport)
    await page.click('#launch-preflight-button')
    await waitForPanel()
    expect(await bodyChildren()).toBeGreaterThan(0)

    await page.select('#launch-target', 'master')
    expect(await panelHidden()).toBe(true)
    expect(await bodyChildren()).toBe(0)
  })

  test('discards a stale report that arrives after the launch type changed', async () => {
    await open()
    await page.select('#launch-target', 'local')
    await setReply(200, sampleReport)
    await holdReplies()
    await page.click('#launch-preflight-button')
    await waitForRequests(1)
    expect(await page.$eval('#launch-preflight-button', node => (node as HTMLButtonElement).textContent)).toBe('Revisando…')

    await page.select('#launch-target', 'master')
    await releaseReplies()
    await waitForIdleButton()

    expect(await panelHidden()).toBe(true)
    expect(await bodyChildren()).toBe(0)
    expect(await errorText()).toBe('')
  })

  test('does not send a second request while one is in flight', async () => {
    await open()
    await page.select('#launch-target', 'local')
    await setReply(200, sampleReport)
    await holdReplies()
    await page.click('#launch-preflight-button')
    await waitForRequests(1)
    await page.click('#launch-preflight-button')
    expect(await page.evaluate(() => (window as any).__preflight.requests.length)).toBe(1)
    await releaseReplies()
    await waitForPanel()
    await waitForIdleButton()
    expect(await page.evaluate(() => (window as any).__preflight.requests.length)).toBe(1)
  })

  test('renders report text as plain text and never as markup', async () => {
    await open()
    await page.select('#launch-target', 'local')
    await setReply(200, {
      verdict: 'surprise',
      summary: '<img src=x onerror=window.__pwned=1>',
      checks: [{
        id: 'x', subject: '<i>sujeto</i>', level: 'weird',
        title: '<b>negrita</b>',
        detail: '<script>window.__pwned=2</script>',
        action: '<u>accion</u>',
        technical: '<svg onload=window.__pwned=3>',
      }],
    })
    await page.click('#launch-preflight-button')
    await waitForPanel()
    await waitForIdleButton()

    const injected = await page.$eval('#launch-preflight-body', node => node.querySelectorAll('img, b, i, u, script, svg').length)
    expect(injected).toBe(0)
    expect(await page.evaluate(() => (window as any).__pwned)).toBeUndefined()
    const rendered = await page.$eval('#launch-preflight-body', node => node.textContent || '')
    expect(rendered).toContain('<img src=x onerror=window.__pwned=1>')
    expect(rendered).toContain('<b>negrita</b>')
    expect(rendered).toContain('<script>window.__pwned=2</script>')
    expect(rendered).toContain('<svg onload=window.__pwned=3>')
    // Veredicto y nivel desconocidos se degradan a valores conocidos.
    expect(await page.$eval('#launch-preflight', node => (node as HTMLElement).dataset.verdict)).toBe('caution')
    expect(await page.$eval('.launch-preflight-check', node => node.className)).toBe('launch-preflight-check warning')
  })

  test('shows the server error and keeps the panel hidden when the review fails', async () => {
    await open()
    await page.select('#launch-target', 'local')
    await setReply(503, { error: 'Sin verificador disponible' })
    await page.click('#launch-preflight-button')
    await page.waitForFunction(() =>
      (document.querySelector('#launch-error')?.textContent || '').includes('No se pudo completar la revisión previa'),
    )
    await waitForIdleButton()
    expect(await errorText()).toBe('No se pudo completar la revisión previa: Sin verificador disponible')
    expect(await panelHidden()).toBe(true)
  })

  test('master target asks for a selection first and then sends the selected sessions', async () => {
    await open()
    await page.select('#launch-target', 'master')
    await page.waitForSelector('#launch-masters input[value=astra-gpt]')
    await page.click('#launch-preflight-button')
    expect(await errorText()).toBe('Selecciona al menos una Master Session para revisarla.')
    expect(await page.evaluate(() => (window as any).__preflight.requests.length)).toBe(0)
    expect(await panelHidden()).toBe(true)

    await setReply(200, { ...sampleReport, target: 'master', verdict: 'ready', summary: 'Todo en orden', checks: [] })
    await page.click('#launch-masters input[value=astra-gpt]')
    await page.click('#launch-preflight-button')
    await waitForPanel()
    await waitForIdleButton()
    expect(await page.evaluate(() => (window as any).__preflight.requests)).toEqual([{
      target: 'master',
      masterSessionSourceIds: ['astra-gpt'],
      prepareSuperAssistant: true,
    }])
    expect(await errorText()).toBe('')
    expect(await page.$eval('.launch-preflight-summary', node => node.textContent)).toBe('LISTO · Todo en orden')
  })
})
