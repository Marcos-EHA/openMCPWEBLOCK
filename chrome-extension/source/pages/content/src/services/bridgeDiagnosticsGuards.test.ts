import { describe, expect, it } from 'bun:test';
import { isFresh, shouldPersist } from './bridgeDiagnosticsGuards';

describe('isFresh', () => {
  it('is fresh only inside the ttl window', () => {
    expect(isFresh(1_000, 1_500, 900)).toBe(true);
    expect(isFresh(1_000, 1_899, 900)).toBe(true);
    expect(isFresh(1_000, 1_900, 900)).toBe(false);
    expect(isFresh(1_000, 5_000, 900)).toBe(false);
  });

  it('treats a never-stamped value as stale', () => {
    expect(isFresh(0, 100, 900)).toBe(false);
    expect(isFresh(-5, 100, 900)).toBe(false);
  });

  it('treats a clock that moved backwards as stale instead of freezing the cache', () => {
    expect(isFresh(10_000, 9_000, 900)).toBe(false);
  });
});

describe('shouldPersist', () => {
  const base = { lastWriteAt: 100_000, lastSignature: 'a', signature: 'a', refreshMs: 20_000, changeGapMs: 5_000 };

  it('always writes the first time', () => {
    expect(shouldPersist({ ...base, now: 100_001, lastWriteAt: 0, lastSignature: '' })).toBe(true);
  });

  it('skips an unchanged state until the refresh interval elapses', () => {
    expect(shouldPersist({ ...base, now: 100_000 + 4_500 })).toBe(false);
    expect(shouldPersist({ ...base, now: 100_000 + 19_999 })).toBe(false);
    expect(shouldPersist({ ...base, now: 100_000 + 20_000 })).toBe(true);
  });

  it('writes a changed state, but debounces flapping inside the change gap', () => {
    expect(shouldPersist({ ...base, signature: 'b', now: 100_000 + 1_000 })).toBe(false);
    expect(shouldPersist({ ...base, signature: 'b', now: 100_000 + 5_000 })).toBe(true);
  });

  it('writes again after a clock regression instead of getting stuck', () => {
    expect(shouldPersist({ ...base, now: 90_000 })).toBe(true);
  });

  it('does not write on every 4.5s watchdog tick for a stable state (regression guard for the old unthrottled writes)', () => {
    let lastWriteAt = 0;
    let writes = 0;
    for (let tick = 0; tick < 40; tick++) {
      const now = 1_000 + tick * 4_500; // 3 minutes of ticks
      if (shouldPersist({ now, lastWriteAt, lastSignature: 's', signature: 's', refreshMs: 20_000, changeGapMs: 5_000 })) {
        writes++;
        lastWriteAt = now;
      }
    }
    // First write + one refresh per ~22.5s (every 5th tick): far below 40 unthrottled writes.
    expect(writes).toBeLessThanOrEqual(9);
    expect(writes).toBeGreaterThanOrEqual(2);
  });
});
