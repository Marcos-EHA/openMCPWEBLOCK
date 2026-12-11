import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import puppeteer, { type Browser, type Page } from 'puppeteer-core'

declare global {
  interface Window {
    initProjectDocs: () => void
  }
}

const source = readFileSync(new URL('./projectDocs.js', import.meta.url), 'utf8')
const pngData = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3])
let browser: Browser
let server: ReturnType<typeof Bun.serve>
let tasks: Array<Record<string, unknown>>
let ideas: Array<Record<string, unknown>>
const writes: Array<Record<string, unknown>> = []

function payload() {
  const grouped = (status: string) => tasks
    .filter(task => task.status === status)
    .map(({ id, title }) => ({ id, title }))
  return {
    updatedAt: new Date().toISOString(),
    notes: [],
    documents: {
      plan: {
        source: '.openmcp/lienzo/register.json',
        available: true,
        register: {
          records: tasks,
          inProgress: grouped('in_progress'),
          pending: grouped('pending'),
          completed: grouped('completed'),
          needsReview: grouped('review'),
          blocked: grouped('blocked'),
        },
      },
      state: { available: true, source: '.openmcp/lienzo/register.json', summary: 'Estado.' },
      blockers: {
        available: true,
        source: '.openmcp/lienzo/register.json',
        summary: 'Sin bloqueantes.',
        records: [],
      },
      notes: [],
      ideas: { available: true, source: '.openmcp/lienzo/register.json', records: ideas },
    },
    components: [
      { id: 'project-plan', title: 'Plan del proyecto', description: 'Plan', target: 'sec-project-documents', documentView: 'plan' },
      { id: 'workspace-instances', title: 'Instancias y workers', description: 'Instancias', target: 'canvas-instances' },
      { id: 'workspace-mcp-connections', title: 'Conexiones MCP del Workspace', description: 'MCP', target: 'launch-adapt-settings' },
    ],
  }
}

