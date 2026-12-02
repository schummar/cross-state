import { createEmail, exampleEmails, settle, setup, sortById, TestStorage } from './fixtures';
import { ClientStorage } from '@collection/clientStorage';
import { createIndexedDBStorage } from '@collection/indexedDBStorage';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { describe, expect, test, vi } from 'vite-plus/test';

const ids = (items: Iterable<{ id: string }>) => sortById(items).map((x) => x.id);

function createStorage(indexedDB: IDBFactory = new IDBFactory(), name?: string) {
  return createIndexedDBStorage({ indexedDB, IDBKeyRange, name });
}

describe('IndexedDB storage', () => {
  test('stores, reads and removes entries', async () => {
    const storage = createStorage();

    expect(await storage.getItem('a')).toBe(null);
    expect(await storage.listItems()).toEqual(new Map());

    await storage.setItem('a', '1');
    await storage.setItem('b', '2');
    await storage.setItem('a', '3');

    expect(await storage.getItem('a')).toBe('3');
    expect(await storage.listItems()).toEqual(
      new Map([
        ['a', '3'],
        ['b', '2'],
      ]),
    );

    await storage.removeItem('a');
    await storage.removeItem('does not exist');

    expect(await storage.getItem('a')).toBe(null);
    expect(await storage.listItems()).toEqual(new Map([['b', '2']]));
  });

  test('data survives closing the connection and is shared by storages of the same database', async () => {
    const indexedDB = new IDBFactory();
    const first = createStorage(indexedDB);
    await first.setItem('a', '1');
    first.close();

    expect(await first.getItem('a')).toBe('1');
    expect(await createStorage(indexedDB).getItem('a')).toBe('1');
  });

  test('databases and stores with different names do not interfere', async () => {
    const indexedDB = new IDBFactory();
    const a = createStorage(indexedDB, 'a');
    const b = createStorage(indexedDB, 'b');
    const otherStore = createIndexedDBStorage({
      indexedDB,
      IDBKeyRange,
      name: 'a',
      storeName: 'other',
    });

    await a.setItem('key', 'a');
    await b.setItem('key', 'b');
    await otherStore.setItem('key', 'other');

    expect(await a.getItem('key')).toBe('a');
    expect(await b.getItem('key')).toBe('b');
    expect(await otherStore.getItem('key')).toBe('other');
    expect(await a.listItems()).toEqual(new Map([['key', 'a']]));
  });

  test('setItems writes and removes many entries in one transaction', async () => {
    const indexedDB = new IDBFactory();
    const storage = createStorage(indexedDB);
    await storage.setItems([
      ['a', '1'],
      ['b', '2'],
    ]);

    const transactions = await countTransactions(indexedDB, () =>
      storage.setItems([
        ['a', null],
        ['b', '3'],
        ['c', '4'],
      ]),
    );

    expect(transactions).toBe(1);
    expect(await storage.listItems()).toEqual(
      new Map([
        ['b', '3'],
        ['c', '4'],
      ]),
    );
    await expect(storage.setItems([])).resolves.toBe(undefined);
  });

  test('listItems reads many entries in one transaction', async () => {
    const indexedDB = new IDBFactory();
    const storage = createStorage(indexedDB);
    await storage.setItems(
      Array.from({ length: 5000 }, (_, index) => [`key-${index}`, `value-${index}`]),
    );

    let items!: Map<string, string>;
    const transactions = await countTransactions(indexedDB, async () => {
      items = await storage.listItems();
    });

    expect(transactions).toBe(1);
    expect(items.size).toBe(5000);
    expect(items.get('key-4999')).toBe('value-4999');
  });

  test('rejects if IndexedDB is not available or fails, and recovers afterwards', async () => {
    const indexedDB = new IDBFactory();
    const open = indexedDB.open.bind(indexedDB);
    let broken = true;

    indexedDB.open = (...args: Parameters<typeof open>) => {
      if (broken) {
        throw new Error('blocked by the browser');
      }

      return open(...args);
    };

    const storage = createStorage(indexedDB);

    await expect(storage.setItem('a', '1')).rejects.toThrow('blocked by the browser');
    await expect(storage.listItems()).rejects.toThrow('blocked by the browser');

    broken = false;
    await storage.setItem('a', '1');
    expect(await storage.getItem('a')).toBe('1');

    const none = createIndexedDBStorage({ indexedDB: undefined });
    if (!globalThis.indexedDB) {
      await expect(none.getItem('a')).rejects.toThrow('IndexedDB is not available');
    }
  });

  test('gives way when another connection wants to upgrade the database', async () => {
    const indexedDB = new IDBFactory();
    const storage = createStorage(indexedDB);
    await storage.setItem('a', '1');

    // Adds another store to the same database, which needs a new version
    const other = createIndexedDBStorage({ indexedDB, storeName: 'other' });
    await other.setItem('b', '2');

    expect(await storage.getItem('a')).toBe('1');
    expect(await other.getItem('b')).toBe('2');
    expect(await other.getItem('a')).toBe(null);
  });
});

