import { deepEqual } from './equals';
import type { Cache } from '@core';
import type {
  AsyncConnectionActions,
  CalculationActions,
  Cancel,
  Connection,
  StoreLike,
  Update,
} from '@core/commonTypes';
import type { Store } from '@core/store';
import type { CacheState } from '@lib/cacheState';
import { Deferred } from '@lib/deferred';
import isPromise from '@lib/isPromise';
import { PromiseWithState } from '@lib/promiseWithState';
import { queue, type Queue } from '@lib/queue';

/**
 * Incremented every time any store notifies its listeners. A calculated value that was last
 * validated at the current version cannot have stale dependencies, so it can skip comparing them.
 */
let globalVersion = 0;

export function bumpGlobalVersion(): void {
  globalVersion++;
}

/**
 * Set to `true` on stores whose value only changes together with a notification. Anything else -
 * stores with `cacheValue: false`, stores depending on such stores, or foreign store-like objects -
 * rules out skipping the dependency check based on the global version.
 */
const STABLE = Symbol('stable');

export function isStable(dependency: StoreLike<any>): boolean {
  return (dependency as { [STABLE]?: boolean })[STABLE] === true;
}

export function setStable(store: StoreLike<any>, stable: boolean): void {
  (store as { [STABLE]?: boolean })[STABLE] = stable;
}

/** What a calculated value needs from the store that owns it. */
export interface CalculationHost {
  notify(): void;
  /** Whether the store's effects are running, i.e. dependencies should be watched. */
  isActive(): boolean;
  /** Subscribe to a dependency, unless already subscribed. */
  watch(dependency: StoreLike<any>): void;
  /** Drop subscriptions to dependencies not in `dependencies`, if `calculatedValue` is still current. */
  prune(calculatedValue: CalculatedValue<any>, dependencies: ReadonlySet<StoreLike<any>>): void;
  /** Called once the getter's promise settled. */
  settled(calculatedValue: CalculatedValue<any>): void;
  /** Update the store's stability flag (see {@link STABLE}), if `calculatedValue` is still current. */
  setStable(calculatedValue: CalculatedValue<any>, stable: boolean): void;
}

export interface CalculatedValue<T> {
  readonly value: T;
  /** Whether the value is still up to date. */
  check(): boolean;
  stop(): void;
  invalidateDependencies(recursive?: boolean): void;
  activate?(): void;
  deactivate?(): void;
  hasDependency?(dependency: StoreLike<any>): boolean;
  /** Unwatch dependencies that are no longer used. Call once the calculated value is current. */
  pruneDependencies?(): void;
  /** Whether a connection is open, or could still be opened because the getter has not settled yet. */
  readonly mayHaveConnection?: boolean;
  /** Whether the value only becomes outdated together with a store notifying. */
  readonly isStable: boolean;
}

interface ConnectionState {
  active: boolean;
  cancel?: Cancel;
}

function noop() {
  return undefined;
}

