import {
  createEmail,
  exampleEmails,
  settle,
  setup,
  sortById,
  TestStorage,
  type Email,
} from './fixtures';
import type { Filter } from '@collection/filter';
import seedrandom from 'seedrandom';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vite-plus/test';

const ids = (items: Iterable<{ id: string }>) => sortById(items).map((x) => x.id);

describe('freeing memory', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const tick = (ms = 50) => vi.advanceTimersByTimeAsync(ms);

  test('items of a query that is not used anymore are dropped after a while, not before', async () => {
    const { createPeer } = setup();
    const peer = createPeer(undefined, { memoryRetention: 1000 });
    const query = peer.client.getQuery({});

    const cancel = query.subscribe(() => undefined);
    await tick();
    cancel();
    await tick(900);

    expect(ids(peer.client.items)).toEqual(['1', '2', '3']);
    expect(query.get()).toMatchObject({ status: 'local', isInitialized: true });
    expect(query.get().items).toHaveLength(3);

    await tick(200);

    expect(peer.client.items).toEqual([]);
    expect(query.get()).toMatchObject({ status: 'pending', isInitialized: false, items: [] });
    expect(query.cursor).toBe(null);
  });

  test('by default that takes five minutes', async () => {
    const { createPeer } = setup();
    const peer = createPeer();
    await Promise.all([peer.client.get({}), tick()]);

    await tick(4 * 60_000);
    expect(peer.client.items).toHaveLength(3);

    await tick(61_000);
    expect(peer.client.items).toEqual([]);
  });

  test('a query that is in use is never dropped', async () => {
    const { createPeer } = setup();
    const peer = createPeer(undefined, { memoryRetention: 1000 });
    const query = peer.client.getQuery({});
    using _ = query.subscribe(() => undefined);

    await tick(10_000);

    expect(query.get()).toMatchObject({ status: 'synced' });
    expect(query.get().items).toHaveLength(3);
  });

  test('using a query again in time keeps it', async () => {
    const { createPeer } = setup();
    const peer = createPeer(undefined, { memoryRetention: 1000 });
    const query = peer.client.getQuery({});

    query.subscribe(() => undefined)();
    await tick(800);
    const cancel = query.subscribe(() => undefined);
    await tick(800);
    expect(peer.client.items).toHaveLength(3);

    cancel();
    await tick(800);
    expect(peer.client.items).toHaveLength(3);

    await tick(300);
    expect(peer.client.items).toEqual([]);
  });

  test('items that another query still needs survive', async () => {
    const { createPeer, server } = setup();
    const peer = createPeer(undefined, { memoryRetention: 1000 });
    const mine = peer.client.getQuery({ userId: '1' });
    const all = peer.client.getQuery({});
    using _ = mine.subscribe(() => undefined);

    all.subscribe(() => undefined)();
    await tick();
    expect(ids(peer.client.items)).toEqual(['1', '2', '3']);

    await tick(1100);

    expect(ids(peer.client.items)).toEqual(['1', '3']);
    expect(all.get().status).toBe('pending');
    expect(mine.get().status).toBe('synced');
    expect(ids(mine.get().items)).toEqual(['1', '3']);

    // The surviving query is still live
    await server.put(createEmail(1, { subject: 'Updated' }));
    await tick();
    expect(mine.get().items.find((item) => item.id === '1')?.subject).toBe('Updated');
  });

  test('items that an unused, but not yet expired query needs survive', async () => {
    const { createPeer } = setup();
    const peer = createPeer(undefined, { memoryRetention: 1000 });
    const mine = peer.client.getQuery({ userId: '1' });
    const all = peer.client.getQuery({});

    const cancelAll = all.subscribe(() => undefined);
    await tick(50);
    cancelAll();
    await tick(550);
    const cancelMine = mine.subscribe(() => undefined);
    await tick(50);
    cancelMine();
    await tick(550);

    // The first query has expired, the second has not
    expect(ids(peer.client.items)).toEqual(['1', '3']);
    expect(mine.get()).toMatchObject({ status: 'local' });

    await tick(600);
    expect(peer.client.items).toEqual([]);
  });

  test('a dropped query starts over when it is used again', async () => {
    const { createPeer, server } = setup();
    const peer = createPeer(undefined, { memoryRetention: 1000 });
    const query = peer.client.getQuery({});

    query.subscribe(() => undefined)();
    await tick(1100);
    expect(peer.client.items).toEqual([]);

    await server.delete('2');
    await server.put(createEmail(4));
    await server.put(createEmail(1, { subject: 'Updated' }));
    peer.clear();

    using _ = query.subscribe(() => undefined);
    expect(query.get()).toMatchObject({ status: 'pending', isSyncing: true, items: [] });
    await tick();

    expect(peer.sentOps('enable')).toEqual([['enable', expect.any(String), {}, null, false]]);
    expect(peer.receivedOps('update')).toHaveLength(3);
    expect(query.get().status).toBe('synced');
    expect(ids(query.get().items)).toEqual(['1', '3', '4']);
    expect(peer.client.getItem('1')?.subject).toBe('Updated');
  });

  test('items with pending changes are never dropped', async () => {
    const { createPeer, store } = setup();
    const peer = createPeer(undefined, { memoryRetention: 1000 });
    const query = peer.client.getQuery({});

    query.subscribe(() => undefined)();
    await tick();
    peer.link.disconnect();
    void peer.client.put(createEmail(1, { subject: 'Offline' }));
    void peer.client.put(createEmail(9));
    void peer.client.delete('2');

    await tick(5000);

    expect(peer.client.pending).toHaveLength(3);
    expect(peer.client.getItem('1')?.subject).toBe('Offline');
    expect(peer.client.getItem('9')).toEqual(createEmail(9));
    expect(peer.client.getItem('2')).toBe(undefined);
    expect(peer.client.getItem('3')).toBe(undefined);
    expect(peer.client.getVersion('1')).toBe(1);

    peer.link.connect();
    using _ = query.subscribe(() => undefined);
    await tick();

    expect(peer.client.pending).toEqual([]);
    expect(store.get('1')?.item.subject).toBe('Offline');
    expect(store.get('2')).toBe(null);
    expect(ids(query.get().items)).toEqual(['1', '3', '9']);
  });

  test('a query whose first sync was interrupted does not keep its partial items forever', async () => {
    const initialData = Array.from({ length: 30 }, (_, index) => createEmail(index));
    const { createPeer } = setup({ initialData, server: { chunkSize: 10 } });
    const peer = createPeer(undefined, { memoryRetention: 1000 });
    const query = peer.client.getQuery({});
    const cancel = query.subscribe(() => undefined);

    const send = peer.link.server.send.bind(peer.link.server);
    let chunks = 0;
    peer.link.server.send = (domain, messages) => {
      send(domain, messages);

      if (++chunks === 1) {
        setTimeout(() => peer.link.disconnect());
      }
    };
    await tick();
    expect(peer.client.items.length).toBeGreaterThan(0);

    cancel();
    await tick(1100);

    expect(peer.client.items).toEqual([]);
  });

  test('the timer only runs while there is something to drop', async () => {
    const { createPeer } = setup();
    const peer = createPeer(undefined, { memoryRetention: 1000 });
    await tick();
    expect(vi.getTimerCount()).toBe(0);

    const cancel = peer.client.getQuery({}).subscribe(() => undefined);
    await tick();
    expect(vi.getTimerCount()).toBe(0);

    cancel();
    await tick();
    expect(vi.getTimerCount()).toBe(1);

    await tick(1100);
    expect(peer.client.items).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  test('disposing the client clears the timer', async () => {
    const { createPeer } = setup();
    const peer = createPeer(undefined, { memoryRetention: 1000 });
    peer.client.getQuery({}).subscribe(() => undefined)();
    await tick();
    expect(vi.getTimerCount()).toBe(1);

    peer.client.dispose();
    expect(vi.getTimerCount()).toBe(0);

    await tick(5000);
    expect(peer.client.items).toHaveLength(3);
  });

  test('with Infinity, nothing is ever dropped', async () => {
    const { createPeer } = setup();
    const peer = createPeer(undefined, { memoryRetention: Number.POSITIVE_INFINITY });
    peer.client.getQuery({}).subscribe(() => undefined)();
    await tick();

    expect(vi.getTimerCount()).toBe(0);
    await tick(24 * 60 * 60_000);
    expect(peer.client.items).toHaveLength(3);
  });

  test('looking at an unused query without subscribing does not keep it forever', async () => {
    const { createPeer } = setup();
    const peer = createPeer(undefined, { memoryRetention: 1000 });
    using _ = peer.client.getQuery({}).subscribe(() => undefined);
    await tick();

    const query = peer.client.getQuery({ userId: '1' });
    expect(query.get().items).toHaveLength(2);
    expect(query.members).toBeDefined();

    await tick(1100);
    expect(query.members).toBeUndefined();
    expect(query.get().items).toHaveLength(2);
  });
});

describe('freeing memory with persistence', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const tick = (ms = 50) => vi.advanceTimersByTimeAsync(ms);
  const itemKeys = (storage: TestStorage) =>
    Array.from(storage.items.keys())
      .filter((key) => key.includes(':item:'))
      .map((key) => key.split(':item:')[1] ?? '')
      .sort((a, b) => a.localeCompare(b));

  /** Counts what is read from the storage: single items, and walks through everything. */
  function watchReads(storage: TestStorage) {
    const getItem = vi.spyOn(storage, 'getItem');
    const keys = vi.spyOn(storage, 'keys');

    return {
      get items() {
        return getItem.mock.calls
          .map(([key]) => key)
          .filter((key) => key.includes(':item:'))
          .map((key) => key.split(':item:')[1] ?? '')
          .sort((a, b) => a.localeCompare(b));
      },
      /** Listing the keys is how this storage is walked through - and how its entries are counted */
      get listings() {
        return keys.mock.calls.length;
      },
      clear() {
        getItem.mockClear();
        keys.mockClear();
      },
    };
  }

  async function released(context: ReturnType<typeof setup>, storage: TestStorage, query = {}) {
    const peer = context.createPeer(undefined, { storage, memoryRetention: 1000 });
    const cancel = peer.client.getQuery(query).subscribe(() => undefined);
    await tick();
    cancel();
    await peer.client.flushStorage();
    storage.writes = 0;
    await tick(1100);
    await peer.client.flushStorage();
    return peer;
  }

  test('what is dropped from memory stays in storage - without being written again', async () => {
    const storage = new TestStorage();
    const context = setup();
    const peer = await released(context, storage);

    expect(peer.client.items).toEqual([]);
    expect(itemKeys(storage)).toEqual(['"1"', '"2"', '"3"']);
    // Only the positions are written, however many items there are
    expect(storage.writes).toBe(1);
    expect(JSON.parse(storage.items.get('cross-state:collection:email:meta')!).queries).toEqual([
      { query: {}, cursor: context.server.cursor, lastActive: expect.any(Number) },
    ]);
  });

  test('releasing many items writes a single entry', async () => {
    const storage = new TestStorage();
    const context = setup({
      initialData: Array.from({ length: 2000 }, (_, index) => createEmail(index)),
    });
    const peer = await released(context, storage);

    expect(peer.client.items).toEqual([]);
    expect(itemKeys(storage)).toHaveLength(2000);
    expect(storage.writes).toBe(1);
  });

  test('a dropped query that is used again reads exactly its items from the storage', async () => {
    const storage = new TestStorage();
    const context = setup({
      initialData: [
        ...exampleEmails,
        ...Array.from({ length: 50 }, (_, index) => createEmail(100 + index, { userId: '9' })),
      ],
    });

    // Everything is in the storage, but only { userId: '1' } is dropped from memory
    const peer = context.createPeer(undefined, { storage, memoryRetention: 1000 });
    const all = peer.client.getQuery({});
    const mine = peer.client.getQuery({ userId: '1' });
    const cancelAll = all.subscribe(() => undefined);
    const cancelMine = mine.subscribe(() => undefined);
    await tick();
    cancelAll();
    cancelMine();
    await tick(1100);
    expect(peer.client.items).toEqual([]);

    const reads = watchReads(storage);
    peer.clear();
    using _ = mine.subscribe(() => undefined);
    await tick();

    expect(reads.items).toEqual(['"1"', '"3"']);
    expect(reads.listings).toBe(0);
    expect(ids(mine.get().items)).toEqual(['1', '3']);
    expect(mine.get().status).toBe('synced');

    // The server only had to confirm: It continues from where the query was, and compares fingerprints
    expect(peer.sentOps('enable')).toEqual([
      ['enable', expect.any(String), { userId: '1' }, context.server.cursor, 'cached'],
    ]);
    expect(peer.receivedOps('update')).toEqual([]);
    expect(peer.sentOps('reconcile')).toEqual([]);
  });

  test('a dropped query is available from the storage while offline', async () => {
    const storage = new TestStorage();
    const context = setup();
    const peer = await released(context, storage);
    peer.link.disconnect();

    const query = peer.client.getQuery({});
    using _ = query.subscribe(() => undefined);

    expect(query.get()).toMatchObject({ status: 'local', isInitialized: true, isSyncing: false });
    expect(ids(query.get().items)).toEqual(['1', '2', '3']);
    expect(await peer.client.get({})).toHaveLength(3);
  });

  test('what has changed on the server in the meantime is found when a dropped query comes back', async () => {
    const storage = new TestStorage();
    const context = setup({ server: { changelogSize: 0 } });
    const peer = await released(context, storage);

    await context.server.delete('2');
    await context.server.put(createEmail(1, { subject: 'Updated' }));
    await context.server.put(createEmail(4));
    peer.clear();

    const query = peer.client.getQuery({});
    using _ = query.subscribe(() => undefined);
    await tick();

    expect(query.get().status).toBe('synced');
    expect(ids(query.get().items)).toEqual(['1', '3', '4']);
    expect(peer.client.getItem('1')?.subject).toBe('Updated');
    // Only what is new is transferred
    expect(peer.receivedOps('update')).toHaveLength(2);

    await peer.client.flushStorage();
    expect(itemKeys(storage)).toEqual(['"1"', '"3"', '"4"']);
  });

  test('the list of a dropped query follows what other queries write', async () => {
    const storage = new TestStorage();
    const context = setup();
    const peer = context.createPeer(undefined, { storage, memoryRetention: 1000 });
    const all = peer.client.getQuery({});
    const mine = peer.client.getQuery({ userId: '1' });
    using _mine = mine.subscribe(() => undefined);
    const cancelAll = all.subscribe(() => undefined);
    await tick();
    cancelAll();
    await tick(1100);
    expect(ids(peer.client.items)).toEqual(['1', '3']);

    // While {} is dropped, items come and go through the other query
    await context.server.put(createEmail(4, { userId: '1' }));
    await context.server.delete('3');
    await tick();
    await peer.client.flushStorage();

    const reads = watchReads(storage);
    peer.clear();
    using _all = all.subscribe(() => undefined);
    await tick();

    // Item 2 is read, items 1 and 4 are in memory, item 3 is known to be gone. Nothing has to be sent again.
    expect(reads.items).toEqual(['"2"']);
    expect(reads.listings).toBe(0);
    expect(ids(all.get().items)).toEqual(['1', '2', '4']);
    expect(peer.receivedOps('update')).toEqual([]);
    expect(peer.sentOps('reconcile')).toEqual([]);
    expect(all.get().status).toBe('synced');
  });

  test('after a reload, a query reads the storage when it is used and catches up', async () => {
    const storage = new TestStorage();
    const context = setup();
    const first = await released(context, storage);
    first.link.disconnect();
    first.client.dispose();

    await context.server.delete('2');
    await context.server.put(createEmail(1, { subject: 'Updated' }));
    await context.server.put(createEmail(4));

    const peer = context.createPeer(undefined, { storage, memoryRetention: 1000 });
    peer.link.disconnect();

    // Nothing is in memory until a query asks for it
    expect(peer.client.items).toEqual([]);

    const query = peer.client.getQuery({});
    using _ = query.subscribe(() => undefined);

    expect(query.get()).toMatchObject({ status: 'local', isInitialized: true });
    expect(ids(query.get().items)).toEqual(['1', '2', '3']);

    peer.clear();
    peer.link.connect();
    await tick();

    expect(peer.sentOps('enable')).toEqual([
      ['enable', expect.any(String), {}, [context.server.cursor[0], 3], 'cached'],
    ]);
    expect(query.get().status).toBe('synced');
    expect(ids(query.get().items)).toEqual(['1', '3', '4']);
    expect(peer.client.getItem('1')?.subject).toBe('Updated');
  });

  test('after a reload, only the items of the queries that are used are in memory', async () => {
    const storage = new TestStorage();
    const context = setup();
    const first = await released(context, storage);
    first.client.dispose();

    const peer = context.createPeer(undefined, { storage, memoryRetention: 1000 });
    peer.link.disconnect();
    const query = peer.client.getQuery({ userId: '2' });
    using _ = query.subscribe(() => undefined);

    expect(ids(query.get().items)).toEqual(['2']);
    expect(ids(peer.client.items)).toEqual(['2']);
  });

  test('a filter on the id is answered by looking up just those items', async () => {
    const storage = new TestStorage();
    const context = setup({
      initialData: Array.from({ length: 200 }, (_, index) => createEmail(index)),
    });
    const first = await released(context, storage);
    first.client.dispose();

    const peer = context.createPeer(undefined, { storage, memoryRetention: 1000 });
    peer.link.disconnect();
    const reads = watchReads(storage);

    expect(peer.client.getQuery({ id: '17' }).get().items).toEqual([createEmail(17)]);
    expect(reads.items).toEqual(['"17"']);

    reads.clear();
    expect(ids(peer.client.getQuery({ id: { $in: ['3', '4', 'nope'] } }).get().items)).toEqual([
      '3',
      '4',
    ]);
    expect(reads.items).toEqual(['"3"', '"4"', '"nope"']);

    reads.clear();
    expect(peer.client.getQuery({ id: { $eq: '5' }, userId: 'somebody else' }).get().items).toEqual(
      [],
    );
    expect(reads.items).toEqual(['"5"']);
    expect(reads.listings).toBe(0);
  });

  test('if everything that is in the storage is in memory, it is not read again', async () => {
    const storage = new TestStorage();
    const context = setup();
    const peer = context.createPeer(undefined, { storage, memoryRetention: 1000 });
    using _ = peer.client.getQuery({}).subscribe(() => undefined);
    await tick();
    await peer.client.flushStorage();

    const reads = watchReads(storage);
    using __ = peer.client.getQuery({ userId: '1' }).subscribe(() => undefined);
    await tick();

    // The entries are counted, but none is read
    expect(reads.listings).toBe(1);
    expect(reads.items).toEqual([]);
    expect(ids(peer.client.getQuery({ userId: '1' }).get().items)).toEqual(['1', '3']);
  });

  test('otherwise the storage is walked through once, and only what matches is kept', async () => {
    const storage = new TestStorage();
    const context = setup({
      initialData: Array.from({ length: 1200 }, (_, index) =>
        createEmail(index, { userId: String(index % 100) }),
      ),
    });
    const first = await released(context, storage);
    first.client.dispose();

    const peer = context.createPeer(undefined, { storage, memoryRetention: 1000 });
    peer.link.disconnect();
    const reads = watchReads(storage);
    const query = peer.client.getQuery({ userId: '7' });

    expect(query.get().items).toHaveLength(12);
    expect(peer.client.items).toHaveLength(12);
    // Once for counting, once for walking through
    expect(reads.listings).toBe(2);
    expect(reads.items).toHaveLength(1200);
  });

  test('a new query that finds some of its items locally only asks the server for the rest', async () => {
    const storage = new TestStorage();
    const context = setup();
    const first = await released(context, storage, { userId: '1' });
    first.client.dispose();
    await context.server.put(createEmail(4, { userId: '2' }));

    const peer = context.createPeer(undefined, { storage, memoryRetention: 1000 });
    const query = peer.client.getQuery({});
    using _ = query.subscribe(() => undefined);
    await tick();

    // It starts at the latest item it has, and lets the server compare what it could not know
    expect(peer.sentOps('enable')).toEqual([
      ['enable', expect.any(String), {}, [context.server.cursor[0], 3], 'cached'],
    ]);
    expect(peer.sentOps('pull')).toEqual([['pull', expect.any(String), ['2']]]);
    expect(peer.receivedOps('update').map((message: any) => message[1].id)).toEqual(['4', '2']);
    expect(query.get().status).toBe('synced');
    expect(ids(query.get().items)).toEqual(['1', '2', '3', '4']);
  });

  test('items that were left behind do not sneak into other queries as up to date', async () => {
    const storage = new TestStorage();
    const context = setup();

    // { userId: '1' } is synced and dropped: Items 1 and 3 are left behind in storage
    const peer = await released(context, storage, { userId: '1' });
    expect(peer.client.items).toEqual([]);

    // Item 3 is deleted. Nobody tells the client, since it has no query for it.
    await context.server.delete('3');

    // Another query that would have covered item 3 is synced in the same session
    const all = peer.client.getQuery({});
    const cancel = all.subscribe(() => undefined);
    await tick();
    expect(ids(all.get().items)).toEqual(['1', '2']);
    cancel();
    await peer.client.flushStorage();
    expect(itemKeys(storage)).toEqual(['"1"', '"2"']);
    peer.client.dispose();

    const next = context.createPeer(undefined, { storage, memoryRetention: 60_000 });
    const query = next.client.getQuery({});
    using _ = query.subscribe(() => undefined);
    await tick();

    expect(query.get().status).toBe('synced');
    expect(ids(query.get().items)).toEqual(['1', '2']);
    expect(next.client.getItem('3')).toBe(undefined);
  });

  test('a stale item in the storage is not shown in a query that knows better', async () => {
    const storage = new TestStorage();
    const context = setup();
    const peer = context.createPeer(undefined, { storage, memoryRetention: 1000 });
    const all = peer.client.getQuery({});
    using _ = all.subscribe(() => undefined);
    await tick();
    await peer.client.flushStorage();

    // Somebody puts an outdated copy back into the storage, e.g. a tab that was in charge before
    storage.items.set(
      'cross-state:collection:email:item:"9"',
      JSON.stringify({ item: createEmail(9, { userId: '1' }), v: 2 }),
    );

    const mine = peer.client.getQuery({ userId: '1' });
    expect(ids(mine.get().items)).toEqual(['1', '3']);
    expect(ids(all.get().items)).toEqual(['1', '2', '3']);

    await peer.client.flushStorage();
    expect(itemKeys(storage)).toEqual(['"1"', '"2"', '"3"']);
  });

  test('items that were left behind before the server started over are discarded', async () => {
    const storage = new TestStorage();
    const context = setup();
    const peer = await released(context, storage, { userId: '1' });
    peer.link.disconnect();

    // A new server with other data - and versions that mean something else
    const other = setup({
      initialData: [createEmail(7), createEmail(8, { userId: '2' })],
    });
    peer.link.options.accept = (connection) => other.server.connect(connection);
    peer.link.connect();
    const cancel = peer.client.getQuery({ userId: '2' }).subscribe(() => undefined);
    await tick();
    expect(ids(peer.client.items)).toEqual(['8']);
    cancel();
    await peer.client.flushStorage();
    // Items 1 and 3 of the old server are gone, although no query has looked at them
    expect(itemKeys(storage)).toEqual(['"8"']);
    peer.client.dispose();

    const next = other.createPeer(undefined, { storage, memoryRetention: 60_000 });
    next.link.disconnect();

    expect(ids(next.client.getQuery({}).get().items)).toEqual(['8']);
  });

  test('after a reload, queries are not dropped before the app had a chance to use them', async () => {
    vi.setSystemTime(new Date('2026-01-01'));
    const storage = new TestStorage();
    const context = setup();
    const first = context.createPeer(undefined, { storage, memoryRetention: 1000 });
    const cancel = first.client.getQuery({}).subscribe(() => undefined);
    await tick(100);
    cancel();
    await first.client.flushStorage();
    first.client.dispose();

    // Much later than the memory retention
    vi.setSystemTime(new Date('2026-01-02'));
    const peer = context.createPeer(undefined, { storage, memoryRetention: 1000 });
    peer.link.disconnect();
    await tick(5000);

    expect(peer.client.getQuery({}).get()).toMatchObject({ status: 'local' });
    expect(peer.client.items).toEqual(exampleEmails);

    await tick(900);
    expect(peer.client.items).toEqual(exampleEmails);

    await tick(200);
    expect(peer.client.items).toEqual([]);
  });

  test('with an asynchronous storage, items show up as soon as they are read', async () => {
    const storage = new TestStorage(5);
    const context = setup();
    const first = context.createPeer(undefined, { storage, memoryRetention: 60_000 });
    const cancel = first.client.getQuery({}).subscribe(() => undefined);
    await tick(100);
    cancel();
    await tick(100);
    first.client.dispose();

    const peer = context.createPeer(undefined, { storage, memoryRetention: 60_000 });
    peer.link.disconnect();
    await tick(100);

    const query = peer.client.getQuery({});
    const states: string[] = [];
    using _ = query.subscribe((state) => states.push(`${state.status}:${state.items.length}`));
    expect(states).toEqual(['pending:0']);

    await tick(100);
    expect(states.at(-1)).toBe('local:3');
    expect(await peer.client.get({})).toEqual(exampleEmails);
  });
});

