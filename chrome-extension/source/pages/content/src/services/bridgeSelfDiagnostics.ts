/**
 * Intelligent Self-Diagnostics & Self-Healing Service for OpenMCP Web Bridge.
 *
 * Detects and repairs the real-world failure modes that freeze web instances:
 * 1. Prompt submit button stuck in "generating / stop" state after AI already finished.
 * 2. Web instance frozen with unrendered or stalled function calls.
 * 3. Internet connection drops (navigator.onLine) or local MCP bridge disconnection.
 * 4. Compact composer interface (#mcp-popover-container) or Sidebar (#mcp-sidebar-shadow-host) failing to mount.
 * 5. Host localStorage quota exhaustion (QuotaExceededError on execution claims/history).
 */

import { getSidebarLogs, pushSidebarLog, recordExecutionDiagnostic } from '@extension/shared/lib/execution-diagnostics';
import { processFunctionCalls, startDirectMonitoring } from '../render_prescript/src/observer/mutationObserver';
import { streamingObservers, getActiveStreamIntervalCount } from '../render_prescript/src/observer/streamObserver';
import { stalledStreams } from '../render_prescript/src/observer/stalledStreamHandler';
import { containsFunctionCalls } from '../render_prescript/src/parser/index';
import { isQuotedProtocolBlock } from '../render_prescript/src/parser/protocolGuard';
import { isFresh, shouldPersist } from './bridgeDiagnosticsGuards';
import { createSnapshotChannel } from './snapshotChannel';
import { collectTailTextElements } from './tailTextScan';
import {
  DEFAULT_HEAL_GOVERNOR_CONFIG,
  createHealGovernorState,
  decideHeal,
  describeHealGovernor,
} from './healGovernor';

export type DiagnosticSeverity = 'ok' | 'warning' | 'error';

export interface BridgeIssueItem {
  code:
    | 'internet_offline'
    | 'extension_context_invalidated'
    | 'mcp_disconnected'
    | 'stuck_generating_button'
    | 'composer_button_unmounted'
    | 'sidebar_unmounted'
    | 'unrendered_function_call'
    | 'orphan_block_id'
    | 'stalled_stream_blocks'
    | 'storage_quota_pressure'
    | 'tab_background_throttled';
  severity: DiagnosticSeverity;
  title: string;
  detail: string;
  canAutoHeal: boolean;
}

export interface ComponentDiagnosticCheck {
  id: 'network_mcp' | 'ui_mounts' | 'composer_submit' | 'call_observer' | 'auto_execution' | 'storage_quota';
  name: string;
  status: DiagnosticSeverity;
  summary: string;
  details: string[];
  historicalContrast?: string;
  canAutoHeal: boolean;
}

export interface InstanceLaunchHistoryEntry {
  instanceRuntimeId: string;
  hostname: string;
  pathnameHash: string;
  firstSeenAt: number;
  lastUpdatedAt: number;
  reloadCountOnSamePath: number;
  sidebarMounted: boolean;
  compactButtonMounted: boolean;
  composerDetected: boolean;
  sendButtonDetected: boolean;
  stopButtonStuckDetected: boolean;
  unrenderedCallsDetected: number;
  mcpConnected: boolean;
  lastMessageCharLength: number;
  overallStatus: DiagnosticSeverity;
}

export interface HistoricalContrastReport {
  persistedAcrossReload: boolean;
  reloadCountForConversation: number;
  previousReloadHadStopStuck: boolean;
  previousReloadSameMessageLength: boolean;
  totalRecordedInstanceLaunches: number;
  healthyLaunchesOnHost: number;
  launchesWithStuckStopOnHost: number;
  launchesWithUnmountedUiOnHost: number;
  contrastConclusion: string;
}

export interface BridgeHealthReport {
  capturedAt: number;
  overallStatus: DiagnosticSeverity;
  summaryText: string;
  components: ComponentDiagnosticCheck[];
  historicalContrast: HistoricalContrastReport;
  network: {
    online: boolean;
    mcpConnected: boolean;
    connectionStatus: string;
  };
  uiMount: {
    sidebarMounted: boolean;
    sidebarVisible: boolean;
    compactButtonMounted: boolean;
    compactButtonVisible: boolean;
    composerPresent: boolean;
  };
  generationAndSubmit: {
    composerHasText: boolean;
    stopButtonVisible: boolean;
    submitButtonPresent: boolean;
    submitButtonDisabled: boolean;
    msSinceLastDomTextChange: number;
    hasCompletedToolCallInDom: boolean;
    stuckGeneratingSuspected: boolean;
  };
  callFlow: {
    completeCallCandidates: number;
    renderedCallBlocks: number;
    unrenderedCallCandidates: number;
    activeStreamingCount: number;
    stalledStreamCount: number;
  };
  storage: {
    claimsChars: number;
    historyChars: number;
    quotaPressure: boolean;
  };
  automation: {
    autoExecute: boolean;
    autoInsert: boolean;
    autoSubmit: boolean;
  };
  issues: BridgeIssueItem[];
}

export interface BridgeHealResult {
  healedAt: number;
  actionsTaken: string[];
  outcomeSummary?: string;
  unresolvedIssues?: Array<{ title: string; detail: string; canAutoHeal: boolean }>;
  reportAfter: BridgeHealthReport;
}

const USER_OR_RESULT_CONTAINER =
  '[data-message-author-role="user"], [data-testid="user-message"], [data-test-id="user-query"], user-query, [data-author="user"], [data-turn-role="User"], [aria-label="Your message"], [data-role="user"], .function-result, .mcp-function-result, #mcp-sidebar-shadow-host, #mcp-popover-container';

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

