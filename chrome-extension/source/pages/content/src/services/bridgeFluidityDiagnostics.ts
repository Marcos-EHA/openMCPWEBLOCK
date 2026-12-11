/**
 * Live Interaction Fluidity & Turn Lifecycle Self-Diagnostics for OpenMCP Web Bridge.
 *
 * Measures, correlates, diagnoses, and non-destructively mitigates interaction friction
 * across the complete turn lifecycle:
 *  1. Call close (<function_calls> / JSONL function_call_end) -> .function-block card render (callToCardRenderMs)
 *  2. Card streaming completion -> Auto-Execute trigger (cardToAutoExecuteMs)
 *  3. Tool execution result -> Composer insertion completion (resultToComposerMs)
 *  4. Composer insertion -> Send button enablement & form submission (composerToSubmitMs)
 *
 * Also monitors main-thread health (PerformanceObserver 'longtask' + timer drift detector),
 * background tab throttling (document.visibilityState === 'hidden'), contenteditable/ProseMirror
 * insertion retries, React/DOM state desync, composer DOM node replacement races, and
 * stalled/abruptly-ended streams.
 *
 * Privacy guarantee: Never stores or reports prompt text, model responses, or tool argument values.
 */

import { getSidebarLogs, pushSidebarLog, recordExecutionDiagnostic } from '@extension/shared/lib/execution-diagnostics';
import { processFunctionCalls, startDirectMonitoring } from '../render_prescript/src/observer/mutationObserver';
import {
  abruptlyEndedStreams,
  getActiveStreamIntervalCount,
  streamingLastUpdated,
  streamingObservers,
} from '../render_prescript/src/observer/streamObserver';
import { stalledStreams } from '../render_prescript/src/observer/stalledStreamHandler';

export type FluidityHealthStatus = 'ok' | 'warning' | 'critical';

export type TurnPhaseName =
  | 'callToCardRenderMs'
  | 'cardToAutoExecuteMs'
  | 'resultToComposerMs'
  | 'composerToSubmitMs';

export type FluidityBottleneckCode =
  | 'slow_composer_insertion'
  | 'background_tab_throttling'
  | 'auto_execute_delay'
  | 'stream_stagnation'
  | 'slow_card_render'
  | 'slow_submit_transition'
  | 'composer_insertion_retries'
  | 'prosemirror_react_state_desync'
  | 'send_button_enable_delay'
  | 'composer_node_replacement_race'
  | 'main_thread_longtasks'
  | 'foreground_timer_drift'
  | 'abrupt_stream_termination'
  | 'zombie_streaming_card'
  | 'stream_interval_leak'
  | 'progressive_turn_degradation';

export interface TurnPhaseMetricSample {
  phase: TurnPhaseName;
  durationMs: number;
  recordedAt: number;
  turnId?: string;
  callId?: string;
  executionId?: string;
  retries?: number;
  visibilityState: string;
  syntheticOrLive: 'live' | 'recorded';
}

export interface RecordTurnPhaseInput {
  phase: TurnPhaseName | 'call_to_card_render' | 'card_to_auto_execute' | 'result_to_composer' | 'composer_to_submit';
  durationMs: number;
  turnId?: string;
  callId?: string;
  executionId?: string;
  retries?: number;
  timestamp?: number;
  visibilityState?: string;
  /** Any extra metadata; sensitive text fields are stripped automatically */
  meta?: Record<string, unknown>;
}

export interface PhaseLatencySummary {
  lastMs: number | null;
  avgMs: number | null;
  p95Ms: number | null;
  maxMs: number | null;
  sampleCount: number;
  thresholdWarningMs: number;
  thresholdCriticalMs: number;
  status: FluidityHealthStatus;
}

export interface MainThreadHealthMetrics {
  visibilityState: string;
  isHiddenTab: boolean;
  pageHasFocus: boolean;
  hiddenDurationMs: number;
  visibilityTransitionsCount: number;
  longTaskSupported: boolean;
  recentLongTaskCount: number;
  totalBlockingTimeMs: number;
  maxLongTaskMs: number;
  lastTimerDriftMs: number;
  avgTimerDriftMs: number;
  maxTimerDriftMs: number;
  backgroundThrottlingSuspected: boolean;
  foregroundJankSuspected: boolean;
}

export interface InteractionFrictionMetrics {
  composerInsertionRetries: number;
  composerInsertionFailures: number;
  lastInsertionRetryAt: number | null;
  composerNodeReplacementCount: number;
  sendButtonEnableDelayMs: number | null;
  sendButtonStuckDisabled: boolean;
  composerStateDesyncSuspected: boolean;
  abruptlyEndedStreamCount: number;
  stalledStreamCount: number;
  unclosedCodeBlockCount: number;
  zombieStreamingCardCount: number;
  missedAutoExecuteCardCount: number;
  activeStreamIntervals: number;
  activeStreamingObservers: number;
}

export interface FluidityRootCauseHypothesis {
  code: FluidityBottleneckCode;
  severity: 'warning' | 'critical';
  confidence: number;
  title: string;
  explanationEs: string;
  correlatedSignals: string[];
  canAutoMitigate: boolean;
  recommendedActionEs: string;
}

export interface ProgressiveDegradationAnalysis {
  trend: 'stable' | 'improving' | 'degrading';
  degradationRatio: number;
  recentTurnAvgMs: number | null;
  baselineTurnAvgMs: number | null;
  explanationEs: string;
}

export interface BridgeFluidityReport {
  capturedAt: number;
  fluidityScore: number;
  status: FluidityHealthStatus;
  diagnosis: string;
  diagnosisEs: string;
  confidenceScore: number;
  resultToComposerMs: number | null;
  composerToSubmitMs: number | null;
  callToCardRenderMs: number | null;
  cardToAutoExecuteMs: number | null;
  latencies: {
    resultToComposerMs: number | null;
    composerToSubmitMs: number | null;
    callToCardRenderMs: number | null;
    cardToAutoExecuteMs: number | null;
    byPhase: Record<TurnPhaseName, PhaseLatencySummary>;
  };
  mainThread: MainThreadHealthMetrics;
  friction: InteractionFrictionMetrics;
  bottlenecks: FluidityBottleneckCode[];
  rootCauses: FluidityRootCauseHypothesis[];
  progression: ProgressiveDegradationAnalysis;
  /** Cost/health of the diagnostics themselves (numbers only). Lets readers tell "nothing wrong" apart from "scan paused by the circuit breaker". */
  diagnosticsCost: ReturnType<typeof getDomScanCostStats>;
  privacyGuaranteed: true;
}

export interface FluidityMitigationResult {
  mitigatedAt: number;
  actionsTaken: string[];
  reportBefore: BridgeFluidityReport;
  reportAfter: BridgeFluidityReport;
}

const PHASE_THRESHOLDS: Record<TurnPhaseName, { warningMs: number; criticalMs: number }> = {
  callToCardRenderMs: { warningMs: 650, criticalMs: 2200 },
  cardToAutoExecuteMs: { warningMs: 1200, criticalMs: 3500 },
  resultToComposerMs: { warningMs: 900, criticalMs: 2800 },
  composerToSubmitMs: { warningMs: 1400, criticalMs: 4000 },
};

const STOP_BUTTON_SELECTORS = [
  '[data-testid="stop-button"]',
  'button[aria-label*="Stop" i]',
  'button[aria-label*="Detener" i]',
  'button[title*="Stop" i]',
  'button[data-testid*="stop" i]',
].join(', ');

const SUBMIT_BUTTON_SELECTORS = [
  'button[data-testid="send-button"]',
  'button[data-testid*="send" i]',
  'form button[type="submit"]',
  'button[aria-label*="Send" i]',
  'button[aria-label*="Enviar" i]',
  'button[aria-label*="Submit" i]',
].join(', ');

const COMPOSER_INPUT_SELECTORS = [
  '#prompt-textarea',
  'textarea',
  '[contenteditable="true"][role="textbox"]',
  'div.ProseMirror[contenteditable="true"]',
  '[data-testid="composer-input"]',
  '[contenteditable="true"]',
].join(', ');

const MAX_PHASE_SAMPLES = 60;
const LONGTASK_WINDOW_MS = 60_000;
const TIMER_DRIFT_EXPECTED_MS = 1000;
const MAX_DRIFT_SAMPLES = 30;

const phaseSamples: Record<TurnPhaseName, TurnPhaseMetricSample[]> = {
  callToCardRenderMs: [],
  cardToAutoExecuteMs: [],
  resultToComposerMs: [],
  composerToSubmitMs: [],
};

interface LongTaskSample {
  startTime: number;
  durationMs: number;
  recordedAt: number;
}

const longTaskSamples: LongTaskSample[] = [];
const timerDriftSamples: { driftMs: number; hidden: boolean; recordedAt: number }[] = [];

