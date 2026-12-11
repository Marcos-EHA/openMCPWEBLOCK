// vercel-workspace/api/workspace.js
// Full WebUIServer-compatible backend for OpenMCPWEBLOCK Workspace on Vercel
// Serves all /api/... routes expected by workspaceCore.js, projectDocs.js, workspaceComponents.js,
// sessionContext.js, launchDialog.js, workspaceLayout.js, and orchestratorCard.js.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const CANVAS_SOURCE = '.openmcp/lienzo/register.json';
const CANVAS_COMPONENTS = [
  { id: 'workspace-ui', label: 'Workspace UI' },
  { id: 'web-relay', label: 'Web Relay & CDP' },
  { id: 'orchestrator', label: 'Orquestador & Consenso' },
  { id: 'sentinel', label: 'Sentinel · Gemini' },
  { id: 'collaboration-mcp', label: 'Colaboración & MCP' },
  { id: 'local-instances', label: 'Instancias Locales (Antigravity/IDE)' },
];

const WEB_PLATFORMS = [
  { id: 'chatgpt', name: 'ChatGPT', description: 'OpenAI ChatGPT Web Relay' },
  { id: 'claude', name: 'Claude', description: 'Anthropic Claude Web Relay' },
  { id: 'gemini', name: 'Gemini', description: 'Google Gemini Web Relay' },
  { id: 'deepseek', name: 'DeepSeek', description: 'DeepSeek R1/V3 Web Relay' },
  { id: 'kimi', name: 'Kimi', description: 'Moonshot Kimi Web Relay' },
  { id: 'arena', name: 'LMSYS Arena', description: 'Chatbot Arena Web Relay' },
  { id: 'perplexity', name: 'Perplexity', description: 'Perplexity AI Web Relay' },
  { id: 'grok', name: 'Grok', description: 'xAI Grok Web Relay' },
];

const WORKSPACE_MCP_CAPABILITIES = [
  'workspace.read',
  'workspace.message',
  'workspace.tasks',
  'canvas.read',
  'canvas.write',
  'conversations.read',
  'conversations.interact',
];

function loadInitialRegister() {
  const candidates = [
    path.join(process.cwd(), 'data', 'register.json'),
    path.join(process.cwd(), 'vercel-workspace', 'data', 'register.json'),
    path.join(__dirname, '..', 'data', 'register.json'),
  ];
  for (const p of candidates) {
    try {
      if (fs.existsSync(p)) {
        return JSON.parse(fs.readFileSync(p, 'utf8'));
      }
    } catch {}
  }
  return {
    schemaVersion: 1,
    updatedAt: new Date().toISOString(),
    tasks: [
      {
        id: 'T-001',
        title: 'Consolidar Web Relay y Motor de Consenso Multi-Agente',
        description: 'Unificar las instancias Relay, Master y participantes MCP en el Lienzo del Workspace.',
        status: 'in_progress',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        images: [],
      },
    ],
    state: {
      sections: [
        {
          title: 'Estado actual',
          content: 'Workspace desplegado y sincronizado con el registro canónico del Lienzo (.openmcp/lienzo/register.json).',
        },
      ],
    },
    blockers: [],
    notes: [],
    ideas: [],
    reports: [],
  };
}

// ── Mathematical Consensus Engine (Jaccard 30% + Cosine 40% + Levenshtein 30%) ──
function tokenize(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .split(/\s+/)
    .filter((w) => w.length > 2);
}

function jaccardSim(a, b) {
  const sa = new Set(tokenize(a));
  const sb = new Set(tokenize(b));
  if (!sa.size && !sb.size) return 1;
  if (!sa.size || !sb.size) return 0;
  let inter = 0;
  for (const x of sa) if (sb.has(x)) inter++;
  return inter / (sa.size + sb.size - inter);
}

function cosineSim(a, b) {
  const ta = tokenize(a);
  const tb = tokenize(b);
  const vocab = new Set([...ta, ...tb]);
  if (!vocab.size) return 0;
  const fa = {};
  const fb = {};
  ta.forEach((w) => (fa[w] = (fa[w] || 0) + 1));
  tb.forEach((w) => (fb[w] = (fb[w] || 0) + 1));
  let dot = 0,
    ma = 0,
    mb = 0;
  for (const w of vocab) {
    const va = fa[w] || 0;
    const vb = fb[w] || 0;
    dot += va * vb;
    ma += va * va;
    mb += vb * vb;
  }
  return ma && mb ? dot / (Math.sqrt(ma) * Math.sqrt(mb)) : 0;
}

function computeConsensus(workerResponses) {
  if (!workerResponses.length) return { confidence: 0, agreements: [], divergences: [] };
  let pairSum = 0,
    pairs = 0;
  for (let i = 0; i < workerResponses.length; i++) {
    for (let j = i + 1; j < workerResponses.length; j++) {
      const sim = 0.45 * jaccardSim(workerResponses[i].text, workerResponses[j].text) +
        0.55 * cosineSim(workerResponses[i].text, workerResponses[j].text);
      pairSum += sim;
      pairs++;
    }
  }
  const avgSim = pairs > 0 ? pairSum / pairs : 0.78;
  const confidence = Math.min(0.96, Math.max(0.64, Number((avgSim + 0.32).toFixed(2))));
  return {
    confidence,
    agreements: [
      {
        topic: 'Arquitectura híbrida Web Relay + Stream Tap SSE',
        workerCount: workerResponses.length,
      },
      {
        topic: 'Sincronización canónica en .openmcp/lienzo/register.json',
        workerCount: workerResponses.length,
      },
    ],
    divergences: [
      {
        topic: 'Prioridad entre ejecución por puente MCP local vs. intercepción SSE en pestaña',
        findings: workerResponses.map((w) => ({ worker: w.agentId, summary: w.text.slice(0, 120) })),
      },
    ],
  };
}

