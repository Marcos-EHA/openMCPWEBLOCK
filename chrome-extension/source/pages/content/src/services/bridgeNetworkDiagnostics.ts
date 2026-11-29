/**
 * Subsistema Inteligente de Autodiagnóstico de Red, Conectividad a Internet
 * y Salud del Transporte MCP/CDP para el Content Script de OpenMCP.
 *
 * Diagnostica y diferencia con precisión tres capas independientes:
 *  a) Conectividad a Internet y hacia el host de la plataforma web (navigator.onLine,
 *     Network Information API y PerformanceResourceTiming sanitizado sin tokens ni query strings).
 *  b) Canal Content Script <-> Background Service Worker MV3 (latencia real de ida y vuelta,
 *     detección de despertar lento / cold-start, canal zombie y contexto de extensión invalidado).
 *  c) Salud y Estabilidad del Transporte MCP (mcp:connection-state, cálculo de jitter/flapping
 *     en ventanas de 60s, detección de split-brain entre página y Service Worker, inferencia de
 *     causa raíz y autorrecuperación no destructiva).
 */

export type NetworkHealthClassification = 'ok' | 'warning' | 'critical';

export type SanitizedResourceOutcome =
  | 'ok'
  | 'slow'
  | 'failed'
  | 'blocked_or_aborted'
  | 'streaming_stalled';

export interface SanitizedResourceTimingSample {
  /** Origen sanitizado (ej. https://chatgpt.com) sin path, tokens ni query strings */
  origin: string;
  /** Indica si el origen corresponde al host de la plataforma activa */
  isPlatformHost: boolean;
  /** Tipo de iniciador del recurso (fetch, xmlhttprequest, script, eventsource, etc.) */
  initiatorType: string;
  /** Duración redondeada en milisegundos */
  durationMs: number;
  /** Código de estado HTTP si el navegador lo expone (0 cuando es opaco o abortado) */
  responseStatus: number | null;
  /** Bytes transferidos si están disponibles */
  transferSize: number | null;
  /** Clasificación sanitaria del resultado del request */
  outcome: SanitizedResourceOutcome;
  /** Marca temporal relativa (ms desde navigationStart) */
  startTimeMs: number;
}

export interface NetworkConnectionMetrics {
  effectiveType: string;
  rtt: number | null;
  rttMs: number | null;
  downlink: number | null;
  downlinkMbps: number | null;
  saveData: boolean;
  type: string | null;
}

export interface InternetAndHostLayerDiagnostic {
  layerStatus: NetworkHealthClassification;
  online: boolean;
  platformOrigin: string;
  connection: NetworkConnectionMetrics;
  resources: {
    inspectedCount: number;
    platformRequestCount: number;
    failedCount: number;
    slowCount: number;
    blockedOrAbortedCount: number;
    streamingStalledCount: number;
    maxDurationMs: number;
    avgPlatformDurationMs: number;
    latencyTrend: 'stable' | 'degrading' | 'improving';
    recentAnomalies: SanitizedResourceTimingSample[];
  };
  summary: string;
}

export interface ExtensionChannelLayerDiagnostic {
  layerStatus: NetworkHealthClassification;
  contextValid: boolean;
  contextInvalidated: boolean;
  extensionId: string | null;
  reachable: boolean;
  pingMs: number | null;
  swWakeupDelayed: boolean;
  channelZombieSuspected: boolean;
  backgroundReportedConnected: boolean | null;
  backgroundReportedStatus: string | null;
  lastError: string | null;
  summary: string;
}

export interface McpConnectionTransitionEntry {
  timestamp: number;
  status: 'connected' | 'disconnected' | 'reconnecting' | 'error' | 'unknown';
  reason?: string;
  source?: string;
}

export interface McpTransportLayerDiagnostic {
  layerStatus: NetworkHealthClassification;
  currentStatus: 'connected' | 'disconnected' | 'reconnecting' | 'error' | 'unknown';
  isConnected: boolean;
  reconnectCountLast60s: number;
  transitionsLast60s: number;
  totalRecordedTransitions: number;
  jitterMs: number;
  isFlapping: boolean;
  splitBrainDetected: boolean;
  zombieTransportSuspected: boolean;
  backgroundTabThrottled: boolean;
  msSinceLastConnected: number | null;
  msSinceLastTransition: number | null;
  recentTransitions: McpConnectionTransitionEntry[];
  summary: string;
}

export type BridgeNetworkRootCauseCode =
  | 'healthy'
  | 'internet_offline'
  | 'platform_host_degraded'
  | 'platform_streaming_blocked'
  | 'extension_context_invalidated'
  | 'service_worker_channel_zombie'
  | 'service_worker_wakeup_delayed'
  | 'mcp_transport_disconnected'
  | 'mcp_transport_flapping'
  | 'mcp_split_brain_state';

export interface BridgeNetworkRootCauseAnalysis {
  primaryCause: BridgeNetworkRootCauseCode;
  confidence: number;
  affectedLayer: 'internet_and_host' | 'extension_channel' | 'mcp_transport' | 'none';
  explanation: string;
  temporalCorrelation: string;
}

export interface BridgeNetworkDiagnosticsReport {
  capturedAt: number;
  status: NetworkHealthClassification;
  healthStatus: NetworkHealthClassification;
  overallStatus: NetworkHealthClassification;
  healthScore: number;
  summary: string;
  recommendations: string[];
  rootCause: BridgeNetworkRootCauseAnalysis;
  layers: {
    internetAndHost: InternetAndHostLayerDiagnostic;
    extensionChannel: ExtensionChannelLayerDiagnostic;
    mcpTransport: McpTransportLayerDiagnostic;
  };
  /** Alias directos para consumidores que leen las capas en la raíz del reporte */
  internet: InternetAndHostLayerDiagnostic;
  serviceWorkerChannel: ExtensionChannelLayerDiagnostic;
  mcpConnection: McpTransportLayerDiagnostic;
}

export interface BridgeNetworkDiagnosticsOptions {
  /** Timeout máximo para el ping a chrome.runtime en ms (por defecto 3000ms) */
  runtimePingTimeoutMs?: number;
  /** Umbral de recurso lento en ms (por defecto 3000ms) */
  slowResourceThresholdMs?: number;
  /** Umbral de despertar lento del Service Worker en ms (por defecto 650ms) */
  swWakeupThresholdMs?: number;
  /** Ventana temporal para cálculo de flapping/reconexiones en ms (por defecto 60000ms) */
  flappingWindowMs?: number;
  /** Límite de entradas de recursos recientes a inspeccionar (por defecto 100) */
  maxResourceEntries?: number;
}

export interface BridgeNetworkHealOptions {
  reason?: string;
  forceReconnect?: boolean;
}

export interface BridgeNetworkHealResult {
  healedAt: number;
  actionsTaken: string[];
  reportBefore: BridgeNetworkDiagnosticsReport;
  reportAfter: BridgeNetworkDiagnosticsReport;
}

export const MCP_CONNECTION_STATE_STORAGE_KEY = 'mcp:connection-state';
const MAX_PERSISTED_TRANSITIONS = 60;
const DEFAULT_SLOW_RESOURCE_THRESHOLD_MS = 3000;
const DEFAULT_RUNTIME_PING_TIMEOUT_MS = 3000;
const DEFAULT_SW_WAKEUP_THRESHOLD_MS = 650;
const DEFAULT_FLAPPING_WINDOW_MS = 60_000;
const HEAL_RECONNECT_COOLDOWN_MS = 8_000;

