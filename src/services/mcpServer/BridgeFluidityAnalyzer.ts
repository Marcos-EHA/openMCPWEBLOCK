/**
 * Bridge Fluidity & Turn Lifecycle Analyzer for OpenMCP.
 *
 * Analyzes sequences of execution diagnostic events (ExecutionDiagnosticEntry)
 * and turn phase metrics to identify interaction bottlenecks, silent "zombie" turns,
 * race conditions, progressive turn-over-turn degradation, and root causes.
 *
 * Strictly privacy-preserving: strips any prompt text, model output, or tool argument values.
 */

export type FluidityStatus = 'ok' | 'warning' | 'critical'

export type TurnPhaseKey =
  | 'callToCardRenderMs'
  | 'cardToAutoExecuteMs'
  | 'resultToComposerMs'
  | 'composerToSubmitMs'

export type FluidityBottleneckCode =
  | 'slow_composer_insertion'
  | 'background_tab_throttling'
  | 'auto_execute_delay'
  | 'stream_stagnation'
  | 'slow_card_render'
  | 'slow_submit_transition'
  | 'composer_insertion_instability'
  | 'prosemirror_react_state_desync'
  | 'main_thread_jank'
  | 'execution_polling_pressure'
  | 'delivery_barrier_contention'
  | 'stream_interval_leak'
  | 'claim_race_or_revocation'
  | 'progressive_turn_degradation'
  | 'zombie_turn_lifecycle'

export interface ExecutionDiagnosticEntry {
  timestamp?: string | number
  event: string
  callId?: string
  executionId?: string
  toolName?: string
  reason?: string
  deliveryType?: string
  barrierState?: string
  success?: boolean
  claimed?: boolean
  delayMs?: number
  delayName?: string
  durationMs?: number
  activeStreamIntervals?: number
  removalReason?: string
  visibilityState?: string
  retryCount?: number
  details?: Record<string, unknown>
  [key: string]: unknown
}

export interface TurnPhaseMetricEntry {
  phase: TurnPhaseKey | 'call_to_card_render' | 'card_to_auto_execute' | 'result_to_composer' | 'composer_to_submit'
  durationMs: number
  timestamp?: string | number
  turnId?: string
  callId?: string
  executionId?: string
  retries?: number
  visibilityState?: string
}

export interface FluidityPhaseMetricsSnapshot {
  resultToComposerMs?: number | null
  composerToSubmitMs?: number | null
  callToCardRenderMs?: number | null
  cardToAutoExecuteMs?: number | null
  timerDriftMs?: number | null
  maxTimerDriftMs?: number | null
  longTaskCount?: number
  totalBlockingTimeMs?: number
  maxLongTaskMs?: number
  composerInsertionRetries?: number
  composerInsertionFailures?: number
  sendButtonEnableDelayMs?: number | null
  sendButtonStuckDisabled?: boolean
  composerStateDesyncSuspected?: boolean
  abruptlyEndedStreamCount?: number
  stalledStreamCount?: number
  unclosedCodeBlockCount?: number
  zombieStreamingCardCount?: number
  missedAutoExecuteCardCount?: number
  activeStreamIntervals?: number
  visibilityState?: string
  hiddenDurationMs?: number
  samples?: TurnPhaseMetricEntry[]
}

export interface AnalyzeBridgeFluidityInput {
  entries?: ExecutionDiagnosticEntry[]
  phaseMetrics?: FluidityPhaseMetricsSnapshot | TurnPhaseMetricEntry[]
  liveReport?: Record<string, unknown> | null
}

export interface PhaseLatencyStats {
  lastMs: number | null
  avgMs: number | null
  p95Ms: number | null
  maxMs: number | null
  sampleCount: number
  warningThresholdMs: number
  criticalThresholdMs: number
  status: FluidityStatus
}

export interface TurnLifecycleTimeline {
  turnKey: string
  callId?: string
  executionId?: string
  toolName?: string
  startedAtMs: number | null
  completedAtMs: number | null
  totalTurnDurationMs: number | null
  callToCardRenderMs: number | null
  cardToAutoExecuteMs: number | null
  executionRoundtripMs: number | null
  resultToComposerMs: number | null
  composerToSubmitMs: number | null
  insertionAttempts: number
  insertionFailures: number
  autoExecutionSkips: string[]
  claimRejectionsCount: number
  identityRecoveriesCount: number
  getExecutionPollCount: number
  hiddenDelaySkipped: boolean
  deliveryRejectedCount: number
  submittedSuccessfully: boolean
  isZombieTurn: boolean
  zombieStage?: 'awaiting_auto_execute' | 'awaiting_execution_completion' | 'awaiting_composer_insertion' | 'awaiting_submit'
}

export interface FluidityBottleneck {
  code: FluidityBottleneckCode
  severity: 'warning' | 'critical'
  phase:
    | 'call_to_card'
    | 'card_to_auto_execute'
    | 'tool_execution'
    | 'result_to_composer'
    | 'composer_to_submit'
    | 'stream_lifecycle'
    | 'main_thread'
  title: string
  descriptionEs: string
  rootCauseHypothesisEs: string
  confidence: number
  observedMs?: number
  thresholdMs?: number
  affectedCallIds: string[]
  affectedExecutionIds: string[]
  evidenceEvents: string[]
  recommendedMitigationEs: string
  autoHealable: boolean
}

export interface FluidityProgressionReport {
  trend: 'stable' | 'improving' | 'degrading'
  degradationRatio: number
  initialTurnsAvgMs: number | null
  recentTurnsAvgMs: number | null
  summaryEs: string
}

export interface FluidityRootCauseSummary {
  primaryCode: FluidityBottleneckCode | null
  confidence: number
  hypothesisEs: string
  correlatedFactors: string[]
}

export interface FluidityMitigationStep {
  code: FluidityBottleneckCode
  priority: 'high' | 'medium' | 'low'
  actionEs: string
  nonDestructive: true
}

export interface FluidityAnalysisReport {
  analyzedAt: string
  fluidityScore: number
  status: FluidityStatus
  diagnosis: string
  diagnosisEs: string
  resultToComposerMs: number | null
  composerToSubmitMs: number | null
  callToCardRenderMs: number | null
  cardToAutoExecuteMs: number | null
  bottlenecks: FluidityBottleneck[]
  bottleneckCodes: FluidityBottleneckCode[]
  phaseLatencies: Record<TurnPhaseKey, PhaseLatencyStats>
  turnTimelines: TurnLifecycleTimeline[]
  progression: FluidityProgressionReport
  rootCauseSummary: FluidityRootCauseSummary
  mitigationPlan: FluidityMitigationStep[]
  privacyVerified: true
}

const PHASE_THRESHOLDS: Record<TurnPhaseKey, { warningMs: number; criticalMs: number }> = {
  callToCardRenderMs: { warningMs: 650, criticalMs: 2200 },
  cardToAutoExecuteMs: { warningMs: 1200, criticalMs: 3500 },
  resultToComposerMs: { warningMs: 900, criticalMs: 2800 },
  composerToSubmitMs: { warningMs: 1400, criticalMs: 4000 },
}

const FORBIDDEN_PRIVATE_KEYS = new Set([
  'prompt',
  'text',
  'content',
  'result',
  'arguments',
  'args',
  'params',
  'parameters',
  'input',
  'output',
  'rawxml',
  'rawjson',
  'message',
  'body',
  'confirmationtext',
  'code',
  'value',
])

/**
 * Strips any potentially private prompt/response/argument strings from a diagnostic entry.
 */