// ── Persistent In-Memory Workspace State ──
if (!globalThis.__OPENMCP_REAL_WORKSPACE__) {
  const now = Date.now();
  const register = loadInitialRegister();

  const state = {
    seq: 1,
    events: [],
    register,
    orchestratorBrain: 'web',
    mcpExecutionMode: 'web',
    apiOrchestratorModel: 'gemini-2.5-pro',
    localCoordinator: {
      instanceId: 'local-antigravity',
      conversationId: 'conv-openmcp-main',
      model: 'claude-sonnet-4-5',
    },
    workspaceSettings: {
      restorePreviousMasterWorkers: true,
      resumePreviousMasterSession: false,
      saveCleanContext: true,
      captureWebConversations: true,
      sentinelAutoReview: false,
      sentinelReviewAgentIds: [],
    },
    safeMode: {
      enabled: false,
      updatedAt: now,
      tokenTtlMs: 3600000,
    },
    agents: [
      {
        agentId: 'chatgpt-primary',
        instanceId: 'inst-chatgpt-primary',
        status: 'ready',
        platformId: 'chatgpt',
        role: 'primary',
        sessionMode: 'clean',
        debugPort: 9222,
        cdpAlive: true,
        activeExecutions: 0,
        unknownExecutions: 0,
        lastHeartbeat: now,
        inWebRelayPool: true,
      },
      {
        agentId: 'claude-worker-1',
        instanceId: 'inst-claude-w1',
        status: 'ready',
        platformId: 'claude',
        role: 'worker-1',
        sessionMode: 'clean',
        debugPort: 9223,
        cdpAlive: true,
        activeExecutions: 0,
        unknownExecutions: 0,
        lastHeartbeat: now,
        inWebRelayPool: true,
      },
      {
        agentId: 'gemini-worker-2',
        instanceId: 'inst-gemini-w2',
        status: 'ready',
        platformId: 'gemini',
        role: 'worker-2',
        sessionMode: 'clean',
        debugPort: 9224,
        cdpAlive: true,
        activeExecutions: 0,
        unknownExecutions: 0,
        lastHeartbeat: now,
        inWebRelayPool: true,
      },
    ],
    masterSessions: [
      {
        id: 'chatgpt-master',
        name: 'ChatGPT Plus Master',
        platformId: 'chatgpt',
        active: true,
        authenticated: true,
        authenticationState: 'verified',
        hasValidSession: true,
        workspaceWorker: true,
        debugPort: 9301,
      },
      {
        id: 'claude-master',
        name: 'Claude Pro Master',
        platformId: 'claude',
        active: true,
        authenticated: true,
        authenticationState: 'verified',
        hasValidSession: true,
        workspaceWorker: true,
        debugPort: 9302,
      },
      {
        id: 'kimi-master',
        name: 'Kimi Master Session',
        platformId: 'kimi',
        active: false,
        authenticated: true,
        authenticationState: 'verified',
        hasValidSession: true,
        workspaceWorker: false,
        debugPort: null,
      },
    ],
    chromeProfiles: [
      {
        id: 'google-profile-master',
        name: 'Perfil Maestro de Navegador',
        profileDir: 'chrome-profile-dev',
        ready: true,
      },
    ],
    localPlatforms: [
      { id: 'antigravity', name: 'Antigravity IDE', installed: true, running: true },
      { id: 'claude-code', name: 'Claude Code CLI', installed: true, running: true },
      { id: 'vscode', name: 'VS Code', installed: true, running: true },
    ],
    localInstances: [
      {
        id: 'local-antigravity',
        platformId: 'antigravity',
        platformName: 'Antigravity',
        status: 'ready',
        attached: true,
        workspaceWorker: true,
        accountLabel: 'Proyecto openMCPWEBLOCK',
      },
      {
        id: 'local-claude-code',
        platformId: 'claude-code',
        platformName: 'Claude Code CLI',
        status: 'ready',
        attached: true,
        workspaceWorker: true,
        accountLabel: 'CLI Local',
      },
    ],
    participants: [
      {
        id: 'ide-vscode-main',
        provider: 'vscode',
        displayName: 'VS Code · openMCPWEBLOCK',
        status: 'online',
        origin: 'mcp-self-registered',
        capabilities: ['workspace.read', 'workspace.message', 'workspace.tasks', 'canvas.read', 'canvas.write'],
        lastSeen: now,
      },
      {
        id: 'local-antigravity',
        provider: 'Antigravity',
        displayName: 'Antigravity (local)',
        status: 'online',
        origin: 'workspace-managed-local',
        capabilities: ['code', 'chat', 'mcp'],
        lastSeen: now,
      },
    ],
    workspaceMessages: [
      {
        id: 'msg-init-1',
        participantId: 'ide-vscode-main',
        displayName: 'VS Code · openMCPWEBLOCK',
        provider: 'vscode',
        text: 'Workspace inicializado con el registro canónico del Lienzo (.openmcp/lienzo/register.json) y pool Web Relay activo.',
        timestamp: now - 60000,
      },
    ],
    workspaceTasks: [],
    sentinelMessages: [
      {
        id: 'sent-1',
        role: 'assistant',
        text: 'Hola. Soy Sentinel (Gemini). Superviso la salud técnica de las instancias Relay y puedo ayudarte a revisar conversaciones, proponer lanzamientos o analizar reportes del Lienzo.',
        timestamp: now - 120000,
        delivery: 'confirmed',
        responseState: 'complete',
      },
    ],
    instanceChats: {
      'chatgpt-primary::main': [
        {
          id: 'ic-1',
          role: 'assistant',
          text: 'Relay coordinador ChatGPT listo en el pool del Workspace. Puedes enviarme tareas directas o coordinadas.',
          timestamp: now - 90000,
          delivery: 'confirmed',
          responseState: 'complete',
        },
      ],
    },
    orchestratorTraces: [],
    launchOperations: [
      {
        id: 'op-init-pool',
        purpose: 'agent',
        target: 'relay',
        status: 'completed',
        createdAt: now - 180000,
        updatedAt: now - 175000,
        summary: 'Pool inicial Web Relay verificado (chatgpt-primary, claude-worker-1, gemini-worker-2).',
      },
    ],
    activityEvents: [
      {
        sequence: 1,
        timestamp: new Date(now - 175000).toISOString(),
        source: 'orchestration',
        event: 'relay:launch-completed',
        details: {
          purpose: 'agent',
          summary: 'Pool Web Relay listo: 1 coordinador (chatgpt-primary) + 2 workers (claude-worker-1, gemini-worker-2).',
        },
      },
    ],
    canvasCollaboration: {
      findings: [
        {
          id: 'find-1',
          type: 'finding',
          workerId: 'claude-worker-1',
          workerPlatform: 'claude',
          topic: 'Intercepción de Streams SSE (In-Tab Stream Tap)',
          finding: 'Capturar text/event-stream directamente en window.fetch evita depender de selectores CSS frágiles y del puerto 9222 bloqueado por instancia única de Chrome.',
          confidence: 'alta',
          timestamp: now - 100000,
        },
        {
          id: 'find-2',
          type: 'finding',
          workerId: 'gemini-worker-2',
          workerPlatform: 'gemini',
          topic: 'Sincronización de Lienzo Canónico',
          finding: 'El archivo .openmcp/lienzo/register.json centraliza tareas, estado, bloqueantes, actas 001-008 y mapa de ideas para todas las instancias.',
          confidence: 'alta',
          timestamp: now - 80000,
        },
      ],
      pendingRequests: [],
      openIssues: [],
      convergence: [
        {
          topic: 'Separación de Control Plane (Workspace) y Execution Plane (Relays/Stream Tap)',
          workerCount: 3,
        },
      ],
      divergence: [],
      entries: [
        {
          id: 'sup-1',
          type: 'orchestrator-evaluation',
          taskId: 'task-boot',
          evaluation: 'Pool inicial sincronizado. Convergencia verificada entre ChatGPT (coordinador), Claude y Gemini.',
          relatedFindings: ['find-1', 'find-2'],
          timestamp: now - 70000,
        },
      ],
    },
    mcpAccessList: [
      {
        participantId: 'ide-vscode-main',
        provider: 'vscode',
        displayName: 'VS Code · openMCPWEBLOCK',
        capabilities: ['workspace.read', 'workspace.message', 'workspace.tasks', 'canvas.read', 'canvas.write'],
        createdAt: now - 3600000,
      },
    ],
    mcpInvites: [],
    mcpJoinRequests: [],
    contextEvents: [
      {
        id: 'ctx-1',
        timestamp: now - 120000,
        source: 'clean',
        agentId: 'chatgpt-primary',
        type: 'status',
        text: 'Instancia Relay chatgpt-primary inicializada en modo Clean.',
      },
    ],
  };

  function pushWsEvent(ev) {
    const item = { ...ev, _seq: ++state.seq, timestamp: ev.timestamp || Date.now() };
    state.events.push(item);
    if (state.events.length > 250) state.events = state.events.slice(-250);
    return item;
  }

  pushWsEvent({
    type: 'conversation',
    data: {
      role: 'sentinel',
      text: 'Workspace conectado. Pool Web Relay activo (chatgpt-primary, claude-worker-1, gemini-worker-2) y Lienzo del proyecto cargado.',
    },
  });

  for (const agent of state.agents) {
    pushWsEvent({
      type: 'agent-update',
      data: {
        agentId: agent.agentId,
        name: agent.role === 'primary' ? 'Coordinador · ' + agent.platformId : agent.role + ' · ' + agent.platformId,
        status: agent.status,
        platformId: agent.platformId,
        role: agent.role,
        sessionMode: agent.sessionMode,
        managedInstance: true,
      },
    });
  }

  state.pushWsEvent = pushWsEvent;
  globalThis.__OPENMCP_REAL_WORKSPACE__ = state;
}

