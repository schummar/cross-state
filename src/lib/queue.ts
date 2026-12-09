import type { MaybePromise } from './maybePromise';
import type { Listener } from '@core';
import isPromise from '@lib/isPromise';

type Action<T> = () => MaybePromise<T>;

export interface Queue {
  <T>(action: Action<T>, ref?: any): Promise<T>;
  clear: () => void;
  whenDone: () => Promise<void>;
  size: number;
  getRefs: () => any[];
}

export function queue(): Queue {
  const q: {
    action: Action<any>;
    resolve: (value: any) => void;
    reject: (error: unknown) => void;
    ref?: any;
  }[] = [];
  const completionListeners = new Set<Listener<void>>();
  let active = false;

  const notify = () => {
    for (const listener of completionListeners) {
      listener();
    }

    completionListeners.clear();
  };

  const run = async () => {
    if (!active) {
      active = true;

      let next;
      while ((next = q.shift())) {
        try {
          let result = next.action();
          if (isPromise(result)) {
            result = await result;
          }

          next.resolve(result);
        } catch (error) {
          next.reject(error);
        }
      }

      active = false;
      notify();
    }
  };

  const result = Object.assign(
    <T>(action: Action<T>, ref?: any) => {
      return new Promise<T>((resolve, reject) => {
        q.push({ action, resolve, reject, ref });
        void run();
      });
    },
    {
      clear() {
        q.length = 0;
      },

      whenDone() {
        if (!active) {
          return Promise.resolve();
        }

        return new Promise<void>((resolve) => {
          completionListeners.add(resolve);
        });
      },

      size: 0,

      getRefs() {
        return q.map((item) => item.ref).filter((x) => x !== undefined);
      },
    },
  );

  // Object.assign would copy the value of a getter - which stays 0 forever
  Object.defineProperty(result, 'size', { get: () => q.length, enumerable: true });

  return result;
}