export function sanitizeDiagnosticEntry(entry: ExecutionDiagnosticEntry): ExecutionDiagnosticEntry {
  const clean: ExecutionDiagnosticEntry = {
    event: typeof entry.event === 'string' ? entry.event.slice(0, 80) : 'UNKNOWN_EVENT',
  }

  for (const [key, val] of Object.entries(entry)) {
    if (key === 'event') continue
    const lower = key.toLowerCase()
    if (FORBIDDEN_PRIVATE_KEYS.has(lower)) {
      continue
    }
    if (key === 'details' && val && typeof val === 'object' && !Array.isArray(val)) {
      const cleanDetails: Record<string, unknown> = {}
      for (const [dKey, dVal] of Object.entries(val as Record<string, unknown>)) {
        if (FORBIDDEN_PRIVATE_KEYS.has(dKey.toLowerCase())) continue
        if (typeof dVal === 'number' || typeof dVal === 'boolean') {
          cleanDetails[dKey] = dVal
        } else if (typeof dVal === 'string' && dVal.length <= 96 && !dVal.includes('\n')) {
          cleanDetails[dKey] = dVal
        }
      }
      clean.details = cleanDetails
      continue
    }
    if (typeof val === 'number' || typeof val === 'boolean' || val === null || val === undefined) {
      clean[key] = val
    } else if (typeof val === 'string') {
      if (val.length <= 96 && !val.includes('\n')) {
        clean[key] = val
      }
    }
  }

  return clean
}

function parseTimestampMs(raw: string | number | undefined, fallbackIndex: number): number {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return raw
  }
  if (typeof raw === 'string' && raw.trim().length > 0) {
    const asNum = Number(raw)
    if (Number.isFinite(asNum) && asNum > 0) return asNum
    const parsed = Date.parse(raw)
    if (Number.isFinite(parsed)) return parsed
  }
  return 1_700_000_000_000 + fallbackIndex * 50
}

function normalizePhaseKey(raw: TurnPhaseMetricEntry['phase']): TurnPhaseKey | null {
  switch (raw) {
    case 'callToCardRenderMs':
    case 'call_to_card_render':
      return 'callToCardRenderMs'
    case 'cardToAutoExecuteMs':
    case 'card_to_auto_execute':
      return 'cardToAutoExecuteMs'
    case 'resultToComposerMs':
    case 'result_to_composer':
      return 'resultToComposerMs'
    case 'composerToSubmitMs':
    case 'composer_to_submit':
      return 'composerToSubmitMs'
    default:
      return null
  }
}

function extractField<T = unknown>(entry: ExecutionDiagnosticEntry, key: string): T | undefined {
  if (entry[key] !== undefined) return entry[key] as T
  if (entry.details && typeof entry.details === 'object' && key in entry.details) {
    return (entry.details as Record<string, unknown>)[key] as T
  }
  return undefined
}

/**
 * Reconstructs per-turn timelines and stage latencies from a sequence of ExecutionDiagnosticEntry records.
 */
