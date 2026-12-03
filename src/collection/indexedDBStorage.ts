import type { PersistStorageWithListItems } from '@persist/persistStorage';

export interface IndexedDBStorageOptions {
  /** Name of the database
   * @default 'cross-state'
   */
  name?: string;
  /** Name of the object store within the database
   * @default 'collection'
   */
  storeName?: string;
  /** Custom IndexedDB implementation, e.g. for tests.
   * @default globalThis.indexedDB
   */
  indexedDB?: IDBFactory;
  /** Belongs to a custom IndexedDB implementation.
   * @default globalThis.IDBKeyRange
   */
  IDBKeyRange?: typeof IDBKeyRange;
}

export interface IndexedDBStorage extends PersistStorageWithListItems {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem(key: string): Promise<void>;
  /** Reads everything in a single transaction. */
  listItems(): Promise<Map<string, string>>;
  /** Writes (value) and removes (null) any number of entries in a single transaction. */
  setItems(entries: [key: string, value: string | null][]): Promise<void>;
  /** Reads the given entries in a single transaction. null for entries that do not exist. */
  getItems(keys: string[]): Promise<(string | null)[]>;
  /** Reads all entries whose keys start with the prefix, chunk by chunk - so they are never in memory all at once. */
  scan(
    prefix: string,
    options?: { chunkSize?: number },
  ): AsyncIterable<[key: string, value: string][]>;
  /** The keys of all entries whose keys start with the prefix. Does not read the values. */
  listKeys(prefix: string): Promise<string[]>;
  /** The number of entries whose keys start with the prefix. Does not read them. */
  count(prefix: string): Promise<number>;
  /** Close the database connection. It is re-opened when the storage is used again. */
  close(): void;
  /**
   * Delete the whole database. Connections of other tabs are closed. Using the storage again creates a new, empty database - so dispose
   * or clear (`client.clearStorage()`) the clients that use it first, or they write their state back.
   */
  destroy(): Promise<void>;
}

/**
 * A key value storage on top of IndexedDB, to be used as `storage` of a client collection.
 * Other than localStorage, it is asynchronous, not limited to a few megabytes and writes many entries at once.
 */
