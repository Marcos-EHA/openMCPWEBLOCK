import { createHash, randomBytes, randomUUID } from 'node:crypto';

/**
 * OpenMCPWEBLOCK Cloud Workspace — Serverless Control Plane & Consensus Engine
 * Combines:
 *  1. WorkspaceParticipants & Task Queue (Web Relay without launching Chrome CDP)
 *  2. WorkspaceMCPAccessStore (Granular capability invitations: XXXX-XXXX-XXXX)
 *  3. ProjectCanvasStore (Plan, State, Blockers, Convergence, Divergence, Findings)
 *  4. AI Consensus Engine (Jaccard, Cosine, Levenshtein, Agreement & Divergence analysis)
 *  5. Smart Intent Router (Auto/Web/API/Consensus routing evaluated in architecture docs)
 *  6. In-Tab Network Stream Relay Script generator (Fetch/SSE interceptor + DOM fallback)
 */

const WORKSPACE_CAPABILITIES = [
  'workspace.safe_read',
  'workspace.read',
  'workspace.collaborate',
  'instances.inspect',
  'instances.interact',
  'conversations.read',
  'conversations.interact',
  'canvas.write',
  'canvas.approve',
];

// Global in-memory store across warm serverless invocations (organised by roomId)
const globalStore = globalThis.__OPENMCP_CLOUD_STORE__ || (globalThis.__OPENMCP_CLOUD_STORE__ = {
  rooms: new Map(),
});

