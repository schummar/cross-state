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
  /**
   * `put` only: If the stored item equals the given one, nothing is written and no sequence number is taken.
   * The store returns `{ unchanged: true, record }` instead of a change. Stores that ignore this option still work, they just write every time.
   */
  skipUnchanged?: boolean;
  /**
   * For a client's write: the user of its connection, as `authorizeWrite` gets it. Absent for writes of the server itself.
   * Lets a store do what the user may or must do differently, e.g. record who it was.
   */
  user?: unknown;
}

export interface StoreConflict {
  conflict: true;
}

/** Result of a `put` with `skipUnchanged`, if the item was already stored like that. */
export interface StoreUnchanged<TItem = unknown> {
  unchanged: true;
  record: ChangeRecord<TItem>;
}

/** One write of a batch. */
export type StoreWrite<TCollection extends Collection> =
  | { type: 'put'; item: GetParam<TCollection, 'item'>; options?: StoreWriteOptions }
  | { type: 'delete'; id: GetIdType<TCollection>; options?: StoreWriteOptions };

/** Result of one write of a batch: like the result of `put` or `delete`. */
export type StoreWriteResult<TCollection extends Collection> =
  | StoreChange<TCollection>
  | StoreConflict
  | StoreUnchanged<GetParam<TCollection, 'item'>>
  | null;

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
  ): MaybePromise<
    StoreChange<TCollection> | StoreConflict | StoreUnchanged<GetParam<TCollection, 'item'>>
  >;

  /**
   * Optional: Several writes at once, e.g. in one transaction. Results are returned in the order of the writes.
   * The changes have to get consecutive sequence numbers in the order of the writes - unless others write at the same time.
   * Without it, writes of a batch are executed one by one.
   */
  writeMany?(
    writes: readonly StoreWrite<TCollection>[],
  ): MaybePromise<StoreWriteResult<TCollection>[]>;

  /**
   * Optional: For stores that notice changes themselves - no matter who made them. E.g. via MongoDB change streams.
   * Replaces a backplane: Every server that uses the store learns about the changes of all others and even about changes that bypassed the servers.
   * Changes have to be reported in the order of their sequence numbers.
   */
  watch?(listener: (event: StoreEvent<TCollection>) => void): () => void;

  /** @returns null if the item does not exist */
  delete(
    id: GetIdType<TCollection>,
    options?: StoreWriteOptions,
  ): MaybePromise<StoreChange<TCollection> | StoreConflict | null>;
}

/** A change that the store has observed - or 'reset' if it can't tell anymore what has changed. */
export type StoreEvent<TCollection extends Collection> = StoreChange<TCollection> | 'reset';

export function isConflict(value: unknown): value is StoreConflict {
  return typeof value === 'object' && value !== null && 'conflict' in value;
}

export function isUnchanged<TItem>(value: unknown): value is StoreUnchanged<TItem> {
  return typeof value === 'object' && value !== null && 'unchanged' in value;
}

/**
 * Removes fields whose value is `undefined` - in nested plain objects, too. They would otherwise be stored as null by some stores
 * (e.g. MongoDB), and then fail the schema. Returns the value itself if there is nothing to remove.
 */
export function stripUndefined<T>(value: T): T {
  if (Array.isArray(value)) {
    let result: unknown[] | undefined;

    for (let index = 0; index < value.length; index++) {
      const stripped = stripUndefined(value[index]);

      if (stripped !== value[index]) {
        result ??= value.slice();
        result[index] = stripped;
      }
    }

    return (result ?? value) as T;
  }

  if (typeof value !== 'object' || value === null) {
    return value;
  }

  const prototype = Object.getPrototypeOf(value);

  if (prototype !== Object.prototype && prototype !== null) {
    return value;
  }

  let result: Record<string, unknown> | undefined;

  for (const [key, entry] of Object.entries(value)) {
    if (entry === undefined) {
      result ??= { ...(value as Record<string, unknown>) };
      delete result[key];
      continue;
    }

    const stripped = stripUndefined(entry);

    if (stripped !== entry) {
      result ??= { ...(value as Record<string, unknown>) };
      result[key] = stripped;
    }
  }

  return (result ?? value) as T;
}