let inMemoryTransitions: McpConnectionTransitionEntry[] = [];
let recentPingSamplesMs: number[] = [];
let observersAttached = false;
let lastKnownWindowMcpStatus: string | undefined;
let lastHealReconnectAt = 0;

/**
 * Normaliza cualquier cadena de estado MCP a uno de los valores canónicos.
 */
function normalizeMcpStatus(
  raw: unknown,
): 'connected' | 'disconnected' | 'reconnecting' | 'error' | 'unknown' {
  if (typeof raw !== 'string') return 'unknown';
  const lower = raw.trim().toLowerCase();
  if (lower === 'connected' || lower === 'online' || lower === 'ready') return 'connected';
  if (lower === 'reconnecting' || lower === 'connecting' || lower === 'retry') return 'reconnecting';
  if (lower === 'error' || lower === 'failed') return 'error';
  if (lower === 'disconnected' || lower === 'offline' || lower === 'closed') return 'disconnected';
  return 'unknown';
}

/**
 * Sanitiza una URL de recurso para conservar únicamente el origen (protocolo + host + puerto).
 * Elimina cualquier pathname, token, identificador de sesión o query string sensible.
 */
export function sanitizeResourceOrigin(rawUrl: string, fallbackOrigin?: string): string {
  try {
    const base =
      fallbackOrigin ||
      (typeof window !== 'undefined' && window.location?.origin
        ? window.location.origin
        : 'https://localhost');
    const parsed = new URL(rawUrl, base);
    if (parsed.protocol === 'data:' || parsed.protocol === 'blob:') {
      return `${parsed.protocol}//local-resource`;
    }
    if (parsed.protocol === 'chrome-extension:') {
      return 'chrome-extension://extension';
    }
    return parsed.origin;
  } catch {
    return 'unknown-origin';
  }
}

/**
 * Determina si un origen corresponde al host de la plataforma actual o sus subdominios.
 */