async function storedItems(clientStorage: ClientStorage) {
  const items = new Map<string, unknown>();
  await clientStorage.scanItems((key, parse) => {
    items.set(key, parse());
  });
  return items;
}

describe('reading parts of an IndexedDB storage', () => {
  async function filled() {
    const storage = createStorage();
    await storage.setItems([
      ...Array.from({ length: 1200 }, (_, index): [string, string] => [
        `p:item:${String(index).padStart(4, '0')}`,
        `value ${index}`,
      ]),
      ['p:meta', 'meta'],
      ['other:item:1', 'other'],
      ['o', 'before the prefix'],
      ['q', 'after the prefix'],
    ]);
    return storage;
  }

  test('getItems reads the given entries, null for missing ones', async () => {
    const storage = await filled();

    expect(await storage.getItems(['p:item:0003', 'nope', 'p:meta', 'p:item:1199'])).toEqual([
      'value 3',
      null,
      'meta',
      'value 1199',
    ]);
    expect(await storage.getItems([])).toEqual([]);
  });

  test('count and listKeys only look at keys with the prefix', async () => {
    const storage = await filled();

    expect(await storage.count('p:item:')).toBe(1200);
    expect(await storage.count('p:')).toBe(1201);
    expect(await storage.count('nothing:')).toBe(0);
    expect(await storage.listKeys('other:')).toEqual(['other:item:1']);
    expect(await storage.listKeys('p:item:')).toHaveLength(1200);
  });

  test('scan hands out all entries with the prefix in chunks', async () => {
    const storage = await filled();
    const chunks: [string, string][][] = [];

    for await (const chunk of storage.scan('p:item:', { chunkSize: 500 })) {
      chunks.push(chunk);
    }

    expect(chunks.map((chunk) => chunk.length)).toEqual([500, 500, 200]);
    expect(chunks[0]![0]).toEqual(['p:item:0000', 'value 0']);
    expect(chunks[2]!.at(-1)).toEqual(['p:item:1199', 'value 1199']);
    expect(new Set(chunks.flat().map(([key]) => key)).size).toBe(1200);
  });

  test('scan works when the number of entries is a multiple of the chunk size - or zero', async () => {
    const storage = await filled();
    const lengths: number[] = [];

    for await (const chunk of storage.scan('p:item:', { chunkSize: 400 })) {
      lengths.push(chunk.length);
    }

    for await (const chunk of storage.scan('nothing:')) {
      lengths.push(chunk.length);
    }

    expect(lengths).toEqual([400, 400, 400]);
  });
});

