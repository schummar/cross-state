import type {
  CalculationActions,
  Cancel,
  DisposableCancel,
  Duration,
  Effect,
  EffectOptions,
  Listener,
  Selector,
  StoreLike,
  SubscribeOptions,
  Update,
} from './commonTypes';
import { autobind } from '@lib/autobind';
import {
  bumpGlobalVersion,
  calculatedValue,
  staticValue,
  type CalculatedValue,
  type CalculationHost,
  isStable,
  setStable,
} from '@lib/calculatedValue';
import { debounce } from '@lib/debounce';
import disposable from '@lib/disposable';
import { calcDuration } from '@lib/duration';
import { deepEqual } from '@lib/equals';
import { forwardError } from '@lib/forwardError';
import { isObject } from '@lib/helpers';
import { makeSelector } from '@lib/makeSelector';
import type { AnyPath, ValidPath, ValidSettablePath, Value } from '@lib/path';
import { PromiseWithCancel } from '@lib/promiseWithCancel';
import { get, set } from '@lib/propAccess';
import { arrayMethods, mapMethods, recordMethods, setMethods } from '@lib/standardMethods';
import { throttle } from '@lib/throttle';

export type StoreMethods = Record<string, (...args: any[]) => any>;

export type BoundStoreMethods<T, Methods extends StoreMethods> = Methods &
  ThisType<Store<T> & Methods>;

export interface StoreOptions<T> {
  retain?: Duration;
  equals?: SubscribeOptions['equals'];
  effect?: Effect<Store<T>> | { effect: Effect<Store<T>>; retain?: Duration };
  cacheValue?: boolean;
}

export interface StoreOptionsWithMethods<T, Methods extends StoreMethods> extends StoreOptions<T> {
  methods?: Methods & ThisType<Store<T> & Methods & StandardMethods<T>>;
}

export type Calculate<T> = (helpers: CalculationActions<T>) => T;

type StandardMethods<T> =
  T extends Map<any, any>
    ? typeof mapMethods
    : T extends Set<any>
      ? typeof setMethods
      : T extends Array<any>
        ? typeof arrayMethods
        : T extends Record<any, any>
          ? typeof recordMethods
          : Record<string, never>;

type StoreWithMethods<T, Methods extends StoreMethods> = Store<T> &
  Omit<BoundStoreMethods<T, Methods>, keyof Store<T>> &
  StandardMethods<T>;

export interface OnceOptions {
  signal?: AbortSignal;
  timeout?: Duration;
}

function noop() {
  return undefined;
}

const noListeners: readonly Listener[] = [];

export class Store<T> {
  private static hooks?: Set<(this: Store<any>, store: Store<any>) => void>;

  static addHook(hook: (store: Store<any>) => void): DisposableCancel {
    this.hooks ??= new Set();
    this.hooks.add(hook);
    return disposable(() => this.hooks?.delete(hook));
  }

  version?: string;

  protected calculatedValue?: CalculatedValue<T>;
  protected defaultValue?: CalculatedValue<T>;

  /** Listeners that keep the store active. Notified before passive listeners. */
  protected activeListeners: Set<Listener> = new Set();

  /** Listeners subscribed with `passive: true`. */
  protected passiveListeners: Set<Listener> = new Set();

  protected effects: Map<
    Effect<Store<T>>,
    { handle?: Cancel; retain?: number; timeout?: ReturnType<typeof setTimeout> }
  > = new Map();

  protected notifyId = {};

  /** Subscriptions to the dependencies of calculated values, kept across recalculations. */
  protected dependencySubscriptions?: Map<StoreLike<any>, Cancel>;

  /** Whether calculated values should watch their dependencies. Follows the store's effects, including `retain`. */
  protected calculationActive = false;

  protected calculationHost?: CalculationHost;

  /** Calculations that were replaced without being stopped. They are deactivated together with the store. */
  protected replacedCalculations?: Set<CalculatedValue<T>>;