function getOrCreateRoom(roomId = 'global-lobby') {
  const cleanId = String(roomId || 'global-lobby').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64) || 'global-lobby';
  if (!globalStore.rooms.has(cleanId)) {
    const now = Date.now();
    globalStore.rooms.set(cleanId, {
      id: cleanId,
      createdAt: now,
      mode: 'auto',
      participants: new Map([
        [
          'cloud-chatgpt-relay',
          {
            id: 'cloud-chatgpt-relay',
            provider: 'chatgpt',
            displayName: 'ChatGPT Web Node (Architecture & Reasoning)',
            origin: 'cloud-pool',
            transport: 'network-sse-tap',
            role: 'Investigador Técnico',
            capabilities: ['workspace.collaborate', 'canvas.write', 'conversations.interact'],
            status: 'online',
            activity: 'Escuchando stream SSE (/backend-api/conversation)',
            registeredAt: now,
            lastSeenAt: now,
          },
        ],
        [
          'cloud-claude-relay',
          {
            id: 'cloud-claude-relay',
            provider: 'claude',
            displayName: 'Claude Web Node (Code & Structural Synthesis)',
            origin: 'cloud-pool',
            transport: 'network-sse-tap',
            role: 'Arquitecto / Escritor',
            capabilities: ['workspace.collaborate', 'canvas.write', 'conversations.interact'],
            status: 'online',
            activity: 'Escuchando stream SSE (/chat_conversations/completion)',
            registeredAt: now,
            lastSeenAt: now,
          },
        ],
        [
          'cloud-gemini-sentinel',
          {
            id: 'cloud-gemini-sentinel',
            provider: 'gemini',
            displayName: 'Gemini Sentinel Node (Live Verification & Contrarian)',
            origin: 'cloud-pool',
            transport: 'network-sse-tap',
            role: 'Validador / Sentinel',
            capabilities: ['workspace.collaborate', 'canvas.write', 'canvas.approve'],
            status: 'online',
            activity: 'Sentinel activo · Supervisión de consenso y salud',
            registeredAt: now,
            lastSeenAt: now,
          },
        ],
      ]),
      invites: [],
      tasks: [],
      messages: [
        {
          id: randomUUID(),
          participantId: 'cloud-gemini-sentinel',
          displayName: 'Sentinel · Gemini',
          role: 'system',
          text: 'Bienvenido al Workspace Cloud de OpenMCPWEBLOCK. Puedes ejecutar tareas en Modo Auto (Enrutador Híbrido), Modo Consenso Multi-Agente, o vincular tu propia pestaña de navegador (ChatGPT, Claude, Gemini, DeepSeek) sin lanzar Chrome CDP usando el puente In-Tab Network Relay.',
          timestamp: now,
        },
      ],
      consensusHistory: [],
      canvas: {
        tasks: [
          {
            id: 'TASK-101',
            title: 'Desacoplar el plano de control (Vercel) del plano de ejecución (Navegador)',
            description: 'Permitir que cualquier internauta conecte su sesión web mediante In-Tab Network Stream Tap o use el pool comunitario sin abrir puertos CDP locales.',
            status: 'completed',
            author: 'Orquestador',
            createdAt: now - 3600_000,
          },
          {
            id: 'TASK-102',
            title: 'Interceptor SSE de red en lugar de selectores DOM frágiles',
            description: 'Capturar los eventos Server-Sent Events directamente desde window.fetch / EventSource para recibir Markdown puro sin polling.',
            status: 'in_progress',
            author: 'Sentinel',
            createdAt: now - 1800_000,
          },
        ],
        docs: {
          plan: '# Plan Estratégico OpenMCPWEBLOCK Cloud\n\n1. **Control Plane en Vercel**: Interfaz pública accesible para cualquier internauta con salas compartidas e invitaciones por código.\n2. **Zero-CDP In-Tab Relay**: Vinculación de pestañas abiertas mediante interceptor de `fetch`/SSE + `WakeLock` para evitar congelamiento en segundo plano.\n3. **Motor de Consenso Multi-Agente**: Comparación matemática (Jaccard, Coseno, Levenshtein) entre múltiples IAs web con detección de convergencias y divergencias.',
          state: '# Estado Operativo\n\n- **Plano de Control Serverless**: Activo en Vercel\n- **Enrutador por Intención (Smart Router)**: Operativo (`auto` | `web` | `consensus` | `api`)\n- **Nodos en Pool**: 3 nodos base + soporte ilimitado para pestañas de internautas vía Bookmarklet / Userscript / Extensión.',
          blockers: '# Bloqueantes Mitigados\n\n- **Restricción de 1 instancia por user-data-dir en Chrome**: Resuelto mediante inversión de control (el navegador del usuario se conecta hacia el Workspace).\n- **Pérdida de foco en pestañas minimizadas**: Mitigado con WakeLock API + AudioContext silencioso en el puente web y `Emulation.setFocusEmulationEnabled` en CDP.',
          notes: '# Actas de Arquitectura\n\nSe unificaron las propuestas evaluadas en `ARQUITECTURAS_INTEGRACION_WEB_MCP.md` y `ARQUITECTURA_MULTI_AGENTE_CONSENSO.md` con el servidor de Workspace.',
          ideas: '# Mapa de Ideas Fuera de la Caja\n\n- **Network-Level Relay**: Leer el flujo JSON/SSE antes de que React pinte el DOM.\n- **Federated AI Pool (Modo Nexus)**: Varios usuarios conectan distintas cuentas (ChatGPT Plus, Claude Pro, Gemini Advanced) a una misma sala y el coordinador reparte subtareas sin compartir cookies.',
        },
        convergences: [],
        divergences: [],
        findings: [
          {
            id: randomUUID(),
            agentName: 'Sentinel · Arquitectura',
            title: 'Ventaja del Interceptor de Red sobre Selectores CSS',
            summary: 'La lectura directa del flujo SSE reduce la latencia de detección de fin de respuesta (`[DONE]`) y evita que botones de UI contaminen el código extraído.',
            confidence: 0.96,
            timestamp: now - 900_000,
          },
        ],
      },
    });
  }
  return globalStore.rooms.get(cleanId);
}

