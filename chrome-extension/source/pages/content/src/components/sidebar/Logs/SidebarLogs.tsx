import React, { useState, useEffect, useMemo, useCallback } from 'react';
import {
  clearSidebarLogs,
  getSidebarLogs,
  subscribeSidebarLogs,
  type SidebarDiagnosticLogEntry,
} from '@extension/shared/lib/execution-diagnostics';
import {
  getLatestBridgeHealth,
  inspectBridgeHealth,
  runBridgeSelfHeal,
  subscribeBridgeHealth,
  type BridgeHealthReport,
  type ComponentDiagnosticCheck,
} from '@src/services/bridgeSelfDiagnostics';
import { useConnectionStore } from '@src/stores/connection.store';
import { Button } from '@src/components/ui/button';
import { cn } from '@src/lib/utils';

interface SidebarLogsProps {
  isActive?: boolean;
}

type LogLevel = SidebarDiagnosticLogEntry['level'];
type PanelTab = 'diagnostics' | 'activity';

const LEVEL_BADGE_STYLES: Record<LogLevel, string> = {
  info: 'bg-blue-500/10 text-blue-700 dark:text-blue-300 border-blue-500/20',
  warn: 'bg-amber-500/15 text-amber-800 dark:text-amber-300 border-amber-500/30',
  error: 'bg-rose-500/15 text-rose-800 dark:text-rose-300 border-rose-500/30',
};

const EVENT_HUMAN_LABELS: Record<string, string> = {
  BRIDGE_SELF_HEAL: 'Autorreparación',
  AUTO_EXECUTION_SKIPPED: 'Autoejecución omitida',
  AUTO_EXECUTION_CLAIM_RESULT: 'Autoejecución',
  AUTO_EXECUTE_TRIGGERED: 'Autoejecución disparada',
  AUTO_INSERT_TRIGGERED: 'Inserción automática',
  AUTO_SUBMIT_TRIGGERED: 'Envío automático',
  TOOL_CALL_DETECTED: 'Herramienta detectada',
  TOOL_EXECUTION_STARTED: 'Ejecutando herramienta',
  TOOL_EXECUTION_COMPLETED: 'Herramienta completada',
  TOOL_EXECUTION_FAILED: 'Error en herramienta',
  STREAM_STALLED: 'Stream estancado',
};

const COMPACT_COMPONENT_NAMES: Record<ComponentDiagnosticCheck['id'], string> = {
  network_mcp: 'Red y Puente MCP',
  ui_mounts: 'Interfaz en Página (Sidebar y Botón)',
  composer_submit: 'Caja de Texto y Botón de Envío',
  call_observer: 'Detector de Llamadas a Herramientas',
  auto_execution: 'Autoejecución de Tarjetas',
  storage_quota: 'Almacenamiento Local',
};