describe('convergence while memory is freed all the time', () => {
  const queries: Filter<Email>[] = [
    {},
    { userId: '1' },
    { userId: { $in: ['2', '3'] } },
    { id: '5' },
    { id: { $in: ['17', '18', '19'] } },
  ];

  test.each(Array.from({ length: 30 }, (_, index) => `release-${index}`))('%s', async (seed) => {
    const random = seedrandom(seed);
    const int = (max: number) => Math.floor(random() * max);
    const randomEmail = () =>
      createEmail(int(25), { userId: String(1 + int(3)), subject: `Subject ${int(1000)}` });

    const context = setup({
      initialData: Array.from({ length: 15 }, (_, index) =>
        createEmail(index, { userId: String(1 + (index % 3)) }),
      ),
      server: { changelogSize: 1 + int(6) },
    });

    // One client without storage, one with a synchronous and one with an asynchronous storage
    const actors = Array.from({ length: 3 }, (_, index) => {
      const options = {
        memoryRetention: 1 + int(8),
        ...(index === 0 ? {} : { storage: new TestStorage(index === 1 ? undefined : 1) }),
      };

      return {
        options,
        peer: context.createPeer(undefined, options),
        subscriptions: new Map<number, () => void>(),
      };
    });

    for (let step = 0; step < 150; step++) {
      const actor = actors[int(actors.length)]!;
      const action = int(100);

      if (action < 20) {
        void actor.peer.client.put(randomEmail());
      } else if (action < 28) {
        void actor.peer.client.delete(String(int(25)));
      } else if (action < 43) {
        await context.server.put(randomEmail());
      } else if (action < 50) {
        await context.server.delete(String(int(25)));
      } else if (action < 60) {
        if (actor.peer.link.isConnected) {
          actor.peer.link.disconnect();
        } else {
          actor.peer.link.connect();
        }
      } else if (action < 65) {
        // Reload: A new client on top of the same storage, with the same queries
        if (actor.options.storage) {
          await actor.peer.client.flushStorage();
          actor.peer.link.disconnect();
          actor.peer.client.dispose();
          actor.peer = context.createPeer(undefined, actor.options);

          for (const index of actor.subscriptions.keys()) {
            actor.subscriptions.set(
              index,
              actor.peer.client.getQuery(queries[index]!).subscribe(() => undefined),
            );
          }
        }
      } else if (action < 95) {
        const index = int(queries.length);
        const cancel = actor.subscriptions.get(index);

        if (cancel) {
          cancel();
          actor.subscriptions.delete(index);
        } else {
          actor.subscriptions.set(
            index,
            actor.peer.client.getQuery(queries[index]!).subscribe(() => undefined),
          );
        }
      }

      if (int(2) === 0) {
        await settle(int(6));
      }
    }

    for (const actor of actors) {
      actor.peer.link.connect();
    }

    await settle(60);

    for (const [index, actor] of actors.entries()) {
      expect(actor.peer.client.pending, `seed ${seed}, client ${index}`).toEqual([]);

      for (const queryIndex of actor.subscriptions.keys()) {
        const query = queries[queryIndex]!;
        const state = actor.peer.client.getQuery(query).get();
        const label = `seed ${seed}, client ${index}, query ${JSON.stringify(query)}`;

        expect(state.status, label).toBe('synced');
        expect(sortById(state.items), label).toEqual(
          sortById(context.store.list(query, null).map((record) => record.item)),
        );
      }
    }
  });
});
