// sessionContext.js
// Shared session context reflection logic for both workspace views.
// Loaded dynamically by workspace.html and workspace-canvas.html.
// Single source of truth — no more duplicated code between views.

// ── Web Session Context Reflection ──
const sessionContextCache=new Map()
function appendBrowserSnapshotContext(lines,snapshot,heading,messageLimit,textLimit){
  if(!snapshot)return 0
  const tabs=Array.isArray(snapshot.tabs)&&snapshot.tabs.length
    ?snapshot.tabs
    :[{tabTitle:snapshot.pageTitle,messages:snapshot.messages||[]}]
  const captured=tabs.filter(tab=>Array.isArray(tab.messages)&&tab.messages.length)
  if(!captured.length)return 0
  lines.push(heading)
  captured.forEach((tab,index)=>{
    const title=tab.tabTitle||'Pestaña '+(index+1)
    lines.push('### '+title+' ('+tab.messages.length+' mensajes)')
    for(const message of tab.messages.slice(-messageLimit)){
      const role=message.role==='user'?'👤 Usuario':'🤖 IA'
      const text=(message.text||'').slice(0,textLimit)
      lines.push(role+': '+text+(message.text&&message.text.length>textLimit?'…':''))
    }
    lines.push('')
  })
  return captured.reduce((total,tab)=>total+tab.messages.length,0)
}
async function loadWebSessionContext(instanceId,panel){
  const btn=panel.querySelector('.session-context-btn')
  const contextPanel=panel.querySelector('.session-context-panel')
  if(!contextPanel)return
  if(contextPanel.classList.contains('open')){
    contextPanel.classList.remove('open')
    if(btn)btn.textContent='📋 Contexto'
    return
  }
  if(btn){btn.disabled=true;btn.textContent='Cargando...'}
  try{
    // Choose endpoint based on instance type
    const isMaster=instanceId.startsWith('master-session:')
    const url=isMaster
      ?'/api/workspace/web-session-context?sourceId='+encodeURIComponent(instanceId.slice('master-session:'.length))
      :'/api/workspace/instance-context?instanceId='+encodeURIComponent(instanceId)
    const response=await fetch(url)
    const data=await response.json()
    if(!response.ok)throw new Error(data.error||'Error al cargar contexto')
    sessionContextCache.set(instanceId,data)
    renderWebSessionContext(contextPanel,data,instanceId)
    contextPanel.classList.add('open')
    if(btn)btn.textContent='📋 Ocultar'
  }catch(error){
    if(btn)btn.textContent='📋 Error'
    contextPanel.innerHTML='<div class="session-context-empty">'+String(error)+'</div>'
    contextPanel.classList.add('open')
  }finally{
    if(btn)btn.disabled=false
  }
}
function findInstanceCardInput(instanceId){
  if(!instanceId)return null
  const panels=document.querySelectorAll('.panel[id*="-p-"]')
  for(const p of panels){
    const pid=p.id||''
    const idx=pid.indexOf('-p-')
    const agentId=idx>=0?pid.slice(idx+3):''
    if(agentId===instanceId){
      const inp=p.querySelector('.instance-chat-input')
      if(inp)return inp
    }
  }
  return null
}
function discoverWorkspaceHandoffTargets(excludeInstanceId){
  const targets=[]
  const seen=new Set()
  const panels=document.querySelectorAll('.panel[id*="-p-"]')
  for(const p of panels){
    const pid=p.id||''
    const idx=pid.indexOf('-p-')
    if(idx<0)continue
    const agentId=pid.slice(idx+3)
    if(!agentId||agentId===excludeInstanceId||seen.has(agentId))continue
    const inp=p.querySelector('.instance-chat-input')
    if(!inp)continue
    seen.add(agentId)
    const titleEl=p.querySelector('.panel-title, h3, strong')
    const rawName=(titleEl&&titleEl.textContent?titleEl.textContent.trim():agentId).slice(0,48)
    const isLocal=agentId.startsWith('local-')
    const isMaster=agentId.startsWith('master-session:')
    const role=isLocal?'local':(isMaster?'master':'worker')
    const chatBox=inp.closest?inp.closest('.instance-chat'):null
    const isBlocked=Boolean(inp.disabled||(chatBox&&chatBox.dataset&&chatBox.dataset.contextReady==='false'))
    targets.push({
      id:agentId,
      label:(isLocal?'💻 ':'🌐 ')+rawName+' ['+role+']'+(isBlocked?' (bloqueada)':''),
      platformName:rawName,
      role,
      kind:'card',
      disabled:isBlocked,
      inputEl:inp,
    })
  }
  const coordInput=document.querySelector('[data-local-coordinator-input]')
  if(coordInput){
    targets.push({
      id:'local-coordinator',
      label:'🧭 Coordinador Local [coordinator]'+(coordInput.disabled?' (bloqueada)':''),
      platformName:'Coordinador Local',
      role:'coordinator',
      kind:'coordinator',
      disabled:Boolean(coordInput.disabled),
      inputEl:coordInput,
    })
  }
  const sentinelInput=document.querySelector('[data-sentinel-chat-input]')
  if(sentinelInput||typeof sendSentinelChatMessage==='function'){
    targets.push({
      id:'sentinel',
      label:'🔍 Sentinel Verificador [sentinel]',
      platformName:'Sentinel',
      role:'sentinel',
      kind:'sentinel',
      disabled:Boolean(sentinelInput&&sentinelInput.disabled),
      inputEl:sentinelInput||null,
    })
  }
  const ownInput=findInstanceCardInput(excludeInstanceId)
  if(ownInput){
    const ownChat=ownInput.closest?ownInput.closest('.instance-chat'):null
    const ownBlocked=Boolean(ownInput.disabled||(ownChat&&ownChat.dataset&&ownChat.dataset.contextReady==='false'))
    targets.push({
      id:excludeInstanceId,
      label:'↩ Esta misma tarjeta ('+excludeInstanceId+')'+(ownBlocked?' (bloqueada)':''),
      platformName:excludeInstanceId,
      role:'worker',
      kind:'self',
      disabled:ownBlocked,
      inputEl:ownInput,
    })
  }
  return targets
}
function injectTextIntoTargetBar(target,text){
  if(!text)return {ok:false,reason:'empty'}
  const el=(target&&target.inputEl)||findInstanceCardInput(target&&target.id)||(target&&target.id==='local-coordinator'?document.querySelector('[data-local-coordinator-input]'):null)||(!target?(document.querySelector('[data-local-coordinator-input]')||document.getElementById('prompt')):null)
  if(!el)return {ok:false,reason:'missing'}
  const chatBox=el.closest?el.closest('.instance-chat'):null
  if(el.disabled||(chatBox&&chatBox.dataset&&chatBox.dataset.contextReady==='false')){
    return {ok:false,reason:'disabled'}
  }
  if(el.value&&el.value.trim().length>0&&(!el.dataset||el.dataset.lastHandoffText!==el.value)){
    return {ok:false,reason:'draft'}
  }
  const maxLen=Number(el.getAttribute('maxlength'))||8000
  const sliced=text.slice(0,maxLen)
  el.value=sliced
  if(el.dataset)el.dataset.lastHandoffText=sliced
  el.dispatchEvent(new Event('input',{bubbles:true}))
  if(typeof el.scrollIntoView==='function'){
    el.scrollIntoView({behavior:'smooth',block:'center'})
  }
  if(typeof el.focus==='function')el.focus()
  return {ok:true,reason:'injected'}
}
async function fetchIntelligentHandoffPackage(instanceId,opts={}){
  const params=new URLSearchParams({instanceId,mode:opts.mode||'compact-bar'})
  if(opts.targetInstanceId)params.set('targetInstanceId',opts.targetInstanceId)
  if(opts.targetPlatformName)params.set('targetPlatformName',opts.targetPlatformName)
  if(opts.targetRole)params.set('targetRole',opts.targetRole)
  if(opts.objective)params.set('objective',opts.objective)
  const r=await fetch('/api/workspace/instance-context/handoff?'+params.toString())
  const d=await r.json()
  if(!r.ok)throw new Error(d.error||'No se pudo generar el paquete de relevo')
  return d
}
async function copySessionContext(instanceId){
  try{
    try{
      const pkg=await fetchIntelligentHandoffPackage(instanceId,{mode:'full'})
      if(pkg&&pkg.text){await navigator.clipboard.writeText(pkg.text);return true}
    }catch{}
    const isMaster=instanceId.startsWith('master-session:')
    if(isMaster){
      const sourceId=instanceId.slice('master-session:'.length)
      const r=await fetch('/api/workspace/web-session-context/copy?sourceId='+encodeURIComponent(sourceId))
      const d=await r.json()
      if(d.text){await navigator.clipboard.writeText(d.text);return true}
    }
    // For non-master: generate text client-side from cached data
    const cached=sessionContextCache.get(instanceId)
    if(!cached)return false
    const lines=[]
    lines.push('# Contexto de instancia: '+(cached.session?.name||instanceId))
    if(cached.contextSummary)lines.push(cached.contextSummary)
    if(cached.snapshotError)lines.push('Aviso de captura: '+cached.snapshotError)
    lines.push('')
    if(cached.chatHistory?.length){
      lines.push('## Últimos intercambios ('+cached.chatHistory.length+')')
      for(const m of cached.chatHistory.slice(-10)){
        const role=m.role==='user'?'👤':'🤖'
        lines.push(role+' ['+new Date(m.timestamp).toLocaleTimeString()+']: '+(m.text||'').slice(0,400))
      }
      lines.push('')
    }
    appendBrowserSnapshotContext(lines,cached.liveSnapshot,'## Contexto visible en el navegador',12,400)
    if(cached.lienzoTasks?.length){
      lines.push('## Tareas del lienzo ('+cached.lienzoTasks.length+')')
      for(const t of cached.lienzoTasks){
        lines.push('- ['+t.status+'] '+t.id+': '+t.title)
      }
    }
    lines.push('','---','*Contexto de openMCPWEBLOCK workspace*')
    await navigator.clipboard.writeText(lines.join('\n'))
    return true
  }catch{return false}
}
function renderWebSessionContext(container,data,instanceId){
  container.replaceChildren()
  // Summary
  const summary=document.createElement('div')
  summary.className='session-context-summary'
  summary.textContent=data.contextSummary||'Sin información de contexto disponible.'
  container.appendChild(summary)
  if(data.snapshotError){
    const snapshotError=document.createElement('div')
    snapshotError.className='session-context-item error'
    snapshotError.textContent='No se pudo capturar la conversación visible: '+data.snapshotError
    container.appendChild(snapshotError)
  }
  // Action bar: Copy, Save Checkpoint, Handoff
  if(instanceId){
    const actionRow=document.createElement('div')
    actionRow.style.cssText='display:flex;gap:6px;align-items:center;margin-top:6px;flex-wrap:wrap'
    
    // Copy button
    const copyBtn=document.createElement('button')
    copyBtn.type='button'
    copyBtn.className='session-context-btn'
    copyBtn.textContent='📋 Copiar para continuar'
    copyBtn.title='Copia el contexto completo (timeline + conversaciones + tareas). Pégalo en cualquier IA.'
    copyBtn.addEventListener('click',async()=>{
      copyBtn.disabled=true
      const ok=await copySessionContext(instanceId)
      copyBtn.textContent=ok?'✅ Copiado':'❌ Error'
      setTimeout(()=>{copyBtn.textContent='📋 Copiar para continuar';copyBtn.disabled=false},2000)
    })
    actionRow.appendChild(copyBtn)

    // Save Checkpoint button
    const saveBtn=document.createElement('button')
    saveBtn.type='button'
    saveBtn.className='session-context-btn'
    saveBtn.textContent='💾 Guardar sesión'
    saveBtn.title='Guarda un punto de control (checkpoint) persistente de esta sesión con su conversación, tareas y estado actual.'
    saveBtn.addEventListener('click',()=>{
      const savedCount=saveSessionCheckpoint(instanceId,data)
      saveBtn.textContent='✅ Guardada ('+savedCount+')'
      setTimeout(()=>{saveBtn.textContent='💾 Guardar sesión'},2000)
      renderCheckpointsSection(container,instanceId,data)
    })
    actionRow.appendChild(saveBtn)

    container.appendChild(actionRow)

    // Intelligent Cross-Instance Handoff, Anti-Collision & Sentinel Verification bar
    renderIntelligentHandoffBar(container,instanceId,data)

    // Checkpoints history section
    renderCheckpointsSection(container,instanceId,data)
  }
  // ── Timeline (unified chronological view) ──
  if(data.timeline&&data.timeline.length>0){
    const tlSection=document.createElement('div')
    tlSection.className='session-context-section'
    const tlTitle=document.createElement('div')
    tlTitle.className='session-context-section-title'
    tlTitle.style.cursor='pointer'
    tlTitle.textContent='📊 Timeline ('+data.timeline.length+' eventos) ▸'
    let tlOpen=false
    const tlBody=document.createElement('div')
    tlBody.style.display='none'
    tlTitle.onclick=()=>{
      tlOpen=!tlOpen
      tlBody.style.display=tlOpen?'block':'none'
      tlTitle.textContent='📊 Timeline ('+data.timeline.length+' eventos) '+(tlOpen?'▾':'▸')
    }
    tlSection.appendChild(tlTitle)
    // Show last 20 events
    for(const ev of data.timeline.slice(-20)){
      const item=document.createElement('div')
      item.className='session-context-item'
      item.style.cssText='font-size:9px;padding:2px 4px;border-left:2px solid '+(
        ev.type==='browser-conversation'?'#58a6ff':
        ev.type==='workspace-message'?'#a3f5d6':
        ev.type==='tool-call'?'#d29922':
        ev.type==='task-update'?'#b87fff':
        ev.type==='error'?'#f85149':'#444'
      )
      const time=new Date(ev.at).toLocaleTimeString([],{hour:'2-digit',minute:'2-digit'})
      item.textContent=time+' '+ev.icon+' '+ev.title+(ev.detail?' — '+ev.detail:'')
      tlBody.appendChild(item)
    }
    tlSection.appendChild(tlBody)
    container.appendChild(tlSection)
  }
  // ── Multi-tab browser view ──
  const tabs=data.liveSnapshot&&data.liveSnapshot.tabs
  if(tabs&&tabs.length>1){
    const tabSection=document.createElement('div')
    tabSection.className='session-context-section'
    const tabTitle=document.createElement('div')
    tabTitle.className='session-context-section-title'
    tabTitle.textContent='🌐 '+tabs.length+' pestañas abiertas en el navegador'
    tabSection.appendChild(tabTitle)
    for(const tab of tabs){
      const tabDiv=document.createElement('div')
      tabDiv.style.cssText='margin:4px 0;padding:4px 6px;background:#0d1b2a;border-radius:4px;border-left:3px solid '+(tab.messages.length>0?'#58a6ff':'#333')
      const tabHead=document.createElement('div')
      tabHead.style.cssText='font-size:10px;color:#a3f5d6;font-weight:600;cursor:pointer'
      tabHead.textContent=(tab.messages.length>0?'💬':'📄')+' '+(tab.tabTitle||tab.tabUrl||'Pestaña')+' ('+tab.messages.length+' msgs)'
      let tabOpen=false
      const tabMsgs=document.createElement('div')
      tabMsgs.style.display='none'
      tabHead.onclick=()=>{tabOpen=!tabOpen;tabMsgs.style.display=tabOpen?'block':'none'}
      tabDiv.appendChild(tabHead)
      for(const msg of tab.messages.slice(-6)){
        const item=document.createElement('div')
        item.className='session-context-item '+(msg.role||'')
        item.textContent=(msg.role==='user'?'👤 Tú':'🤖 IA')+': '+(msg.text||'').slice(0,250)+(msg.text&&msg.text.length>250?'…':'')
        tabMsgs.appendChild(item)
      }
      if(tab.messages.length>6){
        const more=document.createElement('div')
        more.style.cssText='color:#6e7681;font-size:9px;font-style:italic'
        more.textContent='+'+(tab.messages.length-6)+' mensajes anteriores'
        tabMsgs.appendChild(more)
      }
      tabDiv.appendChild(tabMsgs)
      tabSection.appendChild(tabDiv)
    }
    container.appendChild(tabSection)
  }else if(data.liveSnapshot&&data.liveSnapshot.messages&&data.liveSnapshot.messages.length>0){
    // Single tab view (backward compat)
    const snapSection=document.createElement('div')
    snapSection.className='session-context-section'
    const snapTitle=document.createElement('div')
    snapTitle.className='session-context-section-title'
    snapTitle.textContent='🔴 Conversación en navegador ('+data.liveSnapshot.messages.length+' mensajes)'
    snapSection.appendChild(snapTitle)
    if(data.liveSnapshot.pageTitle){
      const pageInfo=document.createElement('div')
      pageInfo.style.cssText='color:#8b949e;font-size:9px;margin-bottom:4px'
      pageInfo.textContent='Página: '+data.liveSnapshot.pageTitle
      snapSection.appendChild(pageInfo)
    }
    for(const msg of data.liveSnapshot.messages.slice(-8)){
      const item=document.createElement('div')
      item.className='session-context-item '+(msg.role||'')
      item.textContent=(msg.role==='user'?'👤 Tú':'🤖 IA')+': '+(msg.text||'').slice(0,300)+(msg.text&&msg.text.length>300?'…':'')
      snapSection.appendChild(item)
    }
    container.appendChild(snapSection)
  }else if(data.session&&data.session.active&&(!data.liveSnapshot||!data.liveSnapshot.messages||!data.liveSnapshot.messages.length)){
    const noSnap=document.createElement('div')
    noSnap.className='session-context-section'
    noSnap.textContent='🌐 Navegador activo pero no se detectó conversación visible. Navega a un chat en la plataforma y recarga.'
    container.appendChild(noSnap)
  }
  // ── Accumulated conversations (history) ──
  if(data.allConversations&&data.allConversations.length>0){
    const liveUrl=data.liveSnapshot&&data.liveSnapshot.conversationUrl
    const historic=data.allConversations.filter(s=>
      s.conversationUrl!==liveUrl&&s.messages&&s.messages.length>0)
    if(historic.length>0){
      const histSection=document.createElement('div')
      histSection.className='session-context-section'
      const histTitle=document.createElement('div')
      histTitle.className='session-context-section-title'
      histTitle.style.cursor='pointer'
      histTitle.textContent='💾 Conversaciones previas ('+historic.length+') ▸'
      let histOpen=false
      const histBody=document.createElement('div')
      histBody.style.display='none'
      histTitle.onclick=()=>{histOpen=!histOpen;histBody.style.display=histOpen?'block':'none';histTitle.textContent='💾 Conversaciones previas ('+historic.length+') '+(histOpen?'▾':'▸')}
      histSection.appendChild(histTitle)
      for(const snap of historic.slice(-5)){
        const snapDiv=document.createElement('div')
        snapDiv.style.cssText='margin:3px 0;padding:3px 6px;background:#0d1117;border-radius:3px;border-left:2px solid #d29922'
        const snapHead=document.createElement('div')
        snapHead.style.cssText='font-size:9px;color:#d29922'
        snapHead.textContent=(snap.pageTitle||snap.conversationUrl||'Conversación')+' · '+new Date(snap.capturedAt).toLocaleString()+' · '+snap.messages.length+' msgs'
        snapDiv.appendChild(snapHead)
        for(const msg of snap.messages.slice(-3)){
          const item=document.createElement('div')
          item.className='session-context-item '+(msg.role||'')
          item.style.fontSize='9px'
          item.textContent=(msg.role==='user'?'👤':'🤖')+': '+(msg.text||'').slice(0,150)
          snapDiv.appendChild(item)
        }
        histBody.appendChild(snapDiv)
      }
      histSection.appendChild(histBody)
      container.appendChild(histSection)
    }
  }
  // ── Chat store, tasks, blockers ──
  if(data.chatHistory&&data.chatHistory.length>0){
    const chatSection=document.createElement('div')
    chatSection.className='session-context-section'
    const chatTitle=document.createElement('div')
    chatTitle.className='session-context-section-title'
    chatTitle.textContent='💬 Workspace panel ('+data.chatHistory.length+' intercambios)'
    chatSection.appendChild(chatTitle)
    for(const msg of data.chatHistory.slice(-6)){
      const item=document.createElement('div')
      item.className='session-context-item '+(msg.role||'')
      const role=msg.role==='user'?'👤':'🤖'
      const time=new Date(msg.timestamp).toLocaleTimeString()
      item.textContent=role+' ['+time+'] '+(msg.text||'').slice(0,200)+(msg.text&&msg.text.length>200?'…':'')
      chatSection.appendChild(item)
    }
    container.appendChild(chatSection)
  }
  if(data.lienzoTasks&&data.lienzoTasks.length>0){
    const taskSection=document.createElement('div')
    taskSection.className='session-context-section'
    const taskTitle=document.createElement('div')
    taskTitle.className='session-context-section-title'
    taskTitle.textContent='📋 Tareas del Lienzo ('+data.lienzoTasks.length+')'
    taskSection.appendChild(taskTitle)
    for(const task of data.lienzoTasks){
      const item=document.createElement('div')
      item.className='session-context-item '+task.status
      const statusIcons={in_progress:'🔄',completed:'✅',blocked:'🚫',pending:'⏳',review:'👁️'}
      item.textContent=(statusIcons[task.status]||'•')+' '+task.id+': '+task.title
      taskSection.appendChild(item)
    }
    container.appendChild(taskSection)
  }
  if(data.lienzoBlockers&&data.lienzoBlockers.length>0){
    const blockerSection=document.createElement('div')
    blockerSection.className='session-context-section'
    const blockerTitle=document.createElement('div')
    blockerTitle.className='session-context-section-title'
    blockerTitle.textContent='🚫 Bloqueantes ('+data.lienzoBlockers.length+')'
    blockerSection.appendChild(blockerTitle)
    for(const blocker of data.lienzoBlockers){
      const item=document.createElement('div')
      item.className='session-context-item '+(blocker.status==='active'?'error':'')
      item.textContent=(blocker.status==='active'?'🔴':'✅')+' '+blocker.title
      blockerSection.appendChild(item)
    }
    container.appendChild(blockerSection)
  }
  // Empty state
  const hasLive=data.liveSnapshot&&data.liveSnapshot.messages&&data.liveSnapshot.messages.length>0
  const hasHistory=data.allConversations&&data.allConversations.length>0
  if((!data.chatHistory||!data.chatHistory.length)&&(!data.timeline||!data.timeline.length)&&(!data.lienzoTasks||!data.lienzoTasks.length)&&!hasLive&&!hasHistory){
    const empty=document.createElement('div')
    empty.className='session-context-empty'
    empty.textContent='Sin contexto registrado. Usa el panel de chat, asigna tareas, o espera a que la captura automática detecte actividad en el navegador.'
    container.appendChild(empty)
  }
  // Resume hint
  if(data.canResume&&data.session&&!data.session.active){
    const resumeHint=document.createElement('div')
    resumeHint.className='session-context-section'
    resumeHint.textContent='💡 Esta sesión tiene contexto. Si la abres, puedes retomar donde quedó.'
    container.appendChild(resumeHint)
  }
}

