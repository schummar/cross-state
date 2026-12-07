import type { CollQuery, QueryState, QueryStatus } from '@collection/client';
import type { Collection } from '@collection/collection';
import { createStore, type Store } from '@core/store';

type QueryItems<T extends CollQuery<any>[]> = {
  [K in keyof T]: T[K] extends CollQuery<infer C extends Collection>
    ? QueryState<C>['items']
    : never;
};

export interface CombinedQueryState<T extends CollQuery<any>[]> {
  /** The items of each query, in the order of the queries */
  items: QueryItems<T>;
  /** 'synced' once all queries are synced, 'pending' while any of them knows nothing yet, 'local' otherwise */
  status: QueryStatus;
  /** Whether all queries have items to show */
  isInitialized: boolean;
  /** Whether any query is being (re-)synchronized */
  isSyncing: boolean;
  /** The first error of any query */
  error?: string;
}

/**
 * Combines the state of several queries - of the same or of different collections - into one: "all loaded", "any error".
 * The queries are subscribed for as long as the combined store is.
 *
 * @example
 * const state = combineQueries(todoClient.getQuery({ done: false }), userClient.getQuery({}));
 * const { status, items: [todos, users] } = useStore(state);
 */
export function combineQueries<const T extends CollQuery<any>[]>(
  ...queries: T
): Store<CombinedQueryState<T>> {
  return createStore<CombinedQueryState<T>>(({ use }) => {
    const states = queries.map((query) => use(query) as QueryState<any>);

    const status: QueryStatus = states.some((state) => state.status === 'pending')
      ? 'pending'
      : states.every((state) => state.status === 'synced')
        ? 'synced'
        : 'local';

    return {
      items: states.map((state) => state.items) as QueryItems<T>,
      status,
      isInitialized: states.every((state) => state.isInitialized),
      isSyncing: states.some((state) => state.isSyncing),
      error: states.find((state) => state.error !== undefined)?.error,
    };
  });
}
