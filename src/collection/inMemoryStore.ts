import type { Collection } from '@collection/collection';
import { matchesUntyped } from '@collection/filter';
import {
  type CollectionStore,
  type StoreChange,
  type StoreConflict,
  type StoreRecord,
  type StoreState,
  type StoreWriteOptions,
} from '@collection/store';
import type { GetIdType, GetParam } from '@collection/types';
import { simpleHash } from '@lib/hash';

export interface InMemoryStoreOptions<TCollection extends Collection> {
  collection: TCollection;
  initialData?: readonly GetParam<TCollection, 'item'>[];
  epoch?: string;
}

export function randomId(): string {
  return Math.random().toString(36).slice(2, 12) + Date.now().toString(36);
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

  put(
    item: GetParam<TCollection, 'item'>,
    options?: StoreWriteOptions,
  ): StoreChange<TCollection> | StoreConflict {
    const id = item[this.options.collection.id];
    const key = this.key(id);
    const old = this.data.get(key) ?? null;

    if (options?.ifVersion !== undefined && (old?.v ?? null) !== options.ifVersion) {
      return { conflict: true };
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

  /** Simulate another process changing the data behind the back of all servers: No new version, no notification. */
  tamper(item: GetParam<TCollection, 'item'> | null, id?: GetIdType<TCollection>): void {
    if (item === null) {
      this.data.delete(this.key(id as GetIdType<TCollection>));
      return;
    }

    const key = this.key((item as any)[this.options.collection.id]);
    this.data.set(key, { item, v: this.data.get(key)?.v ?? 0 });
  }
}
