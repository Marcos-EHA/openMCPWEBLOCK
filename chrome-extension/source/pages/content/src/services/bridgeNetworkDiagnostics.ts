/**
 * Bridge Network Self-Diagnostics, Internet Connectivity & MCP/CDP Transport Health
 *
 * Diagnoses and differentiates three connectivity layers in the Content Script:
 *   1. Host Internet & AI Platform connectivity (`navigator.onLine`, Network Information API,
 *      and `performance.getEntriesByType('resource')` with strict URL token/query redaction,
 *      progressive latency degradation trend, and streaming stall detection).
 *   2. Content Script <-> Background Service Worker MV3 channel (real round-trip latency
 *      `pingMs` via `mcp:heartbeat` / `mcp:get-connection-status`, cold-start wake latency,
 *      zombie Service Worker detection, and invalidated extension context detection).
 *   3. MCP Connection Health & Stability (`mcp:connection-state`, `useConnectionStore`,
 *      `eventBus`, reconnection history, 60-second flapping/jitter windows,
 *      and split-brain divergence across LocalStorage, Runtime globals, and Background SW).
 *
 * Compatible with both synchronous `window.__openmcpNetworkDiagnostics.inspect()` callers
 * (such as `bridgeSelfDiagnostics.ts`) and asynchronous `await runBridgeNetworkDiagnostics()`
 * callers.
 *
 * Fault Isolation Guarantee:
 *   All diagnostic and self-healing operations are wrapped in defensive guards and
 *   never throw unhandled exceptions or disrupt host page execution.
 */

import { eventBus } from '../events/event-bus';

export type NetworkHealthStatus = 'ok' | 'warning' | 'critical';

export type NetworkDiagnosticLayer =
  | 'internet_platform'
  | 'extension_mv3_bridge'
  | 'mcp_transport'
  | 'cross_layer'
  | 'none';

export type NetworkRootCauseCode =
  | 'healthy'
  | 'internet_offline'
  | 'network_link_degraded'
  | 'platform_requests_failing'
  | 'platform_streaming_stalled'
  | 'platform_latency_degrading'
  | 'extension_context_invalidated'
  | 'service_worker_zombie'
  | 'service_worker_cold_start_slow'
  | 'mcp_server_disconnected'
  | 'mcp_connection_flapping'
  | 'split_brain_desync';

export type SanitizedResourceOutcome =
  | 'ok'
  | 'slow'
  | 'failed'
  | 'stalled_stream'
  | 'opaque_or_blocked';

export interface SanitizedResourceSample {
  /** Origin only (protocol + host) — never paths, query strings, or tokens */
  origin: string;
  /** Initiator type (fetch, xmlhttprequest, eventsource, beacon, other, etc.) */
  initiatorType: string;
  /** Rounded duration in milliseconds */
  durationMs: number;
  /** HTTP status code when exposed by Timing-Allow-Origin, or 0 if opaque/network error */
  httpStatus: number;
  /** Classification of this resource timing entry */
  outcome: SanitizedResourceOutcome;
  /** Relative age in milliseconds from when the diagnostic ran */
  ageMs: number;
}

export interface NetworkInformationSnapshot {
  available: boolean;
  effectiveType: string | null;
  rttMs: number | null;
  downlinkMbps: number | null;
  saveData: boolean | null;
}

export interface InternetPlatformLayerReport {
  status: NetworkHealthStatus;
  online: boolean;
  networkInfo: NetworkInformationSnapshot;
  resourceAnalysis: {
    totalInspected: number;
    /** Number of entries returned by performance.getEntriesByType('resource') before the recent-window filter. */
    bufferEntryCount: number;
    /** True when the browser's standard 250-entry resource buffer is full and no recent entry is available. */
    bufferSaturated: boolean;
    recentWindowMs: number;
    failedCount: number;
    slowCount: number;
    stalledStreamCount: number;
    opaqueOrBlockedCount: number;
    p50DurationMs: number | null;
    p95DurationMs: number | null;
    latencyTrend: 'stable' | 'degrading' | 'improving' | 'insufficient_data';
    degradationRatio: number | null;
    samples: SanitizedResourceSample[];
  };
  issues: string[];
}

export interface ServiceWorkerBridgeLayerReport {
  status: NetworkHealthStatus;
  extensionContextValid: boolean;
  runtimeAvailable: boolean;
  extensionIdPresent: boolean;
  pingAttempted: boolean;
  pingSucceeded: boolean;
  pingMs: number | null;
  wakeState:
    | 'active_fast'
    | 'cold_start_slow'
    | 'zombie_unresponsive'
    | 'context_invalidated'
    | 'unavailable'
    | 'pending_measurement';
  backgroundMcpConnected: boolean | null;
  lastError: string | null;
  issues: string[];
}

export interface McpConnectionEventRecord {
  timestamp: number;
  state: 'connected' | 'disconnected' | 'reconnecting' | 'error' | string;
  reason?: string;
}

export interface McpTransportLayerReport {
  status: NetworkHealthStatus;
  currentState: 'connected' | 'disconnected' | 'reconnecting' | 'error' | 'unknown';
  serverUri: string | null;
  lastConnectedAt: number | null;
  lastDisconnectReason: string | null;
  reconnectionsLast60s: number;
  transitionsLast60s: number;
  flappingDetected: boolean;
  jitterScore: number;
  meanIntervalBetweenDropsMs: number | null;
  splitBrainDetected: boolean;
  splitBrainDetails: string | null;
  stateSources: {
    localStorageState: string | null;
    runtimeGlobalState: string | null;
    backgroundReportedState: string | null;
  };
  issues: string[];
}

export interface RootCauseInference {
  layer: NetworkDiagnosticLayer;
  code: NetworkRootCauseCode;
  confidence: number;
  summary: string;
  evidence: string[];
}

export interface TemporalCorrelationEntry {
  timestamp: number;
  relativeMs: number;
  layer: NetworkDiagnosticLayer;
  event: string;
}

export interface BridgeNetworkDiagnosticsReport {
  timestamp: number;
  status: NetworkHealthStatus;
  /** Clear human-readable diagnostic summary in Spanish */
  summary: string;
  /**
   * Root cause string for direct compatibility with `bridgeSelfDiagnostics.ts`
   * (`typeof netSub.rootCause === 'string'`).
   */
  rootCause: string;
  /** Structured root-cause inference with confidence score and evidence */
  rootCauseAnalysis: RootCauseInference;
  layers: {
    internetPlatform: InternetPlatformLayerReport;
    serviceWorkerBridge: ServiceWorkerBridgeLayerReport;
    mcpTransport: McpTransportLayerReport;
  };
  temporalCorrelation: TemporalCorrelationEntry[];
  recommendations: string[];
  durationMs: number;
}

export interface BridgeNetworkHealResult {
  timestamp: number;
  attempted: boolean;
  recovered: boolean;
  actionsTaken: string[];
  beforeStatus: NetworkHealthStatus;
  afterStatus: NetworkHealthStatus;
  summary: string;
  report: BridgeNetworkDiagnosticsReport;
}

export interface RunBridgeNetworkDiagnosticsOptions {
  /** Timeout in ms for the `chrome.runtime.sendMessage` ping (default: 1500ms) */
  pingTimeoutMs?: number;
  /** Threshold in ms above which a resource request is considered slow (default: 3000ms) */
  slowResourceThresholdMs?: number;
  /**Threshold in ms above which a cold Service Worker wake is flagged as warning (default: 450ms) */
  slowWakeThresholdMs?: number;
  /** Window in ms for MCP reconnection flapping analysis (default: 60000ms) */
  flappingWindowMs?: number;
  /** Reconnection count within `flappingWindowMs` that triggers flapping alert (default: 3) */
  flappingThreshold?: number;
  /** Maximum number of sanitized resource samples to include (default: 15) */
  maxResourceSamples?: number;
  /** Current timestamp override for deterministic testing */
  now?: number;
}

export interface OpenMcpNetworkDiagnosticsNamespace {
  /**
   * Synchronous-first inspector for compatibility with `bridgeSelfDiagnostics.ts`
   * (`typeof netSub.then !== 'function'`), while also working seamlessly with `await`.
   */
  inspect: (options?: RunBridgeNetworkDiagnosticsOptions) => BridgeNetworkDiagnosticsReport;
  /** Explicit async inspector that awaits an asynchronous MV3 Service Worker round-trip */
  inspectAsync: (options?: RunBridgeNetworkDiagnosticsOptions) => Promise<BridgeNetworkDiagnosticsReport>;
  heal: (options?: RunBridgeNetworkDiagnosticsOptions & { reason?: string }) => Promise<BridgeNetworkHealResult>;
  mitigate: (options?: RunBridgeNetworkDiagnosticsOptions & { reason?: string }) => Promise<BridgeNetworkHealResult>;
  getLastReport: () => BridgeNetworkDiagnosticsReport | null;
  recordConnectionTransition: (
    state: 'connected' | 'disconnected' | 'reconnecting' | 'error',
    reason?: string,
    timestamp?: number,
  ) => void;
  getHistory: () => BridgeNetworkDiagnosticsReport[];
}

declare global {
  interface Window {
    __openmcpNetworkDiagnostics?: OpenMcpNetworkDiagnosticsNamespace;
    __mcpConnectionStatus?: unknown;
    __openmcpConnectionState?: unknown;
  }
}

const MCP_CONNECTION_STORAGE_KEY = 'mcp:connection-state';
const MAX_DIAGNOSTIC_HISTORY = 20;
const MAX_STORED_TRANSITIONS = 50;
const DEFAULT_PING_TIMEOUT_MS = 1500;
const DEFAULT_SLOW_RESOURCE_MS = 3000;
const DEFAULT_SLOW_WAKE_MS = 450;
const DEFAULT_FLAPPING_WINDOW_MS = 60_000;
const DEFAULT_FLAPPING_THRESHOLD = 3;
const DEFAULT_MAX_RESOURCE_SAMPLES = 15;

const diagnosticHistory: BridgeNetworkDiagnosticsReport[] = [];
const inMemoryTransitions: McpConnectionEventRecord[] = [];
let lastReport: BridgeNetworkDiagnosticsReport | null = null;

interface CachedSwPingState {
  timestamp: number;
  pingAttempted: boolean;
  pingSucceeded: boolean;
  pingMs: number | null;
  backgroundMcpConnected: boolean | null;
  lastError: string | null;
}