const INSTANCE_RUNTIME_ID = `inst-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
const CONV_HISTORY_KEY_PREFIX = 'openmcp_conv_selfdiag_v1:';
const SHARED_LAUNCH_HISTORY_KEY = 'mcp:instance-launch-history:v1';
const MAX_SHARED_LAUNCH_RECORDS = 30;

const BOOT_TIMESTAMP = Date.now();
const bootBaselineCards = new WeakSet<Element>();
let bootBaselineCaptured = false;
let liveTextChangedSinceBoot = false;
let lastMainTextSnapshot = '';
let lastMainTextChangeAt = Date.now();
let watchdogRunning = false;
let watchdogTimerId: number | null = null;
// Backoff and circuit-breaker state of the proactive heal (see healGovernor.ts). Manual heals never touch it.
let healGovernorState = createHealGovernorState();
let cachedSharedLaunches: InstanceLaunchHistoryEntry[] = [];
let reloadCountRecordedForBoot = false;

// --- Performance guards ---------------------------------------------------
// Diagnostics must never compete with the user's typing. Every expensive probe
// (layout reads, storage writes, chrome.storage sync) is rate limited here.
// Rule: a persisted write only happens when the state meaningfully changed (debounced by
// *_CHANGE_MIN_GAP_MS) or the stored copy is older than the refresh interval. The decisions
// live in bridgeDiagnosticsGuards.ts (pure, unit-tested under Bun).
const HEALTH_CACHE_TTL_MS = 900;
const TEXT_SAMPLE_MIN_INTERVAL_MS = 900;
const STORAGE_SELFTEST_TTL_MS = 60_000;
const STORAGE_SELFTEST_FAILURE_TTL_MS = 10_000;
const SNAPSHOT_WRITE_MIN_INTERVAL_MS = 20_000;
const SNAPSHOT_CHANGE_MIN_GAP_MS = 5_000;
const LAUNCH_HISTORY_SYNC_MIN_INTERVAL_MS = 30_000;
const LAUNCH_HISTORY_CHANGE_MIN_GAP_MS = 5_000;
// Single watchdog cadence. The first tick lands just after the 1.5s boot-baseline window so cards that existed at page load are
// recorded as baseline (this used to be a side effect of the Sidebar's own poller). A hidden tab keeps a slow heartbeat instead of
// stopping: the auto-heal safety net must survive for background instances, but it must not scan the DOM every 4.5s there.
const WATCHDOG_FIRST_TICK_MS = 1_600;
const WATCHDOG_VISIBLE_INTERVAL_MS = 4_500;
const WATCHDOG_HIDDEN_INTERVAL_MS = 30_000;
const WATCHDOG_HEAL_GRACE_MS = WATCHDOG_VISIBLE_INTERVAL_MS;

let lastTextSampleAt = 0;
let lastStorageSelfTestAt = 0;
let lastStorageSelfTestResult = true;
let lastSnapshotWriteAt = 0;
let lastSnapshotSignature = '';
let lastLaunchHistorySyncAt = 0;
let lastLaunchHistorySignature = '';
let healthCache: { key: string; at: number; report: BridgeHealthReport } | null = null;
// Call-flow parsing is the most expensive part of a probe (it runs the real parser over every block).
// The result is reused while the DOM signature that matters for that scan stays unchanged.
let lastCallFlowScan: {
  signature: string;
  complete: number;
  rendered: number;
  unrendered: number;
} | null = null;
// Newest conversation snapshot that throttling kept out of storage; flushed on pagehide so a reload never loses it.
let pendingSnapshotWrite: { key: string; serialized: string } | null = null;

function hashPathname(pathname: string): string {
  let h = 2166136261;
  for (let i = 0; i < pathname.length; i++) {
    h ^= pathname.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(16);
}

interface ConversationReloadSnapshot {
  pathnameHash: string;
  updatedAt: number;
  reloadCount: number;
  stopButtonVisible: boolean;
  submitButtonDisabled: boolean;
  lastMessageCharLength: number;
  unrenderedCallCandidates: number;
  lastSelfTestStorageOk: boolean;
}

let previousBootSnapshot: ConversationReloadSnapshot | null = null;
let bootReloadCount = 0;

function persistConversationSnapshot(key: string, serialized: string, signature: string): void {
  // Stamp first so a failing write (quota) is still gated instead of being retried on every tick.
  lastSnapshotWriteAt = Date.now();
  lastSnapshotSignature = signature;
  pendingSnapshotWrite = null;
  window.sessionStorage.setItem(key, serialized);
  window.localStorage.setItem(key, serialized);
}

/** Writes the newest snapshot that throttling held back. Registered on pagehide so the reload contrast keeps its fidelity. */
function flushPendingConversationSnapshot(): void {
  const pending = pendingSnapshotWrite;
  if (!pending) return;
  pendingSnapshotWrite = null;
  try {
    window.sessionStorage.setItem(pending.key, pending.serialized);
    window.localStorage.setItem(pending.key, pending.serialized);
  } catch {
    // Never break page unload for diagnostic history
  }
}

function readAndRecordConversationBootSnapshot(current: {
  pathnameHash: string;
  stopButtonVisible: boolean;
  submitButtonDisabled: boolean;
  lastMessageCharLength: number;
  unrenderedCallCandidates: number;
  lastSelfTestStorageOk: boolean;
}): ConversationReloadSnapshot | null {
  try {
    const key = `${CONV_HISTORY_KEY_PREFIX}${current.pathnameHash}`;
    if (!reloadCountRecordedForBoot) {
      // The previous boot's record is read once per page load; later ticks only write.
      try {
        const raw = window.sessionStorage.getItem(key) || window.localStorage.getItem(key);
        if (raw) previousBootSnapshot = JSON.parse(raw) as ConversationReloadSnapshot;
      } catch {
        previousBootSnapshot = null; // unreadable record: start a fresh history instead of failing on every tick
      }
      // Fixed once per boot. It used to be recomputed from the previous snapshot on every tick, so the persisted count never grew past 1.
      bootReloadCount = previousBootSnapshot ? (previousBootSnapshot.reloadCount || 0) + 1 : 0;
      reloadCountRecordedForBoot = true;
    }
    const nextSnap: ConversationReloadSnapshot = {
      pathnameHash: current.pathnameHash,
      updatedAt: Date.now(),
      reloadCount: bootReloadCount,
      stopButtonVisible: current.stopButtonVisible,
      submitButtonDisabled: current.submitButtonDisabled,
      lastMessageCharLength: current.lastMessageCharLength,
      unrenderedCallCandidates: current.unrenderedCallCandidates,
      lastSelfTestStorageOk: current.lastSelfTestStorageOk,
    };
    const serialized = JSON.stringify(nextSnap);
    // Signature = what the reload contrast actually compares. Text length and timestamp are volatile and only refreshed on the timer.
    const signature = [
      nextSnap.pathnameHash,
      nextSnap.reloadCount,
      nextSnap.stopButtonVisible ? 1 : 0,
      nextSnap.submitButtonDisabled ? 1 : 0,
      nextSnap.unrenderedCallCandidates,
      nextSnap.lastSelfTestStorageOk ? 1 : 0,
    ].join('|');
    if (
      shouldPersist({
        now: nextSnap.updatedAt,
        lastWriteAt: lastSnapshotWriteAt,
        lastSignature: lastSnapshotSignature,
        signature,
        refreshMs: SNAPSHOT_WRITE_MIN_INTERVAL_MS,
        changeGapMs: SNAPSHOT_CHANGE_MIN_GAP_MS,
      })
    ) {
      persistConversationSnapshot(key, serialized, signature);
    } else {
      pendingSnapshotWrite = { key, serialized };
    }
    return previousBootSnapshot;
  } catch {
    return previousBootSnapshot;
  }
}

function syncSharedInstanceLaunchHistory(entry: InstanceLaunchHistoryEntry): void {
  try {
    if (typeof chrome === 'undefined' || !chrome.storage?.local) return;
    // Every set() fires chrome.storage.onChanged in all extension contexts and tabs: sync on a real state change or on the refresh timer only.
    const signature = [
      entry.hostname,
      entry.pathnameHash,
      entry.reloadCountOnSamePath,
      entry.sidebarMounted ? 1 : 0,
      entry.compactButtonMounted ? 1 : 0,
      entry.composerDetected ? 1 : 0,
      entry.sendButtonDetected ? 1 : 0,
      entry.stopButtonStuckDetected ? 1 : 0,
      entry.unrenderedCallsDetected,
      entry.mcpConnected ? 1 : 0,
      entry.overallStatus,
    ].join('|');
    if (
      !shouldPersist({
        now: entry.lastUpdatedAt,
        lastWriteAt: lastLaunchHistorySyncAt,
        lastSignature: lastLaunchHistorySignature,
        signature,
        refreshMs: LAUNCH_HISTORY_SYNC_MIN_INTERVAL_MS,
        changeGapMs: LAUNCH_HISTORY_CHANGE_MIN_GAP_MS,
      })
    ) {
      return;
    }
    lastLaunchHistorySyncAt = entry.lastUpdatedAt;
    lastLaunchHistorySignature = signature;
    chrome.storage.local.get([SHARED_LAUNCH_HISTORY_KEY], res => {
      try {
        const existing = Array.isArray(res?.[SHARED_LAUNCH_HISTORY_KEY])
          ? (res[SHARED_LAUNCH_HISTORY_KEY] as InstanceLaunchHistoryEntry[])
          : [];
        const idx = existing.findIndex(item => item.instanceRuntimeId === entry.instanceRuntimeId);
        if (idx >= 0) {
          existing[idx] = { ...existing[idx], ...entry, firstSeenAt: existing[idx].firstSeenAt };
        } else {
          existing.push(entry);
        }
        const trimmed = existing
          .sort((a, b) => b.lastUpdatedAt - a.lastUpdatedAt)
          .slice(0, MAX_SHARED_LAUNCH_RECORDS);
        cachedSharedLaunches = trimmed;
        chrome.storage.local.set({ [SHARED_LAUNCH_HISTORY_KEY]: trimmed });
      } catch {
        // Never break execution for diagnostic history
      }
    });
  } catch {
    // Ignore
  }
}

/**
 * The probe writes and removes a key in the host page's localStorage, which fires two `storage`
 * events in every other tab of the same origin. The result is cached for STORAGE_SELFTEST_TTL_MS;
 * a failing result is cached only briefly so a recovery shows up quickly. `force` is for heal verification.
 */
function runStorageWriteSelfTest(force = false): boolean {
  const now = Date.now();
  const ttlMs = lastStorageSelfTestResult ? STORAGE_SELFTEST_TTL_MS : STORAGE_SELFTEST_FAILURE_TTL_MS;
  if (!force && isFresh(lastStorageSelfTestAt, now, ttlMs)) return lastStorageSelfTestResult;
  let ok = false;
  try {
    const probeKey = '__openmcp_selftest_probe__';
    window.localStorage.setItem(probeKey, '1');
    const val = window.localStorage.getItem(probeKey);
    window.localStorage.removeItem(probeKey);
    ok = val === '1';
  } catch {
    ok = false;
  }
  lastStorageSelfTestAt = now;
  lastStorageSelfTestResult = ok;
  return ok;
}

function isElementVisible(el: Element | null): el is HTMLElement {
  if (!(el instanceof HTMLElement) || !el.isConnected) return false;
  // Layout read first: style is already computed for layout, so the computed-style check below is cheap.
  // (The previous order forced a style recalc AND a layout recalc on every probe while typing.)
  if (el.getClientRects().length === 0) return false;
  const style = window.getComputedStyle(el);
  return style.visibility !== 'hidden' && Number(style.opacity) !== 0;
}

function findVisibleElement(selector: string): HTMLElement | null {
  try {
    const candidates = Array.from(document.querySelectorAll(selector));
    return (candidates.find(isElementVisible) as HTMLElement | undefined) ?? null;
  } catch {
    return null;
  }
}

function sampleConversationTextChange(force = false): number {
  const startedAt = Date.now();
  // A sample taken moments ago is still good: skip the DOM read and let the elapsed time keep growing from the last known change.
  if (!force && isFresh(lastTextSampleAt, startedAt, TEXT_SAMPLE_MIN_INTERVAL_MS)) {
    return Math.max(0, startedAt - lastMainTextChangeAt);
  }
  lastTextSampleAt = startedAt;
  try {
    const mainRoot = document.querySelector('main') || document.body;
    if (!mainRoot) return Date.now() - lastMainTextChangeAt;
    if (!bootBaselineCaptured && Date.now() - BOOT_TIMESTAMP > 1500) {
      document.querySelectorAll('.function-block').forEach(card => bootBaselineCards.add(card));
      bootBaselineCaptured = true;
    } else if (!bootBaselineCaptured) {
      document.querySelectorAll('.function-block').forEach(card => bootBaselineCards.add(card));
    }
    const tailSignature = collectTailTextElements(mainRoot)
      .map(el => (el.textContent || '').slice(-160))
      .join('|');
    if (tailSignature !== lastMainTextSnapshot) {
      if (lastMainTextSnapshot !== '') {
        liveTextChangedSinceBoot = true;
      }
      lastMainTextSnapshot = tailSignature;
      lastMainTextChangeAt = Date.now();
    }
  } catch {
    // Ignore DOM read errors
  }
  return Math.max(0, Date.now() - lastMainTextChangeAt);
}

function getComposerTextLength(composer: HTMLElement | null): number {
  if (!composer) return 0;
  if (composer instanceof HTMLTextAreaElement || composer instanceof HTMLInputElement) {
    return (composer.value || '').trim().length;
  }
  return (composer.innerText || composer.textContent || '').trim().length;
}

function nudgeComposerInputState(composer: HTMLElement): boolean {
  try {
    composer.focus();
    if (composer instanceof HTMLTextAreaElement) {
      const current = composer.value;
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
      const tracker = (composer as HTMLTextAreaElement & { _valueTracker?: { setValue(v: string): void } })._valueTracker;
      tracker?.setValue('');
      if (setter) setter.call(composer, current);
      composer.dispatchEvent(new InputEvent('input', { bubbles: true, data: current }));
      composer.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    }
    // ContentEditable / ProseMirror / TipTap composer
    composer.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: '' }));
    composer.dispatchEvent(new KeyboardEvent('keyup', { key: ' ', code: 'Space', bubbles: true }));
    return true;
  } catch {
    return false;
  }
}

export interface BridgeConnectionOverride {
  isConnected?: boolean;
  connectionStatus?: string;
}

export interface InspectBridgeHealthOptions {
  /** Recompute now, bypassing the short-lived cache and the sampling/self-test throttles (heal verification, manual checks). */
  force?: boolean;
}

/** What panels receive. Reports are shared by reference (cache, channel, CDP callers): treat them as read-only. */
export type BridgeHealthSnapshot = Readonly<BridgeHealthReport>;

// The watchdog is the only producer: panels (Sidebar header, Health tab) subscribe here instead of running their own poller.
const healthChannel = createSnapshotChannel<BridgeHealthSnapshot>();
// Connection state published by the Sidebar (it owns the MCP client status). Used whenever a caller passes no explicit override.
let publishedConnectionState: BridgeConnectionOverride | undefined;

/** Latest report published by the watchdog or by a heal, or null before the first tick (~1.6s after boot). */
export function getLatestBridgeHealth(): BridgeHealthSnapshot | null {
  return healthChannel.latest();
}

/** Subscribes to every published report. `replay` delivers the latest one immediately. Returns the unsubscribe function. */
export function subscribeBridgeHealth(
  listener: (report: BridgeHealthSnapshot) => void,
  options?: { replay?: boolean },
): () => void {
  return healthChannel.subscribe(listener, options);
}

function publishBridgeHealth(report: BridgeHealthReport): void {
  // The cache hands back the same object while it is fresh: do not wake the panels for an identical report.
  if (healthChannel.latest() === report) return;
  healthChannel.publish(report);
}

/**
 * Tells the diagnostics what the MCP client currently reports. A change invalidates the cached report (it was built
 * against the old state) and asks the watchdog for an immediate tick, so panels see the new state without polling.
 * Pass null when the owner goes away so the global `__mcpConnectionStatus` fallback applies again.
 */
export function setBridgeConnectionState(state: BridgeConnectionOverride | null): void {
  const next = state ?? undefined;
  if (
    next?.isConnected === publishedConnectionState?.isConnected &&
    next?.connectionStatus === publishedConnectionState?.connectionStatus
  ) {
    return;
  }
  publishedConnectionState = next;
  healthCache = null;
  if (watchdogRunning) scheduleWatchdogTick(0);
}

/**
 * Cached front door of the health report. A full inspection scans the DOM and reads layout, so callers
 * that arrive inside HEALTH_CACHE_TTL_MS share the report computed a moment ago.
 */
export function inspectBridgeHealth(
  connectionOverride?: BridgeConnectionOverride,
  options?: InspectBridgeHealthOptions,
): BridgeHealthReport {
  const force = options?.force === true;
  const startedAt = Date.now();
  const effectiveOverride = connectionOverride ?? publishedConnectionState;
  const cacheKey = `${window.location.pathname}|${effectiveOverride?.isConnected ?? ''}|${effectiveOverride?.connectionStatus ?? ''}`;
  if (!force && healthCache && healthCache.key === cacheKey && isFresh(healthCache.at, startedAt, HEALTH_CACHE_TTL_MS)) {
    return healthCache.report;
  }
  const report = computeBridgeHealth(effectiveOverride, force);
  healthCache = { key: cacheKey, at: startedAt, report };
  return report;
}

/**
 * Newest <pre>/<code> blocks, found by walking the DOM backwards (O(tail), not O(conversation)).
 * Only the tail matters: a call that still needs rendering belongs to the live turn, and the
 * MutationObserver already owns the full history. This keeps probes cheap on long chats.
 */
function collectTailCallBlocks(root: Element, count = 80, budget = 8000): Element[] {
  const walker = root.ownerDocument.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
  let node: Node | null = null;
  for (let last = walker.lastChild(); last; last = walker.lastChild()) node = last;
  const found: Element[] = [];
  let inspected = 0;
  while (node && node !== root && inspected < budget) {
    inspected++;
    const el = node as Element;
    const tag = el.tagName.toLowerCase();
    if (tag === 'pre' || (tag === 'code' && !el.closest('pre'))) {
      found.push(el);
      if (found.length === count) break;
    }
    node = walker.previousNode();
  }
  return found.reverse();
}

/**
 * Counts complete call blocks in the live tail, reusing the previous result while the tail
 * signature (recent text + rendered card count) is unchanged. The structural parser only runs
 * on the bounded tail, never over the whole conversation.
 */
function scanCallFlow(): { completeCount: number; rendered: number; unrendered: number } {
  const functionBlockCount = document.querySelectorAll('.function-block').length;
  const signature = `${lastMainTextSnapshot}#${functionBlockCount}`;
  if (lastCallFlowScan && lastCallFlowScan.signature === signature) {
    return {
      completeCount: lastCallFlowScan.complete,
      rendered: lastCallFlowScan.rendered,
      unrendered: lastCallFlowScan.unrendered,
    };
  }
  let completeCount = 0;
  let rendered = 0;
  let unrendered = 0;
  try {
    const root = document.querySelector('main') || document.body;
    if (root) {
      for (const node of collectTailCallBlocks(root)) {
        if (node.closest(USER_OR_RESULT_CONTAINER)) continue;
        if (node.closest('.function-block')) {
          completeCount++;
          rendered++;
          continue;
        }
        const text = node.textContent || '';
        if (!text || isQuotedProtocolBlock(text)) continue;
        let isCompleteCall = false;
        try {
          const info = containsFunctionCalls(node as HTMLElement);
          isCompleteCall = Boolean(info.hasFunctionCalls && info.isComplete);
        } catch {
          isCompleteCall = false;
        }
        if (!isCompleteCall) continue;
        completeCount++;
        const blockId = node.getAttribute('data-block-id');
        const hasCard = Boolean(
          node.previousElementSibling?.classList.contains('function-block') ||
            node.parentElement?.querySelector('.function-block') ||
            (blockId && document.querySelector(`.function-block[data-block-id="${blockId}"]`)),
        );
        if (hasCard) rendered++;
        else unrendered++;
      }
    }
  } catch {
    // Keep zero counts rather than break the page on a diagnostic probe.
  }
  lastCallFlowScan = { signature, complete: completeCount, rendered, unrendered };
  return { completeCount, rendered, unrendered };
}

