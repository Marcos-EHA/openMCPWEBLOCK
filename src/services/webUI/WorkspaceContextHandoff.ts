import { prepareHistoryText } from './chatHistoryRedaction.js'

export type HandoffTargetKind = 'instance-bar' | 'coordinator-bar' | 'sentinel' | 'lienzo'
export type HandoffMode =
  | 'compact-bar'
  | 'subagent-brief'
  | 'clean-harvest'
  | 'sentinel-digest'
  | 'sentinel-verify'
  | 'canvas-brief'
  | 'full'

export interface CleanSubagentHarvest {
  hasAssistantReply: boolean
  cleanReply: string
  lastUserPrompt: string
  referencedPaths: string[]
  fidelityBadge: string
  rawAssistantChars: number
  cleanChars: number
  strippedProtocolBlocks: number
}

export interface HandoffObservedMessage {
  role: 'user' | 'assistant'
  text: string
}

export interface HandoffChatHistoryMessage {
  id?: string
  role: 'user' | 'assistant' | 'status' | 'error' | 'system'
  text: string
  timestamp?: number
  delivery?: 'submitted' | 'unknown' | 'not-sent' | 'verified'
  responseState?: 'complete' | 'truncated' | 'pending' | 'indeterminate' | 'failed'
  exchangeId?: string
  model?: string
}

export interface HandoffJournalTurn {
  id?: string
  timestamp: string
  role?: 'user' | 'assistant' | 'system'
  source?: string
  summary: string
  content?: string
}

export interface HandoffLienzoTask {
  id: string
  title: string
  status: 'pending' | 'in_progress' | 'completed' | 'blocked' | 'review'
  assignedTo?: string
  notes?: string
  description?: string
  updatedBy?: string
}

export interface HandoffLienzoBlocker {
  id: string
  title: string
  detail?: string
  description?: string
  status?: string
}

export interface HandoffBuildOptions {
  mode?: HandoffMode | string
  targetInstanceId?: string
  targetPlatformName?: string
  targetRole?: string
  objective?: string
  maxChars?: number
}

export interface HandoffBuildInput {
  instanceId: string
  label: string
  platformId: string
  role: 'master' | 'worker' | 'coordinator' | 'local' | 'sentinel' | string
  status: string
  model?: string
  activeConversationId?: string
  activeConversationTitle?: string
  activeUrl?: string
  capturedAt?: string
  /** Mensajes literales observados en el DOM de la sesión web (hasta 30 msgs, 3000 chars c/u) */
  observedMessages?: HandoffObservedMessage[]
  /** Historial previo del snapshot anterior para detectar compactación o cambio de chat */
  previousObservedMessages?: HandoffObservedMessage[]
  previousConversationId?: string
  /** Historial de envíos/respuestas desde la tarjeta del Workspace */
  workspaceChatMessages?: HandoffChatHistoryMessage[]
  /** Turnos del diario de contexto (incluye llamadas a herramientas / eventos) */
  journalTurns?: HandoffJournalTurn[]
  /** Tareas propias de esta instancia en el Lienzo del proyecto */
  lienzoTasks?: HandoffLienzoTask[]
  /** Tareas activas de OTRAS instancias en el Lienzo para detectar solapamiento de archivos */
  sharedActiveTasks?: HandoffLienzoTask[]
  /** Bloqueos propios reportados en el Lienzo */
  lienzoBlockers?: HandoffLienzoBlocker[]
  /** Objetivo o instrucción adicional al transferir a otra instancia */
  handoffGoal?: string
  /** Destino del paquete para ajustar el presupuesto de caracteres */
  targetKind?: HandoffTargetKind
  targetInstanceId?: string
  targetPlatformName?: string
  targetRole?: string
  /** Presupuesto máximo explícito (por defecto: 7400 para barras de instancia, 3750 para Sentinel) */
  maxChars?: number
}

export interface HandoffPackageResult {
  /** Paquete estructurado listo para inyectarse en la barra de otra instancia o en Sentinel */
  text: string
  packageText: string
  /** Longitud total del paquete generado */
  charCount: number
  /** Resumen ejecutivo corto para publicar en el Lienzo o mostrar en la UI */
  summary: string
  fidelitySummary: string
  /** Título acotado (<=160 chars) listo para POST /api/workspace/canvas/tasks */
  canvasTitle: string
  /** Descripción acotada (<=2950 chars) lista para POST /api/workspace/canvas/tasks */
  canvasDescription: string
  /** Advertencia de alcance y coordinación para publicar en el Lienzo */
  scopeNotice: string
  /** Archivos o rutas detectadas en la actividad reciente de la instancia */
  referencedPaths: string[]
  /** Archivos referenciados por esta instancia que también aparecen en tareas activas de otras instancias */
  overlappingPaths: string[]
  /** Cosecha limpia de la última respuesta del asistente sin trazas de herramientas ni ruido intermedio */
  cleanHarvest?: CleanSubagentHarvest
  /** Metadatos de fidelidad para que ni el usuario ni el modelo receptor se confundan */
  fidelity: {
    totalMessagesIncluded: number
    literalCompleteCount: number
    summarizedInPackageCount: number
    truncatedAtCaptureCount: number
    windowClipped: boolean
    compactionDetected: boolean
    compactionDropCount: number
    uncertainExchangeCount: number
    sanitizedProtocolBlocks: number
  }
}

const CAPTURE_CHAR_LIMIT = 3000
const CAPTURE_MESSAGE_WINDOW = 30

/**
 * Neutraliza bloques de protocolo de herramientas (<function_result>, function_call_start, etc.)
 * dentro del historial transferido para que el observador DOM (SuperAssistant) o el modelo
 * receptor NO los re-ejecuten ni los confundan con una invocación en vivo.
 */