  constructor(
    public readonly getter: T | Calculate<T>,
    public readonly options: StoreOptions<T> = {},
    public readonly derivedFrom?: {
      store: Store<any>;
      selectors: (Selector<any, any> | AnyPath)[];
      updater: (state: any) => void;
    },
  ) {
    autobind(Store);
    setStable(this, options.cacheValue !== false);

    if (typeof getter !== 'function') {
      this.calculatedValue = this.defaultValue = staticValue(getter);
    }

    for (const hook of Store.hooks ?? []) {
      hook.apply(this, [this]);
    }

    if (options.effect instanceof Function) {
      this.addEffect(options.effect);
    } else if (options.effect) {
      this.addEffect(options.effect.effect, { retain: options.effect.retain });
    }

    if (typeof getter === 'function') {
      this.addEffect(() => {
        this.calculationActive = true;
        this.calculatedValue?.activate?.();

        return () => {
          this.calculationActive = false;
          this.calculatedValue?.deactivate?.();
          this.unwatchDependencies();

          if (this.replacedCalculations) {
            for (const calculation of this.replacedCalculations) {
              calculation.deactivate?.();
            }
            this.replacedCalculations.clear();
          }
        };
      });
    }
  }

  get(): T {
    const current = this.calculatedValue;

    if (current?.check()) {
      return current.value;
    }

    return this.getSlow(current);
  }

  /** The rare path of {@link get}, kept separate so `get` stays small. */
  protected getSlow(checked: CalculatedValue<T> | undefined): T {
    // Reading dependencies while checking can synchronously replace the calculation (e.g. an
    // effect teardown changing another dependency). Then start over with the current one.
    if (this.calculatedValue !== checked) {
      return this.get();
    }

    if (checked) {
      checked.stop();
      this.calculatedValue = undefined;
    }

    return this.recalculate().value;
  }

  /**
   * Run the getter and make the result the current value, without notifying.
   * The previous calculation should have been stopped, unless it is supposed to keep running (e.g. a
   * background update in a cache) - then it is deactivated together with the store.
   */
  protected recalculate(): CalculatedValue<T> {
    const previous = this.calculatedValue;

    if (previous?.mayHaveConnection && this.calculationActive) {
      (this.replacedCalculations ??= new Set()).add(previous);
    }

    this.calculationHost ??= {
      notify: () => this.notify(),
      isActive: () => this.calculationActive,
      watch: (dependency) => this.watchDependency(dependency),
      prune: (calculation, dependencies) => {
        const subscriptions = this.dependencySubscriptions;

        if (this.calculatedValue !== calculation || !subscriptions) {
          return;
        }

        // Cancelling can synchronously change other dependencies and trigger a nested
        // recalculation, which adds subscriptions and prunes for itself. So iterate a snapshot
        // and stop once this calculation is no longer current.
        for (const [dependency, cancel] of Array.from(subscriptions)) {
          if (this.calculatedValue !== calculation) {
            return;
          }

          if (!dependencies.has(dependency) && subscriptions.get(dependency) === cancel) {
            subscriptions.delete(dependency);
            cancel();
          }
        }
      },
      settled: (calculation) => {
        // A replaced calculation only needs tearing down if it ended up with a connection.
        if (!calculation.mayHaveConnection) {
          this.replacedCalculations?.delete(calculation);
        }
      },
      setStable: (calculation, stable) => {
        if (this.calculatedValue !== calculation) {
          return;
        }

        // Dependents may have validated against this store while it was stable. Make them check.
        if (!stable && isStable(this)) {
          bumpGlobalVersion();
        }

        setStable(this, stable);
      },
    };

    const calculation = calculatedValue(this, this.calculationHost);
    this.calculatedValue = calculation;
    setStable(this, calculation.isStable);
    calculation.pruneDependencies?.();

    // Pruning can synchronously trigger a nested recalculation that replaces this one.
    return this.calculatedValue ?? calculation;
  }

  protected watchDependency(dependency: StoreLike<any>): void {
    const subscriptions = (this.dependencySubscriptions ??= new Map());

    if (subscriptions.has(dependency)) {
      return;
    }

    const cancel = dependency.subscribe(
      () => {
        if (this.calculatedValue?.hasDependency?.(dependency)) {
          this.invalidate();
        }
      },
      { runNow: false },
    );

    // Subscribing activates the dependency, whose effects might have led to a nested call
    // subscribing already. Keep that one instead of overwriting (and leaking) it.
    if (subscriptions.has(dependency)) {
      cancel();
      return;
    }

    subscriptions.set(dependency, cancel);
  }