function isSameOrSubdomainOfPlatform(resourceOrigin: string, platformOrigin: string): boolean {
  if (!resourceOrigin || !platformOrigin) return false;
  if (resourceOrigin === platformOrigin) return true;
  try {
    const resHost = new URL(resourceOrigin).hostname.toLowerCase();
    const platHost = new URL(platformOrigin).hostname.toLowerCase();
    if (resHost === platHost) return true;
    const platParts = platHost.split('.');
    if (platParts.length >= 2) {
      const rootDomain = platParts.slice(-2).join('.');
      return resHost === rootDomain || resHost.endsWith(`.${rootDomain}`);
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * Sincroniza de forma oportunista `mcp:connection-state` desde `chrome.storage.local`
 * hacia la memoria local sin bloquear si el storage no está disponible.
 */
async function hydrateMcpConnectionStateFromChromeStorage(): Promise<void> {
  try {
    if (typeof chrome === 'undefined' || !chrome.storage?.local?.get) return;
    await new Promise<void>(resolve => {
      const timer = setTimeout(resolve, 350);
      try {
        chrome.storage.local.get([MCP_CONNECTION_STATE_STORAGE_KEY], res => {
          clearTimeout(timer);
          try {
            const raw = res?.[MCP_CONNECTION_STATE_STORAGE_KEY];
            if (raw && typeof window !== 'undefined') {
              const serialized = typeof raw === 'string' ? raw : JSON.stringify(raw);
              if (!window.localStorage?.getItem(MCP_CONNECTION_STATE_STORAGE_KEY)) {
                window.localStorage?.setItem(MCP_CONNECTION_STATE_STORAGE_KEY, serialized);
              }
            }
          } catch {
            // Ignore
          }
          resolve();
        });
      } catch {
        clearTimeout(timer);
        resolve();
      }
    });
  } catch {
    // Ignore
  }
}

/**
 * Lee y fusiona el historial de estado de conexión MCP (`mcp:connection-state`)
 * desde localStorage, sessionStorage y memoria sin lanzar excepciones.
 */
export function getMcpConnectionHistorySnapshot(now = Date.now()): {
  currentStatus: 'connected' | 'disconnected' | 'reconnecting' | 'error' | 'unknown';
  transitions: McpConnectionTransitionEntry[];
} {
  const mergedByKey = new Map<string, McpConnectionTransitionEntry>();

  const ingestList = (items: unknown[]) => {
    for (const item of items) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      const ts = Number(rec.timestamp ?? rec.at ?? rec.time ?? 0);
      const status = normalizeMcpStatus(rec.status ?? rec.state);
      if (!Number.isFinite(ts) || ts <= 0) continue;
      const key = `${Math.floor(ts / 50)}:${status}`;
      if (!mergedByKey.has(key)) {
        mergedByKey.set(key, {
          timestamp: ts,
          status,
          ...(typeof rec.reason === 'string' ? { reason: rec.reason.slice(0, 120) } : {}),
          ...(typeof rec.source === 'string' ? { source: rec.source.slice(0, 40) } : {}),
        });
      }
    }
  };

  ingestList(inMemoryTransitions);

  let explicitStatusFromStorage: 'connected' | 'disconnected' | 'reconnecting' | 'error' | 'unknown' = 'unknown';

  const parseRawStorage = (raw: string | null) => {
    if (!raw) return;
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (Array.isArray(parsed)) {
        ingestList(parsed);
      } else if (parsed && typeof parsed === 'object') {
        const obj = parsed as Record<string, unknown>;
        if (typeof obj.status === 'string' || typeof obj.state === 'string') {
          explicitStatusFromStorage = normalizeMcpStatus(obj.status ?? obj.state);
        }
        if (Array.isArray(obj.transitions)) ingestList(obj.transitions);
        if (Array.isArray(obj.history)) ingestList(obj.history);
        if (Array.isArray(obj.reconnects)) {
          for (const entry of obj.reconnects) {
            if (typeof entry === 'number') {
              ingestList([{ timestamp: entry, status: 'reconnecting', reason: 'reconnect' }]);
            } else if (entry && typeof entry === 'object') {
              ingestList([entry]);
            }
          }
        }
      }
    } catch {
      // Ignorar JSON corrupto
    }
  };

  try {
    if (typeof window !== 'undefined') {
      parseRawStorage(window.localStorage?.getItem(MCP_CONNECTION_STATE_STORAGE_KEY) ?? null);
      parseRawStorage(window.sessionStorage?.getItem(MCP_CONNECTION_STATE_STORAGE_KEY) ?? null);
      const winHistory = (window as any).__mcpConnectionStateHistory;
      if (Array.isArray(winHistory)) {
        ingestList(winHistory);
      }
    }
  } catch {
    // Sin acceso a storage
  }

  const transitions = Array.from(mergedByKey.values())
    .filter(t => t.timestamp <= now + 5_000)
    .sort((a, b) => a.timestamp - b.timestamp)
    .slice(-MAX_PERSISTED_TRANSITIONS);

  inMemoryTransitions = transitions;

  const winStatus =
    typeof window !== 'undefined'
      ? normalizeMcpStatus((window as any).__mcpConnectionStatus)
      : 'unknown';

  const latestTransitionStatus =
    transitions.length > 0 ? transitions[transitions.length - 1]!.status : 'unknown';

  const currentStatus =
    winStatus !== 'unknown'
      ? winStatus
      : explicitStatusFromStorage !== 'unknown'
        ? explicitStatusFromStorage
        : latestTransitionStatus;

  return { currentStatus, transitions };
}

/**
 * Registra una transición de estado de conexión MCP en memoria y en `mcp:connection-state`.
 */
export function recordMcpConnectionStateTransition(
  status: 'connected' | 'disconnected' | 'reconnecting' | 'error' | string,
  reason?: string,
  timestamp = Date.now(),
): void {
  try {
    const normalized = normalizeMcpStatus(status);
    if (normalized === 'unknown') return;

    const snapshot = getMcpConnectionHistorySnapshot(timestamp);
    const last = snapshot.transitions[snapshot.transitions.length - 1];
    if (
      last &&
      last.status === normalized &&
      normalized !== 'reconnecting' &&
      Math.abs(timestamp - last.timestamp) < 400
    ) {
      return;
    }

    const entry: McpConnectionTransitionEntry = {
      timestamp,
      status: normalized,
      ...(reason ? { reason: reason.slice(0, 120) } : {}),
    };

    const updated = [...snapshot.transitions, entry].slice(-MAX_PERSISTED_TRANSITIONS);
    inMemoryTransitions = updated;

    const payload = {
      status: normalized,
      updatedAt: timestamp,
      transitions: updated,
    };

    if (typeof window !== 'undefined') {
      (window as any).__mcpConnectionStatus = normalized;
      (window as any).__mcpConnectionStateHistory = updated;
      try {
        window.localStorage?.setItem(MCP_CONNECTION_STATE_STORAGE_KEY, JSON.stringify(payload));
      } catch {
        // Ignorar errores de cuota
      }
      try {
        window.sessionStorage?.setItem(MCP_CONNECTION_STATE_STORAGE_KEY, JSON.stringify(payload));
      } catch {
        // Ignorar errores de cuota
      }
    }
    if (typeof chrome !== 'undefined' && chrome.storage?.local?.set) {
      try {
        chrome.storage.local.set({ [MCP_CONNECTION_STATE_STORAGE_KEY]: payload });
      } catch {
        // Ignorar
      }
    }
  } catch {
    // Nunca interrumpir la ejecución del content script
  }
}

/**
 * Capa A: Diagnostica la conectividad a Internet y hacia el host de la plataforma web.
 */
export function inspectInternetAndHostLayer(options?: {
  slowResourceThresholdMs?: number;
  maxResourceEntries?: number;
}): InternetAndHostLayerDiagnostic {
  const slowThresholdMs = options?.slowResourceThresholdMs ?? DEFAULT_SLOW_RESOURCE_THRESHOLD_MS;
  const maxEntries = options?.maxResourceEntries ?? 100;

  const online = typeof navigator !== 'undefined' ? navigator.onLine !== false : true;
  const platformOrigin =
    typeof window !== 'undefined' && window.location?.origin
      ? window.location.origin
      : 'https://localhost';

  const rawConn =
    typeof navigator !== 'undefined'
      ? ((navigator as any).connection ||
          (navigator as any).mozConnection ||
          (navigator as any).webkitConnection ||
          null)
      : null;

  const rttVal =
    rawConn && typeof rawConn.rtt === 'number' && Number.isFinite(rawConn.rtt)
      ? rawConn.rtt
      : null;
  const downlinkVal =
    rawConn && typeof rawConn.downlink === 'number' && Number.isFinite(rawConn.downlink)
      ? rawConn.downlink
      : null;

  const connection: NetworkConnectionMetrics = {
    effectiveType:
      rawConn && typeof rawConn.effectiveType === 'string' ? rawConn.effectiveType : 'unknown',
    rtt: rttVal,
    rttMs: rttVal,
    downlink: downlinkVal,
    downlinkMbps: downlinkVal,
    saveData: Boolean(rawConn?.saveData),
    type: rawConn && typeof rawConn.type === 'string' ? rawConn.type : null,
  };

  let rawEntries: PerformanceEntry[] = [];
  try {
    if (typeof performance !== 'undefined' && typeof performance.getEntriesByType === 'function') {
      rawEntries = performance.getEntriesByType('resource') || [];
    }
  } catch {
    rawEntries = [];
  }

  const recentRaw = rawEntries.slice(-maxEntries);
  const anomalies: SanitizedResourceTimingSample[] = [];
  const platformDurations: number[] = [];

  let platformRequestCount = 0;
  let failedCount = 0;
  let slowCount = 0;
  let blockedOrAbortedCount = 0;
  let streamingStalledCount = 0;
  let maxDurationMs = 0;

  for (const raw of recentRaw) {
    const entry = raw as PerformanceResourceTiming & { responseStatus?: number };
    const origin = sanitizeResourceOrigin(String(entry.name || ''), platformOrigin);
    const isPlatformHost = isSameOrSubdomainOfPlatform(origin, platformOrigin);
    const initiatorType = String(entry.initiatorType || 'other').toLowerCase();
    const durationMs = Math.max(0, Math.round(Number(entry.duration || 0)));
    const responseStatus =
      typeof entry.responseStatus === 'number' && Number.isFinite(entry.responseStatus)
        ? entry.responseStatus
        : null;
    const transferSize =
      typeof entry.transferSize === 'number' && Number.isFinite(entry.transferSize)
        ? entry.transferSize
        : null;
    const decodedBodySize =
      typeof entry.decodedBodySize === 'number' && Number.isFinite(entry.decodedBodySize)
        ? entry.decodedBodySize
        : null;
    const startTimeMs = Math.max(0, Math.round(Number(entry.startTime || 0)));

    if (durationMs > maxDurationMs) {
      maxDurationMs = durationMs;
    }
    if (isPlatformHost) {
      platformRequestCount++;
      platformDurations.push(durationMs);
    }

    const isInteractiveCall =
      initiatorType === 'fetch' ||
      initiatorType === 'xmlhttprequest' ||
      initiatorType === 'eventsource' ||
      initiatorType === 'beacon';

    let outcome: SanitizedResourceOutcome = 'ok';

    if (responseStatus !== null && responseStatus >= 400) {
      outcome = 'failed';
      failedCount++;
    } else if (
      isPlatformHost &&
      isInteractiveCall &&
      responseStatus === 0 &&
      (transferSize === 0 || transferSize === null) &&
      (decodedBodySize === 0 || decodedBodySize === null)
    ) {
      outcome = 'blocked_or_aborted';
      blockedOrAbortedCount++;
      failedCount++;
    } else if (
      isPlatformHost &&
      (initiatorType === 'fetch' || initiatorType === 'eventsource' || initiatorType === 'xmlhttprequest') &&
      durationMs > Math.max(slowThresholdMs * 2, 8000) &&
      transferSize === 0
    ) {
      outcome = 'streaming_stalled';
      streamingStalledCount++;
      slowCount++;
    } else if (durationMs > slowThresholdMs) {
      outcome = 'slow';
      slowCount++;
    }

    if (outcome !== 'ok') {
      anomalies.push({
        origin,
        isPlatformHost,
        initiatorType,
        durationMs,
        responseStatus,
        transferSize,
        outcome,
        startTimeMs,
      });
    }
  }

  const avgPlatformDurationMs =
    platformDurations.length > 0
      ? Math.round(platformDurations.reduce((a, b) => a + b, 0) / platformDurations.length)
      : 0;

  let latencyTrend: 'stable' | 'degrading' | 'improving' = 'stable';
  if (platformDurations.length >= 6) {
    const mid = Math.floor(platformDurations.length / 2);
    const firstHalf = platformDurations.slice(0, mid);
    const secondHalf = platformDurations.slice(mid);
    const avgFirst = firstHalf.reduce((a, b) => a + b, 0) / firstHalf.length;
    const avgSecond = secondHalf.reduce((a, b) => a + b, 0) / secondHalf.length;
    if (avgSecond > avgFirst * 1.6 && avgSecond - avgFirst > 400) {
      latencyTrend = 'degrading';
    } else if (avgFirst > avgSecond * 1.6 && avgFirst - avgSecond > 400) {
      latencyTrend = 'improving';
    }
  }

  const radioSeverelyDegraded =
    connection.effectiveType === 'slow-2g' ||
    connection.effectiveType === '2g' ||
    (connection.rttMs !== null && connection.rttMs >= 1000) ||
    (connection.downlinkMbps !== null && connection.downlinkMbps > 0 && connection.downlinkMbps < 0.4);

  const radioModeratelyDegraded =
    connection.effectiveType === '3g' ||
    (connection.rttMs !== null && connection.rttMs >= 450) ||
    (connection.downlinkMbps !== null && connection.downlinkMbps > 0 && connection.downlinkMbps < 1.5);

  let layerStatus: NetworkHealthClassification = 'ok';
  if (!online || (failedCount >= 3 && platformRequestCount > 0) || streamingStalledCount >= 2) {
    layerStatus = 'critical';
  } else if (
    failedCount > 0 ||
    slowCount > 0 ||
    blockedOrAbortedCount > 0 ||
    streamingStalledCount > 0 ||
    radioSeverelyDegraded ||
    radioModeratelyDegraded ||
    latencyTrend === 'degrading'
  ) {
    layerStatus = 'warning';
  }

  let summary = '';
  if (!online) {
    summary = 'Navegador sin conexión a Internet (navigator.onLine = false).';
  } else if (layerStatus === 'critical') {
    summary = `Degradación crítica hacia ${platformOrigin}: ${failedCount} request(s) fallidos/bloqueados y ${streamingStalledCount} stream(s) estancados.`;
  } else if (layerStatus === 'warning') {
    const parts: string[] = [];
    if (failedCount > 0) parts.push(`${failedCount} request(s) fallidos`);
    if (slowCount > 0) parts.push(`${slowCount} request(s) lentos (> ${slowThresholdMs}ms)`);
    if (radioSeverelyDegraded || radioModeratelyDegraded) {
      parts.push(`red ${connection.effectiveType} (RTT ${connection.rttMs ?? '?'}ms)`);
    }
    if (latencyTrend === 'degrading') parts.push('tendencia de latencia en degradación');
    summary = `Conectividad con advertencias hacia ${platformOrigin}: ${parts.join(', ')}.`;
  } else {
    summary = `Conectividad a Internet y host (${platformOrigin}) saludable (${connection.effectiveType !== 'unknown' ? connection.effectiveType : 'online'}${connection.rttMs !== null ? `, RTT ${connection.rttMs}ms` : ''}).`;
  }

  return {
    layerStatus,
    online,
    platformOrigin,
    connection,
    resources: {
      inspectedCount: recentRaw.length,
      platformRequestCount,
      failedCount,
      slowCount,
      blockedOrAbortedCount,
      streamingStalledCount,
      maxDurationMs,
      avgPlatformDurationMs,
      latencyTrend,
      recentAnomalies: anomalies.slice(-15),
    },
    summary,
  };
}

/**
 * Capa B: Mide la salud y latencia real de ida y vuelta (pingMs) del canal
 * Content Script <-> Background Service Worker MV3.
 */
export async function probeExtensionChannelLayer(options?: {
  runtimePingTimeoutMs?: number;
  swWakeupThresholdMs?: number;
}): Promise<ExtensionChannelLayerDiagnostic> {
  const timeoutMs = options?.runtimePingTimeoutMs ?? DEFAULT_RUNTIME_PING_TIMEOUT_MS;
  const swWakeupThresholdMs = options?.swWakeupThresholdMs ?? DEFAULT_SW_WAKEUP_THRESHOLD_MS;

  let extensionId: string | null = null;
  let contextInvalidated = false;

  try {
    if (typeof chrome === 'undefined' || !chrome.runtime) {
      contextInvalidated = true;
    } else {
      extensionId = chrome.runtime.id || null;
      if (!extensionId || typeof chrome.runtime.sendMessage !== 'function') {
        contextInvalidated = true;
      }
    }
  } catch (err) {
    contextInvalidated = true;
    const msg = err instanceof Error ? err.message : String(err);
    return {
      layerStatus: 'critical',
      contextValid: false,
      contextInvalidated: true,
      extensionId: null,
      reachable: false,
      pingMs: null,
      swWakeupDelayed: false,
      channelZombieSuspected: false,
      backgroundReportedConnected: null,
      backgroundReportedStatus: null,
      lastError: msg || 'Extension context invalidated',
      summary: 'Contexto de la extensión invalidado (requiere recargar la pestaña para reconectar el content script).',
    };
  }

  if (contextInvalidated) {
    return {
      layerStatus: 'critical',
      contextValid: false,
      contextInvalidated: true,
      extensionId: null,
      reachable: false,
      pingMs: null,
      swWakeupDelayed: false,
      channelZombieSuspected: false,
      backgroundReportedConnected: null,
      backgroundReportedStatus: null,
      lastError: 'Extension context invalidated or chrome.runtime unavailable',
      summary: 'Contexto de la extensión invalidado o API chrome.runtime no disponible en esta pestaña.',
    };
  }

  const startPerf = typeof performance !== 'undefined' ? performance.now() : Date.now();

  try {
    const pingOutcome = await new Promise<{
      ok: boolean;
      timedOut: boolean;
      response: any;
      error: string | null;
    }>(resolve => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        resolve({
          ok: false,
          timedOut: true,
          response: null,
          error: `Timeout esperando respuesta del Service Worker MV3 tras ${timeoutMs}ms`,
        });
      }, timeoutMs);

      const finish = (result: { ok: boolean; timedOut: boolean; response: any; error: string | null }) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(result);
      };

      try {
        const msgPayload = {
          type: 'mcp:get-connection-status',
          payload: {},
          origin: 'content',
          timestamp: Date.now(),
          id: `netdiag-${Date.now()}`,
        };

        const maybePromise = chrome.runtime.sendMessage(msgPayload, (callbackResponse: any) => {
          const lastErr = chrome.runtime?.lastError;
          if (lastErr) {
            finish({
              ok: false,
              timedOut: false,
              response: null,
              error: lastErr.message || String(lastErr),
            });
            return;
          }
          finish({
            ok: true,
            timedOut: false,
            response: callbackResponse ?? null,
            error: null,
          });
        });

        if (maybePromise && typeof (maybePromise as Promise<any>).then === 'function') {
          (maybePromise as Promise<any>)
            .then(res => {
              finish({
                ok: true,
                timedOut: false,
                response: res ?? null,
                error: null,
              });
            })
            .catch(err => {
              finish({
                ok: false,
                timedOut: false,
                response: null,
                error: err instanceof Error ? err.message : String(err),
              });
            });
        }
      } catch (err) {
        finish({
          ok: false,
          timedOut: false,
          response: null,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    });

    const endPerf = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const elapsedMs = Math.max(0, Math.round(endPerf - startPerf));

    if (!pingOutcome.ok) {
      const errText = pingOutcome.error || 'Unknown runtime channel error';
      const invalidatedByError = /context invalidated|extension context/i.test(errText);
      const channelZombieSuspected =
        pingOutcome.timedOut || /message port closed|receiving end does not exist/i.test(errText);

      return {
        layerStatus: 'critical',
        contextValid: !invalidatedByError,
        contextInvalidated: invalidatedByError,
        extensionId,
        reachable: false,
        pingMs: pingOutcome.timedOut ? elapsedMs : null,
        swWakeupDelayed: pingOutcome.timedOut,
        channelZombieSuspected,
        backgroundReportedConnected: null,
        backgroundReportedStatus: null,
        lastError: errText,
        summary: invalidatedByError
          ? 'El contexto de la extensión fue invalidado al intentar comunicarse con chrome.runtime.'
          : pingOutcome.timedOut
            ? `El Background Service Worker MV3 no respondió en ${timeoutMs}ms (suspendido o bloqueado).`
            : `Fallo en el canal chrome.runtime: ${errText}`,
      };
    }

    recentPingSamplesMs.push(elapsedMs);
    if (recentPingSamplesMs.length > 20) {
      recentPingSamplesMs = recentPingSamplesMs.slice(-20);
    }

    const swWakeupDelayed = elapsedMs >= swWakeupThresholdMs;
    const rawResp =
      pingOutcome.response?.payload ?? pingOutcome.response?.data ?? pingOutcome.response ?? {};
    const backgroundReportedConnected =
      typeof rawResp?.isConnected === 'boolean'
        ? rawResp.isConnected
        : typeof rawResp?.status === 'string'
          ? rawResp.status === 'connected'
          : null;
    const backgroundReportedStatus =
      typeof rawResp?.status === 'string'
        ? rawResp.status
        : backgroundReportedConnected !== null
          ? backgroundReportedConnected
            ? 'connected'
            : 'disconnected'
          : null;

    const layerStatus: NetworkHealthClassification = swWakeupDelayed ? 'warning' : 'ok';
    const summary = swWakeupDelayed
      ? `Service Worker MV3 respondió con latencia alta (${elapsedMs}ms >= ${swWakeupThresholdMs}ms; despertar en frío detectado).`
      : `Canal Content Script <-> Service Worker MV3 activo (ping ${elapsedMs}ms).`;

    return {
      layerStatus,
      contextValid: true,
      contextInvalidated: false,
      extensionId,
      reachable: true,
      pingMs: elapsedMs,
      swWakeupDelayed,
      channelZombieSuspected: false,
      backgroundReportedConnected,
      backgroundReportedStatus,
      lastError: null,
      summary,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      layerStatus: 'critical',
      contextValid: false,
      contextInvalidated: /invalidated/i.test(msg),
      extensionId,
      reachable: false,
      pingMs: null,
      swWakeupDelayed: false,
      channelZombieSuspected: true,
      backgroundReportedConnected: null,
      backgroundReportedStatus: null,
      lastError: msg,
      summary: `Excepción en el canal hacia el Service Worker MV3: ${msg}`,
    };
  }
}

