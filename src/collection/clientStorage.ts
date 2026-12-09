import { decodeFromString, encodeToString } from '@collection/codec';
import type { Cursor } from '@collection/protocol';
import isPromise from '@lib/isPromise';
import type { MaybePromise } from '@lib/maybePromise';
import { queue, type Queue } from '@lib/queue';
import type { PersistStorage } from '@persist/persistStorage';

export interface StoredItem {
  item: unknown;
  v: number;
}

export interface StoredMutation {
  clientId: string;
  n: number;
  /** Creation time. Orders mutations of different sessions. */
  t: number;
  type: 'put' | 'update' | 'delete';
  /** The item for 'put', the id for 'delete', `{ id, ops }` for 'update' */
  payload: unknown;
  baseVersion: number | null;
}

export interface StoredQuery {
  query: unknown;
  cursor: Cursor | null;
  lastActive: number;
}

export interface StoredMeta {
  /** The epoch that the versions of all stored items belong to */
  epoch?: string;
  /** Who the stored data belongs to - see the `storageUser` option of the client */
  user?: string;
  queries: StoredQuery[];
}

/** What a client needs to know when it starts. Items are read later, when queries ask for them. */
export interface StoredState {
  mutations: StoredMutation[];
  meta: StoredMeta | null;
}

export type StorageEntry = [key: string, value: string | null];

export interface StorageScanOptions {
  /** How many entries are read at once
   * @default 500
   */
  chunkSize?: number;
}

/**
 * What a client collection can persist to. Any key value storage works.
 * Storages for large amounts of data should offer the optional methods, so the client does not have to read more than it needs.
 */
export type ClientStorageBackend = PersistStorage & {
  /** Optional: Write (value) and remove (null) any number of entries at once - ideally in a single transaction. */
  setItems?(entries: StorageEntry[]): void | Promise<unknown>;
  /** Optional: Read the given entries at once - ideally in a single transaction. null for entries that do not exist. */
  getItems?(keys: string[]): MaybePromise<(string | null)[]>;
  /** Optional: Read all entries whose keys start with the prefix, in chunks - so they never have to be in memory all at once. */
  scan?(
    prefix: string,
    options?: StorageScanOptions,
  ): AsyncIterable<[key: string, value: string][]> | Iterable<[key: string, value: string][]>;
  /** Optional: The keys of all entries whose keys start with the prefix. */
  listKeys?(prefix: string): MaybePromise<string[]>;
  /** Optional: The number of entries whose keys start with the prefix. */
  count?(prefix: string): MaybePromise<number>;
};

function then<T, S>(value: MaybePromise<T>, next: (value: T) => MaybePromise<S>): MaybePromise<S> {
  return isPromise(value) ? value.then(next) : next(value);
}

/** Like a for loop, that only becomes asynchronous if a step is. */
function forEach<T>(
  items: Iterable<T>,
  action: (item: T) => MaybePromise<unknown>,
): MaybePromise<void> {
  const iterator = items[Symbol.iterator]();

  const step = (): MaybePromise<void> => {
    for (;;) {
      const next = iterator.next();

      if (next.done) {
        return;
      }

      const result = action(next.value);

      if (isPromise(result)) {
        return result.then(step);
      }
    }
  };

  return step();
}

const DEFAULT_CHUNK_SIZE = 500;

/**
 * Persists the client's state in a key value storage: One entry per item and pending mutation, so writes stay small.
 * Writes that are made in a row are collected and written together.
 * Reads are as synchronous as the storage is.
 */
export class ClientStorage {
  protected q: Queue = queue();
  /** Collected writes by key. Later writes to the same key replace earlier ones. */
  protected pending: Map<string, string | null> = new Map();
  protected getMeta?: () => StoredMeta;
  protected flushScheduled = false;
  protected writing = false;
  /** While false, nothing is written: Another client is in charge of the storage. */
  writable = true;

  constructor(
    protected storage: ClientStorageBackend,
    protected prefix: string,
  ) {}

