import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import puppeteer, { type Browser, type Page } from 'puppeteer-core'
import { CANVAS_COMPONENTS } from '../collaboration/ProjectCanvasStore.js'

let browser: Browser
let server: ReturnType<typeof Bun.serve>
const base = import.meta.dir
const canvasReports: Array<Record<string, unknown>> = []
const sentinelReviewRequests: Array<Record<string, unknown>> = []
type CoordinatorRelayAgent = {
  agentId: string
  role: string
  status: string
  platformId: string
  debugPort: number
  cdpAlive: boolean
  sessionMode: string
}
type CoordinatorRelayState = {
  visible: boolean
  label?: string
  detail?: string
  tone?: string
}
type CoordinatorRelayHelper = {
  renderCoordinatorComposer: (
    panel: HTMLElement,
    brain: string,
    agents: CoordinatorRelayAgent[],
  ) => { visible: boolean; enabled: boolean; agentId?: string }
  renderCoordinatorRelayState: (
    panel: HTMLElement,
    brain: string,
    agents: CoordinatorRelayAgent[],
  ) => CoordinatorRelayState | null
}
type WorkspaceLayoutHelper = {
  notify: (title: string, message: string, actionLabel?: string, onAction?: () => void) => void
  openOrchestratorLogs: () => boolean
}
type CanvasTaskCreationRequest = {
  url: string
  body: { title: string; description: string }
}

declare global {
  interface Window {
    __canvasTaskCreationRequest?: CanvasTaskCreationRequest
  }
}

beforeAll(async () => {
  const executablePath = [process.env.CHROME_PATH,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    join(process.env.LOCALAPPDATA || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
  ].find(path => path && existsSync(path))
  if (!executablePath) throw new Error('Chrome unavailable for isolated Workspace DOM tests.')
  server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch(request) {
    const url = new URL(request.url)
    if (url.pathname === '/api/workspace/canvas/reports/review' && request.method === 'POST') {
      return request.json().then(body => {
        const requestBody = body as Record<string, unknown>
        sentinelReviewRequests.push(requestBody)
        const report = canvasReports.find(item => item.id === requestBody.reportId)
        if (!report) return Response.json({ error: 'Report not found.' }, { status: 404 })
        const updated = {
          ...report,
          verification: {
            status: 'passed',
            verifiedAt: new Date().toISOString(),
            checks: [],
            sentinel: { status: 'reviewed', summary: 'La evidencia guardada basta para confirmar el envío.' },
          },
        }
        Object.assign(report, updated)
        return Response.json({ report: updated })
      })
    }
    if (url.pathname === '/api/workspace/canvas/reports' && request.method === 'POST') {
      return request.json().then(body => {
        const report = {
          id: `B-${String(canvasReports.length + 1).padStart(3, '0')}`,
          title: 'Reporte del Workspace',
          status: 'review',
          origin: 'workspace-report',
          updatedAt: new Date().toISOString(),
          ...body as Record<string, unknown>,
        }
        canvasReports.push(report)
        return Response.json({ report }, { status: 201 })
      })
    }
    if (url.pathname === '/api/workspace/canvas/reports/status' && request.method === 'POST') {
      return request.json().then(body => {
        const payload = body as Record<string, unknown>
        const report = canvasReports.find(item => item.id === payload.reportId)
        if (!report) return Response.json({ error: 'Report not found.' }, { status: 404 })
        report.status = payload.status
        return Response.json({ report })
      })
    }
    if (url.pathname === '/api/workspace/activity' && request.method === 'GET') {
      return Response.json({
        events: [
          {
            id: 'ACT-101',
            sequence: 101,
            timestamp: new Date().toISOString(),
            source: 'mcp-tool',
            type: 'tool-error',
            summary: 'Fallo al ejecutar shell.execute_command en sección de Reportes (#sec-user-reports)',
            instanceId: 'local-1',
            details: { reportId: 'B-001', taskId: 'T-001', error: 'Command exited with code 1' },
          },
        ],
      })
    }
    if (url.pathname === '/api/workspace/instances/launch-history' && request.method === 'GET') {
      return Response.json({
        records: [
          {
            id: 'LH-1',
            title: 'Lanzamiento Master Web Relay',
            summary: 'Sesión Master lista en puerto 9222',
            status: 'completed',
            source: 'master-session',
            updatedAt: new Date().toISOString(),
          },
        ],
      })
    }
    if (url.pathname === '/api/workspace/canvas' && request.method === 'GET') {
      return Response.json({ documents: { blockers: { records: canvasReports } } })
    }
    if (url.pathname === '/workspaceLayout.js') return new Response(readFileSync(join(base,'workspaceLayout.js')), {headers:{'content-type':'application/javascript'}})
    if (url.pathname === '/orchestratorCard.js') return new Response(readFileSync(join(base,'orchestratorCard.js')), {headers:{'content-type':'application/javascript'}})
    if (url.pathname === '/workspaceCore.js') return new Response(readFileSync(join(base,'workspaceCore.js')), {headers:{'content-type':'application/javascript'}})
    if (url.pathname === '/projectDocs.js') return new Response(readFileSync(join(base,'projectDocs.js')), {headers:{'content-type':'application/javascript'}})
    if (url.pathname === '/workspaceComponents.js') return new Response(readFileSync(join(base,'workspaceComponents.js')), {headers:{'content-type':'application/javascript'}})
    if (url.pathname === '/workspaceStyles.css') return new Response(readFileSync(join(base,'workspaceStyles.css')), {headers:{'content-type':'text/css; charset=utf-8'}})
    // Use the real markup/styles. Transport and agent dispatch remain disabled.
    const file = url.searchParams.get('view') === 'canvas' ? 'workspace-canvas.html' : 'workspace.html'
    const html = readFileSync(join(base,file),'utf8').replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi,'')
    return new Response(html,{headers:{'content-type':'text/html; charset=utf-8'}})
  }})
  browser = await puppeteer.launch({executablePath,headless:true,args:['--disable-background-networking','--disable-sync','--no-first-run']})
},30000)
afterAll(async()=>{await browser?.close();await server?.stop(true)})

