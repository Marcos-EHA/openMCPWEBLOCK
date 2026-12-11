import { describe, expect, it, beforeEach, afterEach } from 'bun:test';
import {
  analyzeBridgeFluidity,
  BridgeFluidityAnalyzer,
  reconstructTurnTimelines,
  sanitizeDiagnosticEntry,
  type ExecutionDiagnosticEntry,
  type TurnPhaseMetricEntry,
  type FluidityPhaseMetricsSnapshot,
} from './BridgeFluidityAnalyzer';

// Ensure minimal window exists before dynamically importing content-script diagnostics
if (typeof (globalThis as Record<string, unknown>).window === 'undefined') {
  (globalThis as Record<string, unknown>).window = {
    location: { href: 'https://chat.openai.com/', hostname: 'chat.openai.com' },
    setInterval: globalThis.setInterval.bind(globalThis),
    clearInterval: globalThis.clearInterval.bind(globalThis),
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => true,
  };
}

const {
  getBridgeFluidityReport,
  recordTurnPhaseMetric,
  recordComposerInsertionAttempt,
  mitigateBridgeFluidityFriction,
  resetBridgeFluidityState,
  getTurnPhaseMetricsHistory,
  startBridgeFluidityMonitoring,
  stopBridgeFluidityMonitoring,
} = await import('../../../chrome-extension/source/pages/content/src/services/bridgeFluidityDiagnostics');