let longTaskSupported = false;
let performanceObserverInstance: PerformanceObserver | null = null;
let driftIntervalId: ReturnType<typeof setInterval> | null = null;
let lastDriftTickAt = 0;
let hiddenSinceAt: number | null = null;
let accumulatedHiddenMs = 0;
let visibilityTransitionsCount = 0;
let composerInsertionRetriesCount = 0;
let composerInsertionFailuresCount = 0;
let lastInsertionRetryTimestamp: number | null = null;
let composerNodeReplacementCount = 0;
let lastObservedComposerElement: HTMLElement | null = null;
let composerPopulatedSinceAt: number | null = null;
let lastMeasuredSendEnableDelayMs: number | null = null;
let lastScannedLogId = 0;
let domMutationObserver: MutationObserver | null = null;
let monitoringStarted = false;

// Live turn tracking timestamps
// PERFORMANCE/MEMORY: these maps are keyed by call/execution id and only cleaned when a turn
// completes cleanly. A session running for days (or turns that never finish) would grow them
// forever, so they are capped. Map keeps insertion order: the oldest entry is evicted first, and
// re-setting a key refreshes it so an in-flight measurement is never the one dropped.
const MAX_TIMESTAMP_ENTRIES = 200;

// Unique per loaded copy of this module. Lets startBridgeFluidityMonitoring() tell its own
// window registration apart from one left by an older copy (hot reload / duplicate bundle).
const FLUIDITY_INSTANCE_TOKEN = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

class BoundedTimestampMap extends Map<string, number> {
  override set(key: string, value: number): this {
    if (this.has(key)) this.delete(key);
    super.set(key, value);
    while (this.size > MAX_TIMESTAMP_ENTRIES) {
      const oldest = this.keys().next();
      if (oldest.done) break;
      this.delete(oldest.value);
    }
    return this;
  }
}

const callClosedTimestamps = new BoundedTimestampMap();
const cardStreamingEndTimestamps = new BoundedTimestampMap();
const resultReadyTimestamps = new BoundedTimestampMap();
const composerInsertedTimestamps = new BoundedTimestampMap();
const observedClosedPreElements = new WeakMap<Element, number>();
const observedRenderedCards = new WeakSet<Element>();
const observedCompletedCards = new WeakMap<Element, number>();

/**
 * Normalizes any phase alias into the canonical TurnPhaseName.
 */
export function normalizePhaseName(raw: RecordTurnPhaseInput['phase']): TurnPhaseName | null {
  switch (raw) {
    case 'callToCardRenderMs':
    case 'call_to_card_render':
      return 'callToCardRenderMs';
    case 'cardToAutoExecuteMs':
    case 'card_to_auto_execute':
      return 'cardToAutoExecuteMs';
    case 'resultToComposerMs':
    case 'result_to_composer':
      return 'resultToComposerMs';
    case 'composerToSubmitMs':
    case 'composer_to_submit':
      return 'composerToSubmitMs';
    default:
      return null;
  }
}

/**
 * Sanitizes identifiers to ensure no prompt or tool argument text is ever retained.
 */
function sanitizeIdentifier(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 96) return undefined;
  if (/\s/.test(trimmed) || trimmed.includes('{') || trimmed.includes('<')) return undefined;
  return trimmed.replace(/[^a-zA-Z0-9_:.-]/g, '').slice(0, 64) || undefined;
}

/**
 * Records a turn lifecycle phase metric safely (ignoring any private payload fields).
 */
export function recordTurnPhaseMetric(
  phaseOrInput: TurnPhaseName | RecordTurnPhaseInput,
  durationMsArg?: number,
  extraArg?: { turnId?: string; callId?: string; executionId?: string; retries?: number },
): TurnPhaseMetricSample | null {
  const input: RecordTurnPhaseInput =
    typeof phaseOrInput === 'string'
      ? {
          phase: phaseOrInput,
          durationMs: typeof durationMsArg === 'number' ? durationMsArg : 0,
          turnId: extraArg?.turnId,
          callId: extraArg?.callId,
          executionId: extraArg?.executionId,
          retries: extraArg?.retries,
        }
      : phaseOrInput;

  const canonicalPhase = normalizePhaseName(input?.phase);
  if (!canonicalPhase) return null;

  const numericDuration = Number(input.durationMs);
  if (!Number.isFinite(numericDuration) || numericDuration < 0) return null;

  const clampedDuration = Math.min(Math.round(numericDuration), 600_000);
  const now = typeof input.timestamp === 'number' && Number.isFinite(input.timestamp) ? input.timestamp : Date.now();
  const visibility =
    typeof input.visibilityState === 'string'
      ? input.visibilityState
      : typeof document !== 'undefined'
        ? document.visibilityState
        : 'visible';

  if (typeof input.retries === 'number' && input.retries > 0) {
    composerInsertionRetriesCount += Math.round(input.retries);
    lastInsertionRetryTimestamp = now;
  }

  const sample: TurnPhaseMetricSample = {
    phase: canonicalPhase,
    durationMs: clampedDuration,
    recordedAt: now,
    turnId: sanitizeIdentifier(input.turnId),
    callId: sanitizeIdentifier(input.callId),
    executionId: sanitizeIdentifier(input.executionId),
    retries: typeof input.retries === 'number' && input.retries >= 0 ? Math.round(input.retries) : undefined,
    visibilityState: visibility,
    syntheticOrLive: 'recorded',
  };

  const list = phaseSamples[canonicalPhase];
  list.push(sample);
  if (list.length > MAX_PHASE_SAMPLES) {
    list.splice(0, list.length - MAX_PHASE_SAMPLES);
  }

  return sample;
}

/**
 * Records a composer insertion attempt outcome (retries, failures, duration) without storing text.
 */
export function recordComposerInsertionAttempt(opts: {
  success: boolean;
  retries?: number;
  durationMs?: number;
  callId?: string;
  executionId?: string;
}): void {
  const now = Date.now();
  if (typeof opts.retries === 'number' && opts.retries > 0) {
    composerInsertionRetriesCount += Math.round(opts.retries);
    lastInsertionRetryTimestamp = now;
  }
  if (!opts.success) {
    composerInsertionFailuresCount++;
    lastInsertionRetryTimestamp = now;
  }
  if (typeof opts.durationMs === 'number' && opts.durationMs >= 0) {
    recordTurnPhaseMetric({
      phase: 'resultToComposerMs',
      durationMs: opts.durationMs,
      callId: opts.callId,
      executionId: opts.executionId,
      timestamp: now,
    });
  }
}

export function getTurnPhaseMetricsHistory(): Record<TurnPhaseName, TurnPhaseMetricSample[]> {
  return {
    callToCardRenderMs: [...phaseSamples.callToCardRenderMs],
    cardToAutoExecuteMs: [...phaseSamples.cardToAutoExecuteMs],
    resultToComposerMs: [...phaseSamples.resultToComposerMs],
    composerToSubmitMs: [...phaseSamples.composerToSubmitMs],
  };
}

export function resetBridgeFluidityState(): void {
  (Object.keys(phaseSamples) as TurnPhaseName[]).forEach(key => {
    phaseSamples[key].length = 0;
  });
  longTaskSamples.length = 0;
  timerDriftSamples.length = 0;
  composerInsertionRetriesCount = 0;
  composerInsertionFailuresCount = 0;
  lastInsertionRetryTimestamp = null;
  composerNodeReplacementCount = 0;
  lastObservedComposerElement = null;
  composerPopulatedSinceAt = null;
  lastMeasuredSendEnableDelayMs = null;
  lastScannedLogId = 0;
  callClosedTimestamps.clear();
  cardStreamingEndTimestamps.clear();
  resultReadyTimestamps.clear();
  composerInsertedTimestamps.clear();
  visibleElementCache.clear();
  resetDomScanGuard();
}

function isElementVisible(el: Element | null): el is HTMLElement {
  if (!el || !(el instanceof HTMLElement)) return false;
  if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) {
      return false;
    }
  }
  if (typeof el.getBoundingClientRect === 'function') {
    const rect = el.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) return false;
  }
  return true;
}

// PERFORMANCE: bounded candidate evaluation + reuse of the last known-good element.
// isElementVisible() forces style/layout reads, so we never evaluate more than a few nodes
// and we skip the document-wide query entirely while the previous match is still attached.
const VISIBLE_ELEMENT_MAX_CANDIDATES = 6;
const visibleElementCache = new Map<string, HTMLElement>();

function findVisibleElement(selectors: string): HTMLElement | null {
  if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return null;
  try {
    const cached = visibleElementCache.get(selectors);
    if (cached) {
      if (cached.isConnected && isElementVisible(cached)) return cached;
      visibleElementCache.delete(selectors);
    }
    const nodes = document.querySelectorAll(selectors);
    const limit = Math.min(nodes.length, VISIBLE_ELEMENT_MAX_CANDIDATES);
    for (let i = 0; i < limit; i++) {
      const node = nodes[i];
      if (node && isElementVisible(node)) {
        visibleElementCache.set(selectors, node);
        return node;
      }
    }
  } catch {
    // Ignore invalid selector in unusual host DOMs
  }
  return null;
}