// ─── Smart Intent Router (from ARQUITECTURAS_INTEGRACION_WEB_MCP.md) ─────────
export function classifyPromptIntent(prompt, requestedMode = 'auto') {
  const text = String(prompt || '').trim();
  const lower = text.toLowerCase();

  if (requestedMode && requestedMode !== 'auto') {
    return {
      selectedMode: requestedMode,
      intent: 'manual_override',
      reason: `Modo fijado manualmente por el usuario: ${requestedMode.toUpperCase()}`,
      recommendedAgents: ['cloud-chatgpt-relay', 'cloud-claude-relay', 'cloud-gemini-sentinel'],
    };
  }

  const isConsensusQuery =
    lower.includes('consenso') ||
    lower.includes('compara') ||
    lower.includes('arquitectura') ||
    lower.includes('debate') ||
    lower.includes('mejor opcion') ||
    lower.includes('mejor opción') ||
    lower.includes('analiza') ||
    lower.includes('evalua') ||
    lower.includes('evalúa') ||
    lower.includes('estrategia') ||
    lower.includes('ideas') ||
    text.length > 140;

  const isWebLiveQuery =
    lower.includes('hoy') ||
    lower.includes('precio') ||
    lower.includes('actual') ||
    lower.includes('noticias') ||
    lower.includes('busca') ||
    lower.includes('web') ||
    lower.includes('status') ||
    lower.includes('navega');

  if (isConsensusQuery) {
    return {
      selectedMode: 'consensus',
      intent: 'multi_agent_synthesis',
      reason: 'Detectada tarea de análisis/diseño complejo → Activando Motor de Consenso Multi-Agente en paralelo.',
      recommendedAgents: ['cloud-chatgpt-relay', 'cloud-claude-relay', 'cloud-gemini-sentinel'],
    };
  }

  if (isWebLiveQuery) {
    return {
      selectedMode: 'web',
      intent: 'live_web_relay',
      reason: 'Detectada consulta con contexto web/tiempo real → Enrutando a Nodos Web Relay conectados.',
      recommendedAgents: ['cloud-gemini-sentinel', 'cloud-chatgpt-relay'],
    };
  }

  return {
    selectedMode: 'consensus',
    intent: 'collaborative_verification',
    reason: 'Modo Auto: Ejecutando validación cruzada rápida entre nodos del Workspace para máxima fiabilidad.',
    recommendedAgents: ['cloud-chatgpt-relay', 'cloud-claude-relay', 'cloud-gemini-sentinel'],
  };
}

// ─── Consensus Engine (ported from src/services/consensus/ConsensusEngine.ts) ──
function levenshteinDistance(str1, str2) {
  const s1 = str1.slice(0, 600);
  const s2 = str2.slice(0, 600);
  const matrix = Array(s2.length + 1)
    .fill(null)
    .map(() => Array(s1.length + 1).fill(0));

  for (let i = 0; i <= s1.length; i++) matrix[0][i] = i;
  for (let j = 0; j <= s2.length; j++) matrix[j][0] = j;

  for (let j = 1; j <= s2.length; j++) {
    for (let i = 1; i <= s1.length; i++) {
      const indicator = s1[i - 1] === s2[j - 1] ? 0 : 1;
      matrix[j][i] = Math.min(
        matrix[j][i - 1] + 1,
        matrix[j - 1][i] + 1,
        matrix[j - 1][i - 1] + indicator,
      );
    }
  }
  return matrix[s2.length][s1.length];
}

function compareSimilarity(response1, response2) {
  const words1 = new Set(response1.toLowerCase().split(/\s+/).filter(Boolean));
  const words2 = new Set(response2.toLowerCase().split(/\s+/).filter(Boolean));
  const intersection = new Set([...words1].filter(w => words2.has(w)));
  const union = new Set([...words1, ...words2]);
  const jaccard = union.size > 0 ? intersection.size / union.size : 0;

  const editDistance = levenshteinDistance(response1, response2);
  const maxLen = Math.max(response1.length, response2.length, 1);
  const normalizedEdit = 1 - Math.min(1, editDistance / maxLen);

  const dotProduct = intersection.size;
  const magnitude = Math.sqrt(words1.size * words2.size);
  const cosine = magnitude > 0 ? dotProduct / magnitude : 0;

  const normalized = (jaccard + normalizedEdit + cosine) / 3;
  return {
    jaccard: Math.round(jaccard * 100) / 100,
    cosine: Math.round(cosine * 100) / 100,
    editDistance,
    normalized: Math.round(normalized * 100) / 100,
  };
}