let cachedSwPing: CachedSwPingState | null = null;
let pingInFlight = false;
/** When the in-flight ping was sent (ms epoch). Lets a ping whose callback never arrives be declared failed without a timer. */
let pingInFlightSince = 0;
/**
 * Minimum spacing between heartbeats sent by the synchronous inspect(). Each message to an MV3 Service Worker
 * counts as activity, so probing at the watchdog cadence could keep it awake and distort what is measured.
 * A dead Service Worker is therefore noticed up to this long after it dies; extension context invalidation
 * is still seen at once because it does not use messages.
 */
const SYNC_PING_MIN_INTERVAL_MS = 10_000;

/**
 * Resets module-level ping state (cached measurement and in-flight flag).
 * Intended for test isolation and for explicit recovery flows; it never sends messages.
 */
export function resetBridgeNetworkDiagnosticsPingState(): void {
  cachedSwPing = null;
  pingInFlight = false;
  pingInFlightSince = 0;
  // Also clears the dedup gate used by recordObservedMcpTransition (declared later in this module).
  lastObservedMcpState = null;
  lastObservedMcpStateAt = 0;
}

/**
 * Strictly sanitizes any URL to ONLY its origin (`protocol//host`).
 * Never retains paths, query strings, hashes, credentials, or tokens.
 */
export function sanitizeUrlToOriginOnly(rawUrl: unknown): string {
  if (typeof rawUrl !== 'string' || rawUrl.trim().length === 0) {
    return 'unknown-origin';
  }
  const trimmed = rawUrl.trim();
  if (trimmed.startsWith('data:')) return 'data:';
  if (trimmed.startsWith('blob:')) return 'blob:';
  if (trimmed.startsWith('chrome-extension:')) return 'chrome-extension://[redacted]';

  try {
    const base =
      typeof window !== 'undefined' && window.location?.origin
        ? window.location.origin
        : 'https://localhost';
    const parsed = new URL(trimmed, base);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:' || parsed.protocol === 'ws:' || parsed.protocol === 'wss:') {
      return `${parsed.protocol}//${parsed.host}`;
    }
    return `${parsed.protocol}//[redacted]`;
  } catch {
    const match = /^(https?|wss?):\/\/([^/?#:]+(?::\d+)?)/i.exec(trimmed);
    if (match) {
      return `${match[1].toLowerCase()}://${match[2].toLowerCase()}`;
    }
    return 'invalid-origin';
  }
}

function safeNow(override?: number): number {
  if (typeof override === 'number' && Number.isFinite(override)) {
    return override;
  }
  return Date.now();
}

function safePerfNow(): number {
  try {
    if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
      return performance.now();
    }
  } catch {
    // Ignore
  }
  return Date.now();
}

function computePercentile(sortedValues: number[], percentile: number): number | null {
  if (sortedValues.length === 0) return null;
  const index = Math.min(
    sortedValues.length - 1,
    Math.max(0, Math.ceil((percentile / 100) * sortedValues.length) - 1),
  );
  return Math.round(sortedValues[index]);
}

/**
 * Memo of the sanitized origin per PerformanceResourceTiming entry. An entry's URL never changes, so the
 * URL parse (the costliest step of the resource loop) runs once per entry instead of once per inspection.
 * Keyed by the entry object in a WeakMap: no raw URL is retained and entries the browser drops are collected.
 * Everything time-dependent (age, outcome, counters) is still recomputed on every call.
 */
const resourceOriginMemo: WeakMap<object, ReturnType<typeof sanitizeUrlToOriginOnly>> = new WeakMap();

function resolveResourceOrigin(entry: any): ReturnType<typeof sanitizeUrlToOriginOnly> {
  try {
    const memoized = resourceOriginMemo.get(entry);
    if (memoized !== undefined) return memoized;
    const origin = sanitizeUrlToOriginOnly(entry.name);
    resourceOriginMemo.set(entry, origin);
    return origin;
  } catch {
    return sanitizeUrlToOriginOnly(entry?.name);
  }
}

/**
 * Layer 1: Inspects host internet connectivity, Network Information API,
 * and sanitized `performance.getEntriesByType('resource')` metrics.
 */
function inspectInternetAndPlatformLayer(
  options: Required<
    Pick<
      RunBridgeNetworkDiagnosticsOptions,
      'slowResourceThresholdMs' | 'maxResourceSamples' | 'now'
    >
  >,
): InternetPlatformLayerReport {
  const issues: string[] = [];
  let online = true;

  try {
    if (typeof navigator !== 'undefined' && typeof navigator.onLine === 'boolean') {
      online = navigator.onLine;
    }
  } catch {
    online = true;
  }

  const networkInfo: NetworkInformationSnapshot = {
    available: false,
    effectiveType: null,
    rttMs: null,
    downlinkMbps: null,
    saveData: null,
  };

  try {
    const navAny = typeof navigator !== 'undefined' ? (navigator as any) : null;
    const conn = navAny?.connection || navAny?.mozConnection || navAny?.webkitConnection;
    if (conn && typeof conn === 'object') {
      networkInfo.available = true;
      networkInfo.effectiveType =
        typeof conn.effectiveType === 'string' ? conn.effectiveType : null;
      networkInfo.rttMs =
        typeof conn.rtt === 'number' && Number.isFinite(conn.rtt) ? conn.rtt : null;
      networkInfo.downlinkMbps =
        typeof conn.downlink === 'number' && Number.isFinite(conn.downlink) ? conn.downlink : null;
      networkInfo.saveData =
        typeof conn.saveData === 'boolean' ? conn.saveData : null;
    }
  } catch {
    // Ignore navigator.connection access errors
  }

  const recentWindowMs = 120_000;
  const samples: SanitizedResourceSample[] = [];
  const durations: number[] = [];
  let totalInspected = 0;
  let bufferEntryCount = 0;
  let failedCount = 0;
  let slowCount = 0;
  let stalledStreamCount = 0;
  let opaqueOrBlockedCount = 0;

  try {
    if (typeof performance !== 'undefined' && typeof performance.getEntriesByType === 'function') {
      const rawEntries = performance.getEntriesByType('resource') || [];
      bufferEntryCount = rawEntries.length;
      const perfNow = safePerfNow();
      const recentEntries = rawEntries.slice(-100);

      for (const entry of recentEntries as any[]) {
        if (!entry || typeof entry !== 'object') continue;
        const startTime = typeof entry.startTime === 'number' ? entry.startTime : 0;
        const ageMs = Math.max(0, Math.round(perfNow - startTime));
        if (ageMs > recentWindowMs && recentEntries.length > 20) {
          continue;
        }

        totalInspected += 1;
        const origin = resolveResourceOrigin(entry);
        const initiatorType =
          typeof entry.initiatorType === 'string' && entry.initiatorType.trim()
            ? entry.initiatorType.trim().toLowerCase()
            : 'other';
        const durationMs =
          typeof entry.duration === 'number' && Number.isFinite(entry.duration)
            ? Math.max(0, Math.round(entry.duration))
            : 0;
        const responseStatus =
          typeof entry.responseStatus === 'number' && Number.isFinite(entry.responseStatus)
            ? entry.responseStatus
            : 0;
        const transferSize =
          typeof entry.transferSize === 'number' ? entry.transferSize : -1;
        const encodedBodySize =
          typeof entry.encodedBodySize === 'number' ? entry.encodedBodySize : -1;
        const responseEnd =
          typeof entry.responseEnd === 'number' ? entry.responseEnd : 0;

        const isApiOrStreamInitiator =
          initiatorType === 'fetch' ||
          initiatorType === 'xmlhttprequest' ||
          initiatorType === 'eventsource' ||
          initiatorType === 'beacon';

        let outcome: SanitizedResourceOutcome = 'ok';

        if (responseStatus >= 500 || responseStatus === 429 || responseStatus === 408) {
          outcome = 'failed';
          failedCount += 1;
        } else if (
          isApiOrStreamInitiator &&
          responseStatus === 0 &&
          durationMs > 0 &&
          transferSize === 0 &&
          encodedBodySize === 0 &&
          Boolean(entry.Status || entry.failed || durationMs < 15)
        ) {
          outcome = 'failed';
          failedCount += 1;
        } else if (
          isApiOrStreamInitiator &&
          ((responseEnd === 0 && ageMs > options.slowResourceThresholdMs * 2) ||
            (durationMs > options.slowResourceThresholdMs * 2.5 && encodedBodySize === 0))
        ) {
          outcome = 'stalled_stream';
          stalledStreamCount += 1;
        } else if (durationMs > options.slowResourceThresholdMs) {
          outcome = 'slow';
          slowCount += 1;
        } else if (
          isApiOrStreamInitiator &&
          responseStatus === 0 &&
          transferSize === 0 &&
          encodedBodySize === 0
        ) {
          outcome = 'opaque_or_blocked';
          opaqueOrBlockedCount += 1;
        }

        if (durationMs > 0) {
          durations.push(durationMs);
        }

        samples.push({
          origin,
          initiatorType,
          durationMs,
          httpStatus: responseStatus,
          outcome,
          ageMs,
        });
      }
    }
  } catch {
    // Ignore performance resource timing errors
  }

  let latencyTrend: 'stable' | 'degrading' | 'improving' | 'insufficient_data' =
    'insufficient_data';
  let degradationRatio: number | null = null;

  if (durations.length >= 6) {
    const mid = Math.floor(durations.length / 2);
    const firstHalf = durations.slice(0, mid);
    const secondHalf = durations.slice(mid);
    const avgFirst =
      firstHalf.reduce((acc, val) => acc + val, 0) / Math.max(1, firstHalf.length);
    const avgSecond =
      secondHalf.reduce((acc, val) => acc + val, 0) / Math.max(1, secondHalf.length);

    if (avgFirst > 0) {
      degradationRatio = Number((avgSecond / avgFirst).toFixed(2));
      if (degradationRatio >= 1.75 && avgSecond >= 800) {
        latencyTrend = 'degrading';
      } else if (degradationRatio <= 0.65) {
        latencyTrend = 'improving';
      } else {
        latencyTrend = 'stable';
      }
    }
  }

  const sortedDurations = [...durations].sort((a, b) => a - b);
  const p50DurationMs = computePercentile(sortedDurations, 50);
  const p95DurationMs = computePercentile(sortedDurations, 95);

  const prioritizedSamples = [...samples]
    .sort((a, b) => {
      const weight = (o: SanitizedResourceOutcome): number => {
        if (o === 'failed') return 4;
        if (o === 'stalled_stream') return 3;
        if (o === 'slow') return 2;
        if (o === 'opaque_or_blocked') return 1;
        return 0;
      };
      const diff = weight(b.outcome) - weight(a.outcome);
      if (diff !== 0) return diff;
      return b.durationMs - a.durationMs;
    })
    .slice(0, options.maxResourceSamples);

  let status: NetworkHealthStatus = 'ok';

  if (!online) {
    status = 'critical';
    issues.push('El navegador reporta estado sin conexión a Internet (navigator.onLine = false).');
  }

  if (networkInfo.available) {
    if (networkInfo.effectiveType === 'slow-2g' || networkInfo.effectiveType === '2g') {
      if (status === 'ok') status = 'warning';
      issues.push(
        `Calidad de enlace de red muy limitada (effectiveType=${networkInfo.effectiveType}).`,
      );
    }
    if (typeof networkInfo.rttMs === 'number' && networkInfo.rttMs >= 600) {
      if (status === 'ok') status = 'warning';
      issues.push(`Latencia RTT de red elevada (${networkInfo.rttMs} ms).`);
    }
    if (typeof networkInfo.downlinkMbps === 'number' && networkInfo.downlinkMbps > 0 && networkInfo.downlinkMbps < 0.4) {
      if (status === 'ok') status = 'warning';
      issues.push(`Ancho de banda de bajada crítico (${networkInfo.downlinkMbps} Mbps).`);
    }
  }

  if (failedCount >= 3) {
    status = 'critical';
    issues.push(
      `Se detectaron ${failedCount} peticiones de red fallidas en la plataforma anfitriona.`,
    );
  } else if (failedCount > 0) {
    if (status === 'ok') status = 'warning';
    issues.push(
      `Se detectó ${failedCount} petición(es) fallida(s) reciente(s) en la plataforma web.`,
    );
  }

  if (stalledStreamCount >= 2) {
    status = 'critical';
    issues.push(
      `Se detectaron ${stalledStreamCount} flujos de streaming/SSE estancados o interrumpidos en la plataforma.`,
    );
  } else if (stalledStreamCount === 1) {
    if (status === 'ok') status = 'warning';
    issues.push('Se detectó 1 flujo de streaming estancado en la plataforma web.');
  }

  if (slowCount >= 3) {
    if (status === 'ok') status = 'warning';
    issues.push(
      `Se detectaron ${slowCount} peticiones lentas (> ${options.slowResourceThresholdMs} ms) en la plataforma.`,
    );
  }

  if (latencyTrend === 'degrading') {
    if (status === 'ok') status = 'warning';
    issues.push(
      `Degradación progresiva de latencia en la plataforma (factor ${degradationRatio}x entre ventanas recientes).`,
    );
  }

  // The standard resource timing buffer holds 250 entries and then stops recording. A full buffer with no
  // recent entry means this layer is blind, not healthy. Informational only: an idle page looks the same,
  // so it must not raise the status and push anyone to "heal" something that is not broken.
  const bufferSaturated = bufferEntryCount >= 250 && totalInspected === 0;
  if (bufferSaturated) {
    issues.push(
      `Visibilidad limitada de la plataforma: el buffer de resource timing está lleno (${bufferEntryCount} entradas) y no hay entradas recientes; la ausencia de fallos aquí no confirma que la red esté sana.`,
    );
  }

  return {
    status,
    online,
    networkInfo,
    resourceAnalysis: {
      totalInspected,
      bufferEntryCount,
      bufferSaturated,
      recentWindowMs,
      failedCount,
      slowCount,
      stalledStreamCount,
      opaqueOrBlockedCount,
      p50DurationMs,
      p95DurationMs,
      latencyTrend,
      degradationRatio,
      samples: prioritizedSamples,
    },
    issues,
  };
}