function readComposerCharLength(el: HTMLElement | null): number {
  if (!el) return 0;
  const maybeValue = (el as HTMLTextAreaElement).value;
  if (typeof maybeValue === 'string') {
    return maybeValue.trim().length;
  }
  return (el.textContent || '').trim().length;
}

function isButtonDisabled(btn: HTMLElement | null): boolean {
  if (!btn) return true;
  if ((btn as HTMLButtonElement).disabled === true) return true;
  const ariaDisabled = btn.getAttribute?.('aria-disabled');
  if (ariaDisabled === 'true') return true;
  if (btn.hasAttribute?.('disabled')) return true;
  return false;
}

/**
 * Ingests recent sidebar diagnostic logs to automatically derive phase timings and retry counts
 * without requiring intrusive edits in other modules.
 */
function syncFromSidebarDiagnosticLogs(): void {
  try {
    const logs = getSidebarLogs();
    for (const entry of logs) {
      if (entry.id <= lastScannedLogId) continue;
      lastScannedLogId = entry.id;

      const ts = Date.parse(entry.timestamp) || Date.now();
      const details = (entry.details || {}) as Record<string, unknown>;
      const callId = sanitizeIdentifier(details.callId) || 'default';
      const executionId = sanitizeIdentifier(details.executionId);
      const key = executionId || callId;

      if (entry.event === 'AUTO_EXECUTION_SCHEDULED') {
        cardStreamingEndTimestamps.set(key, ts);
      } else if (entry.event === 'AUTO_EXECUTION_TRIGGERED' || entry.event === 'EXECUTE_BUTTON_CLICKED') {
        const startedAt = cardStreamingEndTimestamps.get(key) ?? cardStreamingEndTimestamps.get(callId);
        if (typeof startedAt === 'number' && ts >= startedAt) {
          recordTurnPhaseMetric({
            phase: 'cardToAutoExecuteMs',
            durationMs: ts - startedAt,
            callId,
            executionId,
            timestamp: ts,
          });
          cardStreamingEndTimestamps.delete(key);
        }
      } else if (entry.event === 'EXECUTION_RESULT_DELIVERED') {
        const readyAt = resultReadyTimestamps.get(key) ?? resultReadyTimestamps.get(callId);
        if (typeof readyAt === 'number' && ts >= readyAt) {
          recordTurnPhaseMetric({
            phase: 'resultToComposerMs',
            durationMs: ts - readyAt,
            callId,
            executionId,
            timestamp: ts,
          });
          resultReadyTimestamps.delete(key);
        }
        composerInsertedTimestamps.set(key, ts);
      } else if (entry.event === 'AUTO_EXECUTION_SKIPPED') {
        const reason = String(details.reason || '');
        if (reason.includes('retry') || reason.includes('claim')) {
          lastInsertionRetryTimestamp = ts;
        }
      }
    }
  } catch {
    // Never break page execution
  }
}

/**
 * Scans live DOM for:
 * 1. Closed <function_calls> or JSONL function_call_end blocks -> measures callToCardRenderMs when .function-block appears.
 * 2. Completed .function-block cards -> measures cardToAutoExecuteMs and detects zombie streaming states.
 * 3. Composer text vs Send button state -> measures sendButtonEnableDelayMs, node replacement races, and ProseMirror/React state desync.
 */
function inspectLiveDomTransitionsUncached(): {
  unclosedCodeBlockCount: number;
  zombieStreamingCardCount: number;
  missedAutoExecuteCardCount: number;
  sendButtonStuckDisabled: boolean;
  composerStateDesyncSuspected: boolean;
} {
  if (typeof document === 'undefined' || !document.body || typeof document.querySelectorAll !== 'function') {
    return {
      unclosedCodeBlockCount: 0,
      zombieStreamingCardCount: 0,
      missedAutoExecuteCardCount: 0,
      sendButtonStuckDisabled: false,
      composerStateDesyncSuspected: false,
    };
  }

  const now = Date.now();
  const stopBtn = findVisibleElement(STOP_BUTTON_SELECTORS);
  const stopButtonVisible = Boolean(stopBtn);

  // 1. Inspect code/pre blocks for closed calls or unclosed stagnant streams
  // PERFORMANCE: never materialize every node of a long conversation. Live collections
  // are cached by the browser; we only index the last few items from the end.
  const tailOf = (tag: string, count: number): Element[] => {
    try {
      if (typeof document.getElementsByTagName === 'function') {
        const live = document.getElementsByTagName(tag);
        const out: Element[] = [];
        for (let i = Math.max(0, live.length - count); i < live.length; i++) {
          const el = live[i];
          if (el) out.push(el);
        }
        return out;
      }
    } catch {
      // fall through to the selector-based fallback
    }
    return Array.from(document.querySelectorAll(tag)).slice(-count);
  };
  let unclosedCodeBlockCount = 0;
  // Function calls live in <pre>; standalone inline <code> is rare, so only a short tail is checked.
  const tailBlocks = [...tailOf('pre', 15), ...tailOf('code', 6)];

  for (const block of tailBlocks) {
    if (block.tagName?.toLowerCase() === 'code' && block.closest?.('pre')) continue;
    if (block.closest?.('.function-block, .function-result, .mcp-function-result')) continue;

    const text = block.textContent || '';
    const hasXmlStart = text.includes('<function_calls>') || text.includes('<invoke');
    const hasJsonStart = text.includes('"function_call_start"');
    if (!hasXmlStart && !hasJsonStart) continue;

    const hasXmlEnd = text.includes('</function_calls>') || text.includes('</invoke>');
    const hasJsonEnd = text.includes('"function_call_end"');
    const isClosed = (hasXmlStart && hasXmlEnd) || (hasJsonStart && hasJsonEnd);

    const blockId = block.getAttribute?.('data-block-id') || '';
    const hasAssociatedCard = Boolean(
      block.closest?.('.function-block') ||
        block.previousElementSibling?.classList?.contains('function-block') ||
        block.nextElementSibling?.classList?.contains('function-block') ||
        block.parentElement?.querySelector?.('.function-block'),
    );

    if (isClosed) {
      if (!observedClosedPreElements.has(block)) {
        observedClosedPreElements.set(block, now);
        if (blockId) callClosedTimestamps.set(blockId, now);
      }
      const closedAt = observedClosedPreElements.get(block) ?? now;
      if (hasAssociatedCard && !observedRenderedCards.has(block)) {
        observedRenderedCards.add(block);
        recordTurnPhaseMetric({
          phase: 'callToCardRenderMs',
          durationMs: Math.max(1, now - closedAt),
          callId: blockId || undefined,
          timestamp: now,
        });
      }
    } else if (!stopButtonVisible) {
      const lastUpdated = blockId ? streamingLastUpdated.get(blockId) : undefined;
      if (!lastUpdated || now - lastUpdated > 3500) {
        unclosedCodeBlockCount++;
      }
    }
  }

  // 2. Inspect rendered .function-block cards for zombie streaming or missed auto-execution
  // PERFORMANCE: only the last few cards matter; read them from the end of a live collection.
  const visualCards: Element[] = (() => {
    try {
      if (typeof document.getElementsByClassName === 'function') {
        const live = document.getElementsByClassName('function-block');
        const out: Element[] = [];
        for (let i = Math.max(0, live.length - 8); i < live.length; i++) {
          const el = live[i];
          if (el) out.push(el);
        }
        return out;
      }
    } catch {
      // fall through to selector fallback
    }
    return Array.from(document.querySelectorAll('.function-block')).slice(-8);
  })();
  let zombieStreamingCardCount = 0;
  let missedAutoExecuteCardCount = 0;
  const automationState = typeof window !== 'undefined' ? (window as any).__mcpAutomationState : undefined;
  const autoExecuteEnabled = Boolean(automationState?.autoExecute);

  for (const card of visualCards.slice(-8)) {
    const cardId = card.getAttribute?.('data-block-id') || card.getAttribute?.('data-call-id') || '';
    const isMarkedStreaming =
      card.classList?.contains('function-loading') ||
      card.getAttribute?.('data-streaming') === 'true' ||
      Boolean(card.querySelector?.('.spinner, [data-streaming="true"]'));

    if (isMarkedStreaming) {
      const lastStreamUpdate = cardId ? streamingLastUpdated.get(cardId) : undefined;
      const quietMs = lastStreamUpdate ? now - lastStreamUpdate : 5000;
      if (!stopButtonVisible && quietMs > 4000) {
        zombieStreamingCardCount++;
      }
    } else {
      if (!observedCompletedCards.has(card)) {
        observedCompletedCards.set(card, now);
        if (cardId && !cardStreamingEndTimestamps.has(cardId)) {
          cardStreamingEndTimestamps.set(cardId, now);
        }
      }
    }
  }

  const lastCard = visualCards.at(-1) as HTMLElement | undefined;
  if (lastCard && autoExecuteEnabled && !stopButtonVisible) {
    const completedAt = observedCompletedCards.get(lastCard);
    const executeBtn = lastCard.querySelector?.('.execute-button') as HTMLButtonElement | null;
    const hasResultAlready = Boolean(
      lastCard.querySelector?.('.function-result, .mcp-function-result, [data-execution-status="completed"]'),
    );
    const isStillStreaming =
      lastCard.classList?.contains('function-loading') ||
      Boolean(lastCard.querySelector?.('.spinner, [data-streaming="true"]'));

    if (
      !isStillStreaming &&
      !hasResultAlready &&
      executeBtn &&
      !executeBtn.disabled &&
      typeof completedAt === 'number' &&
      now - completedAt > 2500
    ) {
      missedAutoExecuteCardCount = 1;
    }
  }

  // 3. Inspect composer & submit button state + detect unexpected composer DOM node replacement
  const composer = findVisibleElement(COMPOSER_INPUT_SELECTORS);
  if (composer) {
    if (lastObservedComposerElement && lastObservedComposerElement !== composer) {
      if (!lastObservedComposerElement.isConnected) {
        composerNodeReplacementCount++;
      }
    }
    lastObservedComposerElement = composer;
  }

  const submitBtn = findVisibleElement(SUBMIT_BUTTON_SELECTORS);
  const composerChars = readComposerCharLength(composer);
  let sendButtonStuckDisabled = false;
  let composerStateDesyncSuspected = false;

  if (composerChars > 0) {
    if (composerPopulatedSinceAt === null) {
      composerPopulatedSinceAt = now;
    }
    const populatedDurationMs = now - composerPopulatedSinceAt;
    const submitDisabled = isButtonDisabled(submitBtn);

    if (!submitDisabled && populatedDurationMs >= 0 && lastMeasuredSendEnableDelayMs === null) {
      lastMeasuredSendEnableDelayMs = populatedDurationMs;
    }

    if (submitDisabled && !stopButtonVisible && populatedDurationMs > 1200) {
      sendButtonStuckDisabled = true;
      if (composer && (composer.isContentEditable || composer.classList?.contains('ProseMirror'))) {
        composerStateDesyncSuspected = true;
      }
    }
  } else {
    composerPopulatedSinceAt = null;
    lastMeasuredSendEnableDelayMs = null;
  }

  return {
    unclosedCodeBlockCount,
    zombieStreamingCardCount,
    missedAutoExecuteCardCount,
    sendButtonStuckDisabled,
    composerStateDesyncSuspected,
  };
}