  ///////////////////////////////////////////////////////////////////////////////
  // Reading
  ///////////////////////////////////////////////////////////////////////////////

  /** Reads see everything that has been written before. */
  protected afterWrites<T>(action: () => MaybePromise<T>): MaybePromise<T> {
    return this.flushScheduled || this.writing ? this.q.whenDone().then(action) : action();
  }

  protected parse<T>(key: string, value: string): T | undefined {
    try {
      return decodeFromString(value) as T;
    } catch (error) {
      console.error(`Failed to load "${key}" from storage:`, error);
      return undefined;
    }
  }

  /** All keys with the given prefix - by the cheapest way the storage offers. */
  protected listKeys(prefix: string): MaybePromise<string[]> {
    const { storage } = this;

    if (storage.listKeys) {
      return storage.listKeys(prefix);
    }

    let keys: MaybePromise<(string | null)[]>;

    if ('keys' in storage) {
      keys = storage.keys();
    } else if ('length' in storage) {
      keys = then(
        storage.length instanceof Function ? storage.length() : storage.length,
        (length) => {
          const result: (string | null)[] = [];

          return then(
            forEach(
              Array.from({ length }, (_, index) => index),
              (index) =>
                then(storage.key(index), (key) => {
                  result.push(key);
                }),
            ),
            () => result,
          );
        },
      );
    } else {
      keys = then(storage.listItems(), (items) => Array.from(items.keys()));
    }

    return then(keys, (all) =>
      all.filter((key): key is string => typeof key === 'string' && key.startsWith(prefix)),
    );
  }

  protected getValues(keys: string[]): MaybePromise<(string | null)[]> {
    const { storage } = this;

    if (keys.length === 0) {
      return [];
    }

    if (storage.getItems) {
      return storage.getItems(keys);
    }

    const values: (string | null)[] = [];

    return then(
      forEach(keys, (key) =>
        then(storage.getItem(key), (value) => {
          values.push(value);
        }),
      ),
      () => values,
    );
  }

  /** Calls the handler for each chunk of entries with the given prefix. */
  protected scan(
    prefix: string,
    onChunk: (entries: [key: string, value: string][]) => void,
  ): MaybePromise<void> {
    const { storage } = this;

    if (storage.scan) {
      const chunks = storage.scan(prefix, { chunkSize: DEFAULT_CHUNK_SIZE });

      if (Symbol.asyncIterator in chunks) {
        return (async () => {
          for await (const chunk of chunks) {
            onChunk(chunk);
          }
        })();
      }

      for (const chunk of chunks) {
        onChunk(chunk);
      }

      return;
    }

    if (!('keys' in storage) && !('length' in storage) && !storage.listKeys) {
      // The storage can only hand out everything at once
      return then(storage.listItems(), (items) => {
        onChunk(Array.from(items).filter(([key]) => key.startsWith(prefix)));
      });
    }

    return then(this.listKeys(prefix), (keys) => {
      const chunks: string[][] = [];

      for (let index = 0; index < keys.length; index += DEFAULT_CHUNK_SIZE) {
        chunks.push(keys.slice(index, index + DEFAULT_CHUNK_SIZE));
      }

      return forEach(chunks, (chunk) =>
        then(this.getValues(chunk), (values) => {
          onChunk(
            chunk.flatMap((key, index): [string, string][] => {
              const value = values[index];
              return typeof value === 'string' ? [[key, value]] : [];
            }),
          );
        }),
      );
    });
  }

  /** What a client needs when it starts: Sync positions and pending mutations, but no items. */
  load(): MaybePromise<StoredState> {
    return this.afterWrites(() => {
      const state: StoredState = { mutations: [], meta: null };
      const metaKey = `${this.prefix}meta`;

      return then(this.storage.getItem(metaKey), (meta) => {
        if (typeof meta === 'string') {
          state.meta = this.parse<StoredMeta>(metaKey, meta) ?? null;
        }

        return then(
          this.scan(`${this.prefix}out:`, (entries) => {
            for (const [key, value] of entries) {
              const mutation = this.parse<StoredMutation>(key, value);

              if (mutation) {
                state.mutations.push(mutation);
              }
            }
          }),
          () => {
            state.mutations.sort((a, b) => a.t - b.t || a.n - b.n);
            return state;
          },
        );
      });
    });
  }

