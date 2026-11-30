import { describe, expect, it } from 'bun:test';
import {
  DEFAULT_HEAL_GOVERNOR_CONFIG,
  backoffGapMs,
  createHealGovernorState,
  decideHeal,
  describeHealGovernor,
} from './healGovernor';
import type { HealGovernorConfig, HealGovernorState } from './healGovernor';

const TICK_MS = 4_500; // the watchdog cadence of a visible tab
const START = 1_000_000; // an arbitrary epoch: 0 means "never" for the governor
const CTX = '/c/conversation-a';
const UNRENDERED = 'unrendered_call';
const NO_CARD = 'missed_auto_exec_card';

interface SimulatedRun {
  /** ms since the simulation started */
  at: number;
  reason: string;
  intrusive: boolean;
  symptoms: string[];
}

/** Drives decideHeal the way the watchdog does: one call per tick; a heal runs whenever `decision.run`. */
function simulate(options: {
  durationMs: number;
  symptoms: (elapsedMs: number) => string[];
  config?: Partial<HealGovernorConfig>;
}) {
  let state: HealGovernorState = createHealGovernorState(CTX);
  const runs: SimulatedRun[] = [];
  const opened: Array<{ at: number; symptoms: string[] }> = [];
  for (let elapsed = 0; elapsed <= options.durationMs; elapsed += TICK_MS) {
    const plan = decideHeal(state, {
      now: START + elapsed,
      contextKey: CTX,
      symptoms: options.symptoms(elapsed),
      config: options.config,
    });
    state = plan.state;
    if (plan.decision.opened.length > 0) opened.push({ at: elapsed, symptoms: plan.decision.opened });
    if (plan.decision.run) {
      runs.push({
        at: elapsed,
        reason: plan.decision.reason,
        intrusive: plan.decision.intrusive,
        symptoms: plan.decision.symptoms,
      });
    }
  }
  return { runs, opened, state };
}

const MINUTE = 60_000;

describe('backoffGapMs', () => {
  it('doubles the gap after every attempt and stops at the ceiling', () => {
    const gaps = [1, 2, 3, 4, 5, 6, 7, 8, 9].map(n => backoffGapMs(n, 6_000, 300_000));
    expect(gaps).toEqual([6_000, 12_000, 24_000, 48_000, 96_000, 192_000, 300_000, 300_000, 300_000]);
  });

  it('has no gap before the first attempt', () => {
    expect(backoffGapMs(0, 6_000, 300_000)).toBe(0);
    expect(backoffGapMs(-3, 6_000, 300_000)).toBe(0);
    expect(backoffGapMs(Number.NaN, 6_000, 300_000)).toBe(0);
  });

  it('lands on the ceiling, not on Infinity, for an absurd attempt count', () => {
    expect(backoffGapMs(10_000, 6_000, 300_000)).toBe(300_000);
  });
});

describe('DEFAULT_HEAL_GOVERNOR_CONFIG', () => {
  it('keeps the limits designed for the proactive heal (Fase 2)', () => {
    expect(DEFAULT_HEAL_GOVERNOR_CONFIG).toEqual({
      baseGapMs: 6_000,
      maxGapMs: 300_000,
      maxAttempts: 6,
      openForMs: 600_000,
      escalateAfterFailures: 3,
      escalationBaseGapMs: 60_000,
      escalationMaxGapMs: 600_000,
      maxEscalations: 4,
      recoveredAfterMs: 10_000,
    });
  });
});