/* ------------------------------------------------------------------ *
 * Performance guard for the live DOM scan.
 *
 * The raw scan touches the DOM (querySelectorAll, getComputedStyle,
 * getBoundingClientRect) and its cost grows with conversation length.
 * It must never run per-mutation or per-caller, so every access goes
 * through this wrapper which provides:
 *  - a result cache with an adaptive minimum interval,
 *  - a self-measured cost budget (target duty cycle ~2% of main thread),
 *  - no scanning while the tab is hidden,
 *  - exponential-ish backoff when a scan is expensive.
 * ------------------------------------------------------------------ */
type LiveDomFriction = ReturnType<typeof inspectLiveDomTransitionsUncached>;

const DOM_SCAN_MIN_INTERVAL_MS = 2000;
const DOM_SCAN_MAX_INTERVAL_MS = 30_000;
const DOM_SCAN_DUTY_FACTOR = 50; // interval >= cost * 50  => <= 2% duty cycle
const DOM_SCAN_SLOW_COST_MS = 12;

let lastDomScanAt = 0;
let lastDomScanResult: LiveDomFriction | null = null;
let domScanIntervalMs = DOM_SCAN_MIN_INTERVAL_MS;
let domScanLastCostMs = 0;
let domScanAvgCostMs = 0;
let domScanMaxCostMs = 0;
let domScanRunCount = 0;
let domScanSkippedCount = 0;
let domScanSlowCount = 0;

function perfNow(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now();
}

function emptyDomFriction(): LiveDomFriction {
  return {
    unclosedCodeBlockCount: 0,
    zombieStreamingCardCount: 0,
    missedAutoExecuteCardCount: 0,
    sendButtonStuckDisabled: false,
    composerStateDesyncSuspected: false,
  };
}

function resetDomScanGuard(): void {
  lastDomScanAt = 0;
  lastDomScanResult = null;
  domScanIntervalMs = DOM_SCAN_MIN_INTERVAL_MS;
  domScanLastCostMs = 0;
  domScanAvgCostMs = 0;
  domScanMaxCostMs = 0;
  domScanRunCount = 0;
  domScanSkippedCount = 0;
  domScanSlowCount = 0;
  domScanBreakerStrikes = 0;
  domScanBreakerOpenUntil = 0;
  domScanBreakerTripCount = 0;
  lastForcedDomScanAt = 0;
}

/** Cost telemetry of the diagnostics themselves (numbers only, no content). */
function getDomScanCostStats(): {
  runs: number;
  skipped: number;
  slowRuns: number;
  lastCostMs: number;
  avgCostMs: number;
  maxCostMs: number;
  currentIntervalMs: number;
  breakerOpen: boolean;
  breakerTrips: number;
  breakerReopensInMs: number;
} {
  const nowMs = Date.now();
  return {
    breakerOpen: domScanBreakerOpenUntil > nowMs,
    breakerTrips: domScanBreakerTripCount,
    breakerReopensInMs: Math.max(0, domScanBreakerOpenUntil - nowMs),
    runs: domScanRunCount,
    skipped: domScanSkippedCount,
    slowRuns: domScanSlowCount,
    lastCostMs: Number(domScanLastCostMs.toFixed(2)),
    avgCostMs: Number(domScanAvgCostMs.toFixed(2)),
    maxCostMs: Number(domScanMaxCostMs.toFixed(2)),
    currentIntervalMs: domScanIntervalMs,
  };
}

/**
 * Rate-limited, cost-budgeted entry point for the DOM scan.
 * `force` is reserved for explicit user-initiated healing, never for timers/observers.
 */
const DOM_SCAN_FORCED_MIN_INTERVAL_MS = 400;
let lastForcedDomScanAt = 0;

// Circuit breaker: if scans keep being expensive (several frames each), the diagnostics switch
// the DOM scan off for a cooldown instead of making the host page worse. Timer-based and
// state-based signals (recordPhase, longtask, drift) keep working while the breaker is open.
const DOM_SCAN_BREAKER_COST_MS = 40;
const DOM_SCAN_BREAKER_STRIKES = 3;
const DOM_SCAN_BREAKER_COOLDOWN_MS = 5 * 60_000;
let domScanBreakerStrikes = 0;
let domScanBreakerOpenUntil = 0;
let domScanBreakerTripCount = 0;

function isDomScanBreakerOpen(now: number): boolean {
  if (domScanBreakerOpenUntil === 0) return false;
  if (now < domScanBreakerOpenUntil) return true;
  // Cooldown elapsed: half-open. One probe scan is allowed; if it is slow again it re-trips at once.
  domScanBreakerOpenUntil = 0;
  domScanBreakerStrikes = DOM_SCAN_BREAKER_STRIKES - 1;
  return false;
}

function inspectLiveDomTransitions(force = false, afterMutation = false): LiveDomFriction {
  const now = Date.now();

  if (isDomScanBreakerOpen(now)) {
    domScanSkippedCount++;
    return lastDomScanResult ?? emptyDomFriction();
  }

  if (lastDomScanResult) {
    if (force) {
      // Forced scans are still rate-limited so a looping heal can never become a load source.
      // The only exception is the read taken right after healing changed the DOM, which must be fresh.
      if (!afterMutation && now - lastForcedDomScanAt < DOM_SCAN_FORCED_MIN_INTERVAL_MS) {
        domScanSkippedCount++;
        return lastDomScanResult;
      }
    } else {
      const hidden = typeof document !== 'undefined' && document.visibilityState === 'hidden';
      if (hidden || now - lastDomScanAt < domScanIntervalMs) {
        domScanSkippedCount++;
        return lastDomScanResult;
      }
    }
  }
  if (force) lastForcedDomScanAt = now;

  const startedAt = perfNow();
  let result: LiveDomFriction;
  try {
    result = inspectLiveDomTransitionsUncached();
  } catch {
    result = lastDomScanResult ?? emptyDomFriction();
  }
  const cost = Math.max(0, perfNow() - startedAt);

  domScanRunCount++;
  domScanLastCostMs = cost;
  domScanMaxCostMs = Math.max(domScanMaxCostMs, cost);
  domScanAvgCostMs = domScanRunCount === 1 ? cost : domScanAvgCostMs * 0.8 + cost * 0.2;
  if (cost > DOM_SCAN_SLOW_COST_MS) domScanSlowCount++;

  // Circuit breaker accounting: consecutive very expensive scans open the breaker; a cheap scan
  // clears the strikes so isolated spikes (e.g. a GC pause) never switch the diagnostics off.
  if (cost > DOM_SCAN_BREAKER_COST_MS) {
    domScanBreakerStrikes++;
    if (domScanBreakerStrikes >= DOM_SCAN_BREAKER_STRIKES) {
      domScanBreakerOpenUntil = Date.now() + DOM_SCAN_BREAKER_COOLDOWN_MS;
      domScanBreakerTripCount++;
      domScanBreakerStrikes = 0;
    }
  } else {
    domScanBreakerStrikes = 0;
  }

  // Adaptive spacing: the more expensive the scan, the less often it may run.
  const targetInterval = Math.round(Math.max(domScanAvgCostMs, cost) * DOM_SCAN_DUTY_FACTOR);
  domScanIntervalMs = Math.min(DOM_SCAN_MAX_INTERVAL_MS, Math.max(DOM_SCAN_MIN_INTERVAL_MS, targetInterval));

  lastDomScanAt = Date.now();
  lastDomScanResult = result;
  return result;
}