  /** Read the items with the given keys. Items that do not exist or can't be read are left out. */
  readItems(keys: string[], onItem: (key: string, stored: StoredItem) => void): MaybePromise<void> {
    if (keys.length === 0) {
      return;
    }

    return this.afterWrites(() => {
      const storageKeys = keys.map((key) => `${this.prefix}item:${key}`);

      return then(this.getValues(storageKeys), (values) => {
        for (const [index, value] of values.entries()) {
          if (typeof value === 'string') {
            const stored = this.parse<StoredItem>(storageKeys[index]!, value);

            if (stored) {
              onItem(keys[index]!, stored);
            }
          }
        }
      });
    });
  }

  /**
   * Walk through all stored items, chunk by chunk.
   * An item is only parsed if the handler asks for it, so items that are known already cost next to nothing.
   */
  scanItems(
    onItem: (key: string, parse: () => StoredItem | undefined) => void,
  ): MaybePromise<void> {
    const prefix = `${this.prefix}item:`;

    return this.afterWrites(() =>
      this.scan(prefix, (entries) => {
        for (const [storageKey, value] of entries) {
          onItem(storageKey.slice(prefix.length), () => this.parse<StoredItem>(storageKey, value));
        }
      }),
    );
  }

  countItems(): MaybePromise<number> {
    const prefix = `${this.prefix}item:`;

    return this.afterWrites(() =>
      this.storage.count
        ? this.storage.count(prefix)
        : then(this.listKeys(prefix), (keys) => keys.length),
    );
  }

  /** Remove all stored items, except for the ones to keep. */
  clearItems(keep: (key: string) => boolean): MaybePromise<void> {
    const prefix = `${this.prefix}item:`;

    return this.afterWrites(() =>
      then(this.listKeys(prefix), (keys) => {
        for (const storageKey of keys) {
          const key = storageKey.slice(prefix.length);

          // Whatever has been written since we looked, stays
          if (!keep(key) && !this.pending.has(storageKey)) {
            this.setItem(key, undefined);
          }
        }
      }),
    );
  }

  /** Remove everything of this client from the storage: items, pending changes and positions. Writes that have not been executed yet are dropped. */
  clearAll(): Promise<void> {
    this.pending.clear();
    this.getMeta = undefined;

    return this.q(async () => {
      const keys = await this.listKeys(this.prefix);

      if (this.storage.setItems) {
        await this.storage.setItems(keys.map((key): StorageEntry => [key, null]));
        return;
      }

      for (const key of keys) {
        await this.storage.removeItem(key);
      }
    });
  }

  ///////////////////////////////////////////////////////////////////////////////
  // Writing
  ///////////////////////////////////////////////////////////////////////////////

  protected schedule(): void {
    if (this.flushScheduled) {
      return;
    }

    this.flushScheduled = true;
    void this.q(() => this.flush());
  }

  protected async flush(): Promise<void> {
    this.writing = true;

    try {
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
          entries.push([`${this.prefix}meta`, encodeToString(getMeta())]);
        } catch (error) {
          console.error(`Failed to write "${this.prefix}meta" to storage:`, error);
        }
      }

      if (this.storage.setItems) {
        try {
          await this.storage.setItems(entries);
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
    } finally {
      this.writing = false;
    }
  }

  protected write(key: string, value: unknown): void {
    if (!this.writable) {
      return;
    }

    try {
      // Re-insert, so the order of writes is kept
      this.pending.delete(this.prefix + key);
      this.pending.set(this.prefix + key, value === undefined ? null : encodeToString(value));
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