export function createIndexedDBStorage(options: IndexedDBStorageOptions = {}): IndexedDBStorage {
  const { name = 'cross-state', storeName = 'collection' } = options;
  let connection: Promise<IDBDatabase> | undefined;

  function open(version?: number): Promise<IDBDatabase> {
    return new Promise((resolve, reject) => {
      const factory = options.indexedDB ?? globalThis.indexedDB;

      if (!factory) {
        reject(new Error('IndexedDB is not available'));
        return;
      }

      const request = factory.open(name, version);

      request.onupgradeneeded = () => {
        if (!request.result.objectStoreNames.contains(storeName)) {
          request.result.createObjectStore(storeName);
        }
      };

      // Another tab still uses an older version. It closes its connection on `versionchange`, then this request continues.
      request.onblocked = () => undefined;

      request.onerror = () => {
        reject(request.error ?? new Error('Failed to open IndexedDB'));
      };

      request.onsuccess = () => {
        const db = request.result;

        // Let other tabs upgrade the database. The connection is re-opened on the next access.
        db.onversionchange = () => {
          db.close();
          connection = undefined;
        };

        db.onclose = () => {
          connection = undefined;
        };

        if (db.objectStoreNames.contains(storeName)) {
          resolve(db);
        } else {
          // The database exists, but was created for another store. Adding a store requires a new version.
          const nextVersion = db.version + 1;
          db.close();
          open(nextVersion).then(resolve, reject);
        }
      };
    });
  }

  function getConnection(): Promise<IDBDatabase> {
    if (!connection) {
      const pending = (connection = open());

      pending.catch(() => {
        // Try again on the next access
        if (connection === pending) {
          connection = undefined;
        }
      });
    }

    return connection;
  }

  /** Run an action within one transaction. Resolves with the action's result, once the transaction is complete. */
  async function transaction<T>(
    mode: IDBTransactionMode,
    action: (store: IDBObjectStore) => T,
  ): Promise<T> {
    const db = await getConnection();

    return new Promise<T>((resolve, reject) => {
      try {
        const tx = db.transaction(storeName, mode);
        const result = action(tx.objectStore(storeName));

        tx.oncomplete = () => resolve(result);
        tx.onerror = () => reject(tx.error ?? new Error('IndexedDB transaction failed'));
        tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction was aborted'));
      } catch (error) {
        // E.g. the connection was closed in the meantime
        connection = undefined;
        reject(error);
      }
    });
  }

  /** All keys that start with the prefix - optionally only the ones after a given key. */
  function prefixRange(prefix: string, after?: string): IDBKeyRange {
    const KeyRange = options.IDBKeyRange ?? globalThis.IDBKeyRange;
    return KeyRange.bound(after ?? prefix, `${prefix}\uffff`, after !== undefined, false);
  }

  return {
    async getItem(key) {
      const request = await transaction('readonly', (store) => store.get(key));
      return typeof request.result === 'string' ? request.result : null;
    },

    async setItem(key, value) {
      await transaction('readwrite', (store) => store.put(value, key));
    },

    async removeItem(key) {
      await transaction('readwrite', (store) => store.delete(key));
    },

    async listItems() {
      const { keys, values } = await transaction('readonly', (store) => ({
        keys: store.getAllKeys(),
        values: store.getAll(),
      }));

      const items = new Map<string, string>();

      for (const [index, key] of keys.result.entries()) {
        const value: unknown = values.result[index];

        if (typeof key === 'string' && typeof value === 'string') {
          items.set(key, value);
        }
      }

      return items;
    },

    async setItems(entries) {
      if (entries.length === 0) {
        return;
      }

      await transaction('readwrite', (store) => {
        for (const [key, value] of entries) {
          if (value === null) {
            store.delete(key);
          } else {
            store.put(value, key);
          }
        }
      });
    },

    async getItems(keys) {
      if (keys.length === 0) {
        return [];
      }

      const requests = await transaction('readonly', (store) => keys.map((key) => store.get(key)));

      return requests.map((request) =>
        typeof request.result === 'string' ? request.result : null,
      );
    },

    async *scan(prefix, { chunkSize = 500 } = {}) {
      let after: string | undefined;

      for (;;) {
        // One transaction per chunk: Transactions don't stay open while the caller works on a chunk
        const range = prefixRange(prefix, after);
        const { keys, values } = await transaction('readonly', (store) => ({
          keys: store.getAllKeys(range, chunkSize),
          values: store.getAll(range, chunkSize),
        }));

        const chunk: [string, string][] = [];

        for (const [index, key] of keys.result.entries()) {
          const value: unknown = values.result[index];

          if (typeof key === 'string' && typeof value === 'string') {
            chunk.push([key, value]);
          }
        }

        if (chunk.length > 0) {
          yield chunk;
        }

        const last = keys.result.at(-1);

        if (keys.result.length < chunkSize || typeof last !== 'string') {
          return;
        }

        after = last;
      }
    },

    async listKeys(prefix) {
      const request = await transaction('readonly', (store) =>
        store.getAllKeys(prefixRange(prefix)),
      );

      return request.result.filter((key): key is string => typeof key === 'string');
    },

    async count(prefix) {
      const request = await transaction('readonly', (store) => store.count(prefixRange(prefix)));
      return request.result;
    },

    close() {
      const current = connection;
      connection = undefined;
      current?.then((db) => db.close()).catch(() => undefined);
    },

    async destroy() {
      const current = connection;
      connection = undefined;
      await current?.then((db) => db.close()).catch(() => undefined);

      const factory = options.indexedDB ?? globalThis.indexedDB;

      if (!factory) {
        return;
      }

      await new Promise<void>((resolve, reject) => {
        const request = factory.deleteDatabase(name);
        request.onsuccess = () => resolve();
        request.onerror = () => reject(request.error ?? new Error('Failed to delete IndexedDB'));
        // Other tabs close their connections on `versionchange`, then the request continues
        request.onblocked = () => undefined;
      });
    },
  };
}