function computeBridgeHealth(connectionOverride: BridgeConnectionOverride | undefined, force: boolean): BridgeHealthReport {
  const now = Date.now();
  const msSinceLastDomTextChange = sampleConversationTextChange(force);

  const online = typeof navigator !== 'undefined' ? navigator.onLine !== false : true;
  const globalMcpStatus = (window as any).__mcpConnectionStatus as string | undefined;
  const connectionStatus = connectionOverride?.connectionStatus || globalMcpStatus || 'unknown';
  const mcpConnected =
    connectionOverride?.isConnected ??
    (connectionStatus === 'connected' ? true : connectionStatus === 'disconnected' ? false : true);

  // UI mounts
  const sidebarHost = document.querySelector('#mcp-sidebar-shadow-host');
  const sidebarEl = sidebarHost?.shadowRoot?.querySelector('.sidebar') as HTMLElement | null;
  const sidebarMounted = Boolean(sidebarHost && sidebarEl);
  const sidebarVisible = Boolean(sidebarEl && !sidebarEl.classList.contains('hidden'));

  const popoverContainer = document.getElementById('mcp-popover-container');
  const popoverButton = popoverContainer?.querySelector('button') as HTMLElement | null;
  const compactButtonMounted = Boolean(popoverContainer && popoverButton);
  const compactButtonVisible = isElementVisible(popoverButton);

  const composer = findVisibleElement(COMPOSER_INPUT_SELECTORS);
  const composerPresent = Boolean(composer);
  const composerHasText = getComposerTextLength(composer) > 0;

  // Stop / Submit buttons
  const stopButton = findVisibleElement(STOP_BUTTON_SELECTORS);
  const stopButtonVisible = Boolean(stopButton);
  const submitButton = findVisibleElement(SUBMIT_BUTTON_SELECTORS);
  const submitButtonPresent = Boolean(submitButton);
  const submitButtonDisabled = Boolean(
    submitButton &&
      ((submitButton as HTMLButtonElement).disabled ||
        submitButton.getAttribute('aria-disabled') === 'true' ||
        submitButton.hasAttribute('disabled')),
  );

  // Call flow inspection (using the exact structural parser & container guards as MutationObserver).
  // The scan is cached: the parser runs only when the DOM signature that matters for it changes.
  const callFlowScan = scanCallFlow();
  const completeCallCount = callFlowScan.completeCount;
  let renderedCallBlocks = callFlowScan.rendered;
  let unrenderedCallCandidates = callFlowScan.unrendered;
  renderedCallBlocks = Math.max(renderedCallBlocks, document.querySelectorAll('.function-block').length);

  const hasCompletedToolCallInDom = completeCallCount > 0;
  const activeStreamingCount = Math.max(
    streamingObservers ? streamingObservers.size : 0,
    typeof getActiveStreamIntervalCount === 'function' ? getActiveStreamIntervalCount() : 0,
  );
  const stalledStreamCount = stalledStreams ? stalledStreams.size : 0;

  // Stuck generating heuristic:
  // Either the stop button is stuck visible while no DOM text has changed for > 8s,
  // OR the composer already has text ready to send while submit remains disabled/blocked for > 6s.
  const stuckGeneratingSuspected = Boolean(
    (stopButtonVisible && msSinceLastDomTextChange > 8000) ||
      (stopButtonVisible && hasCompletedToolCallInDom && msSinceLastDomTextChange > 3500) ||
      (composerHasText && submitButtonPresent && submitButtonDisabled && msSinceLastDomTextChange > 5000),
  );

  // Storage inspection
  let claimsChars = 0;
  let historyChars = 0;
  try {
    claimsChars = (window.localStorage.getItem('openmcp_execution_claims_v2') || '').length;
    historyChars = (window.localStorage.getItem('mcp_url_based_function_history') || '').length;
  } catch {
    // Ignore storage read errors
  }
  const quotaPressure = claimsChars + historyChars > 900_000;

  // Automation state
  const autoState = (window as any).__mcpAutomationState || {};
  const autoExecute = Boolean(autoState.autoExecute);
  const autoInsert = Boolean(autoState.autoInsert);
  const autoSubmit = Boolean(autoState.autoSubmit);

  const issues: BridgeIssueItem[] = [];

  if (!online) {
    issues.push({
      code: 'internet_offline',
      severity: 'error',
      title: 'Sin conexión a Internet en la pestaña',
      detail: 'El navegador reporta navigator.onLine = false. Los streams de la IA y envíos pueden quedarse congelados.',
      canAutoHeal: true,
    });
  }

  if (!mcpConnected) {
    issues.push({
      code: 'mcp_disconnected',
      severity: 'error',
      title: 'Puente MCP local desconectado',
      detail: 'La pestaña no tiene enlace activo con el servidor local OpenMCP.',
      canAutoHeal: true,
    });
  }

  if (stuckGeneratingSuspected) {
    issues.push({
      code: 'stuck_generating_button',
      severity: 'warning',
      title: 'Estado de generación/envío retenido por la página',
      detail: stopButtonVisible
        ? `El botón 'Stop' sigue activo tras ${Math.round(msSinceLastDomTextChange / 1000)}s sin cambios (no se pulsa Stop para conservar la respuesta ya generada).`
        : 'Hay texto listo en el compositor pero el botón de enviar sigue deshabilitado por el formulario host.',
      canAutoHeal: !stopButtonVisible,
    });
  }

  if (unrenderedCallCandidates > 0) {
    issues.push({
      code: 'unrendered_function_call',
      severity: 'error',
      title: `Llamada a herramienta sin procesar (${unrenderedCallCandidates})`,
      detail: 'Se detectó un bloque de llamada completo en el chat que no fue convertido en tarjeta ejecutable.',
      canAutoHeal: true,
    });
  }

  if (composerPresent && !compactButtonVisible) {
    issues.push({
      code: 'composer_button_unmounted',
      severity: 'warning',
      title: 'Botón compacto ausente en barra de entrada',
      detail: 'El control compacto (#mcp-popover-container) no está montado o visible dentro del compositor.',
      canAutoHeal: true,
    });
  }

  if (!sidebarMounted) {
    issues.push({
      code: 'sidebar_unmounted',
      severity: 'error',
      title: 'Barra lateral SuperAssistant no montada',
      detail: 'El host #mcp-sidebar-shadow-host no se encontró en el DOM de la página.',
      canAutoHeal: true,
    });
  }

  if (quotaPressure) {
    issues.push({
      code: 'storage_quota_pressure',
      severity: 'warning',
      title: 'Almacenamiento local casi lleno (riesgo de QuotaExceededError)',
      detail: `Claims + historial ocupan ${Math.round((claimsChars + historyChars) / 1024)} KB en localStorage.`,
      canAutoHeal: true,
    });
  }

  if (document.visibilityState === 'hidden') {
    issues.push({
      code: 'tab_background_throttled',
      severity: 'warning',
      title: 'Pestaña en segundo plano (timers ralentizados)',
      detail: 'Chrome puede pausar animaciones o retrasar auto-submit mientras la pestaña está oculta.',
      canAutoHeal: false,
    });
  }

  // Inspect visual cards (.function-block) that finished rendering but did not auto-execute
  const allVisualCards = Array.from(document.querySelectorAll('.function-block'));
  const lastVisualCard = allVisualCards.at(-1) as HTMLElement | undefined;
  const lastCardStillStreaming = Boolean(
    lastVisualCard?.querySelector('.spinner, [data-streaming="true"]'),
  );
  const lastCardExecuteBtn = lastVisualCard?.querySelector('.execute-button') as HTMLButtonElement | null;
  const allResultBlocks = Array.from(document.querySelectorAll('.function-result, .mcp-function-result'));
  const lastResultBlock = allResultBlocks.at(-1);
  const lastCardHasResultAfterIt = Boolean(
    lastVisualCard &&
      lastResultBlock &&
      (lastVisualCard.compareDocumentPosition(lastResultBlock) & Node.DOCUMENT_POSITION_FOLLOWING),
  );
  const recentLogs = getSidebarLogs();
  const lastAutoExecSkipLog = [...recentLogs]
    .reverse()
    .find(l => l.event === 'AUTO_EXECUTION_SKIPPED' || l.event === 'AUTO_EXECUTION_CLAIM_RESULT');
  const lastAutoExecSkipReason = lastAutoExecSkipLog?.details?.reason
    ? String(lastAutoExecSkipLog.details.reason)
    : null;

  const visualCardStuckUnexecuted = Boolean(
    lastVisualCard &&
      liveTextChangedSinceBoot &&
      !bootBaselineCards.has(lastVisualCard) &&
      !lastCardStillStreaming &&
      lastCardExecuteBtn &&
      !lastCardExecuteBtn.disabled &&
      !lastCardHasResultAfterIt &&
      msSinceLastDomTextChange > 2500,
  );

  if (visualCardStuckUnexecuted && autoExecute) {
    issues.push({
      code: 'unrendered_function_call',
      severity: 'warning',
      title: 'Tarjeta visual creada pero no autoejecutada',
      detail: lastAutoExecSkipReason
        ? `La tarjeta .function-block está lista pero la autoejecución se saltó por: ${lastAutoExecSkipReason}.`
        : 'La tarjeta .function-block terminó de renderizarse hace >2.5s con Auto-Execute ON, pero no disparó la ejecución automática (posible falta de detección de turno/mensaje de usuario en el DOM).',
      canAutoHeal: true,
    });
  }

  // Storage self-test & historical contrast across reloads and other instance launches
  const storageSelfTestOk = runStorageWriteSelfTest(force);
  const pathnameHash = hashPathname(window.location.pathname || '/');
  // Never read `main.textContent`: it serializes the whole conversation on every probe. Use the sampled tail length instead.
  const mainTextLength = lastMainTextSnapshot.length;
  const prevReloadSnap = readAndRecordConversationBootSnapshot({
    pathnameHash,
    stopButtonVisible,
    submitButtonDisabled,
    lastMessageCharLength: mainTextLength,
    unrenderedCallCandidates,
    lastSelfTestStorageOk: storageSelfTestOk,
  });

  const persistedAcrossReload = Boolean(
    prevReloadSnap &&
      prevReloadSnap.pathnameHash === pathnameHash &&
      prevReloadSnap.stopButtonVisible &&
      stopButtonVisible,
  );
  const previousReloadSameMessageLength = Boolean(
    prevReloadSnap &&
      Math.abs((prevReloadSnap.lastMessageCharLength || 0) - mainTextLength) < 25,
  );

  const hasError = issues.some(i => i.severity === 'error');
  const hasWarning = issues.some(i => i.severity === 'warning');
  const overallStatus: DiagnosticSeverity = hasError ? 'error' : hasWarning ? 'warning' : 'ok';

  syncSharedInstanceLaunchHistory({
    instanceRuntimeId: INSTANCE_RUNTIME_ID,
    hostname: window.location.hostname,
    pathnameHash,
    firstSeenAt: now,
    lastUpdatedAt: now,
    reloadCountOnSamePath: prevReloadSnap?.reloadCount ?? 0,
    sidebarMounted,
    compactButtonMounted,
    composerDetected: composerPresent,
    sendButtonDetected: submitButtonPresent,
    stopButtonStuckDetected: stuckGeneratingSuspected,
    unrenderedCallsDetected: unrenderedCallCandidates,
    mcpConnected,
    lastMessageCharLength: mainTextLength,
    overallStatus,
  });

  const hostLaunches = cachedSharedLaunches.filter(item => item.hostname === window.location.hostname);
  const healthyLaunchesOnHost = hostLaunches.filter(item => item.overallStatus === 'ok').length;
  const launchesWithStuckStopOnHost = hostLaunches.filter(item => item.stopButtonStuckDetected).length;
  const launchesWithUnmountedUiOnHost = hostLaunches.filter(
    item => !item.sidebarMounted || !item.compactButtonMounted,
  ).length;

  const contrastConclusion = persistedAcrossReload
    ? `Persistencia tras recarga confirmada (${prevReloadSnap?.reloadCount || 1} recarga(s)): el botón Stop ya estaba activo antes de refrescar y la longitud del texto (${mainTextLength} chars) no cambió, lo que indica estado de turno retenido por la sesión del servidor host.`
    : hostLaunches.length > 1
      ? `Contrastado contra ${hostLaunches.length} lanzamientos recientes en ${window.location.hostname}: ${healthyLaunchesOnHost} sanos, ${launchesWithStuckStopOnHost} con Stop retenido, ${launchesWithUnmountedUiOnHost} con UI sin montar.`
      : 'Primer lanzamiento registrado en este historial para contrastar futuras recargas e instancias.';

  const historicalContrast: HistoricalContrastReport = {
    persistedAcrossReload,
    reloadCountForConversation: prevReloadSnap?.reloadCount ?? 0,
    previousReloadHadStopStuck: Boolean(prevReloadSnap?.stopButtonVisible),
    previousReloadSameMessageLength,
    totalRecordedInstanceLaunches: hostLaunches.length || 1,
    healthyLaunchesOnHost,
    launchesWithStuckStopOnHost,
    launchesWithUnmountedUiOnHost,
    contrastConclusion,
  };

  const extensionContextAlive = (() => {
    try {
      return Boolean(typeof chrome !== 'undefined' && chrome.runtime?.id);
    } catch {
      return false;
    }
  })();

  const components: ComponentDiagnosticCheck[] = [
    {
      id: 'network_mcp',
      name: '1. Red, Service Worker y Puente MCP',
      status: !online || !mcpConnected || !extensionContextAlive ? 'error' : 'ok',
      summary:
        !online
          ? 'Navegador sin conexión a Internet (navigator.onLine = false)'
          : !extensionContextAlive
            ? 'Contexto de extensión invalidado tras recarga/actualización'
            : mcpConnected
              ? `Conectado al puente MCP (${connectionStatus})`
              : `Puente MCP desconectado (${connectionStatus})`,
      details: [
        `Internet: ${online ? 'Online' : 'Offline'}`,
        `Service Worker Extensión: ${extensionContextAlive ? 'Activo' : 'Invalidado (requiere refrescar pestaña)'}`,
        `Estado MCP: ${connectionStatus}`,
      ],
      canAutoHeal: !mcpConnected,
    },
    {
      id: 'ui_mounts',
      name: '2. Montaje de Interfaz (Sidebar y Botón Compacto)',
      status: !sidebarMounted || (composerPresent && !compactButtonVisible) ? 'warning' : 'ok',
      summary:
        sidebarMounted && compactButtonVisible
          ? 'Sidebar y botón compacto montados y visibles'
          : !sidebarMounted
            ? 'El host #mcp-sidebar-shadow-host no está montado en el DOM'
            : 'El botón compacto #mcp-popover-container no está visible en el compositor',
      details: [
        `Sidebar (#mcp-sidebar-shadow-host): ${sidebarMounted ? (sidebarVisible ? 'Montado y visible' : 'Montado (oculto)') : 'No montado'}`,
        `Botón compacto (#mcp-popover-container): ${compactButtonMounted ? (compactButtonVisible ? 'Visible en compositor' : 'Montado pero oculto (0px)') : 'No inyectado'}`,
      ],
      historicalContrast:
        launchesWithUnmountedUiOnHost > 0
          ? `En ${launchesWithUnmountedUiOnHost}/${Math.max(1, hostLaunches.length)} lanzamientos en este host faltó montar UI.`
          : undefined,
      canAutoHeal: !sidebarMounted || !compactButtonVisible,
    },
    {
      id: 'composer_submit',
      name: '3. Compositor y Botón de Envío / Stop',
      status: stuckGeneratingSuspected ? 'warning' : !composerPresent ? 'error' : 'ok',
      summary: stuckGeneratingSuspected
        ? stopButtonVisible
          ? `Botón Stop retenido tras ${Math.round(msSinceLastDomTextChange / 1000)}s sin cambios de texto`
          : 'Texto presente en compositor pero botón Send deshabilitado'
        : stopButtonVisible
          ? 'Generando respuesta en vivo (botón Stop activo)'
          : submitButtonPresent
            ? 'Compositor y botón de envío listos'
            : 'Compositor activo (botón de envío aparece al escribir)',
      details: [
        `Editor detectado: ${composerPresent ? 'Sí' : 'No'} · Con texto: ${composerHasText ? 'Sí' : 'No'}`,
        `Botón Send: ${submitButtonPresent ? (submitButtonDisabled ? 'Presente (deshabilitado)' : 'Habilitado') : 'No visible'} · Botón Stop: ${stopButtonVisible ? 'Visible' : 'Oculto'}`,
        `Inactividad de texto DOM: ${Math.round(msSinceLastDomTextChange / 1000)}s`,
      ],
      historicalContrast: persistedAcrossReload
        ? 'Este estado de botón Stop ya existía antes de recargar la página (retenido en servidor/sesión).'
        : undefined,
      canAutoHeal: stuckGeneratingSuspected && !stopButtonVisible,
    },
    {
      id: 'call_observer',
      name: '4. Escáner de Llamadas y Streams (MutationObserver)',
      status: unrenderedCallCandidates > 0 ? 'error' : stalledStreamCount > 0 ? 'warning' : 'ok',
      summary:
        unrenderedCallCandidates > 0
          ? `${unrenderedCallCandidates} llamada(s) completa(s) sin tarjeta visual .function-block`
          : `Tarjetas renderizadas: ${renderedCallBlocks}/${completeCallCount} · Streams activos: ${activeStreamingCount}`,
      details: [
        `Bloques de llamada completos: ${completeCallCount} · Renderizados: ${renderedCallBlocks} · Sin renderizar: ${unrenderedCallCandidates}`,
        `Streams en curso: ${activeStreamingCount} · Streams estancados: ${stalledStreamCount}`,
      ],
      canAutoHeal: unrenderedCallCandidates > 0,
    },
    {
      id: 'auto_execution',
      name: '5. Autoejecución de Tarjetas Visuales (.function-block)',
      status:
        visualCardStuckUnexecuted && autoExecute
          ? 'warning'
          : document.visibilityState !== 'visible' && autoExecute
            ? 'warning'
            : 'ok',
      summary:
        visualCardStuckUnexecuted && autoExecute
          ? `Tarjeta visual lista sin autoejecutar (${lastAutoExecSkipReason || 'turno/usuario no correlacionado o bloqueado'})`
          : `AutoExec: ${autoExecute ? 'ON' : 'OFF'} · AutoInsert: ${autoInsert ? 'ON' : 'OFF'} · AutoSubmit: ${autoSubmit ? 'ON' : 'OFF'}`,
      details: [
        `Tarjetas visuales (.function-block) en DOM: ${allVisualCards.length} · Resultados entregados: ${allResultBlocks.length}`,
        `Última tarjeta pendiente de ejecutar: ${visualCardStuckUnexecuted ? 'SÍ (esperando ejecución)' : 'No'}`,
        `Última razón de salto registrada: ${lastAutoExecSkipReason || 'ninguna'}`,
        `Visibilidad de pestaña: ${document.visibilityState} · Foco: ${document.hasFocus() ? 'Sí' : 'No'}`,
      ],
      canAutoHeal: visualCardStuckUnexecuted && autoExecute,
    },
    {
      id: 'storage_quota',
      name: '6. Almacenamiento y Reclamos (localStorage)',
      status: !storageSelfTestOk || quotaPressure ? 'error' : 'ok',
      summary:
        !storageSelfTestOk
          ? 'Fallo en autoprueba de escritura en localStorage (QuotaExceededError)'
          : quotaPressure
            ? 'Presión alta de cuota en localStorage (>900 KB)'
            : 'Autoprueba de lectura/escritura OK y cuota saludable',
      details: [
        `Autoprueba escritura localStorage: ${storageSelfTestOk ? 'OK' : 'FALLÓ'}`,
        `Reclamos (openmcp_execution_claims_v2): ${Math.round(claimsChars / 1024)} KB · Historial: ${Math.round(historyChars / 1024)} KB`,
      ],
      canAutoHeal: !storageSelfTestOk || quotaPressure,
    },
  ];

  // What the deep network diagnostic found. It is folded into the global status and summary below, because the
  // component card alone would otherwise say "degraded" while the badge and the summary say "all healthy".
  let networkSeverity: DiagnosticSeverity = 'ok';
  let networkSummary = '';

  // Dynamic enrichment from specialized parallel diagnostic subsystems (Network, Fluidity, Adapter Contract)
  try {
    const netSub = (window as any).__openmcpNetworkDiagnostics?.inspect?.();
    if (netSub && typeof netSub === 'object' && typeof (netSub as Promise<unknown>).then !== 'function') {
      const netComp = components.find(c => c.id === 'network_mcp');
      if (netComp) {
        if (typeof netSub.summary === 'string' && netSub.summary.trim()) {
          netComp.details.push(`Diagnóstico profundo de red: ${netSub.summary.trim()}`);
        }
        if (typeof netSub.rootCause === 'string' && netSub.rootCause.trim()) {
          netComp.details.push(`Causa raíz inferida (red): ${netSub.rootCause.trim()}`);
        }
        if (Array.isArray(netSub.recommendations)) {
          for (const rec of netSub.recommendations.slice(0, 2)) {
            if (typeof rec === 'string') netComp.details.push(`Recomendación: ${rec}`);
          }
        }
        if (netSub.status === 'critical' || netSub.status === 'error') netComp.status = 'error';
        else if (netSub.status === 'warning' && netComp.status === 'ok') netComp.status = 'warning';
        if (netSub.status === 'critical' || netSub.status === 'error') networkSeverity = 'error';
        else if (netSub.status === 'warning') networkSeverity = 'warning';
        if (typeof netSub.summary === 'string') networkSummary = netSub.summary.trim();
      }
    }
  } catch {
    // Fault isolation
  }

  try {
    const fluidSub = (window as any).__openmcpFluidityDiagnostics?.inspect?.();
    if (fluidSub && typeof fluidSub === 'object' && typeof (fluidSub as Promise<unknown>).then !== 'function') {
      const targetComp = components.find(c => c.id === 'auto_execution') || components.find(c => c.id === 'call_observer');
      if (targetComp) {
        if (typeof fluidSub.fluidityScore === 'number') {
          targetComp.details.push(`Índice de fluidez de interacción: ${Math.round(fluidSub.fluidityScore)}/100`);
        }
        if (typeof fluidSub.summary === 'string' && fluidSub.summary.trim()) {
          targetComp.details.push(`Fluidez del turno: ${fluidSub.summary.trim()}`);
        }
        if (typeof fluidSub.rootCause === 'string' && fluidSub.rootCause.trim()) {
          targetComp.details.push(`Causa raíz de fricción: ${fluidSub.rootCause.trim()}`);
        }
        if (fluidSub.status === 'critical' || fluidSub.status === 'error') targetComp.status = 'error';
        else if (fluidSub.status === 'warning' && targetComp.status === 'ok') targetComp.status = 'warning';
      }
    }
  } catch {
    // Fault isolation
  }

  try {
    const adapterSub = (window as any).__openmcpAdapterDiagnostics?.inspect?.();
    if (adapterSub && typeof adapterSub === 'object' && typeof (adapterSub as Promise<unknown>).then !== 'function') {
      const uiComp = components.find(c => c.id === 'ui_mounts');
      if (uiComp) {
        if (typeof adapterSub.summary === 'string' && adapterSub.summary.trim()) {
          uiComp.details.push(`Contrato DOM del adaptador: ${adapterSub.summary.trim()}`);
        }
        if (typeof adapterSub.driftSummary === 'string' && adapterSub.driftSummary.trim()) {
          uiComp.details.push(`Deriva de selectores: ${adapterSub.driftSummary.trim()}`);
        }
        if (adapterSub.status === 'critical' || adapterSub.status === 'error') uiComp.status = 'error';
        else if (adapterSub.status === 'warning' && uiComp.status === 'ok') uiComp.status = 'warning';
      }
    }
  } catch {
    // Fault isolation
  }

  // The badge and the summary must agree with the component cards: a degraded network can no longer read "all healthy".
  // `issues` stays untouched on purpose: it drives the automatic repairs, and the network subsystem has its own heal.
  const reportedStatus: DiagnosticSeverity =
    overallStatus === 'error' || networkSeverity === 'error'
      ? 'error'
      : overallStatus === 'warning' || networkSeverity === 'warning'
        ? 'warning'
        : 'ok';
  const networkNote =
    networkSeverity !== 'ok'
      ? `Red: ${networkSummary || 'el diagnóstico profundo de red detectó una degradación.'}`
      : '';
  const summaryText =
    issues.length === 0
      ? networkNote || 'Autodiagnóstico completo: los 6 componentes y el contraste histórico están sanos.'
      : [issues.map(i => i.title).join(' · '), networkNote].filter(Boolean).join(' · ');

  return {
    capturedAt: now,
    overallStatus: reportedStatus,
    summaryText,
    components,
    historicalContrast,
    network: {
      online,
      mcpConnected,
      connectionStatus,
    },
    uiMount: {
      sidebarMounted,
      sidebarVisible,
      compactButtonMounted,
      compactButtonVisible,
      composerPresent,
    },
    generationAndSubmit: {
      composerHasText,
      stopButtonVisible,
      submitButtonPresent,
      submitButtonDisabled,
      msSinceLastDomTextChange,
      hasCompletedToolCallInDom,
      stuckGeneratingSuspected,
    },
    callFlow: {
      completeCallCandidates: completeCallCount,
      renderedCallBlocks,
      unrenderedCallCandidates,
      activeStreamingCount,
      stalledStreamCount,
    },
    storage: {
      claimsChars,
      historyChars,
      quotaPressure,
    },
    automation: {
      autoExecute,
      autoInsert,
      autoSubmit,
    },
    issues,
  };
}