export function calculatedValue<T>(store: Store<T>, host: CalculationHost): CalculatedValue<T> {
  const getter = store.getter;

  if (!(getter instanceof Function)) {
    return staticValue(getter);
  }

  const alwaysStale = store.options.cacheValue === false;
  // Kept as parallel arrays for fast iteration, plus a set for membership checks.
  const dependencies = new Set<StoreLike<any>>();
  const dependencyList: StoreLike<any>[] = [];
  const dependencyValues: unknown[] = [];
  let value: T | undefined;
  let initialValue: T | undefined;
  let validatedAt = globalVersion;
  let hasVolatileDependency = false;
  let isRunning = true;
  let isSettled = false;
  let isActive = false;
  let isStopped = false;

  // Only needed for `signal` and `connect`, so created on first use.
  let abortController: AbortController | undefined;
  let connection: ConnectionState | undefined;
  let connectionQueue: Queue | undefined;
  let whenConnected: Deferred | undefined;
  let whenRun: Deferred | undefined;

  function setCacheState(update: Update<CacheState<any>>) {
    if ('state' in store) {
      (store as unknown as Cache<any>).state.set(update);
    }
  }

  function closeConnection() {
    if (connection) {
      connection.active = false;
      connection.cancel?.();
      connectionQueue?.clear();
    }
  }

  /** Resolves once the getter has returned and, if it returned a promise, that promise settled. */
  function whenExecuted(): Promise<unknown> | undefined {
    if (isRunning) {
      whenRun ??= new Deferred();
      return whenRun.then(whenExecuted);
    }

    return isPromise(initialValue) ? initialValue.then(noop, noop) : undefined;
  }

  function use<S>(dependency: StoreLike<S>): S {
    const dependencyValue = dependency.get();

    if (!dependencies.has(dependency)) {
      dependencies.add(dependency);
      dependencyList.push(dependency);
      dependencyValues.push(dependencyValue);

      if (!hasVolatileDependency && !isStable(dependency)) {
        hasVolatileDependency = true;
        host.setStable(result, false);
      }

      if (isActive) {
        host.watch(dependency);
      }
    }

    return dependencyValue;
  }

  async function connect(createConnection: Connection<T>) {
    if (!isActive) {
      connection = { active: false };
      return;
    }

    const q = (connectionQueue ??= queue());
    void q(whenExecuted);
    whenConnected ??= new Deferred();

    const actions: AsyncConnectionActions<any> = {
      set(_value) {
        void q(() => {
          if (!connection?.active) {
            return;
          }

          value = _value;
          host.notify();
        });
      },
      updateValue(update) {
        void q(async () => {
          if (!connection?.active) {
            return;
          }

          if (update instanceof Function) {
            const currentValue = await value;

            if (!connection?.active) {
              return;
            }

            try {
              update = update(currentValue);
            } catch (error) {
              value = PromiseWithState.reject(error) as T;
              host.notify();
              connection.active = false;
              connection.cancel?.();
              return;
            }
          }

          value = PromiseWithState.resolve(update) as T;
          host.notify();
        });
      },
      updateError(error) {
        void q(() => {
          if (!connection?.active) {
            return;
          }

          connection.active = false;
          connection.cancel?.();

          setCacheState({
            status: 'error',
            error,
            isConnected: false,
            isUpdating: false,
            isStale: false,
          });

          value = PromiseWithState.reject(error) as T;
          host.notify();
        });
      },
      updateIsConnected(isConnected) {
        if (isConnected) {
          whenConnected?.resolve();
        }

        void q(() => {
          if (!connection?.active) {
            return;
          }

          setCacheState((state) => ({ ...state, isConnected }));
        });
      },
      close() {
        if (connection?.active) {
          store.invalidate();
        }
      },
    };

    connection = { active: true };
    let _cancel: Cancel | undefined = createConnection(actions as any);

    connection.cancel = () => {
      _cancel?.();
      _cancel = undefined;
    };

    if (!connection.active) {
      connection.cancel();
    }

    return whenConnected;
  }

  function activate() {
    if (isActive || isStopped) {
      return;
    }

    // A connection requested while inactive was never opened - calculate again to open it.
    if (connection) {
      store.invalidate();
      return;
    }

    isActive = true;

    for (const dependency of dependencyList) {
      host.watch(dependency);
    }
  }

  function deactivate() {
    if (!isActive) {
      return;
    }

    isActive = false;

    if (connection) {
      closeConnection();
      setCacheState((state) => ({ ...state, isConnected: false, isStale: true }));
    }
  }

  function check() {
    // Stopped also means replaced, which can happen while dependencies are read below.
    if (alwaysStale || isStopped) {
      return false;
    }

    if (validatedAt === globalVersion && !hasVolatileDependency) {
      return true;
    }

    const version = globalVersion;
    // A dependency might have started or stopped depending on something volatile.
    let volatile = false;

    for (let index = 0; index < dependencyList.length; index++) {
      const dependency = dependencyList[index]!;
      const currentValue = dependency.get();
      const dependencyValue = dependencyValues[index];

      if (currentValue !== dependencyValue && !deepEqual(currentValue, dependencyValue)) {
        return false;
      }

      volatile ||= !isStable(dependency);
    }

    if (volatile !== hasVolatileDependency) {
      hasVolatileDependency = volatile;
      host.setStable(result, !volatile);
    }

    validatedAt = version;
    return !isStopped;
  }

  function stop() {
    deactivate();
    isStopped = true;
    abortController?.abort();
    whenRun?.resolve();
    whenConnected?.resolve();
    closeConnection();
  }

  function invalidateDependencies(recursive?: boolean) {
    for (const dependency of dependencyList) {
      dependency.invalidate(recursive);
    }
  }

  const result: CalculatedValue<T> = {
    get value() {
      return value!;
    },
    check,
    stop,
    invalidateDependencies,
    activate,
    deactivate,
    hasDependency: (dependency) => dependencies.has(dependency),
    pruneDependencies() {
      // For promises, dependencies used after an `await` are only known once the promise settles.
      if (!isPromise(initialValue)) {
        prune();
      }
    },
    get isStable() {
      return !alwaysStale && !hasVolatileDependency;
    },
    get mayHaveConnection() {
      return !!connection?.active || !isSettled;
    },
  };

  function prune() {
    if (isActive) {
      host.prune(result, dependencies);
    }
  }

  const actions: CalculationActions<T> = {
    get signal() {
      if (!abortController) {
        abortController = new AbortController();

        if (isStopped) {
          abortController.abort();
        }
      }

      return abortController.signal;
    },
    use,
    connect,
  };

  if (host.isActive()) {
    activate();
  }

  try {
    value = getter(actions);
  } catch (error) {
    value = PromiseWithState.reject(error) as T;
    closeConnection();
  }

  initialValue = value;
  isRunning = false;
  whenRun?.resolve();

  if (isPromise(value)) {
    const settle = () => {
      isSettled = true;
      prune();
      host.settled(result);
    };
    value.then(settle, settle);
  } else {
    isSettled = true;
  }

  return result;
}

class StaticValue<T> implements CalculatedValue<T> {
  constructor(readonly value: T) {}

  check(): boolean {
    return true;
  }

  stop(): void {}

  invalidateDependencies(): void {}

  get isStable(): boolean {
    return true;
  }
}

export function staticValue<T>(value: T): CalculatedValue<T> {
  return new StaticValue(value);
}

export function staleValue<T>(value: T): CalculatedValue<T> {
  return {
    value,
    check: () => false,
    stop: () => undefined,
    invalidateDependencies: () => undefined,
    isStable: false,
  };
}