describe('decideHeal: healthy ticks and first sighting', () => {
  it('does nothing and keeps no history while nothing is wrong', () => {
    const plan = decideHeal(createHealGovernorState(CTX), { now: START, contextKey: CTX, symptoms: [] });
    expect(plan.decision).toEqual({
      run: false,
      intrusive: false,
      reason: 'no_symptoms',
      symptoms: [],
      opened: [],
      nextAttemptAt: 0,
    });
    expect(plan.state.episodes.size).toBe(0);
  });

  it('heals a new symptom at once and counts the attempt', () => {
    const plan = decideHeal(createHealGovernorState(CTX), { now: START, contextKey: CTX, symptoms: [UNRENDERED] });
    expect(plan.decision.run).toBe(true);
    expect(plan.decision.reason).toBe('first_attempt');
    expect(plan.decision.intrusive).toBe(false);
    expect(plan.decision.symptoms).toEqual([UNRENDERED]);
    expect(plan.state.episodes.get(UNRENDERED)?.attempts).toBe(1);
    expect(plan.decision.nextAttemptAt).toBe(START + 6_000);
  });

  it('counts a symptom reported twice once', () => {
    const plan = decideHeal(createHealGovernorState(CTX), {
      now: START,
      contextKey: CTX,
      symptoms: [UNRENDERED, UNRENDERED],
    });
    expect(plan.decision.symptoms).toEqual([UNRENDERED]);
    expect(plan.state.episodes.size).toBe(1);
  });
});

describe('decideHeal: backoff', () => {
  it('waits out the gap exactly: 1 ms short is still waiting, the gap itself is a retry', () => {
    const first = decideHeal(createHealGovernorState(CTX), { now: START, contextKey: CTX, symptoms: [UNRENDERED] });
    const early = decideHeal(first.state, { now: START + 5_999, contextKey: CTX, symptoms: [UNRENDERED] });
    expect(early.decision.run).toBe(false);
    expect(early.decision.reason).toBe('waiting');
    expect(early.decision.intrusive).toBe(false);
    expect(early.decision.nextAttemptAt).toBe(START + 6_000);
    const onTime = decideHeal(early.state, { now: START + 6_000, contextKey: CTX, symptoms: [UNRENDERED] });
    expect(onTime.decision.run).toBe(true);
    expect(onTime.decision.reason).toBe('retry');
  });

  it('spaces the runs of a persistent symptom further apart each time', () => {
    const { runs } = simulate({ durationMs: 4 * MINUTE, symptoms: () => [UNRENDERED] });
    // Ticks land every 4.5 s, so each run happens on the first tick at or after its gap: 6 s, 12 s, 24 s, 48 s, 96 s.
    expect(runs.slice(0, 6).map(r => r.at)).toEqual([0, 9_000, 22_500, 49_500, 99_000, 198_000]);
    expect(runs.slice(0, 6).map(r => r.reason)).toEqual([
      'first_attempt',
      'retry',
      'retry',
      'retry',
      'retry',
      'retry',
    ]);
  });
});

describe('decideHeal: circuit breaker', () => {
  it('opens the circuit once the symptom survives the last allowed attempt, and says so exactly once', () => {
    const { runs, opened } = simulate({ durationMs: 60 * MINUTE, symptoms: () => [UNRENDERED] });
    expect(runs[5]?.at).toBe(198_000);
    // First tick after the 6th run: the symptom is still there, so the circuit opens. Probes later never re-announce it.
    expect(opened).toEqual([{ at: 202_500, symptoms: [UNRENDERED] }]);
  });

  it('stays shut for the whole window, then lets one probe through and re-arms the window', () => {
    const { runs } = simulate({ durationMs: 40 * MINUTE, symptoms: () => [UNRENDERED] });
    const afterSix = runs.slice(6);
    expect(afterSix.every(r => r.reason === 'probe')).toBe(true);
    expect(afterSix.map(r => r.at)).toEqual([805_500, 1_408_500, 2_011_500]);
    expect(afterSix[0]!.at).toBeGreaterThanOrEqual(202_500 + DEFAULT_HEAL_GOVERNOR_CONFIG.openForMs);
    for (let i = 1; i < afterSix.length; i++) {
      expect(afterSix[i]!.at - afterSix[i - 1]!.at).toBeGreaterThanOrEqual(DEFAULT_HEAL_GOVERNOR_CONFIG.openForMs);
    }
  });

  it('reports an open circuit as the reason while every active symptom is behind it', () => {
    const { state } = simulate({ durationMs: 5 * MINUTE, symptoms: () => [UNRENDERED] });
    const openedAt = state.episodes.get(UNRENDERED)!.openedAt;
    const plan = decideHeal(state, { now: START + 305_000, contextKey: CTX, symptoms: [UNRENDERED] });
    expect(plan.decision.run).toBe(false);
    expect(plan.decision.reason).toBe('circuit_open');
    expect(plan.decision.nextAttemptAt).toBe(openedAt + DEFAULT_HEAL_GOVERNOR_CONFIG.openForMs);
  });

  it('does not announce a circuit for a symptom that the last attempt solved', () => {
    const { runs, opened } = simulate({
      durationMs: 30 * MINUTE,
      symptoms: elapsed => (elapsed <= 198_000 ? [UNRENDERED] : []),
    });
    expect(runs).toHaveLength(6);
    expect(opened).toEqual([]);
  });

  it('honours config overrides', () => {
    const { runs, opened } = simulate({
      durationMs: 2 * MINUTE,
      symptoms: () => [UNRENDERED],
      config: { maxAttempts: 2 },
    });
    expect(runs.map(r => r.at)).toEqual([0, 9_000]);
    expect(opened).toHaveLength(1);
  });

  it('is far below the old fixed 6 s gap over half an hour of an unfixable symptom (regression guard)', () => {
    const { runs } = simulate({ durationMs: 30 * MINUTE, symptoms: () => [UNRENDERED] });
    // The old gate was "more than 6 s since the last heal" checked on 4.5 s ticks: one heal every 9 s, forever.
    const oldBehaviourRuns = Math.floor((30 * MINUTE) / 9_000);
    expect(oldBehaviourRuns).toBe(200);
    expect(runs.length).toBeGreaterThanOrEqual(6);
    expect(runs.length).toBeLessThanOrEqual(10);
  });
});

