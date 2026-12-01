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

  async function released(context: ReturnType<typeof setup>, storage: TestStorage, query = {}) {
    const peer = context.createPeer(undefined, { storage, memoryRetention: 1000 });
    const cancel = peer.client.getQuery(query).subscribe(() => undefined);
    await tick();
    cancel();
    await tick(1100);
    await peer.client.flushStorage();
    return peer;
  }

  test('what is dropped from memory stays in storage', async () => {
    const storage = new TestStorage();
    const context = setup();
    const peer = await released(context, storage);

    expect(peer.client.items).toEqual([]);
    expect(itemKeys(storage)).toEqual(['"1"', '"2"', '"3"']);
    expect(JSON.parse(storage.items.get('cross-state:collection:email:meta')!).queries).toEqual([
      { query: {}, cursor: context.server.cursor, lastActive: expect.any(Number), released: true },
    ]);
  });

  test('after a reload, a dropped query is available from storage and catches up', async () => {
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
    const query = peer.client.getQuery({});
    using _ = query.subscribe(() => undefined);

    expect(query.get()).toMatchObject({ status: 'local', isInitialized: true });
    expect(ids(query.get().items)).toEqual(['1', '2', '3']);

    peer.clear();
    peer.link.connect();
    await tick();

    expect(peer.sentOps('enable')).toEqual([
      ['enable', expect.any(String), {}, [context.server.cursor[0], 3], false],
    ]);
    expect(query.get().status).toBe('synced');
    expect(ids(query.get().items)).toEqual(['1', '3', '4']);
    expect(peer.client.getItem('1')?.subject).toBe('Updated');
  });

  test('once a dropped query is in sync again, the next reload is cheap again', async () => {
    const storage = new TestStorage();
    const context = setup();
    const first = await released(context, storage);
    first.client.dispose();

    const second = context.createPeer(undefined, { storage, memoryRetention: 1000 });
    using _ = second.client.getQuery({}).subscribe(() => undefined);
    await tick();
    await second.client.flushStorage();
    expect(JSON.parse(storage.items.get('cross-state:collection:email:meta')!).queries).toEqual([
      { query: {}, cursor: context.server.cursor, lastActive: expect.any(Number) },
    ]);
    expect(storage.items.get('cross-state:collection:email:item:"1"')).not.toContain('orphan');

    const third = context.createPeer(undefined, { storage, memoryRetention: 1000 });
    const query = third.client.getQuery({});
    using __ = query.subscribe(() => undefined);
    await tick();

    expect(third.sentOps('enable')).toEqual([
      ['enable', expect.any(String), {}, context.server.cursor, false],
    ]);
    expect(third.receivedOps('update')).toEqual([]);
    expect(query.get().status).toBe('synced');
  });

  test('a dropped query that is used again in the same session is persisted normally again', async () => {
    const storage = new TestStorage();
    const context = setup();
    const peer = await released(context, storage);

    await context.server.delete('2');
    using _ = peer.client.getQuery({}).subscribe(() => undefined);
    await tick();
    await peer.client.flushStorage();

    expect(ids(peer.client.items)).toEqual(['1', '3']);
    expect(JSON.parse(storage.items.get('cross-state:collection:email:meta')!).queries).toEqual([
      { query: {}, cursor: context.server.cursor, lastActive: expect.any(Number) },
    ]);
    expect(storage.items.get('cross-state:collection:email:item:"1"')).not.toContain('orphan');

    // What was left behind and is gone on the server, is found after the next reload
    const next = context.createPeer(undefined, { storage, memoryRetention: 1000 });
    const query = next.client.getQuery({});
    using __ = query.subscribe(() => undefined);
    await tick();

    expect(query.get().status).toBe('synced');
    expect(ids(query.get().items)).toEqual(['1', '3']);
    await next.client.flushStorage();
    expect(itemKeys(storage)).toEqual(['"1"', '"3"']);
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
    peer.client.dispose();

    // After a reload, item 3 comes back from storage. The query must not claim to be complete without asking.
    const next = context.createPeer(undefined, { storage, memoryRetention: 60_000 });
    const query = next.client.getQuery({});
    using _ = query.subscribe(() => undefined);
    await tick();

    expect(next.sentOps('enable')[0]?.[3]).toBe(null);
    expect(query.get().status).toBe('synced');
    expect(ids(query.get().items)).toEqual(['1', '2']);
    expect(next.client.getItem('3')).toBe(undefined);
  });

  test('items that were left behind before the server started over are discarded', async () => {
    const storage = new TestStorage();
    const context = setup();
    const peer = await released(context, storage, { userId: '1' });
    peer.link.disconnect();

    // A new server with other data - and versions that mean something else
    const other = setup({
      initialData: [createEmail(1, { subject: 'New world' }), createEmail(7)],
    });
    peer.link.options.accept = (connection) => other.server.connect(connection);
    peer.link.connect();
    const cancel = peer.client.getQuery({}).subscribe(() => undefined);
    await tick();
    expect(ids(peer.client.items)).toEqual(['1', '7']);
    cancel();
    await peer.client.flushStorage();
    peer.client.dispose();

    const next = other.createPeer(undefined, { storage, memoryRetention: 60_000 });
    next.link.disconnect();

    expect(ids(next.client.items)).toEqual(['1', '7']);
    expect(next.client.getItem('1')?.subject).toBe('New world');
    await next.client.flushStorage();
    expect(itemKeys(storage)).toEqual(['"1"', '"7"']);
  });

  test('after a reload, restored queries are not dropped before the app had a chance to use them', async () => {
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
    await tick(500);

    expect(peer.client.getQuery({}).get()).toMatchObject({ status: 'local' });
    expect(peer.client.items).toEqual(exampleEmails);

    await tick(600);
    expect(peer.client.items).toEqual([]);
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

    const actors = Array.from({ length: 3 }, (_, index) => ({
      peer: context.createPeer(undefined, {
        memoryRetention: 1 + int(8),
        ...(index === 0 ? { storage: new TestStorage() } : {}),
      }),
      subscriptions: new Map<number, () => void>(),
    }));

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