export async function runBridgeSelfHeal(options?: {
  forceUnstickSubmit?: boolean;
  reason?: string;
  /** Report the caller computed a moment ago (the watchdog tick that found the problem), so the heal does not inspect the DOM twice. */
  reportBefore?: BridgeHealthReport;
  /** The caller accepts the reconnect side effects (steps 4-6), e.g. the Workspace tool. Heals a person asked for already imply it. */
  allowReconnect?: boolean;
  /** Set by the watchdog when its governor judged the symptom stubborn enough for steps 4-6 to run in a proactive heal. */
  escalated?: boolean;
}): Promise<BridgeHealResult> {
  const actionsTaken: string[] = [];
  // A heal nobody asked for (the watchdog) only touches what is local and safe, unless the governor escalated it:
  // remounting the UI, force-reconnecting MCP and delegating to the subsystems have effects the person can feel,
  // and the old watchdog fired them as a side effect on every pass. Manual heals (panel button, Workspace tool) keep every step.
  const proactive = options?.reason === 'proactive_watchdog';
  const allowIntrusive = !proactive || options?.escalated === true || options?.allowReconnect === true;
  // Heal decisions must see the real current state, never a cached one.
  const before = options?.reportBefore ?? inspectBridgeHealth(undefined, { force: true });

  try {
    // 1. Compact localStorage ONLY if under real quota pressure
    if (before.storage.quotaPressure) {
      try {
        const rawClaims = window.localStorage.getItem('openmcp_execution_claims_v2');
        if (rawClaims) {
          const parsed = JSON.parse(rawClaims) as Record<string, number>;
          const entries = Object.entries(parsed).sort((a, b) => (b[1] || 0) - (a[1] || 0)).slice(0, 120);
          window.localStorage.setItem('openmcp_execution_claims_v2', JSON.stringify(Object.fromEntries(entries)));
          actionsTaken.push('Se liberó espacio en el almacenamiento local (localStorage)');
        }
      } catch {
        try {
          window.localStorage.removeItem('openmcp_execution_claims_v2');
          actionsTaken.push('Se reinició la caché de reclamos por falta de espacio en localStorage');
        } catch {
          // Ignore
        }
      }
    }

    // 2. Unfreeze genuinely unrendered function calls & orphan data-block-id attributes
    if (before.callFlow.unrenderedCallCandidates > 0) {
      const nodes = Array.from(document.querySelectorAll('pre[data-block-id], code[data-block-id]'));
      let clearedOrphans = 0;
      for (const node of nodes) {
        if (node.closest(USER_OR_RESULT_CONTAINER)) continue;
        const blockId = node.getAttribute('data-block-id');
        const hasCard = Boolean(
          node.closest('.function-block') ||
            node.previousElementSibling?.classList.contains('function-block') ||
            node.parentElement?.querySelector('.function-block') ||
            (blockId && document.querySelector(`.function-block[data-block-id="${blockId}"]`)),
        );
        if (!hasCard) {
          node.removeAttribute('data-block-id');
          clearedOrphans++;
        }
      }
      startDirectMonitoring();
      const processed = processFunctionCalls();
      if (clearedOrphans > 0 || processed > 0) {
        actionsTaken.push(
          `Se desbloquearon y renderizaron ${Math.max(clearedOrphans, processed)} tarjeta(s) de herramienta pendiente(s)`,
        );
      }
    }

    // 2b. Self-heal visual card (.function-block) that finished rendering in the current session but missed auto-execution
    const autoExecComponent = before.components.find(c => c.id === 'auto_execution');
    if (
      before.automation.autoExecute &&
      document.visibilityState === 'visible' &&
      autoExecComponent?.status === 'warning'
    ) {
      const allVisualCards = Array.from(document.querySelectorAll('.function-block'));
      const lastCard = allVisualCards.at(-1) as HTMLElement | undefined;
      const cardKey =
        lastCard?.getAttribute('data-block-id') ||
        lastCard?.getAttribute('data-call-id') ||
        (lastCard?.textContent || '').trim().slice(0, 120);
      const alreadyHealedSet: Set<string> =
        ((window as any).__openmcpSelfHealedCardKeys as Set<string> | undefined) ||
        (((window as any).__openmcpSelfHealedCardKeys = new Set<string>()) as Set<string>);
      const isPreExistingAtPageLoad = Boolean(
        lastCard && (window as any).preExistingIncompleteBlocks?.has?.(cardKey),
      );
      const executeBtn = lastCard?.querySelector('.execute-button') as HTMLButtonElement | null;
      if (
        lastCard &&
        cardKey &&
        !alreadyHealedSet.has(cardKey) &&
        !isPreExistingAtPageLoad &&
        executeBtn &&
        !executeBtn.disabled &&
        !lastCard.querySelector('.spinner, [data-streaming="true"]')
      ) {
        alreadyHealedSet.add(cardKey);
        executeBtn.click();
        actionsTaken.push('Se disparó automáticamente la tarjeta de herramienta que había quedado en espera');
      }
    }

    // 3. Stuck generation / composer sync:
    // Never click Stop (it deletes the already-generated response in Arena) and never force submitBtn.disabled = false.
    // Only emit a harmless input event on the composer if text is present and no Stop button is active.
    if (before.generationAndSubmit.stuckGeneratingSuspected || options?.forceUnstickSubmit) {
      if (!before.generationAndSubmit.stopButtonVisible && before.generationAndSubmit.composerHasText) {
        const composer = findVisibleElement(COMPOSER_INPUT_SELECTORS);
        if (composer && nudgeComposerInputState(composer)) {
          actionsTaken.push('Se reactivó el estado de entrada de la caja de texto para habilitar el envío');
        }
      }
    }

    // 4. Re-mount compact button or Sidebar if missing (intrusive: a proactive heal only does it when escalated)
    if (allowIntrusive && (!before.uiMount.compactButtonVisible || !before.uiMount.sidebarMounted)) {
      window.dispatchEvent(new Event('resize'));
      const activeManager = (window as any).activeSidebarManager;
      if (activeManager && typeof activeManager.show === 'function' && !before.uiMount.sidebarMounted) {
        activeManager.show();
        actionsTaken.push('Se volvió a montar la barra lateral en la página');
      }
      const registry = (window as any).pluginRegistry;
      if (registry && typeof registry.getActivePlugin === 'function') {
        const plugin = registry.getActivePlugin();
        if (plugin && typeof plugin.ensurePopover === 'function' && !before.uiMount.compactButtonVisible) {
          plugin.ensurePopover();
          actionsTaken.push('Se volvió a inyectar el botón compacto en la barra de entrada');
        }
      }
    }

    // 5. Reconnect MCP client if disconnected (intrusive)
    if (allowIntrusive && !before.network.mcpConnected) {
      document.dispatchEvent(new CustomEvent('mcp:force-reconnect'));
      actionsTaken.push('Se solicitó reconexión con el servidor MCP local');
    }

    // 6. Delegate additional safe self-healing / mitigation to specialized subsystems only when issues exist (intrusive)
    if (allowIntrusive && before.issues.length > 0) {
      for (const subKey of ['__openmcpNetworkDiagnostics', '__openmcpFluidityDiagnostics', '__openmcpAdapterDiagnostics']) {
        try {
          const subObj = (window as any)[subKey];
          const healFn = subObj?.heal || subObj?.mitigate;
          if (typeof healFn === 'function') {
            const subRes = await Promise.resolve(healFn({ reason: options?.reason || 'bridge_self_heal' }));
            if (subRes && typeof subRes === 'object' && Array.isArray((subRes as any).actionsTaken)) {
              for (const act of (subRes as any).actionsTaken) {
                if (typeof act === 'string' && act.trim()) actionsTaken.push(act.trim());
              }
            }
          }
        } catch {
          // Fault isolation for subsystem heal
        }
      }
    }
  } catch (error) {
    actionsTaken.push(`Error parcial durante autorreparación: ${error instanceof Error ? error.message : String(error)}`);
  }

  if (actionsTaken.length === 0) {
    const newlyProcessed = processFunctionCalls();
    if (newlyProcessed > 0) {
      actionsTaken.push(`Se procesaron ${newlyProcessed} llamada(s) de herramienta pendiente(s)`);
    }
  }

  const realRepairsApplied = actionsTaken.length > 0;
  // Verification after acting must be a fresh read, not the report cached before the repair. A proactive heal that
  // changed nothing has nothing to verify: the report the watchdog just built is still the truth, and a second full
  // scan on every pass over an unresolved symptom is the cost the governor exists to avoid.
  const reportAfter = realRepairsApplied || !proactive ? inspectBridgeHealth(undefined, { force: true }) : before;
  publishBridgeHealth(reportAfter);
  const unresolvedIssues = reportAfter.issues.map(i => ({
    title: i.title,
    detail: i.detail,
    canAutoHeal: i.canAutoHeal,
  }));

  let outcomeSummary: string;
  if (realRepairsApplied && unresolvedIssues.length === 0) {
    outcomeSummary = `Resuelto: ${actionsTaken.join(' · ')}.`;
  } else if (realRepairsApplied && unresolvedIssues.length > 0) {
    outcomeSummary = `Se aplicó: ${actionsTaken.join(' · ')}. Sigue pendiente: ${unresolvedIssues.map(u => u.title).join('; ')}.`;
  } else if (!realRepairsApplied && unresolvedIssues.length > 0) {
    outcomeSummary = `Problema activo: ${unresolvedIssues.map(u => `${u.title} — ${u.detail}`).join(' · ')}`;
  } else {
    outcomeSummary = 'Verificación completada: todos los componentes funcionan correctamente.';
  }

  // Only record in the user-visible activity log when an actual repair was performed (never spam on no-op checks)
  if (realRepairsApplied) {
    pushSidebarLog({
      level: unresolvedIssues.length > 0 ? 'warn' : 'info',
      category: 'system',
      event: 'BRIDGE_SELF_HEAL',
      summary: outcomeSummary,
      details: unresolvedIssues.length > 0
        ? { acciones: actionsTaken, pendiente: unresolvedIssues.map(u => u.title) }
        : { acciones: actionsTaken },
    });
  }

  recordExecutionDiagnostic('BRIDGE_SELF_HEAL_EXECUTED', {
    reason: options?.reason || 'manual_or_auto',
    actionsCount: actionsTaken.length,
    overallStatusAfter: reportAfter.overallStatus,
    intrusive: allowIntrusive,
  });

  return {
    healedAt: Date.now(),
    actionsTaken: realRepairsApplied ? actionsTaken : [outcomeSummary],
    outcomeSummary,
    unresolvedIssues,
    reportAfter,
  };
}