describe('decideHeal: recovery and flapping', () => {
  it('forgets the episode once the symptom has been gone for recoveredAfterMs', () => {
    // Present on the first two ticks, gone for 13.5 s, present again.
    const { runs } = simulate({
      durationMs: 30_000,
      symptoms: elapsed => (elapsed <= 4_500 || elapsed >= 22_500 ? [UNRENDERED] : []),
    });
    expect(runs.map(r => [r.at, r.reason])).toEqual([
      [0, 'first_attempt'],
      [22_500, 'first_attempt'],
    ]);
  });

  it('keeps the history of a symptom that only blinks for a tick (flapping must not reset the backoff)', () => {
    const { runs } = simulate({
      durationMs: 9_000,
      symptoms: elapsed => (elapsed === 4_500 ? [] : [UNRENDERED]),
    });
    expect(runs.map(r => [r.at, r.reason])).toEqual([
      [0, 'first_attempt'],
      [9_000, 'retry'],
    ]);
  });

  it('discards every episode when the conversation changes, even behind an open circuit', () => {
    const open = simulate({ durationMs: 5 * MINUTE, symptoms: () => [UNRENDERED] });
    expect(describeHealGovernor(open.state, START + 300_000).symptoms[0]?.circuit).toBe('open');
    const plan = decideHeal(open.state, {
      now: START + 301_000,
      contextKey: '/c/conversation-b',
      symptoms: [UNRENDERED],
    });
    expect(plan.decision.run).toBe(true);
    expect(plan.decision.reason).toBe('first_attempt');
    expect(plan.state.contextKey).toBe('/c/conversation-b');
    expect(plan.state.episodes.get(UNRENDERED)?.attempts).toBe(1);
  });
});

describe('decideHeal: several symptoms', () => {
  it('lets a new symptom through while another is behind an open circuit, without re-arming the open one', () => {
    const open = simulate({ durationMs: 5 * MINUTE, symptoms: () => [UNRENDERED] });
    const openedAt = open.state.episodes.get(UNRENDERED)!.openedAt;
    const plan = decideHeal(open.state, {
      now: START + 301_000,
      contextKey: CTX,
      symptoms: [UNRENDERED, NO_CARD],
    });
    expect(plan.decision.run).toBe(true);
    expect(plan.decision.reason).toBe('first_attempt');
    expect(plan.decision.symptoms).toEqual([UNRENDERED, NO_CARD]);
    expect(plan.decision.opened).toEqual([]);
    // The heal acts on every active symptom, so the run counts for both...
    expect(plan.state.episodes.get(NO_CARD)?.attempts).toBe(1);
    expect(plan.state.episodes.get(UNRENDERED)?.attempts).toBe(7);
    // ...but only a probe re-arms an open circuit.
    expect(plan.state.episodes.get(UNRENDERED)?.openedAt).toBe(openedAt);
  });
});