function summarizePhaseLatency(phase: TurnPhaseName): PhaseLatencySummary {
  const samples = phaseSamples[phase];
  const thresholds = PHASE_THRESHOLDS[phase];

  if (samples.length === 0) {
    return {
      lastMs: null,
      avgMs: null,
      p95Ms: null,
      maxMs: null,
      sampleCount: 0,
      thresholdWarningMs: thresholds.warningMs,
      thresholdCriticalMs: thresholds.criticalMs,
      status: 'ok',
    };
  }

  const durations = samples.map(s => s.durationMs);
  const lastMs = durations[durations.length - 1] ?? null;
  const sum = durations.reduce((acc, v) => acc + v, 0);
  const avgMs = Math.round(sum / durations.length);
  const sorted = [...durations].sort((a, b) => a - b);
  const p95Idx = Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95));
  const p95Ms = sorted[p95Idx] ?? lastMs;
  const maxMs = sorted[sorted.length - 1] ?? lastMs;

  const referenceMs = lastMs !== null ? Math.max(lastMs, avgMs) : avgMs;
  let status: FluidityHealthStatus = 'ok';
  if (referenceMs >= thresholds.criticalMs) {
    status = 'critical';
  } else if (referenceMs >= thresholds.warningMs) {
    status = 'warning';
  }

  return {
    lastMs,
    avgMs,
    p95Ms,
    maxMs,
    sampleCount: samples.length,
    thresholdWarningMs: thresholds.warningMs,
    thresholdCriticalMs: thresholds.criticalMs,
    status,
  };
}

function analyzeProgressiveTurnDegradation(): ProgressiveDegradationAnalysis {
  const allSamples = [
    ...phaseSamples.callToCardRenderMs,
    ...phaseSamples.cardToAutoExecuteMs,
    ...phaseSamples.resultToComposerMs,
    ...phaseSamples.composerToSubmitMs,
  ].sort((a, b) => a.recordedAt - b.recordedAt);

  if (allSamples.length < 4) {
    return {
      trend: 'stable',
      degradationRatio: 1,
      recentTurnAvgMs:
        allSamples.length > 0
          ? Math.round(allSamples.reduce((a, b) => a + b.durationMs, 0) / allSamples.length)
          : null,
      baselineTurnAvgMs: null,
      explanationEs: 'Muestras insuficientes para evaluar tendencia de degradación entre turnos.',
    };
  }

  const half = Math.floor(allSamples.length / 2);
  const baselineSlice = allSamples.slice(0, half);
  const recentSlice = allSamples.slice(half);

  const baselineAvg = Math.max(1, Math.round(baselineSlice.reduce((a, b) => a + b.durationMs, 0) / baselineSlice.length));
  const recentAvg = Math.round(recentSlice.reduce((a, b) => a + b.durationMs, 0) / recentSlice.length);
  const ratio = Number((recentAvg / baselineAvg).toFixed(2));

  if (ratio >= 1.5 && recentAvg - baselineAvg >= 350) {
    return {
      trend: 'degrading',
      degradationRatio: ratio,
      recentTurnAvgMs: recentAvg,
      baselineTurnAvgMs: baselineAvg,
      explanationEs: `Se observa degradación progresiva entre turnos (${ratio}x más lento: promedio inicial ${baselineAvg}ms vs reciente ${recentAvg}ms).`,
    };
  }

  if (ratio <= 0.75 && baselineAvg - recentAvg >= 200) {
    return {
      trend: 'improving',
      degradationRatio: ratio,
      recentTurnAvgMs: recentAvg,
      baselineTurnAvgMs: baselineAvg,
      explanationEs: `La fluidez de interacción mejoró respecto a los turnos iniciales (${baselineAvg}ms -> ${recentAvg}ms).`,
    };
  }

  return {
    trend: 'stable',
    degradationRatio: ratio,
    recentTurnAvgMs: recentAvg,
    baselineTurnAvgMs: baselineAvg,
    explanationEs: `Latencia de ciclo de turno estable (${recentAvg}ms promedio reciente).`,
  };
}

/**
 * Builds the live Bridge Fluidity Report with root-cause inference, score (0..100),
 * status ('ok' | 'warning' | 'critical'), and Spanish narrative (zero private content).
 */