  protected unwatchDependencies(): void {
    if (!this.dependencySubscriptions) {
      return;
    }

    // Take the entries out first: cancelling might synchronously add new subscriptions, which
    // must stay tracked.
    const cancels = [...this.dependencySubscriptions.values()];
    this.dependencySubscriptions.clear();

    for (const cancel of cancels) {
      cancel();
    }
  }

  set(update: Update<T>): void;

  set<const P>(path: ValidPath<T, P>, update: Update<Value<T, P>>): void;

  set(...args: any[]): void {
    const path: any = args.length > 1 ? args[0] : [];
    let update: Update<any> = args.length > 1 ? args[1] : args[0];

    if (update instanceof Function) {
      const before = this.get();
      const valueBefore = get(before, path);
      const valueAfter = update(valueBefore);
      update = set(before, path, valueAfter);
    } else if (path.length > 0) {
      update = set(this.get(), path, update);
    }

    if (this.derivedFrom) {
      this.derivedFrom.updater(update);
      return;
    }

    const previous = this.calculatedValue;
    previous?.stop();
    this.calculatedValue = staticValue(update);

    if (!previous || !previous.isStable || previous.hasDependency) {
      // The previous value was calculated: stop watching its dependencies.
      this.unwatchDependencies();
      setStable(this, this.options.cacheValue !== false);
    }

    this.notify();
  }

  invalidate(recursive?: boolean): void {
    if (recursive) {
      this.calculatedValue?.invalidateDependencies(recursive);
    }

    this.calculatedValue?.stop();
    this.calculatedValue = this.defaultValue;
    if (this.defaultValue) {
      setStable(this, this.options.cacheValue !== false);
    }
    this.notify();
  }

  subscribe(
    listener: Listener<T, { cancel: Cancel }>,
    options?: SubscribeOptions,
  ): DisposableCancel {
    const {
      passive,
      runNow = true,
      throttle: throttleOption,
      debounce: debounceOption,
      equals = this.options.equals ?? deepEqual,
      signal,
    } = options ?? {};

    if (signal?.aborted) {
      return disposable(() => {});
    }

    let isSetup = false;
    let previousValue: { value: T } | undefined;

    const notifyListener = () => {
      if (!isSetup) {
        return;
      }

      const value = passive ? this.calculatedValue : { value: this.get() };

      if (!value) {
        return;
      }

      if (previousValue && equals(value.value, previousValue.value)) {
        return;
      }

      const _previousValue = previousValue?.value;
      previousValue = this.calculatedValue && { value: this.calculatedValue?.value };

      try {
        listener.apply({ cancel }, [value.value, _previousValue]);
      } catch (error) {
        forwardError(error);
      }
    };

    let innerListener = notifyListener;

    if (throttleOption) {
      innerListener = throttle(notifyListener, throttleOption);
    } else if (debounceOption) {
      innerListener = debounce(notifyListener, debounceOption);
    }

    const listeners = passive ? this.passiveListeners : this.activeListeners;
    listeners.add(innerListener);

    const cancel = () => {
      if (listeners.delete(innerListener) && !passive) {
        this.onUnsubscribe();
      }
    };

    if (!passive) {
      this.onSubscribe();
    }

    isSetup = true;

    if (runNow) {
      // With `waitOnRunNow: false`, only changes are debounced, not the initial call.
      const runImmediately =
        innerListener !== notifyListener &&
        !throttleOption &&
        typeof debounceOption === 'object' &&
        'waitOnRunNow' in debounceOption &&
        debounceOption.waitOnRunNow === false;

      if (runImmediately) {
        // Drop debounce work queued while subscribing (e.g. by an activation effect), like a flush would.
        (innerListener as ReturnType<typeof debounce>).cancel();
        notifyListener();
      } else {
        innerListener();
      }
    } else {
      previousValue = passive
        ? this.calculatedValue && { value: this.calculatedValue.value }
        : { value: this.get() };
    }

    signal?.addEventListener('abort', cancel);
    return disposable(cancel);
  }

  once<S extends T>(
    condition: (value: T) => value is S,
    options?: OnceOptions,
  ): PromiseWithCancel<S>;