describe('BridgeFluidityAnalyzer', () => {
  it('returns an ok report with high fluidityScore when all turn stages are fast and healthy', () => {
    const baseTs = 1_700_000_000_000;
    const entries: ExecutionDiagnosticEntry[] = [
      { timestamp: baseTs, event: 'CALL_BLOCK_CLOSED', callId: '1', toolName: 'Read' },
      { timestamp: baseTs + 45, event: 'FUNCTION_CARD_RENDERED', callId: '1', durationMs: 45 },
      { timestamp: baseTs + 220, event: 'AUTO_EXECUTION_TRIGGERED', callId: '1', durationMs: 175 },
      { timestamp: baseTs + 400, event: 'EXECUTION_COMPLETION', callId: '1' },
      { timestamp: baseTs + 460, event: 'RESULT_INSERTION_SUCCEEDED', callId: '1', durationMs: 60 },
      { timestamp: baseTs + 540, event: 'AUTO_SUBMIT_RESULT', callId: '1', success: true, durationMs: 80 },
    ];

    const report = analyzeBridgeFluidity(entries);

    expect(report.status).toBe('ok');
    expect(report.fluidityScore).toBeGreaterThanOrEqual(85);
    expect(report.bottlenecks).toHaveLength(0);
    expect(report.phaseLatencies.callToCardRenderMs.lastMs).toBe(45);
    expect(report.phaseLatencies.cardToAutoExecuteMs.lastMs).toBe(175);
    expect(report.phaseLatencies.resultToComposerMs.lastMs).toBe(60);
    expect(report.phaseLatencies.composerToSubmitMs.lastMs).toBe(80);
    expect(report.callToCardRenderMs).toBe(45);
    expect(report.cardToAutoExecuteMs).toBe(175);
    expect(report.resultToComposerMs).toBe(60);
    expect(report.composerToSubmitMs).toBe(80);
    expect(report.diagnosisEs).toContain('saludable');
  });

  it('identifies slow_composer_insertion and prosemirror_react_state_desync when composer retries and submit lags', () => {
    const baseTs = 1_700_000_100_000;
    const entries: ExecutionDiagnosticEntry[] = [
      { timestamp: baseTs, event: 'EXECUTION_COMPLETION', callId: '10' },
      { timestamp: baseTs + 300, event: 'RESULT_INSERTION_STARTED', callId: '10', retryCount: 2 },
      { timestamp: baseTs + 1450, event: 'RESULT_INSERTION_SUCCEEDED', callId: '10', durationMs: 1150 },
      { timestamp: baseTs + 3400, event: 'AUTO_SUBMIT_RESULT', callId: '10', success: true, durationMs: 1950 },
    ];

    const snapshot: FluidityPhaseMetricsSnapshot = {
      composerInsertionRetries: 2,
      composerInsertionFailures: 1,
      sendButtonStuckDisabled: true,
      composerStateDesyncSuspected: true,
    };

    const report = analyzeBridgeFluidity(entries, snapshot);
    const codes = report.bottleneckCodes;

    expect(codes).toContain('slow_composer_insertion');
    expect(codes).toContain('prosemirror_react_state_desync');
    expect(codes).toContain('slow_submit_transition');
    expect(report.status).not.toBe('ok');
    expect(report.fluidityScore).toBeLessThan(80);
    expect(report.rootCauseSummary.primaryCode).toBeDefined();
    expect(report.mitigationPlan.length).toBeGreaterThan(0);
    expect(report.mitigationPlan.every((m) => m.nonDestructive)).toBe(true);
  });

  it('identifies background_tab_throttling when timer drift is high and visibility is hidden', () => {
    const baseTs = 1_700_000_200_000;
    const entries: ExecutionDiagnosticEntry[] = [
      { timestamp: baseTs, event: 'CALL_BLOCK_CLOSED', callId: '20', visibilityState: 'hidden' },
      { timestamp: baseTs + 2400, event: 'AUTO_EXECUTION_TRIGGERED', callId: '20', durationMs: 2400 },
    ];

    const snapshot: FluidityPhaseMetricsSnapshot = {
      visibilityState: 'hidden',
      hiddenDurationMs: 12_000,
      maxTimerDriftMs: 980,
      timerDriftMs: 980,
    };

    const report = analyzeBridgeFluidity(entries, snapshot);
    const codes = report.bottleneckCodes;

    expect(codes).toContain('auto_execute_delay');
    expect(report.rootCauseSummary.primaryCode).toBeDefined();
    expect(report.diagnosisEs).toContain('segundo plano');
  });

  it('identifies zombie_turn_lifecycle when a turn stalls after execution completion without delivery', () => {
    const baseTs = 1_700_000_300_000;
    const entries: ExecutionDiagnosticEntry[] = [
      { timestamp: baseTs, event: 'CALL_BLOCK_CLOSED', callId: '30' },
      { timestamp: baseTs + 80, event: 'FUNCTION_CARD_RENDERED', callId: '30' },
      { timestamp: baseTs + 500, event: 'AUTO_EXECUTION_TRIGGERED', callId: '30' },
      { timestamp: baseTs + 1000, event: 'EXECUTION_COMPLETION', callId: '30' },
      { timestamp: baseTs + 1100, event: 'RESULT_INSERTION_STARTED', callId: '30' },
      { timestamp: baseTs + 1200, event: 'RESULT_INSERTION_FAILED', callId: '30' },
    ];

    const report = analyzeBridgeFluidity(entries);
    const codes = report.bottleneckCodes;

    expect(codes).toContain('zombie_turn_lifecycle');
    expect(report.status).toBe('critical');
    expect(report.fluidityScore).toBeLessThan(65);

    const combinedMitigationText = JSON.stringify(report.mitigationPlan).toLowerCase();
    expect(combinedMitigationText).not.toContain('click stop');
  });

  it('detects progressive_turn_degradation when turn durations increase across consecutive turns', () => {
    const baseTs = 1_700_000_400_000;
    const entries: ExecutionDiagnosticEntry[] = [];

    // 6 turns with increasing durations
    const durations = [200, 250, 300, 800, 1000, 1200];
    durations.forEach((dur, i) => {
      const t = baseTs + i * 10_000;
      entries.push({ timestamp: t, event: 'CALL_BLOCK_CLOSED', callId: `p${i}` });
      entries.push({ timestamp: t + dur, event: 'AUTO_SUBMIT_RESULT', callId: `p${i}`, success: true, durationMs: dur });
    });

    const report = analyzeBridgeFluidity(entries);

    expect(report.progression.trend).toBe('degrading');
    expect(report.progression.degradationRatio).toBeGreaterThan(1.5);
    expect(report.bottleneckCodes).toContain('progressive_turn_degradation');
  });

  it('detects delivery_barrier_contention and execution_polling_pressure from diagnostic events', () => {
    const baseTs = 1_700_000_500_000;
    const entries: ExecutionDiagnosticEntry[] = [
      { timestamp: baseTs, event: 'CALL_BLOCK_CLOSED', callId: '40' },
      { timestamp: baseTs + 100, event: 'EXECUTION_COMPLETION', callId: '40' },
      { timestamp: baseTs + 200, event: 'DELIVERY_RESERVE_REJECTED', callId: '40' },
      { timestamp: baseTs + 300, event: 'DELIVERY_RESERVE_REJECTED', callId: '40' },
      { timestamp: baseTs + 400, event: 'GET_EXECUTION_REQUEST', callId: '40' },
      { timestamp: baseTs + 500, event: 'GET_EXECUTION_REQUEST', callId: '40' },
      { timestamp: baseTs + 600, event: 'GET_EXECUTION_REQUEST', callId: '40' },
      { timestamp: baseTs + 700, event: 'GET_EXECUTION_REQUEST', callId: '40' },
      { timestamp: baseTs + 800, event: 'GET_EXECUTION_REQUEST', callId: '40' },
      { timestamp: baseTs + 900, event: 'GET_EXECUTION_REQUEST', callId: '40' },
      { timestamp: baseTs + 1000, event: 'GET_EXECUTION_REQUEST', callId: '40' },
      { timestamp: baseTs + 1100, event: 'GET_EXECUTION_REQUEST', callId: '40' },
      { timestamp: baseTs + 1200, event: 'GET_EXECUTION_REQUEST', callId: '40' },
      { timestamp: baseTs + 1300, event: 'GET_EXECUTION_REQUEST', callId: '40' },
      { timestamp: baseTs + 1400, event: 'GET_EXECUTION_REQUEST', callId: '40' },
      { timestamp: baseTs + 1500, event: 'GET_EXECUTION_REQUEST', callId: '40' },
      { timestamp: baseTs + 1600, event: 'GET_EXECUTION_REQUEST', callId: '40' },
      { timestamp: baseTs + 1700, event: 'GET_EXECUTION_REQUEST', callId: '40' },
      { timestamp: baseTs + 1800, event: 'GET_EXECUTION_REQUEST', callId: '40' },
      { timestamp: baseTs + 1900, event: 'GET_EXECUTION_REQUEST', callId: '40' },
      { timestamp: baseTs + 2000, event: 'GET_EXECUTION_REQUEST', callId: '40' },
      { timestamp: baseTs + 2100, event: 'GET_EXECUTION_REQUEST', callId: '40' },
      { timestamp: baseTs + 2200, event: 'GET_EXECUTION_REQUEST', callId: '40' },
      { timestamp: baseTs + 2300, event: 'GET_EXECUTION_REQUEST', callId: '40' },
      { timestamp: baseTs + 2400, event: 'GET_EXECUTION_REQUEST', callId: '40' },
      { timestamp: baseTs + 2500, event: 'GET_EXECUTION_REQUEST', callId: '40' },
      { timestamp: baseTs + 2600, event: 'GET_EXECUTION_REQUEST', callId: '40' },
      { timestamp: baseTs + 2700, event: 'GET_EXECUTION_REQUEST', callId: '40' },
      { timestamp: baseTs + 2800, event: 'GET_EXECUTION_REQUEST', callId: '40' },
      { timestamp: baseTs + 2900, event: 'GET_EXECUTION_REQUEST', callId: '40' },
      { timestamp: baseTs + 3000, event: 'GET_EXECUTION_REQUEST', callId: '40' },
      { timestamp: baseTs + 3100, event: 'GET_EXECUTION_REQUEST', callId: '40' },
      { timestamp: baseTs + 3200, event: 'GET_EXECUTION_REQUEST', callId: '40' },
      { timestamp: baseTs + 3300, event: 'GET_EXECUTION_REQUEST', callId: '40' },
      { timestamp: baseTs + 3400, event: 'GET_EXECUTION_REQUEST', callId: '40' },
      { timestamp: baseTs + 3500, event: 'GET_EXECUTION_REQUEST', callId: '40' },
      { timestamp: baseTs + 3600, event: 'GET_EXECUTION_REQUEST', callId: '40' },
      { timestamp: baseTs + 3700, event: 'GET_EXECUTION_REQUEST', callId: '40' },
      { timestamp: baseTs + 3800, event: 'GET_EXECUTION_REQUEST', callId: '40' },
      { timestamp: baseTs + 3900, event: 'GET_EXECUTION_REQUEST', callId: '40' },
      { timestamp: baseTs + 4000, event: 'GET_EXECUTION_REQUEST', callId: '40' },
      { timestamp: baseTs + 4100, event: 'GET_EXECUTION_REQUEST', callId: '40' },
      { timestamp: baseTs + 4200, event: 'GET_EXECUTION_REQUEST', callId: '40' },
      { timestamp: baseTs + 4300, event: 'GET_EXECUTION_REQUEST', callId: '40' },
      { timestamp: baseTs + 4400, event: 'GET_EXECUTION_REQUEST', callId: '40' },
      { timestamp: baseTs + 4500, event: 'GET_EXECUTION_REQUEST', callId: '40' },
      { timestamp: baseTs + 4600, event: 'GET_EXECUTION_REQUEST', callId: '40' },
      { timestamp: baseTs + 4700, event: 'GET_EXECUTION_REQUEST', callId: '40' },
      { timestamp: baseTs + 4800, event: 'GET_EXECUTION_REQUEST', callId: '40' },
      { timestamp: baseTs + 4900, event: 'GET_EXECUTION_REQUEST', callId: '40' },
      { timestamp: baseTs + 5000, event: 'GET_EXECUTION_REQUEST', callId: '40' },
    ];

    const report = analyzeBridgeFluidity(entries);
    const codes = report.bottleneckCodes;

    expect(codes).toContain('delivery_barrier_contention');
    expect(codes).toContain('execution_polling_pressure');
  });

  it('detects claim_race_or_revocation when auto-execution claims are rejected', () => {
    const baseTs = 1_700_000_550_000;
    const entries: ExecutionDiagnosticEntry[] = [
      { timestamp: baseTs, event: 'CALL_BLOCK_CLOSED', callId: '45' },
      { timestamp: baseTs + 100, event: 'FUNCTION_CARD_RENDERED', callId: '45' },
      { timestamp: baseTs + 200, event: 'AUTO_EXECUTION_CLAIM_RESULT', callId: '45', claimed: false },
      { timestamp: baseTs + 300, event: 'AUTO_EXECUTION_CLAIM_RESULT', callId: '45', claimed: false },
      { timestamp: baseTs + 400, event: 'START_EXECUTION_IDENTITY_RECOVERY', callId: '45' },
    ];

    const report = analyzeBridgeFluidity(entries);
    const codes = report.bottleneckCodes;

    expect(codes).toContain('claim_race_or_revocation');
    expect(report.rootCauseSummary.primaryCode).toBe('claim_race_or_revocation');
  });

  it('strictly sanitizes diagnostic entries and never leaks prompt text or tool arguments', () => {
    const rawEntry: ExecutionDiagnosticEntry = {
      timestamp: 1_700_000_600_000,
      event: 'RESULT_INSERTION_SUCCEEDED',
      callId: '50',
      toolName: 'Write',
      details: {
        prompt: 'SECRET USER PROMPT DO NOT LOG',
        content: 'PRIVATE_KEY_DATA',
        retryCount: 1,
        safeFlag: true,
      },
    };

    const sanitized = sanitizeDiagnosticEntry(rawEntry);
    const serialized = JSON.stringify(sanitized);

    expect(serialized).not.toContain('SECRET USER PROMPT');
    expect(serialized).not.toContain('PRIVATE_KEY_DATA');
    expect(sanitized.details?.safeFlag).toBe(true);
    expect(sanitized.details?.retryCount).toBe(1);
  });

  it('supports stateful incremental analysis via BridgeFluidityAnalyzer class', () => {
    const analyzer = new BridgeFluidityAnalyzer();
    const baseTs = 1_700_000_700_000;

    analyzer.recordPhaseMetric({
      phase: 'resultToComposerMs',
      durationMs: 1120,
      timestamp: baseTs,
      callId: '60',
    });
    analyzer.recordEntry({
      timestamp: baseTs + 50,
      event: 'RESULT_INSERTION_STARTED',
      callId: '60',
      retryCount: 2,
    });

    const report = analyzer.analyze();
    expect(report.phaseLatencies.resultToComposerMs.lastMs).toBe(1120);
    expect(report.bottleneckCodes).toContain('slow_composer_insertion');

    analyzer.reset();
    const cleanReport = analyzer.analyze();
    expect(cleanReport.bottlenecks).toHaveLength(0);
    expect(cleanReport.fluidityScore).toBe(100);
  });

  it('reconstructs turn timelines accurately from diagnostic events', () => {
    const baseTs = 1_700_000_800_000;
    const entries: ExecutionDiagnosticEntry[] = [
      { timestamp: baseTs, event: 'CALL_BLOCK_CLOSED', callId: '70' },
      { timestamp: baseTs + 500, event: 'FUNCTION_CARD_RENDERED', callId: '70', durationMs: 500 },
      { timestamp: baseTs + 710, event: 'AUTO_EXECUTION_TRIGGERED', callId: '70', durationMs: 210 },
    ];

    const timelines = reconstructTurnTimelines(entries);
    expect(timelines).toHaveLength(1);
    expect(timelines[0].callToCardRenderMs).toBe(500);
    expect(timelines[0].cardToAutoExecuteMs).toBe(210);
  });
});