// ── Session Checkpoint & Recovery System ──
function getSessionCheckpoints(instanceId){
  try{
    const raw=localStorage.getItem('openmcp_checkpoints_'+instanceId)
    return raw?JSON.parse(raw):[]
  }catch{return []}
}

function saveSessionCheckpoint(instanceId,data){
  const list=getSessionCheckpoints(instanceId)
  const msgs=data.liveSnapshot?.messages||data.chatHistory||[]
  const taskCount=data.lienzoTasks?.length||0
  const summary=data.contextSummary||(msgs.length?msgs.length+' mensajes acumulados':'Sesión activa')
  const checkpoint={
    id:'chk_'+Date.now(),
    savedAt:Date.now(),
    instanceId,
    title:(data.session?.name||instanceId)+' · '+new Date().toLocaleTimeString([],{hour:'2-digit',minute:'2-digit'}),
    summary,
    messageCount:msgs.length,
    taskCount,
    snapshot:data.liveSnapshot||null,
    timeline:data.timeline?data.timeline.slice(-15):[],
    tasks:data.lienzoTasks||[],
    chatHistory:data.chatHistory?data.chatHistory.slice(-10):[],
    snapshotError:data.snapshotError||''
  }
  list.unshift(checkpoint)
  const trimmed=list.slice(0,10)
  try{
    localStorage.setItem('openmcp_checkpoints_'+instanceId,JSON.stringify(trimmed))
  }catch{}
  return trimmed.length
}