beforeAll(async () => {
  const executablePath = [
    process.env.CHROME_PATH,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    join(process.env.LOCALAPPDATA || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
  ].find(path => path && existsSync(path))
  if (!executablePath) throw new Error('Chrome executable unavailable for Canvas task tests.')
  server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const url = new URL(request.url)
      if (url.pathname === '/') {
        return new Response(`
          <div id="project-docs-status"></div>
          <div id="project-task-area">
            <div class="project-task-views">
              <button type="button" data-project-task-view="summary">Resumen</button>
              <button type="button" data-project-task-view="list">Lista</button>
              <button type="button" data-project-task-view="board">Tablero</button>
            </div>
            <div id="project-task-filters">
              <select id="project-task-filter">
                <option value="all">Todos</option><option value="review">Por revisar</option>
                <option value="pending">Pendiente</option><option value="in_progress">En progreso</option>
                <option value="blocked">Bloqueada</option><option value="completed">Completada</option>
              </select>
              <input id="project-task-search" type="search">
            </div>
            <details><form id="project-task-form">
              <input name="title"><textarea name="description"></textarea><button type="submit">Guardar</button>
            </form></details>
            <div id="project-task-status"></div><div id="project-task-list"></div>
          </div>
          <div id="project-docs-content"></div>
          <button id="project-doc-refresh"></button>
          <button data-project-document-view="plan"></button>
          <button data-project-document-view="state"></button>
          <button data-project-document-view="blockers"></button>
          <button data-project-document-view="notes"></button>
          <button data-project-document-view="ideas"></button>
          <script>
            window.$ = id => document.getElementById(id)
            window.launchMenu = target => window.lastLaunchTarget = target
          </script>
        `, { headers: { 'content-type': 'text/html; charset=utf-8' } })
      }
      if (url.pathname === '/projectDocs.js') {
        return new Response(source, { headers: { 'content-type': 'application/javascript' } })
      }
      if (url.pathname === '/api/workspace/canvas' && request.method === 'GET') {
        return Response.json(payload())
      }
      if (url.pathname === '/api/workspace/canvas/tasks' && request.method === 'POST') {
        const body = await request.json() as { title: string; description: string }
        writes.push({ action: 'create', ...body })
        const task = {
          id: `T-${String(tasks.length + 1).padStart(3, '0')}`,
          ...body,
          status: 'pending',
          updatedAt: new Date().toISOString(),
          updatedBy: 'Workspace UI',
        }
        tasks = [...tasks, task]
        return Response.json({ task }, { status: 201 })
      }
      if (url.pathname === '/api/workspace/canvas/ideas' && request.method === 'POST') {
        const body = await request.json() as Record<string, unknown>
        const idea = {
          id: `I-${String(ideas.length + 1).padStart(3, '0')}`,
          ...body,
          status: 'captured',
          assessment: '',
          updatedAt: new Date().toISOString(),
          updatedBy: 'Workspace UI',
        }
        writes.push({ action: 'idea-create', ...body })
        ideas = [...ideas, idea]
        return Response.json({ idea }, { status: 201 })
      }
      if (url.pathname === '/api/workspace/canvas/ideas/update' && request.method === 'POST') {
        const body = await request.json() as Record<string, unknown>
        const idea = ideas.find(candidate => candidate.id === body.id)
        if (!idea) return Response.json({ error: 'Idea not found' }, { status: 404 })
        Object.assign(idea, body, { updatedAt: new Date().toISOString(), updatedBy: 'Workspace UI' })
        writes.push({ action: 'idea-update', ...body })
        return Response.json({ idea })
      }
      if (url.pathname === '/api/workspace/canvas/tasks/status' && request.method === 'POST') {
        const body = await request.json() as { id: string; status: string }
        writes.push({ action: 'update', ...body })
        const task = tasks.find(candidate => candidate.id === body.id)
        if (!task) return Response.json({ error: 'Task not found' }, { status: 404 })
        task.status = body.status
        task.updatedAt = new Date().toISOString()
        return Response.json({ task })
      }
      if (url.pathname === '/api/workspace/canvas/images' && request.method === 'POST') {
        const taskId = url.searchParams.get('taskId') || ''
        const task = tasks.find(candidate => candidate.id === taskId)
        if (!task) return Response.json({ error: 'Task not found' }, { status: 404 })
        const image = {
          id: '12345678-1234-1234-1234-123456789abc',
          filename: url.searchParams.get('filename'),
          mediaType: request.headers.get('content-type'),
          bytes: (await request.arrayBuffer()).byteLength,
          altText: url.searchParams.get('altText'),
          createdAt: new Date().toISOString(),
          createdBy: 'Workspace UI',
        }
        writes.push({ action: 'image', taskId, ...image })
        task.images = [...(Array.isArray(task.images) ? task.images : []), image]
        return Response.json({ image }, { status: 201 })
      }
      if (url.pathname === '/api/workspace/canvas/images' && request.method === 'GET') {
        return new Response(pngData, { headers: { 'Content-Type': 'image/png' } })
      }
      return new Response('Not found', { status: 404 })
    },
  })
  browser = await puppeteer.launch({
    executablePath,
    headless: true,
    args: ['--disable-background-networking', '--disable-sync', '--no-first-run'],
  })
})

afterAll(async () => {
  await browser?.close()
  await server?.stop(true)
})

async function openPage(): Promise<Page> {
  tasks = [
    {
      id: 'T-001',
      title: 'Revisar el flujo del orquestador',
      description: 'Comparar roles y salida <img src=x onerror=alert(1)>',
      status: 'review',
      updatedAt: '2026-10-28T10:00:00.000Z',
      updatedBy: 'legacy-import',
    },
    {
      id: 'T-002',
      title: 'Documentar el MCP',
      description: 'Comprobar el canal.',
      status: 'pending',
      updatedAt: '2026-10-28T11:00:00.000Z',
      updatedBy: 'test',
    },
  ]
  ideas = []
  writes.length = 0
  const page = await browser.newPage()
  await page.goto(`http://127.0.0.1:${server.port}/`)
  await page.evaluate(() => localStorage.removeItem('openmcp-canvas-task-view'))
  await page.addScriptTag({ url: `http://127.0.0.1:${server.port}/projectDocs.js` })
  await page.evaluate(() => window.initProjectDocs())
  await page.waitForSelector('.project-task-overview')
  return page
}