/**
 * Checks whether the Chrome Extension MV3 context is currently valid.
 */
function checkExtensionContextValidity(): {
  runtimeAvailable: boolean;
  extensionIdPresent: boolean;
  extensionContextValid: boolean;
  error: string | null;
} {
  try {
    const chromeObj = typeof chrome !== 'undefined' ? chrome : (globalThis as any).chrome;
    const runtime = chromeObj?.runtime;
    const runtimeAvailable = Boolean(runtime && typeof runtime.sendMessage === 'function');
    if (!runtimeAvailable) {
      return {
        runtimeAvailable: false,
        extensionIdPresent: false,
        extensionContextValid: false,
        error: 'chrome.runtime.sendMessage no está disponible en este contexto.',
      };
    }
    const extensionId = runtime.id;
    const extensionIdPresent = typeof extensionId === 'string' && extensionId.length > 0;
    if (!extensionIdPresent) {
      return {
        runtimeAvailable: true,
        extensionIdPresent: false,
        extensionContextValid: false,
        error: 'Contexto de la extensión invalidado (chrome.runtime.id ausente tras recarga o actualización).',
      };
    }
    return {
      runtimeAvailable: true,
      extensionIdPresent: true,
      extensionContextValid: true,
      error: null,
    };
  } catch (err) {
    return {
      runtimeAvailable: false,
      extensionIdPresent: false,
      extensionContextValid: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Extracts MCP connection status from a Background Service Worker response.
 * Handles both `{ data: { isConnected } }` (from `mcp:heartbeat` / `mcp:get-connection-status`)
 * and direct `{ isConnected }` or `{ status }` envelopes.
 */
function extractBackgroundMcpConnected(resp: any): boolean | null {
  if (!resp || typeof resp !== 'object') return null;
  const payload = resp.data && typeof resp.data === 'object' ? resp.data : resp.payload && typeof resp.payload === 'object' ? resp.payload : resp;
  if (typeof payload.isConnected === 'boolean') return payload.isConnected;
  if (typeof payload.mcpConnected === 'boolean') return payload.mcpConnected;
  if (typeof payload.connected === 'boolean') return payload.connected;
  if (payload.status === 'connected') return true;
  if (payload.status === 'disconnected') return false;
  return null;
}

/**
 * Builds the Layer 2 report from a ping measurement and context validity state.
 */
function buildServiceWorkerLayerReport(
  validity: ReturnType<typeof checkExtensionContextValidity>,
  pingResult: {
    pingAttempted: boolean;
    pingSucceeded: boolean;
    pingMs: number | null;
    backgroundMcpConnected: boolean | null;
    lastError: string | null;
    /** True when a real ping is in flight and no fresh measurement exists yet (never a fabricated success). */
    pending?: boolean;
  },
  slowWakeThresholdMs: number,
): ServiceWorkerBridgeLayerReport {
  const issues: string[] = [];

  if (!validity.runtimeAvailable) {
    issues.push(validity.error || 'chrome.runtime.sendMessage no está disponible.');
    return {
      status: 'critical',
      extensionContextValid: false,
      runtimeAvailable: false,
      extensionIdPresent: false,
      pingAttempted: false,
      pingSucceeded: false,
      pingMs: null,
      wakeState: 'unavailable',
      backgroundMcpConnected: null,
      lastError: validity.error,
      issues,
    };
  }

  if (!validity.extensionContextValid) {
    issues.push(
      validity.error ||
        'Contexto de la extensión invalidado (chrome.runtime.id ausente). Recargue la pestaña.',
    );
    return {
      status: 'critical',
      extensionContextValid: false,
      runtimeAvailable: true,
      extensionIdPresent: false,
      pingAttempted: false,
      pingSucceeded: false,
      pingMs: null,
      wakeState: 'context_invalidated',
      backgroundMcpConnected: null,
      lastError: validity.error,
      issues,
    };
  }

  const { pingAttempted, pingSucceeded, pingMs, backgroundMcpConnected, lastError, pending } = pingResult;

  if (pending === true && !pingSucceeded && !lastError) {
    issues.push(
      'Medición del Service Worker MV3 aún pendiente: hay un ping real en curso y no existe una medición reciente. No se asume ni éxito ni fallo.',
    );
    return {
      status: 'ok',
      extensionContextValid: true,
      runtimeAvailable: true,
      extensionIdPresent: true,
      pingAttempted: true,
      pingSucceeded: false,
      pingMs: null,
      wakeState: 'pending_measurement',
      backgroundMcpConnected: null,
      lastError: null,
      issues,
    };
  }

  if ( (lastError && /context invalidated|extension context/i.test(lastError))) {
    issues.push(
      'El contexto de la extensión MV3 fue invalidado al intentar comunicar con el Service Worker.',
    );
    return {
      status: 'critical',
      extensionContextValid: false,
      runtimeAvailable: true,
      extensionIdPresent: true,
      pingAttempted,
      pingSucceeded: false,
      pingMs,
      wakeState: 'context_invalidated',
      backgroundMcpConnected: null,
      lastError,
      issues,
    };
  }

  if (!pingSucceeded) {
    issues.push(
      `El Service Worker MV3 no respondió al ping de diagnóstico (${lastError || 'estado zombie o suspendido'}).`,
    );
    return {
      status: 'critical',
      extensionContextValid: true,
      runtimeAvailable: true,
      extensionIdPresent: true,
      pingAttempted,
      pingSucceeded: false,
      pingMs,
      wakeState: 'zombie_unresponsive',
      backgroundMcpConnected: null,
      lastError,
      issues,
    };
  }

  let status: NetworkHealthStatus = 'ok';
  let wakeState: ServiceWorkerBridgeLayerReport['wakeState'] = 'active_fast';

  if (typeof pingMs === 'number' && pingMs > slowWakeThresholdMs) {
    status = 'warning';
    wakeState = 'cold_start_slow';
    issues.push(
      `El Service Worker MV3 despertó con alta latencia (${pingMs} ms > ${slowWakeThresholdMs} ms, posible cold-start tras suspensión).`,
    );
  }

  return {
    status,
    extensionContextValid: true,
    runtimeAvailable: true,
    extensionIdPresent: true,
    pingAttempted,
    pingSucceeded: true,
    pingMs,
    wakeState,
    backgroundMcpConnected,
    lastError: null,
    issues,
  };
}

/**
 * Layer 2 (Async): Measures real round-trip latency (`pingMs`) between Content Script
 * and Background Service Worker MV3 using the real `mcp:heartbeat` message handled
 * by `background/index.ts`.
 */
async function inspectServiceWorkerBridgeLayerAsync(
  options: Required<Pick<RunBridgeNetworkDiagnosticsOptions, 'pingTimeoutMs' | 'slowWakeThresholdMs'>>,
): Promise<ServiceWorkerBridgeLayerReport> {
  const validity = checkExtensionContextValidity();
  if (!validity.runtimeAvailable || !validity.extensionContextValid) {
    return buildServiceWorkerLayerReport(
      validity,
      {
        pingAttempted: false,
        pingSucceeded: false,
        pingMs: null,
        backgroundMcpConnected: null,
        lastError: validity.error,
      },
      options.slowWakeThresholdMs,
    );
  }

  const chromeObj = typeof chrome !== 'undefined' ? chrome : (globalThis as any).chrome;
  const runtime = chromeObj.runtime;
  const startPerf = safePerfNow();
  let pingMs: number | null = null;
  let pingSucceeded = false;
  let lastError: string | null = null;
  let backgroundMcpConnected: boolean | null = null;

  try {
    const response = await new Promise<any>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(new Error(`Timeout tras ${options.pingTimeoutMs} ms esperando al Service Worker MV3`));
      }, options.pingTimeoutMs);

      const finishResolve = (val: any) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(val);
      };

      const finishReject = (err: unknown) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      };

      try {
        const maybePromise = runtime.sendMessage(
          {
            type: 'mcp:heartbeat',
            origin: 'content',
            timestamp: Date.now(),
            payload: {
              timestamp: Date.now(),
              diagnostic: true,
            },
          },
          (callbackResponse: any) => {
            const runtimeLastError = runtime?.lastError;
            if (runtimeLastError) {
              const msg =
                typeof runtimeLastError.message === 'string'
                  ? runtimeLastError.message
                  : String(runtimeLastError);
              if (/receiving end does not exist|message port closed/i.test(msg)) {
                finishReject(new Error(msg));
                return;
              }
              if (/context invalidated/i.test(msg)) {
                finishReject(new Error(msg));
                return;
              }
              finishResolve({ ackWithRuntimeWarning: msg });
              return;
            }
            finishResolve(callbackResponse ?? { ok: true });
          },
        );

        if (maybePromise && typeof maybePromise.then === 'function') {
          maybePromise.then(finishResolve).catch(finishReject);
        }
      } catch (syncErr) {
        finishReject(syncErr);
      }
    });

    pingMs = Math.max(0, Math.round(safePerfNow() - startPerf));
    pingSucceeded = true;
    backgroundMcpConnected = extractBackgroundMcpConnected(response);
  } catch (err) {
    pingMs = Math.max(0, Math.round(safePerfNow() - startPerf));
    pingSucceeded = false;
    lastError = err instanceof Error ? err.message : String(err);
  }

  cachedSwPing = {
    timestamp: Date.now(),
    pingAttempted: true,
    pingSucceeded,
    pingMs,
    backgroundMcpConnected,
    lastError,
  };

  return buildServiceWorkerLayerReport(
    validity,
    {
      pingAttempted: true,
      pingSucceeded,
      pingMs,
      backgroundMcpConnected,
      lastError,
    },
    options.slowWakeThresholdMs,
  );
}

