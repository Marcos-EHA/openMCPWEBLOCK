/* Shared presentation controls. Never dispatches tasks or changes agent lifecycle. */
(() => {
  'use strict';
  if (window.workspaceLayout) return;
  const key = 'openmcp-workspace-layout-v1';
  let saved = {};
  let storageAvailable = true;
  try { saved = JSON.parse(localStorage.getItem(key) || '{}'); } catch { storageAvailable = false; }
  if (!saved || typeof saved !== 'object' || Array.isArray(saved)) saved = {};
  let currentPreset = saved.__preset === 'work' ? 'work' : 'conversation';
  const entries = new Map();
  const groups = new Map();
  let canvasComponents = [];
  let reportStates = {};
  const el = (tag, text, className) => {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    if (className) node.className = className;
    return node;
  };
  const button = (text, action, label) => {
    const node = el('button', text);
    node.type = 'button';
    if (label) node.setAttribute('aria-label', label);
    node.addEventListener('click', action);
    return node;
  };
  const style = el('style');
  style.textContent = `
    .wl-toolbar{position:relative;display:flex;gap:8px;align-items:center;flex-wrap:wrap;padding:8px 16px;background:#111b2c;border-bottom:1px solid #30435c;font-size:12px}
    .wl-toolbar button,.wl-controls button,.wl-controls select,.wl-picker button{font:inherit;color:#dbe7f5;background:#20334d;border:1px solid #405978;border-radius:5px;padding:4px 8px;cursor:pointer}
    .wl-toolbar button:focus-visible,.wl-controls button:focus-visible,.wl-controls select:focus-visible{outline:2px solid #64d7ff;outline-offset:2px}
    .wl-toolbar [role=status]{color:#a9bdd4;font-size:11px}
    .wl-root{display:grid!important;grid-template-columns:repeat(12,minmax(0,1fr));gap:12px;padding:12px;overflow:auto!important;align-content:start;min-height:0;flex:1}
    .wl-through{display:contents!important}
    .wl-component{grid-column:span 6;min-width:0;min-height:150px;max-width:none!important;max-height:80vh;display:flex;flex-direction:column;border:1px solid #314761;border-radius:8px;background:#121e30;overflow:auto;resize:vertical;height:320px;flex:none!important}
    .wl-component[data-size=wide]{grid-column:span 12}
    .wl-component[data-size=compact]{grid-column:span 4}
    .wl-component[hidden]{display:none!important}
    .wl-controls{display:flex;align-items:center;gap:5px;flex-wrap:wrap;padding:6px 8px;border-bottom:1px solid #314761;background:#1a2b42;font-size:11px;flex-shrink:0}
    .wl-controls strong{margin-right:auto;font-size:12px}
    .wl-controls .wl-grip{cursor:grab}
    .wl-component>.wl-content{flex:1!important;min-height:0;overflow:auto;max-width:none!important;width:auto!important;margin:0!important;border:0!important}
    .wl-component>.panel{min-width:0!important;max-width:none!important;flex:1!important}
    .wl-help{padding:9px 12px;color:#c2d2e5;font-size:12px;line-height:1.5;border-bottom:1px solid #314761}
    .wl-help[hidden]{display:none}
    .wl-picker{width:min(700px,calc(100vw - 32px));max-height:85vh;margin:auto;padding:20px;background:#132137;color:#dfebf7;border:1px solid #496481;border-radius:12px;overflow:auto}
    .wl-picker::backdrop{background:#0009}
    .wl-picker h2{font-size:18px;margin-bottom:8px}
    .wl-picker p{line-height:1.5;margin:8px 0;color:#bacde1;font-size:13px}
    .wl-picker label{display:flex;gap:10px;align-items:flex-start;margin:12px 0;font-size:13px}
    .wl-picker small{display:block;color:#a9bdd4;line-height:1.4;margin-top:4px}
    .wl-guide{padding:14px;font-size:13px;line-height:1.6;color:#c5d5e8}
    .wl-guide h3{font-size:14px;color:#e7f1ff;margin:10px 0 5px}
    .wl-guide p{margin:6px 0}
    .wl-report-mode .wl-component:not([hidden]){cursor:crosshair}
    .wl-report-hover-target{outline:2px solid #ffd166!important;outline-offset:2px;box-shadow:0 0 0 4px #e2b44e44!important;cursor:crosshair!important}
    .wl-report-toggle[aria-pressed=true]{background:#473b1a!important;border-color:#e2b44e!important;color:#ffe0a0!important}
    .wl-component[data-report-status=review]{border-color:#e2b44e;box-shadow:inset 4px 0 #e2b44e}
    .wl-component[data-report-status=active]{border-color:#ef6b6b;box-shadow:inset 4px 0 #ef6b6b}
    .wl-component[data-report-status=resolved]{border-color:#58b88a;box-shadow:inset 4px 0 #58b88a}
    .wl-report-state-badge{display:inline-block;margin-left:6px;padding:2px 6px;border-radius:10px;font-size:10px;font-weight:600;white-space:nowrap}
    .wl-report-state-badge[data-report-status=review]{background:#473b1a;color:#ffe0a0}
    .wl-report-state-badge[data-report-status=active]{background:#4b2228;color:#ffc2c2}
    .wl-report-state-badge[data-report-status=resolved]{background:#183b32;color:#b9f1d7}
    .canvas-section[data-report-status=review]{border-left:3px solid #e2b44e;padding-left:9px}
    .canvas-section[data-report-status=active]{border-left:3px solid #ef6b6b;padding-left:9px}
    .canvas-section[data-report-status=resolved]{border-left:3px solid #58b88a;padding-left:9px}
    .canvas-section>.workspace-report-state-badge{margin:0 0 6px}
    [data-project-document-view][data-report-status=review]{border-color:#e2b44e;color:#ffe0a0}
    [data-project-document-view][data-report-status=active]{border-color:#ef6b6b;color:#ffc2c2}
    [data-project-document-view][data-report-status=resolved]{border-color:#58b88a;color:#b9f1d7}
    .panel[data-report-status=review]{border-left:3px solid #e2b44e}
    .panel[data-report-status=active]{border-left:3px solid #ef6b6b}
    .panel[data-report-status=resolved]{border-left:3px solid #58b88a}
    .wl-report-dialog{width:min(560px,calc(100vw - 32px));margin:auto;padding:18px;background:#132137;color:#dfebf7;border:1px solid #705c43;border-radius:12px}
    .wl-report-dialog::backdrop{background:#0009}
    .wl-report-dialog h2{margin:0 0 8px;font-size:17px}
    .wl-report-dialog p{color:#bacde1;font-size:12px;line-height:1.45}
    .wl-report-dialog label{display:block;margin:12px 0 6px;font-size:12px}
    .wl-report-dialog select{box-sizing:border-box;width:100%;padding:8px;border:1px solid #405978;border-radius:6px;background:#0b1321;color:#e4ebf7;font:inherit}
    .wl-report-dialog textarea{box-sizing:border-box;width:100%;min-height:120px;padding:9px;border:1px solid #405978;border-radius:6px;background:#0b1321;color:#e4ebf7;font:inherit;resize:vertical}
    .wl-report-actions{display:flex;justify-content:flex-end;gap:8px;margin-top:12px}
    .wl-report-actions button,.wl-report-dialog button{font:inherit;color:#dbe7f5;background:#20334d;border:1px solid #405978;border-radius:5px;padding:6px 10px;cursor:pointer}
    .wl-report-status{min-height:16px;color:#a9bdd4;font-size:11px}
    .wl-notifications{position:fixed;top:16px;right:16px;z-index:10020;display:grid;gap:8px;width:min(380px,calc(100vw - 32px));pointer-events:none}
    .wl-notification{pointer-events:auto;padding:10px 12px;border:1px solid #8b6834;border-left:4px solid #e2b44e;border-radius:8px;background:#211e1b;color:#f4e8d1;box-shadow:0 12px 30px #0008;font-size:12px}
    .wl-notification strong{display:block;margin-bottom:4px;color:#ffe0a0}
    .wl-notification p{margin:0;white-space:pre-wrap;overflow-wrap:anywhere;line-height:1.4}
    .wl-notification button{margin-top:7px;padding:4px 7px;border:1px solid #705b36;border-radius:5px;background:#302719;color:#ffe0a0;cursor:pointer;font:inherit}
    .wl-notification-close{float:right;margin:-4px -4px 0 8px!important;border:0!important;background:transparent!important;color:#c7b99f!important;font-size:17px!important}
    .wl-focus-flash{outline:2px solid #64d7ff!important;box-shadow:0 0 0 5px #64d7ff33!important;transition:box-shadow .25s ease,outline .25s ease}
    .wl-toolbar select.wl-preset-select{font:inherit;color:#dbe7f5;background:#20334d;border:1px solid #405978;border-radius:5px;padding:4px 8px;cursor:pointer}
    #header{flex-wrap:wrap;gap:8px}#inputbar{flex-wrap:wrap}#inputbar #prompt{min-width:180px}
    @media(max-width:760px){.wl-component,.wl-component[data-size=compact]{grid-column:span 12}.wl-root{padding:8px;gap:8px}.wl-toolbar{padding:8px}}
  `;
  document.head.appendChild(style);
  const toolbar = el('nav', undefined, 'wl-toolbar');
  toolbar.setAttribute('aria-label', 'Organización del Workspace');
  const status = el('span');
  status.setAttribute('role', 'status');
  function persist() {
    try { localStorage.setItem(key, JSON.stringify(saved)); storageAvailable = true; }
    catch { storageAvailable = false; }
    status.textContent = storageAvailable ? 'Distribución guardada en este navegador.' : 'Distribución temporal: no se pudo guardar en este navegador.';
  }
  function remember(entry) {
    saved[entry.id] = { hidden: entry.wrapper.hidden, size: entry.wrapper.dataset.size, order: Number(entry.wrapper.style.order) || 0, height: entry.wrapper.style.height || '' };
    persist();
  }
  window.openmcpWorkspaceRevealComponent = id => {
    const entry = entries.get(id);
    if (!entry || saved[id]?.hidden === true) return false;
    if (entry.wrapper.hidden) {
      entry.wrapper.hidden = false;
      remember(entry);
    }
    return true;
  };
  function move(entry, delta) {
    const siblings = [...entries.values()].filter(item => item.group === entry.group && item.wrapper.isConnected && !item.wrapper.hidden)
      .sort((a,b) => Number(a.wrapper.style.order)-Number(b.wrapper.style.order));
    const index = siblings.indexOf(entry);
    const other = siblings[index + delta];
    if (!other) return;
    [siblings[index], siblings[index+delta]] = [other,entry];
    siblings.forEach((item,i) => { item.wrapper.style.order = String(i); saved[item.id] = {...saved[item.id], order:i}; });
    persist();
    status.textContent = entry.title + ' movido. La actividad continúa.';
  }
  function apply(entry, state) {
    const value = state && typeof state === 'object' ? state : {};
    entry.wrapper.hidden = typeof value.hidden === 'boolean' ? value.hidden : currentPreset === 'conversation' ? !(entry.id.endsWith('-conversation') || /(^|-)p-sentinel$/.test(entry.id)) : entry.id.endsWith('-guide');
    entry.wrapper.dataset.size = ['wide','compact','normal'].includes(value.size) ? value.size : entry.defaultSize;
    entry.size.value = entry.wrapper.dataset.size;
    entry.wrapper.style.order = String(Number.isFinite(value.order) ? value.order : entry.defaultOrder);
    entry.wrapper.style.height = typeof value.height === 'string' && /^\d+(\.\d+)?px$/.test(value.height) ? value.height : '';
  }
  function setOrchestratorLogs(panel, open) {
    panel.dataset.orchestratorLogsOpen = String(open);
    const trigger = panel.querySelector('[data-orchestrator-log-toggle]');
    if (trigger) {
      trigger.setAttribute('aria-expanded', String(open));
      trigger.textContent = open ? 'Cerrar logs' : 'Logs';
    }
    const layoutTrigger = panel.closest('.wl-component')?.querySelector('.wl-orchestrator-logs');
    if (layoutTrigger) {
      layoutTrigger.setAttribute('aria-pressed', String(open));
      layoutTrigger.classList.toggle('active', open);
    }
  }
  function componentIdsForNode(node) {
    if (!node?.id) return [];
    return canvasComponents
      .filter(component => component.target === node.id || component.alternateTargets?.includes(node.id))
      .map(component => component.id);
  }
  function statusForComponentIds(ids) {
    const statuses = ids.map(id => reportStates[id]).filter(Boolean);
    if (statuses.includes('active')) return 'active';
    if (statuses.includes('review')) return 'review';
    if (statuses.includes('resolved')) return 'resolved';
    return '';
  }
  function setReportBadge(node, status, className) {
    let badge = node.querySelector(':scope > .workspace-report-state-badge');
    if (!status) {
      node.removeAttribute('data-report-status');
      badge?.remove();
      return;
    }
    node.dataset.reportStatus = status;
    if (!badge) {
      badge = el('small', undefined, 'workspace-report-state-badge');
      node.prepend(badge);
    }
    badge.dataset.reportStatus = status;
    badge.textContent = status === 'active' ? 'Incidencia activa'
      : status === 'review' ? 'Por revisar' : 'Resuelto';
    if (className) badge.className = 'workspace-report-state-badge ' + className;
  }
  function applyReportStates() {
    for (const entry of entries.values()) {
      const badge = entry.reportStateBadge;
      const status = statusForComponentIds(componentIdsForNode(entry.node));
      badge.hidden = !status;
      badge.textContent = status === 'active' ? 'Incidencia activa'
        : status === 'review' ? 'Por revisar' : status === 'resolved' ? 'Resuelto' : '';
      badge.dataset.reportStatus = status;
      entry.wrapper.dataset.reportStatus = status;
      if (!status) delete entry.wrapper.dataset.reportStatus;
    }
    for (const section of document.querySelectorAll('.canvas-section')) {
      setReportBadge(section, statusForComponentIds(componentIdsForNode(section)), 'canvas-report-state-badge');
    }
    for (const component of canvasComponents) {
      for (const target of [component.target,...(component.alternateTargets||[])]) {
        const node=document.getElementById(target);
        if(!node||node.classList.contains('canvas-section'))continue;
        const status=statusForComponentIds([component.id]);
        if(status)node.dataset.reportStatus=status;
        else delete node.dataset.reportStatus;
      }
    }
    for (const tab of document.querySelectorAll('[data-project-document-view]')) {
      const componentId = 'project-' + tab.dataset.projectDocumentView;
      const status = statusForComponentIds([componentId]);
      tab.dataset.reportStatus = status;
      if (!status) delete tab.dataset.reportStatus;
    }
  }
  function setCanvasComponents(components) {
    if (!Array.isArray(components)) return;
    canvasComponents = components.filter(component =>
      component && typeof component.id === 'string' && typeof component.target === 'string');
    componentSelect.replaceChildren(automaticComponent);
    for (const component of canvasComponents) {
      const option=el('option',component.title);
      option.value=component.id;
      componentSelect.appendChild(option);
    }
    applyReportStates();
  }
  function setReportStates(states) {
    reportStates = states && typeof states === 'object' && !Array.isArray(states) ? states : {};
    applyReportStates();
  }
  function register(node, id, title, description, group, defaultSize = 'normal') {
    if (!node || entries.has(id)) return;
    const wrapper = el('section', undefined, 'wl-component');
    wrapper.setAttribute('aria-label', title);
    const controls = el('div', undefined, 'wl-controls');
    controls.appendChild(el('strong', title));
    const reportStateBadge = el('small', undefined, 'wl-report-state-badge');
    reportStateBadge.hidden = true;
    const help = el('div', description, 'wl-help');
    help.hidden = true;
    const explain = button('¿Qué hace?', () => { help.hidden = !help.hidden; explain.setAttribute('aria-expanded', String(!help.hidden)); });
    explain.setAttribute('aria-expanded','false');
    const size = el('select');
    size.setAttribute('aria-label', 'Ancho de ' + title);
    for (const [value,label] of [['compact','Compacto'],['normal','Medio'],['wide','Amplio']]) {
      const option = el('option',label); option.value=value; size.appendChild(option);
    }
    const entry = { id,title,description,node,wrapper,size,group,defaultSize,defaultOrder: entries.size,reportStateBadge };
    const grip = el('span','⠿','wl-grip');
    grip.draggable = true;
    grip.tabIndex = 0;
    grip.setAttribute('aria-label','Arrastrar '+title+'; también puedes usar las flechas');
    grip.title='Arrastrar para cambiar de posición en esta vista';
    grip.addEventListener('dragstart',event=>{event.dataTransfer.setData('application/x-workspace-component',id);event.dataTransfer.effectAllowed='move';});
    controls.prepend(grip);
    wrapper.addEventListener('dragover',event=>{if([...event.dataTransfer.types].includes('application/x-workspace-component')) event.preventDefault();});
    wrapper.addEventListener('drop',event=>{
      const source=entries.get(event.dataTransfer.getData('application/x-workspace-component'));
      if(!source||source===entry||source.group!==entry.group) return;
      event.preventDefault();event.stopPropagation();
      const items=[...entries.values()].filter(item=>item.group===group&&item.wrapper.isConnected).sort((a,b)=>Number(a.wrapper.style.order)-Number(b.wrapper.style.order));
      items.splice(items.indexOf(source),1);items.splice(items.indexOf(entry),0,source);
      items.forEach((item,index)=>{item.wrapper.style.order=String(index);saved[item.id]={...saved[item.id],order:index};});
      persist();
    });
    size.addEventListener('change', () => { wrapper.dataset.size=size.value; remember(entry); });
    controls.append(explain,reportStateBadge,button('←',()=>move(entry,-1),'Mover antes: '+title),button('→',()=>move(entry,1),'Mover después: '+title),size);
    if (node.matches('[data-orchestrator-panel]')) {
      const logs = button('Logs', () => {
        const open = node.dataset.orchestratorLogsOpen !== 'true';
        setOrchestratorLogs(node, open);
        logs.setAttribute('aria-pressed', String(open));
        logs.setAttribute('aria-label', open ? 'Volver a la conversación del orquestador' : 'Mostrar logs del orquestador');
        logs.classList.toggle('active', open);
      }, 'Mostrar logs del orquestador');
      logs.className = 'wl-orchestrator-logs';
      logs.setAttribute('aria-pressed','false');
      logs.setAttribute('aria-controls',node.id+'-launch-logs');
      const count = el('span');
      count.dataset.orchestratorLaunchCount = '';
      logs.appendChild(count);
      controls.appendChild(logs);
    }
    controls.appendChild(button('Ocultar',()=>{wrapper.hidden=true;remember(entry);},'Ocultar '+title+' sin detener su actividad'));
    node.before(wrapper);
    node.classList.add('wl-content');
    wrapper.append(controls,help,node);
    entries.set(id,entry);
    apply(entry,saved[id]);
    wrapper.addEventListener('pointerup',()=>{ if(wrapper.style.height) remember(entry); });
    wrapper.addEventListener('pointercancel',()=>{ if(wrapper.style.height) remember(entry); });
  }
  function arrangeRoot(root, group) {
    if (!root) return;
    root.classList.add('wl-root');
    groups.set(group,root);
  }
  const guideText = [
    ['Empieza por una conversación','Selecciona un destino en la barra inferior. Puedes dirigirte al pool web, a una instancia preparada o a una IDE conectada. Escribe y envía una petición; observa su respuesta en Conversación.'],
    ['Qué significa cada destino','Pool web utiliza la coordinación configurada o un envío directo. Un Relay o una Master seleccionados reciben la petición directamente. Colaboración IDE envía la misma tarea a las IDEs seleccionadas; no implica por sí sola una síntesis automática.'],
    ['Organiza tu espacio','Arrastra desde el asa o usa las flechas para cambiar el orden dentro de la vista, el selector para ajustar el ancho y el borde inferior para cambiar la altura. Ocultar conserva la actividad; Componentes permite recuperar apartados. La distribución se guarda en este navegador.'],
    ['Sistema y Sentinel','El sistema informa de conexiones, asignaciones y resultados. Sentinel ofrece supervisión técnica y, cuando está autorizado, sugerencias con Gemini. Una sugerencia no confirma que se haya ejecutado una reparación.'],
    ['Tareas y pendientes','Tareas IDE muestra asignaciones y entregas recientes del proceso. El gestor de pendientes persistentes aún está por implementar: esta vista no garantiza conservar objetivos al reiniciar.'],
    ['Cómo se relacionan los componentes','La petición sale del destino elegido hacia una IDE, Master o pool web. Los eventos actualizan participantes, conversación y actividad. El lienzo muestra los aportes que recibe del sistema de colaboración; la integración de todas las rutas sigue en revisión.'],
    ['Estado de esta versión','La guía describe el funcionamiento revisado en código. Continúa pendiente validar el recorrido completo con instancias reales y corregir indicadores heredados del curador. La referencia de desarrollo es docs/WORKSPACE.md.']
  ];
  const componentSpecs = new Map();
  function buildReportsToolbarElement() {
    const bar = el('div', undefined, 'workspace-reports-toolbar');
    bar.dataset.workspaceReportsToolbar = 'true';
    const brushBtn = button('🖌 Señalar con pincel', () => activateReportMode(true), 'Activar el pincel para señalar un elemento o sección del Workspace');
    brushBtn.className = 'workspace-report-brush-btn';
    brushBtn.dataset.activateReportBrush = 'true';
    const filterLabel = el('label', 'Estado ', 'workspace-reports-filter-label');
    const filterSelect = el('select');
    filterSelect.dataset.userReportsFilter = 'true';
    filterSelect.setAttribute('aria-label', 'Filtrar reportes por estado');
    for (const [val, txt] of [['all', 'Todos'], ['review', 'Por revisar'], ['active', 'Activos'], ['resolved', 'Resueltos']]) {
      const opt = el('option', txt);
      opt.value = val;
      filterSelect.appendChild(opt);
    }
    filterSelect.addEventListener('change', () => {
      if (typeof window.setWorkspaceReportsFilter === 'function') window.setWorkspaceReportsFilter(filterSelect.value);
    });
    filterLabel.appendChild(filterSelect);
    const refreshBtn = button('↻ Actualizar', () => {
      if (typeof window.loadWorkspaceReports === 'function') window.loadWorkspaceReports();
    }, 'Actualizar lista de reportes del Workspace');
    refreshBtn.className = 'workspace-reports-refresh-btn';
    bar.append(brushBtn, filterLabel, refreshBtn);
    return bar;
  }
  function hydrateReportsSection(section, isClassic) {
    if (!section || section.dataset.wlHydrated === 'true') return section;
    section.dataset.wlHydrated = 'true';
    const listId = isClassic ? 'classic-user-reports-list' : 'user-reports-list';
    const statusId = isClassic ? 'classic-user-reports-status' : 'user-reports-status';
    let listNode = section.querySelector('#' + listId) || section.querySelector('[data-user-reports-list]');
    let statusNode = section.querySelector('#' + statusId) || section.querySelector('[data-user-reports-status]');
    if (!section.querySelector('[data-workspace-reports-toolbar]')) {
      const bar = buildReportsToolbarElement();
      if (listNode) listNode.before(bar);
      else section.appendChild(bar);
    }
    if (!listNode) {
      listNode = el('div');
      listNode.id = listId;
      const empty = el('span', 'Aún no hay reportes de componentes.', 'empty-hint');
      listNode.appendChild(empty);
      section.appendChild(listNode);
    }
    listNode.dataset.userReportsList = 'true';
    if (!statusNode) {
      statusNode = el('div', undefined, 'project-docs-note');
      statusNode.id = statusId;
      statusNode.setAttribute('role', 'status');
      section.appendChild(statusNode);
    }
    statusNode.dataset.userReportsStatus = 'true';
    return section;
  }
  function buildLogsSectionContent(container, isClassic) {
    if (!container || container.dataset.wlHydrated === 'true') return container;
    container.dataset.wlHydrated = 'true';
    const bar = el('div', undefined, 'workspace-logs-toolbar');
    bar.dataset.workspaceLogsToolbar = 'true';
    const sourceLabel = el('label', 'Fuente ', 'workspace-logs-filter-label');
    const sourceSelect = el('select');
    sourceSelect.dataset.workspaceLogsSource = 'true';
    sourceSelect.setAttribute('aria-label', 'Filtrar logs por fuente');
    for (const [val, txt] of [
      ['all', 'Todas las fuentes'],
      ['mcp', 'MCP / Herramientas'],
      ['webui', 'WebUI / Coordinación'],
      ['relay', 'Web Relay / Extensión'],
      ['orchestrator', 'Orquestador / Pool'],
      ['antigravity', 'Local / Antigravity'],
      ['sentinel', 'Sentinel']
    ]) {
      const opt = el('option', txt); opt.value = val; sourceSelect.appendChild(opt);
    }
    sourceSelect.addEventListener('change', () => {
      if (typeof window.setWorkspaceLogsSourceFilter === 'function') window.setWorkspaceLogsSourceFilter(sourceSelect.value);
    });
    sourceLabel.appendChild(sourceSelect);
    const sevLabel = el('label', 'Nivel ', 'workspace-logs-filter-label');
    const sevSelect = el('select');
    sevSelect.dataset.workspaceLogsSeverity = 'true';
    sevSelect.setAttribute('aria-label', 'Filtrar logs por nivel');
    for (const [val, txt] of [
      ['all', 'Todos los niveles'],
      ['errors', 'Errores y alertas'],
      ['error', 'Solo errores'],
      ['warn', 'Advertencias'],
      ['info', 'Info / Operaciones']
    ]) {
      const opt = el('option', txt); opt.value = val; sevSelect.appendChild(opt);
    }
    sevSelect.addEventListener('change', () => {
      if (typeof window.setWorkspaceLogsSeverityFilter === 'function') window.setWorkspaceLogsSeverityFilter(sevSelect.value);
    });
    sevLabel.appendChild(sevSelect);
    const entLabel = el('label', 'Entidad ', 'workspace-logs-filter-label');
    const entSelect = el('select');
    entSelect.dataset.workspaceLogsEntity = 'true';
    entSelect.setAttribute('aria-label', 'Filtrar logs por entidad vinculada');
    const allEnt = el('option', 'Todas las entidades');
    allEnt.value = 'all';
    entSelect.appendChild(allEnt);
    entSelect.addEventListener('change', () => {
      if (typeof window.setWorkspaceLogsEntityFilter === 'function') window.setWorkspaceLogsEntityFilter(entSelect.value);
    });
    entLabel.appendChild(entSelect);
    const searchInput = el('input');
    searchInput.type = 'search';
    searchInput.dataset.workspaceLogsSearch = 'true';
    searchInput.setAttribute('aria-label', 'Buscar en logs del Workspace');
    searchInput.placeholder = 'Buscar mensaje, instancia, herramienta o ID…';
    searchInput.addEventListener('input', () => {
      if (typeof window.setWorkspaceLogsSearchFilter === 'function') window.setWorkspaceLogsSearchFilter(searchInput.value);
    });
    const refreshBtn = button('↻ Actualizar', () => {
      if (typeof window.loadWorkspaceUnifiedLogs === 'function') window.loadWorkspaceUnifiedLogs(true);
    }, 'Actualizar logs del Workspace');
    refreshBtn.className = 'workspace-logs-refresh-btn';
    bar.append(sourceLabel, sevLabel, entLabel, searchInput, refreshBtn);
    const note = el('div', 'Cada registro está vinculado inteligentemente a su fuente o entidad (instancia local, worker Web Relay, sesión Master, ejecución de herramienta o componente) y permite despachar su atención a cualquier instancia.', 'project-docs-note');
    const statusNode = el('div', undefined, 'project-docs-note');
    statusNode.id = isClassic ? 'classic-workspace-logs-status' : 'workspace-logs-status';
    statusNode.dataset.workspaceLogsStatus = 'true';
    statusNode.setAttribute('role', 'status');
    const listNode = el('div', undefined, 'workspace-logs-list');
    listNode.id = isClassic ? 'classic-workspace-logs-list' : 'workspace-logs-list';
    listNode.dataset.workspaceLogsList = 'true';
    listNode.appendChild(el('span', 'Cargando registros del Workspace…', 'empty-hint'));
    container.append(bar, note, statusNode, listNode);
    return container;
  }
  function registerComponentSpec(spec) {
    if (!spec || !spec.id) return;
    componentSpecs.set(spec.id, spec);
    if (typeof spec.mount === 'function') spec.mount();
  }
  registerComponentSpec({
    id: 'workspace-reports',
    title: 'Reportes del Workspace',
    description: 'Informes creados con el modo Reportar y su estado de revisión o atención.',
    mount() {
      const canvasSec = document.getElementById('sec-user-reports');
      if (canvasSec) hydrateReportsSection(canvasSec, false);
      const classicInstances = document.getElementById('classic-instances');
      if (classicInstances && !document.getElementById('classic-user-reports')) {
        const panel = el('div', undefined, 'panel');
        panel.id = 'classic-user-reports';
        const header = el('div', undefined, 'panel-header');
        header.append(el('span', '🖌 Reportes del Workspace', 'panel-name'), el('span', 'ACTIVO', 'panel-status ok'));
        const body = el('div', undefined, 'panel-body');
        body.id = 'classic-b-user-reports';
        const note = el('div', 'Usa el pincel (🖌 Reportar) para señalar cualquier elemento o sección visual y registrar el reporte. Puedes atenderlo desde cualquier instancia.', 'project-docs-note');
        body.appendChild(note);
        hydrateReportsSection(body, true);
        panel.append(header, body);
        classicInstances.appendChild(panel);
      }
    }
  });
  registerComponentSpec({
    id: 'workspace-logs',
    title: 'Logs del Workspace',
    description: 'Registro inteligente de eventos, operaciones e incidencias vinculado a su fuente o entidad.',
    mount() {
      const canvasContent = document.getElementById('canvas-content');
      if (canvasContent && !document.getElementById('sec-workspace-logs')) {
        const sec = el('div', undefined, 'canvas-section');
        sec.id = 'sec-workspace-logs';
        sec.appendChild(el('h3', '📜 Logs del Workspace'));
        buildLogsSectionContent(sec, false);
        const reportsSec = document.getElementById('sec-user-reports');
        if (reportsSec && reportsSec.parentElement === canvasContent) reportsSec.after(sec);
        else canvasContent.appendChild(sec);
      } else if (document.getElementById('sec-workspace-logs')) {
        buildLogsSectionContent(document.getElementById('sec-workspace-logs'), false);
      }
      const classicInstances = document.getElementById('classic-instances');
      if (classicInstances && !document.getElementById('classic-workspace-logs')) {
        const panel = el('div', undefined, 'panel');
        panel.id = 'classic-workspace-logs';
        const header = el('div', undefined, 'panel-header');
        header.append(el('span', '📜 Logs del Workspace', 'panel-name'), el('span', 'VINCULADO', 'panel-status ok'));
        const body = el('div', undefined, 'panel-body');
        body.id = 'classic-b-workspace-logs';
        buildLogsSectionContent(body, true);
        panel.append(header, body);
        classicInstances.appendChild(panel);
      }
    }
  });
  const dual = !!document.getElementById('view-classic');
  const roots = dual ? [['classic',document.getElementById('view-classic')],['canvas',document.getElementById('view-canvas')]] : [['canvas',document.getElementById('main')]];
  for (const [group,root] of roots) {
    arrangeRoot(root,group);
    if (!root) continue;
    const shared = document.getElementById(dual ? group+'-shared' : 'shared');
    const instances = document.getElementById(dual ? group+'-instances' : 'instances');
    if (group === 'canvas') {
      for (const id of dual ? ['canvas-main','canvas-right'] : ['right-area']) document.getElementById(id)?.classList.add('wl-through');
      register(document.getElementById('canvas-panel'),'canvas-findings','Lienzo','Reúne hallazgos, solicitudes y problemas publicados mediante la colaboración. No representa automáticamente toda la conversación.',group);
    }
    register(shared,group+'-conversation','Conversación','Muestra mensajes y resultados recibidos. El destino de tus próximas peticiones se elige en la barra de envío.',group,'wide');
    if (instances) {
      instances.classList.add('wl-through');
      const scan = () => {
        for (const node of [...instances.children]) {
          if (!node.classList.contains('panel') || !node.id) continue;
          const name = node.querySelector('.panel-name')?.textContent || node.id;
          register(node,node.id,name,'Actividad de este participante. Ocultar este panel no cierra su instancia. Los controles originales de cerrar o reiniciar sí actúan sobre ella.',group);
        }
        for (const [id,entry] of entries) {
          if (entry.group===group && entry.node.classList.contains('panel') && !entry.wrapper.contains(entry.node)) {
            entry.wrapper.remove(); entries.delete(id);
          }
        }
      };
      scan();
      new MutationObserver(scan).observe(instances,{childList:true,subtree:true});
    }
    const guide = el('article',undefined,'wl-guide');
    for (const [title,text] of guideText) guide.append(el('h3',title),el('p',text));
    root.appendChild(guide);
    register(guide,group+'-guide','Guía del Workspace','Explica qué hace cada componente, cómo se relaciona con los demás y qué funciones siguen pendientes.',group,'wide');
    if (!saved[group+'-guide']) entries.get(group+'-guide').wrapper.hidden=true;
  }
  // CSS must preserve the existing view switcher's display:none behavior.
  style.textContent += '\n#view-classic[style*="display: none"],#view-canvas[style*="display: none"]{display:none!important}\n';
  if (dual && document.getElementById('view-canvas').style.display !== 'flex') document.getElementById('view-canvas').style.display='none';
  const auxiliary = el('div',undefined,'wl-root');
  auxiliary.style.flex='0 1 auto';
  auxiliary.style.maxHeight='35vh';
  const input = document.getElementById('inputbar');
  if (input) input.before(auxiliary);
  groups.set('shared',auxiliary);
  for (const [id,title,description] of [
    ['instance-roster','Instancias','Muestra Relays y Masters registrados y sus controles. Al abrir una Master, aparece automáticamente salvo que ocultes este componente.'],
    ['workspace-task-board','Tareas IDE','Asignaciones recientes a IDEs y sus respuestas. Se conservan en memoria del proceso; no son todavía pendientes persistentes.'],
    ['workspace-roster','Participantes IDE','Permite seleccionar IDEs conectadas como destino individual o de colaboración.']
  ]) {
    const node=document.getElementById(id);
    if (node && auxiliary.isConnected) { auxiliary.appendChild(node); register(node,id,title,description,'shared','wide'); }
  }
  const dialog=el('dialog',undefined,'wl-picker');
  const heading=el('h2','Componentes del Workspace');
  const list=el('div');
  dialog.append(heading,el('p','Muestra solo lo que necesitas. Ocultar no detiene tareas ni cierra instancias.'),list,button('Cerrar',()=>dialog.close()));
  document.body.appendChild(dialog);
  function activeGroup() { return dual && document.getElementById('view-canvas').style.display==='none' ? 'classic' : 'canvas'; }
  function picker() {
    list.replaceChildren();
    for(const entry of entries.values()) {
      if(entry.group!=='shared' && entry.group!==activeGroup()) continue;
      const label=el('label'); const check=el('input'); check.type='checkbox'; check.checked=!entry.wrapper.hidden;
      const copy=el('span',entry.title); copy.appendChild(el('small',entry.description));
      check.addEventListener('change',()=>{entry.wrapper.hidden=!check.checked;remember(entry);});
      label.append(check,copy);list.appendChild(label);
    }
    dialog.showModal();
  }
  const layoutPresets = new Map([
    ['conversation', {
      title: 'Conversación',
      show(entry, group) { return entry.id === group + '-conversation' || /(^|-)p-sentinel$/.test(entry.id); },
      size(entry) { return entry.id.endsWith('-conversation') ? 'wide' : null; }
    }],
    ['work', {
      title: 'Trabajo',
      show(entry) { return !entry.id.endsWith('-guide'); },
      size() { return null; }
    }],
    ['diagnostics', {
      title: 'Diagnóstico',
      show(entry, group) {
        return entry.id === group + '-conversation'
          || /(^|-)p-sentinel$/.test(entry.id)
          || /(^|-)user-reports$/.test(entry.id)
          || /(^|-)workspace-logs$/.test(entry.id)
          || /(^|-)findings$/.test(entry.id);
      },
      size(entry) {
        if (/(^|-)user-reports$/.test(entry.id) || /(^|-)workspace-logs$/.test(entry.id)) return 'wide';
        if (entry.id.endsWith('-conversation')) return 'wide';
        return null;
      }
    }],
    ['compact', {
      title: 'Compacto',
      show(entry) { return !entry.id.endsWith('-guide'); },
      size() { return 'compact'; }
    }]
  ]);
  function registerLayoutPreset(id, config) {
    if (!id || !config || typeof config.show !== 'function') return;
    layoutPresets.set(id, { title: id, size: () => null, ...config });
  }
  function preset(mode) {
    currentPreset = mode;
    saved.__preset = mode;
    const group = activeGroup();
    const config = layoutPresets.get(mode) || layoutPresets.get('conversation');
    for (const entry of entries.values()) {
      if (entry.group !== group && entry.group !== 'shared') continue;
      entry.wrapper.hidden = !config.show(entry, group, entries);
      const size = typeof config.size === 'function' ? config.size(entry, group, entries) : null;
      if (size) { entry.wrapper.dataset.size = size; entry.size.value = size; }
      remember(entry);
    }
  }
  const reportToggle = button('🖌 Reportar', () => {
    const enabled = reportToggle.getAttribute('aria-pressed') !== 'true';
    reportToggle.setAttribute('aria-pressed', String(enabled));
    document.body.classList.toggle('wl-report-mode', enabled);
    status.textContent = enabled
      ? 'Pasa el puntero sobre cualquier elemento para señalarlo y haz clic para reportarlo. Pulsa Escape para salir.'
      : 'Modo de reporte desactivado.';
  }, 'Activar el modo para reportar un componente del Workspace');
  reportToggle.className = 'wl-report-toggle';
  reportToggle.setAttribute('aria-pressed', 'false');
  function activateReportMode(enabled) {
    const next = typeof enabled === 'boolean' ? enabled : reportToggle.getAttribute('aria-pressed') !== 'true';
    reportToggle.setAttribute('aria-pressed', String(next));
    document.body.classList.toggle('wl-report-mode', next);
    status.textContent = next
      ? 'Pasa el puntero sobre cualquier elemento para señalarlo y haz clic para reportarlo. Pulsa Escape para salir.'
      : 'Modo de reporte desactivado.';
    return next;
  }
  const layoutPresetSelect = el('select');
  layoutPresetSelect.className = 'wl-preset-select';
  layoutPresetSelect.setAttribute('aria-label', 'Modo de interfaz del Workspace');
  function refreshLayoutPresetSelect() {
    const previous = layoutPresetSelect.value || currentPreset;
    layoutPresetSelect.replaceChildren();
    for (const [id, config] of layoutPresets) {
      const opt = el('option', config.title || id);
      opt.value = id;
      layoutPresetSelect.appendChild(opt);
    }
    layoutPresetSelect.value = layoutPresets.has(previous) ? previous : 'conversation';
  }
  refreshLayoutPresetSelect();
  layoutPresetSelect.addEventListener('change', () => preset(layoutPresetSelect.value));
  toolbar.append(button('Componentes',picker),button('Conversación',()=>preset('conversation')),button('Trabajo',()=>preset('work')),button('Diagnóstico',()=>preset('diagnostics')),button('Cómo funciona',()=>{
    const entry=entries.get(activeGroup()+'-guide');
    if(entry){entry.wrapper.hidden=false;remember(entry);entry.wrapper.scrollIntoView({block:'nearest'});}
  }),button('Restaurar distribución',()=>{
    saved={};
    currentPreset='conversation';
    for(const entry of entries.values()) {apply(entry,{});if(entry.id.endsWith('-guide')) entry.wrapper.hidden=true;}
    persist();
  }),layoutPresetSelect,reportToggle,status);
  document.getElementById('header')?.after(toolbar);
  status.textContent=storageAvailable?'Elige un destino y escribe. En Componentes puedes mostrar los demás apartados.':'La distribución no se está guardando.';
  const reportDialog=el('dialog',undefined,'wl-report-dialog');
  reportDialog.setAttribute('aria-labelledby','wl-report-title');
  const reportForm=el('form');
  reportForm.method='dialog';
  const reportHeading=el('h2','Reportar un elemento o componente');
  reportHeading.id='wl-report-title';
  const reportContext=el('p');
  const targetLabel=el('label','Qué quieres reportar');
  const targetScope=el('select');
  targetScope.setAttribute('aria-label','Alcance del reporte');
  const exactTargetOption=el('option','Elemento señalado');
  exactTargetOption.value='element';
  const componentTargetOption=el('option','Componente completo');
  componentTargetOption.value='component';
  targetScope.append(exactTargetOption,componentTargetOption);
  targetLabel.appendChild(targetScope);
  const componentLabel=el('label','Componente del Workspace (opcional)');
  const componentSelect=el('select');
  componentSelect.id='wl-report-component';
  componentSelect.setAttribute('aria-label','Componente del Workspace');
  const automaticComponent=el('option','Usar el componente señalado');
  automaticComponent.value='';
  componentSelect.appendChild(automaticComponent);
  componentLabel.appendChild(componentSelect);
  const reportLabel=el('label','Describe qué observas');
  const reportInput=el('textarea');
  reportInput.maxLength=2000;
  reportInput.required=true;
  reportInput.setAttribute('aria-label','Descripción del problema observado');
  reportInput.placeholder='Describe el comportamiento observado. No pegues información sensible si no quieres guardarla en el Lienzo.';
  const reportStatus=el('div',undefined,'wl-report-status');
  reportStatus.setAttribute('role','status');
  const reportActions=el('div',undefined,'wl-report-actions');
  const cancelReport=button('Cancelar',()=>reportDialog.close());
  const prepareReport=el('button','Guardar informe en el Lienzo');
  prepareReport.type='submit';
  reportActions.append(cancelReport,prepareReport);
  reportForm.append(reportHeading,reportContext,targetLabel,componentLabel,reportLabel,reportInput,reportStatus,reportActions);
  reportDialog.appendChild(reportForm);
  document.body.appendChild(reportDialog);
  let selectedReportTarget=null;
  let hoveredReportTarget=null;
  function resolveReportTarget(target){
    if(!(target instanceof Element)||target.closest('.wl-toolbar,.wl-picker,.wl-report-dialog,.wl-notifications,.wl-controls'))return null;
    const wrapper=target.closest('.wl-component');
    if(!wrapper||wrapper.hidden)return null;
    const entry=[...entries.values()].find(item=>item.wrapper===wrapper);
    if(!entry)return null;
    const semantic=target.closest('.canvas-section,.workspace-log-item,[data-workspace-report-id],.project-blocker-card,.orchestrator-launch-log-item,.orchestrator-run,.workspace-instance,.msg,.panel-header,.panel-body,[role="alert"],[role="status"],button,input,select,textarea,summary,h1,h2,h3,label');
    const node=target===entry.node?entry.node:semantic&&entry.node.contains(semantic)?semantic:target;
    return {entry,node,componentId:reportComponentId(node,entry)};
  }
  function reportComponentId(node, entry) {
    const projectTab=node.closest('[data-project-document-view]');
    if(projectTab){
      const id='project-'+projectTab.dataset.projectDocumentView;
      if(canvasComponents.some(component=>component.id===id))return id;
    }
    const candidates=[node.closest('.canvas-section'),node.closest('.wl-component')?.querySelector('.wl-content'),entry.node];
    for(const candidate of candidates){
      const id=componentIdsForNode(candidate)[0];
      if(id)return id;
    }
    return undefined;
  }
  function setHoveredReportTarget(next){
    if(hoveredReportTarget?.node===next?.node)return;
    hoveredReportTarget?.node.classList.remove('wl-report-hover-target');
    hoveredReportTarget=next;
    hoveredReportTarget?.node.classList.add('wl-report-hover-target');
  }
  function describeElement(node, entry){
    if(node===entry.node)return 'componente completo';
    const semantic=node.closest('.workspace-log-item,[data-workspace-report-id],.project-blocker-card,.orchestrator-launch-log-item,.orchestrator-run,.workspace-instance,.msg,.panel-header,.panel-body,[role="alert"],[role="status"],button,input,select,textarea,summary,h1,h2,h3,label');
    const target=semantic&&entry.node.contains(semantic)?semantic:node;
    if(target===entry.node)return 'componente completo';
    if(target.matches('.msg')){
      const role=[...target.classList].find(name=>name!=='msg')||'mensaje';
      const container=target.parentElement;
      const index=container?[...container.children].filter(child=>child.classList.contains('msg')).indexOf(target)+1:0;
      return `mensaje de Conversación (${role}${index>0?`, elemento ${index}`:''})`;
    }
    if(target.matches('.workspace-log-item'))return 'entrada de logs del Workspace';
    if(target.matches('[data-workspace-report-id]'))return 'reporte del Workspace';
    if(target.matches('.project-blocker-card'))return 'bloqueante del proyecto';
    if(target.matches('.orchestrator-launch-log-item'))return 'entrada de logs del orquestador';
    if(target.matches('.orchestrator-run'))return 'ejecución del orquestador';
    if(target.matches('.workspace-instance'))return 'elemento del inventario de instancias';
    if(target.matches('.canvas-section'))return 'sección «'+(target.querySelector('h3')?.textContent||target.id)+'»';
    const accessible=target.getAttribute('aria-label')||target.getAttribute('title');
    if(accessible)return `${target.tagName.toLowerCase()} «${accessible.slice(0,100)}»`;
    const classes=[...target.classList].filter(name=>/^[a-zA-Z_-][a-zA-Z0-9_-]{0,39}$/.test(name)).slice(0,3);
    const suffix=classes.length?'.'+classes.join('.'):'';
    return `${target.tagName.toLowerCase()}${suffix}`;
  }
  function reportTargetLabel(){
    const explicitComponent=canvasComponents.find(component=>component.id===componentSelect.value);
    if(explicitComponent)return `Componente «${explicitComponent.title}»`;
    if(!selectedReportTarget)return '';
    const component=canvasComponents.find(item=>item.id===selectedReportTarget.componentId);
    const targetIsSection=selectedReportTarget.node.matches('.canvas-section')||
      selectedReportTarget.node.matches('[data-project-document-view]');
    const componentTitle=targetIsSection&&component?.title
      ?component.title:selectedReportTarget.entry.title;
    const scope=targetScope.value;
    const label=scope==='component'
      ?`Componente «${componentTitle}»`
      :`Elemento «${describeElement(selectedReportTarget.node,selectedReportTarget.entry)}» dentro del componente «${componentTitle}»`;
    return label.length<=240?label:label.slice(0,237)+'...';
  }
  componentSelect.addEventListener('change',()=>{
    reportContext.textContent=componentSelect.value
      ?`Componente seleccionado: ${reportTargetLabel()}.`
      :selectedReportTarget
        ?`Seleccionado: ${reportTargetLabel()}.`
        :'Selecciona un componente; no necesitas señalarlo visualmente.';
  });
  targetScope.addEventListener('change',()=>{
    if(selectedReportTarget)reportContext.textContent=`Seleccionado: ${reportTargetLabel()}.`;
  });
  reportForm.addEventListener('submit',async event=>{
    event.preventDefault();
    if(!selectedReportTarget&&!componentSelect.value){
      reportStatus.textContent='Señala un elemento o elige un componente del Workspace.';
      return;
    }
    const detail=reportInput.value.trim();
    if(!detail){reportStatus.textContent='Escribe una descripción antes de guardar el informe.';return;}
    prepareReport.disabled=true;
    reportStatus.textContent='Guardando informe en el Lienzo…';
    try{
      const response=await fetch('/api/workspace/canvas/reports',{
        method:'POST',
        headers:{'Content-Type':'application/json'},
        body:JSON.stringify({
          target:reportTargetLabel(),
          description:detail,
          ...((componentSelect.value||selectedReportTarget?.componentId)
            ?{componentId:componentSelect.value||selectedReportTarget.componentId}:{}),
        }),
      });
      const result=await response.json();
      if(!response.ok)throw new Error(result.error||`HTTP ${response.status}`);
      if(!result.report||result.report.origin!=='workspace-report')throw new Error('El servidor no confirmó el registro del informe.');
      window.dispatchEvent(new CustomEvent('workspace-report-created',{detail:result.report}));
      reportDialog.close();
      reportToggle.setAttribute('aria-pressed','false');
      document.body.classList.remove('wl-report-mode');
      setHoveredReportTarget(null);
      reportInput.value='';
      targetScope.value='element';
      componentSelect.value='';
      selectedReportTarget=null;
      status.textContent='Informe guardado en la sección Reportes del Lienzo; quedó por revisar.';
      notify('Informe guardado en el Lienzo','El reporte quedó registrado para revisión; no se envió a ninguna instancia.');
    }catch(error){
      reportStatus.textContent='No se pudo guardar el informe: '+String(error);
    }finally{
      prepareReport.disabled=false;
    }
  });
  document.addEventListener('pointerover',event=>{
    if(!document.body.classList.contains('wl-report-mode'))return;
    setHoveredReportTarget(resolveReportTarget(event.target));
  },true);
  document.addEventListener('pointerout',event=>{
    if(!document.body.classList.contains('wl-report-mode'))return;
    if(!resolveReportTarget(event.relatedTarget))setHoveredReportTarget(null);
  },true);
  document.addEventListener('click',event=>{
    if(!document.body.classList.contains('wl-report-mode'))return;
    const target=resolveReportTarget(event.target);
    if(!target)return;
    event.preventDefault();
    event.stopPropagation();
    selectedReportTarget=target;
    componentSelect.value='';
    targetScope.value='element';
    reportContext.textContent=`Seleccionado: ${reportTargetLabel()}. Puedes ampliar el reporte al componente completo.`;
    reportStatus.textContent='No se copiará el texto ni el contenido del elemento al borrador.';
    setHoveredReportTarget(null);
    reportDialog.showModal();
    reportInput.focus();
  },true);
  document.addEventListener('keydown',event=>{
    if(event.key!=='Escape'||!document.body.classList.contains('wl-report-mode'))return;
    setHoveredReportTarget(null);
    reportToggle.setAttribute('aria-pressed','false');
    document.body.classList.remove('wl-report-mode');
    status.textContent='Modo de reporte desactivado.';
  },true);
  const notifications=el('div',undefined,'wl-notifications');
  notifications.setAttribute('aria-live','polite');
  notifications.setAttribute('aria-relevant','additions');
  document.body.appendChild(notifications);
  function notify(title,message,actionLabel,onAction){
    const card=el('section',undefined,'wl-notification');
    const close=button('×',()=>card.remove(),'Cerrar notificación');
    close.className='wl-notification-close';
    card.append(close,el('strong',title),el('p',message));
    if(actionLabel&&typeof onAction==='function'){
      const action=button(actionLabel,()=>{card.remove();onAction();});
      card.appendChild(action);
    }
    notifications.appendChild(card);
    window.setTimeout(()=>card.remove(),12000);
  }
  function openOrchestratorLogs(){
    const group=activeGroup();
    const panel=[...document.querySelectorAll('[data-orchestrator-panel]')].find(candidate=>{
      const entry=[...entries.values()].find(item=>item.node===candidate&&item.group===group);
      return entry&&!entry.wrapper.hidden;
    });
    if(!panel)return false;
    const entry=[...entries.values()].find(item=>item.node===panel);
    if(entry&&!entry.wrapper.hidden)entry.wrapper.scrollIntoView({block:'nearest'});
    setOrchestratorLogs(panel,true);
    return true;
  }
  function focusComponent(targetOrId) {
    if (!targetOrId) return false;
    const keyStr = String(targetOrId).trim();
    if (!keyStr) return false;
    const group = activeGroup();
    const comp = canvasComponents.find(c => c.id === keyStr || c.target === keyStr || (Array.isArray(c.alternateTargets) && c.alternateTargets.includes(keyStr)));
    const candidateIds = new Set([keyStr]);
    if (comp) {
      if (comp.target) candidateIds.add(comp.target);
      if (Array.isArray(comp.alternateTargets)) for (const alt of comp.alternateTargets) candidateIds.add(alt);
    }
    if (keyStr.startsWith('project-')) {
      const tabName = keyStr.slice('project-'.length);
      const tabBtn = document.querySelector(`[data-project-document-view="${CSS.escape(tabName)}"]`);
      if (tabBtn) tabBtn.click();
    }
    let targetNode = null;
    for (const cid of candidateIds) {
      if (cid.startsWith('[') || cid.startsWith('.') || cid.startsWith('#')) {
        const matches = [...document.querySelectorAll(cid)];
        targetNode = matches.find(m => m.closest('#view-' + group)) || matches[0];
      } else {
        targetNode = document.getElementById(cid);
      }
      if (targetNode) break;
    }
    if (!targetNode) {
      const entryById = entries.get(keyStr) || entries.get(group + '-' + keyStr);
      if (entryById) targetNode = entryById.node;
    }
    if (!targetNode) return false;
    const section = targetNode.closest('.canvas-section');
    if (section && section.style.display === 'none') section.style.display = 'block';
    const wrapper = targetNode.closest('.wl-component');
    if (wrapper) {
      const entry = [...entries.values()].find(item => item.wrapper === wrapper);
      if (entry && entry.wrapper.hidden) {
        entry.wrapper.hidden = false;
        remember(entry);
      }
    }
    const flashNode = section || wrapper || targetNode;
    flashNode.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    flashNode.classList.add('wl-focus-flash');
    window.setTimeout(() => flashNode.classList.remove('wl-focus-flash'), 1800);
    return true;
  }
  window.workspaceLayout={
    openComponents:picker,
    preset,
    notify,
    openOrchestratorLogs,
    setOrchestratorLogs,
    setCanvasComponents,
    setReportStates,
    activateReportMode,
    focusComponent,
    registerComponentSpec,
    registerLayoutPreset:(id,cfg)=>{registerLayoutPreset(id,cfg);refreshLayoutPresetSelect();},
  };
})();