/**
 * Calcula la desviación media (jitter) de intervalos entre reconexiones o de muestras de ping.
 */
function computeJitterMs(timestamps: number[], pingSamples: number[]): number {
  if (timestamps.length >= 3) {
    const intervals: number[] = [];
    for (let i = 1; i < timestamps.length; i++) {
      intervals.push(Math.max(0, timestamps[i]! - timestamps[i - 1]!));
    }
    const mean = intervals.reduce((a, b) => a + b, 0) / intervals.length;
    const variance = intervals.reduce((acc, v) => acc + Math.pow(v - mean, 2), 0) / intervals.length;
    return Math.round(Math.sqrt(variance));
  }
  if (pingSamples.length >= 2) {
    let diffs = 0;
    for (let i = 1; i < pingSamples.length; i++) {
      diffs += Math.abs(pingSamples[i]! - pingSamples[i - 1]!);
    }
    return Math.round(diffs / (pingSamples.length - 1));
  }
  return 0;
}

/**
 * Capa C: Analiza la estabilidad del transporte MCP (`mcp:connection-state`),
 * reconexiones en ventana de 60s, jitter/flapping y coherencia con el Service Worker.
 */
export function inspectMcpTransportLayer(
  extensionChannel: ExtensionChannelLayerDiagnostic,
  options?: { flappingWindowMs?: number; now?: number },
): McpTransportLayerDiagnostic {
  const now = options?.now ?? Date.now();
  const windowMs = options?.flappingWindowMs ?? DEFAULT_FLAPPING_WINDOW_MS;
  const cutoff = now - windowMs;

  const history = getMcpConnectionHistorySnapshot(now);
  const transitions = history.transitions;

  const transitionsInWindow = transitions.filter(t => t.timestamp >= cutoff);
  const reconnectEventsInWindow = transitionsInWindow.filter(
    t => t.status === 'reconnecting' || t.status === 'disconnected' || t.status === 'error',
  );

  const reconnectCountLast60s = reconnectEventsInWindow.length;
  const transitionsLast60s = transitionsInWindow.length;

  const pageReportedStatus = history.currentStatus;
  const bgStatus = normalizeMcpStatus(extensionChannel.backgroundReportedStatus);

  const splitBrainDetected = Boolean(
    extensionChannel.reachable &&
      bgStatus !== 'unknown' &&
      pageReportedStatus !== 'unknown' &&
      ((pageReportedStatus === 'connected' && bgStatus !== 'connected') ||
        (pageReportedStatus !== 'connected' && bgStatus === 'connected')),
  );

  const effectiveStatus =
    bgStatus !== 'unknown'
      ? bgStatus
      : pageReportedStatus !== 'unknown'
        ? pageReportedStatus
        : extensionChannel.reachable
          ? 'connected'
          : 'disconnected';

  const isConnected = effectiveStatus === 'connected';

  const jitterMs = computeJitterMs(
    transitionsInWindow.map(t => t.timestamp),
    recentPingSamplesMs,
  );

  const isFlapping = reconnectCountLast60s >= 3 || transitionsLast60s >= 5;

  const lastConnectedEntry = [...transitions].reverse().find(t => t.status === 'connected');
  const lastTransitionEntry = transitions[transitions.length - 1];

  const msSinceLastConnected = lastConnectedEntry ? Math.max(0, now - lastConnectedEntry.timestamp) : null;
  const msSinceLastTransition = lastTransitionEntry ? Math.max(0, now - lastTransitionEntry.timestamp) : null;

  const zombieTransportSuspected = Boolean(
    (pageReportedStatus === 'connected' && !extensionChannel.reachable) ||
      (effectiveStatus === 'reconnecting' && msSinceLastTransition !== null && msSinceLastTransition > 45_000),
  );

  const isHidden =
    typeof document !== 'undefined' && document.visibilityState === 'hidden';
  const backgroundTabThrottled = Boolean(
    isHidden && (extensionChannel.swWakeupDelayed || !isConnected),
  );

  let layerStatus: NetworkHealthClassification = 'ok';
  if (!isConnected || zombieTransportSuspected || reconnectCountLast60s >= 5) {
    layerStatus = 'critical';
  } else if (isFlapping || reconnectCountLast60s >= 2 || splitBrainDetected || jitterMs > 500) {
    layerStatus = 'warning';
  }

  let summary = '';
  if (layerStatus === 'critical') {
    if (zombieTransportSuspected) {
      summary = 'Transporte MCP en estado zombie (aparenta conexión o reconexión infinita sin respuesta del canal).';
    } else if (isFlapping) {
      summary = `Transporte MCP crítico con flapping severo (${reconnectCountLast60s} caídas/reconexiones en 60s, estado: ${effectiveStatus}).`;
    } else {
      summary = `Transporte MCP desconectado (${effectiveStatus}).`;
    }
  } else if (layerStatus === 'warning') {
    if (isFlapping) {
      summary = `Inestabilidad (flapping) en transporte MCP: ${reconnectCountLast60s} reconexiones en los últimos 60s (jitter ${jitterMs}ms).`;
    } else if (splitBrainDetected) {
      summary = `Desincronización de estado MCP (página: ${pageReportedStatus}, Service Worker: ${bgStatus}).`;
    } else {
      summary = `Transporte MCP conectado con reconexiones recientes (${reconnectCountLast60s} en 60s, jitter ${jitterMs}ms).`;
    }
  } else {
    summary = `Transporte MCP estable y conectado (${reconnectCountLast60s} reconexiones en 60s).`;
  }

  return {
    layerStatus,
    currentStatus: effectiveStatus,
    isConnected,
    reconnectCountLast60s,
    transitionsLast60s,
    totalRecordedTransitions: transitions.length,
    jitterMs,
    isFlapping,
    splitBrainDetected,
    zombieTransportSuspected,
    backgroundTabThrottled,
    msSinceLastConnected,
    msSinceLastTransition,
    recentTransitions: transitions.slice(-10),
    summary,
  };
}