function currentWatchdogIntervalMs(): number {
  return document.hidden ? WATCHDOG_HIDDEN_INTERVAL_MS : WATCHDOG_VISIBLE_INTERVAL_MS;
}

/** Stable keys the heal governor tracks, with the wording used when its circuit opens. */
const HEAL_SYMPTOM_LABELS: Record<string, string> = {
  unrendered_call: 'tarjeta de herramienta sin renderizar',
  missed_auto_exec_card: 'tarjeta sin autoejecución',
  quota_pressure: 'poco espacio en el almacenamiento local',
};

/** What the proactive heal answers: unrendered calls, a visual card that missed auto-execution, storage quota pressure. */
function collectHealSymptoms(report: BridgeHealthReport): string[] {
  const symptoms: string[] = [];
  if (report.callFlow.unrenderedCallCandidates > 0) symptoms.push('unrendered_call');
  if (report.components.some(c => c.id === 'auto_execution' && c.status === 'warning' && c.canAutoHeal)) {
    symptoms.push('missed_auto_exec_card');
  }
  if (report.storage.quotaPressure) symptoms.push('quota_pressure');
  return symptoms;
}

/** One line in the activity log when the governor stops retrying a symptom. Later probes never repeat it. */
function announceHealPaused(symptoms: string[]): void {
  const labels = symptoms.map(symptom => HEAL_SYMPTOM_LABELS[symptom] ?? symptom);
  const everyMinutes = Math.round(DEFAULT_HEAL_GOVERNOR_CONFIG.openForMs / 60_000);
  pushSidebarLog({
    level: 'warn',
    category: 'system',
    event: 'BRIDGE_SELF_HEAL',
    summary: `Autorreparación en pausa: persiste ${labels.join('; ')} tras ${DEFAULT_HEAL_GOVERNOR_CONFIG.maxAttempts} intentos. Se reintentará una vez cada ${everyMinutes} min o al cambiar de conversación; la reparación manual del panel Salud sigue disponible.`,
    details: { sintomas: symptoms },
  });
  recordExecutionDiagnostic('BRIDGE_HEAL_CIRCUIT_OPEN', { symptoms: symptoms.join(',') });
}

