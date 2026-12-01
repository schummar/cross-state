import { createStore } from '../../src';
import { describe, expect, test } from 'vite-plus/test';

describe('passive listeners', () => {
  test('do not activate the store', () => {
    const store = createStore(1);
    const cancel = store.subscribe(() => undefined, { passive: true });

    expect(store.isActive()).toBe(false);
    cancel();
    expect(store.isActive()).toBe(false);
  });

  test('cancelling a passive listener does not deactivate the store', () => {
    const store = createStore(1);
    store.subscribe(() => undefined);
    const cancel = store.subscribe(() => undefined, { passive: true });

    cancel();
    expect(store.isActive()).toBe(true);
  });

  test('are notified after active listeners, regardless of subscription order', () => {
    const store = createStore(1);
    const calls: string[] = [];

    store.subscribe(() => calls.push('passive'), { passive: true, runNow: false });
    store.subscribe(() => calls.push('active'), { runNow: false });

    store.set(2);
    expect(calls).toEqual(['active', 'passive']);
  });

  test('listeners added while notifying are not called in the same round', () => {
    const store = createStore(1);
    const late: number[] = [];

    store.subscribe(
      (value) => {
        if (value === 2) {
          store.subscribe((v) => late.push(v), { runNow: false });
          store.subscribe((v) => late.push(v), { passive: true, runNow: false });
        }
      },
      { runNow: false },
    );

    store.set(2);
    expect(late).toEqual([]);
    store.set(3);
    expect(late).toEqual([3, 3]);
  });
});
