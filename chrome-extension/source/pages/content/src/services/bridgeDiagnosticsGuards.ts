/**
 * Pure decision helpers for the bridge self-diagnostics performance guards.
 *
 * They hold no DOM, chrome.* or module state on purpose: the caller owns the
 * timestamps/signatures and these functions only decide. That keeps them
 * unit-testable under Bun (see bridgeDiagnosticsGuards.test.ts) without a browser.
 */

/**
 * True while a value stamped at `at` is still within `ttlMs` of `now`.
 * A value that was never stamped (`at <= 0`) or a clock that moved backwards counts as stale,
 * so a wrong system clock can never freeze a cache.
 */
export function isFresh(at: number, now: number, ttlMs: number): boolean {
  if (!(at > 0)) return false;
  const elapsed = now - at;
  return elapsed >= 0 && elapsed < ttlMs;
}

export interface PersistGateInput {
  now: number;
  /** Timestamp of the last write that actually happened (0 = never written). */
  lastWriteAt: number;
  /** Signature of the state last written. */
  lastSignature: string;
  /** Signature of the state about to be written. Must exclude volatile fields (timestamps, text length). */
  signature: string;
  /** Persisted data is refreshed after this long even when nothing meaningful changed. */
  refreshMs: number;
  /** Minimum gap between two writes caused only by a state change (debounce against flapping states). */
  changeGapMs: number;
}

/**
 * Decides whether a persisted write (web storage, chrome.storage) is due.
 *
 * - Never written yet -> write.
 * - Older than `refreshMs` -> write (keeps volatile fields reasonably fresh).
 * - Meaningful state changed -> write, but not more often than `changeGapMs`.
 * - Otherwise skip: an unchanged state must never hit storage on every tick, because each
 *   write fires `storage` / `chrome.storage.onChanged` events in every other tab and context.
 */
export function shouldPersist(input: PersistGateInput): boolean {
  const { now, lastWriteAt, lastSignature, signature, refreshMs, changeGapMs } = input;
  if (!(lastWriteAt > 0)) return true;
  const elapsed = now - lastWriteAt;
  if (elapsed < 0 || elapsed >= refreshMs) return true;
  return signature !== lastSignature && elapsed >= changeGapMs;
}