/**
 * Layer 2 (Synchronous-capable): Attempts an immediate `chrome.runtime.sendMessage`
 * probe. If the runtime callback resolves synchronously (as in unit tests or in-process mocks),
 * uses that exact measurement immediately. If it is pending asynchronously (as in real Chrome IPC),
 * uses the freshest cached ping state (if < 30s old) while updating the cache in the background.
 */
function inspectServiceWorkerBridgeLayerSync(
  options: Required<Pick<RunBridgeNetworkDiagnosticsOptions, 'pingTimeoutMs' | 'slowWakeThresholdMs'>>,
): ServiceWorkerBridgeLayerReport {
  const validity = checkExtensionContextValidity();
  if (!validity.runtimeAvailable || !validity.extensionContextValid) {
    return buildServiceWorkerLayerReport(
      validity,
      {
        pingAttempted: false,
        pingSucceeded: false,
        pingMs: null,
        backgroundMcpConnected: null,
        lastError: validity.error,
      },
      options.slowWakeThresholdMs,
    );
  }

  // A ping whose callback never arrived: declare it failed without any timer, so a hung Service Worker
  // shows up as a zombie instead of staying "pending" forever.
  const gateNow = Date.now();
  if (pingInFlight && pingInFlightSince > 0 && gateNow - pingInFlightSince > options.pingTimeoutMs) {
    pingInFlight = false;
    cachedSwPing = {
      timestamp: gateNow,
      pingAttempted: true,
      pingSucceeded: false,
      pingMs: options.pingTimeoutMs,
      backgroundMcpConnected: null,
      lastError: `Timeout tras ${options.pingTimeoutMs} ms esperando al Service Worker MV3`,
    };
  }

  // Every message to an MV3 Service Worker counts as activity and can keep it awake, so do not send a new
  // one while one is in flight or while the last measurement is recent: report what we already know.
  if (pingInFlight || (cachedSwPing && gateNow - cachedSwPing.timestamp < SYNC_PING_MIN_INTERVAL_MS)) {
    if (cachedSwPing && gateNow - cachedSwPing.timestamp < 30_000) {
      return buildServiceWorkerLayerReport(
        validity,
        {
          pingAttempted: cachedSwPing.pingAttempted,
          pingSucceeded: cachedSwPing.pingSucceeded,
          pingMs: cachedSwPing.pingMs,
          backgroundMcpConnected: cachedSwPing.backgroundMcpConnected,
          lastError: cachedSwPing.lastError,
        },
        options.slowWakeThresholdMs,
      );
    }
    return buildServiceWorkerLayerReport(
      validity,
      {
        pingAttempted: true,
        pingSucceeded: false,
        pingMs: null,
        backgroundMcpConnected: null,
        lastError: null,
        pending: true,
      },
      options.slowWakeThresholdMs,
    );
  }

  const chromeObj = typeof chrome !== 'undefined' ? chrome : (globalThis as any).chrome;
  const runtime = chromeObj.runtime;
  const startPerf = safePerfNow();

  let syncResolved = false;
  let syncSucceeded = false;
  let syncPingMs: number | null = null;
  let syncBgConnected: boolean | null = null;
  let syncError: string | null = null;

  // Mark the ping as in flight before sending: a synchronous callback releases it immediately, an async one
  // releases it when the reply arrives, and the no-reply check at the top declares it failed if it never does.
  pingInFlight = true;
  pingInFlightSince = Date.now();

  try {
    const maybePromise = runtime.sendMessage(
      {
        type: 'mcp:heartbeat',
        origin: 'content',
        timestamp: Date.now(),
        payload: {
          timestamp: Date.now(),
          diagnostic: true,
        },
      },
      (callbackResponse: any) => {
        const elapsed = Math.max(0, Math.round(safePerfNow() - startPerf));
        const runtimeLastError = runtime?.lastError;
        if (runtimeLastError) {
          const msg =
            typeof runtimeLastError.message === 'string'
              ? runtimeLastError.message
              : String(runtimeLastError);
          syncResolved = true;
          if (/receiving end does not exist|message port closed|context invalidated/i.test(msg)) {
            syncSucceeded = false;
            syncPingMs = elapsed;
            syncError = msg;
          } else {
            syncSucceeded = true;
            syncPingMs = elapsed;
          }
        } else {
          syncResolved = true;
          syncSucceeded = true;
          syncPingMs = elapsed;
          syncBgConnected = extractBackgroundMcpConnected(callbackResponse);
        }
        // The reply arrived (possibly after the no-reply timeout already declared a failure): release the
        // in-flight mark and let the real measurement replace any provisional failure.
        pingInFlight = false;
        cachedSwPing = {
          timestamp: Date.now(),
          pingAttempted: true,
          pingSucceeded: syncSucceeded,
          pingMs: syncPingMs,
          backgroundMcpConnected: syncBgConnected,
          lastError: syncError,
        };
      },
    );

    if (!syncResolved && maybePromise && typeof maybePromise.then === 'function') {
      // Already marked in flight before sending; the promise handlers below release it.
      const timeoutTimer = setTimeout(() => {
        pingInFlight = false;
        cachedSwPing = {
          timestamp: Date.now(),
          pingAttempted: true,
          pingSucceeded: false,
          pingMs: options.pingTimeoutMs,
          backgroundMcpConnected: null,
          lastError: `Timeout tras ${options.pingTimeoutMs} ms esperando al Service Worker MV3`,
        };
      }, options.pingTimeoutMs);

      maybePromise
        .then((resp: any) => {
          clearTimeout(timeoutTimer);
          pingInFlight = false;
          cachedSwPing = {
            timestamp: Date.now(),
            pingAttempted: true,
            pingSucceeded: true,
            pingMs: Math.max(0, Math.round(safePerfNow() - startPerf)),
            backgroundMcpConnected: extractBackgroundMcpConnected(resp),
            lastError: null,
          };
        })
        .catch((err: unknown) => {
          clearTimeout(timeoutTimer);
          pingInFlight = false;
          cachedSwPing = {
            timestamp: Date.now(),
            pingAttempted: true,
            pingSucceeded: false,
            pingMs: Math.max(0, Math.round(safePerfNow() - startPerf)),
            backgroundMcpConnected: null,
            lastError: err instanceof Error ? err.message : String(err),
          };
        });
    }
  } catch (syncErr) {
    // sendMessage threw: nothing is in flight any more, otherwise no further ping would ever be sent.
    pingInFlight = false;
    syncResolved = true;
    syncSucceeded = false;
    syncPingMs = Math.max(0, Math.round(safePerfNow() - startPerf));
    syncError = syncErr instanceof Error ? syncErr.message : String(syncErr);
    cachedSwPing = {
      timestamp: Date.now(),
      pingAttempted: true,
      pingSucceeded: false,
      pingMs: syncPingMs,
      backgroundMcpConnected: null,
      lastError: syncError,
    };
  }

  if (syncResolved) {
    return buildServiceWorkerLayerReport(
      validity,
      {
        pingAttempted: true,
        pingSucceeded: syncSucceeded,
        pingMs: syncPingMs,
        backgroundMcpConnected: syncBgConnected,
        lastError: syncError,
      },
      options.slowWakeThresholdMs,
    );
  }

  if (cachedSwPing && Date.now() - cachedSwPing.timestamp < 30_000) {
    return buildServiceWorkerLayerReport(
      validity,
      {
        pingAttempted: cachedSwPing.pingAttempted,
        pingSucceeded: cachedSwPing.pingSucceeded,
        pingMs: cachedSwPing.pingMs,
        backgroundMcpConnected: cachedSwPing.backgroundMcpConnected,
        lastError: cachedSwPing.lastError,
      },
      options.slowWakeThresholdMs,
    );
  }

  return buildServiceWorkerLayerReport(
    validity,
    {
      pingAttempted: true,
      pingSucceeded: false,
      pingMs: null,
      backgroundMcpConnected: null,
      lastError: null,
      pending: true,
    },
    options.slowWakeThresholdMs,
  );
}