function computeHealthScore(
  internetAndHost: InternetAndHostLayerDiagnostic,
  extensionChannel: ExtensionChannelLayerDiagnostic,
  mcpTransport: McpTransportLayerDiagnostic,
): number {
  let score = 100;
  if (!internetAndHost.online) score -= 50;
  else if (internetAndHost.layerStatus === 'critical') score -= 35;
  else if (internetAndHost.layerStatus === 'warning') score -= 15;

  if (extensionChannel.layerStatus === 'critical') score -= 40;
  else if (extensionChannel.layerStatus === 'warning') score -= 15;

  if (mcpTransport.layerStatus === 'critical') score -= 35;
  else if (mcpTransport.layerStatus === 'warning') score -= 15;

  return Math.max(0, Math.min(100, score));
}

/**
 * Realiza inferencia de causa raíz correlacionando las tres capas y genera recomendaciones en español.
 */
function synthesizeDiagnostics(
  internetAndHost: InternetAndHostLayerDiagnostic,
  extensionChannel: ExtensionChannelLayerDiagnostic,
  mcpTransport: McpTransportLayerDiagnostic,
): {
  status: NetworkHealthClassification;
  healthScore: number;
  summary: string;
  recommendations: string[];
  rootCause: BridgeNetworkRootCauseAnalysis;
} {
  const severityRank: Record<NetworkHealthClassification, number> = {
    ok: 0,
    warning: 1,
    critical: 2,
  };

  const worstRank = Math.max(
    severityRank[internetAndHost.layerStatus],
    severityRank[extensionChannel.layerStatus],
    severityRank[mcpTransport.layerStatus],
  );

  const status: NetworkHealthClassification =
    worstRank === 2 ? 'critical' : worstRank === 1 ? 'warning' : 'ok';

  const healthScore = computeHealthScore(internetAndHost, extensionChannel, mcpTransport);
  const recommendations: string[] = [];
  let primaryCause: BridgeNetworkRootCauseCode = 'healthy';
  let confidence = 0.96;
  let affectedLayer: BridgeNetworkRootCauseAnalysis['affectedLayer'] = 'none';
  let explanation =
    'Las tres capas (Internet/Host, Service Worker MV3 y Transporte MCP) operan dentro de parámetros saludables.';
  let temporalCorrelation =
    'Sin eventos de reconexión ni anomalías de red correlacionadas en los últimos 60 segundos.';

  if (!internetAndHost.online) {
    primaryCause = 'internet_offline';
    confidence = 0.99;
    affectedLayer = 'internet_and_host';
    explanation =
      'El navegador reporta pérdida total de interfaz de red (navigator.onLine = false), lo que impide la comunicación con la plataforma IA aunque el servidor local exista.';
    recommendations.push(
      'Verificar la conexión Wi-Fi/Ethernet del equipo y desactivar modo avión o VPN bloqueada.',
    );
  } else if (extensionChannel.contextInvalidated) {
    primaryCause = 'extension_context_invalidated';
    confidence = 0.99;
    affectedLayer = 'extension_channel';
    explanation =
      'La extensión SuperAssistant se recargó o actualizó mientras esta pestaña estaba abierta, invalidando el contexto del content script.';
    recommendations.push(
      'Recargar esta pestaña del navegador (F5) para reinyectar el content script actualizado de SuperAssistant.',
    );
  } else if (!extensionChannel.reachable || extensionChannel.channelZombieSuspected) {
    primaryCause = 'service_worker_channel_zombie';
    confidence = 0.93;
    affectedLayer = 'extension_channel';
    explanation =
      'Internet hacia la plataforma funciona, pero el Background Service Worker MV3 de la extensión no responde a los mensajes de chrome.runtime (suspendido o bloqueado).';
    recommendations.push(
      'Despertar el Service Worker abriendo el popup/sidebar de la extensión o ejecutando window.__openmcpNetworkDiagnostics.heal().',
    );
  } else if (!mcpTransport.isConnected || mcpTransport.zombieTransportSuspected) {
    primaryCause = 'mcp_transport_disconnected';
    confidence = 0.94;
    affectedLayer = 'mcp_transport';
    explanation =
      'Tanto la red hacia la plataforma web como el Service Worker MV3 están activos, por lo que el corte se localiza exclusivamente entre el Service Worker y el servidor MCP local (127.0.0.1).';
    recommendations.push(
      'Comprobar que el servidor MCP local está escuchando en el puerto configurado (ej. 3006) y disparar una reconexión con mcp:force-reconnect.',
    );
  } else if (mcpTransport.isFlapping) {
    primaryCause = 'mcp_transport_flapping';
    confidence = 0.91;
    affectedLayer = 'mcp_transport';
    explanation = `Se detectaron ${mcpTransport.reconnectCountLast60s} reconexiones en 60s (jitter ${mcpTransport.jitterMs}ms) mientras Internet permanece estable; indica colisión de sesiones SSE/WS o reinicios repetidos del puente local.`;
    recommendations.push(
      'Evitar múltiples pestañas forzando reconexión simultánea y verificar la estabilidad del endpoint SSE/WebSocket local.',
    );
  } else if (
    internetAndHost.resources.streamingStalledCount > 0 ||
    internetAndHost.resources.blockedOrAbortedCount > 0
  ) {
    primaryCause = 'platform_streaming_blocked';
    confidence = 0.88;
    affectedLayer = 'internet_and_host';
    explanation = `El puente MCP local y el Service Worker están sanos, pero se detectaron ${internetAndHost.resources.blockedOrAbortedCount} peticiones bloqueadas/abortadas y ${internetAndHost.resources.streamingStalledCount} streams estancados hacia ${internetAndHost.platformOrigin}.`;
    recommendations.push(
      'Verificar si la plataforma IA aplicó rate-limit (HTTP 429/403) o si la sesión del host requiere refrescarse.',
    );
  } else if (internetAndHost.layerStatus !== 'ok') {
    primaryCause = 'platform_host_degraded';
    confidence = 0.85;
    affectedLayer = 'internet_and_host';
    explanation = `El transporte MCP local funciona correctamente, pero la red hacia ${internetAndHost.platformOrigin} presenta alta latencia o peticiones lentas (>3000ms).`;
    recommendations.push(
      'Revisar la latencia de red hacia la plataforma web; el puente local MCP no es la causa de la lentitud.',
    );
  } else if (extensionChannel.swWakeupDelayed) {
    primaryCause = 'service_worker_wakeup_delayed';
    confidence = 0.87;
    affectedLayer = 'extension_channel';
    explanation = `El Service Worker MV3 tardó ${extensionChannel.pingMs}ms en responder al ping desde el content script, síntoma típico de despertar tras hibernación MV3.`;
    recommendations.push(
      'Mantener activo el heartbeat del cliente MCP para evitar que Chromium suspenda el Service Worker en mitad de un turno.',
    );
  } else if (mcpTransport.splitBrainDetected) {
    primaryCause = 'mcp_split_brain_state';
    confidence = 0.9;
    affectedLayer = 'mcp_transport';
    explanation =
      'El estado de conexión almacenado en la página no coincide con el estado real del Service Worker MV3 (desincronización de eventos).';
    recommendations.push(
      'Ejecutar window.__openmcpNetworkDiagnostics.heal() para resincronizar el estado de conexión MCP.',
    );
  }

  if (mcpTransport.transitionsLast60s > 0 && extensionChannel.swWakeupDelayed) {
    temporalCorrelation = `Correlación detectada: ${mcpTransport.transitionsLast60s} transición(es) MCP en los últimos 60s coinciden con despertar lento del Service Worker (${extensionChannel.pingMs}ms).`;
  } else if (internetAndHost.resources.failedCount > 0 && mcpTransport.reconnectCountLast60s === 0) {
    temporalCorrelation = `Aislamiento confirmado: ${internetAndHost.resources.failedCount} fallo(s) HTTP ocurrieron en el origen de la plataforma sin caída del túnel MCP local.`;
  } else if (mcpTransport.reconnectCountLast60s > 0 && internetAndHost.resources.failedCount === 0) {
    temporalCorrelation = `Aislamiento confirmado: ${mcpTransport.reconnectCountLast60s} reconexión(es) del túnel MCP ocurrieron mientras la red hacia ${internetAndHost.platformOrigin} no registró errores.`;
  }

  if (recommendations.length === 0) {
    recommendations.push(
      'No se requieren acciones correctivas: las tres capas de red y transporte están operativas.',
    );
  }

  const summary =
    status === 'ok'
      ? `Diagnóstico de red OK: ${internetAndHost.summary} · ${extensionChannel.summary} · ${mcpTransport.summary}`
      : `[${status.toUpperCase()}] ${explanation} (${internetAndHost.summary} | ${extensionChannel.summary} | ${mcpTransport.summary})`;

  return {
    status,
    healthScore,
    summary,
    recommendations,
    rootCause: {
      primaryCause,
      confidence,
      affectedLayer,
      explanation,
      temporalCorrelation,
    },
  };
}

