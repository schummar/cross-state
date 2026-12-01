import { createStore } from '../../src';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vite-plus/test';

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('store.once', () => {
  test('rejects right away when the signal is already aborted', async () => {
    const store = createStore<number | undefined>(undefined);
    const ac = new AbortController();
    ac.abort('gone');

    await expect(store.once({ signal: ac.signal })).rejects.toBe('gone');
    expect(store.isActive()).toBe(false);
  });

  test('unsubscribes synchronously when the condition is met', async () => {
    const store = createStore(0);
    const promise = store.once((value) => value > 0);
    expect(store.isActive()).toBe(true);

    store.set(1);
    expect(store.isActive()).toBe(false);
    await expect(promise).resolves.toBe(1);
  });

  test('unsubscribes synchronously when the condition is already met', async () => {
    const store = createStore(1);
    const promise = store.once((value) => value > 0);

    expect(store.isActive()).toBe(false);
    await expect(promise).resolves.toBe(1);
  });

  test('unsubscribes and clears the timeout when cancelled', async () => {
    const store = createStore<number | undefined>(undefined);
    const promise = store.once({ timeout: 1000 });

    promise.cancel();
    expect(store.isActive()).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    await expect(promise).rejects.toThrow('cancelled');
  });

  test('unsubscribes when the signal aborts', async () => {
    const store = createStore<number | undefined>(undefined);
    const ac = new AbortController();
    const promise = store.once({ signal: ac.signal, timeout: 1000 });

    ac.abort('stop');
    expect(store.isActive()).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    await expect(promise).rejects.toBe('stop');
  });

  test('unsubscribes when timing out', async () => {
    const store = createStore<number | undefined>(undefined);
    const promise = store.once({ timeout: 1000 });
    const result = expect(promise).rejects.toThrow('timeout');

    vi.advanceTimersByTime(1000);
    expect(store.isActive()).toBe(false);
    await result;
  });

  test('clears the timeout when resolved', async () => {
    const store = createStore<number | undefined>(undefined);
    const promise = store.once({ timeout: 1000 });

    store.set(1);
    expect(vi.getTimerCount()).toBe(0);
    await expect(promise).resolves.toBe(1);
  });
});
