/**
 * Pure decision logic that bounds the proactive bridge auto-heal: exponential backoff, an attempt cap per episode,
 * a circuit breaker with a half-open probe, and gating of the intrusive actions.
 *
 * Why it exists: the only limit the watchdog had was "at least 6 s since the last heal". A symptom the heal cannot
 * fix (a call block that never renders, say) therefore re-ran the whole heal every ~9 s for as long as the tab stayed
 * open, with a forced re-inspection each time and the resize / reconnect side effects on top.
 *
 * Like bridgeDiagnosticsGuards.ts it holds no DOM, chrome.* or module state on purpose: the caller owns one
 * `HealGovernorState` value and hands it back on every call together with `now`. Functions return a new state and
 * never mutate the one they received, so the behaviour is unit-testable under Bun (see healGovernor.test.ts)
 * without a browser or fake timers.
 *
 * Vocabulary
 * - symptom: one named problem the watchdog sees right now (e.g. 'unrendered_call').
 * - episode: starts when a symptom is first seen; ends once it has been absent for `recoveredAfterMs`, or when the
 *   conversation changes. A tick or two of silence is not a recovery, so a flapping symptom keeps its history.
 * - attempt: one heal run. A run counts as an attempt for every symptom active at that moment, because the heal
 *   acts on all of them.
 * - Timestamps are epoch milliseconds; 0 means "never".
 */

export interface HealGovernorConfig {
  /** Gap after the first attempt. It doubles after each further attempt (6 s, 12 s, 24 s...). */
  baseGapMs: number;
  /** Ceiling of the doubled gap. */
  maxGapMs: number;
  /** Attempts in one episode before the circuit opens. */
  maxAttempts: number;
  /** How long an open circuit stays shut before one half-open probe attempt is allowed. */
  openForMs: number;
  /** Failed attempts needed before a run may also use the intrusive actions (resize, reconnect, subsystem heals). */
  escalateAfterFailures: number;
  /** Gap after the first intrusive run. It doubles after each further one. */
  escalationBaseGapMs: number;
  /** Ceiling of the doubled gap between intrusive runs. */
  escalationMaxGapMs: number;
  /** Intrusive runs allowed in one episode. */
  maxEscalations: number;
  /** A symptom absent for this long has recovered: its episode (attempts, circuit, escalations) is forgotten. */
  recoveredAfterMs: number;
}

export const DEFAULT_HEAL_GOVERNOR_CONFIG: Readonly<HealGovernorConfig> = {
  baseGapMs: 6_000,
  maxGapMs: 300_000,
  maxAttempts: 6,
  openForMs: 600_000,
  escalateAfterFailures: 3,
  escalationBaseGapMs: 60_000,
  escalationMaxGapMs: 600_000,
  maxEscalations: 4,
  recoveredAfterMs: 10_000,
};

export interface SymptomEpisode {
  /** Heal runs in this episode (a run counts for every symptom active at the time). */
  attempts: number;
  /** When the last of them ran. */
  lastAttemptAt: number;
  /** Last time the symptom was seen active. */
  lastSeenAt: number;
  /** When the circuit opened (0 = closed). A probe moves it forward: it re-arms the open window. */
  openedAt: number;
  /** Intrusive runs in this episode, and when the last one ran. */
  escalations: number;
  lastEscalationAt: number;
}

export interface HealGovernorState {
  /** Page/conversation the episodes belong to. A different key discards them all. */
  contextKey: string;
  episodes: ReadonlyMap<string, SymptomEpisode>;
}

export function createHealGovernorState(contextKey = ''): HealGovernorState {
  return { contextKey, episodes: new Map<string, SymptomEpisode>() };
}

export interface HealDecisionInput {
  now: number;
  /** Identity of the page/conversation (e.g. location.pathname). */
  contextKey: string;
  /** Symptoms present in the report right now. Empty on a healthy tick: pass it anyway so recoveries are noticed. */
  symptoms: readonly string[];
  config?: Partial<HealGovernorConfig>;
}

export type HealDecisionReason =
  /** Nothing is wrong. */
  | 'no_symptoms'
  /** A symptom with no history in this episode: heal at once. */
  | 'first_attempt'
  /** The backoff gap of a symptom has elapsed. */
  | 'retry'
  /** The open circuit of a symptom has waited its window: one half-open probe. */
  | 'probe'
  /** Symptoms are active but every one is still inside its backoff gap. */
  | 'waiting'
  /** Every active symptom is behind an open circuit. */
  | 'circuit_open';