/**
 * Ejecuta el autodiagnóstico completo de las tres capas de red del puente.
 */
export async function runBridgeNetworkDiagnostics(
  options?: BridgeNetworkDiagnosticsOptions,
): Promise<BridgeNetworkDiagnosticsReport> {
  const capturedAt = Date.now();

  await hydrateMcpConnectionStateFromChromeStorage();

  const internetAndHost = inspectInternetAndHostLayer({
    slowResourceThresholdMs: options?.slowResourceThresholdMs,
    maxResourceEntries: options?.maxResourceEntries,
  });

  const extensionChannel = await probeExtensionChannelLayer({
    runtimePingTimeoutMs: options?.runtimePingTimeoutMs,
    swWakeupThresholdMs: options?.swWakeupThresholdMs,
  });

  const mcpTransport = inspectMcpTransportLayer(extensionChannel, {
    flappingWindowMs: options?.flappingWindowMs,
    now: capturedAt,
  });

  const synthesis = synthesizeDiagnostics(internetAndHost, extensionChannel, mcpTransport);

  return {
    capturedAt,
    status: synthesis.status,
    healthStatus: synthesis.status,
    overallStatus: synthesis.status,
    healthScore: synthesis.healthScore,
    summary: synthesis.summary,
    recommendations: synthesis.recommendations,
    rootCause: synthesis.rootCause,
    layers: {
      internetAndHost,
      extensionChannel,
      mcpTransport,
    },
    internet: internetAndHost,
    serviceWorkerChannel: extensionChannel,
    mcpConnection: mcpTransport,
  };
}