export function getBridgeFluidityReport(options?: { force?: boolean; afterMutation?: boolean }): BridgeFluidityReport {
  // `force` is only honoured for explicit healing flows. Timers, sidebars and watchdogs
  // call this without arguments and therefore always benefit from the scan cache.
  const afterMutationScan = options !== null && typeof options === 'object' && options.afterMutation === true;
  const forceFreshScan =
    afterMutationScan || (options !== null && typeof options === 'object' && options.force === true);
  syncFromSidebarDiagnosticLogs();

  const now = Date.now();
  const domFriction = inspectLiveDomTransitions(forceFreshScan, afterMutationScan);

  // Prune old longtask samples outside the 60s rolling window
  while (longTaskSamples.length > 0 && now - longTaskSamples[0]!.recordedAt > LONGTASK_WINDOW_MS) {
    longTaskSamples.shift();
  }

  const byPhase: Record<TurnPhaseName, PhaseLatencySummary> = {
    callToCardRenderMs: summarizePhaseLatency('callToCardRenderMs'),
    cardToAutoExecuteMs: summarizePhaseLatency('cardToAutoExecuteMs'),
    resultToComposerMs: summarizePhaseLatency('resultToComposerMs'),
    composerToSubmitMs: summarizePhaseLatency('composerToSubmitMs'),
  };

  const visibilityState = typeof document !== 'undefined' ? document.visibilityState || 'visible' : 'visible';
  const isHiddenTab = visibilityState === 'hidden';
  const pageHasFocus =
    typeof document !== 'undefined' && typeof document.hasFocus === 'function' ? document.hasFocus() : true;
  const currentHiddenDurationMs =
    accumulatedHiddenMs + (isHiddenTab && hiddenSinceAt !== null ? Math.max(0, now - hiddenSinceAt) : 0);

  const recentLongTaskCount = longTaskSamples.length;
  const totalBlockingTimeMs = Math.round(
    longTaskSamples.reduce((acc, item) => acc + Math.max(0, item.durationMs - 50), 0),
  );
  const maxLongTaskMs = longTaskSamples.reduce((max, item) => Math.max(max, Math.round(item.durationMs)), 0);

  const lastTimerDriftMs = timerDriftSamples.length > 0 ? timerDriftSamples[timerDriftSamples.length - 1]!.driftMs : 0;
  const avgTimerDriftMs =
    timerDriftSamples.length > 0
      ? Math.round(timerDriftSamples.reduce((acc, s) => acc + s.driftMs, 0) / timerDriftSamples.length)
      : 0;
  const maxTimerDriftMs = timerDriftSamples.reduce((max, s) => Math.max(max, s.driftMs), 0);

  const backgroundThrottlingSuspected =
    isHiddenTab ||
    timerDriftSamples.some(s => s.hidden && s.driftMs >= 600) ||
    (currentHiddenDurationMs > 3000 && maxTimerDriftMs >= 750);

  const foregroundJankSuspected =
    !isHiddenTab && (totalBlockingTimeMs >= 300 || maxLongTaskMs >= 200 || lastTimerDriftMs >= 450);

  const mainThread: MainThreadHealthMetrics = {
    visibilityState,
    isHiddenTab,
    pageHasFocus,
    hiddenDurationMs: currentHiddenDurationMs,
    visibilityTransitionsCount,
    longTaskSupported,
    recentLongTaskCount,
    totalBlockingTimeMs,
    maxLongTaskMs,
    lastTimerDriftMs,
    avgTimerDriftMs,
    maxTimerDriftMs,
    backgroundThrottlingSuspected,
    foregroundJankSuspected,
  };

  const activeStreamIntervals = getActiveStreamIntervalCount();
  const activeStreamingObservers = streamingObservers.size;
  const friction: InteractionFrictionMetrics = {
    composerInsertionRetries: composerInsertionRetriesCount,
    composerInsertionFailures: composerInsertionFailuresCount,
    lastInsertionRetryAt: lastInsertionRetryTimestamp,
    composerNodeReplacementCount,
    sendButtonEnableDelayMs: lastMeasuredSendEnableDelayMs,
    sendButtonStuckDisabled: domFriction.sendButtonStuckDisabled,
    composerStateDesyncSuspected: domFriction.composerStateDesyncSuspected,
    abruptlyEndedStreamCount: abruptlyEndedStreams.size,
    stalledStreamCount: stalledStreams.size,
    unclosedCodeBlockCount: domFriction.unclosedCodeBlockCount,
    zombieStreamingCardCount: domFriction.zombieStreamingCardCount,
    missedAutoExecuteCardCount: domFriction.missedAutoExecuteCardCount,
    activeStreamIntervals,
    activeStreamingObservers,
  };

  const progression = analyzeProgressiveTurnDegradation();
  const rootCauses: FluidityRootCauseHypothesis[] = [];
  const bottlenecks: FluidityBottleneckCode[] = [];

  const pushBottleneck = (hypothesis: FluidityRootCauseHypothesis) => {
    if (!bottlenecks.includes(hypothesis.code)) {
      bottlenecks.push(hypothesis.code);
    }
    rootCauses.push(hypothesis);
  };

  // 1. Background tab throttling
  if (backgroundThrottlingSuspected) {
    pushBottleneck({
      code: 'background_tab_throttling',
      severity: isHiddenTab && maxTimerDriftMs >= 1500 ? 'critical' : 'warning',
      confidence: isHiddenTab ? 0.96 : 0.82,
      title: 'Estrangulamiento de timers por pestaña en segundo plano',
      explanationEs:
        `La pestaña opera o ha operado oculta (visibilityState="${visibilityState}") con una deriva máxima de timers de ${maxTimerDriftMs}ms. ` +
        'El navegador ralentiza los intervalos de streaming y posterga la cola de autoejecución.',
      correlatedSignals: [
        `visibilityState=${visibilityState}`,
        `maxTimerDriftMs=${maxTimerDriftMs}`,
        `hiddenDurationMs=${currentHiddenDurationMs}`,
      ],
      canAutoMitigate: true,
      recommendedActionEs: 'Omitir retardos cosméticos en segundo plano y procesar inmediatamente llamadas pendientes.',
    });
  }

  // 2. Slow composer insertion & retries
  if (
    byPhase.resultToComposerMs.status !== 'ok' ||
    friction.composerInsertionRetries > 0 ||
    friction.composerInsertionFailures > 0
  ) {
    const isCrit =
      byPhase.resultToComposerMs.status === 'critical' ||
      friction.composerInsertionFailures > 0 ||
      friction.composerInsertionRetries >= 3;
    pushBottleneck({
      code: 'slow_composer_insertion',
      severity: isCrit ? 'critical' : 'warning',
      confidence: 0.9,
      title: 'Fricción o demora en la inserción de resultados en el compositor',
      explanationEs:
        `La etapa resultToComposerMs registra ${byPhase.resultToComposerMs.lastMs ?? byPhase.resultToComposerMs.avgMs ?? 0}ms ` +
        `con ${friction.composerInsertionRetries} reintento(s) y ${friction.composerInsertionFailures} fallo(s) de inserción en el editor.`,
      correlatedSignals: [
        `resultToComposerMs=${byPhase.resultToComposerMs.lastMs ?? 'n/a'}`,
        `retries=${friction.composerInsertionRetries}`,
        `failures=${friction.composerInsertionFailures}`,
      ],
      canAutoMitigate: true,
      recommendedActionEs:
        'Sincronizar el estado del editor contenteditable/ProseMirror mediante eventos input sintéticos no destructivos.',
    });
  }

  // 3. ProseMirror / React composer state desync or Send button stuck disabled
  if (friction.composerStateDesyncSuspected || friction.sendButtonStuckDisabled) {
    pushBottleneck({
      code: friction.composerStateDesyncSuspected ? 'prosemirror_react_state_desync' : 'send_button_enable_delay',
      severity: 'critical',
      confidence: 0.92,
      title: 'Botón de envío bloqueado tras inserción en compositor (desincronización de estado)',
      explanationEs:
        'El compositor contiene texto listo para enviar y no hay generación en curso, pero el botón Send permanece deshabilitado. ' +
        'Esto ocurre cuando la inserción DOM directa no dispara la actualización interna de ProseMirror/React.',
      correlatedSignals: [
        `sendButtonStuckDisabled=${friction.sendButtonStuckDisabled}`,
        `composerStateDesyncSuspected=${friction.composerStateDesyncSuspected}`,
      ],
      canAutoMitigate: true,
      recommendedActionEs:
        'Emitir evento de entrada no destructivo sobre el compositor sin forzar el atributo disabled del botón.',
    });
  }

  // 3b. Composer DOM node replacement race
  if (friction.composerNodeReplacementCount >= 2) {
    pushBottleneck({
      code: 'composer_node_replacement_race',
      severity: 'warning',
      confidence: 0.84,
      title: 'Reemplazo recurrente del nodo DOM del compositor durante el turno',
      explanationEs:
        `El framework de la página desmontó y recreó el elemento del compositor ${friction.composerNodeReplacementCount} veces, ` +
        'lo que puede invalidar referencias en vuelo durante la inserción automática.',
      correlatedSignals: [`composerNodeReplacementCount=${friction.composerNodeReplacementCount}`],
      canAutoMitigate: true,
      recommendedActionEs: 'Re-consultar el selector del compositor justo antes de cada escritura.',
    });
  }

  // 4. Auto-Execute delay or missed auto-execution
  if (byPhase.cardToAutoExecuteMs.status !== 'ok' || friction.missedAutoExecuteCardCount > 0) {
    const isCrit = byPhase.cardToAutoExecuteMs.status === 'critical' || friction.missedAutoExecuteCardCount > 0;
    pushBottleneck({
      code: 'auto_execute_delay',
      severity: isCrit ? 'critical' : 'warning',
      confidence: 0.89,
      title: 'Latencia elevada o bloqueo en el disparo de Auto-Execute',
      explanationEs:
        `El paso entre fin de streaming de la tarjeta .function-block y Auto-Execute tardó ${byPhase.cardToAutoExecuteMs.lastMs ?? 'más de lo esperado'}ms ` +
        `(tarjetas pendientes sin disparar: ${friction.missedAutoExecuteCardCount}).`,
      correlatedSignals: [
        `cardToAutoExecuteMs=${byPhase.cardToAutoExecuteMs.lastMs ?? 'n/a'}`,
        `missedAutoExecuteCardCount=${friction.missedAutoExecuteCardCount}`,
      ],
      canAutoMitigate: true,
      recommendedActionEs:
        'Verificar reclamo de ejecución y disparar de forma idempotente el botón de ejecución de la última tarjeta lista.',
    });
  }

  // 5. Stream stagnation / abrupt termination / zombie streaming card
  if (
    friction.stalledStreamCount > 0 ||
    friction.abruptlyEndedStreamCount > 0 ||
    friction.unclosedCodeBlockCount > 0 ||
    friction.zombieStreamingCardCount > 0
  ) {
    const isCrit =
      friction.unclosedCodeBlockCount > 0 ||
      friction.zombieStreamingCardCount > 0 ||
      friction.abruptlyEndedStreamCount > 0;
    pushBottleneck({
      code: 'stream_stagnation',
      severity: isCrit ? 'critical' : 'warning',
      confidence: 0.91,
      title: 'Estancamiento de stream o bloque de llamada incompleto/zombie',
      explanationEs:
        `Se detectaron ${friction.stalledStreamCount} stream(s) estancados, ${friction.abruptlyEndedStreamCount} terminados abruptamente, ` +
        `${friction.unclosedCodeBlockCount} bloque(s) de código sin cerrar y ${friction.zombieStreamingCardCount} tarjeta(s) en estado de carga huérfano.`,
      correlatedSignals: [
        `stalledStreams=${friction.stalledStreamCount}`,
        `abruptlyEndedStreams=${friction.abruptlyEndedStreamCount}`,
        `unclosedCodeBlocks=${friction.unclosedCodeBlockCount}`,
        `zombieCards=${friction.zombieStreamingCardCount}`,
      ],
      canAutoMitigate: true,
      recommendedActionEs:
        'Reiniciar el observador directo de llamadas y limpiar estados de carga huérfanos en tarjetas completadas.',
    });
  }

  // 5b. Stream interval / observer accumulation leak
  if (activeStreamIntervals >= 5 || activeStreamingObservers >= 8) {
    pushBottleneck({
      code: 'stream_interval_leak',
      severity: activeStreamIntervals >= 10 ? 'critical' : 'warning',
      confidence: 0.87,
      title: 'Acumulación excesiva de intervalos u observadores de streaming',
      explanationEs:
        `Existen ${activeStreamIntervals} intervalos de stream y ${activeStreamingObservers} observadores activos simultáneamente.`,
      correlatedSignals: [
        `activeStreamIntervals=${activeStreamIntervals}`,
        `activeStreamingObservers=${activeStreamingObservers}`,
      ],
      canAutoMitigate: true,
      recommendedActionEs: 'Liberar intervalos de bloques cuyo streaming ya finalizó.',
    });
  }

  // 6. Slow card render
  if (byPhase.callToCardRenderMs.status !== 'ok') {
    pushBottleneck({
      code: 'slow_card_render',
      severity: byPhase.callToCardRenderMs.status === 'critical' ? 'critical' : 'warning',
      confidence: 0.85,
      title: 'Demora entre el cierre del bloque de llamada y el renderizado de la tarjeta .function-block',
      explanationEs:
        `El renderizado de la tarjeta visual tardó ${byPhase.callToCardRenderMs.lastMs}ms tras cerrarse el bloque de llamada.`,
      correlatedSignals: [`callToCardRenderMs=${byPhase.callToCardRenderMs.lastMs}`],
      canAutoMitigate: true,
      recommendedActionEs: 'Ejecutar escaneo inmediato de processFunctionCalls() al detectar cierre de bloque.',
    });
  }

  // 7. Slow submit transition
  if (byPhase.composerToSubmitMs.status !== 'ok') {
    pushBottleneck({
      code: 'slow_submit_transition',
      severity: byPhase.composerToSubmitMs.status === 'critical' ? 'critical' : 'warning',
      confidence: 0.86,
      title: 'Demora entre la inserción en el compositor y el envío efectivo del turno',
      explanationEs:
        `La transición composerToSubmitMs tomó ${byPhase.composerToSubmitMs.lastMs}ms antes de confirmar el envío del formulario.`,
      correlatedSignals: [`composerToSubmitMs=${byPhase.composerToSubmitMs.lastMs}`],
      canAutoMitigate: true,
      recommendedActionEs: 'Reducir la espera de asentamiento del compositor y sincronizar eventos de entrada.',
    });
  }

  // 8. Main thread long tasks / foreground jank
  if (foregroundJankSuspected) {
    pushBottleneck({
      code: 'main_thread_longtasks',
      severity: totalBlockingTimeMs >= 800 || maxLongTaskMs >= 450 ? 'critical' : 'warning',
      confidence: 0.88,
      title: 'Micro-congelamientos del hilo principal (DOM Long Tasks)',
      explanationEs:
        `El hilo principal registró ${recentLongTaskCount} tarea(s) larga(s) en el último minuto (bloqueo total ${totalBlockingTimeMs}ms, máx ${maxLongTaskMs}ms, deriva timer ${lastTimerDriftMs}ms).`,
      correlatedSignals: [
        `recentLongTaskCount=${recentLongTaskCount}`,
        `totalBlockingTimeMs=${totalBlockingTimeMs}`,
        `maxLongTaskMs=${maxLongTaskMs}`,
      ],
      canAutoMitigate: false,
      recommendedActionEs: 'Evitar re-escaneos globales del DOM sobre bloques históricos ya procesados.',
    });
  }

  // 9. Progressive turn degradation
  if (progression.trend === 'degrading') {
    pushBottleneck({
      code: 'progressive_turn_degradation',
      severity: progression.degradationRatio >= 2.2 ? 'critical' : 'warning',
      confidence: 0.84,
      title: 'Degradación progresiva de latencia a lo largo de los turnos',
      explanationEs: progression.explanationEs,
      correlatedSignals: [`degradationRatio=${progression.degradationRatio}`],
      canAutoMitigate: true,
      recommendedActionEs: 'Purgar intervalos de streaming inactivos y cachés de observación acumulados.',
    });
  }

  // Calculate fluidityScore (0 to 100)
  let penalty = 0;
  for (const phase of Object.values(byPhase)) {
    if (phase.status === 'critical') penalty += 22;
    else if (phase.status === 'warning') penalty += 10;
  }
  if (backgroundThrottlingSuspected) penalty += isHiddenTab ? 18 : 10;
  if (foregroundJankSuspected) penalty += totalBlockingTimeMs >= 800 ? 18 : 10;
  if (friction.composerInsertionRetries > 0) penalty += Math.min(20, friction.composerInsertionRetries * 6);
  if (friction.composerInsertionFailures > 0) penalty += Math.min(25, friction.composerInsertionFailures * 12);
  if (friction.sendButtonStuckDisabled || friction.composerStateDesyncSuspected) penalty += 28;
  if (friction.stalledStreamCount > 0 || friction.abruptlyEndedStreamCount > 0) penalty += 20;
  if (friction.unclosedCodeBlockCount > 0 || friction.zombieStreamingCardCount > 0) penalty += 24;
  if (friction.missedAutoExecuteCardCount > 0) penalty += 24;
  if (progression.trend === 'degrading') penalty += 10;

  const fluidityScore = Math.max(0, Math.min(100, Math.round(100 - penalty)));

  let status: FluidityHealthStatus = 'ok';
  const hasCriticalCause = rootCauses.some(rc => rc.severity === 'critical');
  if (fluidityScore < 55 || hasCriticalCause) {
    status = 'critical';
  } else if (fluidityScore < 85 || rootCauses.length > 0) {
    status = 'warning';
  }

  const confidenceScore =
    rootCauses.length > 0
      ? Number((rootCauses.reduce((acc, r) => acc + r.confidence, 0) / rootCauses.length).toFixed(2))
      : 1;

  const diagnosisEs =
    rootCauses.length === 0
      ? `Fluidez de interacción óptima (${fluidityScore}/100). Las etapas del ciclo de turno (renderizado de tarjeta, autoejecución, inserción en compositor y envío) operan sin cuellos de botella ni bloqueos del hilo principal.`
      : `Puntaje de fluidez ${fluidityScore}/100 (${status.toUpperCase()}). ` +
        rootCauses.map(rc => `${rc.title}: ${rc.explanationEs}`).join(' ');

  return {
    capturedAt: now,
    fluidityScore,
    status,
    diagnosis: diagnosisEs,
    diagnosisEs,
    confidenceScore,
    resultToComposerMs: byPhase.resultToComposerMs.lastMs,
    composerToSubmitMs: byPhase.composerToSubmitMs.lastMs,
    callToCardRenderMs: byPhase.callToCardRenderMs.lastMs,
    cardToAutoExecuteMs: byPhase.cardToAutoExecuteMs.lastMs,
    latencies: {
      resultToComposerMs: byPhase.resultToComposerMs.lastMs,
      composerToSubmitMs: byPhase.composerToSubmitMs.lastMs,
      callToCardRenderMs: byPhase.callToCardRenderMs.lastMs,
      cardToAutoExecuteMs: byPhase.cardToAutoExecuteMs.lastMs,
      byPhase,
    },
    mainThread,
    friction,
    bottlenecks,
    rootCauses,
    progression,
    diagnosticsCost: getDomScanCostStats(),
    privacyGuaranteed: true,
  };
}

