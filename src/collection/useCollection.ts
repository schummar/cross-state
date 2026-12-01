import type { ClientCollection, QueryState } from '@collection/client';
import type { Collection } from '@collection/collection';
import type { FilterInput } from '@collection/filter';
import type { GetParam } from '@collection/types';
import { useCallback, useSyncExternalStore } from 'react';

/** Subscribe to the items that match a filter. Returns the items along with the sync state. */
export function useCollectionQuery<TCollection extends Collection, const F>(
  client: ClientCollection<TCollection>,
  filter: FilterInput<GetParam<TCollection, 'item'>, F>,
): QueryState<TCollection> {
  const collQuery = client.getQuery(filter as GetParam<TCollection, 'query'>);

  return useSyncExternalStore(
    useCallback(
      (callback) => collQuery.subscribe(() => callback(), { runNow: false }),
      [collQuery],
    ),
    () => collQuery.get(),
    () => collQuery.get(),
  );
}

/** Subscribe to the items that match a filter. Returns the items that are currently known. */
export function useCollection<TCollection extends Collection, const F>(
  client: ClientCollection<TCollection>,
  filter: FilterInput<GetParam<TCollection, 'item'>, F>,
): GetParam<TCollection, 'item'>[] {
  return useCollectionQuery(client, filter as GetParam<TCollection, 'query'>).items;
}