export function reconstructTurnTimelines(rawEntries: ExecutionDiagnosticEntry[]): TurnLifecycleTimeline[] {
  const entries = rawEntries.map(sanitizeDiagnosticEntry)

  interface MutableTurn {
    turnKey: string
    callId?: string
    executionId?: string
    toolName?: string
    startedAtMs: number | null
    completedAtMs: number | null
    callClosedAtMs: number | null
    cardRenderedAtMs: number | null
    autoExecScheduledAtMs: number | null
    autoExecTriggeredAtMs: number | null
    execStartedAtMs: number | null
    execCompletedAtMs: number | null
    insertionStartedAtMs: number | null
    insertionSucceededAtMs: number | null
    submitAttemptAtMs: number | null
    submitResultAtMs: number | null
    explicitCallToCardMs: number | null
    explicitCardToAutoExecMs: number | null
    explicitResultToComposerMs: number | null
    explicitComposerToSubmitMs: number | null
    insertionAttempts: number
    insertionFailures: number
    autoExecutionSkips: string[]
    claimRejectionsCount: number
    identityRecoveriesCount: number
    getExecutionPollCount: number
    hiddenDelaySkipped: boolean
    deliveryRejectedCount: number
    submittedSuccessfully: boolean
  }

  const turnsByKey = new Map<string, MutableTurn>()
  const callIdToTurnKey = new Map<string, string>()
  const execIdToTurnKey = new Map<string, string>()
  let activeTurnKey: string | null = null

  const getOrCreateTurn = (callId?: string, executionId?: string): MutableTurn => {
    let key:
      | string
      | undefined =
      (executionId && execIdToTurnKey.get(executionId)) ||
      (callId && callIdToTurnKey.get(callId))

    if (!key) {
      if (executionId && !callId && activeTurnKey) {
        const activeTurn = turnsByKey.get(activeTurnKey)
        if (activeTurn && !activeTurn.executionId) {
          key = activeTurnKey
        }
      }
    }

    if (!key) {
      key = executionId || callId || activeTurnKey || `turn-${turnsByKey.size + 1}`
    }

    let turn = turnsByKey.get(key)
    if (!turn) {
      turn = {
        turnKey: key,
        callId,
        executionId,
        startedAtMs: null,
        completedAtMs: null,
        callClosedAtMs: null,
        cardRenderedAtMs: null,
        autoExecScheduledAtMs: null,
        autoExecTriggeredAtMs: null,
        execStartedAtMs: null,
        execCompletedAtMs: null,
        insertionStartedAtMs: null,
        insertionSucceededAtMs: null,
        submitAttemptAtMs: null,
        submitResultAtMs: null,
        explicitCallToCardMs: null,
        explicitCardToAutoExecMs: null,
        explicitResultToComposerMs: null,
        explicitComposerToSubmitMs: null,
        insertionAttempts: 0,
        insertionFailures: 0,
        autoExecutionSkips: [],
        claimRejectionsCount: 0,
        identityRecoveriesCount: 0,
        getExecutionPollCount: 0,
        hiddenDelaySkipped: false,
        deliveryRejectedCount: 0,
        submittedSuccessfully: false,
      }
      turnsByKey.set(key, turn)
    }

    if (callId) {
      turn.callId = turn.callId || callId
      callIdToTurnKey.set(callId, turn.turnKey)
    }
    if (executionId) {
      turn.executionId = turn.executionId || executionId
      execIdToTurnKey.set(executionId, turn.turnKey)
    }
    activeTurnKey = turn.turnKey
    return turn
  }

  entries.forEach((entry, idx) => {
    const ts = parseTimestampMs(entry.timestamp, idx)
    const callId = extractField<string>(entry, 'callId')
    const executionId = extractField<string>(entry, 'executionId')
    const toolName = extractField<string>(entry, 'toolName')
    const durationMs = extractField<number>(entry, 'durationMs')
    const ev = entry.event

    const turn = getOrCreateTurn(callId, executionId)
    if (toolName && !turn.toolName) {
      turn.toolName = toolName
    }
    if (turn.startedAtMs === null || ts < turn.startedAtMs) {
      turn.startedAtMs = ts
    }
    if (turn.completedAtMs === null || ts > turn.completedAtMs) {
      turn.completedAtMs = ts
    }

    switch (ev) {
      case 'JSONL_PARSER_OUTPUT':
      case 'CALL_BLOCK_CLOSED':
      case 'OBSERVER_MONITORING_STARTED': {
        if (turn.callClosedAtMs === null) turn.callClosedAtMs = ts
        break
      }
      case 'FUNCTION_CARD_RENDERED':
      case 'AUTO_EXECUTION_CHECK': {
        if (turn.cardRenderedAtMs === null) turn.cardRenderedAtMs = ts
        if (typeof durationMs === 'number' && durationMs >= 0) {
          turn.explicitCallToCardMs = durationMs
        }
        break
      }
      case 'AUTO_EXECUTION_SCHEDULED':
      case 'AUTO_EXECUTION_ATTEMPT':
      case 'AUTO_EXECUTION_TIMER_FIRED': {
        if (turn.cardRenderedAtMs === null) turn.cardRenderedAtMs = ts
        if (turn.autoExecScheduledAtMs === null) turn.autoExecScheduledAtMs = ts
        break
      }
      case 'AUTO_EXECUTION_CLAIM_RESULT': {
        if (extractField<boolean>(entry, 'claimed') === false) {
          turn.claimRejectionsCount++
        }
        break
      }
      case 'START_EXECUTION_IDENTITY_RECOVERY': {
        turn.identityRecoveriesCount++
        break
      }
      case 'AUTO_EXECUTION_SKIPPED': {
        const reason = String(extractField<string>(entry, 'reason') || 'unknown')
        turn.autoExecutionSkips.push(reason)
        break
      }
      case 'AUTO_EXECUTION_TRIGGERED':
      case 'EXECUTE_BUTTON_CLICKED': {
        turn.autoExecTriggeredAtMs = ts
        if (typeof durationMs === 'number' && durationMs >= 0) {
          turn.explicitCardToAutoExecMs = durationMs
        }
        break
      }
      case 'START_EXECUTION_REQUEST':
      case 'START_EXECUTION_CONTENT_SEND':
      case 'START_EXECUTION_BACKGROUND_REQUEST':
      case 'EXECUTION_CREATED': {
        if (turn.execStartedAtMs === null) turn.execStartedAtMs = ts
        if (turn.autoExecTriggeredAtMs === null) turn.autoExecTriggeredAtMs = ts
        break
      }
      case 'GET_EXECUTION_REQUEST':
      case 'GET_EXECUTION_BACKGROUND_REQUEST': {
        turn.getExecutionPollCount++
        break
      }
      case 'EXECUTION_COMPLETION':
      case 'RESULT_COMPLETION_NEW':
      case 'RESULT_COMPLETION_ADOPTED':
      case 'RESULT_COMPLETION_RECOVERED':
      case 'RESULT_DISPLAY': {
        if (turn.execCompletedAtMs === null) turn.execCompletedAtMs = ts
        break
      }
      case 'DELIVERY_RESERVE_REJECTED': {
        turn.deliveryRejectedCount++
        break
      }
      case 'RESULT_DELIVERY_ATTEMPT_AUTOMATIC':
      case 'DELIVERY_RESERVED':
      case 'RESULT_INSERTION_STARTED': {
        if (turn.insertionStartedAtMs === null) turn.insertionStartedAtMs = ts
        if (ev === 'RESULT_INSERTION_STARTED') {
          turn.insertionAttempts++
          const retries = extractField<number>(entry, 'retryCount')
          if (typeof retries === 'number' && retries > 0) {
            turn.insertionAttempts = Math.max(turn.insertionAttempts, retries + 1)
          }
        }
        break
      }
      case 'RESULT_INSERTION_FAILED':
      case 'DELIVERY_RELEASED_AFTER_FAILURE': {
        turn.insertionFailures++
        break
      }
      case 'RESULT_INSERTION_SUCCEEDED':
      case 'DELIVERY_MARKED_DELIVERED':
      case 'EXECUTION_RESULT_DELIVERED': {
        turn.insertionSucceededAtMs = ts
        if (typeof durationMs === 'number' && durationMs >= 0) {
          turn.explicitResultToComposerMs = durationMs
        }
        break
      }
      case 'AUTOMATION_DELAY_SKIPPED_HIDDEN': {
        turn.hiddenDelaySkipped = true
        break
      }
      case 'AUTO_SUBMIT_ATTEMPT': {
        if (turn.submitAttemptAtMs === null) turn.submitAttemptAtMs = ts
        break
      }
      case 'AUTO_SUBMIT_RESULT': {
        turn.submitResultAtMs = ts
        const success = extractField<boolean>(entry, 'success')
        turn.submittedSuccessfully = success !== false
        if (typeof durationMs === 'number' && durationMs >= 0) {
          turn.explicitComposerToSubmitMs = durationMs
        }
        break
      }
    }
  })

  const timelines: TurnLifecycleTimeline[] = []
  for (const t of turnsByKey.values()) {
    const callToCardRenderMs =
      t.explicitCallToCardMs ??
      (t.callClosedAtMs !== null && t.cardRenderedAtMs !== null && t.cardRenderedAtMs >= t.callClosedAtMs
        ? t.cardRenderedAtMs - t.callClosedAtMs
        : null)

    const cardReadyRef = t.autoExecScheduledAtMs ?? t.cardRenderedAtMs
    const cardToAutoExecuteMs =
      t.explicitCardToAutoExecMs ??
      (cardReadyRef !== null && t.autoExecTriggeredAtMs !== null && t.autoExecTriggeredAtMs >= cardReadyRef
        ? t.autoExecTriggeredAtMs - cardReadyRef
        : null)

    const executionRoundtripMs =
      t.execStartedAtMs !== null && t.execCompletedAtMs !== null && t.execCompletedAtMs >= t.execStartedAtMs
        ? t.execCompletedAtMs - t.execStartedAtMs
        : null

    const insertionStartRef = t.insertionStartedAtMs ?? t.execCompletedAtMs
    const resultToComposerMs =
      t.explicitResultToComposerMs ??
      (insertionStartRef !== null && t.insertionSucceededAtMs !== null && t.insertionSucceededAtMs >= insertionStartRef
        ? t.insertionSucceededAtMs - insertionStartRef
        : null)

    const submitStartRef = t.insertionSucceededAtMs ?? t.submitAttemptAtMs
    const composerToSubmitMs =
      t.explicitComposerToSubmitMs ??
      (submitStartRef !== null && t.submitResultAtMs !== null && t.submitResultAtMs >= submitStartRef
        ? t.submitResultAtMs - submitStartRef
        : null)

    const totalTurnDurationMs =
      t.startedAtMs !== null && t.completedAtMs !== null && t.completedAtMs >= t.startedAtMs
        ? t.completedAtMs - t.startedAtMs
        : null

    let isZombieTurn = false
    let zombieStage: TurnLifecycleTimeline['zombieStage']

    const nonDisabledSkips = t.autoExecutionSkips.filter(r => r !== 'disabled_by_settings')
    if (
      (t.autoExecScheduledAtMs !== null || nonDisabledSkips.length > 0) &&
      t.autoExecTriggeredAtMs === null &&
      t.execStartedAtMs === null
    ) {
      isZombieTurn = true
      zombieStage = 'awaiting_auto_execute'
    } else if (t.execCompletedAtMs !== null && t.insertionSucceededAtMs === null && t.insertionAttempts > 0) {
      isZombieTurn = true
      zombieStage = 'awaiting_composer_insertion'
    } else if (t.submitAttemptAtMs !== null && !t.submittedSuccessfully) {
      isZombieTurn = true
      zombieStage = 'awaiting_submit'
    }

    timelines.push({
      turnKey: t.turnKey,
      callId: t.callId,
      executionId: t.executionId,
      toolName: t.toolName,
      startedAtMs: t.startedAtMs,
      completedAtMs: t.completedAtMs,
      totalTurnDurationMs,
      callToCardRenderMs,
      cardToAutoExecuteMs,
      executionRoundtripMs,
      resultToComposerMs,
      composerToSubmitMs,
      insertionAttempts: t.insertionAttempts,
      insertionFailures: t.insertionFailures,
      autoExecutionSkips: t.autoExecutionSkips,
      claimRejectionsCount: t.claimRejectionsCount,
      identityRecoveriesCount: t.identityRecoveriesCount,
      getExecutionPollCount: t.getExecutionPollCount,
      hiddenDelaySkipped: t.hiddenDelaySkipped,
      deliveryRejectedCount: t.deliveryRejectedCount,
      submittedSuccessfully: t.submittedSuccessfully,
      isZombieTurn,
      ...(zombieStage ? { zombieStage } : {}),
    })
  }

  return timelines
}

function computePhaseLatencyStats(phase: TurnPhaseKey, values: number[]): PhaseLatencyStats {
  const thresholds = PHASE_THRESHOLDS[phase]
  const valid = values.filter(v => typeof v === 'number' && Number.isFinite(v) && v >= 0)
  if (valid.length === 0) {
    return {
      lastMs: null,
      avgMs: null,
      p95Ms: null,
      maxMs: null,
      sampleCount: 0,
      warningThresholdMs: thresholds.warningMs,
      criticalThresholdMs: thresholds.criticalMs,
      status: 'ok',
    }
  }

  const lastMs = Math.round(valid[valid.length - 1]!)
  const avgMs = Math.round(valid.reduce((a, b) => a + b, 0) / valid.length)
  const sorted = [...valid].sort((a, b) => a - b)
  const p95Idx = Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))
  const p95Ms = Math.round(sorted[p95Idx]!)
  const maxMs = Math.round(sorted[sorted.length - 1]!)

  const effectiveMs = Math.max(lastMs, p95Ms)
  let status: FluidityStatus = 'ok'
  if (effectiveMs >= thresholds.criticalMs) {
    status = 'critical'
  } else if (effectiveMs >= thresholds.warningMs) {
    status = 'warning'
  }

  return {
    lastMs,
    avgMs,
    p95Ms,
    maxMs,
    sampleCount: valid.length,
    warningThresholdMs: thresholds.warningMs,
    criticalThresholdMs: thresholds.criticalMs,
    status,
  }
}