function normalizeMcpState(
  raw: unknown,
): 'connected' | 'disconnected' | 'reconnecting' | 'error' | null {
  if (typeof raw === 'boolean') {
    return raw ? 'connected' : 'disconnected';
  }
  if (typeof raw === 'string') {
    const lower = raw.trim().toLowerCase();
    if (lower === 'connected' || lower === 'online' || lower === 'ready' || lower === 'ok') {
      return 'connected';
    }
    if (lower === 'reconnecting' || lower === 'connecting' || lower === 'retry') {
      return 'reconnecting';
    }
    if (lower === 'error' || lower === 'failed') {
      return 'error';
    }
    if (lower === 'disconnected' || lower === 'offline' || lower === 'closed') {
      return 'disconnected';
    }
  }
  if (raw && typeof raw === 'object') {
    const obj = raw as Record<string, unknown>;
    if (typeof obj.status === 'string') return normalizeMcpState(obj.status);
    if (typeof obj.state === 'string') return normalizeMcpState(obj.state);
    if (typeof obj.isConnected === 'boolean') return obj.isConnected ? 'connected' : 'disconnected';
    if (typeof obj.connected === 'boolean') return obj.connected ? 'connected' : 'disconnected';
  }
  return null;
}

/**
 * Layer 3: Inspects `mcp:connection-state` from localStorage, runtime globals,
 * and Background SW state to compute jitter/flapping and detect split-brain divergence.
 */
function inspectMcpTransportLayer(
  swReport: ServiceWorkerBridgeLayerReport,
  options: Required<Pick<RunBridgeNetworkDiagnosticsOptions, 'flappingWindowMs' | 'flappingThreshold' | 'now'>>,
): McpTransportLayerReport {
  const issues: string[] = [];
  const now = options.now;

  let rawStored: Record<string, unknown> | null = null;
  let localStorageState: 'connected' | 'disconnected' | 'reconnecting' | 'error' | null = null;
  let serverUri: string | null = null;
  let lastConnectedAt: number | null = null;
  let lastDisconnectReason: string | null = null;
  const transitions: McpConnectionEventRecord[] = [...inMemoryTransitions];

  try {
    if (typeof localStorage !== 'undefined' && typeof localStorage.getItem === 'function') {
      const rawJson = localStorage.getItem(MCP_CONNECTION_STORAGE_KEY);
      if (rawJson) {
        const parsed = JSON.parse(rawJson);
        if (parsed && typeof parsed === 'object') {
          rawStored = parsed as Record<string, unknown>;
          localStorageState = normalizeMcpState(parsed);
          if (typeof parsed.serverUri === 'string') serverUri = parsed.serverUri;
          else if (typeof parsed.uri === 'string') serverUri = parsed.uri;
          if (typeof parsed.lastConnectedAt === 'number') lastConnectedAt = parsed.lastConnectedAt;
          if (typeof parsed.lastError === 'string') lastDisconnectReason = parsed.lastError;
          else if (typeof parsed.error === 'string') lastDisconnectReason = parsed.error;
          else if (typeof parsed.disconnectReason === 'string') {
            lastDisconnectReason = parsed.disconnectReason;
          }

          const rawHistory =
            Array.isArray(parsed.history)
              ? parsed.history
              : Array.isArray(parsed.reconnectHistory)
                ? parsed.reconnectHistory
                : Array.isArray(parsed.transitions)
                  ? parsed.transitions
                  : [];

          for (const item of rawHistory) {
            if (typeof item === 'number' && Number.isFinite(item)) {
              transitions.push({ timestamp: item, state: 'reconnecting' });
            } else if (item && typeof item === 'object') {
              const ts =
                typeof (item as any).timestamp === 'number'
                  ? (item as any).timestamp
                  : typeof (item as any).at === 'number'
                    ? (item as any).at
                    : null;
              const st = normalizeMcpState(item) || (item as any).state || 'reconnecting';
              if (ts !== null && Number.isFinite(ts)) {
                transitions.push({
                  timestamp: ts,
                  state: st,
                  reason: typeof (item as any).reason === 'string' ? (item as any).reason : undefined,
                });
              }
            }
          }
        }
      }
    }
  } catch {
    // Ignore localStorage parse errors
  }

  let runtimeGlobalState: 'connected' | 'disconnected' | 'reconnecting' | 'error' | null = null;
  try {
    if (typeof window !== 'undefined') {
      const winAny = window as any;
      runtimeGlobalState =
        normalizeMcpState(winAny.__mcpConnectionStatus) ??
        normalizeMcpState(winAny.__openmcpConnectionState);
    }
  } catch {
    // Ignore window access errors
  }

  // Real content-script client state: window.mcpClient.getConnectionStatus() returns
  // useConnectionStore.getState().status synchronously (verified in core/mcp-client.ts).
  let clientStoreState: 'connected' | 'disconnected' | 'reconnecting' | 'error' | null = null;
  try {
    if (typeof window !== 'undefined') {
      const client = (window as any).mcpClient;
      if (client && typeof client.getConnectionStatus === 'function') {
        const rawClientStatus = client.getConnectionStatus();
        if (rawClientStatus && typeof (rawClientStatus as any).then !== 'function') {
          clientStoreState = normalizeMcpState(rawClientStatus);
        }
      }
    }
  } catch {
    // Ignore client access errors
  }

  const backgroundReportedState:
    | 'connected'
    | 'disconnected'
    | 'reconnecting'
    | 'error'
    | null =
    typeof swReport.backgroundMcpConnected === 'boolean'
      ? swReport.backgroundMcpConnected
        ? 'connected'
        : 'disconnected'
      : null;

  // Deduplicate transitions by (timestamp, state)
  const uniqueTransitionsMap = new Map<string, McpConnectionEventRecord>();
  for (const t of transitions) {
    if (typeof t.timestamp === 'number' && Number.isFinite(t.timestamp)) {
      uniqueTransitionsMap.set(`${t.timestamp}:${t.state}`, t);
    }
  }
  const sortedTransitions = Array.from(uniqueTransitionsMap.values()).sort(
    (a, b) => a.timestamp - b.timestamp,
  );

  const windowStart = now - options.flappingWindowMs;
  const recentTransitions = sortedTransitions.filter(
    (t) => t.timestamp >= windowStart && t.timestamp <= now + 5000,
  );

  let recentReconnectEvents = recentTransitions.filter(
    (t) => t.state === 'reconnecting' || t.state === 'disconnected' || t.state === 'error',
  ).length;

  if (
    rawStored &&
    typeof rawStored.reconnectCountLast60s === 'number' &&
    Number.isFinite(rawStored.reconnectCountLast60s)
  ) {
    recentReconnectEvents = Math.max(recentReconnectEvents, rawStored.reconnectCountLast60s);
  }

  let meanIntervalBetweenDropsMs: number | null = null;
  if (recentTransitions.length >= 2) {
    const intervals: number[] = [];
    for (let i = 1; i < recentTransitions.length; i++) {
      intervals.push(Math.max(0, recentTransitions[i].timestamp - recentTransitions[i - 1].timestamp));
    }
    meanIntervalBetweenDropsMs = Math.round(
      intervals.reduce((a, b) => a + b, 0) / intervals.length,
    );
  }

  const flappingDetected = recentReconnectEvents >= options.flappingThreshold;
  const jitterScore = Math.min(
    100,
    Math.round(
      (recentReconnectEvents / Math.max(1, options.flappingThreshold)) * 50 +
        (meanIntervalBetweenDropsMs !== null && meanIntervalBetweenDropsMs < 15_000 ? 35 : 0) +
        (recentTransitions.length >= options.flappingThreshold * 2 ? 15 : 0),
    ),
  );

  // Split-Brain detection: compare localStorage, runtime global, and background SW
  const activeStates = [
    localStorageState ? { source: 'localStorage', state: localStorageState } : null,
    runtimeGlobalState ? { source: 'windowGlobal', state: runtimeGlobalState } : null,
    clientStoreState ? { source: 'mcpClientStore', state: clientStoreState } : null,
    backgroundReportedState ? { source: 'backgroundSW', state: backgroundReportedState } : null,
  ].filter((x): x is { source: string; state: 'connected' | 'disconnected' | 'reconnecting' | 'error' } => x !== null);

  let splitBrainDetected = false;
  let splitBrainDetails: string | null = null;

  if (activeStates.length >= 2) {
    const hasConnected = activeStates.some((s) => s.state === 'connected');
    const hasDisconnected = activeStates.some(
      (s) => s.state === 'disconnected' || s.state === 'error',
    );
    if (hasConnected && hasDisconnected) {
      splitBrainDetected = true;
      const summaryPairs = activeStates.map((s) => `${s.source}=${s.state}`).join(', ');
      splitBrainDetails = `Divergencia de estado MCP entre capas (${summaryPairs}).`;
    }
  }

  const currentState:
    | 'connected'
    | 'disconnected'
    | 'reconnecting'
    | 'error'
    | 'unknown' =
    backgroundReportedState ??
    clientStoreState ??
    runtimeGlobalState ??
    localStorageState ??
    (swReport.pingSucceeded ? 'connected' : 'unknown');

  let status: NetworkHealthStatus = 'ok';

  if (currentState === 'disconnected' || currentState === 'error') {
    status = 'critical';
    issues.push(
      `Transporte MCP desconectado${lastDisconnectReason ? `: ${lastDisconnectReason}` : '.'}`,
    );
  } else if (currentState === 'reconnecting') {
    status = 'warning';
    issues.push('El cliente MCP se encuentra actualmente en proceso de reconexión.');
  }

  if (flappingDetected) {
    if (recentReconnectEvents >= options.flappingThreshold + 2) {
      status = 'critical';
    } else if (status === 'ok') {
      status = 'warning';
    }
    issues.push(
      `Inestabilidad de transporte MCP (flapping/jitter): ${recentReconnectEvents} reconexiones/caídas en los últimos ${Math.round(options.flappingWindowMs / 1000)}s (jitter=${jitterScore}/100).`,
    );
  }

  if (splitBrainDetected && splitBrainDetails) {
    if (status === 'ok') status = 'warning';
    issues.push(splitBrainDetails);
  }

  return {
    status,
    currentState,
    serverUri,
    lastConnectedAt,
    lastDisconnectReason,
    reconnectionsLast60s: recentReconnectEvents,
    transitionsLast60s: recentTransitions.length,
    flappingDetected,
    jitterScore,
    meanIntervalBetweenDropsMs,
    splitBrainDetected,
    splitBrainDetails,
    stateSources: {
      localStorageState,
      runtimeGlobalState,
      backgroundReportedState,
    },
    issues,
  };
}