export function sanitizeTextForCrossModelHandoff(rawText: string): {
  text: string
  sanitizedCount: number
} {
  let sanitizedCount = 0
  const prepared = prepareHistoryText(rawText || '', 8000)
  let text = prepared.cut && !prepared.withheld
    ? prepared.text + ' [RECORTADO AL REDACTAR · 4000 chars analizados]'
    : prepared.text

  const patterns: Array<[RegExp, string]> = [
    [/<\s*function_result\b([^>]*)>/gi, '[HISTORIAL_FUNCTION_RESULT$1]'],
    [/<\s*\/\s*function_result\s*>/gi, '[/HISTORIAL_FUNCTION_RESULT]'],
    [/<\s*function_calls\b([^>]*)>/gi, '[HISTORIAL_FUNCTION_CALLS$1]'],
    [/<\s*\/\s*function_calls\s*>/gi, '[/HISTORIAL_FUNCTION_CALLS]'],
    [/<\s*invoke\b([^>]*)>/gi, '[HISTORIAL_INVOKE$1]'],
    [/<\s*\/\s*invoke\s*>/gi, '[/HISTORIAL_INVOKE]'],
    [
      new RegExp('"type"\\s*:\\s*"' + 'function_call_' + 'start"', 'g'),
      '"type":"historical_call_start"',
    ],
    [
      new RegExp('"type"\\s*:\\s*"' + 'function_call_' + 'end"', 'g'),
      '"type":"historical_call_end"',
    ],
  ]

  for (const [regex, replacement] of patterns) {
    text = text.replace(regex, (...args) => {
      sanitizedCount += 1
      if (replacement.includes('$1') && typeof args[1] === 'string') {
        return replacement.replace('$1', args[1])
      }
      return replacement
    })
  }

  return { text: text.trim(), sanitizedCount }
}

/** Alias de compatibilidad usado por WebSessionContextAggregator */
export const sanitizeHistoricalProtocolMarkers = sanitizeTextForCrossModelHandoff

/**
 * Extrae rutas de archivos del proyecto mencionadas en los mensajes o turnos recientes
 * para declarar alcance en el Lienzo y evitar ediciones pisadas entre instancias.
 */