  once(condition: (value: T) => boolean, options?: OnceOptions): PromiseWithCancel<T>;

  once(options?: OnceOptions): PromiseWithCancel<Exclude<T, undefined>>;

  once(
    ...args: [condition: (value: any) => boolean, options?: OnceOptions] | [options?: OnceOptions]
  ): PromiseWithCancel<any> {
    const condition = args[0] instanceof Function ? args[0] : (x: T) => x !== undefined;
    const options = args[0] instanceof Function ? args[1] : args[0];

    return new PromiseWithCancel<T>((resolve, reject, signal) => {
      const externalSignal = options?.signal;

      if (externalSignal?.aborted) {
        reject(externalSignal.reason ?? new Error('cancelled'));
        return;
      }

      let isDone = false;
      let unsubscribe: Cancel | undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;

      const finish = (deferUnsubscribe = false) => {
        isDone = true;
        clearTimeout(timer);
        signal.removeEventListener('abort', onCancel);
        externalSignal?.removeEventListener('abort', onExternalAbort);

        if (deferUnsubscribe) {
          // Give code awaiting the result a chance to subscribe before the store might deactivate.
          setTimeout(() => unsubscribe?.());
        } else {
          unsubscribe?.();
        }
      };

      // Calling `cancel()` on the returned promise rejects it - just clean up here.
      const onCancel = () => finish();

      const onExternalAbort = () => {
        finish();
        reject(externalSignal?.reason ?? new Error('cancelled'));
      };

      unsubscribe = this.subscribe((value) => {
        if (isDone) {
          return;
        }

        let isMatch;
        try {
          isMatch = condition(value);
        } catch (error) {
          finish(true);
          reject(error);
          return;
        }

        if (isMatch) {
          finish(true);
          resolve(value);
        }
      });

      // The condition might already have been met while subscribing.
      if (isDone) {
        return;
      }

      // Or the signal got aborted while subscribing, e.g. by an effect of the store.
      if (externalSignal?.aborted) {
        onExternalAbort();
        return;
      }

      signal.addEventListener('abort', onCancel);
      externalSignal?.addEventListener('abort', onExternalAbort);

      if (options?.timeout !== undefined) {
        timer = setTimeout(() => {
          finish();
          reject(new Error('timeout'));
        }, calcDuration(options.timeout));
      }
    });
  }

  map<S>(selector: Selector<T, S>, updater?: (value: S) => Update<T>): Store<S>;

  map<const P>(selector: ValidSettablePath<T, P>): Store<Value<T, P>>;

  map(_selector: Selector<T, any> | AnyPath, ...args: any[]): Store<any> {
    const updater: ((value: any) => Update<T>) | undefined =
      _selector instanceof Function
        ? args[0]
        : (value) => (state) => set(state, _selector as any, value);

    const selector = makeSelector(_selector);

    const derivedFrom = {
      store: this.derivedFrom ? this.derivedFrom.store : this,
      selectors: this.derivedFrom ? [...this.derivedFrom.selectors, _selector] : [_selector],

      updater: (value: any) => {
        if (!updater) {
          throw new TypeError(
            'Can only update computed stores that either are derived from other stores using string selectors or have an updater function.',
          );
        }

        let update = updater(value);

        if (update instanceof Function) {
          update = update(this.get());
        }

        if (this.derivedFrom) {
          this.derivedFrom.updater(update);
        } else {
          this.set(update);
        }
      },
    };

    return new Store(
      ({ use }) => {
        return selector(use(this));
      },
      undefined,
      derivedFrom,
    );
  }

