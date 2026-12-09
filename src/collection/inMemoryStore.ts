import type { Collection } from '@collection/collection';
import { matchesUntyped } from '@collection/filter';
import { randomId } from '@collection/randomId';
import {
  type CollectionStore,
  type StoreChange,
  type StoreConflict,
  type StoreRecord,
  type StoreState,
  type StoreUnchanged,
  type StoreWrite,
  type StoreWriteOptions,
  type StoreWriteResult,
} from '@collection/store';
import type { GetIdType, GetParam } from '@collection/types';
import { deepEqual } from '@lib/equals';
import { simpleHash } from '@lib/hash';

export interface InMemoryStoreOptions<TCollection extends Collection> {
  collection: TCollection;
  initialData?: readonly GetParam<TCollection, 'item'>[];
  epoch?: string;
}

/** Keeps all items in memory. Can be shared by multiple server collections (nodes) of the same process. */
export class InMemoryStore<
  const TCollection extends Collection,
> implements CollectionStore<TCollection> {
  protected data: Map<string, StoreRecord<TCollection>> = new Map();
  protected seq = 0;
  protected epoch: string;

  constructor(public readonly options: InMemoryStoreOptions<TCollection>) {
    this.epoch = options.epoch ?? randomId();

    for (const item of options.initialData ?? []) {
      this.data.set(this.key(item[options.collection.id]), { item, v: ++this.seq });
    }
  }

  protected key(id: GetIdType<TCollection>): string {
    return simpleHash(id);
  }

  getState(): StoreState {
    return { epoch: this.epoch, seq: this.seq };
  }

  list(filter: GetParam<TCollection, 'query'>, since: number | null): StoreRecord<TCollection>[] {
    const results: StoreRecord<TCollection>[] = [];

    for (const record of this.data.values()) {
      if ((since === null || record.v > since) && matchesUntyped(record.item, filter)) {
        results.push(record);
      }
    }

    return results.sort((a, b) => a.v - b.v);
  }

  get(id: GetIdType<TCollection>): StoreRecord<TCollection> | null {
    return this.data.get(this.key(id)) ?? null;
  }

  getMany(ids: readonly GetIdType<TCollection>[]): (StoreRecord<TCollection> | null)[] {
    return ids.map((id) => this.get(id));
  }

  put(
    item: GetParam<TCollection, 'item'>,
    options?: StoreWriteOptions,
  ): StoreChange<TCollection> | StoreConflict | StoreUnchanged<GetParam<TCollection, 'item'>> {
    const id = item[this.options.collection.id];
    const key = this.key(id);
    const old = this.data.get(key) ?? null;

    if (options?.ifVersion !== undefined && (old?.v ?? null) !== options.ifVersion) {
      return { conflict: true };
    }

    if (options?.skipUnchanged && old && deepEqual(old.item, item)) {
      return { unchanged: true, record: old };
    }

    const record = { item, v: ++this.seq };
    this.data.set(key, record);

    return { seq: record.v, id, old, new: record };
  }

  delete(
    id: GetIdType<TCollection>,
    options?: StoreWriteOptions,
  ): StoreChange<TCollection> | StoreConflict | null {
    const key = this.key(id);
    const old = this.data.get(key);

    if (!old) {
      return null;
    }

    if (options?.ifVersion !== undefined && old.v !== options.ifVersion) {
      return { conflict: true };
    }

    this.data.delete(key);

    return { seq: ++this.seq, id, old, new: null };
  }

  writeMany(writes: readonly StoreWrite<TCollection>[]): StoreWriteResult<TCollection>[] {
    return writes.map((write) =>
      write.type === 'put'
        ? this.put(write.item, write.options)
        : this.delete(write.id, write.options),
    );
  }
}
