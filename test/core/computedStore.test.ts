import { createStore } from '../../src';
import { flushPromises } from '../testHelpers';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vite-plus/test';

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('computed store recalculation', () => {
  test('does not recalculate when a dependency is set to an equal value', () => {
    const dep = createStore({ a: 1 });
    const getter = vi.fn(({ use }) => use(dep).a * 2);
    const computed = createStore(getter);

    expect(computed.get()).toBe(2);
    dep.set({ a: 1 });
    expect(computed.get()).toBe(2);
    expect(getter).toHaveBeenCalledTimes(1);
  });

  test('does not recalculate when a dependency is set to an equal value while subscribed', () => {
    const dep = createStore({ a: 1 });
    const getter = vi.fn(({ use }) => use(dep).a * 2);
    const computed = createStore(getter);
    const listener = vi.fn();
    computed.subscribe(listener);

    dep.set({ a: 1 });
    expect(computed.get()).toBe(2);
    expect(getter).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledTimes(1);
  });

  test('does not recalculate when an unrelated store changes', () => {
    const dep = createStore(1);
    const unrelated = createStore(1);
    const getter = vi.fn(({ use }) => use(dep) * 2);
    const computed = createStore(getter);

    computed.get();
    unrelated.set(2);
    computed.get();
    expect(getter).toHaveBeenCalledTimes(1);
  });

  test('recalculates when a dependency changes', () => {
    const dep = createStore(1);
    const getter = vi.fn(({ use }) => use(dep) * 2);
    const computed = createStore(getter);

    expect(computed.get()).toBe(2);
    dep.set(2);
    expect(computed.get()).toBe(4);
    expect(getter).toHaveBeenCalledTimes(2);
  });

  test('recalculates when a transitive dependency changes', () => {
    const dep = createStore(1);
    const middle = createStore<number>(({ use }) => use(dep) + 1);
    const computed = createStore(({ use }) => use(middle) * 2);

    expect(computed.get()).toBe(4);
    dep.set(2);
    expect(computed.get()).toBe(6);
  });

  test('a listener of the dependency that runs first sees the new value', () => {
    const dep = createStore(1);
    const computed = createStore<number>(({ use }) => use(dep) * 2);
    const seen: number[] = [];

    // Subscribed before the computed store watches `dep`, so it is notified first.
    dep.subscribe(() => seen.push(computed.get()));
    computed.subscribe(() => undefined);

    dep.set(2);
    expect(seen).toEqual([2, 4]);
  });
});

describe('computed store dependency subscriptions', () => {
  test('keeps dependency subscriptions across recalculations', () => {
    const source = createStore(1);
    const subscribe = vi.fn((listener: () => void, options?: { runNow?: boolean }) =>
      source.subscribe(listener, options),
    );
    const dep = { get: source.get, set: source.set, subscribe, invalidate: source.invalidate };
    const computed = createStore(({ use }) => use(dep) * 2);
    const listener = vi.fn();
    computed.subscribe(listener);

    dep.set(2);
    dep.set(3);

    expect(listener.mock.calls.map(([value]) => value)).toEqual([2, 4, 6]);
    expect(subscribe).toHaveBeenCalledTimes(1);
  });

  test('drops dependencies that are no longer used', () => {
    const useA = createStore(true);
    const a = createStore(1);
    const b = createStore(10);
    const getter = vi.fn(({ use }) => (use(useA) ? use(a) : use(b)));
    const computed = createStore(getter);
    computed.subscribe(() => undefined);

    expect(a.isActive()).toBe(true);
    expect(b.isActive()).toBe(false);

    useA.set(false);
    expect(computed.get()).toBe(10);
    expect(a.isActive()).toBe(false);
    expect(b.isActive()).toBe(true);

    getter.mockClear();
    a.set(2);
    expect(getter).not.toHaveBeenCalled();
  });

  test('keeps dependencies used after an await', async () => {
    const a = createStore(1);
    const b = createStore(10);
    const computed = createStore(async ({ use }) => {
      const valueA = use(a);
      await Promise.resolve();
      return valueA + use(b);
    });
    const listener = vi.fn();
    computed.subscribe(listener);
    await flushPromises();

    expect(b.isActive()).toBe(true);

    b.set(20);
    await expect(computed.get()).resolves.toBe(21);
    await flushPromises();
    expect(b.isActive()).toBe(true);
  });

  test('unsubscribes from dependencies when the last subscriber leaves', () => {
    const dep = createStore(1);
    const computed = createStore(({ use }) => use(dep) * 2);
    const cancel = computed.subscribe(() => undefined);

    expect(dep.isActive()).toBe(true);
    cancel();
    expect(dep.isActive()).toBe(false);
  });

  test('keeps dependency subscriptions while retained', () => {
    const dep = createStore(1);
    const computed = createStore(({ use }) => use(dep) * 2, { retain: 100 });
    const cancel = computed.subscribe(() => undefined);

    cancel();
    expect(dep.isActive()).toBe(true);
    vi.advanceTimersByTime(100);
    expect(dep.isActive()).toBe(false);
  });

  test('stops watching dependencies after the value is set directly', () => {
    const dep = createStore(1);
    const computed = createStore(({ use }) => use(dep) * 2);
    computed.subscribe(() => undefined);

    computed.set(100);
    expect(dep.isActive()).toBe(false);

    dep.set(2);
    expect(computed.get()).toBe(100);

    computed.invalidate();
    expect(computed.get()).toBe(4);
    expect(dep.isActive()).toBe(true);
  });
});