describe('batched writes of the client storage', () => {
  test('writes that are made in a row end up in one setItems call', async () => {
    const storage = createStorage();
    const setItems = vi.spyOn(storage, 'setItems');
    const clientStorage = new ClientStorage(storage, 'p:');

    for (let index = 0; index < 100; index++) {
      clientStorage.setItem(`"${index}"`, { item: { id: String(index) }, v: index });
    }
    clientStorage.setItem('"5"', undefined);
    clientStorage.setItem('"6"', { item: { id: '6', changed: true }, v: 200 });
    clientStorage.setMeta(() => ({ queries: [] }));
    await clientStorage.whenDone();

    expect(setItems).toHaveBeenCalledTimes(1);
    expect(setItems.mock.calls[0]![0]).toHaveLength(101);
    // Meta data comes last
    expect(setItems.mock.calls[0]![0].at(-1)![0]).toBe('p:meta');

    const items = await storedItems(clientStorage);
    expect(items.size).toBe(99);
    expect(items.has('"5"')).toBe(false);
    expect(items.get('"6"')).toEqual({ item: { id: '6', changed: true }, v: 200 });
    expect(await clientStorage.countItems()).toBe(99);
    expect((await clientStorage.load()).meta).toEqual({ queries: [] });
  });

  test('writes that are made while a batch is being written form the next batch', async () => {
    const storage = createStorage();
    const setItems = vi.spyOn(storage, 'setItems');
    const clientStorage = new ClientStorage(storage, 'p:');

    clientStorage.setItem('"1"', { item: 1, v: 1 });
    await Promise.resolve();
    await Promise.resolve();
    clientStorage.setItem('"2"', { item: 2, v: 2 });
    clientStorage.setItem('"3"', { item: 3, v: 3 });
    await clientStorage.whenDone();

    expect(setItems.mock.calls.map(([entries]) => entries.length)).toEqual([1, 2]);
    expect((await storedItems(clientStorage)).size).toBe(3);
  });

  test('storages without setItems are written entry by entry, later writes win', async () => {
    const storage = new TestStorage(1);
    const clientStorage = new ClientStorage(storage, 'p:');

    clientStorage.setItem('"1"', { item: 'a', v: 1 });
    clientStorage.setItem('"2"', { item: 'b', v: 2 });
    clientStorage.setItem('"1"', { item: 'c', v: 3 });
    clientStorage.setItem('"2"', undefined);
    await clientStorage.whenDone();

    expect(storage.writes).toBe(2);
    expect(Array.from(storage.items.keys())).toEqual(['p:item:"1"']);
    expect((await storedItems(clientStorage)).get('"1"')).toEqual({ item: 'c', v: 3 });
  });

  test('a failing batch does not stop later ones', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const storage = createStorage();
    const setItems = vi.spyOn(storage, 'setItems').mockRejectedValueOnce(new Error('quota'));
    const clientStorage = new ClientStorage(storage, 'p:');

    clientStorage.setItem('"1"', { item: 1, v: 1 });
    await clientStorage.whenDone();
    clientStorage.setItem('"2"', { item: 2, v: 2 });
    await clientStorage.whenDone();

    expect(setItems).toHaveBeenCalledTimes(2);
    expect(error).toHaveBeenCalledTimes(1);
    expect(Array.from((await storedItems(clientStorage)).keys())).toEqual(['"2"']);
    error.mockRestore();
  });
});