/** One watchdog pass: inspect (cached), publish for the panels, and auto-heal only when a safe condition is present. */
function runWatchdogTick(): void {
  try {
    const report = inspectBridgeHealth();
    publishBridgeHealth(report);
    // No heal inside the boot grace window: the early ticks only record the baseline and publish, exactly as before the first heal could run (4.5s).
    const now = Date.now();
    if (now - BOOT_TIMESTAMP < WATCHDOG_HEAL_GRACE_MS) return;
    // Auto-heal unrendered calls, missed visual card auto-execution, or storage quota pressure safely. The governor
    // bounds it: backoff between runs, a circuit breaker for a symptom the heal cannot fix, and the intrusive steps
    // only for a symptom that resisted several light runs. Healthy ticks are reported too, so recoveries are noticed.
    const plan = decideHeal(healGovernorState, {
      now,
      contextKey: window.location.pathname,
      symptoms: collectHealSymptoms(report),
    });
    healGovernorState = plan.state;
    if (plan.decision.opened.length > 0) announceHealPaused(plan.decision.opened);
    if (plan.decision.run) {
      void runBridgeSelfHeal({ reason: 'proactive_watchdog', reportBefore: report, escalated: plan.decision.intrusive });
    }
  } catch {
    // Never break page execution
  }
}