/**
 * Synthesizes root cause across all 3 layers with confidence scoring.
 */
function inferRootCause(
  internet: InternetPlatformLayerReport,
  swBridge: ServiceWorkerBridgeLayerReport,
  mcp: McpTransportLayerReport,
): RootCauseInference {
  if (!internet.online) {
    return {
      layer: 'internet_platform',
      code: 'internet_offline',
      confidence: 0.98,
      summary: 'El dispositivo o navegador perdió la conexión a Internet (navigator.onLine = false).',
      evidence: internet.issues,
    };
  }

  if (swBridge.wakeState === 'context_invalidated' || !swBridge.extensionContextValid) {
    return {
      layer: 'extension_mv3_bridge',
      code: 'extension_context_invalidated',
      confidence: 0.97,
      summary:
        'El contexto de la extensión Chrome MV3 fue invalidado (extensión recargada o actualizada sin refrescar la pestaña).',
      evidence: swBridge.issues,
    };
  }

  if (
    swBridge.wakeState === 'zombie_unresponsive' ||
    (!swBridge.pingSucceeded && swBridge.wakeState !== 'pending_measurement')
  ) {
    return {
      layer: 'extension_mv3_bridge',
      code: 'service_worker_zombie',
      confidence: 0.93,
      summary:
        'El Service Worker MV3 en segundo plano no responde a los mensajes del Content Script (estado suspendido o zombie).',
      evidence: swBridge.issues,
    };
  }

  if (mcp.currentState === 'disconnected' || mcp.currentState === 'error') {
    return {
      layer: 'mcp_transport',
      code: 'mcp_server_disconnected',
      confidence: 0.91,
      summary:
        'El canal con el Service Worker está activo, pero la sesión con el servidor MCP local está desconectada.',
      evidence: mcp.issues,
    };
  }

  if (mcp.flappingDetected) {
    return {
      layer: 'mcp_transport',
      code: 'mcp_connection_flapping',
      confidence: 0.89,
      summary: `Inestabilidad severa (flapping/jitter) en la conexión MCP con ${mcp.reconnectionsLast60s} reconexiones en 60s.`,
      evidence: mcp.issues,
    };
  }

  if (internet.resourceAnalysis.stalledStreamCount > 0) {
    return {
      layer: 'internet_platform',
      code: 'platform_streaming_stalled',
      confidence: 0.86,
      summary:
        'Las conexiones de streaming de la plataforma IA están estancadas o bloqueadas mientras el puente local sigue operativo.',
      evidence: internet.issues,
    };
  }

  if (internet.resourceAnalysis.failedCount > 0) {
    return {
      layer: 'internet_platform',
      code: 'platform_requests_failing',
      confidence: 0.84,
      summary:
        'Se registran fallos en las peticiones HTTP de la plataforma anfitriona mientras la extensión opera con normalidad.',
      evidence: internet.issues,
    };
  }

  if (mcp.splitBrainDetected) {
    return {
      layer: 'cross_layer',
      code: 'split_brain_desync',
      confidence: 0.85,
      summary:
        'Desincronización de estado (split-brain) entre el almacenamiento local de la pestaña y el estado real del Service Worker.',
      evidence: mcp.issues,
    };
  }

  if (swBridge.wakeState === 'cold_start_slow') {
    return {
      layer: 'extension_mv3_bridge',
      code: 'service_worker_cold_start_slow',
      confidence: 0.82,
      summary: `El Service Worker MV3 responde con latencia elevada (${swBridge.pingMs} ms), indicando despertar en frío.`,
      evidence: swBridge.issues,
    };
  }

  if (internet.resourceAnalysis.latencyTrend === 'degrading' || internet.resourceAnalysis.slowCount >= 3) {
    return {
      layer: 'internet_platform',
      code: 'platform_latency_degrading',
      confidence: 0.78,
      summary: 'La latencia de red hacia la plataforma web muestra degradación progresiva.',
      evidence: internet.issues,
    };
  }

  if (internet.status !== 'ok') {
    return {
      layer: 'internet_platform',
      code: 'network_link_degraded',
      confidence: 0.75,
      summary: 'La calidad del enlace de Internet reporta parámetros degradados.',
      evidence: internet.issues,
    };
  }

  return {
    layer: 'none',
    code: 'healthy',
    confidence: 0.99,
    summary:
      'Conectividad de Internet, canal MV3 del Service Worker y transporte MCP operando de forma saludable.',
    evidence: [],
  };
}

function buildSpanishSummary(
  overallStatus: NetworkHealthStatus,
  rootCause: RootCauseInference,
  internet: InternetPlatformLayerReport,
  swBridge: ServiceWorkerBridgeLayerReport,
  mcp: McpTransportLayerReport,
): string {
  const statusLabel =
    overallStatus === 'ok'
      ? 'SALUDABLE'
      : overallStatus === 'warning'
        ? 'ADVERTENCIA'
        : 'CRÍTICO';

  const swPart = !swBridge.extensionContextValid
    ? 'Contexto MV3 invalidado'
    : swBridge.wakeState === 'pending_measurement'
    ? 'SW ping pendiente (sin medir)'
    : swBridge.pingSucceeded
      ? `SW ping ${swBridge.pingMs ?? 0} ms`
      : 'SW sin respuesta';

  const mcpPart =
    mcp.currentState === 'connected'
      ? mcp.flappingDetected
        ? `MCP inestable (${mcp.reconnectionsLast60s} reconexiones/60s)`
        : 'MCP conectado'
      : `MCP ${mcp.currentState}`;

  const netPart = !internet.online
    ? 'Sin Internet'
    : internet.resourceAnalysis.failedCount > 0 || internet.resourceAnalysis.stalledStreamCount > 0
      ? `Red con ${internet.resourceAnalysis.failedCount} fallos y ${internet.resourceAnalysis.stalledStreamCount} streams estancados`
      : `Internet online${internet.networkInfo.effectiveType ? ` (${internet.networkInfo.effectiveType})` : ''}`;

  return `[Estado de Red: ${statusLabel}] ${rootCause.summary} (${netPart} | ${swPart} | ${mcpPart}).`;
}

function buildRecommendations(
  rootCause: RootCauseInference,
  internet: InternetPlatformLayerReport,
  swBridge: ServiceWorkerBridgeLayerReport,
  mcp: McpTransportLayerReport,
): string[] {
  const recs: string[] = [];

  switch (rootCause.code) {
    case 'internet_offline':
      recs.push('Verifique la conexión Wi-Fi/Ethernet del equipo y la salida a Internet.');
      break;
    case 'extension_context_invalidated':
      recs.push(
        'Recargue la pestaña del navegador (F5) para re-vincular el Content Script con la nueva instancia de la extensión.',
      );
      break;
    case 'service_worker_zombie':
      recs.push(
        'Ejecute window.__openmcpNetworkDiagnostics.heal() para despertar el Service Worker MV3 o recargue la extensión.',
      );
      break;
    case 'mcp_server_disconnected':
      recs.push(
        'Verifique que el servidor MCP local esté activo en 127.0.0.1:3006 y ejecute heal() para forzar la reconexión.',
      );
      break;
    case 'mcp_connection_flapping':
      recs.push(
        'Se detectó flapping en la sesión MCP; verifique que no existan dos procesos disputando el puerto MCP o reinicie el transporte.',
      );
      break;
    case 'split_brain_desync':
      recs.push(
        'Ejecute window.__openmcpNetworkDiagnostics.heal() para resincronizar el estado entre localStorage y el Service Worker.',
      );
      break;
    case 'platform_streaming_stalled':
    case 'platform_requests_failing':
      recs.push(
        'El servidor MCP y la extensión funcionan correctamente; el fallo proviene de la plataforma IA o de un proxy/firewall de red.',
      );
      break;
    default:
      break;
  }

  if (swBridge.wakeState === 'cold_start_slow') {
    recs.push(
      'El Service Worker mostró latencia de arranque en frío; mantener actividad periódica evita suspensiones agresivas en MV3.',
    );
  }

  if (internet.resourceAnalysis.latencyTrend === 'degrading') {
    recs.push(
      'La latencia de la plataforma web se está degradando progresivamente; considere refrescar la conversación si el stream se congela.',
    );
  }

  if (mcp.splitBrainDetected && rootCause.code !== 'split_brain_desync') {
    recs.push(
      'Sincronice el estado local de conexión MCP ejecutando window.__openmcpNetworkDiagnostics.heal().',
    );
  }

  if (recs.length === 0) {
    recs.push('No se requieren acciones correctivas; todas las capas de transporte están operativas.');
  }

  return recs;
}