const formatTime = (timestamp: string | number): string => {
  try {
    const d = new Date(timestamp);
    return d.toLocaleTimeString([], { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' });
  } catch {
    return String(timestamp);
  }
};

const humanizeEventName = (event: string): string => {
  if (EVENT_HUMAN_LABELS[event]) return EVENT_HUMAN_LABELS[event];
  return event
    .toLowerCase()
    .replace(/_/g, ' ')
    .replace(/^\w/, c => c.toUpperCase());
};

const getShortComponentStatusLabel = (comp: ComponentDiagnosticCheck): string => {
  if (comp.status === 'ok') {
    switch (comp.id) {
      case 'network_mcp':
        return 'Conectado';
      case 'ui_mounts':
        return 'Montado';
      case 'composer_submit':
        return 'Listo';
      case 'call_observer':
        return 'Activo';
      case 'auto_execution':
        return 'Operativa';
      case 'storage_quota':
        return 'Normal';
      default:
        return 'Correcto';
    }
  }
  return comp.status === 'warning' ? 'Revisar' : 'Con fallo';
};

export const SidebarLogs: React.FC<SidebarLogsProps> = ({ isActive = true }) => {
  const [activeSubTab, setActiveSubTab] = useState<PanelTab>('diagnostics');
  const [logs, setLogs] = useState<SidebarDiagnosticLogEntry[]>(() => getSidebarLogs());
  const [filter, setFilter] = useState<'all' | LogLevel>('all');
  const [healthReport, setHealthReport] = useState<BridgeHealthReport | null>(null);
  const [isHealing, setIsHealing] = useState(false);
  const [healFeedback, setHealFeedback] = useState<{
    text: string;
    tone: 'ok' | 'warning';
  } | null>(null);
  const [expandedComponents, setExpandedComponents] = useState<Record<string, boolean>>({});
  const [expandedLogIds, setExpandedLogIds] = useState<Record<string, boolean>>({});
  const [showHistoryDetails, setShowHistoryDetails] = useState(false);

  const serverConfig = useConnectionStore(state => state.serverConfig);
  const connectionError = useConnectionStore(state => state.error);

  const automationState = (typeof window !== 'undefined' && (window as any).__mcpAutomationState) || {
    autoInsert: false,
    autoSubmit: false,
    autoExecute: false,
  };

  // Manual "refresh" buttons only: an explicit, fresh inspection. Automatic updates come from the watchdog's published
  // report (see the subscription below); the connection state is published by the Sidebar via setBridgeConnectionState.
  const refreshHealth = useCallback(() => {
    try {
      setHealthReport(inspectBridgeHealth(undefined, { force: true }));
    } catch {
      // Never break UI on diagnostic probe
    }
  }, []);

  const handleSafeHeal = useCallback(async () => {
    setIsHealing(true);
    setHealFeedback(null);
    try {
      const res = await runBridgeSelfHeal({ reason: 'sidebar_diagnostic_button' });
      setHealthReport(res.reportAfter);
      const summary = res.outcomeSummary || res.actionsTaken.join(' · ');
      setHealFeedback({
        text: summary,
        tone: res.reportAfter.overallStatus === 'ok' ? 'ok' : 'warning',
      });
    } catch {
      setHealFeedback({
        text: 'No se pudo completar la verificación automática en este momento.',
        tone: 'warning',
      });
    } finally {
      setIsHealing(false);
    }
  }, []);

  useEffect(() => {
    if (!isActive) return;
    setLogs(getSidebarLogs());
    // Paint right away with the watchdog's latest report; only before its first tick (~1.6s after boot) is one on-demand inspection needed.
    try {
      setHealthReport(getLatestBridgeHealth() ?? inspectBridgeHealth());
    } catch {
      // Never break UI on diagnostic probe
    }
    // Subscribed only while the panel is active: a closed panel costs nothing and never inspects the DOM on its own.
    const unsubscribeHealth = subscribeBridgeHealth(report => setHealthReport(report));
    const unsubscribeLogs = subscribeSidebarLogs(() => {
      setLogs(getSidebarLogs());
    });
    return () => {
      unsubscribeHealth();
      unsubscribeLogs();
    };
  }, [isActive]);

  const toggleComponentExpand = (id: string) => {
    setExpandedComponents(prev => ({ ...prev, [id]: !prev[id] }));
  };

  const toggleLogDetails = (id: string) => {
    setExpandedLogIds(prev => ({ ...prev, [id]: !prev[id] }));
  };

  // Clean out legacy noisy watchdog entries (0 blocks unlocked, 0 rendered) so the activity log stays meaningful
  const meaningfulLogs = useMemo(() => {
    return logs.filter(entry => {
      if (
        entry.event === 'BRIDGE_SELF_HEAL' &&
        entry.summary.includes('0 bloque(s) desbloqueados, 0 renderizados')
      ) {
        return false;
      }
      return true;
    });
  }, [logs]);

  const filteredLogs = useMemo(() => {
    const list = filter === 'all' ? meaningfulLogs : meaningfulLogs.filter(entry => entry.level === filter);
    return [...list].reverse();
  }, [meaningfulLogs, filter]);

  const sortedComponents = useMemo(() => {
    if (!healthReport?.components) return [];
    const weight = (s: ComponentDiagnosticCheck['status']) => (s === 'error' ? 0 : s === 'warning' ? 1 : 2);
    return [...healthReport.components].sort((a, b) => weight(a.status) - weight(b.status));
  }, [healthReport]);

  const activeIssues = healthReport?.issues || [];
  const hasAutoHealableIssue = activeIssues.some(i => i.canAutoHeal);
  const errorOrWarnLogCount = useMemo(
    () => meaningfulLogs.filter(l => l.level === 'error' || l.level === 'warn').length,
    [meaningfulLogs],
  );

  return (
    <div className="flex h-full flex-col bg-white dark:bg-slate-900 text-slate-800 dark:text-slate-200 rounded-lg border border-slate-200 dark:border-slate-800 overflow-hidden">
      {/* Top Segmented Switcher: Clear separation between Present Diagnosis and Past Activity Log */}
      <div className="border-b border-slate-200 dark:border-slate-800 bg-slate-50/80 dark:bg-slate-800/50 p-2 flex-shrink-0">
        <div className="grid grid-cols-2 gap-1 rounded-lg bg-slate-200/70 dark:bg-slate-900/80 p-1">
          <button
            type="button"
            onClick={() => setActiveSubTab('diagnostics')}
            className={cn(
              'flex items-center justify-center gap-1.5 rounded-md py-1.5 px-2 text-xs font-semibold transition-all',
              activeSubTab === 'diagnostics'
                ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 shadow-sm'
                : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200',
            )}>
            <span
              className={cn(
                'h-2 w-2 rounded-full',
                !healthReport || healthReport.overallStatus === 'ok'
                  ? 'bg-emerald-500'
                  : healthReport.overallStatus === 'warning'
                    ? 'bg-amber-500'
                    : 'bg-rose-500',
              )}
            />
            <span>Diagnóstico</span>
            {activeIssues.length > 0 && (
              <span
                className={cn(
                  'ml-0.5 rounded-full px-1.5 py-0.2 text-[10px] font-bold',
                  healthReport?.overallStatus === 'error'
                    ? 'bg-rose-500/20 text-rose-700 dark:text-rose-300'
                    : 'bg-amber-500/20 text-amber-700 dark:text-amber-300',
                )}>
                {activeIssues.length}
              </span>
            )}
          </button>

          <button
            type="button"
            onClick={() => setActiveSubTab('activity')}
            className={cn(
              'flex items-center justify-center gap-1.5 rounded-md py-1.5 px-2 text-xs font-semibold transition-all',
              activeSubTab === 'activity'
                ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 shadow-sm'
                : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200',
            )}>
            <span>Historial (Logs)</span>
            <span className="rounded-full bg-slate-200 dark:bg-slate-700 px-1.5 py-0.2 text-[10px] font-medium text-slate-700 dark:text-slate-300">
              {meaningfulLogs.length}
            </span>
            {errorOrWarnLogCount > 0 && (
              <span className="h-1.5 w-1.5 rounded-full bg-amber-500" title={`${errorOrWarnLogCount} aviso(s) o error(es)`} />
            )}
          </button>
        </div>
      </div>

      {/* TAB 1: DIAGNÓSTICO DE SALUD (Present state, clear conclusions, surgical self-heal) */}
      {activeSubTab === 'diagnostics' && (
        <div className="flex-1 overflow-y-auto p-3 space-y-3">
          {/* Hero Summary Card */}
          {(!healthReport || healthReport.overallStatus === 'ok') ? (
            <div className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 p-3 space-y-2">
              <div className="flex items-start justify-between gap-2">
                <div className="flex items-center gap-2">
                  <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-emerald-500 text-white text-xs font-bold">
                    ✓
                  </span>
                  <div>
                    <div className="text-xs font-bold text-emerald-950 dark:text-emerald-100">
                      Todo funciona correctamente
                    </div>
                    <div className="text-[11px] text-emerald-800 dark:text-emerald-200/90">
                      Puente MCP conectado, detector de herramientas activo y sin bloqueos en la página.
                    </div>
                  </div>
                </div>
              </div>
              <div className="flex items-center justify-between pt-1 border-t border-emerald-500/20 text-[10px] text-emerald-800 dark:text-emerald-300">
                <span>
                  Auto-Ejecución: <strong>{automationState.autoExecute ? 'Activada' : 'Manual'}</strong> · Revisado {healthReport ? formatTime(healthReport.capturedAt) : 'ahora'}
                </span>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={refreshHealth}
                  className="h-6 px-2 text-[10px] border-emerald-500/40 bg-white/70 dark:bg-slate-900/60 hover:bg-white">
                  Verificar ahora
                </Button>
              </div>
            </div>
          ) : (
            <div
              className={cn(
                'rounded-lg border p-3 space-y-2.5',
                healthReport.overallStatus === 'error'
                  ? 'border-rose-500/40 bg-rose-500/10'
                  : 'border-amber-500/40 bg-amber-500/10',
              )}>
              <div className="flex items-start justify-between gap-2">
                <div className="flex items-center gap-2">
                  <span
                    className={cn(
                      'flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-white text-xs font-bold',
                      healthReport.overallStatus === 'error' ? 'bg-rose-500' : 'bg-amber-500',
                    )}>
                    !
                  </span>
                  <div>
                    <div className="text-xs font-bold text-slate-900 dark:text-slate-100">
                      {activeIssues.length === 1
                        ? '1 problema detectado en la instancia'
                        : `${activeIssues.length} problemas detectados en la instancia`}
                    </div>
                    <div className="text-[11px] text-slate-600 dark:text-slate-300">
                      Revisa la causa abajo o usa la reparación automática si aplica.
                    </div>
                  </div>
                </div>
              </div>

              {/* Explicit, human-readable list of active issues */}
              <div className="space-y-1.5">
                {activeIssues.map((issue, idx) => (
                  <div
                    key={`${issue.code}-${idx}`}
                    className="rounded-md border border-slate-200/80 dark:border-slate-700/80 bg-white/90 dark:bg-slate-900/80 p-2 text-[11px]">
                    <div className="flex items-center justify-between gap-1 font-semibold text-slate-800 dark:text-slate-100">
                      <span>{issue.title}</span>
                      <span
                        className={cn(
                          'rounded px-1.5 py-0.5 text-[9px] font-medium',
                          issue.canAutoHeal
                            ? 'bg-indigo-500/15 text-indigo-700 dark:text-indigo-300'
                            : 'bg-slate-200 dark:bg-slate-800 text-slate-600 dark:text-slate-400',
                        )}>
                        {issue.canAutoHeal ? 'Autorreparable' : 'Aviso externo'}
                      </span>
                    </div>
                    <div className="mt-0.5 text-[10px] text-slate-600 dark:text-slate-300 leading-relaxed">
                      {issue.detail}
                    </div>
                  </div>
                ))}
              </div>

              <div className="flex items-center justify-end gap-1.5 pt-1">
                <Button
                  variant="outline"
                  size="sm"
                  onClick={refreshHealth}
                  className="h-7 px-2.5 text-[11px]">
                  Actualizar
                </Button>
                <Button
                  variant="default"
                  size="sm"
                  disabled={isHealing}
                  onClick={handleSafeHeal}
                  className="h-7 px-3 text-[11px] bg-indigo-600 hover:bg-indigo-700 text-white">
                  {isHealing
                    ? 'Reparando...'
                    : hasAutoHealableIssue
                      ? 'Reparar automáticamente'
                      : 'Intentar reparar'}
                </Button>
              </div>
            </div>
          )}

          {/* Action Feedback Banner (Human-readable outcome, no raw JSON) */}
          {healFeedback && (
            <div
              className={cn(
                'rounded-md border px-2.5 py-2 text-[11px] flex items-start justify-between gap-2',
                healFeedback.tone === 'ok'
                  ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-900 dark:text-emerald-200'
                  : 'border-amber-500/30 bg-amber-500/10 text-amber-900 dark:text-amber-200',
              )}>
              <div className="leading-relaxed">
                <span className="font-semibold">Resultado: </span>
                {healFeedback.text}
              </div>
              <button
                type="button"
                onClick={() => setHealFeedback(null)}
                className="text-[10px] opacity-70 hover:opacity-100 shrink-0 font-bold px-1">
                ✕
              </button>
            </div>
          )}

          {/* 6 System Components: Healthy ones are clean 1-line rows; failing ones auto-expand */}
          <div className="space-y-1.5">
            <div className="flex items-center justify-between px-0.5">
              <span className="text-[11px] font-semibold text-slate-700 dark:text-slate-300">
                Estado por componente
              </span>
              <span className="text-[10px] text-slate-400 dark:text-slate-500">
                Clic en una fila para ver detalle
              </span>
            </div>

            <div className="space-y-1">
              {sortedComponents.map(comp => {
                const isExpanded = Boolean(expandedComponents[comp.id] || comp.status !== 'ok');
                const displayName = COMPACT_COMPONENT_NAMES[comp.id] || comp.name;
                return (
                  <div
                    key={comp.id}
                    className={cn(
                      'rounded-md border transition-colors',
                      comp.status === 'ok'
                        ? 'border-slate-200/80 dark:border-slate-800 bg-slate-50/50 dark:bg-slate-800/30'
                        : comp.status === 'warning'
                          ? 'border-amber-500/40 bg-amber-500/5'
                          : 'border-rose-500/40 bg-rose-500/5',
                    )}>
                    <button
                      type="button"
                      onClick={() => toggleComponentExpand(comp.id)}
                      className="w-full flex items-center justify-between gap-2 px-2.5 py-2 text-left text-[11px] hover:bg-slate-100/60 dark:hover:bg-slate-800/60 rounded-md">
                      <div className="flex items-center gap-2 min-w-0">
                        <span
                          className={cn(
                            'flex h-4 w-4 shrink-0 items-center justify-center rounded-full text-[10px] font-bold',
                            comp.status === 'ok'
                              ? 'bg-emerald-500/20 text-emerald-700 dark:text-emerald-300'
                              : comp.status === 'warning'
                                ? 'bg-amber-500/20 text-amber-700 dark:text-amber-300'
                                : 'bg-rose-500/20 text-rose-700 dark:text-rose-300',
                          )}>
                          {comp.status === 'ok' ? '✓' : '!'}
                        </span>
                        <span className="font-medium text-slate-800 dark:text-slate-200 truncate">
                          {displayName}
                        </span>
                      </div>
                      <div className="flex items-center gap-1.5 shrink-0">
                        <span
                          className={cn(
                            'text-[10px] font-medium',
                            comp.status === 'ok'
                              ? 'text-emerald-600 dark:text-emerald-400'
                              : comp.status === 'warning'
                                ? 'text-amber-600 dark:text-amber-400'
                                : 'text-rose-600 dark:text-rose-400',
                          )}>
                          {getShortComponentStatusLabel(comp)}
                        </span>
                        <span className="text-[10px] text-slate-400">{isExpanded ? '▴' : '▾'}</span>
                      </div>
                    </button>

                    {isExpanded && (
                      <div className="px-2.5 pb-2.5 pt-1 border-t border-slate-200/60 dark:border-slate-800/60 space-y-1.5 text-[10px]">
                        <div className="text-slate-700 dark:text-slate-300 leading-relaxed">
                          {comp.summary}
                        </div>
                        {comp.historicalContrast && (
                          <div className="text-indigo-700 dark:text-indigo-300 bg-indigo-500/10 rounded px-2 py-1">
                            {comp.historicalContrast}
                          </div>
                        )}
                        {comp.details && comp.details.length > 0 && (
                          <div className="flex flex-wrap gap-1 pt-0.5">
                            {comp.details.map((item, i) => (
                              <span
                                key={i}
                                className="rounded bg-slate-200/70 dark:bg-slate-800 px-1.5 py-0.5 text-[9px] font-mono text-slate-600 dark:text-slate-400">
                                {item}
                              </span>
                            ))}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </div>

          {/* Compact Historical Contrast Footer */}
          {healthReport?.historicalContrast && (
            <div className="rounded-md border border-slate-200 dark:border-slate-800 bg-slate-50/60 dark:bg-slate-800/30 p-2.5 text-[10px]">
              <button
                type="button"
                onClick={() => setShowHistoryDetails(prev => !prev)}
                className="w-full flex items-center justify-between text-left font-semibold text-slate-700 dark:text-slate-300">
                <span>Memoria comparativa de sesiones</span>
                <span className="text-slate-400">{showHistoryDetails ? '▴' : '▾'}</span>
              </button>
              <div className="mt-1 text-slate-600 dark:text-slate-400 leading-relaxed">
                {healthReport.historicalContrast.contrastConclusion}
              </div>
              {showHistoryDetails && (
                <div className="mt-1.5 pt-1.5 border-t border-slate-200 dark:border-slate-700 flex flex-wrap gap-2 text-[9px] text-slate-500 dark:text-slate-400">
                  <span>Recargas en esta charla: {healthReport.historicalContrast.reloadCountForConversation}</span>
                  <span>·</span>
                  <span>Instancias comparadas: {healthReport.historicalContrast.totalRecordedInstanceLaunches}</span>
                  <span>·</span>
                  <span>Instancias sanas: {healthReport.historicalContrast.healthyLaunchesOnHost}</span>
                </div>
              )}
            </div>
          )}

          {connectionError && (
            <div className="rounded-md border border-rose-500/30 bg-rose-500/10 px-2.5 py-1.5 text-[10px] text-rose-700 dark:text-rose-300">
              <strong>Detalle de conexión:</strong> {connectionError}
            </div>
          )}
        </div>
      )}

      {/* TAB 2: HISTORIAL DE ACTIVIDAD (Chronological event log, clean cards, no raw JSON dumps) */}
      {activeSubTab === 'activity' && (
        <div className="flex-1 flex flex-col min-h-0">
          <div className="flex items-center justify-between gap-1 border-b border-slate-200 dark:border-slate-800 px-3 py-2 flex-shrink-0">
            <div className="flex items-center gap-1">
              {(['all', 'info', 'warn', 'error'] as const).map(lvl => {
                const labels: Record<typeof lvl, string> = {
                  all: 'Todos',
                  info: 'Info',
                  warn: 'Avisos',
                  error: 'Errores',
                };
                return (
                  <button
                    key={lvl}
                    type="button"
                    onClick={() => setFilter(lvl)}
                    className={cn(
                      'rounded px-2 py-0.5 text-[10px] font-medium transition-colors',
                      filter === lvl
                        ? 'bg-indigo-600 text-white'
                        : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-700',
                    )}>
                    {labels[lvl]}
                  </button>
                );
              })}
            </div>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                clearSidebarLogs();
                setLogs([]);
              }}
              className="h-6 px-2 text-[10px] text-slate-500 hover:text-slate-800 dark:hover:text-slate-200">
              Limpiar
            </Button>
          </div>

          <div className="flex-1 overflow-y-auto p-2.5 space-y-1.5">
            {filteredLogs.length === 0 ? (
              <div className="flex h-40 flex-col items-center justify-center text-center text-xs text-slate-400 dark:text-slate-500 px-4">
                <span>No hay eventos registrados con este filtro.</span>
                <span className="text-[10px] mt-1">
                  Aquí aparecerán cronológicamente las herramientas ejecutadas, envíos automáticos y eventos del puente.
                </span>
              </div>
            ) : (
              filteredLogs.map(entry => {
                const hasDetails = Boolean(entry.details && Object.keys(entry.details).length > 0);
                const isDetailsOpen = Boolean(expandedLogIds[entry.id]);
                return (
                  <div
                    key={entry.id}
                    className={cn(
                      'rounded-md border px-2.5 py-2 text-[11px] transition-colors',
                      LEVEL_BADGE_STYLES[entry.level],
                    )}>
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-semibold tracking-tight">
                        {humanizeEventName(entry.event)}
                      </span>
                      <div className="flex items-center gap-1.5 shrink-0">
                        {hasDetails && (
                          <button
                            type="button"
                            onClick={() => toggleLogDetails(entry.id)}
                            className="text-[9px] underline opacity-75 hover:opacity-100">
                            {isDetailsOpen ? 'Ocultar datos' : 'Ver datos'}
                          </button>
                        )}
                        <span className="text-[10px] opacity-75 font-mono">
                          {formatTime(entry.timestamp)}
                        </span>
                      </div>
                    </div>
                    <div className="mt-0.5 text-[11px] leading-relaxed break-words">
                      {entry.summary}
                    </div>
                    {hasDetails && isDetailsOpen && entry.details && (
                      <div className="mt-1.5 pt-1.5 border-t border-current/15 flex flex-wrap gap-1.5 text-[10px]">
                        {Object.entries(entry.details).map(([k, v]) => (
                          <span
                            key={k}
                            className="rounded bg-black/5 dark:bg-white/10 px-1.5 py-0.5 font-mono text-[9px]">
                            {k}: {typeof v === 'object' ? JSON.stringify(v) : String(v)}
                          </span>
                        ))}
                      </div>
                    )}
                  </div>
                );
              })
            )}
          </div>
        </div>
      )}
    </div>
  );
};

export default SidebarLogs;
