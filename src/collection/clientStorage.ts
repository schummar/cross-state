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

/** Persists the client's state in a key value storage: One entry per item and pending mutation, so writes stay small. */
export class ClientStorage {
  protected storage: PersistStorageWithListItems;
  protected q: Queue = queue();
  protected metaScheduled = false;

  constructor(
    storage: PersistStorage,
    protected prefix: string,
  ) {
    this.storage = normalizeStorage(storage);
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

  protected write(key: string, value: unknown): void {
    void this.q(async () => {
      try {
        if (value === undefined) {
          await this.storage.removeItem(this.prefix + key);
        } else {
          await this.storage.setItem(this.prefix + key, toExtendedJsonString(value));
        }
      } catch (error) {
        console.error(`Failed to write "${this.prefix + key}" to storage:`, error);
      }
    });
  }

  setItem(key: string, item: StoredItem | undefined): void {
    this.write(`item:${key}`, item);
  }

  setMutation(mutation: StoredMutation, remove = false): void {
    this.write(`out:${mutation.clientId}:${mutation.n}`, remove ? undefined : mutation);
  }

  /** Meta data changes frequently, so writes are coalesced: The latest state is read right before it is written. */
  setMeta(getMeta: () => StoredMeta): void {
    if (this.metaScheduled) {
      return;
    }

    this.metaScheduled = true;

    void this.q(async () => {
      this.metaScheduled = false;

      try {
        await this.storage.setItem(`${this.prefix}meta`, toExtendedJsonString(getMeta()));
      } catch (error) {
        console.error(`Failed to write "${this.prefix}meta" to storage:`, error);
      }
    });
  }

  /** Resolves when all pending writes have been executed. */
  whenDone(): Promise<void> {
    return this.q.whenDone();
  }
}