function deleteSessionCheckpoint(instanceId,chkId){
  const list=getSessionCheckpoints(instanceId).filter(c=>c.id!==chkId)
  try{
    localStorage.setItem('openmcp_checkpoints_'+instanceId,JSON.stringify(list))
  }catch{}
}

function generateCheckpointResumePrompt(chk,isHandoff=false){
  const lines=[]
  if(isHandoff){
    lines.push('[RELEVO DE SESIÓN DESDE: '+(chk.instanceId||'instancia previa')+']')
    lines.push('Esta sesión continúa el trabajo acumulado de otra cuenta que alcanzó su límite o fue relevada.')
  }else{
    lines.push('[REANUDACIÓN DE SESIÓN GUARDADA: '+chk.title+']')
  }
  lines.push('Resumen de estado: '+chk.summary)
  if(chk.snapshotError)lines.push('Aviso de captura: '+chk.snapshotError)
  lines.push('')
  if(chk.tasks&&chk.tasks.length){
    lines.push('Tareas activas en el Lienzo:')
    chk.tasks.forEach(t=>lines.push('- ['+t.status+'] '+t.id+': '+t.title))
    lines.push('')
  }
  appendBrowserSnapshotContext(lines,chk.snapshot,'Contexto visible capturado en el navegador:',6,300)
  lines.push('Por favor, confirma que comprendes este contexto y continúa con el siguiente paso.')
  return lines.join('\n')
}

