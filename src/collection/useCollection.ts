import type { ClientCollection, QueryState } from '@collection/client';
import type { Collection } from '@collection/collection';
import type { FilterInput } from '@collection/filter';
import type { GetParam } from '@collection/types';
import { useCallback, useSyncExternalStore } from 'react';

export interface UseCollectionOptions<TCollection extends Collection, F = unknown> {
  query: FilterInput<GetParam<TCollection, 'item'>, F>;
}

/** Subscribe to a query. Returns the items along with the sync state. */
export function useCollectionQuery<TCollection extends Collection, const F>(
  client: ClientCollection<TCollection>,
  useOptions: UseCollectionOptions<TCollection, F>,
): QueryState<TCollection> {
  const collQuery = client.getQuery(useOptions.query as GetParam<TCollection, 'query'>);

  return useSyncExternalStore(
    useCallback(
      (callback) => collQuery.subscribe(() => callback(), { runNow: false }),
      [collQuery],
    ),
    () => collQuery.get(),
    () => collQuery.get(),
  );
}

/** Subscribe to a query. Returns the items that are currently known. */
export function useCollection<TCollection extends Collection, const F>(
  client: ClientCollection<TCollection>,
  useOptions: UseCollectionOptions<TCollection, F>,
): GetParam<TCollection, 'item'>[] {
  return useCollectionQuery(client, useOptions).items;
}