/**
 * Core analyzer function that correlates ExecutionDiagnosticEntry traces and phase metrics
 * into an actionable FluidityAnalysisReport.
 */
export function analyzeBridgeFluidity(
  entriesOrInput: ExecutionDiagnosticEntry[] | AnalyzeBridgeFluidityInput = [],
  phaseMetricsArg?: FluidityPhaseMetricsSnapshot | TurnPhaseMetricEntry[],
): FluidityAnalysisReport {
  const input: AnalyzeBridgeFluidityInput = Array.isArray(entriesOrInput)
    ? { entries: entriesOrInput, phaseMetrics: phaseMetricsArg }
    : entriesOrInput

  const rawEntries = Array.isArray(input.entries) ? input.entries : []
  const entries = rawEntries.map(sanitizeDiagnosticEntry)
  const turnTimelines = reconstructTurnTimelines(entries)

  const snapshot: FluidityPhaseMetricsSnapshot =
    Array.isArray(input.phaseMetrics)
      ? { samples: input.phaseMetrics }
      : input.phaseMetrics
        ? { ...input.phaseMetrics }
        : {}

  // Merge liveReport fields if provided from window.__openmcpFluidityDiagnostics.inspect()
  if (input.liveReport && typeof input.liveReport === 'object') {
    const lr = input.liveReport as Record<string, any>
    if (lr.latencies && typeof lr.latencies === 'object') {
      if (snapshot.callToCardRenderMs === undefined) snapshot.callToCardRenderMs = lr.latencies.callToCardRenderMs
      if (snapshot.cardToAutoExecuteMs === undefined) snapshot.cardToAutoExecuteMs = lr.latencies.cardToAutoExecuteMs
      if (snapshot.resultToComposerMs === undefined) snapshot.resultToComposerMs = lr.latencies.resultToComposerMs
      if (snapshot.composerToSubmitMs === undefined) snapshot.composerToSubmitMs = lr.latencies.composerToSubmitMs
    }
    if (lr.mainThread && typeof lr.mainThread === 'object') {
      if (snapshot.visibilityState === undefined) snapshot.visibilityState = lr.mainThread.visibilityState
      if (snapshot.timerDriftMs === undefined) snapshot.timerDriftMs = lr.mainThread.lastTimerDriftMs
      if (snapshot.maxTimerDriftMs === undefined) snapshot.maxTimerDriftMs = lr.mainThread.maxTimerDriftMs
      if (snapshot.longTaskCount === undefined) snapshot.longTaskCount = lr.mainThread.recentLongTaskCount
      if (snapshot.totalBlockingTimeMs === undefined) snapshot.totalBlockingTimeMs = lr.mainThread.totalBlockingTimeMs
      if (snapshot.maxLongTaskMs === undefined) snapshot.maxLongTaskMs = lr.mainThread.maxLongTaskMs
      if (snapshot.hiddenDurationMs === undefined) snapshot.hiddenDurationMs = lr.mainThread.hiddenDurationMs
    }
    if (lr.friction && typeof lr.friction === 'object') {
      if (snapshot.composerInsertionRetries === undefined) {
        snapshot.composerInsertionRetries = lr.friction.composerInsertionRetries
      }
      if (snapshot.composerInsertionFailures === undefined) {
        snapshot.composerInsertionFailures = lr.friction.composerInsertionFailures
      }
      if (snapshot.sendButtonEnableDelayMs === undefined) {
        snapshot.sendButtonEnableDelayMs = lr.friction.sendButtonEnableDelayMs
      }
      if (snapshot.sendButtonStuckDisabled === undefined) {
        snapshot.sendButtonStuckDisabled = lr.friction.sendButtonStuckDisabled
      }
      if (snapshot.composerStateDesyncSuspected === undefined) {
        snapshot.composerStateDesyncSuspected = lr.friction.composerStateDesyncSuspected
      }
      if (snapshot.abruptlyEndedStreamCount === undefined) {
        snapshot.abruptlyEndedStreamCount = lr.friction.abruptlyEndedStreamCount
      }
      if (snapshot.stalledStreamCount === undefined) {
        snapshot.stalledStreamCount = lr.friction.stalledStreamCount
      }
      if (snapshot.unclosedCodeBlockCount === undefined) {
        snapshot.unclosedCodeBlockCount = lr.friction.unclosedCodeBlockCount
      }
      if (snapshot.zombieStreamingCardCount === undefined) {
        snapshot.zombieStreamingCardCount = lr.friction.zombieStreamingCardCount
      }
      if (snapshot.missedAutoExecuteCardCount === undefined) {
        snapshot.missedAutoExecuteCardCount = lr.friction.missedAutoExecuteCardCount
      }
      if (snapshot.activeStreamIntervals === undefined) {
        snapshot.activeStreamIntervals = lr.friction.activeStreamIntervals
      }
    }
  }

  const phaseValues: Record<TurnPhaseKey, number[]> = {
    callToCardRenderMs: [],
    cardToAutoExecuteMs: [],
    resultToComposerMs: [],
    composerToSubmitMs: [],
  }

  for (const tl of turnTimelines) {
    if (tl.callToCardRenderMs !== null) phaseValues.callToCardRenderMs.push(tl.callToCardRenderMs)
    if (tl.cardToAutoExecuteMs !== null) phaseValues.cardToAutoExecuteMs.push(tl.cardToAutoExecuteMs)
    if (tl.resultToComposerMs !== null) phaseValues.resultToComposerMs.push(tl.resultToComposerMs)
    if (tl.composerToSubmitMs !== null) phaseValues.composerToSubmitMs.push(tl.composerToSubmitMs)
  }

  if (Array.isArray(snapshot.samples)) {
    for (const s of snapshot.samples) {
      const key = normalizePhaseKey(s.phase)
      if (key && typeof s.durationMs === 'number' && Number.isFinite(s.durationMs) && s.durationMs >= 0) {
        phaseValues[key].push(s.durationMs)
      }
    }
  }

  if (typeof snapshot.callToCardRenderMs === 'number') phaseValues.callToCardRenderMs.push(snapshot.callToCardRenderMs)
  if (typeof snapshot.cardToAutoExecuteMs === 'number') phaseValues.cardToAutoExecuteMs.push(snapshot.cardToAutoExecuteMs)
  if (typeof snapshot.resultToComposerMs === 'number') phaseValues.resultToComposerMs.push(snapshot.resultToComposerMs)
  if (typeof snapshot.composerToSubmitMs === 'number') phaseValues.composerToSubmitMs.push(snapshot.composerToSubmitMs)

  const phaseLatencies: Record<TurnPhaseKey, PhaseLatencyStats> = {
    callToCardRenderMs: computePhaseLatencyStats('callToCardRenderMs', phaseValues.callToCardRenderMs),
    cardToAutoExecuteMs: computePhaseLatencyStats('cardToAutoExecuteMs', phaseValues.cardToAutoExecuteMs),
    resultToComposerMs: computePhaseLatencyStats('resultToComposerMs', phaseValues.resultToComposerMs),
    composerToSubmitMs: computePhaseLatencyStats('composerToSubmitMs', phaseValues.composerToSubmitMs),
  }

  const bottlenecks: FluidityBottleneck[] = []
  const addBottleneck = (b: FluidityBottleneck) => {
    const existing = bottlenecks.find(item => item.code === b.code)
    if (!existing) {
      bottlenecks.push(b)
    } else if (b.severity === 'critical' && existing.severity !== 'critical') {
      existing.severity = 'critical'
      existing.confidence = Math.max(existing.confidence, b.confidence)
    }
  }

  const totalInsertionFailures =
    (snapshot.composerInsertionFailures ?? 0) +
    turnTimelines.reduce((acc, t) => acc + t.insertionFailures, 0)
  const totalInsertionRetries =
    (snapshot.composerInsertionRetries ?? 0) +
    turnTimelines.reduce((acc, t) => acc + Math.max(0, t.insertionAttempts - 1), 0) +
    (Array.isArray(snapshot.samples)
      ? snapshot.samples.reduce((acc, s) => acc + (typeof s.retries === 'number' ? s.retries : 0), 0)
      : 0)

  // 1. slow_composer_insertion
  if (
    phaseLatencies.resultToComposerMs.status !== 'ok' ||
    totalInsertionRetries > 0 ||
    totalInsertionFailures > 0
  ) {
    const affectedCalls = turnTimelines
      .filter(
        t =>
          (t.resultToComposerMs !== null &&
            t.resultToComposerMs >= PHASE_THRESHOLDS.resultToComposerMs.warningMs) ||
          t.insertionFailures > 0 ||
          t.insertionAttempts > 1,
      )
      .map(t => t.callId)
      .filter((v): v is string => Boolean(v))
    const affectedExecs = turnTimelines
      .filter(
        t =>
          (t.resultToComposerMs !== null &&
            t.resultToComposerMs >= PHASE_THRESHOLDS.resultToComposerMs.warningMs) ||
          t.insertionFailures > 0 ||
          t.insertionAttempts > 1,
      )
      .map(t => t.executionId)
      .filter((v): v is string => Boolean(v))

    const observedMs = phaseLatencies.resultToComposerMs.maxMs ?? phaseLatencies.resultToComposerMs.lastMs ?? undefined
    const isCritical =
      phaseLatencies.resultToComposerMs.status === 'critical' ||
      totalInsertionFailures > 0 ||
      totalInsertionRetries >= 2

    addBottleneck({
      code: 'slow_composer_insertion',
      severity: isCritical ? 'critical' : 'warning',
      phase: 'result_to_composer',
      title: 'Inserción lenta o inestable de resultados en el compositor',
      descriptionEs:
        `La inserción en el compositor registró hasta ${observedMs ?? 0}ms ` +
        `con ${totalInsertionRetries} reintento(s) y ${totalInsertionFailures} fallo(s).`,
      rootCauseHypothesisEs:
        totalInsertionRetries > 0 || totalInsertionFailures > 0
          ? 'El editor contenteditable/ProseMirror rechazó o desincronizó la mutación inicial del DOM, obligando a reintentar la inserción.'
          : 'Reflujo pesado del editor o demora en la resolución del adaptador activo durante la entrega del resultado.',
      confidence: isCritical ? 0.93 : 0.84,
      observedMs,
      thresholdMs: PHASE_THRESHOLDS.resultToComposerMs.warningMs,
      affectedCallIds: affectedCalls,
      affectedExecutionIds: affectedExecs,
      evidenceEvents: entries
        .filter(e => e.event.startsWith('RESULT_INSERTION') || e.event.startsWith('DELIVERY_'))
        .map(e => e.event),
      recommendedMitigationEs:
        'Aplicar inserción atómica con disparo de eventos input/change sintéticos sobre el nodo ProseMirror/contenteditable.',
      autoHealable: true,
    })
  }

  // 2. background_tab_throttling
  const hasHiddenSkipEvent = entries.some(
    e =>
      e.event === 'AUTOMATION_DELAY_SKIPPED_HIDDEN' ||
      extractField<string>(e, 'visibilityState') === 'hidden' ||
      extractField<string>(e, 'reason') === 'tab_hidden',
  )
  const hasHiddenSample =
    snapshot.visibilityState === 'hidden' ||
    (snapshot.hiddenDurationMs ?? 0) > 2000 ||
    (Array.isArray(snapshot.samples) && snapshot.samples.some(s => s.visibilityState === 'hidden'))
  const maxDrift = Math.max(snapshot.timerDriftMs ?? 0, snapshot.maxTimerDriftMs ?? 0)

  if (hasHiddenSkipEvent || hasHiddenSample || maxDrift >= 700) {
    const isCrit = (hasHiddenSample && maxDrift >= 1500) || maxDrift >= 2500
    addBottleneck({
      code: 'background_tab_throttling',
      severity: isCrit ? 'critical' : 'warning',
      phase: 'main_thread',
      title: 'Estrangulamiento de ejecución por pestaña en segundo plano',
      descriptionEs:
        `Se detectó operación en pestaña oculta o estrangulamiento de timers (deriva máx ${maxDrift}ms). ` +
        'Los temporizadores setTimeout/setInterval sufren desaceleración del navegador en segundo plano.',
      rootCauseHypothesisEs:
        'El navegador aplica throttling intensivo a pestañas con document.visibilityState === "hidden", retrasando el sondeo de streaming y colas de automatización.',
      confidence: hasHiddenSkipEvent || snapshot.visibilityState === 'hidden' ? 0.96 : 0.85,
      observedMs: maxDrift > 0 ? maxDrift : undefined,
      thresholdMs: 700,
      affectedCallIds: turnTimelines.filter(t => t.hiddenDelaySkipped).map(t => t.callId).filter((v): v is string => Boolean(v)),
      affectedExecutionIds: turnTimelines
        .filter(t => t.hiddenDelaySkipped)
        .map(t => t.executionId)
        .filter((v): v is string => Boolean(v)),
      evidenceEvents: entries
        .filter(e => e.event === 'AUTOMATION_DELAY_SKIPPED_HIDDEN' || extractField<string>(e, 'visibilityState') === 'hidden')
        .map(e => e.event),
      recommendedMitigationEs:
        'Saltar esperas cosméticas cuando visibilityState === "hidden" y priorizar eventos directos del background.',
      autoHealable: true,
    })
  }

  // 3. auto_execute_delay
  const nonSettingSkips = entries.filter(
    e =>
      e.event === 'AUTO_EXECUTION_SKIPPED' &&
      extractField<string>(e, 'reason') !== 'disabled_by_settings',
  )
  const zombieAutoExecTurns = turnTimelines.filter(t => t.zombieStage === 'awaiting_auto_execute')
  if (
    phaseLatencies.cardToAutoExecuteMs.status !== 'ok' ||
    nonSettingSkips.length > 0 ||
    zombieAutoExecTurns.length > 0 ||
    (snapshot.missedAutoExecuteCardCount ?? 0) > 0
  ) {
    const observedMs = phaseLatencies.cardToAutoExecuteMs.maxMs ?? phaseLatencies.cardToAutoExecuteMs.lastMs ?? undefined
    const isCrit =
      phaseLatencies.cardToAutoExecuteMs.status === 'critical' ||
      zombieAutoExecTurns.length > 0 ||
      (snapshot.missedAutoExecuteCardCount ?? 0) > 0

    addBottleneck({
      code: 'auto_execute_delay',
      severity: isCrit ? 'critical' : 'warning',
      phase: 'card_to_auto_execute',
      title: 'Demora o bloqueo en el disparo de Auto-Execute',
      descriptionEs:
        `La transición entre tarjeta renderizada y Auto-Execute presentó latencia de ${observedMs ?? 'alta demora '}ms ` +
        `(${nonSettingSkips.length} omisión(es) registradas, ${zombieAutoExecTurns.length + (snapshot.missedAutoExecuteCardCount ?? 0)} tarjeta(s) sin disparar).`,
      rootCauseHypothesisEs:
        nonSettingSkips.length > 0
          ? `El guardia de autoejecución pospuso u omitió el disparo (motivos: ${Array.from(new Set(nonSettingSkips.map(e => String(extractField(e, 'reason') || 'unknown')))).join(', ')}).`
          : 'Retardo excesivo del temporizador de estabilización pos-streaming o condición de carrera al reclamar la ejecución.',
      confidence: 0.91,
      observedMs,
      thresholdMs: PHASE_THRESHOLDS.cardToAutoExecuteMs.warningMs,
      affectedCallIds: turnTimelines
        .filter(
          t =>
            (t.cardToAutoExecuteMs !== null && t.cardToAutoExecuteMs >= PHASE_THRESHOLDS.cardToAutoExecuteMs.warningMs) ||
            t.zombieStage === 'awaiting_auto_execute',
        )
        .map(t => t.callId)
        .filter((v): v is string => Boolean(v)),
      affectedExecutionIds: [],
      evidenceEvents: entries
        .filter(e => e.event.startsWith('AUTO_EXECUTION_'))
        .map(e => e.event),
      recommendedMitigationEs:
        'Ejecutar verificación idempotente sobre la última tarjeta .function-block completada y disparar su botón .execute-button.',
      autoHealable: true,
    })
  }

  // 4. stream_stagnation
  const streamTimeoutEvents = entries.filter(
    e =>
      (e.event === 'STREAM_INTERVAL_REMOVED' &&
        /stalled|timeout|abrupt|max|orphan/i.test(String(extractField(e, 'removalReason') || ''))) ||
      e.event === 'STREAM_STALLED' ||
      e.event === 'STREAM_ABRUPT_END' ||
      (e.event === 'JSONL_PARSER_OUTPUT' && extractField<boolean>(e, 'isComplete') === false),
  )
  const totalStagnantStreams =
    (snapshot.stalledStreamCount ?? 0) +
    (snapshot.abruptlyEndedStreamCount ?? 0) +
    (snapshot.unclosedCodeBlockCount ?? 0) +
    (snapshot.zombieStreamingCardCount ?? 0) +
    streamTimeoutEvents.length

  if (totalStagnantStreams > 0) {
    const isCrit =
      (snapshot.unclosedCodeBlockCount ?? 0) > 0 ||
      (snapshot.abruptlyEndedStreamCount ?? 0) > 0 ||
      (snapshot.zombieStreamingCardCount ?? 0) > 0 ||
      streamTimeoutEvents.length >= 2

    addBottleneck({
      code: 'stream_stagnation',
      severity: isCrit ? 'critical' : 'warning',
      phase: 'stream_lifecycle',
      title: 'Estancamiento o interrupción abrupta del stream de llamada',
      descriptionEs:
        `Se detectaron señales de stream estancado o truncado (stalled=${snapshot.stalledStreamCount ?? 0}, ` +
        `abrupt=${snapshot.abruptlyEndedStreamCount ?? 0}, unclosedBlocks=${snapshot.unclosedCodeBlockCount ?? 0}, ` +
        `zombieCards=${snapshot.zombieStreamingCardCount ?? 0}, eventos=${streamTimeoutEvents.length}).`,
      rootCauseHypothesisEs:
        'El flujo de tokens del proveedor se detuvo sin cerrar el bloque de llamada o el MutationObserver perdió la transición final del bloque.',
      confidence: 0.92,
      affectedCallIds: streamTimeoutEvents.map(e => extractField<string>(e, 'callId')).filter((v): v is string => Boolean(v)),
      affectedExecutionIds: [],
      evidenceEvents: streamTimeoutEvents.map(e => e.event),
      recommendedMitigationEs:
        'Reiniciar el monitoreo directo (startDirectMonitoring + processFunctionCalls) y limpiar indicadores de carga huérfanos sin pulsar Stop.',
      autoHealable: true,
    })
  }

  // 4b. stream_interval_leak
  const maxEntryIntervals = entries.reduce(
    (m, e) => Math.max(m, extractField<number>(e, 'activeStreamIntervals') ?? 0),
    snapshot.activeStreamIntervals ?? 0,
  )
  if (maxEntryIntervals >= 5) {
    addBottleneck({
      code: 'stream_interval_leak',
      severity: maxEntryIntervals >= 10 ? 'critical' : 'warning',
      phase: 'stream_lifecycle',
      title: 'Acumulación excesiva de intervalos de streaming',
      descriptionEs: `Se observaron hasta ${maxEntryIntervals} intervalos de monitoreo de streaming activos simultáneamente.`,
      rootCauseHypothesisEs: 'Bloques de código previos no liberaron su intervalo al finalizar el stream.',
      confidence: 0.86,
      affectedCallIds: [],
      affectedExecutionIds: [],
      evidenceEvents: ['STREAM_INTERVAL_REMOVED'],
      recommendedMitigationEs: 'Purgar intervalos huérfanos asociados a nodos fuera del tramo final de conversación.',
      autoHealable: true,
    })
  }

  // 5. slow_card_render
  if (phaseLatencies.callToCardRenderMs.status !== 'ok') {
    addBottleneck({
      code: 'slow_card_render',
      severity: phaseLatencies.callToCardRenderMs.status === 'critical' ? 'critical' : 'warning',
      phase: 'call_to_card',
      title: 'Demora en el renderizado de la tarjeta .function-block',
      descriptionEs: `El tiempo desde el cierre del bloque hasta la tarjeta .function-block alcanzó ${phaseLatencies.callToCardRenderMs.maxMs}ms.`,
      rootCauseHypothesisEs: 'Acumulación de nodos <pre>/<code> en la conversación o contención en la cola de renderizado debounced.',
      confidence: 0.85,
      observedMs: phaseLatencies.callToCardRenderMs.maxMs ?? undefined,
      thresholdMs: PHASE_THRESHOLDS.callToCardRenderMs.warningMs,
      affectedCallIds: turnTimelines
        .filter(t => t.callToCardRenderMs !== null && t.callToCardRenderMs >= PHASE_THRESHOLDS.callToCardRenderMs.warningMs)
        .map(t => t.callId)
        .filter((v): v is string => Boolean(v)),
      affectedExecutionIds: [],
      evidenceEvents: ['CALL_BLOCK_CLOSED', 'FUNCTION_CARD_RENDERED'],
      recommendedMitigationEs: 'Limitar el escaneo de bloques al tramo final de la conversación y forzar processFunctionCalls().',
      autoHealable: true,
    })
  }

  // 6. slow_submit_transition & prosemirror_react_state_desync
  if (
    phaseLatencies.composerToSubmitMs.status !== 'ok' ||
    snapshot.sendButtonStuckDisabled ||
    snapshot.composerStateDesyncSuspected ||
    (snapshot.sendButtonEnableDelayMs ?? 0) >= 1200
  ) {
    if (snapshot.composerStateDesyncSuspected || snapshot.sendButtonStuckDisabled) {
      addBottleneck({
        code: 'prosemirror_react_state_desync',
        severity: 'critical',
        phase: 'composer_to_submit',
        title: 'Desincronización entre el DOM del compositor y el estado del botón Send',
        descriptionEs:
          'El texto del resultado fue insertado en el compositor pero el botón de envío permanece deshabilitado sin generación activa.',
        rootCauseHypothesisEs:
          'La mutación directa sobre el editor contenteditable/ProseMirror no notificó al estado controlado de React/host.',
        confidence: 0.94,
        observedMs: snapshot.sendButtonEnableDelayMs ?? phaseLatencies.composerToSubmitMs.maxMs ?? undefined,
        thresholdMs: 1200,
        affectedCallIds: [],
        affectedExecutionIds: [],
        evidenceEvents: ['RESULT_INSERTION_SUCCEEDED', 'AUTO_SUBMIT_ATTEMPT'],
        recommendedMitigationEs:
          'Despachar eventos input/change sintéticos en el compositor sin forzar submitBtn.disabled = false.',
        autoHealable: true,
      })
    }
    if (phaseLatencies.composerToSubmitMs.status !== 'ok') {
      addBottleneck({
        code: 'slow_submit_transition',
        severity: phaseLatencies.composerToSubmitMs.status === 'critical' ? 'critical' : 'warning',
        phase: 'composer_to_submit',
        title: 'Transición lenta entre inserción en compositor y envío del formulario',
        descriptionEs: `La etapa composerToSubmitMs tardó hasta ${phaseLatencies.composerToSubmitMs.maxMs}ms.`,
        rootCauseHypothesisEs: 'Retardo de habilitación del botón Send o demora configurada en autoSubmitDelay.',
        confidence: 0.86,
        observedMs: phaseLatencies.composerToSubmitMs.maxMs ?? undefined,
        thresholdMs: PHASE_THRESHOLDS.composerToSubmitMs.warningMs,
        affectedCallIds: turnTimelines
          .filter(t => t.composerToSubmitMs !== null && t.composerToSubmitMs >= PHASE_THRESHOLDS.composerToSubmitMs.warningMs)
          .map(t => t.callId)
          .filter((v): v is string => Boolean(v)),
        affectedExecutionIds: turnTimelines
          .filter(t => t.composerToSubmitMs !== null && t.composerToSubmitMs >= PHASE_THRESHOLDS.composerToSubmitMs.warningMs)
          .map(t => t.executionId)
          .filter((v): v is string => Boolean(v)),
        evidenceEvents: ['RESULT_INSERTION_SUCCEEDED', 'AUTO_SUBMIT_ATTEMPT', 'AUTO_SUBMIT_RESULT'],
        recommendedMitigationEs: 'Sincronizar inmediatamente el estado del compositor tras insertar el resultado.',
        autoHealable: true,
      })
    }
  }

  // 7. main_thread_jank
  const tbtMs = snapshot.totalBlockingTimeMs ?? 0
  const maxLongTask = snapshot.maxLongTaskMs ?? 0
  const longTaskCount = snapshot.longTaskCount ?? 0
  if (tbtMs >= 300 || maxLongTask >= 200 || (snapshot.visibilityState !== 'hidden' && (snapshot.timerDriftMs ?? 0) >= 450)) {
    addBottleneck({
      code: 'main_thread_jank',
      severity: tbtMs >= 800 || maxLongTask >= 450 ? 'critical' : 'warning',
      phase: 'main_thread',
      title: 'Congelamiento o saturación del hilo principal del navegador',
      descriptionEs:
        `Detectadas ${longTaskCount} tarea(s) larga(s) (bloqueo acumulado ${tbtMs}ms, pico ${maxLongTask}ms).`,
      rootCauseHypothesisEs:
        'Re-renderizados costosos del árbol DOM del chat o parseo repetitivo de bloques de código extensos.',
      confidence: 0.88,
      observedMs: maxLongTask || tbtMs,
      thresholdMs: 200,
      affectedCallIds: [],
      affectedExecutionIds: [],
      evidenceEvents: ['LONGTASK_DETECTED'],
      recommendedMitigationEs: 'Aislar el escaneo de mutaciones a los últimos bloques de la conversación.',
      autoHealable: false,
    })
  }

  // 8. execution_polling_pressure
  const highPollTurns = turnTimelines.filter(t => t.getExecutionPollCount >= 20)
  const handleEmptyEvents = entries.filter(e => e.event === 'HANDLE_EMPTY')
  if (highPollTurns.length > 0 || handleEmptyEvents.length > 0) {
    const maxPolls = highPollTurns.reduce((m, t) => Math.max(m, t.getExecutionPollCount), 0)
    addBottleneck({
      code: 'execution_polling_pressure',
      severity: maxPolls >= 50 || handleEmptyEvents.length > 0 ? 'critical' : 'warning',
      phase: 'tool_execution',
      title: 'Presión excesiva de sondeo (polling) de estado de ejecución',
      descriptionEs:
        `Se observaron hasta ${maxPolls} llamadas GET_EXECUTION_REQUEST en un turno y ${handleEmptyEvents.length} evento(s) HANDLE_EMPTY.`,
      rootCauseHypothesisEs:
        'La resolución por evento push (mcp:execution-updated) no cerró el ciclo a tiempo y el cliente cayó en sondeo intensivo de 500ms.',
      confidence: 0.87,
      affectedCallIds: highPollTurns.map(t => t.callId).filter((v): v is string => Boolean(v)),
      affectedExecutionIds: highPollTurns.map(t => t.executionId).filter((v): v is string => Boolean(v)),
      evidenceEvents: ['GET_EXECUTION_REQUEST', ...(handleEmptyEvents.length > 0 ? ['HANDLE_EMPTY'] : [])],
      recommendedMitigationEs: 'Priorizar la suscripción a eventos mcp:execution-updated sobre el polling continuo.',
      autoHealable: false,
    })
  }

  // 9. delivery_barrier_contention & claim_race_or_revocation
  const totalDeliveryRejected = turnTimelines.reduce((acc, t) => acc + t.deliveryRejectedCount, 0)
  if (totalDeliveryRejected > 0) {
    addBottleneck({
      code: 'delivery_barrier_contention',
      severity: totalDeliveryRejected >= 2 ? 'critical' : 'warning',
      phase: 'result_to_composer',
      title: 'Contención o rechazo en la barrera de entrega de resultados',
      descriptionEs: `Se registraron ${totalDeliveryRejected} evento(s) DELIVERY_RESERVE_REJECTED durante la entrega al compositor.`,
      rootCauseHypothesisEs:
        'Entrega duplicada concurrente o ausencia de executionId al intentar reservar la compuerta de entrega.',
      confidence: 0.89,
      affectedCallIds: turnTimelines.filter(t => t.deliveryRejectedCount > 0).map(t => t.callId).filter((v): v is string => Boolean(v)),
      affectedExecutionIds: turnTimelines
        .filter(t => t.deliveryRejectedCount > 0)
        .map(t => t.executionId)
        .filter((v): v is string => Boolean(v)),
      evidenceEvents: ['DELIVERY_RESERVE_REJECTED'],
      recommendedMitigationEs: 'Garantizar propagación de executionId y liberar reclamos tras fallos de inserción.',
      autoHealable: true,
    })
  }

  const claimRaceTurns = turnTimelines.filter(t => t.claimRejectionsCount > 0 || t.identityRecoveriesCount > 0)
  if (claimRaceTurns.length > 0) {
    addBottleneck({
      code: 'claim_race_or_revocation',
      severity: 'warning',
      phase: 'card_to_auto_execute',
      title: 'Condición de carrera en reclamo de autoejecución o recuperación de identidad',
      descriptionEs:
        `Detectados ${claimRaceTurns.reduce((a, t) => a + t.claimRejectionsCount, 0)} rechazo(s) de reclamo y ` +
        `${claimRaceTurns.reduce((a, t) => a + t.identityRecoveriesCount, 0)} recuperación(es) de identidad de ejecución.`,
      rootCauseHypothesisEs:
        'Múltiples ciclos de renderizado compitieron por reclamar el mismo bloque lógico de herramienta.',
      confidence: 0.84,
      affectedCallIds: claimRaceTurns.map(t => t.callId).filter((v): v is string => Boolean(v)),
      affectedExecutionIds: claimRaceTurns.map(t => t.executionId).filter((v): v is string => Boolean(v)),
      evidenceEvents: ['AUTO_EXECUTION_CLAIM_RESULT', 'START_EXECUTION_IDENTITY_RECOVERY'],
      recommendedMitigationEs: 'Mantener claves de reclamo estables por callId y firma de contenido.',
      autoHealable: true,
    })
  }

  // 10. zombie_turn_lifecycle
  const zombieTurns = turnTimelines.filter(t => t.isZombieTurn)
  if (zombieTurns.length > 0) {
    addBottleneck({
      code: 'zombie_turn_lifecycle',
      severity: 'critical',
      phase: 'result_to_composer',
      title: 'Ciclo de vida de turno incompleto (estado Zombie silencioso)',
      descriptionEs:
        `${zombieTurns.length} turno(s) quedaron truncados sin completar el ciclo de entrega/envío ` +
        `(etapas: ${Array.from(new Set(zombieTurns.map(z => z.zombieStage || 'unknown'))).join(', ')}).`,
      rootCauseHypothesisEs:
        'El flujo entre finalización de herramienta, inserción en compositor y Auto-Submit se interrumpió silenciosamente.',
      confidence: 0.91,
      affectedCallIds: zombieTurns.map(z => z.callId).filter((v): v is string => Boolean(v)),
      affectedExecutionIds: zombieTurns.map(z => z.executionId).filter((v): v is string => Boolean(v)),
      evidenceEvents: ['EXECUTION_COMPLETION', 'RESULT_INSERTION_FAILED'],
      recommendedMitigationEs: 'Re-disparar la entrega o sincronización del compositor mediante el servicio de autocuración.',
      autoHealable: true,
    })
  }

  // 11. progressive_turn_degradation
  const turnDurations = turnTimelines
    .map(t => {
      const stageSum =
        (t.callToCardRenderMs ?? 0) +
        (t.cardToAutoExecuteMs ?? 0) +
        (t.resultToComposerMs ?? 0) +
        (t.composerToSubmitMs ?? 0)
      return stageSum > 0 ? stageSum : t.totalTurnDurationMs
    })
    .filter((v): v is number => typeof v === 'number' && v > 0)

  let progression: FluidityProgressionReport = {
    trend: 'stable',
    degradationRatio: 1,
    initialTurnsAvgMs: null,
    recentTurnsAvgMs: null,
    summaryEs: 'Estabilidad temporal mantenida entre turnos.',
  }

  if (turnDurations.length >= 4) {
    const mid = Math.floor(turnDurations.length / 2)
    const firstHalf = turnDurations.slice(0, mid)
    const secondHalf = turnDurations.slice(mid)
    const initialAvg = Math.max(1, Math.round(firstHalf.reduce((a, b) => a + b, 0) / firstHalf.length))
    const recentAvg = Math.round(secondHalf.reduce((a, b) => a + b, 0) / secondHalf.length)
    const ratio = Number((recentAvg / initialAvg).toFixed(2))

    if (ratio >= 1.5 && recentAvg - initialAvg >= 300) {
      progression = {
        trend: 'degrading',
        degradationRatio: ratio,
        initialTurnsAvgMs: initialAvg,
        recentTurnsAvgMs: recentAvg,
        summaryEs: `Degradación progresiva detectada: los turnos recientes tardan ${ratio}x más que los iniciales (${initialAvg}ms -> ${recentAvg}ms).`,
      }
      addBottleneck({
        code: 'progressive_turn_degradation',
        severity: ratio >= 2.2 ? 'critical' : 'warning',
        phase: 'main_thread',
        title: 'Degradación progresiva de fluidez a lo largo de la sesión',
        descriptionEs: progression.summaryEs,
        rootCauseHypothesisEs:
          'Acumulación progresiva de nodos en el DOM de la conversación o intervalos de observación no liberados.',
        confidence: 0.86,
        observedMs: recentAvg,
        thresholdMs: initialAvg,
        affectedCallIds: [],
        affectedExecutionIds: [],
        evidenceEvents: [],
        recommendedMitigationEs: 'Limpiar observadores de bloques antiguos y acotar el escaneo DOM a los mensajes recientes.',
        autoHealable: true,
      })
    } else if (ratio <= 0.75 && initialAvg - recentAvg >= 200) {
      progression = {
        trend: 'improving',
        degradationRatio: ratio,
        initialTurnsAvgMs: initialAvg,
        recentTurnsAvgMs: recentAvg,
        summaryEs: `Mejora progresiva en tiempos de ciclo de turno (${initialAvg}ms -> ${recentAvg}ms).`,
      }
    } else {
      progression = {
        trend: 'stable',
        degradationRatio: ratio,
        initialTurnsAvgMs: initialAvg,
        recentTurnsAvgMs: recentAvg,
        summaryEs: `Tiempos de ciclo de turno estables (${recentAvg}ms promedio reciente).`,
      }
    }
  }

  let penalty = 0
  for (const b of bottlenecks) {
    penalty += b.severity === 'critical' ? 24 : 12
  }
  const fluidityScore = Math.max(0, Math.min(100, Math.round(100 - penalty)))

  const hasCritical = bottlenecks.some(b => b.severity === 'critical')
  let status: FluidityStatus = 'ok'
  if (hasCritical || fluidityScore < 55) {
    status = 'critical'
  } else if (bottlenecks.length > 0 || fluidityScore < 85) {
    status = 'warning'
  }

  const sortedByImpact = [...bottlenecks].sort((a, b) => {
    if (a.severity !== b.severity) return a.severity === 'critical' ? -1 : 1
    return b.confidence - a.confidence
  })

  const primary = sortedByImpact[0] ?? null
  const rootCauseSummary: FluidityRootCauseSummary = primary
    ? {
        primaryCode: primary.code,
        confidence: primary.confidence,
        hypothesisEs: primary.rootCauseHypothesisEs,
        correlatedFactors: sortedByImpact.map(b => `${b.code} (${b.severity})`),
      }
    : {
        primaryCode: null,
        confidence: 1,
        hypothesisEs: 'No se detectaron anomalías ni fricción en el ciclo de vida de los turnos analizados.',
        correlatedFactors: [],
      }

  const mitigationPlan: FluidityMitigationStep[] = sortedByImpact.map(b => ({
    code: b.code,
    priority: b.severity === 'critical' ? 'high' : 'medium',
    actionEs: b.recommendedMitigationEs,
    nonDestructive: true,
  }))

  const diagnosisEs =
    bottlenecks.length === 0
      ? `Fluidez del puente saludable (${fluidityScore}/100). Todas las fases del turno completaron dentro de los umbrales nominales.`
      : `Diagnóstico de fluidez: ${fluidityScore}/100 (${status.toUpperCase()}). ` +
        sortedByImpact.map(b => `[${b.code}] ${b.title}: ${b.descriptionEs}`).join(' ')

  return {
    analyzedAt: new Date().toISOString(),
    fluidityScore,
    status,
    diagnosis: diagnosisEs,
    diagnosisEs,
    resultToComposerMs: phaseLatencies.resultToComposerMs.lastMs,
    composerToSubmitMs: phaseLatencies.composerToSubmitMs.lastMs,
    callToCardRenderMs: phaseLatencies.callToCardRenderMs.lastMs,
    cardToAutoExecuteMs: phaseLatencies.cardToAutoExecuteMs.lastMs,
    bottlenecks,
    bottleneckCodes: bottlenecks.map(b => b.code),
    phaseLatencies,
    turnTimelines,
    progression,
    rootCauseSummary,
    mitigationPlan,
    privacyVerified: true,
  }
}