// The production function deliberately ignores any field outside turnId/callId/executionId/retries.
// Tests pass extra (and sensitive) fields on purpose to prove they are dropped, so they need a looser view of the signature.
const recordPhaseWithExtras = recordTurnPhaseMetric as unknown as (
  phase: string,
  durationMs: number,
  extra?: Record<string, unknown>,
) => unknown;

describe('bridgeFluidityDiagnostics (Content Script Live Self-Diagnostics)', () => {
  const originalWindow = (globalThis as Record<string, unknown>).window;
  const originalDocument = (globalThis as Record<string, unknown>).document;

  let mockComposerText = '';
  let mockSubmitDisabled = false;
  let mockStreamingCards: Array<{ textContent: string }> = [];
  let mockVisibilityState: 'visible' | 'hidden' = 'visible';
  let dispatchedEvents: string[] = [];
  // Performance tests: when enabled, document.body exists so the real DOM scan runs, and reading
  // it can be made artificially slow (busy-wait) to simulate an expensive scan on a huge page.
  let mockBodyEnabled = false;
  let mockBodyDelayMs = 0;
  // Each full DOM scan queries 'pre' exactly once, so this counts real scans.
  let mockScanCount = 0;
  // Controllable clock so tests can simulate seconds/minutes passing without waiting.
  const realDateNow = Date.now;
  let mockNowOffsetMs = 0;

  beforeEach(() => {
    mockScanCount = 0;
    mockNowOffsetMs = 0;
    Date.now = () => realDateNow() + mockNowOffsetMs;
    mockComposerText = '';
    mockSubmitDisabled = false;
    mockStreamingCards = [];
    mockVisibilityState = 'visible';
    dispatchedEvents = [];
    mockBodyEnabled = false;
    mockBodyDelayMs = 0;

    const mockComposerEl = {
      tagName: 'DIV',
      getAttribute: (attr: string) => (attr === 'contenteditable' ? 'true' : null),
      get textContent() {
        return mockComposerText;
      },
      dispatchEvent: (ev: { type: string }) => {
        dispatchedEvents.push(ev.type);
        return true;
      },
    };

    const mockSubmitBtn = {
      tagName: 'BUTTON',
      get disabled() {
        return mockSubmitDisabled;
      },
      getAttribute: (attr: string) => (attr === 'aria-disabled' ? String(mockSubmitDisabled) : null),
      classList: {
        contains: () => false,
      },
    };

    const mockDoc = {
      get visibilityState() {
        return mockVisibilityState;
      },
      addEventListener: () => {},
      removeEventListener: () => {},
      get body() {
        return mockBodyEnabled ? ({} as unknown) : undefined;
      },
      querySelector: (selector: string) => {
        if (selector.includes('ProseMirror') || selector.includes('textarea')) {
          return mockComposerEl;
        }
        if (selector.includes('submit') || selector.includes('Send')) {
          return mockSubmitBtn;
        }
        return null;
      },
      querySelectorAll: (selector: string) => {
        if (selector === 'pre') {
          mockScanCount++;
          if (mockBodyDelayMs > 0) {
            const until = performance.now() + mockBodyDelayMs;
            while (performance.now() < until) {
              // busy-wait: simulates an expensive scan on a very large page
            }
          }
          return [];
        }
        if (selector.includes('block-is-streaming')) {
          return mockStreamingCards.map((card) => ({
            textContent: card.textContent,
            getAttribute: () => null,
            querySelector: () => null,
          }));
        }
        if (selector.includes('.function-block')) {
          return mockStreamingCards;
        }
        return [];
      },
    };

    const mockWin = {
      location: { href: 'https://chat.openai.com/', hostname: 'chat.openai.com' },
      setInterval: globalThis.setInterval.bind(globalThis),
      clearInterval: globalThis.clearInterval.bind(globalThis),
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: (ev: { type: string }) => {
        dispatchedEvents.push(ev.type);
        return true;
      },
    };

    (globalThis as Record<string, unknown>).window = mockWin;
    (globalThis as Record<string, unknown>).document = mockDoc;

    resetBridgeFluidityState();
    startBridgeFluidityMonitoring();
  });

  afterEach(() => {
    Date.now = realDateNow;
    stopBridgeFluidityMonitoring();
    resetBridgeFluidityState();
    (globalThis as Record<string, unknown>).window = originalWindow;
    (globalThis as Record<string, unknown>).document = originalDocument;
  });

  it('registers window.__openmcpFluidityDiagnostics with inspect, recordPhase, heal, and mitigate', () => {
    const win = (globalThis as Record<string, unknown>).window as Record<string, unknown>;
    const api = win.__openmcpFluidityDiagnostics as Record<string, unknown>;

    expect(api).toBeDefined();
    expect(typeof api.inspect).toBe('function');
    expect(typeof api.recordPhase).toBe('function');
    expect(typeof api.heal).toBe('function');
    expect(typeof api.mitigate).toBe('function');
  });

  it('records stage latency metrics and computes a healthy fluidity report', () => {
    recordTurnPhaseMetric('callToCardRenderMs', 55, { callId: 'c1' });
    recordTurnPhaseMetric('cardToAutoExecuteMs', 140, { callId: 'c1' });
    recordTurnPhaseMetric('resultToComposerMs', 70, { callId: 'c1' });
    recordTurnPhaseMetric('composerToSubmitMs', 95, { callId: 'c1' });

    const report = getBridgeFluidityReport();
    expect(report.status).toBe('ok');
    expect(report.fluidityScore).toBeGreaterThanOrEqual(85);
    expect(report.resultToComposerMs).toBe(70);
    expect(report.composerToSubmitMs).toBe(95);
    expect(report.callToCardRenderMs).toBe(55);
    expect(report.cardToAutoExecuteMs).toBe(140);

    const history = getTurnPhaseMetricsHistory();
    const totalSamples = Object.values(history).reduce(
      (acc, arr) => acc + (Array.isArray(arr) ? arr.length : 0),
      0,
    );
    expect(totalSamples).toBeGreaterThanOrEqual(4);
  });

  it('detects ProseMirror/React state desync when composer has text but submit stays disabled and heals non-destructively', () => {
    mockComposerText = 'Tool execution result ready to send';
    mockSubmitDisabled = true;

    recordComposerInsertionAttempt({
      success: true,
      durationMs: 920,
      retries: 2,
      callId: 'c2',
    });

    recordPhaseWithExtras('composerToSubmitMs', 1650, {
      callId: 'c2',
      submitButtonDisabledAfterInsert: true,
      retryCount: 2,
    });

    const report = getBridgeFluidityReport();
    expect(report.status).not.toBe('ok');
    expect(report.friction.composerInsertionRetries).toBeGreaterThanOrEqual(2);
    expect(report.bottlenecks).toContain('slow_composer_insertion');
    expect(report.bottlenecks).toContain('slow_submit_transition');

    const mitigation = mitigateBridgeFluidityFriction();
    expect(mitigation.actionsTaken.length).toBeGreaterThan(0);
    // Verify it never forced mockSubmitDisabled = false destructively
    expect(mockSubmitDisabled).toBe(true);
  });

  it('strips sensitive prompt or argument fields from metadata when recording phase metrics', () => {
    recordPhaseWithExtras('resultToComposerMs', 85, {
      callId: 'c3',
      metadata: {
        prompt: 'TOP SECRET PROMPT',
        arguments: '{ "secret": 123 }',
        safeMetric: 42,
      },
    });

    const history = getTurnPhaseMetricsHistory();
    const samples = history.resultToComposerMs as unknown as Array<Record<string, unknown>>;
    expect(samples).toBeDefined();
    const serialized = JSON.stringify(samples);
    expect(serialized).not.toContain('TOP SECRET PROMPT');
    expect(serialized).not.toContain('"secret": 123');
  });

  describe('performance guarantees (diagnostics must never degrade the host page)', () => {
    const advanceClock = (ms: number) => {
      mockNowOffsetMs += ms;
    };
    const getApi = () =>
      ((globalThis as Record<string, unknown>).window as Record<string, any>).__openmcpFluidityDiagnostics;

    it('collapses 100 consecutive inspect() calls into a single DOM scan', () => {
      mockBodyEnabled = true;
      for (let i = 0; i < 100; i++) getBridgeFluidityReport();
      expect(mockScanCount).toBe(1);
      const stats = getApi().getCostStats();
      expect(stats.runs).toBe(1);
      expect(stats.skipped).toBeGreaterThanOrEqual(99);
    });

    it('scans again only after the minimum interval has elapsed', () => {
      mockBodyEnabled = true;
      getBridgeFluidityReport();
      advanceClock(1000);
      getBridgeFluidityReport();
      expect(mockScanCount).toBe(1);
      advanceClock(1500);
      getBridgeFluidityReport();
      expect(mockScanCount).toBe(2);
    });

    it('does not scan the DOM while the tab is hidden and resumes when visible', () => {
      mockBodyEnabled = true;
      getBridgeFluidityReport();
      mockVisibilityState = 'hidden';
      advanceClock(120_000);
      getBridgeFluidityReport();
      getBridgeFluidityReport();
      expect(mockScanCount).toBe(1);
      mockVisibilityState = 'visible';
      getBridgeFluidityReport();
      expect(mockScanCount).toBe(2);
    });

    it('rate-limits forced scans to one per 400 ms', () => {
      mockBodyEnabled = true;
      getBridgeFluidityReport();
      getBridgeFluidityReport({ force: true });
      expect(mockScanCount).toBe(2);
      for (let i = 0; i < 20; i++) getBridgeFluidityReport({ force: true });
      expect(mockScanCount).toBe(2);
      advanceClock(500);
      getBridgeFluidityReport({ force: true });
      expect(mockScanCount).toBe(3);
    });

    it('heal that changes nothing reuses the recent scan instead of scanning twice', () => {
      mockBodyEnabled = true;
      mitigateBridgeFluidityFriction();
      // before-report scans once; nothing was mutated, so the after-report reuses that reading
      expect(mockScanCount).toBe(1);
    });

    it('a heal looping 10 times in a row cannot become a load source', () => {
      mockBodyEnabled = true;
      for (let i = 0; i < 10; i++) mitigateBridgeFluidityFriction();
      // forced reads are limited to one per 400 ms and nothing was mutated
      expect(mockScanCount).toBe(1);
    });

    it('circuit breaker: three consecutive expensive scans switch the DOM scan off', () => {
      mockBodyEnabled = true;
      mockBodyDelayMs = 50;
      for (let i = 0; i < 3; i++) {
        getBridgeFluidityReport();
        advanceClock(31_000);
      }
      expect(mockScanCount).toBe(3);
      expect(getApi().getCostStats().breakerOpen).toBe(true);
      // Neither forced nor after-mutation reads may scan while the breaker is open
      getBridgeFluidityReport({ force: true });
      getBridgeFluidityReport({ afterMutation: true });
      advanceClock(31_000);
      getBridgeFluidityReport();
      expect(mockScanCount).toBe(3);
      // The report must say the scan is paused, so "no problems" is never confused with "not looking"
      expect(getBridgeFluidityReport().diagnosticsCost.breakerOpen).toBe(true);
    });

    it('circuit breaker: re-probes after the cooldown and recovers when scans are cheap again', () => {
      mockBodyEnabled = true;
      mockBodyDelayMs = 50;
      for (let i = 0; i < 3; i++) {
        getBridgeFluidityReport();
        advanceClock(31_000);
      }
      expect(getApi().getCostStats().breakerOpen).toBe(true);
      mockBodyDelayMs = 0;
      advanceClock(5 * 60_000 + 1000);
      getBridgeFluidityReport();
      expect(mockScanCount).toBe(4);
      const stats = getApi().getCostStats();
      expect(stats.breakerOpen).toBe(false);
      expect(stats.breakerTrips).toBe(1);
    });

    it('circuit breaker: trips again immediately if the probe scan is still expensive', () => {
      mockBodyEnabled = true;
      mockBodyDelayMs = 50;
      for (let i = 0; i < 3; i++) {
        getBridgeFluidityReport();
        advanceClock(31_000);
      }
      advanceClock(5 * 60_000 + 1000);
      getBridgeFluidityReport();
      expect(mockScanCount).toBe(4);
      const stats = getApi().getCostStats();
      expect(stats.breakerOpen).toBe(true);
      expect(stats.breakerTrips).toBe(2);
    });

    it('a newly loaded copy stops a previous registration and never stops itself', () => {
      const win = (globalThis as Record<string, unknown>).window as Record<string, any>;
      let stopped = 0;
      win.__openmcpFluidityDiagnostics = {
        __instanceToken: 'old-copy',
        stop: () => {
          stopped++;
        },
      };
      startBridgeFluidityMonitoring();
      expect(stopped).toBe(1);
      expect(win.__openmcpFluidityDiagnostics.__instanceToken).not.toBe('old-copy');
      startBridgeFluidityMonitoring();
      expect(stopped).toBe(1);
      expect(typeof win.__openmcpFluidityDiagnostics.stop).toBe('function');
    });

    it('stop() followed by start() leaves the public API usable', () => {
      getApi().stop();
      startBridgeFluidityMonitoring();
      const report = getApi().inspect();
      expect(typeof report.fluidityScore).toBe('number');
      expect(report.diagnosticsCost).toBeDefined();
    });
  });
});