describe('interactive project Canvas tasks', () => {
  test('summarizes statuses and remembers a chosen list or board view locally', async () => {
    const page = await openPage()
    try {
      expect(await page.$eval('.project-task-overview', node => node.textContent)).toContain('2 tareas registradas')
      expect(await page.$eval('.project-task-overview', node => node.textContent)).toContain('Por revisar')
      expect(await page.$eval('#project-task-filters', node => (node as HTMLElement).hidden)).toBe(true)

      await page.click('[aria-label="Por revisar: 1 tarea. Ver lista"]')
      await page.waitForSelector('.project-task-card')
      expect(await page.$eval('#project-task-filter', node => (node as HTMLSelectElement).value)).toBe('review')
      expect(await page.$eval('#project-task-list', node => node.textContent)).toContain('T-001')
      expect(await page.$eval('#project-task-list', node => node.textContent)).not.toContain('T-002')

      await page.click('[data-project-task-view="board"]')
      await page.waitForSelector('.project-task-column')
      expect(await page.$eval('#project-task-list', node => node.querySelectorAll('.project-task-column').length)).toBe(5)
      expect(await page.$eval('#project-task-list', node => node.classList.contains('project-task-board'))).toBe(true)
      expect(await page.$eval('[data-project-task-view="board"]', node => node.getAttribute('aria-pressed'))).toBe('true')
      expect(await page.evaluate(() => localStorage.getItem('openmcp-canvas-task-view'))).toBe('board')

      await page.reload()
      await page.addScriptTag({ url: `http://127.0.0.1:${server.port}/projectDocs.js` })
      await page.evaluate(() => window.initProjectDocs())
      await page.waitForSelector('.project-task-column')
      expect(await page.$eval('[data-project-task-view="board"]', node => node.getAttribute('aria-pressed'))).toBe('true')
    } finally {
      await page.close()
    }
  })

  describe('interactive Canvas idea map', () => {
    test('captures editable ideas, links real components, and preserves AI assessment separately', async () => {
      const page = await openPage()
      try {
        await page.click('[data-project-document-view="ideas"]')
        await page.waitForSelector('.project-idea-map')
        await page.$eval('.project-idea-create [name="title"]', node => {
          ;(node as HTMLInputElement).value = 'Conectar ideas y componentes'
        })
        await page.$eval('.project-idea-create [name="description"]', node => {
          ;(node as HTMLTextAreaElement).value = 'Relacionar el plan con instancias locales. <img src=x onerror=alert(1)>'
        })
        await page.click('.project-idea-create input[value="project-plan"]')
        await page.$eval('.project-idea-create form', node => {
          node.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
        })
        await page.waitForSelector('.project-idea-node')

        expect(await page.$eval('.project-idea-node', node => node.textContent)).toContain('Conectar ideas y componentes')
        expect(await page.$eval('.project-idea-node', node => node.querySelector('img') !== null)).toBe(false)
        expect(writes[0]).toMatchObject({
          action: 'idea-create',
          title: 'Conectar ideas y componentes',
          componentIds: ['project-plan'],
        })

        await page.click('.project-idea-component-link')
        expect(await page.$eval('[data-project-document-view="plan"]', node => node.getAttribute('aria-pressed'))).toBe('true')
        await page.click('[data-project-document-view="ideas"]')
        await page.click('.project-idea-editor>summary')
        await page.$eval('.project-idea-node [name="assessment"]', node => {
          ;(node as HTMLTextAreaElement).value = 'La idea enlaza el plan persistente con los workers disponibles.'
        })
        await page.select('.project-idea-node [name="status"]', 'evaluating')
        await page.click('.project-idea-editor input[value="workspace-instances"]')
        await page.click('.project-idea-editor input[value="workspace-mcp-connections"]')
        await page.$eval('.project-idea-editor form', node => {
          node.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
        })
        await page.waitForFunction(() =>
          document.querySelector('#project-idea-status')?.textContent?.includes('I-001 actualizada'),
        )
        expect(await page.$eval('.project-idea-node', node => node.textContent)).toContain('En evaluación')

        expect(writes[1]).toMatchObject({
          action: 'idea-update',
          id: 'I-001',
          assessment: 'La idea enlaza el plan persistente con los workers disponibles.',
          status: 'evaluating',
          componentIds: ['project-plan', 'workspace-instances', 'workspace-mcp-connections'],
        })
        expect(ideas[0]).toMatchObject({
          description: 'Relacionar el plan con instancias locales. <img src=x onerror=alert(1)>',
          assessment: 'La idea enlaza el plan persistente con los workers disponibles.',
          status: 'evaluating',
        })
        expect(await page.$eval('.project-idea-node .project-idea-assessment', node => node.textContent))
          .toContain('La idea enlaza el plan persistente con los workers disponibles.')
        await page.$eval('.project-idea-component-link', nodes => {
          (nodes.find(node => node.textContent?.includes('Conexiones MCP')) as HTMLElement | undefined)?.click()
        })
        expect(await page.evaluate(() => (window as Window & { lastLaunchTarget?: string }).lastLaunchTarget))
          .toBe('adapt')
      } finally {
        await page.close()
      }
    })
  })

  test('filters tasks and safely renders context without interpreting markup', async () => {
    const page = await openPage()
    try {
      await page.click('[data-project-task-view="list"]')
      await page.waitForFunction(() => document.querySelectorAll('.project-task-card').length === 2)
      await page.select('#project-task-filter', 'review')
      expect(await page.$eval('#project-task-list', node => node.textContent)).toContain('T-001')
      expect(await page.$eval('#project-task-list', node => node.textContent)).not.toContain('T-002')
      expect(await page.$eval('#project-task-list', node => node.querySelector('img') !== null)).toBe(false)
      await page.type('#project-task-search', 'MCP')
      expect(await page.$eval('#project-task-list', node => node.textContent)).toContain('No hay tareas')
      await page.select('#project-task-filter', 'all')
      expect(await page.$eval('#project-task-list', node => node.textContent)).toContain('T-002')
    } finally {
      await page.close()
    }
  })

  test('uploads an image with alt text and renders a project-persistent task preview', async () => {
    const page = await openPage()
    try {
      await page.click('[data-project-task-view="list"]')
      const inputSelector = '.project-task-image-form[aria-label^="Adjuntar imagen"] input[name="image"]'
      await page.evaluate(selector => {
        const input = document.querySelector(selector) as HTMLInputElement
        const transfer = new DataTransfer()
        transfer.items.add(new File(
          [Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3])],
          'diagram.png',
          { type: 'image/png' },
        ))
        input.files = transfer.files
      }, inputSelector)
      await page.$eval('.project-task-card.review .project-task-image-form [name="altText"]', node => {
        ;(node as HTMLInputElement).value = 'Workspace component diagram'
      })
      await page.$eval('.project-task-card.review .project-task-image-form', node => {
        node.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
      })
      await page.waitForFunction(() => {
        return document.querySelector('.project-task-card.review .project-task-images img') !== null
      })
      const uploadStatus = await page.$eval('#project-task-status', node => node.textContent)
      expect(uploadStatus).toContain('diagram.png')
      expect(writes[0]).toMatchObject({
        action: 'image',
        taskId: 'T-001',
        filename: 'diagram.png',
        mediaType: 'image/png',
        altText: 'Workspace component diagram',
      })
      expect(await page.$eval('.project-task-card.review .project-task-images img', node => ({
        alt: (node as HTMLImageElement).alt,
        src: (node as HTMLImageElement).getAttribute('src'),
      }))).toEqual({
        alt: 'Workspace component diagram',
        src: '/api/workspace/canvas/images?taskId=T-001&imageId=12345678-1234-1234-1234-123456789abc',
      })
    } finally {
      await page.close()
    }
  })

  test('saves explicit task status changes and captures ideas as pending', async () => {
    const page = await openPage()
    try {
      await page.click('[data-project-task-view="list"]')
      await page.waitForFunction(() => document.querySelectorAll('.project-task-card').length === 2)
      await page.select('select[aria-label="Estado de la tarea T-001"]', 'in_progress')
      await page.waitForFunction(() =>
        document.querySelector('#project-task-status')?.textContent?.includes('guardada como En progreso'),
      )
      expect(writes[0]).toEqual({ action: 'update', id: 'T-001', status: 'in_progress' })

      await page.$eval('[name="title"]', node => {
        ;(node as HTMLInputElement).value = 'Validar el MCP del Workspace'
      })
      await page.$eval('[name="description"]', node => {
        ;(node as HTMLTextAreaElement).value = 'Verificar comunicación, roles y delegación desde el lienzo.'
      })
      await page.$eval('#project-task-form', node => {
        node.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
      })
      await page.waitForFunction(() =>
        document.querySelector('#project-task-status')?.textContent?.includes('T-003 guardada como pendiente'),
      )
      expect(writes[1]).toEqual({
        action: 'create',
        title: 'Validar el MCP del Workspace',
        description: 'Verificar comunicación, roles y delegación desde el lienzo.',
      })
      expect(tasks.at(-1)).toMatchObject({ status: 'pending', updatedBy: 'Workspace UI' })
    } finally {
      await page.close()
    }
  })
})
