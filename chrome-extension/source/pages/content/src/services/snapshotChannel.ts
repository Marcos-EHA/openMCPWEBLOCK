/**
 * Minimal pub/sub that always remembers the latest value.
 *
 * The diagnostics watchdog publishes one health snapshot per tick and every panel (Sidebar header,
 * Health tab) reads it instead of inspecting the DOM on its own timer. Pure on purpose (no DOM,
 * no chrome.*) so it is unit-tested under Bun: see snapshotChannel.test.ts.
 */
export interface SnapshotChannel<T> {
  publish(value: T): void;
  /** Latest published value, or null before the first publish. */
  latest(): T | null;
  /**
   * Registers a listener and returns its unsubscribe function. With `replay` the listener is called
   * right away with the latest value when there is one.
   */
  subscribe(listener: (value: T) => void, options?: { replay?: boolean }): () => void;
  listenerCount(): number;
}

export function createSnapshotChannel<T>(): SnapshotChannel<T> {
  let current: T | null = null;
  const listeners = new Set<(value: T) => void>();

  const notify = (listener: (value: T) => void, value: T): void => {
    try {
      listener(value);
    } catch {
      // A faulty panel must never break the diagnostics loop or the other panels.
    }
  };

  return {
    publish(value) {
      current = value;
      // Iterate over a copy: a listener may unsubscribe (or subscribe another one) while being notified.
      for (const listener of Array.from(listeners)) notify(listener, value);
    },
    latest: () => current,
    subscribe(listener, options) {
      listeners.add(listener);
      if (options?.replay && current !== null) notify(listener, current);
      return () => {
        listeners.delete(listener);
      };
    },
    listenerCount: () => listeners.size,
  };
}
