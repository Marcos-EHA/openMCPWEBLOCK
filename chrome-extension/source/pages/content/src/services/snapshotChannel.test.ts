import { describe, expect, it } from 'bun:test';
import { createSnapshotChannel } from './snapshotChannel';

describe('createSnapshotChannel', () => {
  it('has no latest value before the first publish', () => {
    const channel = createSnapshotChannel<number>();
    expect(channel.latest()).toBeNull();
    expect(channel.listenerCount()).toBe(0);
  });

  it('remembers the latest published value', () => {
    const channel = createSnapshotChannel<number>();
    channel.publish(1);
    channel.publish(2);
    expect(channel.latest()).toBe(2);
  });

  it('notifies listeners on every publish', () => {
    const channel = createSnapshotChannel<number>();
    const seen: number[] = [];
    channel.subscribe(value => seen.push(value));
    channel.publish(1);
    channel.publish(2);
    expect(seen).toEqual([1, 2]);
  });

  it('does not replay by default but replays the latest value on request', () => {
    const channel = createSnapshotChannel<string>();
    channel.publish('a');
    const plain: string[] = [];
    const replayed: string[] = [];
    channel.subscribe(value => plain.push(value));
    channel.subscribe(value => replayed.push(value), { replay: true });
    expect(plain).toEqual([]);
    expect(replayed).toEqual(['a']);
  });

  it('does not replay when nothing was published yet', () => {
    const channel = createSnapshotChannel<string>();
    const seen: string[] = [];
    channel.subscribe(value => seen.push(value), { replay: true });
    expect(seen).toEqual([]);
  });

  it('stops notifying after unsubscribe and tracks the listener count', () => {
    const channel = createSnapshotChannel<number>();
    const seen: number[] = [];
    const unsubscribe = channel.subscribe(value => seen.push(value));
    expect(channel.listenerCount()).toBe(1);
    channel.publish(1);
    unsubscribe();
    expect(channel.listenerCount()).toBe(0);
    channel.publish(2);
    expect(seen).toEqual([1]);
  });

  it('isolates a throwing listener from the rest', () => {
    const channel = createSnapshotChannel<number>();
    const seen: number[] = [];
    channel.subscribe(() => {
      throw new Error('broken panel');
    });
    channel.subscribe(value => seen.push(value));
    expect(() => channel.publish(7)).not.toThrow();
    expect(seen).toEqual([7]);
    expect(channel.latest()).toBe(7);
  });

  it('tolerates a listener that unsubscribes itself while being notified', () => {
    const channel = createSnapshotChannel<number>();
    const seen: number[] = [];
    const unsubscribe = channel.subscribe(value => {
      seen.push(value);
      unsubscribe();
    });
    channel.subscribe(value => seen.push(value * 10));
    channel.publish(1);
    channel.publish(2);
    expect(seen).toEqual([1, 10, 20]);
    expect(channel.listenerCount()).toBe(1);
  });
});