function buildTemporalCorrelation(
  now: number,
  internet: InternetPlatformLayerReport,
  swBridge: ServiceWorkerBridgeLayerReport,
  mcp: McpTransportLayerReport,
): TemporalCorrelationEntry[] {
  const timeline: TemporalCorrelationEntry[] = [];

  for (const sample of internet.resourceAnalysis.samples) {
    if (sample.outcome !== 'ok') {
      const eventTs = Math.max(0, now - sample.ageMs);
      timeline.push({
        timestamp: eventTs,
        relativeMs: -sample.ageMs,
        layer: 'internet_platform',
        event: `Recurso ${sample.initiatorType} en ${sample.origin} -> ${sample.outcome} (${sample.durationMs} ms, HTTP ${sample.httpStatus})`,
      });
    }
  }

  for (const t of inMemoryTransitions.slice(-10)) {
    timeline.push({
      timestamp: t.timestamp,
      relativeMs: t.timestamp - now,
      layer: 'mcp_transport',
      event: `Transición MCP -> ${t.state}${t.reason ? ` (${t.reason})` : ''}`,
    });
  }

  if (!swBridge.pingSucceeded || swBridge.wakeState !== 'active_fast') {
    timeline.push({
      timestamp: now,
      relativeMs: 0,
      layer: 'extension_mv3_bridge',
      event: `Estado Service Worker MV3: ${swBridge.wakeState} (pingMs=${swBridge.pingMs ?? (swBridge.wakeState === 'pending_measurement' ? 'sin medir' : 'timeout')})`,
    });
  }

  return timeline.sort((a, b) => a.timestamp - b.timestamp).slice(-15);
}

function MaxSeverity(
  a: NetworkHealthStatus,
  b: NetworkHealthStatus,
  c: NetworkHealthStatus,
): NetworkHealthStatus {
  const rank: Record<NetworkHealthStatus, number> = {
    ok: 0,
    warning: 1,
    critical: 2,
  };
  const max = Math.max(rank[a], rank[b], rank[c]);
  if (max === 2) return 'critical';
  if (max === 1) return 'warning';
  return 'ok';
}

function assembleReport(
  startedPerf: number,
  now: number,
  internetPlatform: InternetPlatformLayerReport,
  serviceWorkerBridge: ServiceWorkerBridgeLayerReport,
  mcpTransport: McpTransportLayerReport,
): BridgeNetworkDiagnosticsReport {
  const overallStatus = MaxSeverity(
    internetPlatform.status,
    serviceWorkerBridge.status,
    mcpTransport.status,
  );

  const rootCauseAnalysis = inferRootCause(internetPlatform, serviceWorkerBridge, mcpTransport);
  const summary = buildSpanishSummary(
    overallStatus,
    rootCauseAnalysis,
    internetPlatform,
    serviceWorkerBridge,
    mcpTransport,
  );
  const recommendations = buildRecommendations(
    rootCauseAnalysis,
    internetPlatform,
    serviceWorkerBridge,
    mcpTransport,
  );
  const temporalCorrelation = buildTemporalCorrelation(
    now,
    internetPlatform,
    serviceWorkerBridge,
    mcpTransport,
  );

  const report: BridgeNetworkDiagnosticsReport = {
    timestamp: now,
    status: overallStatus,
    summary,
    rootCause: `${rootCauseAnalysis.code}: ${rootCauseAnalysis.summary}`,
    rootCauseAnalysis,
    layers: {
      internetPlatform,
      serviceWorkerBridge,
      mcpTransport,
    },
    temporalCorrelation,
    recommendations,
    durationMs: Math.max(0, Math.round(safePerfNow() - startedPerf)),
  };

  lastReport = report;
  diagnosticHistory.push(report);
  if (diagnosticHistory.length > MAX_DIAGNOSTIC_HISTORY) {
    diagnosticHistory.shift();
  }

  return report;
}

function buildFallbackErrorReport(
  startedPerf: number,
  now: number,
  err: unknown,
): BridgeNetworkDiagnosticsReport {
  const errMsg = err instanceof Error ? err.message : String(err);
  const rootCauseAnalysis: RootCauseInference = {
    layer: 'cross_layer',
    code: 'split_brain_desync',
    confidence: 0.5,
    summary: `Fallo aislado durante la recolección de métricas: ${errMsg}`,
    evidence: [errMsg],
  };
  const fallback: BridgeNetworkDiagnosticsReport = {
    timestamp: now,
    status: 'warning',
    summary: `[Estado de Red: ADVERTENCIA] Diagnóstico ejecutado en modo seguro por error interno aislado (${errMsg}).`,
    rootCause: `${rootCauseAnalysis.code}: ${rootCauseAnalysis.summary}`,
    rootCauseAnalysis,
    layers: {
      internetPlatform: {
        status: 'ok',
        online: true,
        networkInfo: {
          available: false,
          effectiveType: null,
          rttMs: null,
          downlinkMbps: null,
          saveData: null,
        },
        resourceAnalysis: {
          totalInspected: 0,
          bufferEntryCount: 0,
          bufferSaturated: false,
          recentWindowMs: 120_000,
          failedCount: 0,
          slowCount: 0,
          stalledStreamCount: 0,
          opaqueOrBlockedCount: 0,
          p50DurationMs: null,
          p95DurationMs: null,
          latencyTrend: 'insufficient_data',
          degradationRatio: null,
          samples: [],
        },
        issues: [],
      },
      serviceWorkerBridge: {
        status: 'warning',
        extensionContextValid: false,
        runtimeAvailable: false,
        extensionIdPresent: false,
        pingAttempted: false,
        pingSucceeded: false,
        pingMs: null,
        wakeState: 'unavailable',
        backgroundMcpConnected: null,
        lastError: errMsg,
        issues: [errMsg],
      },
      mcpTransport: {
        status: 'warning',
        currentState: 'unknown',
        serverUri: null,
        lastConnectedAt: null,
        lastDisconnectReason: errMsg,
        reconnectionsLast60s: 0,
        transitionsLast60s: 0,
        flappingDetected: false,
        jitterScore: 0,
        meanIntervalBetweenDropsMs: null,
        splitBrainDetected: false,
        splitBrainDetails: null,
        stateSources: {
          localStorageState: null,
          runtimeGlobalState: null,
          backgroundReportedState: null,
        },
        issues: [],
      },
    },
    temporalCorrelation: [],
    recommendations: ['Verifique el estado de la extensión y recargue la pestaña si el problema persiste.'],
    durationMs: Math.max(0, Math.round(safePerfNow() - startedPerf)),
  };
  lastReport = fallback;
  return fallback;
}

/**
 * Synchronous-first network diagnostics inspector.
 * Returns a direct `BridgeNetworkDiagnosticsReport` object (not a Promise),
 * satisfying `typeof netSub.then !== 'function'` in `bridgeSelfDiagnostics.ts`
 * while also resolving transparently when awaited (`await inspectBridgeNetworkDiagnosticsSync()`).
 */
export function inspectBridgeNetworkDiagnosticsSync(
  options: RunBridgeNetworkDiagnosticsOptions = {},
): BridgeNetworkDiagnosticsReport {
  const startedPerf = safePerfNow();
  const now = safeNow(options.now);

  try {
    const resolvedOptions = {
      pingTimeoutMs: options.pingTimeoutMs ?? DEFAULT_PING_TIMEOUT_MS,
      slowResourceThresholdMs: options.slowResourceThresholdMs ?? DEFAULT_SLOW_RESOURCE_MS,
      slowWakeThresholdMs: options.slowWakeThresholdMs ?? DEFAULT_SLOW_WAKE_MS,
      flappingWindowMs: options.flappingWindowMs ?? DEFAULT_FLAPPING_WINDOW_MS,
      flappingThreshold: options.flappingThreshold ?? DEFAULT_FLAPPING_THRESHOLD,
      maxResourceSamples: options.maxResourceSamples ?? DEFAULT_MAX_RESOURCE_SAMPLES,
      now,
    };

    const internetPlatform = inspectInternetAndPlatformLayer(resolvedOptions);
    const serviceWorkerBridge = inspectServiceWorkerBridgeLayerSync(resolvedOptions);
    const mcpTransport = inspectMcpTransportLayer(serviceWorkerBridge, resolvedOptions);

    return assembleReport(startedPerf, now, internetPlatform, serviceWorkerBridge, mcpTransport);
  } catch (err) {
    return buildFallbackErrorReport(startedPerf, now, err);
  }
}

/**
 * Runs the complete 3-layer network self-diagnostics in the Content Script,
 * awaiting the real round-trip ping to the Background Service Worker MV3.
 * Never throws unhandled exceptions.
 */
export async function runBridgeNetworkDiagnostics(
  options: RunBridgeNetworkDiagnosticsOptions = {},
): Promise<BridgeNetworkDiagnosticsReport> {
  const startedPerf = safePerfNow();
  const now = safeNow(options.now);

  try {
    const resolvedOptions = {
      pingTimeoutMs: options.pingTimeoutMs ?? DEFAULT_PING_TIMEOUT_MS,
      slowResourceThresholdMs: options.slowResourceThresholdMs ?? DEFAULT_SLOW_RESOURCE_MS,
      slowWakeThresholdMs: options.slowWakeThresholdMs ?? DEFAULT_SLOW_WAKE_MS,
      flappingWindowMs: options.flappingWindowMs ?? DEFAULT_FLAPPING_WINDOW_MS,
      flappingThreshold: options.flappingThreshold ?? DEFAULT_FLAPPING_THRESHOLD,
      maxResourceSamples: options.maxResourceSamples ?? DEFAULT_MAX_RESOURCE_SAMPLES,
      now,
    };

    const internetPlatform = inspectInternetAndPlatformLayer(resolvedOptions);
    const serviceWorkerBridge = await inspectServiceWorkerBridgeLayerAsync(resolvedOptions);
    const mcpTransport = inspectMcpTransportLayer(serviceWorkerBridge, resolvedOptions);

    return assembleReport(startedPerf, now, internetPlatform, serviceWorkerBridge, mcpTransport);
  } catch (err) {
    return buildFallbackErrorReport(startedPerf, now, err);
  }
}

/**
 * Records an MCP connection transition in memory and persists it into
 * `localStorage['mcp:connection-state']` for flapping/jitter correlation.
 */
export function recordMcpConnectionTransition(
  state: 'connected' | 'disconnected' | 'reconnecting' | 'error',
  reason?: string,
  timestamp?: number,
): void {
  try {
    const ts = safeNow(timestamp);
    inMemoryTransitions.push({ timestamp: ts, state, reason });
    if (inMemoryTransitions.length > MAX_STORED_TRANSITIONS) {
      inMemoryTransitions.shift();
    }

    if (typeof localStorage !== 'undefined' && typeof localStorage.getItem === 'function') {
      let currentObj: Record<string, any> = {};
      try {
        const raw = localStorage.getItem(MCP_CONNECTION_STORAGE_KEY);
        if (raw) {
          const parsed = JSON.parse(raw);
          if (parsed && typeof parsed === 'object') currentObj = parsed;
        }
      } catch {
        currentObj = {};
      }

      const history = Array.isArray(currentObj.history) ? currentObj.history : [];
      history.push({ timestamp: ts, state, ...(reason ? { reason } : {}) });
      while (history.length > MAX_STORED_TRANSITIONS) {
        history.shift();
      }

      const updated = {
        ...currentObj,
        status: state,
        isConnected: state === 'connected',
        ...(state === 'connected' ? { lastConnectedAt: ts } : {}),
        ...(reason ? { lastError: reason } : {}),
        updatedAt: ts,
        history,
      };

      localStorage.setItem(MCP_CONNECTION_STORAGE_KEY, JSON.stringify(updated));
    }
  } catch {
    // Never throw from telemetry persistence
  }
}