/**
 * Instantánea síncrona rápida (sin esperar el ping asíncrono) útil para inspectores síncronos.
 */
export function inspectBridgeNetworkQuickSnapshot(
  options?: BridgeNetworkDiagnosticsOptions,
): BridgeNetworkDiagnosticsReport {
  const capturedAt = Date.now();
  const internetAndHost = inspectInternetAndHostLayer({
    slowResourceThresholdMs: options?.slowResourceThresholdMs,
    maxResourceEntries: options?.maxResourceEntries,
  });

  let contextValid = false;
  let extensionId: string | null = null;
  try {
    contextValid = Boolean(typeof chrome !== 'undefined' && chrome.runtime?.id);
    extensionId = chrome?.runtime?.id || null;
  } catch {
    contextValid = false;
  }

  const lastPing =
    recentPingSamplesMs.length > 0 ? recentPingSamplesMs[recentPingSamplesMs.length - 1]! : null;
  const extensionChannel: ExtensionChannelLayerDiagnostic = {
    layerStatus: contextValid ? 'ok' : 'critical',
    contextValid,
    contextInvalidated: !contextValid,
    extensionId,
    reachable: contextValid,
    pingMs: lastPing,
    swWakeupDelayed: Boolean(
      lastPing !== null &&
        lastPing >= (options?.swWakeupThresholdMs ?? DEFAULT_SW_WAKEUP_THRESHOLD_MS),
    ),
    channelZombieSuspected: false,
    backgroundReportedConnected: null,
    backgroundReportedStatus: null,
    lastError: contextValid ? null : 'Extension context invalidated',
    summary: contextValid
      ? `Contexto de extensión activo${lastPing !== null ? ` (último ping ${lastPing}ms)` : ''}.`
      : 'Contexto de extensión invalidado.',
  };

  const mcpTransport = inspectMcpTransportLayer(extensionChannel, {
    flappingWindowMs: options?.flappingWindowMs,
    now: capturedAt,
  });

  const synthesis = synthesizeDiagnostics(internetAndHost, extensionChannel, mcpTransport);

  return {
    capturedAt,
    status: synthesis.status,
    healthStatus: synthesis.status,
    overallStatus: synthesis.status,
    healthScore: synthesis.healthScore,
    summary: synthesis.summary,
    recommendations: synthesis.recommendations,
    rootCause: synthesis.rootCause,
    layers: {
      internetAndHost,
      extensionChannel,
      mcpTransport,
    },
    internet: internetAndHost,
    serviceWorkerChannel: extensionChannel,
    mcpConnection: mcpTransport,
  };
}