describe('decideHeal: escalation to intrusive actions', () => {
  it('keeps the first three runs light, escalates a bounded number of times with growing gaps, never beyond the cap', () => {
    const { runs } = simulate({ durationMs: 60 * MINUTE, symptoms: () => [UNRENDERED] });
    expect(runs.map(r => r.intrusive)).toEqual([
      false, // 1
      false, // 2
      false, // 3
      true, // 4: first run after 3 failures -> first escalation
      false, // 5: only 49.5 s since the last escalation, its own gap is 60 s
      true, // 6
      true, // 7: first probe
      true, // 8: fourth and last escalation
      false,
      false,
      false,
    ]);
    expect(runs.filter(r => r.intrusive)).toHaveLength(DEFAULT_HEAL_GOVERNOR_CONFIG.maxEscalations);
  });

  it('never escalates a symptom that the light runs solved', () => {
    const { runs } = simulate({
      durationMs: 2 * MINUTE,
      symptoms: elapsed => (elapsed < 30_000 ? [UNRENDERED] : []),
    });
    expect(runs).toHaveLength(3);
    expect(runs.some(r => r.intrusive)).toBe(false);
  });
});

describe('decideHeal: purity and clocks', () => {
  it('never mutates the state it receives', () => {
    const before = decideHeal(createHealGovernorState(CTX), { now: START, contextKey: CTX, symptoms: [UNRENDERED] }).state;
    const frozen = JSON.stringify(Array.from(before.episodes));
    const after = decideHeal(before, { now: START + 9_000, contextKey: CTX, symptoms: [UNRENDERED, NO_CARD] });
    expect(JSON.stringify(Array.from(before.episodes))).toBe(frozen);
    expect(after.state).not.toBe(before);
    expect(after.state.episodes).not.toBe(before.episodes);
  });

  it('does not freeze when the clock moves backwards', () => {
    const first = decideHeal(createHealGovernorState(CTX), { now: START, contextKey: CTX, symptoms: [UNRENDERED] });
    const back = decideHeal(first.state, { now: START - 60_000, contextKey: CTX, symptoms: [UNRENDERED] });
    expect(back.decision.run).toBe(true);
    expect(back.decision.reason).toBe('retry');
  });

  it('lets a probe through when the clock moved backwards behind an open circuit', () => {
    const open = simulate({ durationMs: 5 * MINUTE, symptoms: () => [UNRENDERED] });
    const back = decideHeal(open.state, { now: START - 10_000, contextKey: CTX, symptoms: [UNRENDERED] });
    expect(back.decision.run).toBe(true);
    expect(back.decision.reason).toBe('probe');
  });
});

describe('describeHealGovernor', () => {
  it('reports the circuit as open, then half-open once the window has passed, as plain JSON', () => {
    const { state } = simulate({ durationMs: 5 * MINUTE, symptoms: () => [UNRENDERED] });
    const openedAt = state.episodes.get(UNRENDERED)!.openedAt;
    const view = describeHealGovernor(state, START + 300_000);
    expect(view.contextKey).toBe(CTX);
    expect(view.symptoms).toHaveLength(1);
    expect(view.symptoms[0]).toMatchObject({
      symptom: UNRENDERED,
      attempts: 6,
      escalations: 2,
      circuit: 'open',
      lastAttemptAt: START + 198_000,
      nextAttemptAt: openedAt + DEFAULT_HEAL_GOVERNOR_CONFIG.openForMs,
    });
    expect(describeHealGovernor(state, openedAt + DEFAULT_HEAL_GOVERNOR_CONFIG.openForMs).symptoms[0]?.circuit).toBe(
      'half_open',
    );
    // No Map or class instance leaks out: the view crosses CDP / postMessage as JSON.
    expect(JSON.parse(JSON.stringify(view))).toEqual(view);
  });

  it('is empty and harmless on a fresh state', () => {
    expect(describeHealGovernor(createHealGovernorState(CTX), START)).toEqual({ contextKey: CTX, symptoms: [] });
  });
});