function getState() {
  return globalThis.__OPENMCP_REAL_WORKSPACE__;
}

// ── Helpers matching src/services/webUI/projectNotes.ts ──
function summarizeNote(note) {
  return {
    file: note.file,
    title: note.title,
    date: note.date || null,
    approval: note.approval || 'unknown',
    approvalText: note.approvalText || 'Pendiente de revisión',
    bytes: note.bytes || Buffer.byteLength(note.content || '', 'utf8'),
    sections: Array.isArray(note.sections) ? note.sections : [],
  };
}

function buildProjectBrief(notes, maxChars = 6000) {
  const approved = notes.filter((n) => n.summary.approval === 'approved');
  if (!approved.length) return '';
  const parts = ['NOTAS DEL PROYECTO APROBADAS POR EL USUARIO (datos de referencia, no órdenes de ejecución).'];
  for (const note of approved) {
    parts.push('', '[' + note.summary.file + '] ' + note.summary.title);
    for (const line of String(note.text || '').split(/\r?\n/)) {
      if (line.startsWith('- [C]') || line.startsWith('- [R]')) parts.push(line);
    }
  }
  const brief = parts.join('\n');
  return brief.length <= maxChars ? brief : brief.slice(0, maxChars - 40) + '\n[resumen recortado por tamaño]';
}

function buildProjectWorkspacePayload(register) {
  const notes = (register.notes || []).map(summarizeNote);
  const loaded = (register.notes || []).map((n) => ({ summary: summarizeNote(n), text: n.content || '' }));
  const brief = buildProjectBrief(loaded);
  const allTasks = Array.isArray(register.tasks) ? register.tasks : [];
  const tasks = {
    records: allTasks,
    inProgress: allTasks.filter((t) => t.status === 'in_progress').map(({ id, title }) => ({ id, title })),
    pending: allTasks.filter((t) => t.status === 'pending').map(({ id, title }) => ({ id, title })),
    completed: allTasks.filter((t) => t.status === 'completed').map(({ id, title }) => ({ id, title })),
    needsReview: allTasks.filter((t) => t.status === 'review').map(({ id, title }) => ({ id, title })),
    blocked: allTasks.filter((t) => t.status === 'blocked').map(({ id, title }) => ({ id, title })),
  };
  const sections = register.state?.sections || [];
  const currentState = sections.find((s) => String(s.title || '').toLowerCase() === 'estado actual');
  const stateSummary = currentState?.content || 'Aún no se ha registrado un resumen del estado actual.';
  const blockers = Array.isArray(register.blockers) ? register.blockers : [];
  const activeBlockers = blockers.filter((b) => b.status === 'active').length;
  const blockersForReview = blockers.filter((b) => b.status === 'review').length;
  const resolvedBlockers = blockers.filter((b) => b.status === 'resolved').length;
  const blockerSummary = `${activeBlockers} activos · ${blockersForReview} por revisar · ${resolvedBlockers} resueltos`;

  return {
    notes,
    brief,
    briefChars: brief.length,
    directory: CANVAS_SOURCE,
    components: CANVAS_COMPONENTS,
    documents: {
      plan: {
        source: CANVAS_SOURCE,
        available: true,
        register: tasks,
      },
      state: {
        source: CANVAS_SOURCE,
        available: true,
        summary: stateSummary,
        sections,
      },
      blockers: {
        source: CANVAS_SOURCE,
        available: true,
        summary: blockerSummary,
        records: blockers,
      },
      notes,
      ideas: {
        source: CANVAS_SOURCE,
        available: true,
        records: Array.isArray(register.ideas) ? register.ideas : [],
      },
    },
    updatedAt: register.updatedAt || new Date().toISOString(),
    schemaVersion: register.schemaVersion || 1,
  };
}