  /** Add an effect that will be executed when the store becomes active, which means when it has at least one subscriber.
   * @param effect
   * If there is already a subscriber, the effect will be executed immediately.
   * Otherweise it will be executed as soon as the first subscription is created.
   * Every time all subscriptions are removed and the first is created again, the effect will be executed again.
   * @param retain
   * If provided, delay tearing down effects when the last subscriber is removed. This is useful if a short gap in subscriber coverage is supposed to be ignored. E.g. when switching pages, the old page might unsubscribe, while the new page subscribes immediately after.
   * @returns
   * The effect can return a teardown callback, which will be executed when the last subscription is removed and potentially the ratain time has passed.
   */
  addEffect(
    effect: Effect<Store<T>>,
    { retain = this.options.retain, signal }: EffectOptions = {},
  ): DisposableCancel {
    if (signal?.aborted) {
      return disposable(() => {});
    }

    this.effects.set(effect, {
      handle: this.isActive() ? (effect.apply(this, [this]) ?? noop) : undefined,
      retain: retain !== undefined ? calcDuration(retain) : undefined,
    });

    const cancel = () => {
      const { handle, timeout } = this.effects.get(effect) ?? {};
      handle?.();

      if (timeout !== undefined) {
        clearTimeout(timeout);
      }

      this.effects.delete(effect);
    };

    signal?.addEventListener('abort', cancel);
    return disposable(cancel);
  }

  /** Return whether the store is currently active, which means whether it has at least one subscriber. */
  isActive(): boolean {
    return this.activeListeners.size > 0;
  }

  protected onSubscribe(): void {
    if (this.activeListeners.size > 1) return;

    for (const [effect, { handle, retain, timeout }] of this.effects.entries()) {
      if (timeout !== undefined) {
        clearTimeout(timeout);
      }

      this.effects.set(effect, {
        handle: handle ?? effect.apply(this, [this]) ?? noop,
        retain,
        timeout: undefined,
      });
    }
  }

  protected onUnsubscribe(): void {
    if (this.activeListeners.size > 0) return;

    for (const [effect, { handle, retain, timeout }] of this.effects.entries()) {
      if (!retain) {
        handle?.();

        if (timeout !== undefined) {
          clearTimeout(timeout);
        }

        this.effects.set(effect, {
          handle: undefined,
          retain,
          timeout: undefined,
        });

        continue;
      }

      const newTimeout =
        timeout ??
        (handle
          ? setTimeout(() => {
              handle();
              this.effects.set(effect, {
                handle: undefined,
                retain,
                timeout: undefined,
              });
            }, retain)
          : undefined);

      this.effects.set(effect, {
        handle,
        retain,
        timeout: newTimeout,
      });
    }
  }

  protected notify(): void {
    bumpGlobalVersion();

    const n = {};
    this.notifyId = n;

    // Snapshot both, so listeners added while notifying are not called in this round.
    const active = this.activeListeners.size > 0 ? Array.from(this.activeListeners) : noListeners;
    const passive =
      this.passiveListeners.size > 0 ? Array.from(this.passiveListeners) : noListeners;

    for (const listener of active) {
      listener();
      if (n !== this.notifyId) return;
    }

    for (const listener of passive) {
      listener();
      if (n !== this.notifyId) return;
    }
  }
}

function create<T>(calculate: Calculate<T>, options?: StoreOptions<T>): Store<T>;
function create<T, Methods extends StoreMethods = {}>(
  initialState: T,
  options?: StoreOptionsWithMethods<T, Methods>,
): StoreWithMethods<T, Methods>;
function create<T, Methods extends StoreMethods>(
  initialState: T | Calculate<T>,
  options?: StoreOptionsWithMethods<T, Methods>,
): StoreWithMethods<T, Methods> | Store<T> {
  options = { ...createStore.defaultOptions, ...options };

  const store = new Store(initialState, options);

  if (initialState instanceof Function) {
    return store;
  }

  let methods: StoreMethods | undefined = options?.methods;

  if (initialState instanceof Map) {
    methods = { ...mapMethods, ...methods };
  } else if (initialState instanceof Set) {
    methods = { ...setMethods, ...methods };
  } else if (Array.isArray(initialState)) {
    methods = { ...arrayMethods, ...methods };
  } else if (isObject(initialState)) {
    methods = { ...recordMethods, ...methods };
  }

  const boundMethods = Object.fromEntries(
    Object.entries(methods ?? ({} as BoundStoreMethods<T, any>))
      .filter(([name]) => !(name in store))
      .map(([name, action]) => [name, (action as any).bind(store)]),
  ) as BoundStoreMethods<T, any>;

  return Object.assign(store, boundMethods);
}

export const createStore: typeof create & { defaultOptions: StoreOptions<any> } =
  /* @__PURE__ */ Object.assign(create, {
    defaultOptions: {
      equals: deepEqual,
    } as StoreOptions<any>,
  });
