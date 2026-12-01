import type { Change, ChangeRecord } from '@collection/changelog';
import type { Collection } from '@collection/collection';
import type { GetIdType, GetParam } from '@collection/types';
import type { MaybePromise } from '@lib/maybePromise';

export type StoreRecord<TCollection extends Collection> = ChangeRecord<
  GetParam<TCollection, 'item'>
>;

export type StoreChange<TCollection extends Collection> = Change<GetParam<TCollection, 'item'>>;

export interface StoreState {
  /** Identifies the lifetime of the sequence. Has to change whenever versions are not comparable to previous ones anymore - e.g. when the data has been restored from a backup. */
  epoch: string;
  /** The sequence number of the latest change */
  seq: number;
}

export interface StoreWriteOptions {
  /** Only write if the stored item currently has this version (null: does not exist). */
  ifVersion?: number | null;
}

export interface StoreConflict {
  conflict: true;
}

export type MaybeAsyncIterable<T> = Iterable<T> | AsyncIterable<T>;

/**
 * Adapter for the storage that holds the items of a collection.
 * The store is responsible for assigning each change a sequence number, that is strictly increasing across the whole collection.
 * The sequence number of the latest change of an item is the item's version `v`.
 */
export interface CollectionStore<TCollection extends Collection> {
  getState(): MaybePromise<StoreState>;

  /**
   * List all items that match the filter and have `v > since`.
   * Should be ordered by `v`.
   */
  list(
    filter: GetParam<TCollection, 'query'>,
    since: number | null,
  ): MaybePromise<MaybeAsyncIterable<StoreRecord<TCollection>>>;

  /** Optional optimization for revalidation: Like list, but only ids and versions are needed - which can often be answered by an index alone. */
  listVersions?(
    filter: GetParam<TCollection, 'query'>,
  ): MaybePromise<MaybeAsyncIterable<{ id: GetIdType<TCollection>; v: number }>>;

  get(id: GetIdType<TCollection>): MaybePromise<StoreRecord<TCollection> | null>;

  put(
    item: GetParam<TCollection, 'item'>,
    options?: StoreWriteOptions,
  ): MaybePromise<StoreChange<TCollection> | StoreConflict>;

  /** @returns null if the item does not exist */
  delete(
    id: GetIdType<TCollection>,
    options?: StoreWriteOptions,
  ): MaybePromise<StoreChange<TCollection> | StoreConflict | null>;
}

export function isConflict(value: unknown): value is StoreConflict {
  return typeof value === 'object' && value !== null && 'conflict' in value;
}