/** Re-arms the single watchdog timer. There is never more than one pending tick, whoever asks for it. */
function scheduleWatchdogTick(delayMs: number): void {
  if (!watchdogRunning) return;
  if (watchdogTimerId !== null) window.clearTimeout(watchdogTimerId);
  watchdogTimerId = window.setTimeout(() => {
    watchdogTimerId = null;
    runWatchdogTick();
    scheduleWatchdogTick(currentWatchdogIntervalMs());
  }, delayMs);
}

function onWatchdogVisibilityChange(): void {
  // Back on screen: refresh at once, so the panels never show a report that is up to 30s old. Hidden: drop to the slow heartbeat.
  scheduleWatchdogTick(document.hidden ? WATCHDOG_HIDDEN_INTERVAL_MS : 0);
}

export function startProactiveBridgeWatchdog(): void {
  if (typeof window === 'undefined') return;

  // Expose to window so /mcp workspace (via CDP) can inspect and self-heal even if UI failed to mount
  (window as any).__openmcpBridgeDiagnostics = {
    inspect: (opts?: { force?: boolean }) => inspectBridgeHealth(undefined, { force: opts?.force === true }),
    heal: (opts?: { forceUnstickSubmit?: boolean; reason?: string; allowReconnect?: boolean }) =>
      runBridgeSelfHeal(opts),
    /** Read-only view of the proactive heal's backoff and circuit breaker (Health panel, CDP checks). */
    governor: () => describeHealGovernor(healGovernorState, Date.now()),
  };

  if (watchdogRunning) return;
  watchdogRunning = true;
  window.addEventListener('pagehide', flushPendingConversationSnapshot);
  document.addEventListener('visibilitychange', onWatchdogVisibilityChange);
  scheduleWatchdogTick(WATCHDOG_FIRST_TICK_MS);
}

/** Stops the watchdog and detaches its listeners. Safe to call twice; `startProactiveBridgeWatchdog` can start it again. */
export function stopProactiveBridgeWatchdog(): void {
  watchdogRunning = false;
  if (watchdogTimerId !== null) {
    window.clearTimeout(watchdogTimerId);
    watchdogTimerId = null;
  }
  if (typeof window === 'undefined') return;
  window.removeEventListener('pagehide', flushPendingConversationSnapshot);
  document.removeEventListener('visibilitychange', onWatchdogVisibilityChange);
}