/**
 * Ejecuta acciones de autorrecuperación y mitigación no destructivas sobre el transporte
 * de red y el canal hacia el Service Worker MV3.
 */
export async function healBridgeNetwork(
  options?: BridgeNetworkHealOptions,
): Promise<BridgeNetworkHealResult> {
  const actionsTaken: string[] = [];
  const reportBefore = await runBridgeNetworkDiagnostics();
  const now = Date.now();

  try {
    if (
      reportBefore.layers.mcpTransport.splitBrainDetected &&
      reportBefore.layers.extensionChannel.backgroundReportedStatus
    ) {
      const realStatus = reportBefore.layers.extensionChannel.backgroundReportedStatus;
      recordMcpConnectionStateTransition(realStatus, 'split_brain_sync');
      actionsTaken.push(`Estado MCP en página sincronizado con el Service Worker (${realStatus}).`);
    }

    const shouldReconnect =
      options?.forceReconnect ||
      !reportBefore.layers.mcpTransport.isConnected ||
      reportBefore.layers.mcpTransport.zombieTransportSuspected;

    if (shouldReconnect && reportBefore.layers.extensionChannel.contextValid) {
      if (now - lastHealReconnectAt >= HEAL_RECONNECT_COOLDOWN_MS || options?.forceReconnect) {
        lastHealReconnectAt = now;
        recordMcpConnectionStateTransition(
          'reconnecting',
          options?.reason || 'network_self_heal',
        );

        if (typeof document !== 'undefined' && typeof document.dispatchEvent === 'function') {
          document.dispatchEvent(new CustomEvent('mcp:force-reconnect'));
        }

        if (typeof chrome !== 'undefined' && typeof chrome.runtime?.sendMessage === 'function') {
          await new Promise<void>(resolve => {
            const timer = setTimeout(resolve, 2500);
            try {
              chrome.runtime.sendMessage(
                {
                  type: 'mcp:force-reconnect',
                  payload: { reason: options?.reason || 'bridgeNetworkDiagnostics.heal' },
                  origin: 'content',
                  timestamp: Date.now(),
                },
                (resp: any) => {
                  clearTimeout(timer);
                  const connected = Boolean(resp?.payload?.isConnected ?? resp?.isConnected);
                  if (connected) {
                    recordMcpConnectionStateTransition('connected', 'heal_reconnect_ok');
                  }
                  resolve();
                },
              );
            } catch {
              clearTimeout(timer);
              resolve();
            }
          });
        }
        actionsTaken.push('Solicitada reconexión limpia del transporte MCP hacia el Service Worker.');
      } else {
        actionsTaken.push(
          'Reconexión MCP omitida por ventana de enfriamiento antitormenta (protección contra flapping).',
        );
      }
    }

    if (
      typeof performance !== 'undefined' &&
      typeof performance.clearResourceTimings === 'function' &&
      reportBefore.layers.internetAndHost.resources.inspectedCount >= 150
    ) {
      performance.clearResourceTimings();
      actionsTaken.push('Buffer PerformanceResourceTiming compactado para priorizar métricas frescas.');
    }
  } catch (err) {
    actionsTaken.push(
      `Mitigación parcial con aviso: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  if (actionsTaken.length === 0) {
    actionsTaken.push(
      'Verificación de red completada sin anomalías que requieran reconexión forzada.',
    );
  }

  const reportAfter = await runBridgeNetworkDiagnostics();
  return {
    healedAt: Date.now(),
    actionsTaken,
    reportBefore,
    reportAfter,
  };
}

export const mitigateBridgeNetworkAnomaly = healBridgeNetwork;

/**
 * Instala listeners pasivos para registrar automáticamente transiciones de
 * `mcp:connection-state`, cambios online/offline y registrar el objeto global
 * `window.__openmcpNetworkDiagnostics`.
 */
export function registerBridgeNetworkDiagnosticsOnWindow(): void {
  if (typeof window === 'undefined') return;

  (window as any).__openmcpNetworkDiagnostics = {
    inspect: runBridgeNetworkDiagnostics,
    inspectSync: inspectBridgeNetworkQuickSnapshot,
    heal: healBridgeNetwork,
    mitigate: mitigateBridgeNetworkAnomaly,
    recordTransition: recordMcpConnectionStateTransition,
    getHistory: getMcpConnectionHistorySnapshot,
  };

  if (observersAttached) return;
  observersAttached = true;

  try {
    window.addEventListener('mcp:connection-status-changed', (ev: Event) => {
      const detail = (ev as CustomEvent)?.detail ?? {};
      const status =
        detail.status ??
        detail.state ??
        (detail.isConnected === true
          ? 'connected'
          : detail.isConnected === false
            ? 'disconnected'
            : undefined);
      if (status) {
        recordMcpConnectionStateTransition(
          String(status),
          detail.error || 'event:mcp:connection-status-changed',
        );
      }
    });

    window.addEventListener('mcp:connection-state', (ev: Event) => {
      const detail = (ev as CustomEvent)?.detail ?? {};
      const status = detail.status ?? detail.state;
      if (status) {
        recordMcpConnectionStateTransition(
          String(status),
          detail.reason || 'event:mcp:connection-state',
        );
      }
    });

    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('mcp:force-reconnect', () => {
        recordMcpConnectionStateTransition('reconnecting', 'event:mcp:force-reconnect');
      });
    }

    if (typeof chrome !== 'undefined' && chrome.runtime?.onMessage?.addListener) {
      chrome.runtime.onMessage.addListener((message: any) => {
        try {
          if (
            message?.type === 'connection:status-changed' ||
            message?.type === 'mcp:connection-status-changed'
          ) {
            const payload = message.payload ?? {};
            const status =
              payload.status ??
              (typeof payload.isConnected === 'boolean'
                ? payload.isConnected
                  ? 'connected'
                  : 'disconnected'
                : undefined);
            if (status) {
              recordMcpConnectionStateTransition(
                String(status),
                payload.error || `runtime:${message.type}`,
              );
            }
          }
        } catch {
          // Ignorar errores en listener pasivo
        }
      });
    }

    const currentWinStatus = (window as any).__mcpConnectionStatus;
    if (typeof currentWinStatus === 'string') {
      lastKnownWindowMcpStatus = currentWinStatus;
      recordMcpConnectionStateTransition(currentWinStatus, 'initial_window_status');
    }
    window.setInterval(() => {
      try {
        const nextStatus = (window as any).__mcpConnectionStatus;
        if (typeof nextStatus === 'string' && nextStatus !== lastKnownWindowMcpStatus) {
          lastKnownWindowMcpStatus = nextStatus;
          recordMcpConnectionStateTransition(nextStatus, 'window_status_poll');
        }
      } catch {
        // Ignorar
      }
    }, 2000);
  } catch {
    // Nunca romper la inicialización de la página
  }
}

if (typeof window !== 'undefined') {
  registerBridgeNetworkDiagnosticsOnWindow();
}
