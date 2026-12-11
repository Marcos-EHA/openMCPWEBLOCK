export const EXECUTION_DIAGNOSTIC_BUILD_MARKER =
  'openmcpweblock-source-dist-background-visibility-20261008-01';

export const EXECUTION_DIAGNOSTICS_ENABLED = false;

export interface SidebarDiagnosticLogEntry {
  id: number;
  timestamp: string;
  level: 'info' | 'warn' | 'error';
  category: 'auto-exec' | 'tool' | 'connection' | 'system';
  event: string;
  summary: string;
  details?: Record<string, unknown>;
}

const MAX_IN_MEMORY_LOGS = 120;
let nextLogId = 1;

function getGlobalLogStore(): {
  entries: SidebarDiagnosticLogEntry[];
  listeners: Set<() => void>;
} {
  const root = (typeof window !== 'undefined' ? window : globalThis) as any;
  if (!root.__mcpSidebarLogStore) {
    root.__mcpSidebarLogStore = {
      entries: [] as SidebarDiagnosticLogEntry[],
      listeners: new Set<() => void>(),
    };
  }
  return root.__mcpSidebarLogStore;
}

export function pushSidebarLog(
  entry: Omit<SidebarDiagnosticLogEntry, 'id' | 'timestamp'>,
): void {
  try {
    const store = getGlobalLogStore();
    store.entries.push({
      id: nextLogId++,
      timestamp: new Date().toISOString(),
      ...entry,
    });
    if (store.entries.length > MAX_IN_MEMORY_LOGS) {
      store.entries.splice(0, store.entries.length - MAX_IN_MEMORY_LOGS);
    }
    if (store.listeners.size > 0) {
      store.listeners.forEach(listener => {
        try {
          listener();
        } catch {
          // Ignore listener errors
        }
      });
    }
  } catch {
    // Never break execution for logging
  }
}

export function getSidebarLogs(): SidebarDiagnosticLogEntry[] {
  return [...getGlobalLogStore().entries];
}

export function clearSidebarLogs(): void {
  const store = getGlobalLogStore();
  store.entries.length = 0;
  store.listeners.forEach(listener => {
    try {
      listener();
    } catch {
      // Ignore
    }
  });
}

export function subscribeSidebarLogs(listener: () => void): () => void {
  const store = getGlobalLogStore();
  store.listeners.add(listener);
  return () => {
    store.listeners.delete(listener);
  };
}

const TRACE_STORAGE_PREFIX = 'mcp:execution-diagnostic:v1:';
const TRACE_SLOT_COUNT = 256;
const TRACE_MAX_BYTES = 4096;
const TRACE_RESERVED_BYTES = 2 * 1024 * 1024;
let nextTraceSlot = Math.floor(Math.random() * TRACE_SLOT_COUNT);

export async function persistExecutionDiagnostic(record: Record<string, unknown>): Promise<boolean> {
  const serialized = JSON.stringify(record);
  if (new TextEncoder().encode(serialized).byteLength > TRACE_MAX_BYTES) return false;
  const storage = chrome.storage.local;
  const used = await storage.getBytesInUse(null);
  const quota = storage.QUOTA_BYTES ?? 10 * 1024 * 1024;
  if (used + TRACE_MAX_BYTES > quota - TRACE_RESERVED_BYTES) return false;
  const slot = nextTraceSlot;
  nextTraceSlot = (nextTraceSlot + 1) % TRACE_SLOT_COUNT;
  await storage.set({ [`${TRACE_STORAGE_PREFIX}slot-${slot}`]: record });
  return true;
}

type DiagnosticValue = string | number | boolean | string[] | null | undefined;

const IMPORTANT_MEMORY_EVENTS = new Set([
  'AUTO_EXECUTION_SCHEDULED',
  'AUTO_EXECUTION_SKIPPED',
  'AUTO_EXECUTION_TRIGGERED',
  'AUTO_EXECUTION_CLAIM_RESULT',
  'EXECUTE_BUTTON_CLICKED',
  'EXECUTION_RESULT_DELIVERED',
  'EXECUTION_FAILED',
]);

export function recordExecutionDiagnostic(
  operation: string,
  fields: Record<string, DiagnosticValue> = {},
): void {
  if (IMPORTANT_MEMORY_EVENTS.has(operation)) {
    const tool = fields.toolName ? String(fields.toolName) : '';
    const callId = fields.callId ? `#${fields.callId}` : '';
    const reason = fields.reason ? ` (${fields.reason})` : '';
    const isWarn = operation === 'AUTO_EXECUTION_SKIPPED' && fields.reason !== 'disabled_by_settings';
    const isError = operation === 'EXECUTION_FAILED';
    pushSidebarLog({
      level: isError ? 'error' : isWarn ? 'warn' : 'info',
      category: operation.startsWith('AUTO_EXECUTION') ? 'auto-exec' : 'tool',
      event: operation,
      summary: `${operation}${tool ? ` · ${tool}` : ''}${callId}${reason}`,
      details: fields as Record<string, unknown>,
    });
  }

  if (!EXECUTION_DIAGNOSTICS_ENABLED) return;
  if (typeof chrome === 'undefined') return;

  try {
    if (!chrome.storage?.local) return;
    const record = {
      timestamp: new Date().toISOString(),
      event: operation,
      extensionId: chrome.runtime?.id ?? 'unknown',
      manifestVersion: chrome.runtime?.getManifest?.()?.version ?? 'unknown',
      buildMarker: EXECUTION_DIAGNOSTIC_BUILD_MARKER,
      ...fields,
    };
    void persistExecutionDiagnostic(record);
  } catch {
    // Ignore
  }
}