export interface HealDecision {
  /** True when the proactive heal should run now. The attempt is already counted in the returned state. */
  run: boolean;
  /** True when this run may also use the intrusive actions. Never true when `run` is false. */
  intrusive: boolean;
  reason: HealDecisionReason;
  /** Symptoms the run is attributed to (all those active). Empty unless `run`. */
  symptoms: string[];
  /** Symptoms whose circuit opened during this call. The caller reports each of them once. */
  opened: string[];
  /** Earliest time a further run could be due (0 = nothing pending). */
  nextAttemptAt: number;
}

export interface HealPlan {
  state: HealGovernorState;
  decision: HealDecision;
}

type DueKind = 'first_attempt' | 'retry' | 'probe';
type CircuitStatus = 'closed' | 'open' | 'half_open';

function resolveConfig(config?: Partial<HealGovernorConfig>): HealGovernorConfig {
  return { ...DEFAULT_HEAL_GOVERNOR_CONFIG, ...config };
}

/** Gap to wait after attempt number `attempt` (1-based): baseMs, then 2x, 4x... capped at maxMs. */
export function backoffGapMs(attempt: number, baseMs: number, maxMs: number): number {
  if (!(attempt >= 1)) return 0;
  // Cap the exponent: a huge attempt count must land on maxMs, never on Infinity or NaN.
  const exponent = Math.min(Math.floor(attempt) - 1, 30);
  return Math.min(maxMs, baseMs * 2 ** exponent);
}

function freshEpisode(now: number): SymptomEpisode {
  return { attempts: 0, lastAttemptAt: 0, lastSeenAt: now, openedAt: 0, escalations: 0, lastEscalationAt: 0 };
}

function circuitOf(episode: SymptomEpisode, now: number, cfg: HealGovernorConfig): CircuitStatus {
  if (episode.openedAt > 0) {
    const sinceOpen = now - episode.openedAt;
    // A clock that moved backwards counts as an expired window, so it can never keep the circuit shut for good.
    return sinceOpen < 0 || sinceOpen >= cfg.openForMs ? 'half_open' : 'open';
  }
  // Attempts used up but not yet observed as failed: it opens on the next look.
  return episode.attempts >= cfg.maxAttempts ? 'open' : 'closed';
}

function dueKind(episode: SymptomEpisode, now: number, cfg: HealGovernorConfig): DueKind | null {
  const circuit = circuitOf(episode, now, cfg);
  if (circuit === 'half_open') return 'probe';
  if (circuit === 'open') return null;
  if (episode.attempts === 0) return 'first_attempt';
  const sinceAttempt = now - episode.lastAttemptAt;
  return sinceAttempt < 0 || sinceAttempt >= backoffGapMs(episode.attempts, cfg.baseGapMs, cfg.maxGapMs)
    ? 'retry'
    : null;
}

/** Time at which the symptom's next run becomes due (0 = due as soon as it is seen). */
function nextDueAt(episode: SymptomEpisode, now: number, cfg: HealGovernorConfig): number {
  if (episode.openedAt > 0) return episode.openedAt + cfg.openForMs;
  if (episode.attempts >= cfg.maxAttempts) return now + cfg.openForMs;
  if (episode.attempts === 0) return 0;
  return episode.lastAttemptAt + backoffGapMs(episode.attempts, cfg.baseGapMs, cfg.maxGapMs);
}

function earliestDueAt(
  symptoms: readonly string[],
  episodes: ReadonlyMap<string, SymptomEpisode>,
  now: number,
  cfg: HealGovernorConfig,
): number {
  let earliest = Infinity;
  for (const symptom of symptoms) {
    const episode = episodes.get(symptom);
    if (episode) earliest = Math.min(earliest, nextDueAt(episode, now, cfg));
  }
  return Number.isFinite(earliest) ? earliest : 0;
}

/** Intrusive actions are a last resort: only after repeated failures, then spaced out with their own backoff and cap. */
function canEscalate(episode: SymptomEpisode, now: number, cfg: HealGovernorConfig): boolean {
  if (episode.attempts < cfg.escalateAfterFailures) return false;
  if (episode.escalations >= cfg.maxEscalations) return false;
  if (episode.escalations === 0) return true;
  const sinceLast = now - episode.lastEscalationAt;
  return (
    sinceLast < 0 || sinceLast >= backoffGapMs(episode.escalations, cfg.escalationBaseGapMs, cfg.escalationMaxGapMs)
  );
}

/**
 * One watchdog tick. Updates the episodes with what is active now and decides whether the proactive heal runs.
 *
 * - A symptom with no history is healed at once; a persistent one is retried after 6 s, 12 s, 24 s... (capped).
 * - After `maxAttempts` runs, a symptom still active opens its circuit: no run until `openForMs` passes, then a single
 *   probe run, which re-arms the window. The circuit opens at most once per episode (see `decision.opened`).
 * - The intrusive actions are allowed only on a run for a symptom that already resisted `escalateAfterFailures` runs.
 * - A run is already counted in the returned state: call this once per tick and run the heal when `decision.run`.
 */