/**
 * Non-destructively mitigates detected interaction fluidity bottlenecks:
 * - Never clicks the host Stop button (preserves generated responses).
 * - Never forces submitBtn.disabled = false directly.
 * - Synchronizes contenteditable/ProseMirror composer state via harmless input events.
 * - Clears orphan zombie loading states on completed .function-block cards and triggers missed scans.
 */
export function mitigateBridgeFluidityFriction(): FluidityMitigationResult {
  const reportBefore = getBridgeFluidityReport({ force: true });
  const actionsTaken: string[] = [];
  // Only a heal that really changed the DOM justifies a fresh (uncached) after-read; otherwise a
  // looping heal would cost one full scan per pass for no new information.
  let domMutatedByHeal = false;

  try {
    // 1. Mitigate composer state desync if text is present and no Stop button is active
    if (reportBefore.friction.composerStateDesyncSuspected || reportBefore.friction.sendButtonStuckDisabled) {
      const stopBtn = findVisibleElement(STOP_BUTTON_SELECTORS);
      const composer = findVisibleElement(COMPOSER_INPUT_SELECTORS);
      if (!stopBtn && composer) {
        composer.dispatchEvent(new Event('input', { bubbles: true }));
        composer.dispatchEvent(new Event('change', { bubbles: true }));
        domMutatedByHeal = true;
        actionsTaken.push(
          'Sincronizado estado de entrada del compositor (ProseMirror/React) mediante eventos no destructivos',
        );
      }
    }

    // 2. Clear zombie streaming indicators on cards where the underlying stream already finished
    if (reportBefore.friction.zombieStreamingCardCount > 0) {
      const stopBtn = findVisibleElement(STOP_BUTTON_SELECTORS);
      if (!stopBtn && typeof document !== 'undefined') {
        const zombieCards = Array.from(document.querySelectorAll('.function-block.function-loading'));
        let cleaned = 0;
        for (const card of zombieCards) {
          card.classList.remove('function-loading');
          card.removeAttribute('data-streaming');
          cleaned++;
        }
        if (cleaned > 0) {
          domMutatedByHeal = true;
          actionsTaken.push(`Liberadas ${cleaned} tarjeta(s) .function-block en estado de carga huérfano`);
        }
      }
    }

    // 3. Re-scan unrendered or slow call blocks
    if (
      reportBefore.friction.unclosedCodeBlockCount > 0 ||
      reportBefore.latencies.byPhase.callToCardRenderMs.status !== 'ok'
    ) {
      startDirectMonitoring();
      const rendered = processFunctionCalls();
      // Re-processing may render new cards, so the after-read must be fresh.
      domMutatedByHeal = true;
      actionsTaken.push(
        `Re-escaneo no destructivo del observador de llamadas ejecutado (${rendered} bloque(s) procesados)`,
      );
    }

    // 4. Missed Auto-Execute: REPORT ONLY. The diagnostics must never click the host/bridge
    // execute button: it has side effects (duplicate tool execution) and the bridge already owns
    // the auto-execute claim/identity logic. We only surface the condition.
    if (reportBefore.friction.missedAutoExecuteCardCount > 0) {
      actionsTaken.push(
        'Detectada tarjeta .function-block lista sin autoejecutar; no se ejecuta automáticamente desde el diagnóstico (ejecución manual o reintento del flujo normal)',
      );
    }
  } catch (err) {
    actionsTaken.push(`Mitigación parcial con aviso: ${err instanceof Error ? err.message : String(err)}`);
  }

  if (actionsTaken.length === 0) {
    actionsTaken.push('Inspección de fluidez completada sin requerir intervención sobre el DOM');
  }

  const reportAfter = getBridgeFluidityReport(domMutatedByHeal ? { afterMutation: true } : undefined);
  pushSidebarLog({
    level: reportAfter.status === 'critical' ? 'error' : reportAfter.status === 'warning' ? 'warn' : 'info',
    category: 'system',
    event: 'BRIDGE_FLUIDITY_MITIGATION',
    summary: actionsTaken.join(' · '),
    details: {
      scoreBefore: reportBefore.fluidityScore,
      scoreAfter: reportAfter.fluidityScore,
      statusAfter: reportAfter.status,
    },
  });
  recordExecutionDiagnostic('BRIDGE_FLUIDITY_MITIGATION_EXECUTED', {
    scoreBefore: reportBefore.fluidityScore,
    scoreAfter: reportAfter.fluidityScore,
    statusAfter: reportAfter.status,
    actionsCount: actionsTaken.length,
  });

  return {
    mitigatedAt: Date.now(),
    actionsTaken,
    reportBefore,
    reportAfter,
  };
}