function renderIntelligentHandoffBar(container,instanceId,data){
  const box=document.createElement('div')
  box.className='session-context-section session-intelligent-handoff'
  box.style.cssText='margin-top:6px;padding:6px 8px;background:#0b1522;border:1px solid #1f334d;border-radius:6px;'

  const head=document.createElement('div')
  head.className='session-context-section-title'
  head.style.cssText='font-size:10px;color:#58a6ff;margin-bottom:4px;font-weight:600;'
  head.textContent='⚡ Relevo Inteligente, Anti-Colisión y Verificación (sin copiar a Word)'
  box.appendChild(head)

  const controls=document.createElement('div')
  controls.style.cssText='display:flex;gap:4px;flex-wrap:wrap;align-items:center;margin-bottom:4px;'

  const targetSelect=document.createElement('select')
  targetSelect.setAttribute('data-handoff-target','true')
  targetSelect.style.cssText='background:#0d1b2a;color:#e6edf3;border:1px solid #30363d;border-radius:4px;padding:2px 5px;font-size:10px;max-width:210px;'
  const refreshTargets=()=>{
    const prev=targetSelect.value
    targetSelect.replaceChildren()
    const targets=discoverWorkspaceHandoffTargets(instanceId)
    if(!targets.length){
      const opt=document.createElement('option')
      opt.value=''
      opt.textContent='(Despliega otra tarjeta o coordinador)'
      targetSelect.appendChild(opt)
    }else{
      targets.forEach(t=>{
        const opt=document.createElement('option')
        opt.value=t.id
        opt.textContent=t.label
        opt.dataset.role=t.role
        opt.dataset.platformName=t.platformName
        targetSelect.appendChild(opt)
      })
      if(prev&&Array.from(targetSelect.options).some(o=>o.value===prev))targetSelect.value=prev
    }
  }
  refreshTargets()
  targetSelect.addEventListener('focus',refreshTargets)
  controls.appendChild(targetSelect)

  const objInput=document.createElement('input')
  objInput.type='text'
  objInput.setAttribute('data-handoff-objective','true')
  objInput.placeholder='Objetivo / alcance de archivos para no chocar en paralelo…'
  objInput.style.cssText='flex:1;min-width:150px;background:#0d1b2a;color:#e6edf3;border:1px solid #30363d;border-radius:4px;padding:2px 6px;font-size:10px;'
  controls.appendChild(objInput)
  box.appendChild(controls)

  const btnRow=document.createElement('div')
  btnRow.style.cssText='display:flex;gap:5px;flex-wrap:wrap;align-items:center;'

  const statusMsg=document.createElement('span')
  statusMsg.style.cssText='font-size:9px;color:#8b949e;margin-left:4px;'

  const injectBtn=document.createElement('button')
  injectBtn.type='button'
  injectBtn.className='session-context-btn'
  injectBtn.textContent='↪ Inyectar en barra destino'
  injectBtn.title='Empaqueta el contexto con fidelidad literal y marcadores neutralizados y lo inyecta directo en la barra compacta de la tarjeta elegida'
  injectBtn.onclick=async()=>{
    injectBtn.disabled=true
    statusMsg.textContent='Generando relevo…'
    try{
      refreshTargets()
      const targets=discoverWorkspaceHandoffTargets(instanceId)
      const chosen=targets.find(t=>t.id===targetSelect.value)||targets[0]
      const pkg=await fetchIntelligentHandoffPackage(instanceId,{
        mode:chosen&&chosen.role==='sentinel'?'sentinel-verify':'compact-bar',
        targetInstanceId:chosen?chosen.id:undefined,
        targetPlatformName:chosen?chosen.platformName:undefined,
        targetRole:chosen?chosen.role:'worker',
        objective:objInput.value.trim(),
      })
      const ok=injectTextIntoTargetBar(chosen,pkg.text)
      if(!ok&&navigator.clipboard){
        await navigator.clipboard.writeText(pkg.text)
        statusMsg.textContent='Copiado al portapapeles ('+pkg.charCount+' chars)'
      }else{
        statusMsg.textContent='✅ Inyectado en '+(chosen?chosen.platformName:'barra')+' ('+pkg.charCount+' chars)'
      }
    }catch(err){
      statusMsg.textContent='❌ '+(err&&err.message?err.message:String(err))
    }finally{
      injectBtn.disabled=false
    }
  }
  btnRow.appendChild(injectBtn)

  const sentinelBtn=document.createElement('button')
  sentinelBtn.type='button'
  sentinelBtn.className='session-context-btn'
  sentinelBtn.textContent='🔍 Verificar con Sentinel'
  sentinelBtn.title='Envía una auditoría de fidelidad a Sentinel distinguiendo texto literal completo de cortes de captura (>=3000 chars)'
  sentinelBtn.onclick=async()=>{
    sentinelBtn.disabled=true
    statusMsg.textContent='Preparando auditoría para Sentinel…'
    try{
      const pkg=await fetchIntelligentHandoffPackage(instanceId,{
        mode:'sentinel-verify',
        targetInstanceId:'sentinel',
        targetRole:'sentinel',
        objective:objInput.value.trim(),
      })
      const sentinelInput=document.querySelector('[data-sentinel-chat-input]')
      if(sentinelInput){
        sentinelInput.value=pkg.text.slice(0,4000)
        sentinelInput.dispatchEvent(new Event('input',{bubbles:true}))
        if(typeof sendSentinelChatMessage==='function'){
          await sendSentinelChatMessage()
          statusMsg.textContent='✅ Enviado a Sentinel ('+pkg.charCount+' chars)'
        }else{
          sentinelInput.focus()
          statusMsg.textContent='✅ Listo en barra de Sentinel'
        }
      }else if(navigator.clipboard){
        await navigator.clipboard.writeText(pkg.text)
        statusMsg.textContent='✅ Auditoría copiada ('+pkg.charCount+' chars)'
      }
    }catch(err){
      statusMsg.textContent='❌ '+(err&&err.message?err.message:String(err))
    }finally{
      sentinelBtn.disabled=false
    }
  }
  btnRow.appendChild(sentinelBtn)

  const canvasBtn=document.createElement('button')
  canvasBtn.type='button'
  canvasBtn.className='session-context-btn'
  canvasBtn.textContent='📌 Pasar al Lienzo'
  canvasBtn.title='Registra este relevo y las rutas tocadas como tarea en el Lienzo compartido para que instancias locales (VS Code) o web en paralelo no choquen'
  canvasBtn.onclick=async()=>{
    canvasBtn.disabled=true
    statusMsg.textContent='Publicando en Lienzo…'
    try{
      const targets=discoverWorkspaceHandoffTargets(instanceId)
      const chosen=targets.find(t=>t.id===targetSelect.value)
      const pkg=await fetchIntelligentHandoffPackage(instanceId,{
        mode:'canvas-brief',
        targetInstanceId:chosen?chosen.id:undefined,
        targetRole:chosen?chosen.role:'coordinator',
        objective:objInput.value.trim(),
      })
      const resp=await fetch('/api/workspace/canvas/tasks',{
        method:'POST',
        headers:{'Content-Type':'application/json'},
        body:JSON.stringify({
          title:pkg.canvasTitle||('[Relevo '+instanceId+'] Continuación de contexto'),
          description:pkg.canvasDescription||pkg.text,
          status:'in_progress',
          updatedBy:instanceId,
        }),
      })
      if(!resp.ok){
        const errData=await resp.json().catch(()=>({}))
        throw new Error(errData.error||'Error al publicar en Lienzo')
      }
      statusMsg.textContent='✅ Publicado en el Lienzo compartido'
    }catch(err){
      statusMsg.textContent='❌ '+(err&&err.message?err.message:String(err))
    }finally{
      canvasBtn.disabled=false
    }
  }
  btnRow.appendChild(canvasBtn)
  btnRow.appendChild(statusMsg)
  box.appendChild(btnRow)
  container.appendChild(box)
}

