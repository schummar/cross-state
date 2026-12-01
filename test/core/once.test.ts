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

  test('unsubscribes after resolving, leaving time to subscribe first', async () => {
    const effect = vi.fn();
    const store = createStore(0, { effect });
    const promise = store.once((value) => value > 0);

    store.set(1);
    await expect(promise).resolves.toBe(1);
    // Like code continuing after `await store.once()`:
    const cancel = store.subscribe(() => undefined);
    vi.runAllTimers();

    expect(effect).toHaveBeenCalledTimes(1);
    expect(store.isActive()).toBe(true);
    cancel();
    expect(store.isActive()).toBe(false);
  });

  test('unsubscribes after resolving when the condition is already met', async () => {
    const store = createStore(1);
    const promise = store.once((value) => value > 0);

    await expect(promise).resolves.toBe(1);
    vi.runAllTimers();
    expect(store.isActive()).toBe(false);
  });

  test('rejects and unsubscribes when the condition throws', async () => {
    const store = createStore(0);
    const promise = store.once(() => {
      throw new Error('broken condition');
    });

    await expect(promise).rejects.toThrow('broken condition');
    vi.runAllTimers();
    expect(store.isActive()).toBe(false);
  });

  test('rejects when the signal gets aborted while subscribing', async () => {
    const ac = new AbortController();
    const store = createStore<number | undefined>(undefined, {
      effect: () => ac.abort('aborted by effect'),
    });

    await expect(store.once({ signal: ac.signal })).rejects.toBe('aborted by effect');
    expect(store.isActive()).toBe(false);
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
    vi.advanceTimersByTime(0); // only the deferred unsubscribe, not the 1000ms timeout
    expect(vi.getTimerCount()).toBe(0);
    await expect(promise).resolves.toBe(1);
  });
});

/** Counts the abort listeners currently registered on each signal, by wrapping the signal's event methods. */
function trackAbortListeners() {
  const listeners = new Map<AbortSignal, Set<unknown>>();

  // Patch the prototype that actually defines the methods for signals in this environment.
  let proto: any = Object.getPrototypeOf(new AbortController().signal);
  while (proto && !Object.prototype.hasOwnProperty.call(proto, 'addEventListener')) {
    proto = Object.getPrototypeOf(proto);
  }
  const { addEventListener, removeEventListener } = proto;

  proto.addEventListener = function (this: AbortSignal, ...args: any[]) {
    if (args[0] === 'abort' && this instanceof AbortSignal) {
      let set = listeners.get(this);
      if (!set) {
        set = new Set();
        listeners.set(this, set);
      }
      set.add(args[1]);
    }
    return addEventListener.apply(this, args);
  };

  proto.removeEventListener = function (this: AbortSignal, ...args: any[]) {
    if (args[0] === 'abort') {
      listeners.get(this)?.delete(args[1]);
    }
    return removeEventListener.apply(this, args);
  };

  return {
    count: (signal: AbortSignal) => listeners.get(signal)?.size ?? 0,
    /** Abort listeners left on signals other than the given ones. */
    others: (...known: AbortSignal[]) =>
      [...listeners].filter(([signal]) => !known.includes(signal)).map(([, set]) => set.size),
    restore() {
      proto.addEventListener = addEventListener;
      proto.removeEventListener = removeEventListener;
    },
  };
}

describe('store.once abort listeners', () => {
  const tracker = { current: undefined as ReturnType<typeof trackAbortListeners> | undefined };

  beforeEach(() => {
    tracker.current = trackAbortListeners();
  });

  afterEach(() => {
    tracker.current?.restore();
  });

  const cases: [
    string,
    (
      store: ReturnType<typeof createStore<number | undefined>>,
      promise: any,
      ac: AbortController,
    ) => unknown,
  ][] = [
    ['resolve', (store) => store.set(1)],
    ['cancel', (_store, promise) => promise.cancel()],
    ['abort', (_store, _promise, ac) => ac.abort('stop')],
    ['timeout', () => vi.advanceTimersByTime(1000)],
  ];

  for (const [name, settle] of cases) {
    test(`are removed from both signals after ${name}`, async () => {
      const store = createStore<number | undefined>(undefined);
      const ac = new AbortController();
      const promise = store.once({ signal: ac.signal, timeout: 1000 });
      promise.catch(() => undefined);

      expect(tracker.current!.count(ac.signal)).toBe(1);

      settle(store, promise, ac);
      await promise.catch(() => undefined);

      expect(tracker.current!.count(ac.signal)).toBe(0);
      // At most the rejection listener PromiseWithCancel itself puts on its internal signal remains.
      expect(Math.max(0, ...tracker.current!.others(ac.signal))).toBeLessThanOrEqual(1);
    });
  }

  test('are removed from both signals when the condition throws', async () => {
    const store = createStore(0);
    const ac = new AbortController();
    const promise = store.once(
      (value) => {
        if (value > 0) throw new Error('broken');
        return false;
      },
      { signal: ac.signal },
    );

    store.set(1);
    await expect(promise).rejects.toThrow('broken');

    expect(tracker.current!.count(ac.signal)).toBe(0);
    expect(Math.max(0, ...tracker.current!.others(ac.signal))).toBeLessThanOrEqual(1);
  });
});