// Listeners are attached once per loaded copy of the module. stop()/start() cycles must never
// stack duplicates (each result and visibility change would otherwise be processed twice).
let lifecycleListenersAttached = false;

function attachDocumentLifecycleListeners(): void {
  if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') return;
  if (lifecycleListenersAttached) return;
  lifecycleListenersAttached = true;

  document.addEventListener('mcp:tool-execution-complete', (ev: Event) => {
    const detail = (ev as CustomEvent)?.detail || {};
    const key = sanitizeIdentifier(detail.executionId) || sanitizeIdentifier(detail.callId) || 'latest';
    resultReadyTimestamps.set(key, Date.now());
  });

  document.addEventListener('mcp:automation-turn-submitting', () => {
    const now = Date.now();
    let latestInsertedAt: number | null = null;
    let matchedKey: string | null = null;
    for (const [k, ts] of composerInsertedTimestamps.entries()) {
      if (latestInsertedAt === null || ts > latestInsertedAt) {
        latestInsertedAt = ts;
        matchedKey = k;
      }
    }
    if (latestInsertedAt === null) {
      for (const [k, ts] of resultReadyTimestamps.entries()) {
        if (latestInsertedAt === null || ts > latestInsertedAt) {
          latestInsertedAt = ts;
          matchedKey = k;
        }
      }
    }
    if (latestInsertedAt !== null && now >= latestInsertedAt) {
      recordTurnPhaseMetric({
        phase: 'composerToSubmitMs',
        durationMs: now - latestInsertedAt,
        executionId: matchedKey || undefined,
        timestamp: now,
      });
      if (matchedKey) {
        composerInsertedTimestamps.delete(matchedKey);
      }
    }
  });

  document.addEventListener('visibilitychange', () => {
    const now = Date.now();
    visibilityTransitionsCount++;
    if (document.visibilityState === 'hidden') {
      hiddenSinceAt = now;
      stopDriftTimer();
    } else {
      if (hiddenSinceAt !== null) {
        accumulatedHiddenMs += Math.max(0, now - hiddenSinceAt);
        hiddenSinceAt = null;
      }
      // Only resume while monitoring is active; startDriftTimer resets the time reference.
      if (monitoringStarted) startDriftTimer();
    }
  });
}

function startMainThreadProbes(): void {
  if (typeof window === 'undefined') return;

  // 1. PerformanceObserver for 'longtask' if supported by the browser
  try {
    if (typeof PerformanceObserver !== 'undefined') {
      const supported = PerformanceObserver.supportedEntryTypes || [];
      if (supported.includes('longtask')) {
        longTaskSupported = true;
        performanceObserverInstance = new PerformanceObserver(list => {
          const now = Date.now();
          for (const entry of list.getEntries()) {
            longTaskSamples.push({
              startTime: Math.round(entry.startTime),
              durationMs: Math.round(entry.duration),
              recordedAt: now,
            });
          }
          while (longTaskSamples.length > 80) {
            longTaskSamples.shift();
          }
        });
        performanceObserverInstance.observe({ entryTypes: ['longtask'] });
      }
    }
  } catch {
    longTaskSupported = false;
  }

  // 2. Lightweight timer drift detector (paused while the tab is hidden)
  startDriftTimer();
}

// PERFORMANCE: the drift clock is pointless in a hidden tab (browsers throttle timers there
// and the background-tab signal is already derived from accumulated hidden time). It is
// stopped on hide and restarted on show with a fresh time reference, so the first tick after
// returning never counts the hidden period as main-thread drift (no false positives).
function startDriftTimer(): void {
  if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
  if (driftIntervalId !== null) return;
  lastDriftTickAt = Date.now();
  driftIntervalId = setInterval(() => {
    const now = Date.now();
    const elapsed = now - lastDriftTickAt;
    lastDriftTickAt = now;
    const driftMs = Math.max(0, elapsed - TIMER_DRIFT_EXPECTED_MS);
    timerDriftSamples.push({ driftMs, hidden: false, recordedAt: now });
    if (timerDriftSamples.length > MAX_DRIFT_SAMPLES) {
      timerDriftSamples.shift();
    }
  }, TIMER_DRIFT_EXPECTED_MS);
}

function stopDriftTimer(): void {
  if (driftIntervalId !== null) {
    clearInterval(driftIntervalId);
    driftIntervalId = null;
  }
}

export function startBridgeFluidityMonitoring(): void {
  if (typeof window === 'undefined') return;

  // If a previous copy of this module is still registered (e.g. hot reload or a second bundle),
  // stop it first so two drift clocks / PerformanceObservers never run side by side.
  const previous = (window as any).__openmcpFluidityDiagnostics;
  if (previous && previous.__instanceToken !== FLUIDITY_INSTANCE_TOKEN && typeof previous.stop === 'function') {
    try {
      previous.stop();
    } catch {
      // A broken previous instance must never block this one
    }
  }

  // Expose the live diagnostic contract on window.__openmcpFluidityDiagnostics
  (window as any).__openmcpFluidityDiagnostics = {
    __instanceToken: FLUIDITY_INSTANCE_TOKEN,
    inspect: getBridgeFluidityReport,
    recordPhase: recordTurnPhaseMetric,
    recordInsertionAttempt: recordComposerInsertionAttempt,
    heal: mitigateBridgeFluidityFriction,
    mitigate: mitigateBridgeFluidityFriction,
    reset: resetBridgeFluidityState,
    getPhaseHistory: getTurnPhaseMetricsHistory,
    getCostStats: getDomScanCostStats,
    stop: stopBridgeFluidityMonitoring,
  };

  if (monitoringStarted) return;
  monitoringStarted = true;

  if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
    hiddenSinceAt = Date.now();
  }

  attachDocumentLifecycleListeners();
  startMainThreadProbes();

  // PERFORMANCE: intentionally NO MutationObserver on document.body (subtree).
  // During streaming the host mutates the DOM continuously; observing the whole
  // subtree makes the browser allocate and queue mutation records on every token,
  // and that cost grows with conversation length. Live DOM state is instead pulled
  // on demand through the rate-limited, cost-budgeted inspectLiveDomTransitions().
  // Precise phase timings should arrive via recordPhase() from instrumented code.
}

export function stopBridgeFluidityMonitoring(): void {
  if (performanceObserverInstance) {
    try {
      performanceObserverInstance.disconnect();
    } catch {
      // Ignore
    }
    performanceObserverInstance = null;
  }
  if (driftIntervalId !== null) {
    clearInterval(driftIntervalId);
    driftIntervalId = null;
  }
  if (domMutationObserver) {
    domMutationObserver.disconnect();
    domMutationObserver = null;
  }
  monitoringStarted = false;
}

// Auto-register on window when loaded in a browser environment
if (typeof window !== 'undefined') {
  startBridgeFluidityMonitoring();
}