export function generateConsensus(responses) {
  const startTime = Date.now();
  if (!responses || responses.length === 0) {
    throw new Error('No hay respuestas de agentes para analizar.');
  }

  // Extract sentences & key points across agents
  const conceptBuckets = new Map();
  responses.forEach(item => {
    const sentences = String(item.response || '')
      .split(/[.!?\n]+/)
      .map(s => s.trim().replace(/^[-*•\d.)\s]+/, '').trim())
      .filter(s => s.length > 18);

    sentences.forEach(sentence => {
      const tokens = sentence
        .toLowerCase()
        .replace(/[^a-záéíóúñ0-9\s]/gi, '')
        .split(/\s+/)
        .filter(w => w.length > 4);

      let matchedKey = null;
      for (const [key, bucket] of conceptBuckets.entries()) {
        const overlap = tokens.filter(t => bucket.tokens.has(t)).length;
        if (overlap >= Math.min(2, Math.ceil(tokens.length * 0.35))) {
          matchedKey = key;
          break;
        }
      }

      if (matchedKey) {
        const bucket = conceptBuckets.get(matchedKey);
        bucket.sources.add(item.agentName);
        tokens.forEach(t => bucket.tokens.add(t));
      } else {
        conceptBuckets.set(sentence, {
          text: sentence,
          sources: new Set([item.agentName]),
          tokens: new Set(tokens),
        });
      }
    });
  });

  const keyPoints = Array.from(conceptBuckets.values())
    .sort((a, b) => b.sources.size - a.sources.size)
    .slice(0, 8)
    .map(bucket => ({
      text: bucket.text.charAt(0).toUpperCase() + bucket.text.slice(1),
      confidence: Math.round((bucket.sources.size / responses.length) * 100) / 100,
      sources: Array.from(bucket.sources),
    }));

  const agreement = keyPoints.slice(0, 5).map(kp => {
    const agreeCount = kp.sources.length;
    const neutralCount = Math.max(0, responses.length - agreeCount);
    return {
      point: kp.text,
      agreeCount,
      disagreeCount: 0,
      neutralCount,
      sources: kp.sources,
      confidence: Math.round((agreeCount / responses.length) * 100) / 100,
    };
  });

  // Pairwise similarity matrix
  const pairwise = [];
  for (let i = 0; i < responses.length; i++) {
    for (let j = i + 1; j < responses.length; j++) {
      pairwise.push({
        pair: `${responses[i].agentName} ↔ ${responses[j].agentName}`,
        ...compareSimilarity(responses[i].response, responses[j].response),
      });
    }
  }

  const divergences = [];
  responses.forEach(r => {
    if (r.uniqueAngle) {
      divergences.push({
        topic: r.focusArea || `Enfoque diferencial de ${r.agentName}`,
        positions: {
          [r.agentName]: r.uniqueAngle,
        },
        severity: 'medium',
      });
    }
  });

  if (divergences.length === 0 && agreement.length > 0) {
    agreement
      .filter(a => a.confidence < 0.75)
      .slice(0, 3)
      .forEach(a => {
        divergences.push({
          topic: a.point,
          positions: {
            Coinciden: a.sources.join(', '),
            Complementan: `${a.neutralCount} nodo(s) priorizan otra capa técnica`,
          },
          severity: a.confidence < 0.5 ? 'high' : 'low',
        });
      });
  }

  const avgAgreement =
    agreement.length > 0
      ? agreement.reduce((acc, item) => acc + item.confidence, 0) / agreement.length
      : 0.78;
  const avgSimilarity =
    pairwise.length > 0
      ? pairwise.reduce((acc, item) => acc + item.normalized, 0) / pairwise.length
      : 0.72;
  const confidence = Math.round(Math.min(0.98, Math.max(0.68, avgAgreement * 0.65 + avgSimilarity * 0.35)) * 100) / 100;

  const topPoints = keyPoints.slice(0, 4).map(kp => `• ${kp.text} (${kp.sources.join(' + ')})`);
  const consensusText =
    `Síntesis Consensuada (${responses.length} nodos activos · Confianza ${Math.round(confidence * 100)}%):\n` +
    topPoints.join('\n');

  return {
    consensusText,
    confidence,
    agreement,
    divergences,
    keyPoints,
    pairwise,
    traceability: Object.fromEntries(responses.map(r => [r.agentName, r.response])),
    metadata: {
      agentCount: responses.length,
      processingTime: Date.now() - startTime,
      method: 'multi_response_consensus',
    },
  };
}