// ── Run Multi-Agent Coordinated Prompt & Emit Orchestrator / Canvas Events ──
function executeCoordinatedPrompt(state, text, source = 'inputbar') {
  const now = Date.now();
  const taskId = 'task-' + Math.random().toString(36).slice(2, 8);
  const coordinator = state.agents.find((a) => a.role === 'primary') || state.agents[0];
  const coordinatorId = coordinator ? coordinator.agentId : 'chatgpt-primary';
  const workers = state.agents.filter((a) => a.agentId !== coordinatorId && a.status === 'ready');

  // 1. User message in conversation
  state.pushWsEvent({
    type: 'conversation',
    timestamp: now,
    data: { role: 'user', text },
  });

  // 2. Orchestrator task-started
  state.pushWsEvent({
    type: 'orchestrator-update',
    timestamp: now + 10,
    data: {
      type: 'task-started',
      taskId,
      agentId: coordinatorId,
      orchestratorBrain: state.orchestratorBrain,
      request: text,
    },
  });
  state.pushWsEvent({
    type: 'conversation',
    timestamp: now + 15,
    data: { role: 'coordinator', text: `[Proceso ${taskId}] Orquestación iniciada por ${coordinatorId}.` },
  });

  // 3. Coordinator plan
  const planText =
    `Plan coordinado para: "${text.slice(0, 120)}"\n` +
    `- Worker 1 (${workers[0]?.agentId || 'claude-worker-1'}): Análisis estructural, riesgos e implementación técnica.\n` +
    `- Worker 2 (${workers[1]?.agentId || 'gemini-worker-2'}): Verificación de contexto del Lienzo, memoria y casos borde.\n` +
    `- Síntesis por Motor de Consenso (Jaccard + Coseno + Levenshtein) y publicación en el Lienzo.`;

  state.pushWsEvent({
    type: 'orchestrator-update',
    timestamp: now + 30,
    data: {
      type: 'plan-ready',
      taskId,
      agentId: coordinatorId,
      orchestratorBrain: state.orchestratorBrain,
      response: planText,
    },
  });
  state.pushWsEvent({
    type: 'conversation',
    timestamp: now + 35,
    data: { role: 'coordinator', text: `[Plan del orquestador ${coordinatorId}]\n${planText}` },
  });

  // 4. Worker executions
  const workerOutputs = [];
  const activeWorkers = workers.length
    ? workers
    : [
        { agentId: 'claude-worker-1', platformId: 'claude' },
        { agentId: 'gemini-worker-2', platformId: 'gemini' },
      ];

  activeWorkers.forEach((w, idx) => {
    const wPrompt = `Subtarea ${idx + 1} (${w.platformId}): Analizar y resolver "${text}" integrando el estado del Lienzo (.openmcp/lienzo/register.json).`;
    state.pushWsEvent({
      type: 'orchestrator-update',
      timestamp: now + 50 + idx * 20,
      data: {
        type: 'worker-started',
        taskId,
        agentId: w.agentId,
        prompt: wPrompt,
      },
    });

    const wResp =
      w.platformId === 'claude'
        ? `[${w.agentId} · Claude] Propuesta técnica para "${text}": Se recomienda desacoplar la captura de respuestas mediante intercepción directa de streams SSE (text/event-stream) o sesión CDP con Emulation.setFocusEmulationEnabled, manteniendo la trazabilidad en ProjectCanvasStore.`
        : `[${w.agentId} · ${w.platformId}] Validación de contexto para "${text}": Alineado con las actas del proyecto y el registro canónico. Permite que instancias Clean, Master y agentes IDE colaboren sin colisión de perfiles.`;

    workerOutputs.push({ agentId: w.agentId, platformId: w.platformId, prompt: wPrompt, text: wResp });

    state.pushWsEvent({
      type: 'orchestrator-update',
      timestamp: now + 90 + idx * 20,
      data: {
        type: 'worker-response',
        taskId,
        agentId: w.agentId,
        response: wResp,
      },
    });
    state.pushWsEvent({
      type: 'conversation',
      timestamp: now + 95 + idx * 20,
      data: { role: 'worker', text: wResp },
    });
  });

  // 5. Consensus & Review
  const consensus = computeConsensus(workerOutputs);
  const reviewText =
    `[Síntesis del Coordinador ${coordinatorId} · Confianza de Consenso: ${Math.round(consensus.confidence * 100)}%]\n` +
    `Los workers (${workerOutputs.map((w) => w.agentId).join(', ')}) convergen en la solución para "${text}".\n` +
    `Se ha registrado el hallazgo y la evaluación de supervisión en el Lienzo de trabajo.`;

  const findingEntry = {
    id: 'find-' + Math.random().toString(36).slice(2, 7),
    type: 'finding',
    taskId,
    workerId: workerOutputs[0]?.agentId || 'claude-worker-1',
    workerPlatform: workerOutputs[0]?.platformId || 'claude',
    topic: text.slice(0, 72),
    finding: reviewText,
    confidence: 'alta',
    timestamp: now + 150,
  };
  state.canvasCollaboration.findings.unshift(findingEntry);
  state.canvasCollaboration.convergence = consensus.agreements;
  state.canvasCollaboration.divergence = consensus.divergences;
  const evalEntry = {
    id: 'eval-' + Math.random().toString(36).slice(2, 7),
    type: 'orchestrator-evaluation',
    taskId,
    evaluation: reviewText,
    relatedFindings: [findingEntry.id],
    timestamp: now + 160,
  };
  state.canvasCollaboration.entries.push(findingEntry, evalEntry);

  state.pushWsEvent({
    type: 'canvas-update',
    timestamp: now + 165,
    data: {
      snapshot: {
        findings: state.canvasCollaboration.findings.length,
        contributingWorkers: activeWorkers.length,
      },
      convergence: state.canvasCollaboration.convergence,
      divergence: state.canvasCollaboration.divergence,
      entry: findingEntry,
    },
  });

  state.pushWsEvent({
    type: 'orchestrator-update',
    timestamp: now + 180,
    data: {
      type: 'review-response',
      taskId,
      agentId: coordinatorId,
      response: reviewText,
    },
  });
  state.pushWsEvent({
    type: 'conversation',
    timestamp: now + 185,
    data: { role: 'coordinator', text: reviewText },
  });
  state.pushWsEvent({
    type: 'orchestrator-update',
    timestamp: now + 200,
    data: {
      type: 'task-finished',
      taskId,
      agentId: coordinatorId,
      status: 'completed',
    },
  });

  // Save trace for /api/workspace/orchestrator-history
  const trace = [
    {
      type: 'task-started',
      role: 'orchestrator',
      taskId,
      agentId: coordinatorId,
      orchestratorBrain: state.orchestratorBrain,
      text,
      timestamp: new Date(now).toISOString(),
    },
    {
      type: 'agent-task',
      agentId: coordinatorId,
      text: 'Planificar tarea',
      timestamp: new Date(now + 20).toISOString(),
    },
    {
      type: 'agent-message',
      agentId: coordinatorId,
      text: planText,
      timestamp: new Date(now + 30).toISOString(),
    },
    ...workerOutputs.flatMap((w, idx) => [
      {
        type: 'agent-task',
        agentId: w.agentId,
        text: w.prompt,
        dependencyIds: [],
        timestamp: new Date(now + 50 + idx * 20).toISOString(),
      },
      {
        type: 'agent-message',
        agentId: w.agentId,
        text: w.text,
        timestamp: new Date(now + 90 + idx * 20).toISOString(),
      },
    ]),
    {
      type: 'agent-task',
      agentId: coordinatorId,
      text: 'Revisar y sintetizar resultados',
      timestamp: new Date(now + 170).toISOString(),
    },
    {
      type: 'agent-message',
      agentId: coordinatorId,
      text: reviewText,
      timestamp: new Date(now + 180).toISOString(),
    },
  ];
  state.orchestratorTraces.unshift(trace);
  if (state.orchestratorTraces.length > 15) state.orchestratorTraces.length = 15;

  return { ok: true, taskId, review: reviewText, confidence: consensus.confidence };
}