export function extractReferencedPaths(texts: string[] | string): string[] {
  const list = Array.isArray(texts) ? texts : [texts]
  const found = new Set<string>()
  const pathRegex =
    /(?:^|[\s`'"(])((?:src|chrome-extension|scripts|tests|docs)\/[A-Za-z0-9_./-]+\.[A-Za-z0-9]+|[A-Za-z0-9_-]+\.(?:ts|tsx|js|mjs|json|css|html|md))(?=$|[\s`'":),.;])/g

  for (const raw of list) {
    if (!raw) continue
    let match: RegExpExecArray | null
    pathRegex.lastIndex = 0
    while ((match = pathRegex.exec(raw)) !== null) {
      const candidate = match[1]?.trim()
      if (candidate && candidate.length >= 4 && !candidate.startsWith('http')) {
        found.add(candidate.replace(/\\/g, '/'))
      }
      if (found.size >= 12) break
    }
    if (found.size >= 12) break
  }
  return [...found]
}

/**
 * Extrae únicamente la respuesta limpia más reciente del asistente (estilo Subagente Antigravity),
 * eliminando bloques de invocación de herramientas (jsonl / historical_call / function_result)
 * y ruido de protocolo para no contaminar ni sobrecargar a la instancia receptora o a Sentinel.
 */
export function extractCleanSubagentResponse(
  turns: Array<{
    role?: HandoffChatHistoryMessage['role']
    text: string
    delivery?: HandoffChatHistoryMessage['delivery']
    responseState?: HandoffChatHistoryMessage['responseState']
  }>,
  maxCleanChars = 2400,
): CleanSubagentHarvest {
  let lastAssistantTurn: (typeof turns)[number] | undefined
  let lastUserPrompt = ''

  for (let i = turns.length - 1; i >= 0; i--) {
    const t = turns[i]
    if (!t?.text?.trim()) continue
    if (!lastAssistantTurn && t.role === 'assistant') {
      lastAssistantTurn = t
    } else if (t.role === 'user' && !lastUserPrompt) {
      lastUserPrompt = sanitizeTextForCrossModelHandoff(t.text).text
      if (lastAssistantTurn) break
    }
  }

  if (!lastAssistantTurn) {
    return {
      hasAssistantReply: false,
      cleanReply: '',
      lastUserPrompt: lastUserPrompt.slice(0, 600),
      referencedPaths: extractReferencedPaths(lastUserPrompt ? [lastUserPrompt] : []),
      fidelityBadge: '[SIN RESPUESTA DEL ASISTENTE AÚN]',
      rawAssistantChars: 0,
      cleanChars: 0,
      strippedProtocolBlocks: 0,
    }
  }

  const rawText = lastAssistantTurn.text || ''
  const { text: sanitized, sanitizedCount } = sanitizeTextForCrossModelHandoff(rawText)
  let strippedProtocolBlocks = sanitizedCount

  // Eliminar bloques fenced ```jsonl ... ``` o ```json ... ``` que contengan llamadas a herramientas
  const callMarkerA = 'function_call_' + 'start'
  const callMarkerB = 'historical_call_' + 'start'
  let cleaned = sanitized.replace(/```(?:jsonl|json)?\s*([\s\S]*?)```/gi, (full, inner: string) => {
    if (
      inner.includes(callMarkerA) ||
      inner.includes(callMarkerB) ||
      inner.includes('"call_id"') ||
      inner.includes('[HISTORIAL_')
    ) {
      strippedProtocolBlocks += 1
      return ''
    }
    return full
  })

  // Eliminar bloques [HISTORIAL_FUNCTION_RESULT]...[/HISTORIAL_FUNCTION_RESULT] o similares
  cleaned = cleaned.replace(
    /\[HISTORIAL_FUNCTION_(?:RESULT|CALLS)[^\]]*\][\s\S]*?\[\/HISTORIAL_FUNCTION_(?:RESULT|CALLS)\]/gi,
    () => {
      strippedProtocolBlocks += 1
      return ''
    },
  )

  // Eliminar líneas sueltas de JSONL de invocación de herramientas que no estuvieran en bloque fenced
  cleaned = cleaned
    .split('\n')
    .filter(line => {
      const trimmed = line.trim()
      if (
        trimmed.startsWith('{') &&
        (trimmed.includes(callMarkerA) ||
          trimmed.includes(callMarkerB) ||
          trimmed.includes('"function_call_' + 'end"') ||
          trimmed.includes('"historical_call_' + 'end"'))
      ) {
        strippedProtocolBlocks += 1
        return false
      }
      return true
    })
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()

  // Si el subagente incluyó un marcador explícito de ### RESPUESTA LIMPIA, priorizar desde ahí
  const explicitCleanHeader = cleaned.match(
    /(?:^|\n)(#{1,4}\s*(?:RESPUESTA\s+LIMPIA|CONCLUSI[ÓO]N\s+FINAL|REPORTE\s+DE\s+SUBAGENTE)\b[\s\S]*)$/i,
  )
  if (explicitCleanHeader && explicitCleanHeader[1] && explicitCleanHeader[1].trim().length >= 60) {
    cleaned = explicitCleanHeader[1].trim()
  }

  if (!cleaned) {
    cleaned = sanitized.trim()
  }

  const isSummarized = cleaned.length > maxCleanChars
  const finalClean = isSummarized
    ? `${cleaned.slice(0, Math.floor(maxCleanChars * 0.7)).trimEnd()}\n[... ${cleaned.length - maxCleanChars} caracteres intermedios omitidos ...]\n${cleaned.slice(cleaned.length - Math.floor(maxCleanChars * 0.25)).trimStart()}`
    : cleaned

  const fidelityBadge = buildMessageFidelityBadge(
    lastAssistantTurn,
    isSummarized
      ? { summarizedInPackage: true, keptChars: finalClean.length, originalChars: cleaned.length }
      : undefined,
  )

  const referencedPaths = extractReferencedPaths([rawText, lastUserPrompt])

  return {
    hasAssistantReply: true,
    cleanReply: finalClean,
    lastUserPrompt: lastUserPrompt.slice(0, 600),
    referencedPaths,
    fidelityBadge,
    rawAssistantChars: rawText.length,
    cleanChars: finalClean.length,
    strippedProtocolBlocks,
  }
}

/**
 * Detecta si una sesión web sufrió compactación o recorte comparando el snapshot actual
 * con el snapshot anterior de la misma conversación.
 */
export function detectConversationCompaction(
  currentMessages: HandoffObservedMessage[],
  previousMessages?: HandoffObservedMessage[],
  currentConversationId?: string,
  previousConversationId?: string,
): { compactionDetected: boolean; compactionDropCount: number } {
  if (!previousMessages || previousMessages.length === 0) {
    return { compactionDetected: false, compactionDropCount: 0 }
  }
  if (
    currentConversationId &&
    previousConversationId &&
    currentConversationId !== previousConversationId
  ) {
    return { compactionDetected: false, compactionDropCount: 0 }
  }
  if (currentMessages.length < previousMessages.length) {
    return {
      compactionDetected: true,
      compactionDropCount: previousMessages.length - currentMessages.length,
    }
  }
  return { compactionDetected: false, compactionDropCount: 0 }
}

function isMessageCutAtCapture(msg: {
  text: string
  responseState?: HandoffChatHistoryMessage['responseState']
}): boolean {
  return msg.responseState === 'truncated' || (msg.text || '').length >= CAPTURE_CHAR_LIMIT
}

function isMessageUncertain(msg: {
  role?: HandoffChatHistoryMessage['role']
  delivery?: HandoffChatHistoryMessage['delivery']
  responseState?: HandoffChatHistoryMessage['responseState']
}): boolean {
  if (msg.role === 'error') return true
  if (msg.delivery === 'not-sent' || msg.delivery === 'unknown') return true
  if (
    msg.responseState === 'indeterminate' ||
    msg.responseState === 'failed' ||
    msg.responseState === 'pending'
  ) {
    return true
  }
  return false
}

function buildStateWarningBadges(msg: {
  role?: HandoffChatHistoryMessage['role']
  delivery?: HandoffChatHistoryMessage['delivery']
  responseState?: HandoffChatHistoryMessage['responseState']
}): string[] {
  const badges: string[] = []
  if (msg.role === 'status') {
    badges.push('[EVENTO DE ESTADO]')
  } else if (msg.role === 'error') {
    badges.push('[ERROR DE INSTANCIA]')
  }
  if (msg.delivery === 'not-sent') {
    badges.push('[NO ENVIADO · BLOQUEADO ANTES DE SALIR]')
  } else if (msg.delivery === 'unknown') {
    badges.push('[ENTREGA NO CONFIRMADA]')
  }
  if (msg.responseState === 'indeterminate') {
    badges.push('[RESPUESTA INDETERMINADA · VERIFICAR EN INSTANCIA]')
  } else if (msg.responseState === 'failed') {
    badges.push('[RESPUESTA FALLIDA]')
  } else if (msg.responseState === 'pending') {
    badges.push('[RESPUESTA EN CURSO / PENDIENTE]')
  }
  return badges
}

/**
 * Construye las etiquetas de fidelidad de un mensaje teniendo en cuenta tanto el estado
 * de captura/entrega original como si hubo que resumirlo para caber en el paquete.
 * Nunca emite [LITERAL COMPLETO] si el mensaje está truncado, resumido o es incierto.
 */
export function buildMessageFidelityBadge(
  msg: {
    text: string
    role?: HandoffChatHistoryMessage['role']
    delivery?: HandoffChatHistoryMessage['delivery']
    responseState?: HandoffChatHistoryMessage['responseState']
  },
  packageSummaryInfo?: { summarizedInPackage: boolean; keptChars: number; originalChars: number },
): string {
  const badges: string[] = []
  const isCut = isMessageCutAtCapture(msg)
  const stateBadges = buildStateWarningBadges(msg)

  if (isCut) {
    badges.push(`[TRUNCADO EN CAPTURA >=${CAPTURE_CHAR_LIMIT} chars]`)
  } else if (packageSummaryInfo?.summarizedInPackage) {
    badges.push(
      `[RESUMIDO EN PAQUETE · ${packageSummaryInfo.keptChars}/${packageSummaryInfo.originalChars} chars]`,
    )
  } else if (stateBadges.length === 0) {
    badges.push('[LITERAL COMPLETO]')
  }

  badges.push(...stateBadges)
  return badges.join(' ')
}

/** Helper de clasificación usado por WebSessionContextAggregator */
export function classifyMessageFidelity(msg: {
  text: string
  role?: HandoffChatHistoryMessage['role']
  delivery?: HandoffChatHistoryMessage['delivery']
  responseState?: HandoffChatHistoryMessage['responseState']
}): { badge: string; isLiteralComplete: boolean; isCut: boolean; isUncertain: boolean } {
  const badge = buildMessageFidelityBadge(msg)
  const isCut = isMessageCutAtCapture(msg)
  const isUncertain = isMessageUncertain(msg)
  return {
    badge,
    isLiteralComplete: !isCut && !isUncertain && msg.role !== 'status',
    isCut,
    isUncertain,
  }
}

function formatTurnForPackage(
  msg: {
    role: HandoffChatHistoryMessage['role']
    text: string
    delivery?: HandoffChatHistoryMessage['delivery']
    responseState?: HandoffChatHistoryMessage['responseState']
  },
  perMessageBudget: number,
): {
  formatted: string
  isLiteralComplete: boolean
  isSummarizedInPackage: boolean
  isTruncatedAtCapture: boolean
  isUncertain: boolean
  sanitizedCount: number
} {
  const roleLabel =
    msg.role === 'user'
      ? 'USUARIO'
      : msg.role === 'assistant'
        ? 'ASISTENTE'
        : msg.role === 'error'
          ? 'ERROR'
          : 'ESTADO'
  const { text: cleanText, sanitizedCount } = sanitizeTextForCrossModelHandoff(msg.text)
  const isCut = isMessageCutAtCapture(msg)
  const isUncertain = isMessageUncertain(msg)

  let body = cleanText
  let isSummarizedInPackage = false
  let keptChars = cleanText.length

  if (body.length > perMessageBudget) {
    const headLen = Math.max(120, Math.floor(perMessageBudget * 0.65))
    const tailLen = Math.max(80, Math.floor(perMessageBudget * 0.25))
    keptChars = headLen + tailLen
    isSummarizedInPackage = !isCut
    body =
      `${body.slice(0, headLen).trimEnd()}\n` +
      `  [... ${body.length - keptChars} caracteres intermedios omitidos en este paquete ...]\n` +
      `${body.slice(body.length - tailLen).trimStart()}`
  }

  const badge = buildMessageFidelityBadge(
    msg,
    isSummarizedInPackage
      ? { summarizedInPackage: true, keptChars, originalChars: cleanText.length }
      : undefined,
  )
  const isLiteralComplete =
    !isCut && !isSummarizedInPackage && !isUncertain && msg.role !== 'status'

  return {
    formatted: `- **${roleLabel}** ${badge}:\n  ${body.replace(/\n/g, '\n  ')}`,
    isLiteralComplete,
    isSummarizedInPackage,
    isTruncatedAtCapture: isCut,
    isUncertain,
    sanitizedCount,
  }
}

function normalizeHandoffInput(
  raw: HandoffBuildInput | Record<string, any>,
  options?: HandoffBuildOptions,
): HandoffBuildInput {
  const mode = options?.mode
  const resolvedTargetKind: HandoffTargetKind =
    (raw as HandoffBuildInput).targetKind ||
    (mode === 'sentinel-verify' || mode === 'sentinel-digest' || options?.targetRole === 'sentinel'
      ? 'sentinel'
      : mode === 'canvas-brief'
        ? 'lienzo'
        : options?.targetRole === 'coordinator'
          ? 'coordinator-bar'
          : 'instance-bar')

  // Si viene de WebSessionContext (master session)
  if (raw && typeof raw === 'object' && 'session' in raw && raw.session) {
    const s = raw.session
    const liveSnap = raw.liveSnapshot
    const allSnaps = Array.isArray(raw.allConversations) ? raw.allConversations : []
    const sameUrlPrevious = liveSnap
      ? allSnaps.find(
          (snap: any) =>
            snap &&
            snap.conversationUrl === liveSnap.conversationUrl &&
            snap.capturedAt !== liveSnap.capturedAt,
        )
      : undefined
    return {
      instanceId: `master-session:${s.id}`,
      label: s.name || s.id,
      platformId: s.platformId || 'web',
      role: 'master',
      status: s.active ? 'ready' : 'inactive',
      activeConversationId: liveSnap?.conversationUrl || s.id,
      activeConversationTitle: liveSnap?.pageTitle || s.name,
      activeUrl: liveSnap?.conversationUrl,
      capturedAt: liveSnap?.capturedAt || raw.lastActivity || undefined,
      observedMessages: Array.isArray(liveSnap?.messages) ? liveSnap.messages : [],
      previousObservedMessages: Array.isArray(sameUrlPrevious?.messages)
        ? sameUrlPrevious.messages
        : undefined,
      previousConversationId: sameUrlPrevious?.conversationUrl,
      workspaceChatMessages: Array.isArray(raw.chatHistory) ? raw.chatHistory : [],
      journalTurns: Array.isArray(raw.journalEvents)
        ? raw.journalEvents.map((ev: any) => ({
            timestamp: ev.timestamp || new Date().toISOString(),
            source: ev.type || 'journal',
            summary: ev.text || ev.toolName || ev.type || '',
          }))
        : [],
      lienzoTasks: Array.isArray(raw.lienzoTasks)
        ? raw.lienzoTasks.map((t: any) => ({
            id: t.id,
            title: t.title,
            status: t.status,
            assignedTo: t.updatedBy,
            notes: t.description,
          }))
        : [],
      sharedActiveTasks: Array.isArray(raw.sharedActiveTasks)
        ? raw.sharedActiveTasks.map((t: any) => ({
            id: t.id,
            title: t.title,
            status: t.status,
            assignedTo: t.updatedBy || t.assignedTo,
            notes: t.description || t.notes,
          }))
        : [],
      lienzoBlockers: Array.isArray(raw.lienzoBlockers)
        ? raw.lienzoBlockers.map((b: any) => ({
            id: b.id,
            title: b.title,
            detail: b.description || b.detail,
          }))
        : [],
      handoffGoal: options?.objective || raw.handoffGoal,
      targetKind: resolvedTargetKind,
      targetInstanceId: options?.targetInstanceId,
      targetPlatformName: options?.targetPlatformName,
      targetRole: options?.targetRole,
      maxChars: options?.maxChars ?? (mode === 'full' ? 11000 : undefined),
    }
  }

  // Si viene de WebUIServer con liveSnapshot/chatHistory/journalEvents
  if (
    raw &&
    typeof raw === 'object' &&
    ('liveSnapshot' in raw || 'chatHistory' in raw || 'platformName' in raw)
  ) {
    const liveSnap = raw.liveSnapshot
    return {
      instanceId: raw.instanceId || 'unknown',
      label: raw.label || raw.platformName || raw.instanceId || 'Instancia',
      platformId: raw.platformId || 'unknown',
      role: raw.role || 'worker',
      status: raw.status || 'ready',
      model: raw.model,
      activeConversationId: raw.activeConversationId || raw.conversationId || liveSnap?.conversationUrl,
      activeConversationTitle: raw.activeConversationTitle || liveSnap?.pageTitle,
      activeUrl: raw.activeUrl || liveSnap?.conversationUrl,
      capturedAt: raw.capturedAt || liveSnap?.capturedAt,
      observedMessages: Array.isArray(raw.observedMessages)
        ? raw.observedMessages
        : Array.isArray(liveSnap?.messages)
          ? liveSnap.messages
          : [],
      previousObservedMessages: Array.isArray(raw.previousObservedMessages)
        ? raw.previousObservedMessages
        : undefined,
      previousConversationId: raw.previousConversationId,
      workspaceChatMessages: Array.isArray(raw.workspaceChatMessages)
        ? raw.workspaceChatMessages
        : Array.isArray(raw.chatHistory)
          ? raw.chatHistory
          : [],
      journalTurns: Array.isArray(raw.journalTurns)
        ? raw.journalTurns
        : Array.isArray(raw.journalEvents)
          ? raw.journalEvents.map((ev: any) => ({
              timestamp: ev.timestamp || new Date().toISOString(),
              source: ev.type || 'journal',
              summary: ev.text || ev.toolName || ev.type || '',
            }))
          : [],
      lienzoTasks: Array.isArray(raw.lienzoTasks)
        ? raw.lienzoTasks.map((t: any) => ({
            id: t.id,
            title: t.title,
            status: t.status,
            assignedTo: t.assignedTo || t.updatedBy,
            notes: t.notes || t.description,
          }))
        : [],
      sharedActiveTasks: Array.isArray(raw.sharedActiveTasks)
        ? raw.sharedActiveTasks.map((t: any) => ({
            id: t.id,
            title: t.title,
            status: t.status,
            assignedTo: t.assignedTo || t.updatedBy,
            notes: t.notes || t.description,
          }))
        : [],
      lienzoBlockers: Array.isArray(raw.lienzoBlockers)
        ? raw.lienzoBlockers.map((b: any) => ({
            id: b.id,
            title: b.title,
            detail: b.detail || b.description,
          }))
        : [],
      handoffGoal: options?.objective || raw.handoffGoal,
      targetKind: resolvedTargetKind,
      targetInstanceId: options?.targetInstanceId || raw.targetInstanceId,
      targetPlatformName: options?.targetPlatformName || raw.targetPlatformName,
      targetRole: options?.targetRole || raw.targetRole,
      maxChars:
        options?.maxChars ?? raw.maxChars ?? (mode === 'full' ? 11000 : undefined),
    }
  }

  const direct = raw as HandoffBuildInput
  return {
    ...direct,
    handoffGoal: options?.objective || direct.handoffGoal,
    targetKind: direct.targetKind || resolvedTargetKind,
    targetInstanceId: options?.targetInstanceId || direct.targetInstanceId,
    targetPlatformName: options?.targetPlatformName || direct.targetPlatformName,
    targetRole: options?.targetRole || direct.targetRole,
    maxChars: options?.maxChars ?? direct.maxChars,
  }
}

/**
 * Construye un paquete inteligente de relevo y verificación de contexto entre instancias.
 * Distingue explícitamente:
 * - Texto literal completo (`[LITERAL COMPLETO]`)
 * - Texto truncado por límite de captura DOM (`[TRUNCADO EN CAPTURA >=3000 chars]`)
 * - Texto resumido por presupuesto del paquete (`[RESUMIDO EN PAQUETE · X/Y chars]`)
 * - Ventana recortada a los últimos 30 mensajes o compactación de sesión web
 * - Intercambios inciertos, pendientes o no enviados (`[ENTREGA NO CONFIRMADA]`, `[NO ENVIADO]`, etc.)
 * - Solapamiento de archivos con tareas activas de otras instancias en el Lienzo
 */
export function buildIntelligentHandoffPackage(
  rawInput: HandoffBuildInput | Record<string, any>,
  options?: HandoffBuildOptions,
): HandoffPackageResult {
  const input = normalizeHandoffInput(rawInput, options)
  const targetKind: HandoffTargetKind = input.targetKind || 'instance-bar'
  const defaultMaxChars =
    targetKind === 'sentinel' ? 3750 : targetKind === 'lienzo' ? 2400 : 7400
  const maxChars = Math.max(900, input.maxChars ?? defaultMaxChars)

  const observed = input.observedMessages ?? []
  const workspaceMsgs = input.workspaceChatMessages ?? []
  const journalTurns = input.journalTurns ?? []

  // Unificar fuente principal de turnos priorizando el historial de tarjeta cuando contiene
  // metadatos de entrega/estado y complementando con los turnos observados en DOM.
  const mergedTurns: Array<{
    role: HandoffChatHistoryMessage['role']
    text: string
    delivery?: HandoffChatHistoryMessage['delivery']
    responseState?: HandoffChatHistoryMessage['responseState']
  }> = []

  if (observed.length > 0) {
    for (const msg of observed) {
      if (!msg?.text?.trim()) continue
      mergedTurns.push({ role: msg.role, text: msg.text })
    }
  }

  for (const wMsg of workspaceMsgs) {
    if (!wMsg?.text?.trim()) continue
    const normalized = wMsg.text.trim()
    const existingIdx = mergedTurns.findIndex(
      item => item.role === wMsg.role && item.text.trim() === normalized,
    )
    if (existingIdx >= 0) {
      mergedTurns[existingIdx] = {
        role: wMsg.role,
        text: wMsg.text,
        delivery: wMsg.delivery,
        responseState: wMsg.responseState,
      }
    } else {
      mergedTurns.push({
        role: wMsg.role,
        text: wMsg.text,
        delivery: wMsg.delivery,
        responseState: wMsg.responseState,
      })
    }
  }

  if (mergedTurns.length === 0 && journalTurns.length > 0) {
    for (const turn of journalTurns) {
      const raw = (turn.content || turn.summary || '').trim()
      if (!raw) continue
      mergedTurns.push({
        role: turn.role || 'assistant',
        text: raw,
      })
    }
  }

  const windowClipped = observed.length >= CAPTURE_MESSAGE_WINDOW
  const { compactionDetected, compactionDropCount } = detectConversationCompaction(
    observed,
    input.previousObservedMessages,
    input.activeConversationId,
    input.previousConversationId,
  )

  // Extraer rutas de archivos mencionadas en los últimos turnos y tareas propias
  const pathSourceTexts: string[] = [
    ...mergedTurns.slice(-10).map(t => t.text),
    ...journalTurns.slice(-8).map(t => `${t.summary} ${t.content || ''}`),
    ...(input.lienzoTasks || []).map(t => `${t.title} ${t.notes || ''}`),
  ]
  const referencedPaths = extractReferencedPaths(pathSourceTexts)

  // Detectar solapamiento con tareas activas de otras instancias en el Lienzo
  const otherActiveTasks = (input.sharedActiveTasks || []).filter(
    t => t.status !== 'completed' && (!t.assignedTo || t.assignedTo !== input.instanceId),
  )
  const otherPaths = new Set(
    extractReferencedPaths(otherActiveTasks.map(t => `${t.title} ${t.notes || ''}`)),
  )
  const overlappingPaths = referencedPaths.filter(path => otherPaths.has(path))

  const scopeNotice =
    referencedPaths.length > 0
      ? overlappingPaths.length > 0
        ? `Instancia ${input.label} (${input.instanceId}) trabaja sobre: ${referencedPaths.join(', ')}. ⚠ SOLAPAMIENTO DETECTADO con tareas activas en Lienzo en: ${overlappingPaths.join(', ')}. Coordina antes de editar (el Lienzo registra alcance visible pero no bloquea escrituras en disco).`
        : `Instancia ${input.label} (${input.instanceId}) declara alcance en Lienzo sobre: ${referencedPaths.join(', ')}. Coordina en el Lienzo antes de editar estos archivos desde otra instancia (registro de coordinación sin bloqueo físico de disco).`
      : `Instancia ${input.label} (${input.instanceId}) sin archivos declarados explícitamente en los últimos turnos.`

  const headerLines: string[] = [
    `=== PAQUETE DE CONTEXTO VERIFICADO OPENMCP ===`,
    `Origen: ${input.label} [id=${input.instanceId} | plataforma=${input.platformId} | rol=${input.role} | estado=${input.status}${input.model ? ` | modelo=${input.model}` : ''}]`,
    `Conversación activa: ${input.activeConversationTitle ? `${input.activeConversationTitle} (${input.activeConversationId || 'sin-id'})` : input.activeConversationId || 'sin-conversacion-identificada'}`,
  ]
  if (input.targetPlatformName || input.targetInstanceId) {
    headerLines.push(
      `Destino de relevo: ${input.targetPlatformName || input.targetInstanceId}${input.targetRole ? ` [rol=${input.targetRole}]` : ''}`,
    )
  }
  if (input.capturedAt) {
    headerLines.push(`Última captura verificada: ${input.capturedAt}`)
  }
  if (input.handoffGoal?.trim()) {
    headerLines.push(`Objetivo de este relevo: ${input.handoffGoal.trim()}`)
  }

  // Sección de advertencias de integridad y fidelidad
  const integrityNotes: string[] = []
  if (windowClipped) {
    integrityNotes.push(
      `- VENTANA RECORTADA: La captura DOM conserva los últimos ${CAPTURE_MESSAGE_WINDOW} mensajes visibles; existen turnos anteriores fuera de ventana.`,
    )
  }
  if (compactionDetected) {
    integrityNotes.push(
      `- COMPACTACIÓN DETECTADA: La conversación web pasó de ${input.previousObservedMessages?.length} a ${observed.length} mensajes visibles (-${compactionDropCount} turnos por compactación o limpieza de DOM).`,
    )
  }

  // Seleccionar últimos turnos relevantes según el destino
  const maxTurnsToInclude = targetKind === 'sentinel' ? 6 : targetKind === 'lienzo' ? 4 : 10
  const recentTurns = mergedTurns.slice(-maxTurnsToInclude)
  const perMessageBudget =
    targetKind === 'sentinel' ? 420 : targetKind === 'lienzo' ? 320 : 680

  let literalCompleteCount = 0
  let summarizedInPackageCount = 0
  let truncatedAtCaptureCount = 0
  let uncertainExchangeCount = 0
  let sanitizedProtocolBlocks = 0
  const formattedTurns: string[] = []

  for (const turn of recentTurns) {
    const res = formatTurnForPackage(turn, perMessageBudget)
    formattedTurns.push(res.formatted)
    if (res.isLiteralComplete) literalCompleteCount += 1
    if (res.isSummarizedInPackage) summarizedInPackageCount += 1
    if (res.isTruncatedAtCapture) truncatedAtCaptureCount += 1
    if (res.isUncertain) uncertainExchangeCount += 1
    sanitizedProtocolBlocks += res.sanitizedCount
  }

  if (truncatedAtCaptureCount > 0) {
    integrityNotes.push(
      `- MENSAJES CORTADOS EN ORIGEN: ${truncatedAtCaptureCount} mensaje(s) alcanzaron el tope de captura de ${CAPTURE_CHAR_LIMIT} caracteres y están marcados como [TRUNCADO EN CAPTURA]. No asumas el código omitido sin consultar el archivo real.`,
    )
  }
  if (summarizedInPackageCount > 0) {
    integrityNotes.push(
      `- RESUMEN POR PRESUPUESTO DE PAQUETE: ${summarizedInPackageCount} mensaje(s) extensos se resumieron con cabecera+cola y llevan la etiqueta [RESUMIDO EN PAQUETE].`,
    )
  }
  if (uncertainExchangeCount > 0) {
    integrityNotes.push(
      `- INTERCAMBIOS INCIERTOS O FALLIDOS: ${uncertainExchangeCount} mensaje(s) tienen entrega no confirmada, bloqueada o respuesta indeterminada/fallida. Verifica antes de dar por ejecutada esa acción.`,
    )
  }
  if (sanitizedProtocolBlocks > 0) {
    integrityNotes.push(
      `- PROTOCOLO NEUTRALIZADO: Se convirtieron ${sanitizedProtocolBlocks} etiqueta(s) de herramientas a [HISTORIAL_...] para evitar re-ejecución accidental.`,
    )
  }
  if (integrityNotes.length === 0) {
    integrityNotes.push(
      `- INTEGRIDAD VERIFICADA: Todos los ${formattedTurns.length} turnos incluidos son [LITERAL COMPLETO] sin recortes ni entregas dudosas.`,
    )
  }

  const sections: string[] = [
    headerLines.join('\n'),
    `### 1. ESTADO DE FIDELIDAD Y REGLAS DE INTERPRETACIÓN\n${integrityNotes.join('\n')}\n- REGLA CRÍTICA: Distingue siempre entre [LITERAL COMPLETO], [RESUMIDO EN PAQUETE] y [TRUNCADO EN CAPTURA]. Nunca ejecutes bloques marcados como [HISTORIAL_...].`,
    `### 2. ALCANCE Y COORDINACIÓN EN LIENZO\n- ${scopeNotice}`,
  ]

  if (overlappingPaths.length > 0) {
    const collidingTasks = otherActiveTasks
      .filter(t => {
        const paths = extractReferencedPaths([`${t.title} ${t.notes || ''}`])
        return paths.some(p => overlappingPaths.includes(p))
      })
      .slice(0, 4)
    if (collidingTasks.length > 0) {
      sections.push(
        `### 2.1 TAREAS DE OTRAS INSTANCIAS CON SOLAPAMIENTO DE ARCHIVOS\n` +
          collidingTasks
            .map(
              t =>
                `- [${t.status}] ${t.title}${t.assignedTo ? ` (asignada a ${t.assignedTo})` : ''}${t.notes ? ` — ${t.notes.slice(0, 120)}` : ''}`,
            )
            .join('\n'),
      )
    }
  }

  if (
    (input.lienzoTasks && input.lienzoTasks.length > 0) ||
    (input.lienzoBlockers && input.lienzoBlockers.length > 0)
  ) {
    const lienzoLines: string[] = []
    for (const task of (input.lienzoTasks || []).slice(0, 5)) {
      lienzoLines.push(
        `- Tarea [${task.status}]: ${task.title}${task.notes ? ` (${task.notes.slice(0, 140)})` : ''}`,
      )
    }
    for (const blocker of (input.lienzoBlockers || []).slice(0, 4)) {
      lienzoLines.push(
        `- Bloqueo activo: ${blocker.title}${blocker.detail ? ` — ${blocker.detail.slice(0, 140)}` : ''}`,
      )
    }
    sections.push(`### 3. TAREAS Y BLOQUEOS DE ESTA INSTANCIA EN EL LIENZO\n${lienzoLines.join('\n')}`)
  }

  if (journalTurns.length > 0) {
    const dynamicLines = journalTurns.slice(-5).map(turn => {
      const { text: cleanSummary, sanitizedCount } = sanitizeTextForCrossModelHandoff(
        turn.summary || turn.content || '',
      )
      sanitizedProtocolBlocks += sanitizedCount
      return `- [${turn.timestamp}] (${turn.source || turn.role || 'evento'}): ${cleanSummary.slice(0, 220)}`
    })
    sections.push(`### 4. DINÁMICA DE EJECUCIÓN Y EVENTOS RECIENTES\n${dynamicLines.join('\n')}`)
  }

  if (formattedTurns.length > 0) {
    sections.push(
      `### 5. TURNOS RECIENTES VERIFICADOS (${formattedTurns.length} de ${mergedTurns.length} disponibles)\n${formattedTurns.join('\n\n')}`,
    )
  } else {
    sections.push(
      `### 5. TURNOS RECIENTES VERIFICADOS\n- Sin turnos capturados todavía en esta conversación.`,
    )
  }

  sections.push(`=== FIN DEL PAQUETE DE CONTEXTO ===`)

  const requestedMode = options?.mode
  const cleanHarvest = extractCleanSubagentResponse(
    mergedTurns,
    requestedMode === 'sentinel-digest' ? 900 : 2400,
  )
  sanitizedProtocolBlocks += cleanHarvest.strippedProtocolBlocks

  let fullText = sections.join('\n\n')

  if (requestedMode === 'subagent-brief') {
    const targetName = input.targetPlatformName || input.targetInstanceId || 'Subagente'
    const missionObjective =
      input.handoffGoal?.trim() ||
      (cleanHarvest.lastUserPrompt
        ? `Continuar y resolver: ${cleanHarvest.lastUserPrompt}`
        : `Investigar y resolver la tarea activa de ${input.label}`)
    const priorFindingsBlock = cleanHarvest.hasAssistantReply
      ? `- Última consulta previa: ${cleanHarvest.lastUserPrompt || 'N/A'}\n` +
        `- Hallazgos / estado verificado en ${input.label} ${cleanHarvest.fidelityBadge}:\n  ${cleanHarvest.cleanReply.replace(/\n/g, '\n  ')}`
      : cleanHarvest.lastUserPrompt
        ? `- Instrucción inicial en ${input.label}: ${cleanHarvest.lastUserPrompt}\n- (Aún sin respuesta completada en la instancia origen).`
        : `- Sin hallazgos previos registrados todavía en ${input.label}.`
    const overlapWarn =
      overlappingPaths.length > 0
        ? `\n- ⚠ ALERTA DE COLISIÓN: Otras instancias activas en el Lienzo tocan: ${overlappingPaths.join(', ')}. No sobrescribas esos archivos sin coordinar.`
        : ''
    const subagentSections = [
      `=== MISIÓN DE SUBAGENTE (EJECUCIÓN DIRECTA EN 1 TURNO) ===`,
      `Rol asignado: Subagente especializado (${targetName}) · Delegado desde ${input.label} (${input.platformId})`,
      `REGLA DE EJECUCIÓN (CERO CEREMONIA / AHORRO DE CUOTA): No respondas con acuses de recibo, saludos ni bloques JSON de identidad. Ve directo a analizar o ejecutar el objetivo usando los hallazgos previos ya verificados.`,
      `### 1. OBJETIVO ESPECÍFICO DE LA MISIÓN\n${missionObjective}`,
      `### 2. LO QUE YA SE DESCUBRIÓ EN ${input.label.toUpperCase()} (DESTILADO SIN RUIDO)\n${priorFindingsBlock}`,
      `### 3. ALCANCE DE ARCHIVOS Y COORDINACIÓN\n- Archivos en alcance detectados: ${referencedPaths.length > 0 ? referencedPaths.join(', ') : 'ninguno explícito aún'}${overlapWarn}`,
      `### 4. CONTRATO DE ENTREGA (RESPUESTA LIMPIA)\nCierra tu respuesta con una sección titulada "### RESPUESTA LIMPIA" que resuma de forma autocontenida:\n1. Hallazgos exactos o cambios verificados.\n2. Rutas de archivos inspeccionados o modificados.\n3. Conclusión accionable lista para que la instancia principal continúe sin releer trazas intermedias.`,
      `=== FIN DE LA MISIÓN DE SUBAGENTE ===`,
    ]
    fullText = subagentSections.join('\n\n')
  } else if (requestedMode === 'clean-harvest') {
    const harvestBody = cleanHarvest.hasAssistantReply
      ? cleanHarvest.cleanReply
      : '(Esta conversación aún no tiene una respuesta completada del asistente para cosechar).'
    const harvestSections = [
      `=== RESPUESTA LIMPIA DE SUBAGENTE (${input.label} · ${input.platformId}) ===`,
      `Conversación: ${input.activeConversationTitle || input.activeConversationId || 'activa'}${input.capturedAt ? ` · Captura: ${input.capturedAt}` : ''}`,
      `Fidelidad: ${cleanHarvest.fidelityBadge}${cleanHarvest.strippedProtocolBlocks > 0 ? ` · (${cleanHarvest.strippedProtocolBlocks} bloque(s) de herramientas omitidos para mantener el contexto limpio)` : ''}`,
      ...(input.handoffGoal?.trim() ? [`Nota / Objetivo al recoger: ${input.handoffGoal.trim()}`] : []),
      ...(cleanHarvest.lastUserPrompt ? [`Tarea respondida: ${cleanHarvest.lastUserPrompt}`] : []),
      `Archivos en alcance: ${referencedPaths.length > 0 ? referencedPaths.join(', ') : 'ninguno explícito'}${overlappingPaths.length > 0 ? ` | ⚠ Solapamiento en Lienzo: ${overlappingPaths.join(', ')}` : ''}`,
      `### RESULTADO LIMPIO EXTRAÍDO\n${harvestBody}`,
      `=== FIN DE RESPUESTA LIMPIA ===`,
    ]
    fullText = harvestSections.join('\n\n')
  } else if (requestedMode === 'sentinel-digest') {
    const digestReply = cleanHarvest.hasAssistantReply
      ? cleanHarvest.cleanReply
      : '(Sin respuesta del asistente aún)'
    const digestSections = [
      `=== DIGEST PASIVO LIGERO PARA SENTINEL (CERO SOBRECARGA DE CONTEXTO) ===`,
      `Instancia observada: ${input.label} [id=${input.instanceId} | plataforma=${input.platformId} | estado=${input.status}]`,
      `Conversación: ${input.activeConversationTitle || input.activeConversationId || 'sin-id'} · Turnos capturados: ${mergedTurns.length}`,
      ...(input.handoffGoal?.trim() ? [`Consulta para Sentinel: ${input.handoffGoal.trim()}`] : []),
      `Alcance de archivos: ${referencedPaths.length > 0 ? referencedPaths.join(', ') : 'sin archivos declarados'}${overlappingPaths.length > 0 ? ` | ⚠ COLISIÓN EN LIENZO: ${overlappingPaths.join(', ')}` : ''}`,
      `Integridad: ${integrityNotes.join(' | ')}`,
      ...(cleanHarvest.lastUserPrompt ? [`Última tarea del usuario: ${cleanHarvest.lastUserPrompt}`] : []),
      `Última conclusión limpia del asistente ${cleanHarvest.fidelityBadge}:\n${digestReply}`,
      `=== FIN DEL DIGEST PASIVO ===`,
    ]
    fullText = digestSections.join('\n\n')
  }

  if (fullText.length > maxChars) {
    const footer = `\n...[PAQUETE AJUSTADO AL PRESUPUESTO DE ${maxChars} CARACTERES]\n=== FIN DEL PAQUETE DE CONTEXTO ===`
    fullText = fullText.slice(0, Math.max(200, maxChars - footer.length)).trimEnd() + footer
  }

  const lastTurn = mergedTurns[mergedTurns.length - 1]
  const lastTurnPreview = lastTurn
    ? sanitizeTextForCrossModelHandoff(lastTurn.text).text.replace(/\s+/g, ' ').slice(0, 180)
    : 'Sin mensajes recientes'

  const summary =
    `[${input.label} · ${input.platformId}] Conv: ${input.activeConversationTitle || input.activeConversationId || 'N/A'} | ` +
    `${formattedTurns.length} turnos (${literalCompleteCount} literales, ${summarizedInPackageCount} resumidos, ${truncatedAtCaptureCount} truncados, ${uncertainExchangeCount} inciertos)` +
    (referencedPaths.length > 0 ? ` | Archivos: ${referencedPaths.slice(0, 5).join(', ')}` : '') +
    (overlappingPaths.length > 0 ? ` | ⚠ Solapamiento: ${overlappingPaths.join(', ')}` : '') +
    ` | Último: ${lastTurnPreview}`

  const rawCanvasTitle =
    `[Relevo ${input.label}] ` +
    (input.handoffGoal?.trim()
      ? input.handoffGoal.trim()
      : referencedPaths.length > 0
        ? `Alcance: ${referencedPaths.slice(0, 3).join(', ')}`
        : `Continuación de ${input.activeConversationTitle || input.instanceId}`)
  const canvasTitle = rawCanvasTitle.slice(0, 155)
  const canvasDescription = fullText.slice(0, 2950)

  return {
    text: fullText,
    packageText: fullText,
    charCount: fullText.length,
    summary,
    fidelitySummary: summary,
    canvasTitle,
    canvasDescription,
    scopeNotice,
    referencedPaths,
    overlappingPaths,
    cleanHarvest,
    fidelity: {
      totalMessagesIncluded: formattedTurns.length,
      literalCompleteCount,
      summarizedInPackageCount,
      truncatedAtCaptureCount,
      windowClipped,
      compactionDetected,
      compactionDropCount,
      uncertainExchangeCount,
      sanitizedProtocolBlocks,
    },
  }
}

export type HandoffMessageInput = HandoffChatHistoryMessage

export function detectCompactionEvent(
  messages: Array<{ role?: string; text: string }>,
  previousMessages?: Array<{ role?: string; text: string }>,
): { detected: boolean; reason?: string; compactionDetected: boolean; compactionDropCount: number } {
  const res = detectConversationCompaction(
    (messages || []).map(m => ({ role: m.role === 'user' ? 'user' : 'assistant', text: m.text })),
    previousMessages?.map(m => ({ role: m.role === 'user' ? 'user' : 'assistant', text: m.text })),
  )
  return {
    ...res,
    detected: res.compactionDetected,
    reason: res.compactionDetected
      ? `Se detectó reducción de ${res.compactionDropCount} mensaje(s) respecto a la captura previa.`
      : undefined,
  }
}

export function findOverlappingPaths(pathsA: string[], pathsB: string[]): string[] {
  const setB = new Set((pathsB || []).map(p => p.replace(/\\/g, '/')))
  return [...new Set((pathsA || []).map(p => p.replace(/\\/g, '/')).filter(p => setB.has(p)))]
}