/**
 * Stateful and stateless analyzer class for server-side MCP diagnostics integration.
 */
export class BridgeFluidityAnalyzer {
  private entries: ExecutionDiagnosticEntry[] = []
  private phaseSnapshot: FluidityPhaseMetricsSnapshot = { samples: [] }

  constructor(initialInput?: AnalyzeBridgeFluidityInput) {
    if (initialInput?.entries) {
      this.entries = initialInput.entries.map(sanitizeDiagnosticEntry)
    }
    if (initialInput?.phaseMetrics) {
      if (Array.isArray(initialInput.phaseMetrics)) {
        this.phaseSnapshot = { samples: [...initialInput.phaseMetrics] }
      } else {
        this.phaseSnapshot = {
          ...initialInput.phaseMetrics,
          samples: [...(initialInput.phaseMetrics.samples ?? [])],
        }
      }
    }
  }

  public recordEntry(entry: ExecutionDiagnosticEntry): void {
    this.entries.push(sanitizeDiagnosticEntry(entry))
  }

  public recordEntries(entries: ExecutionDiagnosticEntry[]): void {
    for (const entry of entries) {
      this.recordEntry(entry)
    }
  }

  public recordPhaseMetric(sample: TurnPhaseMetricEntry): void {
    if (!this.phaseSnapshot.samples) {
      this.phaseSnapshot.samples = []
    }
    this.phaseSnapshot.samples.push(sample)
  }

  public updatePhaseSnapshot(partial: Partial<FluidityPhaseMetricsSnapshot>): void {
    const existingSamples = this.phaseSnapshot.samples ?? []
    const nextSamples = partial.samples ? [...existingSamples, ...partial.samples] : existingSamples
    this.phaseSnapshot = {
      ...this.phaseSnapshot,
      ...partial,
      samples: nextSamples,
    }
  }

  public reset(): void {
    this.entries = []
    this.phaseSnapshot = { samples: [] }
  }

  public analyze(
    overrideEntries?: ExecutionDiagnosticEntry[] | AnalyzeBridgeFluidityInput,
    overridePhaseMetrics?: FluidityPhaseMetricsSnapshot | TurnPhaseMetricEntry[],
  ): FluidityAnalysisReport {
    if (overrideEntries !== undefined) {
      return analyzeBridgeFluidity(overrideEntries, overridePhaseMetrics)
    }
    return analyzeBridgeFluidity({
      entries: this.entries,
      phaseMetrics: this.phaseSnapshot,
    })
  }
}