/**
 * Non-destructive self-recovery (`heal` / `mitigate`).
 * Attempts to wake a suspended Service Worker via `mcp:get-connection-status`,
 * resynchronize split-brain MCP state, and trigger `mcp:force-reconnect` if the
 * MCP transport is disconnected or flapping.
 */
export async function healBridgeNetwork(
  options: RunBridgeNetworkDiagnosticsOptions & { reason?: string } = {},
): Promise<BridgeNetworkHealResult> {
  const actionsTaken: string[] = [];
  const beforeReport = await runBridgeNetworkDiagnostics(options);
  const beforeStatus = beforeReport.status;

  if (beforeStatus === 'ok' && !beforeReport.layers.mcpTransport.splitBrainDetected) {
    return {
      timestamp: safeNow(options.now),
      attempted: false,
      recovered: true,
      // Empty on purpose: the watchdog copies these entries into its own list and treats a non-empty list as "a repair was applied". Nothing was done here; the explanation lives in `summary`.
      actionsTaken: [],
      beforeStatus,
      afterStatus: beforeStatus,
      summary: 'La red y el transporte MCP ya se encontraban en estado óptimo.',
      report: beforeReport,
    };
  }

  try {
    const swLayer = beforeReport.layers.serviceWorkerBridge;
    const mcpLayer = beforeReport.layers.mcpTransport;
    const chromeObj = typeof chrome !== 'undefined' ? chrome : (globalThis as any).chrome;
    const runtime = chromeObj?.runtime;

    // 1. Wake up suspended / zombie Service Worker or request authoritative MCP status
    if (
      swLayer.runtimeAvailable &&
      swLayer.extensionIdPresent &&
      (!swLayer.pingSucceeded || mcpLayer.splitBrainDetected || mcpLayer.currentState !== 'connected')
    ) {
      actionsTaken.push('Enviando solicitud mcp:get-connection-status al Service Worker MV3.');
      try {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => resolve(), options.pingTimeoutMs ?? DEFAULT_PING_TIMEOUT_MS);
          try {
            runtime.sendMessage(
              {
                type: 'mcp:get-connection-status',
                origin: 'content',
                timestamp: Date.now(),
                payload: {
                  reason: options.reason || 'auto_heal',
                },
              },
              (resp: any) => {
                clearTimeout(timer);
                const isConn = extractBackgroundMcpConnected(resp);
                if (typeof isConn === 'boolean') {
                  recordMcpConnectionTransition(
                    isConn ? 'connected' : 'disconnected',
                    'Synced from background Service Worker',
                  );
                  if (typeof window !== 'undefined') {
                    window.__mcpConnectionStatus = isConn ? 'connected' : 'disconnected';
                  }
                  actionsTaken.push(
                    `Estado MCP resincronizado desde Service Worker: ${isConn ? 'connected' : 'disconnected'}.`,
                  );
                }
                resolve();
              },
            );
          } catch {
            clearTimeout(timer);
            resolve();
          }
        });
      } catch {
        // Ignore wake error
      }
    }

    // 2. Reconcile local split-brain if background was already known
    if (mcpLayer.splitBrainDetected && typeof swLayer.backgroundMcpConnected === 'boolean') {
      const authoritative = swLayer.backgroundMcpConnected ? 'connected' : 'disconnected';
      recordMcpConnectionTransition(authoritative, 'Split-brain reconciliation');
      if (typeof window !== 'undefined') {
        window.__mcpConnectionStatus = authoritative;
      }
      actionsTaken.push(
        `Divergencia split-brain corregida en almacenamiento local hacia estado '${authoritative}'.`,
      );
    }

    // 3. Request non-destructive MCP reconnect via real background handler `mcp:force-reconnect`
    if (
      swLayer.runtimeAvailable &&
      swLayer.extensionIdPresent &&
      (mcpLayer.currentState === 'disconnected' ||
        mcpLayer.currentState === 'error' ||
        mcpLayer.flappingDetected)
    ) {
      actionsTaken.push('Solicitando reconexión controlada (mcp:force-reconnect) al Service Worker.');
      try {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => resolve(), options.pingTimeoutMs ?? DEFAULT_PING_TIMEOUT_MS);
          try {
            runtime.sendMessage(
              {
                type: 'mcp:force-reconnect',
                origin: 'content',
                timestamp: Date.now(),
                payload: {
                  reason: options.reason || 'network_self_diagnostics_heal',
                },
              },
              (resp: any) => {
                clearTimeout(timer);
                const isConn = extractBackgroundMcpConnected(resp);
                if (isConn === true) {
                  recordMcpConnectionTransition('connected', 'Reconnected via mcp:force-reconnect');
                  if (typeof window !== 'undefined') {
                    window.__mcpConnectionStatus = 'connected';
                  }
                }
                resolve();
              },
            );
          } catch {
            clearTimeout(timer);
            resolve();
          }
        });
      } catch {
        // Ignore
      }
    }
  } catch {
    // Never throw during self-healing
  }

  const afterReport = await runBridgeNetworkDiagnostics(options);
  const afterStatus = afterReport.status;
  const recovered =
    afterStatus === 'ok' || (beforeStatus === 'critical' && afterStatus === 'warning');

  return {
    timestamp: safeNow(options.now),
    attempted: true,
    recovered,
    actionsTaken,
    beforeStatus,
    afterStatus,
    summary: recovered
      ? `Auto-recuperación exitosa: el estado pasó de ${beforeStatus.toUpperCase()} a ${afterStatus.toUpperCase()}.`
      : `Auto-recuperación ejecutada (${actionsTaken.length} acciones), pero persiste estado ${afterStatus.toUpperCase()}.`,
    report: afterReport,
  };
}

let lastObservedMcpState: 'connected' | 'disconnected' | 'reconnecting' | 'error' | null = null;
let lastObservedMcpStateAt = 0;
let eventBusSubscriptionInstalled = false;
const DUPLICATE_TRANSITION_WINDOW_MS = 1500;

/**
 * Shared entry point for passively observed MCP transitions (runtime messages and eventBus).
 * The same transition can be delivered by several sources (store, mcp-client, background broadcast),
 * so duplicates are dropped to avoid inflating the flapping counter.
 * Returns true when the transition was recorded.
 */
export function recordObservedMcpTransition(
  state: 'connected' | 'disconnected' | 'reconnecting' | 'error',
  reason?: string,
  timestamp?: number,
): boolean {
  try {
    const ts = safeNow(timestamp);
    const isDuplicate =
      lastObservedMcpState === state &&
      (state === 'connected' || Math.abs(ts - lastObservedMcpStateAt) < DUPLICATE_TRANSITION_WINDOW_MS);
    if (isDuplicate) return false;
    lastObservedMcpState = state;
    lastObservedMcpStateAt = ts;
    recordMcpConnectionTransition(state, reason, ts);
    return true;
  } catch {
    return false;
  }
}

/**
 * Registers `window.__openmcpNetworkDiagnostics` and attaches passive listeners
 * to track online/offline events and MCP connection transitions.
 */
export function installBridgeNetworkDiagnostics(): OpenMcpNetworkDiagnosticsNamespace {
  const api: OpenMcpNetworkDiagnosticsNamespace = {
    inspect: inspectBridgeNetworkDiagnosticsSync,
    inspectAsync: runBridgeNetworkDiagnostics,
    heal: healBridgeNetwork,
    mitigate: healBridgeNetwork,
    getLastReport: () => lastReport,
    recordConnectionTransition: recordMcpConnectionTransition,
    getHistory: () => [...diagnosticHistory],
  };

  try {
    if (typeof window !== 'undefined') {
      window.__openmcpNetworkDiagnostics = api;
    }
  } catch {
    // Ignore window assignment issues in restricted sandboxes
  }

  try {
    const chromeObj = typeof chrome !== 'undefined' ? chrome : (globalThis as any).chrome;
    if (chromeObj?.runtime?.onMessage && typeof chromeObj.runtime.onMessage.addListener === 'function') {
      chromeObj.runtime.onMessage.addListener((message: any) => {
        try {
          if (!message || typeof message !== 'object') return;
          if (
            message.type === 'mcp:connection-status-changed' ||
            message.type === 'mcp:status-changed' ||
            message.type === 'connection:status-changed'
          ) {
            const payload = message.payload ?? message;
            const normalized = normalizeMcpState(payload);
            if (normalized) {
              recordObservedMcpTransition(
                normalized,
                typeof payload.error === 'string' ? payload.error : undefined,
              );
              if (typeof window !== 'undefined') {
                window.__mcpConnectionStatus = normalized;
              }
            }
          }
        } catch {
          // Ignore passive listener errors
        }
      });
    }
  } catch {
    // Ignore listener installation errors
  }

  if (!eventBusSubscriptionInstalled) {
    eventBusSubscriptionInstalled = true;
    // Static import (not import()): the content script ships as a single IIFE, so a dynamic import could
    // depend on chunking behaviour. index.ts already bundles this same eventBus statically.
    try {
      if (eventBus && typeof (eventBus as any).on === 'function') {
        (eventBus as any).on('connection:status-changed', (data: any) => {
          try {
            const normalized = normalizeMcpState(data?.status);
            if (normalized) {
              recordObservedMcpTransition(
                normalized,
                typeof data?.error === 'string' ? data.error : undefined,
              );
            }
          } catch {
            // Passive listener: never throw into the event bus
          }
        });
      } else {
        eventBusSubscriptionInstalled = false;
      }
    } catch {
      eventBusSubscriptionInstalled = false;
    }
  }

  return api;
}

// Auto-register on module load in browser / content-script environments
try {
  if (typeof window !== 'undefined') {
    installBridgeNetworkDiagnostics();
  }
} catch {
  // Never fail module evaluation
}