async function open(canvas=false): Promise<Page> {
  const page=await browser.newPage()
  await page.setViewport({width:1440,height:1000})
  await page.goto(`http://127.0.0.1:${server.port}/${canvas?'?view=canvas':''}`)
  await page.evaluate(()=>localStorage.clear())
  await page.addScriptTag({url:`http://127.0.0.1:${server.port}/workspaceLayout.js`})
  await page.addScriptTag({url:`http://127.0.0.1:${server.port}/orchestratorCard.js`})
  return page
}

describe('Workspace presentation without live agents',()=>{
  for(const canvas of [false,true]) {
    it(`shows project planning and actionable collaboration in the ${canvas?'Canvas page':'main page'}`,async()=>{
      const page=await open(canvas)
      try {
        const result=await page.evaluate(()=>{
          const project=document.getElementById('sec-project-documents')
          const findings=document.getElementById('sec-findings')
          return {
            title:document.querySelector('#canvas-header h2')?.textContent,
            projectVisible:!!project,
            taskViews:project?.querySelectorAll('[data-project-task-view]').length,
            projectDocs:project?.querySelectorAll('[data-project-document-view]').length,
            taskCapture:!!project?.querySelector('#project-task-form'),
            projectStats:!!document.getElementById('canvas-project-stats'),
            collaborationStats:document.getElementById('canvas-stats')?.textContent,
            findingStatus:!!findings?.querySelector('#canvas-finding-status'),
            findingEmptyState:findings?.textContent,
          }
        })
        expect(result.title).toContain('Lienzo de trabajo')
        expect(result.projectVisible).toBe(true)
        expect(result.taskViews).toBe(3)
        expect(result.projectDocs).toBe(5)
        expect(result.taskCapture).toBe(true)
        expect(result.projectStats).toBe(true)
        expect(result.collaborationStats).toContain('Colaboración')
        expect(result.findingStatus).toBe(true)
        expect(result.findingEmptyState).toContain('capturar una idea en el Plan')
      }finally{await page.close()}
    })
  }

  it('lets the user explicitly save a collaboration finding into the project plan',async()=>{
    const page=await open()
    try {
      await page.addScriptTag({url:`http://127.0.0.1:${server.port}/workspaceCore.js`})
      await page.evaluate(()=>{
        Object.defineProperty(window,'fetch',{configurable:true,value:async(input:URL|RequestInfo,init?:RequestInit)=>{
          window.__canvasTaskCreationRequest={
            url:String(input),
            body:JSON.parse(String(init?.body)) as {title:string;description:string},
          }
          return Response.json({task:{id:'T-201'}} ,{status:201})
        }})
        const finding={
          id:'finding-1',
          type:'finding',
          taskId:'work-17',
          workerId:'worker-1',
          workerPlatform:'Antigravity',
          topic:'Persistencia de imágenes',
          finding:'Las imágenes deben conservarse junto a la tarea.',
          confidence:'alta',
          sources:1,
          timestamp:Date.now(),
          callId:'call-1',
        }
        const card=window.eval(`createCanvasFindingCard(${JSON.stringify(finding)})`) as HTMLElement
        document.getElementById('findings-list')!.replaceChildren(card)
        card.querySelector<HTMLButtonElement>('.finding-save-task')!.click()
      })
      await page.waitForFunction(()=>document.getElementById('canvas-finding-status')?.textContent?.includes('T-201'))
      const request=await page.evaluate(()=>window.__canvasTaskCreationRequest)
      expect(request?.url).toBe('/api/workspace/canvas/tasks')
      expect(request?.body.title).toBe('Revisar hallazgo: Persistencia de imágenes')
      expect(request?.body.description).toContain('Antigravity · Confianza: alta')
      expect(request?.body.description).toContain('Tarea de colaboración relacionada: work-17')
      expect(request?.body.description).toContain('Las imágenes deben conservarse junto a la tarea.')
      expect(await page.$eval('.finding-save-task',button=>({
        text:button.textContent,
        disabled:(button as HTMLButtonElement).disabled,
      }))).toEqual({text:'Guardado como T-201',disabled:true})
    }finally{await page.close()}
  })

  for(const canvas of [false,true]) {
    it(`keeps the active view visible and controls connected (${canvas?'canvas page':'main page'})`,async()=>{
      const page=await open(canvas)
      try {
        const result=await page.evaluate(()=>{
          const root=document.getElementById('view-classic')||document.getElementById('main')!
          const other=document.getElementById('view-canvas')
          return {display:getComputedStyle(root).display,otherHidden:!other||getComputedStyle(other).display==='none',prompt:!!document.getElementById('prompt'),panels:document.querySelectorAll('.wl-component').length}
        })
        expect(result.display).toBe('grid')
        expect(result.otherHidden).toBe(true)
        expect(result.prompt).toBe(true)
        expect(result.panels).toBeGreaterThan(5)
      }finally{await page.close()}
    })
  }
  for(const canvas of [false,true]) {
    it(`reflects the Web coordinator's guest and missing states (${canvas?'canvas page':'main page'})`,async()=>{
      const page=await open(canvas)
      try{
        const result=await page.evaluate(()=>{
          const panel=document.querySelector<HTMLElement>('[data-orchestrator-panel]')!
          const helper=(window as Window & {workspaceOrchestratorCard?:CoordinatorRelayHelper}).workspaceOrchestratorCard!
          const guest=helper.renderCoordinatorRelayState(panel,'web',[{
            agentId:'coordinator-guest',
            role:'primary',
            status:'ready',
            platformId:'chatgpt',
            debugPort:9222,
            cdpAlive:true,
            sessionMode:'clean',
          }])
          const summary=panel.querySelector<HTMLElement>('[data-orchestrator-relay-summary]')!
          const guestView={
            visible:!summary.hidden,
            label:summary.querySelector('[data-orchestrator-relay-label]')?.textContent,
            detail:summary.querySelector('[data-orchestrator-relay-detail]')?.textContent,
            tone:summary.dataset.status,
          }
          helper.renderCoordinatorRelayState(panel,'web',[])
          const missingView={
            visible:!summary.hidden,
            label:summary.querySelector('[data-orchestrator-relay-label]')?.textContent,
            tone:summary.dataset.status,
          }
          const inactive=helper.renderCoordinatorRelayState(panel,'api',[])
          return {guest,guestView,missingView,inactiveVisible:!summary.hidden}
        })
        expect(result.guest).toEqual({
          visible:true,
          label:'Relay coordinador listo · perfil invitado',
          detail:'chatgpt · puerto 9222 · perfil Clean sin sesión importada. No se espera una conversación anterior de la cuenta; inicia el chat desde la tarjeta de esta instancia Relay.',
          tone:'ok',
        })
        expect(result.guestView).toEqual({
          visible:true,
          label:'Relay coordinador listo · perfil invitado',
          detail:'chatgpt · puerto 9222 · perfil Clean sin sesión importada. No se espera una conversación anterior de la cuenta; inicia el chat desde la tarjeta de esta instancia Relay.',
          tone:'ok',
        })
        expect(result.missingView).toEqual({
          visible:true,
          label:'Coordinador Web · Relay no registrado',
          tone:'off',
        })
        expect(result.inactiveVisible).toBe(false)
      }finally{await page.close()}
    })
  }
  for(const canvas of [false,true]) {
    it(`gates Web coordinator tasks on Relay health (${canvas?'canvas page':'main page'})`,async()=>{
      const page=await open(canvas)
      try{
        const result=await page.evaluate(()=>{
          const panel=document.querySelector<HTMLElement>('[data-orchestrator-panel]')!
          const helper=(window as Window & {workspaceOrchestratorCard?:CoordinatorRelayHelper}).workspaceOrchestratorCard!
          const form=panel.querySelector<HTMLElement>('[data-web-coordinator-form]')!
          const lost=helper.renderCoordinatorComposer(panel,'web',[{
            agentId:'coordinator-lost',
            role:'primary',
            status:'lost',
            platformId:'chatgpt',
            debugPort:9222,
            cdpAlive:false,
            sessionMode:'clean',
          }])
          const lostState={
            hidden:form.hidden,
            disabled:(form.querySelector('[data-web-coordinator-input]') as HTMLTextAreaElement).disabled,
            status:form.querySelector('[data-web-coordinator-chat-status]')?.textContent,
          }
          const ready=helper.renderCoordinatorComposer(panel,'web',[{
            agentId:'coordinator-ready',
            role:'primary',
            status:'ready',
            platformId:'chatgpt',
            debugPort:9222,
            cdpAlive:true,
            sessionMode:'clean',
          }])
          const readyState={
            hidden:form.hidden,
            disabled:(form.querySelector('[data-web-coordinator-input]') as HTMLTextAreaElement).disabled,
            status:form.querySelector('[data-web-coordinator-chat-status]')?.textContent,
          }
          const inactive=helper.renderCoordinatorComposer(panel,'api',[])
          return {lost,lossSummary:lostState,ready,readySummary:readyState,inactive,hidden:form.hidden}
        })
        expect(result.lost).toMatchObject({visible:true,enabled:false,agentId:'coordinator-lost'})
        expect(result.lossSummary).toEqual({
          hidden:false,
          disabled:true,
          status:'No se puede enviar: el coordinador está sin conexión (CDP). Pulsa «Iniciar coordinador» para recuperarlo.',
        })
        expect(result.ready).toMatchObject({visible:true,enabled:true,agentId:'coordinator-ready'})
        expect(result.readySummary).toEqual({
          hidden:false,
          disabled:false,
          status:'Relay conectado. Escribe una tarea; se enviará al coordinador y al pool configurado.',
        })
        expect(result.inactive).toEqual({visible:false,enabled:false})
        expect(result.hidden).toBe(true)
      }finally{await page.close()}
    })
  }
  it('does not claim an existing conversation for a ready non-guest Relay',async()=>{
    const page=await open()
    try{
      const result=await page.evaluate(()=>{
        const panel=document.querySelector<HTMLElement>('[data-orchestrator-panel]')!
        const helper=(window as Window & {workspaceOrchestratorCard?:CoordinatorRelayHelper}).workspaceOrchestratorCard!
        const state=helper.renderCoordinatorRelayState(panel,'web',[{
          agentId:'coordinator-authenticated',
          role:'primary',
          status:'ready',
          platformId:'chatgpt',
          debugPort:9222,
          cdpAlive:true,
          sessionMode:'master',
        }])
        return state
      })
      expect(result).toEqual({
        visible:true,
        label:'Relay coordinador listo',
        detail:'chatgpt · puerto 9222 · la instancia está disponible. El estado del Relay no confirma por sí solo que exista una conversación de plataforma.',
        tone:'ok',
      })
    }finally{await page.close()}
  })
  it('preserves instant view switching',async()=>{
    const page=await open()
    try{
      const result=await page.evaluate(()=>{
        document.getElementById('view-classic')!.style.display='none'
        document.getElementById('view-canvas')!.style.display='flex'
        return {classic:getComputedStyle(document.getElementById('view-classic')!).display,canvas:getComputedStyle(document.getElementById('view-canvas')!).display}
      })
      expect(result).toEqual({classic:'none',canvas:'grid'})
    }finally{await page.close()}
  })
  for(const canvas of [false,true]) {
    it(`switches only the selected coordinator card to its logs (${canvas?'canvas page':'main page'})`,async()=>{
      const page=await open(canvas)
      try{
        const result=await page.evaluate(()=>{
          const panels=[...document.querySelectorAll<HTMLElement>('[data-orchestrator-panel]')]
          panels.forEach(panel=>{panel.closest<HTMLElement>('.wl-component')!.hidden=false})
          const buttons=panels.map(panel=>panel.closest<HTMLElement>('.wl-component')?.querySelector<HTMLButtonElement>('.wl-orchestrator-logs'))
          buttons[0]?.click()
          const first=panels[0]
          const firstLogView=first.querySelector<HTMLElement>('[data-orchestrator-card-log-view]')!
          const firstConversationContent=[...first.children].some(child=>child.classList.contains('orchestrator-history-tools'))
          const selectedCardChanged=first.dataset.orchestratorLogsOpen==='true'&&getComputedStyle(firstLogView).display!=='none'
          const conversationHidden=firstConversationContent&&getComputedStyle(first.querySelector('.orchestrator-history-tools')!).display==='none'
          buttons[0]?.click()
          const restored=first.dataset.orchestratorLogsOpen==='false'&&getComputedStyle(firstLogView).display==='none'
          const secondRemainsUnchanged=panels.length===1||panels[1].dataset.orchestratorLogsOpen!=='true'
          return {
            coordinatorCount:panels.length,
            allHaveSeparateLogViews:panels.every(panel=>!!panel.querySelector('[data-orchestrator-card-log-view]')),
            logListsWithinCards:panels.every(panel=>!!panel.querySelector('[data-orchestrator-launch-operations]')&&!!panel.querySelector('[data-orchestrator-launch-events]')),
            toolbarButtonCount:buttons.filter(Boolean).length,
            selectedCardChanged,
            conversationHidden,
            restored,
            secondRemainsUnchanged,
            noGlobalPopup:!document.getElementById('orchestrator-launch-popup'),
          }
        })
        expect(result).toEqual({
          coordinatorCount:canvas?1:2,
          allHaveSeparateLogViews:true,
          logListsWithinCards:true,
          toolbarButtonCount:canvas?1:2,
          selectedCardChanged:true,
          conversationHidden:true,
          restored:true,
          secondRemainsUnchanged:true,
          noGlobalPopup:true,
        })
      }finally{await page.close()}
    })
  }
  for(const canvas of [false,true]) {
    it(`reports a precise element or its whole component without sending (${canvas?'canvas page':'main page'})`,async()=>{
      const page=await open(canvas)
      try{
        const result=await page.evaluate(async(isCanvas)=>{
          const reportButton=[...document.querySelectorAll<HTMLButtonElement>('.wl-toolbar button')]
            .find(button=>button.textContent==='🖌 Reportar')!
          reportButton.click()
          const shared=document.getElementById(isCanvas?'shared':'classic-shared')!
          shared.insertAdjacentHTML('beforeend','<article class="msg ide"><span>PRIVATE CONVERSATION TEXT</span></article>')
          const message=shared.querySelector<HTMLElement>('.msg')!
          message.dispatchEvent(new PointerEvent('pointerover',{bubbles:true}))
          const hoverHighlightsMessage=message.classList.contains('wl-report-hover-target')
          const dialog=document.querySelector<HTMLDialogElement>('.wl-report-dialog')!
          message.click()
          const input=dialog.querySelector<HTMLTextAreaElement>('textarea')!
          const scope=dialog.querySelector<HTMLSelectElement>('[aria-label="Alcance del reporte"]')!
          const exactTarget=dialog.querySelector('p')!.textContent
          input.value='El mensaje aparece, pero su respuesta no está reflejada.'
          const firstSaved=new Promise<void>(resolve=>dialog.addEventListener('close',()=>resolve(),{once:true}))
          dialog.querySelector<HTMLFormElement>('form')!.dispatchEvent(new Event('submit',{bubbles:true,cancelable:true}))
          await firstSaved
          const exactDraft=(document.getElementById('prompt') as HTMLTextAreaElement).value
          reportButton.click()
          const panel=document.querySelector<HTMLElement>('[data-orchestrator-panel]')!
          panel.closest<HTMLElement>('.wl-component')!.hidden=false
          panel.click()
          const wholeComponentDialog=document.querySelector<HTMLDialogElement>('.wl-report-dialog')!
          wholeComponentDialog.querySelector<HTMLSelectElement>('[aria-label="Alcance del reporte"]')!.value='component'
          wholeComponentDialog.querySelector<HTMLTextAreaElement>('textarea')!.value='El indicador no coincide con el estado observado.'
          const secondSaved=new Promise<void>(resolve=>wholeComponentDialog.addEventListener('close',()=>resolve(),{once:true}))
          wholeComponentDialog.querySelector<HTMLFormElement>('form')!.dispatchEvent(new Event('submit',{bubbles:true,cancelable:true}))
          await secondSaved
          return {
            dialogClosed:!wholeComponentDialog.open,
            exactTarget,
            exactDraft,
            componentDraft:(document.getElementById('prompt') as HTMLTextAreaElement).value,
            hoverHighlightsMessage,
            modeDisabled:!document.body.classList.contains('wl-report-mode')&&reportButton.getAttribute('aria-pressed')==='false',
            notification:document.querySelector('.wl-notification')?.textContent?.includes('no se envió a ninguna instancia')===true,
          }
        },canvas)
        expect(result.dialogClosed).toBe(true)
        expect(result.exactTarget).toContain('Elemento «mensaje de Conversación (ide, elemento 1)»')
        expect(result.exactDraft).toBe('')
        expect(result.componentDraft).toBe('')
        expect(result.hoverHighlightsMessage).toBe(true)
        expect(result.modeDisabled).toBe(true)
        expect(result.notification).toBe(true)
        expect(canvasReports.slice(-2)).toMatchObject([
          {
            origin:'workspace-report',
            target:'Elemento «mensaje de Conversación (ide, elemento 1)» dentro del componente «Conversación»',
            description:'El mensaje aparece, pero su respuesta no está reflejada.',
          },
          {
            origin:'workspace-report',
            target:'Componente «Orquestador»',
            description:'El indicador no coincide con el estado observado.',
          },
        ])
        expect(JSON.stringify(canvasReports.slice(-2))).not.toContain('PRIVATE CONVERSATION TEXT')
      }finally{await page.close()}
    })
  }
  it('lets a report select a hidden component by name and marks it from its status',async()=>{
    const page=await open(true)
    try{
      await page.addScriptTag({url:`http://127.0.0.1:${server.port}/workspaceCore.js`})
      await page.addScriptTag({url:`http://127.0.0.1:${server.port}/projectDocs.js`})
      await page.addScriptTag({url:`http://127.0.0.1:${server.port}/workspaceComponents.js`})
      await page.evaluate(()=>window.eval('bootWorkspace()'))
      const start=canvasReports.length
      const result=await page.evaluate(async(components)=>{
        const layout=(window as Window & {workspaceLayout?:{
          setCanvasComponents:(value:unknown[])=>void
          setReportStates:(value:Record<string,string>)=>void
        }}).workspaceLayout!
        layout.setCanvasComponents(components)
        const target=document.getElementById('sec-user-reports')!
        target.hidden=true
        const button=[...document.querySelectorAll<HTMLButtonElement>('.wl-toolbar button')]
          .find(item=>item.textContent==='🖌 Reportar')!
        button.click()
        document.querySelector<HTMLElement>('.wl-component:not([hidden]) .wl-content')!
          .dispatchEvent(new MouseEvent('click',{bubbles:true}))
        const dialog=document.querySelector<HTMLDialogElement>('.wl-report-dialog')!
        const componentSelect=dialog.querySelector<HTMLSelectElement>('[aria-label="Componente del Workspace"]')!
        componentSelect.value='workspace-reports'
        componentSelect.dispatchEvent(new Event('change',{bubbles:true}))
        dialog.querySelector<HTMLTextAreaElement>('textarea')!.value='El apartado oculto necesita revisión.'
        const saved=new Promise<void>(resolve=>dialog.addEventListener('close',()=>resolve(),{once:true}))
        dialog.querySelector<HTMLFormElement>('form')!.dispatchEvent(new Event('submit',{bubbles:true,cancelable:true}))
        await saved
        const createdState=target.dataset.reportStatus
        window.dispatchEvent(new CustomEvent('workspace-report-created',{detail:{
          id:'B-live-status',
          origin:'workspace-report',
          componentId:'workspace-reports',
          target:'Componente «Reportes del Workspace»',
          description:'Estado actualizado por Workspace MCP.',
          status:'active',
          updatedAt:new Date().toISOString(),
        }}))
        return {
          targetWasHidden:target.hidden,
          createdState,
          state:target.dataset.reportStatus,
          border:getComputedStyle(target).borderLeftColor,
          badge:target.querySelector('.workspace-report-state-badge')?.textContent,
        }
      },[...CANVAS_COMPONENTS])
      expect(result).toEqual({
        targetWasHidden:true,
        createdState:'review',
        state:'active',
        border:'rgb(239, 107, 107)',
        badge:'Incidencia activa',
      })
      expect(canvasReports.slice(start)).toMatchObject([{
        componentId:'workspace-reports',
        target:'Componente «Reportes del Workspace»',
        description:'El apartado oculto necesita revisión.',
      }])
    }finally{await page.close()}
  })
  it('requires an explicit Gemini review action and displays the persisted Sentinel result',async()=>{
    const report={
      id:'B-sentinel-review',
      title:'Reporte del Workspace',
      status:'review',
      origin:'workspace-report',
      target:'Componente «Reportes del Workspace»',
      description:'El informe debe indicar si se guardó.',
      componentId:'workspace-reports',
    }
    canvasReports.push(report)
    const page=await open(true)
    try{
      await page.addScriptTag({url:`http://127.0.0.1:${server.port}/workspaceCore.js`})
      await page.addScriptTag({url:`http://127.0.0.1:${server.port}/projectDocs.js`})
      await page.addScriptTag({url:`http://127.0.0.1:${server.port}/workspaceComponents.js`})
      await page.evaluate(()=>window.eval('bootWorkspace()'))
      await page.evaluate(()=>{
        const reports=document.getElementById('sec-user-reports')!
        reports.hidden=false
        const component=reports.closest<HTMLElement>('.wl-component')
        if(component)component.hidden=false
      })
      await page.waitForFunction(()=>document.querySelector(
        '#user-reports-list [data-workspace-report-id="B-sentinel-review"] button',
      )!==null,{timeout:1000})
      const clicked=await page.evaluate(()=>{
        const button=[...document.querySelectorAll<HTMLButtonElement>(
          '#user-reports-list [data-workspace-report-id="B-sentinel-review"] button',
        )]
          .find(item=>item.textContent==='Enviar descripción y evidencia a Gemini para revisión')
        button?.click()
        return !!button
      })
      expect(clicked).toBe(true)
      for(let attempt=0;attempt<20&&sentinelReviewRequests.length===0;attempt++)
        await new Promise(resolve=>setTimeout(resolve,25))
      await page.waitForFunction(()=>document.querySelector('#user-reports-list')
        ?.textContent?.includes('La evidencia guardada basta para confirmar el envío.')===true,{timeout:1000})
      expect(sentinelReviewRequests.at(-1)).toEqual({
        reportId:'B-sentinel-review',
        userConfirmed:true,
      })
      expect(await page.$eval('#user-reports-list',element=>element.textContent))
        .toContain('Verificación automática del registro: correcta')
    }finally{
      canvasReports.splice(canvasReports.indexOf(report),1)
      await page.close()
    }
  })
  it('shows a launch notification with an action that opens coordinator logs',async()=>{
    const page=await open(true)
    try{
      const result=await page.evaluate(()=>{
        const layout=(window as Window & {workspaceLayout?:WorkspaceLayoutHelper}).workspaceLayout!
        const panel=document.querySelector<HTMLElement>('[data-orchestrator-panel]')!
        panel.closest<HTMLElement>('.wl-component')!.hidden=false
        layout.notify(
          'Evento de coordinación registrado',
          'Preparación incompleta; el estado actual aún no está confirmado.',
          'Ver logs del orquestador',
          ()=>layout.openOrchestratorLogs(),
        )
        const toast=document.querySelector<HTMLElement>('.wl-notification')!
        toast.querySelector<HTMLButtonElement>('button:not(.wl-notification-close)')!.click()
        return {
          message:toast.textContent,
          logViewVisible:getComputedStyle(panel.querySelector('[data-orchestrator-card-log-view]')!).display!=='none',
          expanded:panel.dataset.orchestratorLogsOpen==='true',
        }
      })
      expect(result.message).toContain('el estado actual aún no está confirmado')
      expect(result.logViewVisible).toBe(true)
      expect(result.expanded).toBe(true)
    }finally{await page.close()}
  })
  it('hides and restores a panel without invoking its original action',async()=>{
    const page=await open(true)
    try{
      const result=await page.evaluate(()=>{
        const node=document.getElementById('p-sentinel')!
        let actions=0
        const original=document.createElement('button');original.textContent='Original';original.onclick=()=>actions++
        node.appendChild(original)
        const wrapper=node.closest<HTMLElement>('.wl-component')!
        Array.from(wrapper.querySelectorAll<HTMLButtonElement>('.wl-controls button')).find(button=>button.textContent==='Ocultar')!.click()
        const hidden=wrapper.hidden
        ;(window as any).workspaceLayout.openComponents()
        const label=Array.from(document.querySelectorAll<HTMLLabelElement>('.wl-picker label')).find(item=>item.textContent?.startsWith('Sentinel'))!
        label.querySelector<HTMLInputElement>('input')!.click()
        original.click()
        return {hidden,restored:!wrapper.hidden,actions,same:document.getElementById('p-sentinel')===node}
      })
      expect(result).toEqual({hidden:true,restored:true,actions:1,same:true})
    }finally{await page.close()}
  })
  it('keeps a new agent panel addressable and removes its wrapper when retired',async()=>{
    const page=await open(true)
    try{
      await page.evaluate(()=>document.getElementById('instances')!.insertAdjacentHTML('beforeend','<div class="panel" id="p-fixture"><div class="panel-header"><span class="panel-name">Fixture agent</span></div><div class="panel-body"></div></div>'))
      await page.waitForFunction(()=>!!document.getElementById('p-fixture')?.closest('.wl-component'))
      const count=await page.evaluate(()=>{const node=document.getElementById('p-fixture')!;node.querySelector('.panel-body')!.textContent='Live update';return node.closest('.wl-component')!.textContent!.includes('Live update')})
      expect(count).toBe(true)
      await page.evaluate(()=>document.getElementById('p-fixture')!.remove())
      await page.waitForFunction(()=>!Array.from(document.querySelectorAll('.wl-component')).some(node=>node.getAttribute('aria-label')==='Fixture agent'))
    }finally{await page.close()}
  })
  it('persists size and visibility across reloads and restores defaults',async()=>{
    const page=await open(true)
    try{
      await page.evaluate(()=>{
        const wrapper=document.getElementById('canvas-panel')!.closest('.wl-component')!
        const select=wrapper.querySelector<HTMLSelectElement>('select')!;select.value='compact';select.dispatchEvent(new Event('change'))
        Array.from(wrapper.querySelectorAll<HTMLButtonElement>('.wl-controls button')).find(button=>button.textContent==='Ocultar')!.click()
      })
      await page.reload()
      await page.addScriptTag({url:`http://127.0.0.1:${server.port}/workspaceLayout.js`})
      expect(await page.evaluate(()=>{const wrapper=document.getElementById('canvas-panel')!.closest<HTMLElement>('.wl-component')!;return {hidden:wrapper.hidden,size:wrapper.dataset.size}})).toEqual({hidden:true,size:'compact'})
      await page.evaluate(()=>Array.from(document.querySelectorAll<HTMLButtonElement>('.wl-toolbar button')).find(button=>button.textContent==='Restaurar distribución')!.click())
      expect(await page.evaluate(()=>document.getElementById('canvas-panel')!.closest<HTMLElement>('.wl-component')!.hidden)).toBe(true)
      expect(await page.evaluate(()=>document.getElementById('shared')!.closest<HTMLElement>('.wl-component')!.hidden)).toBe(false)
    }finally{await page.close()}
  })
  it('moves components with arrows and restores their order and height after reload',async()=>{
    const page=await open(true)
    try{
      const expected=await page.evaluate(()=>{
        ;(window as any).workspaceLayout.preset('work')
        const node=document.getElementById('canvas-panel')!.closest<HTMLElement>('.wl-component')!
        const before=node.getBoundingClientRect().top
        node.querySelector<HTMLButtonElement>('[aria-label="Mover después: Lienzo"]')!.click()
        node.style.height='420px';node.dispatchEvent(new PointerEvent('pointerup',{bubbles:true}))
        return {order:node.style.order,height:node.style.height,before,after:node.getBoundingClientRect().top}
      })
      expect(expected.after).toBeGreaterThan(expected.before)
      await page.reload()
      await page.addScriptTag({url:`http://127.0.0.1:${server.port}/workspaceLayout.js`})
      expect(await page.evaluate(()=>{const node=document.getElementById('canvas-panel')!.closest<HTMLElement>('.wl-component')!;return {order:node.style.order,height:node.style.height}})).toEqual({order:expected.order,height:'420px'})
    }finally{await page.close()}
  })
  it('keeps the component guide accessible on a narrow viewport',async()=>{
    const page=await open(true)
    try{
      await page.setViewport({width:390,height:844})
      await page.evaluate(()=>Array.from(document.querySelectorAll<HTMLButtonElement>('.wl-toolbar button')).find(button=>button.textContent==='Cómo funciona')!.click())
      const result=await page.evaluate(()=>{const guide=Array.from(document.querySelectorAll<HTMLElement>('.wl-component')).find(node=>node.getAttribute('aria-label')==='Guía del Workspace')!;const box=guide.getBoundingClientRect();return {visible:!guide.hidden,width:box.width,viewport:innerWidth,text:guide.textContent?.includes('Sistema y Sentinel')}})
      expect(result.visible).toBe(true);expect(result.width).toBeLessThanOrEqual(result.viewport);expect(result.text).toBe(true)
    }finally{await page.close()}
  })
  it('declaratively mounts Reports and Unified Logs across views and binds error resolution to the default error-resolver role',async()=>{
    const page=await open(false)
    try{
      await page.addScriptTag({url:`http://127.0.0.1:${server.port}/workspaceCore.js`})
      await page.addScriptTag({url:`http://127.0.0.1:${server.port}/projectDocs.js`})
      await page.addScriptTag({url:`http://127.0.0.1:${server.port}/workspaceComponents.js`})
      const result=await page.evaluate(async()=>{
        const w=window as any
        w.configureErrorResolutionRuntime({
          localInstances:[
            {id:'local-1',platformName:'Instancia Local errores',platformId:'antigravity',status:'ready',pid:4242},
          ],
          relayAgents:[
            {agentId:'agent-web-1',platformId:'gemini',role:'error-resolver',status:'ready',cdpAlive:true},
          ],
          masterSessions:[
            {id:'master-1',name:'Master Gemini Web',platformId:'gemini',active:true,workspaceWorker:false},
          ],
          reports:[
            {
              id:'B-001',
              origin:'workspace-report',
              title:'Error visual en botón de envío',
              target:'botón «Enviar» en Reportes del Workspace',
              status:'review',
              componentId:'workspace-reports',
              description:'El botón no responde al primer clic',
              updatedAt:new Date().toISOString(),
            },
          ],
        })
        w.renderWorkspaceReports()
        await w.loadWorkspaceUnifiedLogs()
        w.workspaceLayout.preset('diagnostics')
        const reportCard=document.querySelector<HTMLElement>('#user-reports-list [data-workspace-report-id="B-001"]')!
        const classicReportCard=document.querySelector<HTMLElement>('#classic-user-reports-list [data-workspace-report-id="B-001"]')!
        const reportSelect=reportCard.querySelector<HTMLSelectElement>('.workspace-error-target-select')!
        const optionValues=Array.from(reportSelect.options).map(o=>o.value)
        const logItem=document.querySelector<HTMLElement>('#workspace-logs-list .workspace-log-item')!
        const classicLogItem=document.querySelector<HTMLElement>('#classic-workspace-logs-list .workspace-log-item')!
        const logEntityBadges=Array.from(logItem.querySelectorAll<HTMLElement>('.workspace-entity-badge')).map(b=>b.textContent?.trim()||'')
        const logSelect=logItem.querySelector<HTMLSelectElement>('.workspace-error-target-select')!
        return {
          hasCanvasReports:!!reportCard,
          hasClassicReports:!!classicReportCard,
          hasCanvasLogs:!!logItem,
          hasClassicLogs:!!classicLogItem,
          defaultSelectedTarget:reportSelect.value,
          defaultOptionLabel:reportSelect.selectedOptions[0]?.textContent||'',
          hasLocalTarget:optionValues.includes('local:local-1'),
          hasMasterTarget:optionValues.includes('master:master-1'),
          hasWebRelayTarget:optionValues.includes('relay:agent-web-1'),
          hasLaunchErrorResolver:optionValues.includes('launch:error-resolver'),
          logEntityBadges,
          logDefaultSelectedTarget:logSelect?.value,
        }
      })
      expect(result.hasCanvasReports).toBe(true)
      expect(result.hasClassicReports).toBe(true)
      expect(result.hasCanvasLogs).toBe(true)
      expect(result.hasClassicLogs).toBe(true)
      expect(result.defaultSelectedTarget).toBe('role:error-resolver')
      expect(result.defaultOptionLabel).toContain('Instancia encargada de errores (por defecto)')
      expect(result.hasLocalTarget).toBe(true)
      expect(result.hasMasterTarget).toBe(true)
      expect(result.hasWebRelayTarget).toBe(true)
      expect(result.hasLaunchErrorResolver).toBe(true)
      expect(result.logDefaultSelectedTarget).toBe('role:error-resolver')
      expect(result.logEntityBadges.some(text=>text.includes('Instancia: local-1'))).toBe(true)
      expect(result.logEntityBadges.some(text=>text.includes('Componente: workspace-reports'))).toBe(true)
      expect(result.logEntityBadges.some(text=>text.includes('Reporte: B-001'))).toBe(true)
      expect(result.logEntityBadges.some(text=>text.includes('Tarea: T-001'))).toBe(true)
    }finally{await page.close()}
  })
})
