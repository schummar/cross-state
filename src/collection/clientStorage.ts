import type { Cursor } from '@collection/protocol';
import { fromExtendedJsonString, toExtendedJsonString } from '@lib/extendedJson';
import isPromise from '@lib/isPromise';
import type { MaybePromise } from '@lib/maybePromise';
import { queue, type Queue } from '@lib/queue';
import {
  normalizeStorage,
  type PersistStorage,
  type PersistStorageWithListItems,
} from '@persist/persistStorage';

export interface StoredItem {
  item: unknown;
  v: number;
}

export interface StoredMutation {
  clientId: string;
  n: number;
  /** Creation time. Orders mutations of different sessions. */
  t: number;
  type: 'put' | 'delete';
  /** The item for 'put', the id for 'delete' */
  payload: unknown;
  baseVersion: number | null;
}

export interface StoredQuery {
  query: unknown;
  cursor: Cursor | null;
  lastActive: number;
}

export interface StoredMeta {
  epoch?: string;
  queries: StoredQuery[];
}

export interface StoredState {
  items: Map<string, StoredItem>;
  mutations: StoredMutation[];
  meta: StoredMeta | null;
  /** Some entries could not be read, so the state is incomplete. */
  isCorrupt: boolean;
}

export type StorageEntry = [key: string, value: string | null];

/** What a client collection can persist to. Storages that can write many entries at once should offer `setItems`. */
export type ClientStorageBackend = PersistStorage & {
  /** Optional: Write (value) and remove (null) any number of entries at once - ideally in a single transaction. */
  setItems?(entries: StorageEntry[]): void | Promise<unknown>;
};

/**
 * Persists the client's state in a key value storage: One entry per item and pending mutation, so writes stay small.
 * Writes that are made in a row are collected and written together.
 */
export class ClientStorage {
  protected storage: PersistStorageWithListItems;
  protected setItems?: (entries: StorageEntry[]) => void | Promise<unknown>;
  protected q: Queue = queue();
  /** Collected writes by key. Later writes to the same key replace earlier ones. */
  protected pending: Map<string, string | null> = new Map();
  protected getMeta?: () => StoredMeta;
  protected flushScheduled = false;
  /** While false, nothing is written: Another client is in charge of the storage. */
  writable = true;

  constructor(
    storage: ClientStorageBackend,
    protected prefix: string,
  ) {
    this.storage = normalizeStorage(storage);

    if (typeof storage.setItems === 'function') {
      this.setItems = storage.setItems.bind(storage);
    }
  }

  load(): MaybePromise<StoredState> {
    const parse = (entries: Map<string, string>): StoredState => {
      const state: StoredState = {
        items: new Map(),
        mutations: [],
        meta: null,
        isCorrupt: false,
      };

      for (const [key, value] of entries) {
        if (!key.startsWith(this.prefix)) {
          continue;
        }

        const name = key.slice(this.prefix.length);

        try {
          const parsed = fromExtendedJsonString(value);

          if (name.startsWith('item:')) {
            state.items.set(name.slice(5), parsed as StoredItem);
          } else if (name.startsWith('out:')) {
            state.mutations.push(parsed as StoredMutation);
          } else if (name === 'meta') {
            state.meta = parsed as StoredMeta;
          }
        } catch (error) {
          console.error(`Failed to load "${key}" from storage:`, error);
          state.isCorrupt = true;
        }
      }

      state.mutations.sort((a, b) => a.t - b.t || a.n - b.n);
      return state;
    };

    const entries = this.storage.listItems();
    return isPromise(entries) ? entries.then(parse) : parse(entries);
  }

  protected schedule(): void {
    if (this.flushScheduled) {
      return;
    }

    this.flushScheduled = true;
    void this.q(() => this.flush());
  }

  protected async flush(): Promise<void> {
    // Everything that is written right after the first write joins in
    await Promise.resolve();
    this.flushScheduled = false;

    const entries: StorageEntry[] = Array.from(this.pending);
    this.pending.clear();

    if (this.getMeta) {
      const { getMeta } = this;
      this.getMeta = undefined;

      try {
        // Last, so positions never get ahead of the items they vouch for
        entries.push([`${this.prefix}meta`, toExtendedJsonString(getMeta())]);
      } catch (error) {
        console.error(`Failed to write "${this.prefix}meta" to storage:`, error);
      }
    }

    if (this.setItems) {
      try {
        await this.setItems(entries);
      } catch (error) {
        console.error(`Failed to write ${entries.length} entries to storage:`, error);
      }

      return;
    }

    for (const [key, value] of entries) {
      try {
        if (value === null) {
          await this.storage.removeItem(key);
        } else {
          await this.storage.setItem(key, value);
        }
      } catch (error) {
        console.error(`Failed to write "${key}" to storage:`, error);
      }
    }
  }

  protected write(key: string, value: unknown): void {
    if (!this.writable) {
      return;
    }

    try {
      // Re-insert, so the order of writes is kept
      this.pending.delete(this.prefix + key);
      this.pending.set(this.prefix + key, value === undefined ? null : toExtendedJsonString(value));
    } catch (error) {
      console.error(`Failed to write "${this.prefix + key}" to storage:`, error);
      return;
    }

    this.schedule();
  }

  setItem(key: string, item: StoredItem | undefined): void {
    this.write(`item:${key}`, item);
  }

  setMutation(mutation: StoredMutation, remove = false): void {
    this.write(`out:${mutation.clientId}:${mutation.n}`, remove ? undefined : mutation);
  }

  /** Meta data changes frequently, so writes are coalesced: The latest state is read right before it is written. */
  setMeta(getMeta: () => StoredMeta): void {
    if (!this.writable) {
      return;
    }

    this.getMeta = getMeta;
    this.schedule();
  }

  /** Resolves when all pending writes have been executed. */
  whenDone(): Promise<void> {
    return this.q.whenDone();
  }
}