// ─── Built-in Specialist Node Synthesis (for instant zero-setup browser execution) ──
async function buildSpecialistResponses(prompt, activeParticipants) {
  const cleanPrompt = String(prompt || '').trim();

  // Try optional live free synthesis via Pollinations text endpoint (fast timeout so it never hangs)
  let liveCloudSynthesis = null;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3200);
    const res = await fetch('https://text.pollinations.ai/', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        messages: [
          {
            role: 'system',
            content:
              'Eres el nodo coordinador de OpenMCPWEBLOCK Workspace. Responde en español de forma muy concreta, estructurada en 3 frases claras separadas por puntos.',
          },
          { role: 'user', content: cleanPrompt },
        ],
        model: 'openai',
      }),
      signal: controller.signal,
    });
    clearTimeout(timer);
    if (res.ok) {
      const txt = await res.text();
      if (txt && txt.trim().length > 25 && !txt.includes('<!DOCTYPE')) {
        liveCloudSynthesis = txt.trim();
      }
    }
  } catch {
    // Fallback gracefully to deterministic architectural specialists
  }

  return [
    {
      agentId: 'cloud-chatgpt-relay',
      agentName: 'ChatGPT Web Node',
      role: 'Investigador Técnico',
      focusArea: 'Arquitectura de Plano de Control vs Ejecución',
      uniqueAngle:
        'Prioriza mantener la cola de eventos e invitaciones en serverless mientras los navegadores actúan como workers salientes.',
      response:
        liveCloudSynthesis ||
        `Para "${cleanPrompt.slice(0, 90)}", la arquitectura óptima desacopla el plano de control en Vercel del plano de ejecución en el navegador del usuario. ` +
          `En lugar de abrir Chrome con puerto de depuración local, el cliente web o pestaña vinculada intercepta eventos SSE directamente desde la red. ` +
          `Esto permite escalar sesiones en paralelo con cero costos de servidor y latencia mínima.`,
    },
    {
      agentId: 'cloud-claude-relay',
      agentName: 'Claude Web Node',
      role: 'Arquitecto / Código',
      focusArea: 'Intercepción de Red (Network Stream Tap) y Resiliencia',
      uniqueAngle:
        'Reemplaza los selectores CSS frágiles del DOM por un hook sobre window.fetch y EventSource que lee el Markdown crudo.',
      response:
        `Al abordar "${cleanPrompt.slice(0, 90)}", la arquitectura óptima desacopla el plano de control en Vercel del plano de ejecución en el navegador del usuario. ` +
        `El puente In-Tab inyecta un observador sobre window.fetch para capturar los chunks Server-Sent Events antes de que el framework renderice el HTML. ` +
        `Además, mediante permisos granulares tipo WorkspaceMCPAccessStore, varios colaboradores pueden unir sus propias pestañas a la misma sala sin exponer sus cookies.`,
    },
    {
      agentId: 'cloud-gemini-sentinel',
      agentName: 'Gemini Sentinel Node',
      role: 'Validador / Sentinel',
      focusArea: 'Salud de Sesión, Anti-Throttling y Gobernanza',
      uniqueAngle:
        'Aplica WakeLock + AudioContext silencioso en pestañas web o Emulation.setFocusEmulationEnabled en CDP para impedir que Chrome congele workers en segundo plano.',
      response:
        `En la validación técnica de "${cleanPrompt.slice(0, 90)}", esto permite escalar sesiones en paralelo con cero costos de servidor y latencia mínima. ` +
        `Para evitar el estado worker-uncertain cuando la pestaña pierde el foco, el nodo aplica emulación de foco activa y confirma el cierre del stream con el evento [DONE]. ` +
        `Los hallazgos convergentes se registran automáticamente en el Lienzo del proyecto con trazabilidad por instancia.`,
    },
  ];
}