function restoreCheckpointToPrompt(instanceId,chkId){
  const list=getSessionCheckpoints(instanceId)
  const chk=list.find(c=>c.id===chkId)
  if(!chk)return
  const resumeText=generateCheckpointResumePrompt(chk,false)
  const ownInput=findInstanceCardInput(instanceId)
  if(ownInput){
    injectTextIntoTargetBar({id:instanceId,inputEl:ownInput},resumeText)
    return
  }
  const promptInput=document.getElementById('prompt')
  if(promptInput){
    promptInput.value=resumeText
    promptInput.focus()
    const dest=document.getElementById('destination')
    if(dest){
      const targetVal=instanceId.startsWith('master-session:')?'master:'+instanceId.slice('master-session:'.length):'relay:'+instanceId
      if(Array.from(dest.options).some(o=>o.value===targetVal)){
        dest.value=targetVal
      }
    }
  }
}

function renderCheckpointsSection(container,instanceId,data){
  let section=container.querySelector('.session-checkpoints-section')
  if(!section){
    section=document.createElement('div')
    section.className='session-context-section session-checkpoints-section'
    container.insertBefore(section,container.children[2]||null)
  }
  section.replaceChildren()
  const checkpoints=getSessionCheckpoints(instanceId)
  if(!checkpoints.length)return

  const title=document.createElement('div')
  title.className='session-context-section-title'
  title.style.cursor='pointer'
  title.textContent='💾 Puntos de control guardados ('+checkpoints.length+') ▾'
  let open=true
  const body=document.createElement('div')
  title.onclick=()=>{
    open=!open
    body.style.display=open?'block':'none'
    title.textContent='💾 Puntos de control guardados ('+checkpoints.length+') '+(open?'▾':'▸')
  }
  section.appendChild(title)

  checkpoints.forEach(chk=>{
    const row=document.createElement('div')
    row.style.cssText='display:flex;justify-content:space-between;align-items:center;background:#0d1b2a;padding:4px 6px;margin:3px 0;border-radius:4px;font-size:10px;'
    
    const info=document.createElement('div')
    const timeStr=new Date(chk.savedAt).toLocaleTimeString([],{hour:'2-digit',minute:'2-digit'})
    info.innerHTML='<strong>'+timeStr+'</strong> · '+chk.messageCount+' msgs · <span style="color:#8b949e">'+(chk.summary||'').slice(0,45)+'…</span>'
    
    const btns=document.createElement('div')
    btns.style.cssText='display:flex;gap:4px;'
    
    const resumeBtn=document.createElement('button')
    resumeBtn.type='button'
    resumeBtn.className='session-context-btn'
    resumeBtn.style.padding='1px 5px'
    resumeBtn.textContent='📥 Reanudar'
    resumeBtn.title='Inyecta este punto de control en el prompt para reanudar el hilo'
    resumeBtn.onclick=()=>{
      restoreCheckpointToPrompt(instanceId,chk.id)
      resumeBtn.textContent='✅ Inyectado'
      setTimeout(()=>{resumeBtn.textContent='📥 Reanudar'},1500)
    }

    const handoffBtn=document.createElement('button')
    handoffBtn.type='button'
    handoffBtn.className='session-context-btn'
    handoffBtn.style.padding='1px 5px'
    handoffBtn.textContent='🔄 Traspasar'
    handoffBtn.title='Traspasar esta sesión a otra cuenta cuando se agota la cuota gratuita'
    handoffBtn.onclick=()=>{
      const text=generateCheckpointResumePrompt(chk,true)
      const sel=container.querySelector('[data-handoff-target]')
      const targets=discoverWorkspaceHandoffTargets(instanceId)
      const chosen=(sel&&targets.find(t=>t.id===sel.value))||targets[0]
      if(chosen&&injectTextIntoTargetBar(chosen,text)){
        handoffBtn.textContent='✅ En barra'
        setTimeout(()=>{handoffBtn.textContent='🔄 Traspasar'},1500)
        return
      }
      const promptInput=document.getElementById('prompt')
      if(promptInput){
        promptInput.value=text
        promptInput.focus()
      }
    }

    const delBtn=document.createElement('button')
    delBtn.type='button'
    delBtn.style.cssText='background:none;border:none;color:#f85149;cursor:pointer;font-size:10px;'
    delBtn.textContent='✕'
    delBtn.title='Eliminar este punto de control'
    delBtn.onclick=()=>{
      deleteSessionCheckpoint(instanceId,chk.id)
      renderCheckpointsSection(container,instanceId,data)
    }

    btns.append(resumeBtn,handoffBtn,delBtn)
    row.append(info,btns)
    body.appendChild(row)
  })

  section.appendChild(body)
}
function initializeSessionContextButton(panel,agentId){
  // Works for all instance types: master-session:*, relay agents, local-*
  if(agentId==='sentinel'||agentId==='coordinator')return
  if(panel.querySelector('.session-context-btn'))return
  const header=panel.querySelector('.panel-header')
  if(!header)return
  const btn=document.createElement('button')
  btn.type='button'
  btn.className='session-context-btn'
  btn.textContent='📋 Contexto'
  btn.title='Ver el contexto agregado: historial de chat, tareas del lienzo, y conversación del navegador si está activa'
  btn.addEventListener('click',()=>loadWebSessionContext(agentId,panel))
  const closeBtn=header.querySelector('.panel-close')
  if(closeBtn)header.insertBefore(btn,closeBtn)
  else header.appendChild(btn)
  const body=panel.querySelector('.panel-body')
  if(body&&!panel.querySelector('.session-context-panel')){
    const contextPanel=document.createElement('div')
    contextPanel.className='session-context-panel'
    body.insertBefore(contextPanel,body.firstChild)
  }
}
// ── Sessions Overview Panel ──
let sessionsOverviewLoaded=false
function toggleSessionsOverview(){
  const panel=document.getElementById('sessions-overview')
  if(!panel)return
  const wasOpen=panel.classList.contains('open')
  panel.classList.toggle('open')
  if(!wasOpen&&!sessionsOverviewLoaded)loadSessionsOverview()
}
async function loadSessionsOverview(){
  const body=document.getElementById('sessions-overview-body')
  const count=document.getElementById('sessions-overview-count')
  if(!body)return
  body.innerHTML='<div class="sessions-overview-empty">Cargando panorama...</div>'
  try{
    const r=await fetch('/api/workspace/web-sessions-overview')
    const d=await r.json()
    if(!r.ok)throw new Error(d.error||'Error')
    const sessions=d.sessions||[]
    sessionsOverviewLoaded=true
    if(count)count.textContent=sessions.length+' sesiones'
    if(!sessions.length){
      body.innerHTML='<div class="sessions-overview-empty">No hay master sessions registradas.</div>'
      return
    }
    const active=sessions.filter(s=>s.session.active)
    const withContext=sessions.filter(s=>!s.session.active&&s.canResume)
    const empty=sessions.filter(s=>!s.session.active&&!s.canResume)
    body.replaceChildren()
    const platformIcons={chatgpt:'🟢',claude:'🟣',zai:'🔵',chatx:'🟡',kimi:'🌙'}
    function renderGroup(title,items,dotClass){
      if(!items.length)return
      const group=document.createElement('div')
      group.className='sessions-overview-group'
      const gtitle=document.createElement('div')
      gtitle.className='sessions-overview-group-title'
      gtitle.textContent=title+' ('+items.length+')'
      group.appendChild(gtitle)
      for(const s of items){
        const entry=document.createElement('div')
        entry.className='sessions-overview-entry'
        entry.onclick=()=>{
          const agentId='master-session:'+s.session.id
          const panel=document.getElementById('classic-p-'+agentId)||document.getElementById('canvas-p-'+agentId)
          if(panel){panel.scrollIntoView({behavior:'smooth',block:'center'});panel.style.outline='2px solid #a3f5d6';setTimeout(()=>panel.style.outline='',2000)}
        }
        const dot=document.createElement('span')
        dot.className='soe-dot '+dotClass
        const name=document.createElement('span')
        name.className='soe-name'
        name.textContent=s.session.name
        const platform=document.createElement('span')
        platform.className='soe-platform'
        platform.textContent=(platformIcons[s.session.platformId]||'⬜')+' '+(s.session.platformId||'')
        const meta=document.createElement('span')
        meta.className='soe-meta'
        const parts=[]
        if(s.messageCount)parts.push(s.messageCount+' msg')
        if(s.taskCount)parts.push(s.taskCount+' tareas')
        if(s.lastActivity)parts.push(new Date(s.lastActivity).toLocaleDateString())
        meta.textContent=parts.join(' · ')||'sin actividad'
        entry.append(dot,name,platform,meta)
        group.appendChild(entry)
      }
      body.appendChild(group)
    }
    renderGroup('🟢 Activas',active,'active')
    renderGroup('💾 Con contexto guardado',withContext,'context')
    renderGroup('⭘ Sin contexto',empty,'empty')
    if(count)count.textContent=active.length+' activas · '+withContext.length+' con contexto · '+empty.length+' vacías'
  }catch(error){
    body.innerHTML='<div class="sessions-overview-empty">Error: '+String(error)+'</div>'
  }
}
