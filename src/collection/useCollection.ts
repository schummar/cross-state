import type { ClientCollection, QueryState, QueryStatus } from '@collection/client';
import type { Collection } from '@collection/collection';
import type { FilterInput } from '@collection/filter';
import type { GetIdType, GetParam } from '@collection/types';
import { useCallback, useMemo, useSyncExternalStore } from 'react';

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

export interface ItemQueryState<TCollection extends Collection> {
  /** undefined if the item does not exist - or is not known yet, see `isInitialized` */
  item: GetParam<TCollection, 'item'> | undefined;
  /** Whether it is known if the item exists - either from the server or from local storage */
  isInitialized: boolean;
  status: QueryStatus;
  /** Whether the item is currently being (re-)synchronized with the server */
  isSyncing: boolean;
  error?: string;
}

const noSubscription = () => () => undefined;
const noState = () => undefined;

/**
 * Subscribe to a single item by its id. The item is fetched and kept up to date, whether or not another query covers it.
 * Returns the item along with the sync state. Without an id (null or undefined) nothing is subscribed.
 */
export function useCollectionItemQuery<TCollection extends Collection>(
  client: ClientCollection<TCollection>,
  id: GetIdType<TCollection> | null | undefined,
): ItemQueryState<TCollection> {
  const hasId = id !== null && id !== undefined;
  // Ids don't have to be primitive, so the query is looked up on every render - which is what keeps it stable
  const collQuery = hasId
    ? client.getQuery({ [client.options.collection.id]: id } as GetParam<TCollection, 'query'>)
    : undefined;

  const state = useSyncExternalStore(
    useCallback(
      (callback: () => void) =>
        collQuery ? collQuery.subscribe(() => callback(), { runNow: false }) : noSubscription(),
      [collQuery],
    ),
    collQuery ? () => collQuery.get() : noState,
    collQuery ? () => collQuery.get() : noState,
  );

  return useMemo(
    () => ({
      item: state?.items[0],
      isInitialized: state?.isInitialized ?? false,
      status: state?.status ?? 'pending',
      isSyncing: state?.isSyncing ?? false,
      error: state?.error,
    }),
    [state],
  );
}

/** Subscribe to a single item by its id. Returns the item - or undefined if it does not exist or is not known yet. */
export function useCollectionItem<TCollection extends Collection>(
  client: ClientCollection<TCollection>,
  id: GetIdType<TCollection> | null | undefined,
): GetParam<TCollection, 'item'> | undefined {
  return useCollectionItemQuery(client, id).item;
}