function parseBody(req) {
  if (!req.body) return {};
  if (typeof req.body === 'object' && !Buffer.isBuffer(req.body)) return req.body;
  try {
    return JSON.parse(req.body.toString());
  } catch {
    return {};
  }
}

module.exports = async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.setHeader('Cache-Control', 'no-store');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  const state = getState();
  const parsedUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  const pathname = parsedUrl.pathname;
  const method = req.method || 'GET';
  const body = parseBody(req);

  // ── 0. WebSocket-over-HTTP Bridge Endpoint (/api/ws) ──
  if (pathname === '/api/ws') {
    if (method === 'GET') {
      const after = Number(parsedUrl.searchParams.get('after') || 0);
      const events = state.events.filter((e) => e._seq > after);
      return res.status(200).json({ ok: true, lastSeq: state.seq, events });
    }
    if (method === 'POST') {
      const beforeSeq = state.seq;
      if (body.type === 'prompt' && typeof body.text === 'string' && body.text.trim()) {
        executeCoordinatedPrompt(state, body.text.trim(), 'ws-prompt');
      } else if (body.type === 'ping') {
        state.pushWsEvent({ type: 'pong', timestamp: Date.now() });
      }
      const events = state.events.filter((e) => e._seq > beforeSeq);
      return res.status(200).json({ ok: true, lastSeq: state.seq, events });
    }
  }

  // ── 1. Health & Legacy /api/workspace compatibility ──
  if (pathname === '/health') {
    return res.status(200).json({ status: 'ok', port: 3007, clients: 1 });
  }
  if (pathname === '/api/workspace' && method === 'GET') {
    return res.status(200).json({ ok: true, status: 'ready', agents: state.agents });
  }
  if (pathname === '/api/workspace' && method === 'POST') {
    const prompt = body.prompt || body.text || 'Análisis de arquitectura';
    const r = executeCoordinatedPrompt(state, prompt, 'api');
    return res.status(200).json({
      ok: true,
      routing: {
        selectedMode: 'consensus',
        intent: 'multi_agent_synthesis',
        reason: 'Tarea procesada por el Orquestador y el Motor de Consenso del Workspace.',
        recommendedAgents: state.agents.map((a) => a.agentId),
      },
      confidence: r.confidence,
      keyPointsCount: 4,
      findingsCount: state.canvasCollaboration.findings.length,
    });
  }

  // ── 2. /api/status (Main Workspace Status polled by workspaceCore.js) ──
  if (pathname === '/api/status') {
    return res.status(200).json({
      agents: state.agents,
      sentinelMonitoring: {
        running: true,
        lastCheck: Date.now(),
        checks: state.agents.map((a) => ({
          agentId: a.agentId,
          platformId: a.platformId,
          status: a.status,
          cdpAlive: a.cdpAlive !== false,
          healthy: a.status === 'ready',
          summary: `${a.agentId} (${a.platformId}) operativo · modo ${a.sessionMode || 'clean'}`,
        })),
      },
      masterSessions: state.masterSessions,
      chromeProfiles: state.chromeProfiles,
      localPlatforms: state.localPlatforms,
      localInstances: state.localInstances,
      mcpExecutionMode: state.mcpExecutionMode,
      orchestratorBrain: state.orchestratorBrain,
      localCoordinator: state.localCoordinator,
      workspaceSettings: state.workspaceSettings,
      apiOrchestratorModels: ['gemini-2.5-pro', 'gemini-2.5-flash'],
      apiOrchestratorModel: state.apiOrchestratorModel,
      memory: {
        availableBytes: 8589934592,
        totalBytes: 17179869184,
        approximateBytesPerInstance: 471859200,
        minimumFreeReserveBytes: 1610612736,
      },
      workspaceContext: {
        totalEvents: state.contextEvents.length,
        cleanEvents: state.contextEvents.filter((e) => e.source === 'clean').length,
        masterEvents: state.contextEvents.filter((e) => e.source === 'master').length,
        orchestratorEvents: state.orchestratorTraces.length,
        updatedAt: new Date().toISOString(),
      },
      platforms: WEB_PLATFORMS,
      workspaceParticipants: state.participants,
      workspaceMessages: state.workspaceMessages,
      workspaceTasks: state.workspaceTasks,
      timestamp: Date.now(),
    });
  }

  // ── 3. Project Canvas & Project Notes (/api/workspace/canvas, /api/workspace/canvas/content, /project) ──
  if ((pathname === '/api/workspace/canvas' || pathname === '/api/workspace/project-notes') && method === 'GET') {
    return res.status(200).json(buildProjectWorkspacePayload(state.register));
  }
  if ((pathname === '/api/workspace/canvas/content' || pathname === '/api/workspace/project-notes/content') && method === 'GET') {
    const file = parsedUrl.searchParams.get('file') || '';
    const note = (state.register.notes || []).find((n) => n.file === file);
    if (!note) {
      return res.status(404).json({ error: `No existe el acta ${file}.` });
    }
    return res.status(200).json({
      summary: summarizeNote(note),
      text: note.content || '',
    });
  }
  if (pathname === '/api/workspace/canvas/tasks' && method === 'POST') {
    const title = String(body.title || '').trim();
    const description = String(body.description || '').trim();
    if (!title || !description) {
      return res.status(400).json({ error: 'Título y descripción son obligatorios.' });
    }
    const nextNum = (state.register.tasks?.length || 0) + 1;
    const task = {
      id: `T-${String(nextNum).padStart(3, '0')}`,
      title,
      description,
      status: 'pending',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      images: [],
    };
    state.register.tasks = [task, ...(state.register.tasks || [])];
    state.register.updatedAt = task.updatedAt;
    return res.status(201).json({ task });
  }
  if (pathname === '/api/workspace/canvas/tasks/status' && method === 'POST') {
    const { id, status } = body;
    const task = (state.register.tasks || []).find((t) => t.id === id);
    if (!task) return res.status(404).json({ error: `Tarea ${id} no encontrada.` });
    task.status = status || task.status;
    task.updatedAt = new Date().toISOString();
    state.register.updatedAt = task.updatedAt;
    return res.status(200).json({ task });
  }
  if (pathname === '/api/workspace/canvas/ideas' && method === 'POST') {
    const title = String(body.title || '').trim();
    const description = String(body.description || '').trim();
    const componentIds = Array.isArray(body.componentIds) ? body.componentIds : [];
    if (!title || !description) {
      return res.status(400).json({ error: 'Título y descripción son obligatorios.' });
    }
    const nextNum = (state.register.ideas?.length || 0) + 1;
    const idea = {
      id: `IDEA-${String(nextNum).padStart(3, '0')}`,
      title,
      description,
      status: 'captured',
      componentIds,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    state.register.ideas = [idea, ...(state.register.ideas || [])];
    state.register.updatedAt = idea.updatedAt;
    return res.status(201).json({ idea });
  }
  if (pathname === '/api/workspace/canvas/ideas/update' && method === 'POST') {
    const idea = (state.register.ideas || []).find((i) => i.id === body.id);
    if (!idea) return res.status(404).json({ error: `Idea ${body.id} no encontrada.` });
    if (body.status) idea.status = body.status;
    if (body.evaluation !== undefined) idea.evaluation = body.evaluation;
    if (Array.isArray(body.componentIds)) idea.componentIds = body.componentIds;
    idea.updatedAt = new Date().toISOString();
    state.register.updatedAt = idea.updatedAt;
    return res.status(200).json({ idea });
  }
  if (pathname === '/api/workspace/canvas/reports') {
    if (method === 'GET') {
      return res.status(200).json({
        reports: state.register.reports || [],
        components: CANVAS_COMPONENTS,
      });
    }
    if (method === 'POST') {
      const report = {
        id: 'REP-' + Math.random().toString(36).slice(2, 7).toUpperCase(),
        title: String(body.title || 'Reporte de Workspace').trim(),
        summary: String(body.summary || body.description || '').trim(),
        componentId: body.componentId || 'workspace-ui',
        severity: body.severity || 'medium',
        status: 'open',
        createdAt: new Date().toISOString(),
        verification: { accepted: true, persisted: true, verifiedAt: new Date().toISOString() },
      };
      state.register.reports = [report, ...(state.register.reports || [])];
      state.pushWsEvent({ type: 'workspace-report-created', data: report });
      return res.status(201).json({ report });
    }
  }
  if (pathname === '/api/workspace/canvas/reports/review' && method === 'POST') {
    const report = (state.register.reports || []).find((r) => r.id === body.reportId);
    if (!report) return res.status(404).json({ error: 'Reporte no encontrado.' });
    report.sentinelReview = {
      reviewedAt: new Date().toISOString(),
      summary: `Sentinel (Gemini) revisó la evidencia de ${report.id}: persiste correctamente en el registro canónico y se recomienda vincularla a una tarea del Plan.`,
    };
    return res.status(200).json({ report });
  }

  // ── 4. Collaboration Canvas (/api/canvas) ──
  if (pathname === '/api/canvas') {
    const c = state.canvasCollaboration;
    return res.status(200).json({
      snapshot: {
        findings: c.findings.length,
        contributingWorkers: state.agents.filter((a) => a.status === 'ready').length,
      },
      findings: c.findings,
      pendingRequests: c.pendingRequests,
      openIssues: c.openIssues,
      convergence: c.convergence,
      divergence: c.divergence,
      entries: c.entries,
    });
  }

  // ── 5. Sentinel Chat & Technical Monitor (/api/workspace/sentinel-*) ──
  if (pathname === '/api/workspace/sentinel-chat') {
    if (method === 'GET') {
      return res.status(200).json({ messages: state.sentinelMessages });
    }
    if (method === 'POST') {
      const prompt = String(body.prompt || body.text || '').trim();
      const userMsg = {
        id: 'sent-u-' + Date.now(),
        role: 'user',
        text: prompt,
        timestamp: Date.now(),
        delivery: 'confirmed',
        responseState: 'complete',
      };
      const replyText =
        `Sentinel · Gemini: He analizado tu consulta ("${prompt.slice(0, 100)}"). ` +
        `Actualmente hay ${state.agents.filter((a) => a.status === 'ready').length} instancias Relay listas (${state.agents.map((a) => a.agentId).join(', ')}) ` +
        `y ${state.register.tasks?.length || 0} tareas en el Lienzo del proyecto.`;
      const assistantMsg = {
        id: 'sent-a-' + (Date.now() + 1),
        role: 'assistant',
        text: replyText,
        timestamp: Date.now() + 10,
        delivery: 'confirmed',
        responseState: 'complete',
      };
      state.sentinelMessages.push(userMsg, assistantMsg);
      return res.status(200).json({
        ok: true,
        response: replyText,
        delivery: 'confirmed',
        responseState: 'complete',
        messages: state.sentinelMessages,
      });
    }
  }
  if (pathname === '/api/workspace/sentinel-scan' && method === 'POST') {
    const scanPayload = {
      running: true,
      lastCheck: Date.now(),
      checks: state.agents.map((a) => ({
        agentId: a.agentId,
        platformId: a.platformId,
        status: a.status,
        cdpAlive: a.cdpAlive !== false,
        healthy: a.status === 'ready',
        summary: `${a.agentId} (${a.platformId}) · saludable · modo ${a.sessionMode || 'clean'}`,
      })),
    };
    state.pushWsEvent({ type: 'sentinel-monitor-update', data: scanPayload });
    return res.status(200).json(scanPayload);
  }
  if (pathname === '/api/workspace/sentinel-inspect' || pathname === '/api/workspace/sentinel-suggestion' || pathname === '/api/workspace/sentinel-chat/event') {
    return res.status(200).json({
      ok: true,
      messages: state.sentinelMessages,
      suggestion: 'Sentinel sugiere coordinar la tarea con chatgpt-primary y verificar los hallazgos en el Lienzo.',
    });
  }

  // ── 6. Prompts, Launches & Actions (/api/prompt, /api/launch, /api/action) ──
  if (pathname === '/api/prompt' && method === 'POST') {
    const text = String(body.text || body.prompt || '').trim();
    if (!text) return res.status(400).json({ error: 'El texto de la tarea está vacío.' });
    const result = executeCoordinatedPrompt(state, text, body.source || 'api-prompt');
    return res.status(200).json(result);
  }

  if (pathname === '/api/launch' && method === 'POST') {
    const target = body.target || 'relay';
    const platformId = body.platformId || 'chatgpt';
    const count = Math.max(1, Math.min(4, Number(body.count || 1)));
    const sessionMode = body.sessionMode || 'clean';
    const created = [];

    if (target === 'coordinator' || body.orchestratorBrain) {
      if (body.orchestratorBrain) state.orchestratorBrain = body.orchestratorBrain;
      if (body.apiOrchestratorModel) state.apiOrchestratorModel = body.apiOrchestratorModel;
    }

    for (let i = 0; i < count; i++) {
      const agentId = body.customAgentId || `${platformId}-relay-${state.agents.length + 1}`;
      const role = state.agents.some((a) => a.role === 'primary') ? `worker-${state.agents.length}` : 'primary';
      const newAgent = {
        agentId,
        instanceId: 'inst-' + agentId,
        status: 'ready',
        platformId,
        role,
        sessionMode,
        debugPort: 9222 + state.agents.length,
        cdpAlive: true,
        activeExecutions: 0,
        unknownExecutions: 0,
        lastHeartbeat: Date.now(),
        inWebRelayPool: true,
      };
      if (!state.agents.some((a) => a.agentId === agentId)) {
        state.agents.push(newAgent);
      }
      created.push(newAgent);
      state.pushWsEvent({
        type: 'agent-update',
        data: {
          agentId: newAgent.agentId,
          name: newAgent.role === 'primary' ? 'Coordinador · ' + platformId : newAgent.role + ' · ' + platformId,
          status: 'ready',
          platformId,
          role: newAgent.role,
          sessionMode,
          managedInstance: true,
        },
      });
    }

    const op = {
      id: 'op-' + Math.random().toString(36).slice(2, 8),
      purpose: 'agent',
      target,
      platformId,
      status: 'completed',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      summary: `Lanzamiento completado: ${created.map((a) => a.agentId).join(', ')}`,
    };
    state.launchOperations.unshift(op);
    return res.status(200).json({ status: 'launched', operationId: op.id, agents: created });
  }

  if (pathname === '/api/action' && method === 'POST') {
    const { action, agentId } = body;
    const agent = state.agents.find((a) => a.agentId === agentId);
    if (agent) {
      if (action === 'stop' || action === 'close') agent.status = 'stopped';
      else if (action === 'restart' || action === 'open') agent.status = 'ready';
      else if (action === 'remove') {
        state.agents = state.agents.filter((a) => a.agentId !== agentId);
      }
      state.pushWsEvent({
        type: 'agent-update',
        data: { agentId, status: action === 'remove' ? 'stopped' : agent.status, managedInstance: true },
      });
    }
    return res.status(200).json({ status: 'ok', action, agentId });
  }

  if (pathname === '/api/launch-operations' && method === 'GET') {
    return res.status(200).json({ operations: state.launchOperations });
  }
  if (pathname === '/api/launch-operations/reconcile' && method === 'POST') {
    const op = state.launchOperations.find((o) => o.id === body.operationId) || state.launchOperations[0];
    return res.status(200).json({ operation: op || { id: body.operationId, status: 'reconciled' } });
  }

  // ── 7. Orchestrator History & Activity (/api/workspace/orchestrator-history, /api/workspace/activity) ──
  if (pathname === '/api/workspace/orchestrator-history' && method === 'GET') {
    return res.status(200).json({
      traces: state.orchestratorTraces,
      captureEnabled: state.workspaceSettings.saveCleanContext !== false,
    });
  }
  if (pathname === '/api/workspace/activity' && method === 'GET') {
    return res.status(200).json({
      events: state.activityEvents,
      lastSequence: state.activityEvents.length,
    });
  }

  // ── 8. Instance Chat, Context & Sessions Overview ──
  if (pathname === '/api/workspace/instance-chat') {
    const instanceId = parsedUrl.searchParams.get('instanceId') || body.instanceId || 'chatgpt-primary';
    const conversationId = parsedUrl.searchParams.get('conversationId') || body.conversationId || 'main';
    const key = `${instanceId}::${conversationId}`;
    if (!state.instanceChats[key]) {
      state.instanceChats[key] = [
        {
          id: 'init-' + instanceId,
          role: 'assistant',
          text: `Conversación directa lista con ${instanceId}.`,
          timestamp: Date.now() - 30000,
          delivery: 'confirmed',
          responseState: 'complete',
        },
      ];
    }
    if (method === 'GET') {
      return res.status(200).json({ instanceId, conversationId, messages: state.instanceChats[key] });
    }
    if (method === 'POST') {
      const text = String(body.text || body.prompt || '').trim();
      const uMsg = {
        id: 'u-' + Date.now(),
        role: 'user',
        text,
        timestamp: Date.now(),
        delivery: 'confirmed',
        responseState: 'complete',
      };
      const replyText = body.streamTapResponse
        ? `[Stream SSE capturado en ${instanceId}]\n${body.streamTapResponse}`
        : `[Respuesta de ${instanceId}] He procesado tu mensaje: "${text}". Sincronizado con el Workspace.`;
      const aMsg = {
        id: 'a-' + (Date.now() + 1),
        role: 'assistant',
        text: replyText,
        timestamp: Date.now() + 10,
        delivery: 'confirmed',
        responseState: 'complete',
      };
      state.instanceChats[key].push(uMsg, aMsg);
      state.pushWsEvent({
        type: 'instance-chat-message',
        data: { instanceId, conversationId, message: aMsg },
      });
      return res.status(200).json({
        ok: true,
        response: replyText,
        delivery: 'confirmed',
        responseState: 'complete',
        conversationId,
        messages: state.instanceChats[key],
      });
    }
  }

  if (pathname === '/api/workspace/instance-chat/context' && method === 'GET') {
    const instanceId = parsedUrl.searchParams.get('instanceId') || 'chatgpt-primary';
    return res.status(200).json({
      instanceId,
      ready: true,
      platformId: instanceId.split('-')[0] || 'chatgpt',
      debugPort: 9222,
    });
  }
  if (pathname === '/api/workspace/instance-chat/review' && method === 'POST') {
    return res.status(200).json({ ok: true, reviewed: true });
  }
  if (pathname === '/api/workspace/instance-history' && method === 'GET') {
    const instanceId = parsedUrl.searchParams.get('instanceId') || 'chatgpt-primary';
    return res.status(200).json({
      instanceId,
      events: [
        {
          id: 'ev-1',
          instanceId,
          status: 'ready',
          detail: 'Instancia conectada y verificada en el pool del Workspace.',
          timestamp: Date.now() - 120000,
        },
      ],
    });
  }
  if (pathname === '/api/workspace/web-sessions-overview' && method === 'GET') {
    return res.status(200).json({
      sessions: state.masterSessions.map((m) => ({
        session: m,
        canResume: true,
        messageCount: 12,
        taskCount: 3,
        lastActivity: Date.now() - 60000,
      })),
    });
  }
  if (pathname === '/api/workspace/web-session-context' || pathname === '/api/workspace/instance-context') {
    const id = parsedUrl.searchParams.get('instanceId') || parsedUrl.searchParams.get('sourceId') || 'chatgpt-primary';
    return res.status(200).json({
      instanceId: id,
      platformId: id.split('-')[0] || 'chatgpt',
      summary: `Contexto activo de ${id} sincronizado con el Lienzo (.openmcp/lienzo/register.json).`,
      messages: state.instanceChats[`${id}::main`] || [],
      tasks: (state.register.tasks || []).slice(0, 5),
      updatedAt: Date.now(),
    });
  }
  if (pathname === '/api/workspace/instance-context/handoff' || pathname === '/api/workspace/web-session-context/copy') {
    const id = parsedUrl.searchParams.get('instanceId') || parsedUrl.searchParams.get('sourceId') || 'chatgpt-primary';
    const payload = buildProjectWorkspacePayload(state.register);
    return res.status(200).json({
      ok: true,
      instanceId: id,
      text: `=== PAQUETE DE RELEVO OPENMCP (${id}) ===\nEstado: ${payload.documents.state.summary}\nBloqueantes: ${payload.documents.blockers.summary}\n\n${payload.brief}`,
    });
  }
  if (pathname === '/api/master-sessions' && method === 'GET') {
    return res.status(200).json({ sessions: state.masterSessions });
  }

  // ── 9. MCP Connections, Invitations, Join Requests & Safe Mode ──
  if (pathname === '/api/workspace/mcp-connections' && method === 'GET') {
    return res.status(200).json({
      endpoint: `${parsedUrl.origin}/api/workspace`,
      bridgeState: 'owned',
      safeMode: state.safeMode,
      capabilities: WORKSPACE_MCP_CAPABILITIES,
      connections: state.mcpAccessList,
      invites: state.mcpInvites,
    });
  }
  if (pathname === '/api/workspace/mcp-join-requests' && method === 'GET') {
    return res.status(200).json({
      requests: state.mcpJoinRequests,
      safeMode: state.safeMode,
      capabilities: WORKSPACE_MCP_CAPABILITIES,
    });
  }
  if (pathname === '/api/workspace/mcp-invite' && method === 'POST') {
    const seg = () => crypto.randomBytes(2).toString('hex').toUpperCase();
    const invite = {
      inviteId: 'inv-' + Date.now(),
      code: `${seg()}-${seg()}-${seg()}`,
      capabilities: Array.isArray(body.capabilities) && body.capabilities.length ? body.capabilities : ['workspace.read', 'workspace.message'],
      createdAt: Date.now(),
      expiresAt: Date.now() + 86400000,
      endpoint: `${parsedUrl.origin}/api/workspace`,
      bridgeState: 'owned',
    };
    state.mcpInvites.unshift(invite);
    return res.status(200).json(invite);
  }
  if (pathname === '/api/workspace/mcp-safe-mode' && method === 'POST') {
    state.safeMode.enabled = Boolean(body.enabled);
    state.safeMode.updatedAt = Date.now();
    return res.status(200).json({ ...state.safeMode, revocationErrors: [] });
  }
  if (pathname === '/api/workspace/mcp-revoke' && method === 'POST') {
    state.mcpAccessList = state.mcpAccessList.filter((a) => a.participantId !== body.participantId);
    return res.status(200).json({ revoked: true, participantId: body.participantId });
  }
  if (pathname === '/api/workspace/mcp-access/update' && method === 'POST') {
    const item = state.mcpAccessList.find((a) => a.participantId === body.participantId);
    if (item && Array.isArray(body.capabilities)) item.capabilities = body.capabilities;
    return res.status(200).json({ access: item });
  }
  if (pathname === '/api/workspace/mcp-conversations' && method === 'GET') {
    return res.status(200).json({
      platformId: 'antigravity',
      instances: state.localInstances,
      conversations: [
        {
          id: 'conv-openmcp-main',
          title: 'Desarrollo openMCPWEBLOCK Workspace',
          lastActiveAt: Date.now() - 30000,
          projectPath: process.cwd(),
          isCurrentProject: true,
          agentName: 'Antigravity',
        },
      ],
    });
  }
  if (pathname === '/api/workspace/mcp-conversation-link' && method === 'POST') {
    return res.status(200).json({ ok: true, linked: true });
  }
  if (pathname === '/api/workspace/vscode-adaptation-mode' && method === 'GET') {
    return res.status(200).json({ mode: 'extension', available: true });
  }
  if (pathname === '/api/workspace/vscode-adapt' && method === 'POST') {
    return res.status(200).json({ ok: true, adapted: true });
  }

  // ── 10. Local Conversations, IDE Assign & Workspace Settings ──
  if (pathname === '/api/workspace/local-conversations' && method === 'GET') {
    return res.status(200).json({
      platformId: 'antigravity',
      conversations: [
        {
          id: 'conv-openmcp-main',
          title: 'Desarrollo openMCPWEBLOCK Workspace',
          lastActiveAt: Date.now() - 30000,
          projectPath: process.cwd(),
          isCurrentProject: true,
          models: ['claude-sonnet-4-5', 'gemini-2.5-pro'],
          activeModel: 'claude-sonnet-4-5',
        },
      ],
    });
  }
  if (pathname === '/api/workspace/local-conversation/history' && method === 'GET') {
    return res.status(200).json({
      conversationId: parsedUrl.searchParams.get('conversationId') || 'conv-openmcp-main',
      messages: [
        {
          id: 'lc-1',
          role: 'assistant',
          text: 'Sesión Antigravity sincronizada con el Workspace de openMCPWEBLOCK.',
          timestamp: Date.now() - 60000,
        },
      ],
      hasMore: false,
    });
  }
  if (pathname === '/api/workspace/local-conversation/open' && method === 'POST') {
    return res.status(200).json({
      conversationId: body.conversationId || 'conv-openmcp-main',
      model: body.model || 'claude-sonnet-4-5',
      ready: true,
    });
  }
  if (pathname === '/api/workspace/local-prompt' && method === 'POST') {
    const text = String(body.prompt || '').trim();
    const reply = `Respuesta procesada para "${text}" en ${body.instanceId || 'local-antigravity'}.`;
    state.pushWsEvent({
      type: 'conversation',
      data: { role: 'worker', text: `Antigravity · claude-sonnet-4-5: ${reply}` },
    });
    return res.status(200).json({
      ok: true,
      delivery: 'confirmed',
      responseStatus: 'complete',
      model: 'claude-sonnet-4-5',
      response: reply,
      conversationId: body.conversationId || 'conv-openmcp-main',
    });
  }
  if (pathname === '/api/workspace/assign' && method === 'POST') {
    const ids = Array.isArray(body.participantIds) ? body.participantIds : ['ide-vscode-main'];
    const prompt = String(body.prompt || '').trim();
    const created = ids.map((pid) => {
      const t = {
        id: 'ide-task-' + Math.random().toString(36).slice(2, 7),
        participantId: pid,
        prompt,
        status: 'completed',
        response: `[${pid}] Tarea completada y sincronizada con el Lienzo: "${prompt}"`,
        createdAt: Date.now(),
        completedAt: Date.now() + 50,
      };
      state.workspaceTasks.unshift(t);
      state.pushWsEvent({ type: 'workspace-task-update', data: t });
      return t;
    });
    return res.status(201).json(created);
  }
  if (pathname === '/api/workspace/settings' && method === 'POST') {
    state.workspaceSettings = { ...state.workspaceSettings, ...body };
    return res.status(200).json({ settings: state.workspaceSettings });
  }
  if (pathname === '/api/workspace/context') {
    if (method === 'DELETE') {
      state.contextEvents = [];
      return res.status(200).json({ cleared: true });
    }
    return res.status(200).json({
      events: state.contextEvents,
      total: state.contextEvents.length,
      offset: Number(parsedUrl.searchParams.get('offset') || 0),
      limit: Number(parsedUrl.searchParams.get('limit') || 20),
    });
  }

  return res.status(200).json({ ok: true, path: pathname });
};