describe('computed store volatile dependencies', () => {
  test('recalculates when a dependency with cacheValue: false changes without notifying', () => {
    let external = 1;
    const volatile = createStore(() => external, { cacheValue: false });
    const computed = createStore(({ use }) => use(volatile) * 2);

    expect(computed.get()).toBe(2);
    external = 2;
    expect(computed.get()).toBe(4);
  });

  test('recalculates when a transitive dependency with cacheValue: false changes', () => {
    let external = 1;
    const volatile = createStore(() => external, { cacheValue: false });
    const middle = createStore<number>(({ use }) => use(volatile) + 1);
    const computed = createStore(({ use }) => use(middle) * 2);

    expect(computed.get()).toBe(4);
    external = 2;
    expect(computed.get()).toBe(6);
  });

  test('recalculates when a dependency that is not a store changes', () => {
    let external = 1;
    const storeLike = {
      get: () => external,
      subscribe: () => () => undefined,
      invalidate: () => undefined,
    };
    const computed = createStore(({ use }) => use(storeLike) * 2);

    expect(computed.get()).toBe(2);
    external = 2;
    expect(computed.get()).toBe(4);
  });
});

describe('computed store signal', () => {
  test('is aborted when the value is invalidated', () => {
    let signal: AbortSignal | undefined;
    const computed = createStore(({ signal: s }) => {
      signal = s;
      return 1;
    });

    computed.get();
    expect(signal?.aborted).toBe(false);
    computed.invalidate();
    expect(signal?.aborted).toBe(true);
  });

  test('is already aborted when first accessed after invalidation', async () => {
    let getSignal: (() => AbortSignal) | undefined;
    const computed = createStore((actions) => {
      getSignal = () => actions.signal;
      return 1;
    });

    computed.get();
    computed.invalidate();
    expect(getSignal?.().aborted).toBe(true);
  });
});

describe('computed store bookkeeping', () => {
  test('does not keep stopped calculations around while active', () => {
    const dep = createStore(1);
    const computed = createStore(({ use }) => use(dep) * 2);
    computed.subscribe(() => undefined);

    for (let index = 2; index < 100; index++) {
      dep.set(index);
    }

    expect((computed as any).replacedCalculations?.size ?? 0).toBe(0);
  });
});

describe('computed store volatile dependencies picked up late', () => {
  test('notices an async dependency that becomes volatile after an await', async () => {
    let external = 1;
    const volatile = createStore(() => external, { cacheValue: false });
    const asyncStore = createStore<Promise<number>>(async ({ use }) => {
      await Promise.resolve();
      return use(volatile);
    });
    const computed = createStore<Promise<number>>(({ use }) => use(asyncStore));

    await expect(computed.get()).resolves.toBe(1);
    external = 2;
    await expect(computed.get()).resolves.toBe(2);
  });
});

describe('computed store reentrant dependency changes', () => {
  test('keeps a dependency added by a recalculation that runs while pruning', () => {
    const useA = createStore(true);
    const b = createStore(0);
    // Deactivating `a` (when it is pruned) synchronously changes `b`.
    const a = createStore(1, {
      effect: () => () => b.set(1),
    });
    const x = createStore(100);

    const computed = createStore<number>(({ use }) => {
      if (use(useA)) {
        return use(a) + use(b);
      }

      // Only reached in the nested recalculation triggered by `b` changing during the prune.
      return use(b) > 0 ? use(x) : use(b);
    });
    const listener = vi.fn();
    computed.subscribe(listener);

    useA.set(false);
    expect(computed.get()).toBe(100);
    expect(x.isActive()).toBe(true);

    x.set(200);
    expect(listener).toHaveBeenLastCalledWith(200, 100);
  });
});

describe('computed store reentrant recalculation result', () => {
  test('get() returns the value of a recalculation that replaced it while pruning', () => {
    const useA = createStore(true);
    const b = createStore(0);
    const a = createStore(1, {
      effect: () => () => b.set(1),
    });
    const x = createStore(100);

    const computed = createStore<number>(({ use }) => {
      if (use(useA)) {
        return use(a) + use(b);
      }

      return use(b) > 0 ? use(x) : use(b);
    });
    const listener = vi.fn();
    computed.subscribe(listener);

    useA.set(false);
    expect(listener).toHaveBeenLastCalledWith(100, expect.anything());
    expect(computed.get()).toBe(100);
  });
});

describe('computed store reentrant validation', () => {
  test('get() returns the current value when validating replaced the calculation', () => {
    const flag = createStore(true);
    const e = createStore(0);
    // Deactivating `a` synchronously changes `e`.
    const a = createStore(1, {
      effect: () => () => e.set(1),
    });
    // `d` stays 10, but stops using `a` when `flag` turns false.
    const d = createStore<number>(({ use }) => {
      if (use(flag)) {
        use(a);
      }
      return 10;
    });
    const computed = createStore<number>(({ use }) => use(e) + use(d));

    // Subscribed to `flag` before `d` is, so this reads `computed` before anything is invalidated.
    const seen: number[] = [];
    flag.subscribe(() => seen.push(computed.get()), { runNow: false });
    computed.subscribe(() => undefined);
    expect(computed.get()).toBe(10);

    flag.set(false);
    expect(e.get()).toBe(1);
    expect(seen).toEqual([11]);
    expect(computed.get()).toBe(11);
  });
});