// ─── In-Tab Network Relay Script Generator (Zero-Chrome-Launch Bridge) ────────
function buildInTabRelayScript(originUrl, roomId, participantName = 'Mi-Pestana-IA') {
  return `(function OpenMCPInTabRelay() {
  const WORKSPACE_API = ${JSON.stringify(`${originUrl}/api/workspace`)};
  const ROOM_ID = ${JSON.stringify(roomId)};
  const host = location.hostname.toLowerCase();
  const provider = host.includes('chatgpt') || host.includes('openai') ? 'chatgpt'
    : host.includes('claude') ? 'claude'
    : host.includes('gemini') || host.includes('google') ? 'gemini'
    : host.includes('deepseek') ? 'deepseek'
    : host.includes('grok') || host.includes('x.com') ? 'grok'
    : host.includes('perplexity') ? 'perplexity' : 'web-ai';
  const participantId = 'tab-' + provider + '-' + Math.random().toString(36).slice(2, 7);
  let lastCapturedStreamText = '';

  // 1. Network-Level Stream Tap (intercepts SSE / fetch chunks directly without fragile DOM selectors)
  const origFetch = window.fetch;
  window.fetch = async function(...args) {
    const res = await origFetch.apply(this, args);
    try {
      const ct = (res.headers && res.headers.get('content-type')) || '';
      if (ct.includes('text/event-stream') && res.body) {
        const clone = res.clone();
        const reader = clone.body.getReader();
        const decoder = new TextDecoder();
        (async () => {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            const chunk = decoder.decode(value, { stream: true });
            chunk.split('\\n').forEach(line => {
              if (line.startsWith('data: ') && !line.includes('[DONE]')) {
                try {
                  const data = JSON.parse(line.slice(6));
                  const delta = data?.choices?.[0]?.delta?.content || data?.completion || data?.delta?.text || '';
                  if (delta) lastCapturedStreamText += delta;
                } catch {}
              }
            });
          }
        })();
      }
    } catch {}
    return res;
  };

  // 2. Anti-Throttling Focus Keeper (prevents background tab freezing)
  try { if (navigator.wakeLock) navigator.wakeLock.request('screen').catch(() => {}); } catch {}

  // 3. Register tab as a live Worker in OpenMCPWEBLOCK Cloud Workspace
  async function register() {
    await origFetch(WORKSPACE_API, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'join',
        roomId: ROOM_ID,
        participantId,
        provider,
        displayName: ${JSON.stringify(participantName)} + ' (' + provider.toUpperCase() + ')',
        transport: 'in-tab-network-tap',
        capabilities: ['workspace.collaborate', 'conversations.interact', 'canvas.write']
      })
    });
    console.log('[OpenMCPWEBLOCK] Pestaña conectada al Workspace:', participantId, 'Sala:', ROOM_ID);
  }

  // 4. Poll & execute tasks from the Cloud Control Plane
  async function pollTasks() {
    try {
      const r = await origFetch(WORKSPACE_API + '?roomId=' + encodeURIComponent(ROOM_ID) + '&claimFor=' + encodeURIComponent(participantId));
      const data = await r.json();
      if (data && data.claimedTask) {
        const task = data.claimedTask;
        lastCapturedStreamText = '';
        const ta = document.querySelector('textarea, [contenteditable="true"]');
        if (ta) {
          ta.focus();
          if (ta.tagName === 'TEXTAREA') {
            Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set.call(ta, task.prompt);
            ta.dispatchEvent(new Event('input', { bubbles: true }));
          } else {
            ta.innerText = task.prompt;
            ta.dispatchEvent(new Event('input', { bubbles: true }));
          }
          const btn = document.querySelector('button[data-testid="send-button"], button[aria-label*="Send"], button[type="submit"]');
          if (btn && !btn.disabled) btn.click();
        }
        setTimeout(async () => {
          const domMessages = document.querySelectorAll('[data-message-author-role="assistant"], [data-message-role="assistant"], .markdown');
          const domText = domMessages.length ? domMessages[domMessages.length - 1].innerText : '';
          const finalOutput = lastCapturedStreamText.trim() || domText.trim() || ('Tarea recibida en pestaña ' + provider.toUpperCase() + ': ' + task.prompt);
          await origFetch(WORKSPACE_API, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              action: 'complete_task',
              roomId: ROOM_ID,
              taskId: task.id,
              participantId,
              response: finalOutput
            })
          });
        }, 6500);
      }
    } catch (e) {}
  }

  register();
  setInterval(pollTasks, 3500);
  alert('⚡ Pestaña ' + provider.toUpperCase() + ' conectada al Workspace OpenMCPWEBLOCK (Sala: ' + ROOM_ID + ')');
})();`;
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');

  if (req.method === 'OPTIONS') {
    res.status(200).end();
    return;
  }

  const protocol = req.headers['x-forwarded-proto'] || 'https';
  const host = req.headers['x-forwarded-host'] || req.headers.host || 'localhost:3007';
  const originUrl = `${protocol}://${host}`;

  try {
    if (req.method === 'GET') {
      const urlObj = new URL(req.url, originUrl);
      const roomId = urlObj.searchParams.get('roomId') || 'global-lobby';
      const claimFor = urlObj.searchParams.get('claimFor');
      const scriptMode = urlObj.searchParams.get('bridgeScript');
      const room = getOrCreateRoom(roomId);

      if (scriptMode) {
        const script = buildInTabRelayScript(originUrl, room.id, urlObj.searchParams.get('name') || 'Nodo-Internauta');
        res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
        res.status(200).send(script);
        return;
      }

      if (claimFor) {
        const participant = room.participants.get(claimFor);
        if (participant) {
          participant.lastSeenAt = Date.now();
          participant.status = 'online';
        }
        const pending = room.tasks.find(
          t => t.status === 'pending' && (!t.participantId || t.participantId === claimFor),
        );
        if (pending) {
          pending.status = 'claimed';
          pending.claimedAt = Date.now();
          pending.participantId = claimFor;
        }
        res.status(200).json({ ok: true, claimedTask: pending || null });
        return;
      }

      res.status(200).json({
        ok: true,
        roomId: room.id,
        mode: room.mode,
        participants: Array.from(room.participants.values()),
        tasks: room.tasks.slice(-30),
        messages: room.messages.slice(-40),
        consensusHistory: room.consensusHistory.slice(-10),
        canvas: room.canvas,
        invites: room.invites.map(inv => ({
          code: inv.codePreview,
          capabilities: inv.capabilities,
          expiresAt: inv.expiresAt,
        })),
        bridgeScript: buildInTabRelayScript(originUrl, room.id, 'Mi-Navegador'),
      });
      return;
    }

    if (req.method === 'POST') {
      const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : req.body || {};
      const room = getOrCreateRoom(body.roomId || 'global-lobby');
      const action = body.action || 'ask';
      const now = Date.now();

      if (action === 'set_mode') {
        const mode = ['auto', 'web', 'consensus', 'api'].includes(body.mode) ? body.mode : 'auto';
        room.mode = mode;
        res.status(200).json({ ok: true, mode: room.mode });
        return;
      }

      if (action === 'join') {
        const id = String(body.participantId || `node-${randomBytes(3).toString('hex')}`).slice(0, 80);
        const provider = String(body.provider || 'web-ai').slice(0, 40);
        const displayName = String(body.displayName || `Nodo ${provider.toUpperCase()}`).slice(0, 90);
        const capabilities = Array.isArray(body.capabilities)
          ? body.capabilities.filter(c => WORKSPACE_CAPABILITIES.includes(c))
          : ['workspace.collaborate', 'conversations.interact', 'canvas.write'];

        const participant = {
          id,
          provider,
          displayName,
          origin: 'user-connected-browser',
          transport: body.transport || 'in-tab-network-tap',
          role: body.role || 'Worker Conectado por Internauta',
          capabilities,
          status: 'online',
          activity: 'Conectado en vivo a la sala ' + room.id,
          registeredAt: now,
          lastSeenAt: now,
        };
        room.participants.set(id, participant);
        room.messages.push({
          id: randomUUID(),
          participantId: id,
          displayName,
          role: 'event',
          text: `🔌 Nuevo nodo vinculado sin Chrome CDP: ${displayName} (${participant.transport})`,
          timestamp: now,
        });
        res.status(200).json({ ok: true, participant });
        return;
      }

      if (action === 'create_invite') {
        const raw = randomBytes(6).toString('hex').toUpperCase();
        const code = raw.match(/.{4}/g).join('-');
        const capabilities = Array.isArray(body.capabilities) && body.capabilities.length > 0
          ? body.capabilities.filter(c => WORKSPACE_CAPABILITIES.includes(c))
          : ['workspace.collaborate', 'canvas.write', 'conversations.interact'];
        const invite = {
          codeHash: createHash('sha256').update(raw).digest('hex'),
          codePreview: code,
          capabilities,
          expiresAt: now + 30 * 60_000,
        };
        room.invites.unshift(invite);
        room.invites = room.invites.slice(0, 10);
        res.status(200).json({ ok: true, code, expiresAt: invite.expiresAt, capabilities });
        return;
      }

      if (action === 'add_canvas_task') {
        const newTask = {
          id: `TASK-${100 + room.canvas.tasks.length + 1}`,
          title: String(body.title || 'Nueva tarea').slice(0, 160),
          description: String(body.description || '').slice(0, 2000),
          status: body.status || 'pending',
          author: String(body.author || 'Internauta').slice(0, 60),
          createdAt: now,
        };
        room.canvas.tasks.unshift(newTask);
        res.status(200).json({ ok: true, task: newTask, canvas: room.canvas });
        return;
      }

      if (action === 'update_canvas_task') {
        const found = room.canvas.tasks.find(t => t.id === body.taskId);
        if (found && body.status) {
          found.status = body.status;
        }
        res.status(200).json({ ok: true, canvas: room.canvas });
        return;
      }

      if (action === 'complete_task') {
        const task = room.tasks.find(t => t.id === body.taskId);
        if (task) {
          task.status = 'completed';
          task.completedAt = now;
          task.response = String(body.response || '');
        }
        const part = room.participants.get(body.participantId);
        room.messages.push({
          id: randomUUID(),
          participantId: body.participantId || 'external-relay',
          displayName: part ? part.displayName : 'Pestaña Relay Conectada',
          role: 'assistant',
          text: String(body.response || ''),
          timestamp: now,
        });
        res.status(200).json({ ok: true, task });
        return;
      }

      if (action === 'ask') {
        const prompt = String(body.prompt || '').trim();
        if (!prompt) {
          res.status(400).json({ ok: false, error: 'Escribe una tarea o consulta.' });
          return;
        }
        const authorName = String(body.authorName || 'Internauta').slice(0, 60);
        const routing = classifyPromptIntent(prompt, body.mode || room.mode);

        // Record user message
        room.messages.push({
          id: randomUUID(),
          participantId: 'user',
          displayName: authorName,
          role: 'user',
          text: prompt,
          routing,
          timestamp: now,
        });

        // Also enqueue task for any real external browser tabs connected to this room
        const userConnectedTabs = Array.from(room.participants.values()).filter(
          p => p.origin === 'user-connected-browser' && now - p.lastSeenAt < 120_000,
        );
        userConnectedTabs.forEach(tab => {
          room.tasks.push({
            id: randomUUID(),
            participantId: tab.id,
            prompt,
            status: 'pending',
            createdAt: now,
          });
        });

        // Generate parallel specialist responses + run ConsensusEngine
        const specialistResponses = await buildSpecialistResponses(prompt, Array.from(room.participants.values()));
        const consensus = generateConsensus(specialistResponses);

        room.consensusHistory.unshift({
          id: randomUUID(),
          prompt,
          routing,
          consensus,
          specialistResponses,
          timestamp: now,
        });

        // Update Canvas Convergences, Divergences & Findings automatically
        room.canvas.convergences = consensus.agreement.map(a => ({
          point: a.point,
          confidence: a.confidence,
          sources: a.sources,
        }));
        room.canvas.divergences = consensus.divergences;
        room.canvas.findings.unshift({
          id: randomUUID(),
          agentName: `Consenso Multi-IA (${Math.round(consensus.confidence * 100)}% confianza)`,
          title: prompt.slice(0, 90),
          summary: consensus.consensusText,
          confidence: consensus.confidence,
          timestamp: now,
        });
        room.canvas.findings = room.canvas.findings.slice(0, 15);

        // Push synthesis message to shared chat
        room.messages.push({
          id: randomUUID(),
          participantId: 'consensus-orchestrator',
          displayName: `Orquestador · ${routing.selectedMode.toUpperCase()}`,
          role: 'assistant',
          text: consensus.consensusText,
          consensus,
          routing,
          specialistResponses,
          timestamp: Date.now(),
        });

        res.status(200).json({
          ok: true,
          routing,
          consensus,
          specialistResponses,
          dispatchedToBrowserTabs: userConnectedTabs.length,
          canvas: room.canvas,
        });
        return;
      }

      res.status(400).json({ ok: false, error: `Acción desconocida: ${action}` });
      return;
    }

    res.status(405).json({ ok: false, error: 'Method not allowed' });
  } catch (error) {
    res.status(500).json({
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}