describe('client collection with IndexedDB storage', () => {
  async function synced(
    storage: ReturnType<typeof createStorage>,
    context: ReturnType<typeof setup>,
  ) {
    const peer = context.createPeer(undefined, { storage, persistPending: true });
    const query = peer.client.getQuery({});
    const cancel = query.subscribe(() => undefined);
    await vi.waitFor(() => expect(query.get().status).toBe('synced'));
    await peer.client.flushStorage();
    return { ...peer, query, cancel };
  }

  test('items are persisted and available after a reload without a connection', async () => {
    const storage = createStorage();
    const context = setup();
    const first = await synced(storage, context);
    first.link.disconnect();

    expect(Array.from((await storage.listItems()).keys()).sort()).toEqual([
      'cross-state:collection:email:item:"1"',
      'cross-state:collection:email:item:"2"',
      'cross-state:collection:email:item:"3"',
      'cross-state:collection:email:meta',
    ]);

    const peer = context.createPeer(undefined, { storage, persistPending: true });
    peer.link.disconnect();
    await peer.client.ready;

    const query = peer.client.getQuery({});
    await vi.waitFor(() =>
      expect(query.get()).toMatchObject({ status: 'local', isInitialized: true }),
    );
    expect(query.get().items).toEqual(exampleEmails);
    expect(query.get().items[0]?.modifiedOn).toBeInstanceOf(Date);
    expect(peer.sentOps()).toEqual([]);
  });

  test('after a reload, only changes are fetched and storage follows', async () => {
    const storage = createStorage();
    const context = setup();
    const first = await synced(storage, context);
    first.link.disconnect();

    await context.server.put(createEmail(4));
    await context.server.delete('2');

    const peer = await synced(storage, context);

    expect(peer.sentOps('enable')[0]?.[3]).toEqual([context.server.cursor[0], 3]);
    expect(peer.receivedOps('update')).toHaveLength(1);
    expect(ids(peer.query.get().items)).toEqual(['1', '3', '4']);

    const keys = Array.from((await storage.listItems()).keys());
    expect(keys).not.toContain('cross-state:collection:email:item:"2"');
    expect(keys).toContain('cross-state:collection:email:item:"4"');
  });

  test('pending mutations survive a reload and are sent afterwards', async () => {
    const storage = createStorage();
    const context = setup();
    const first = await synced(storage, context);
    first.link.disconnect();

    void first.client.put(createEmail(1, { subject: 'Offline' }));
    void first.client.put(createEmail(4));
    void first.client.delete('2');
    await first.client.flushStorage();
    first.client.dispose();

    const peer = context.createPeer(undefined, { storage, persistPending: true });
    peer.link.disconnect();
    await peer.client.ready;
    const query = peer.client.getQuery({});
    using _ = query.subscribe(() => undefined);

    expect(peer.client.pending).toHaveLength(3);
    await vi.waitFor(() => expect(ids(query.get().items)).toEqual(['1', '3', '4']));
    expect(peer.client.getItem('1')?.subject).toBe('Offline');

    peer.link.connect();
    await vi.waitFor(() => expect(peer.client.pending).toEqual([]));
    await vi.waitFor(() => expect(query.get().status).toBe('synced'));

    expect(context.store.get('1')?.item.subject).toBe('Offline');
    expect(context.store.get('2')).toBe(null);

    await peer.client.flushStorage();
    const keys = Array.from((await storage.listItems()).keys());
    expect(keys.filter((key) => key.includes(':out:'))).toEqual([]);
  });

  test('a query only reads what it needs from the database', async () => {
    const storage = createStorage();
    const context = setup({
      initialData: Array.from({ length: 1500 }, (_, index) =>
        createEmail(index, { userId: String(index % 50) }),
      ),
    });
    const first = await synced(storage, context);
    first.link.disconnect();
    first.client.dispose();

    const getItems = vi.spyOn(storage, 'getItems');
    const scan = vi.spyOn(storage, 'scan');
    const listItems = vi.spyOn(storage, 'listItems');
    const itemScans = () => scan.mock.calls.filter(([prefix]) => prefix.endsWith(':item:')).length;
    const itemReads = () =>
      getItems.mock.calls.flatMap(([keys]) => keys).filter((key) => key.includes(':item:'));

    // Starting reads no items at all
    const peer = context.createPeer(undefined, { storage, memoryRetention: 50 });
    peer.link.disconnect();
    await peer.client.ready;
    expect(peer.client.items).toEqual([]);
    expect(itemScans()).toBe(0);
    expect(itemReads()).toEqual([]);

    // A filter on the id is a lookup
    const one = peer.client.getQuery({ id: '17' });
    await vi.waitFor(() => expect(one.get().items).toHaveLength(1));
    expect(itemReads()).toEqual(['cross-state:collection:email:item:"17"']);
    expect(itemScans()).toBe(0);

    // Any other filter walks through the database once, in chunks, and keeps what matches
    const some = peer.client.getQuery({ userId: '7' });
    const cancel = some.subscribe(() => undefined);
    await vi.waitFor(() => expect(some.get().items).toHaveLength(30));
    expect(itemScans()).toBe(1);
    expect(peer.client.items.length).toBeLessThanOrEqual(31);

    // When the query comes back after it was dropped from memory, exactly its items are read
    cancel();
    await vi.waitFor(() => expect(some.members).toBeUndefined());
    await vi.waitFor(() => expect(peer.client.items).toEqual([]));
    getItems.mockClear();

    using _ = some.subscribe(() => undefined);
    await vi.waitFor(() => expect(some.get().items).toHaveLength(30));
    expect(itemReads()).toHaveLength(30);
    expect(getItems).toHaveBeenCalledTimes(1);
    expect(itemScans()).toBe(1);
    expect(listItems).not.toHaveBeenCalled();
  });

  test('the initial sync of many items is written in a few batches', async () => {
    const initialData = Array.from({ length: 3000 }, (_, index) => createEmail(index));
    const storage = createStorage();
    const setItems = vi.spyOn(storage, 'setItems');
    const context = setup({ initialData });
    await synced(storage, context);

    expect((await storage.listItems()).size).toBe(3001);
    expect(setItems.mock.calls.length).toBeLessThan(20);
  });

  test('clients with different storage keys share a database without interfering', async () => {
    const storage = createStorage();
    const context = setup();
    const a = context.createPeer(undefined, { storage, storageKey: 'a:' });
    await a.client.get({ userId: '1' });
    await a.client.flushStorage();

    const b = context.createPeer(undefined, { storage, storageKey: 'b:' });
    b.link.disconnect();
    await b.client.ready;

    expect(b.client.items).toEqual([]);
    expect(
      Array.from((await storage.listItems()).keys()).every((key) => key.startsWith('a:')),
    ).toBe(true);
  });

  test('a storage that fails does not break the collection', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const indexedDB = new IDBFactory();
    indexedDB.open = () => {
      throw new Error('IndexedDB is disabled');
    };

    const { createPeer } = setup();
    const peer = createPeer(undefined, { storage: createStorage(indexedDB) });
    using _ = peer.client.getQuery({}).subscribe(() => undefined);

    expect(await peer.client.get({})).toEqual(exampleEmails);
    await peer.client.put(createEmail(1, { subject: 'Updated' }));
    await settle();
    await peer.client.flushStorage();

    expect(peer.client.getItem('1')?.subject).toBe('Updated');
    expect(error).toHaveBeenCalled();
    error.mockRestore();
  });
});

/** Counts the transactions that are started on any connection of the factory while the action runs. */
async function countTransactions(indexedDB: IDBFactory, action: () => Promise<unknown>) {
  let count = 0;
  const open = indexedDB.open.bind(indexedDB);
  const patched = new WeakSet<object>();

  // Connections are cached by the storages, so patch the prototype of the first connection we can get hold of
  const probe = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = open('__probe');
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  const prototype = Object.getPrototypeOf(probe) as IDBDatabase;
  probe.close();

  const original = prototype.transaction;
  if (!patched.has(prototype)) {
    patched.add(prototype);
    prototype.transaction = function (this: IDBDatabase, ...args: Parameters<typeof original>) {
      count++;
      return original.apply(this, args);
    };
  }

  try {
    await action();
  } finally {
    prototype.transaction = original;
  }

  return count;
}