export function decideHeal(state: HealGovernorState, input: HealDecisionInput): HealPlan {
  const cfg = resolveConfig(input.config);
  const { now } = input;
  const active = Array.from(new Set(input.symptoms));
  const activeSet = new Set(active);

  // A different conversation: nothing learned in the previous one applies.
  const known: Array<[string, SymptomEpisode]> = state.contextKey === input.contextKey ? Array.from(state.episodes) : [];
  const episodes = new Map<string, SymptomEpisode>(known);

  // Bookkeeping: what is active was just seen; what has been silent long enough has recovered.
  for (const [symptom, episode] of known) {
    if (activeSet.has(symptom)) {
      episodes.set(symptom, { ...episode, lastSeenAt: now });
      continue;
    }
    const silentFor = now - episode.lastSeenAt;
    if (silentFor < 0 || silentFor >= cfg.recoveredAfterMs) episodes.delete(symptom);
  }
  for (const symptom of active) {
    if (!episodes.has(symptom)) episodes.set(symptom, freshEpisode(now));
  }

  // The circuit opens the first time a symptom is seen still active after its last allowed attempt.
  const opened: string[] = [];
  const due = new Map<string, DueKind>();
  for (const symptom of active) {
    let episode = episodes.get(symptom) as SymptomEpisode;
    if (episode.openedAt === 0 && episode.attempts >= cfg.maxAttempts) {
      episode = { ...episode, openedAt: now };
      episodes.set(symptom, episode);
      opened.push(symptom);
    }
    const kind = dueKind(episode, now, cfg);
    if (kind) due.set(symptom, kind);
  }

  const nextState: HealGovernorState = { contextKey: input.contextKey, episodes };

  if (due.size === 0) {
    const circuitShut = active.length > 0 && active.every(s => (episodes.get(s) as SymptomEpisode).openedAt > 0);
    return {
      state: nextState,
      decision: {
        run: false,
        intrusive: false,
        reason: active.length === 0 ? 'no_symptoms' : circuitShut ? 'circuit_open' : 'waiting',
        symptoms: [],
        opened,
        nextAttemptAt: earliestDueAt(active, episodes, now, cfg),
      },
    };
  }

  const escalating = new Set<string>();
  for (const symptom of Array.from(due.keys())) {
    if (canEscalate(episodes.get(symptom) as SymptomEpisode, now, cfg)) escalating.add(symptom);
  }

  for (const symptom of active) {
    const episode = episodes.get(symptom) as SymptomEpisode;
    const escalated = escalating.has(symptom);
    episodes.set(symptom, {
      ...episode,
      attempts: episode.attempts + 1,
      lastAttemptAt: now,
      // A probe re-arms the open window from now: one probe per window, never one per tick.
      openedAt: due.get(symptom) === 'probe' ? now : episode.openedAt,
      escalations: escalated ? episode.escalations + 1 : episode.escalations,
      lastEscalationAt: escalated ? now : episode.lastEscalationAt,
    });
  }

  const kinds = Array.from(due.values());
  const reason: HealDecisionReason = kinds.includes('first_attempt')
    ? 'first_attempt'
    : kinds.includes('probe')
      ? 'probe'
      : 'retry';

  return {
    state: nextState,
    decision: {
      run: true,
      intrusive: escalating.size > 0,
      reason,
      symptoms: active,
      opened,
      nextAttemptAt: earliestDueAt(active, episodes, now, cfg),
    },
  };
}

export interface HealSymptomView {
  symptom: string;
  attempts: number;
  escalations: number;
  circuit: CircuitStatus;
  lastSeenAt: number;
  lastAttemptAt: number;
  /** Earliest time the next run can happen (0 = as soon as the symptom is seen). */
  nextAttemptAt: number;
}

export interface HealGovernorView {
  contextKey: string;
  symptoms: HealSymptomView[];
}

/** Plain, JSON-safe snapshot of the governor for panels and CDP checks. Read-only: it never changes the state. */
export function describeHealGovernor(
  state: HealGovernorState,
  now: number,
  config?: Partial<HealGovernorConfig>,
): HealGovernorView {
  const cfg = resolveConfig(config);
  return {
    contextKey: state.contextKey,
    symptoms: Array.from(state.episodes, ([symptom, episode]) => ({
      symptom,
      attempts: episode.attempts,
      escalations: episode.escalations,
      circuit: circuitOf(episode, now, cfg),
      lastSeenAt: episode.lastSeenAt,
      lastAttemptAt: episode.lastAttemptAt,
      nextAttemptAt: nextDueAt(episode, now, cfg),
    })),
  };
}
