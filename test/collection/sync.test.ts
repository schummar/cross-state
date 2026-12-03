import {
  admin,
  alice,
  bob,
  createEmail,
  Email,
  emailCollection,
  exampleEmails,
  exampleUsers,
  privateEmailCollection,
  settle,
  setup,
  sortById,
  userCollection,
  type User,
} from './fixtures';
import { createClientCollection } from '@collection/client';
import { decodeMessages } from '@collection/codec';
import { createCollection } from '@collection/collection';
import { DirectConnection } from '@collection/directConnection';
import { InMemoryStore } from '@collection/inMemoryStore';
import { ServerCollection, ServerCollectionHub } from '@collection/server';
import { describe, expect, test, vi } from 'vite-plus/test';
import { z } from 'zod';

describe('fetching queries', () => {
  test('get resolves with all matching items', async () => {
    const { createPeer } = setup();
    const { client } = createPeer();

    expect(await client.get({})).toEqual(exampleEmails);
  });

  test('only the queried part is sent from the server', async () => {
    const { createPeer } = setup();
    const peer = createPeer();
    const emails = await peer.client.get({ userId: '1' });

    expect(emails).toEqual([exampleEmails[0], exampleEmails[2]]);
    expect(peer.client.items).toHaveLength(2);
    expect(peer.receivedOps()).toEqual([
      ['epoch', expect.any(String)],
      ['update', exampleEmails[0], 1],
      ['update', exampleEmails[2], 3],
      ['init', expect.any(String), [expect.any(String), 3], ['version', 2, expect.any(String)]],
    ]);
  });

  test('a query without matches is initialized with an empty list', async () => {
    const { createPeer } = setup();
    const { client } = createPeer();

    expect(await client.get({ userId: 'nobody' })).toEqual([]);
    expect(client.getQuery({ userId: 'nobody' }).get()).toMatchObject({
      items: [],
      isInitialized: true,
    });
  });

  test('the query state reflects the progress', async () => {
    const { createPeer } = setup();
    const { client } = createPeer();
    const query = client.getQuery({});
    const states: unknown[] = [];

    expect(query.get()).toEqual({
      items: [],
      isInitialized: false,
      status: 'pending',
      isSyncing: false,
      error: undefined,
    });

    using _ = query.subscribe((state) =>
      states.push([state.status, state.isSyncing, state.items.length]),
    );
    await settle();

    expect(states).toEqual([
      ['pending', true, 0],
      ['synced', false, 3],
    ]);
  });

  test('when a second query is fetched, only the new items are sent from the server', async () => {
    const { createPeer } = setup();
    const peer = createPeer();

    using _ = peer.client.getQuery({ userId: '1' }).subscribe(() => undefined);
    await peer.client.get({ userId: '1' });
    peer.clear();

    await peer.client.get({});

    expect(peer.client.items).toHaveLength(3);
    expect(peer.receivedOps('update')).toEqual([['update', exampleEmails[1], 2]]);
    expect(peer.sentOps('reconcile')).toEqual([]);
  });

  test('when a second query is a subset of the first query, no items are sent from the server', async () => {
    const { createPeer } = setup();
    const peer = createPeer();

    using _ = peer.client.getQuery({ userId: '1' }).subscribe(() => undefined);
    await peer.client.get({ userId: '1' });
    peer.clear();

    expect(await peer.client.get({ id: '1' })).toEqual([exampleEmails[0]]);
    expect(peer.receivedOps('update')).toEqual([]);
    expect(peer.sentOps('reconcile')).toEqual([]);
  });

  test('when two queries are fetched at the same time, both are fully sent from the server', async () => {
    const { createPeer } = setup();
    const peer = createPeer();

    const [all, one] = await Promise.all([peer.client.get({}), peer.client.get({ id: '3' })]);

    expect(all).toHaveLength(3);
    expect(one).toEqual([exampleEmails[2]]);
  });

  test('large results are sent in chunks', async () => {
    const initialData = Array.from({ length: 2500 }, (_, index) => createEmail(index));
    const { createPeer } = setup({
      initialData,
      server: { chunkSize: 1000, chunkBytes: Infinity },
    });
    const peer = createPeer();

    expect(await peer.client.get({})).toHaveLength(2500);
    expect(peer.received.mock.calls.map(([, messages]) => messages.length)).toEqual([
      1000, 1000, 502,
    ]);
  });

  test('chunks are also limited by size', async () => {
    const initialData = Array.from({ length: 100 }, (_, index) =>
      createEmail(index, { body: 'x'.repeat(1000) }),
    );
    const { createPeer } = setup({ initialData, server: { chunkBytes: 10_000 } });
    const peer = createPeer();

    expect(await peer.client.get({})).toHaveLength(100);
    const sizes = peer.received.mock.calls.map(([, messages]) => messages.length);
    expect(sizes.length).toBeGreaterThanOrEqual(10);
    expect(Math.max(...sizes)).toBeLessThanOrEqual(12);
  });

  test('the next chunk waits until the transport can take it', async () => {
    const initialData = Array.from({ length: 50 }, (_, index) => createEmail(index));
    let release!: () => void;
    let waits = 0;
    const { createPeer, hub } = setup({ initialData, server: { chunkSize: 10 } });
    const peer = createPeer(undefined, {}, (connection) => {
      connection.whenWritable = () => {
        waits++;
        return new Promise<void>((resolve) => (release = resolve));
      };
      hub.connect(connection);
    });
    using _ = peer.client.getQuery({}).subscribe(() => undefined);
    await settle();

    // One chunk is out (the epoch and 9 items), the next waits
    expect(peer.receivedOps('update')).toHaveLength(9);
    expect(waits).toBe(1);

    for (let round = 0; round < 5; round++) {
      release();
      await settle();
    }
    expect(peer.receivedOps('update')).toHaveLength(50);
  });

  test('when an item is updated while a query is in progress, the latest state prevails', async () => {
    const { createPeer, store, server } = setup();
    const peer = createPeer();

    // The store answers slowly and the item changes in the meantime
    const list = store.list.bind(store);
    vi.spyOn(store, 'list').mockImplementation((async (...args: Parameters<typeof list>) => {
      const result = list(...args);
      await settle(3);
      return result;
    }) as any);

    using _ = peer.client.getQuery({}).subscribe(() => undefined);
    await settle(1);
    await server.put(createEmail(1, { subject: 'Updated Subject' }));
    await settle();

    expect(peer.receivedOps('update').map((x: any) => [x[1].subject, x[2]])).toEqual([
      ['Updated Subject', 4],
      ['Hello 1', 1],
      ['Hello 2', 2],
      ['Hello 3', 3],
    ]);
    expect(peer.client.getItem('1')?.subject).toBe('Updated Subject');
    expect(peer.client.getQuery({}).get().status).toBe('synced');
  });

  test('when an item is deleted while a query is in progress, it does not come back', async () => {
    const { createPeer, store, server } = setup();
    const peer = createPeer();

    const list = store.list.bind(store);
    vi.spyOn(store, 'list').mockImplementation((async (...args: Parameters<typeof list>) => {
      const result = list(...args);
      await settle(3);
      return result;
    }) as any);

    using _ = peer.client.getQuery({}).subscribe(() => undefined);
    await settle(1);
    await server.delete('1');
    await settle();

    expect(peer.receivedOps('update', 'remove').map((x) => x[0])).toEqual([
      'remove',
      'update',
      'update',
      'update',
    ]);
    expect(sortById(peer.client.items).map((x) => x.id)).toEqual(['2', '3']);
    expect(peer.client.getQuery({}).get().status).toBe('synced');
  });

  test('unsubscribing stops the query on the server but keeps the items', async () => {
    const { createPeer, server } = setup();
    const peer = createPeer();
    const query = peer.client.getQuery({});

    const cancel = query.subscribe(() => undefined);
    await settle();
    cancel();
    await settle();
    peer.clear();

    await server.put(createEmail(4));
    await settle();

    expect(peer.receivedOps()).toEqual([]);
    expect(query.get()).toMatchObject({ status: 'local', isSyncing: false });
    expect(query.get().items).toHaveLength(3);
  });

  test('resubscribing catches up from the last known position', async () => {
    const { createPeer, server } = setup();
    const peer = createPeer();

    await peer.client.get({});
    await settle();
    await server.put(createEmail(4));
    await server.delete('1');
    await settle();
    peer.clear();

    expect(sortById(await peer.client.get({})).map((x) => x.id)).toEqual(['2', '3', '4']);
    expect(peer.receivedOps('update', 'remove')).toEqual([
      ['update', createEmail(4), 4],
      ['remove', '1', 5],
    ]);
  });

  test('resubscribing quickly does not get confused by answers to the previous subscription', async () => {
    const { createPeer } = setup();
    const peer = createPeer();
    const query = peer.client.getQuery({});

    query.subscribe(() => undefined)();
    using _ = query.subscribe(() => undefined);
    await settle();

    expect(peer.sentOps('enable', 'disable').map((x) => x[0])).toEqual([
      'enable',
      'disable',
      'enable',
    ]);
    expect(query.get()).toMatchObject({ status: 'synced', isSyncing: false });
    expect(query.get().items).toHaveLength(3);
  });
});

describe('validation', () => {
  test('invalid queries are rejected by the server', async () => {
    const { createPeer } = setup();
    const peer = createPeer();
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const query = peer.client.getQuery({ userId: { $regex: '.*' } as any });

    using _ = query.subscribe(() => undefined);
    await settle();

    expect(query.get()).toMatchObject({
      status: 'pending',
      isSyncing: false,
      error: expect.stringContaining('Invalid query'),
    });
    expect(error).toHaveBeenCalled();
    error.mockRestore();
  });

  test('queries and items survive a transport that only supports JSON', async () => {
    const { createPeer } = setup({ connection: { serialize: true } });
    const peer = createPeer();

    const emails = await peer.client.get({ modifiedOn: { $gte: new Date('2026-01-02') } });

    expect(emails).toEqual([exampleEmails[1], exampleEmails[2]]);
    expect(emails[0]?.modifiedOn).toBeInstanceOf(Date);
  });

  test('invalid items from the server are ignored', async () => {
    const { createPeer, store } = setup();
    const peer = createPeer();
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    store.tamper({ id: '4', subject: 42 } as any);

    using _ = peer.client.getQuery({}).subscribe(() => undefined);
    await settle();

    expect(peer.client.items).toHaveLength(3);
    expect(error).toHaveBeenCalled();
    error.mockRestore();
  });
});

describe('updates are forwarded', () => {
  test('updated item is sent to active client if it matches the query', async () => {
    const { createPeer, server } = setup();
    const peer = createPeer();
    const query = peer.client.getQuery({ userId: '1' });

    using _ = query.subscribe(() => undefined);
    await settle();
    peer.clear();

    const updated = createEmail(1, { subject: 'Updated' });
    await server.put(updated);
    await settle();

    expect(peer.receivedOps()).toEqual([
      [
        'patch',
        '1',
        [
          ['subject', 'Updated'],
          ['body', 'Body 1'],
        ],
        4,
        1,
      ],
      ['seq', 4],
    ]);
    expect(query.get().items).toContainEqual(updated);
    expect(query.cursor?.[1]).toBe(4);
  });

  test('new item is sent to client', async () => {
    const { createPeer, server } = setup();
    const peer = createPeer();
    const query = peer.client.getQuery({ userId: '1' });

    using _ = query.subscribe(() => undefined);
    await settle();

    await server.put(createEmail(4));
    await settle();

    expect(sortById(query.get().items).map((x) => x.id)).toEqual(['1', '3', '4']);
  });

  test('deleted item is removed from client', async () => {
    const { createPeer, server } = setup();
    const peer = createPeer();
    const query = peer.client.getQuery({ userId: '1' });

    using _ = query.subscribe(() => undefined);
    await settle();
    peer.clear();

    await server.delete('1');
    await settle();

    expect(peer.receivedOps()).toEqual([
      ['remove', '1', 4],
      ['seq', 4],
    ]);
    expect(query.get().items).toEqual([exampleEmails[2]]);
    expect(peer.client.getItem('1')).toBe(undefined);
  });

  test('updated item is not sent to client if it does not match the query', async () => {
    const { createPeer, server } = setup();
    const peer = createPeer();

    using _ = peer.client.getQuery({ userId: '1' }).subscribe(() => undefined);
    await settle();
    peer.clear();

    await server.put(createEmail(2, { userId: '2', subject: 'Updated' }));
    await server.delete('2');
    await settle();

    expect(peer.receivedOps()).toEqual([]);
  });

  test('updated item is not sent to inactive client', async () => {
    const { createPeer, server } = setup();
    const peer = createPeer();

    await peer.client.get({});
    await settle();
    peer.clear();

    await server.put(createEmail(1, { subject: 'Updated' }));
    await settle();

    expect(peer.receivedOps()).toEqual([]);
  });

  test('updated item is sent to client only once if it matches multiple queries', async () => {
    const { createPeer, server } = setup();
    const peer = createPeer();

    using _1 = peer.client.getQuery({ userId: '1' }).subscribe(() => undefined);
    using _2 = peer.client.getQuery({ id: '1' }).subscribe(() => undefined);
    using _3 = peer.client.getQuery({}).subscribe(() => undefined);
    await settle();
    peer.clear();

    await server.put(createEmail(1, { subject: 'Updated' }));
    await settle();

    expect(peer.receivedOps('update', 'patch')).toHaveLength(1);
  });

  test('item that does not match the query anymore is removed from client', async () => {
    const { createPeer, server } = setup();
    const peer = createPeer();
    const query = peer.client.getQuery({ userId: '1' });

    using _ = query.subscribe(() => undefined);
    await settle();
    peer.clear();

    await server.put(createEmail(1, { userId: '2' }));
    await settle();

    expect(peer.receivedOps()).toEqual([
      ['remove', '1', 4],
      ['seq', 4],
    ]);
    expect(query.get().items).toEqual([exampleEmails[2]]);
  });

  test('item that moves from one query to another stays on the client', async () => {
    const { createPeer, server } = setup();
    const peer = createPeer();
    const query1 = peer.client.getQuery({ userId: '1' });
    const query2 = peer.client.getQuery({ userId: '2' });

    using _1 = query1.subscribe(() => undefined);
    using _2 = query2.subscribe(() => undefined);
    await settle();

    await server.put(createEmail(1, { userId: '2' }));
    await settle();

    expect(query1.get().items.map((x) => x.id)).toEqual(['3']);
    expect(sortById(query2.get().items).map((x) => x.id)).toEqual(['1', '2']);
  });

  test('item that starts matching the query is sent to client', async () => {
    const { createPeer, server } = setup();
    const peer = createPeer();
    const query = peer.client.getQuery({ userId: '1' });

    using _ = query.subscribe(() => undefined);
    await settle();

    await server.put(createEmail(2, { userId: '1' }));
    await settle();

    expect(sortById(query.get().items).map((x) => x.id)).toEqual(['1', '2', '3']);
  });

  test('clients that are not affected are told the new position eventually', async () => {
    vi.useFakeTimers();

    try {
      const { createPeer, server } = setup({ server: { watermarkInterval: 1000 } });
      const peer = createPeer();
      const query = peer.client.getQuery({ userId: '1' });

      using _ = query.subscribe(() => undefined);
      await vi.advanceTimersByTimeAsync(10);
      peer.clear();

      await server.put(createEmail(2, { userId: '2', subject: 'a' }));
      await server.put(createEmail(2, { userId: '2', subject: 'b' }));
      await vi.advanceTimersByTimeAsync(10);
      expect(peer.receivedOps()).toEqual([]);
      expect(query.cursor?.[1]).toBe(3);

      await vi.advanceTimersByTimeAsync(1000);
      expect(peer.receivedOps()).toEqual([['seq', 5]]);
      expect(query.cursor?.[1]).toBe(5);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('authorization', () => {
  function setupPrivate() {
    const store = new InMemoryStore({
      collection: privateEmailCollection,
      initialData: exampleEmails,
    });
    const server = new ServerCollection({ collection: privateEmailCollection, store });

    function createPeer(user: User) {
      const link = new DirectConnection<User>({
        user,
        accept: (connection) => server.connect(connection),
      });
      const client = createClientCollection({
        collection: privateEmailCollection,
        connection: link.client,
      });
      return { link, client, received: vi.spyOn(link.client, 'receive') };
    }

    return { store, server, createPeer };
  }

  test('users only get what they are allowed to see', async () => {
    const { createPeer } = setupPrivate();

    expect(await createPeer(alice).client.get({})).toEqual([exampleEmails[0], exampleEmails[2]]);
    expect(await createPeer(bob).client.get({})).toEqual([exampleEmails[1]]);
    expect(await createPeer(admin).client.get({})).toEqual(exampleEmails);
  });

  test('users can not override the restriction', async () => {
    const { createPeer } = setupPrivate();

    expect(await createPeer(alice).client.get({ userId: '2' })).toEqual([]);
    expect(await createPeer(alice).client.get({ id: '2' })).toEqual([]);
  });

  test('the restriction applies to every kind of query', async () => {
    const { createPeer } = setupPrivate();
    const { client } = createPeer(alice);

    expect(await client.get({ $or: [{ userId: '2' }, { id: '3' }] })).toEqual([exampleEmails[2]]);
    expect(await client.get({ userId: { $ne: '1' } })).toEqual([]);
    expect(await client.get({ $nor: [{ userId: '1' }] })).toEqual([]);
    expect(await client.get({ userId: { $in: ['1', '2'] } })).toHaveLength(2);
  });

  test('reading can be denied per user', async () => {
    const collection = createCollection({
      domain: 'email',
      schema: Email,
      id: 'id',
      authorizeRead: (user: User) => user.name === 'Alice',
    });
    const server = new ServerCollection({
      collection,
      store: new InMemoryStore({ collection, initialData: exampleEmails }),
    });
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const connect = (user: User) =>
      createClientCollection({
        collection,
        connection: new DirectConnection<User>({
          user,
          accept: (connection) => server.connect(connection),
        }).client,
      });

    expect(await connect(alice).get({})).toEqual(exampleEmails);

    const query = connect(bob).getQuery({});
    using _ = query.subscribe(() => undefined);
    await settle();

    expect(query.get()).toMatchObject({ status: 'pending', items: [], error: 'Forbidden' });
    error.mockRestore();
  });

  test("authorizeRead: 'disallow-all' denies everything, 'allow-all' nothing", async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const connect = (authorizeRead: 'allow-all' | 'disallow-all') => {
      const collection = createCollection({
        domain: 'email',
        schema: Email,
        id: 'id',
        authorizeRead,
      });
      const server = new ServerCollection({
        collection,
        store: new InMemoryStore({ collection, initialData: exampleEmails }),
      });

      return createClientCollection({
        collection,
        connection: new DirectConnection({ accept: (connection) => server.connect(connection) })
          .client,
      });
    };

    expect(await connect('allow-all').get({})).toEqual(exampleEmails);

    const query = connect('disallow-all').getQuery({});
    using _ = query.subscribe(() => undefined);
    await settle();

    expect(query.get()).toMatchObject({ status: 'pending', items: [], error: 'Forbidden' });
    error.mockRestore();
  });

  test('changes are only forwarded to users who are allowed to see them', async () => {
    const { createPeer, server } = setupPrivate();
    const a = createPeer(alice);
    const b = createPeer(bob);

    using _a = a.client.getQuery({}).subscribe(() => undefined);
    using _b = b.client.getQuery({}).subscribe(() => undefined);
    await settle();
    a.received.mockClear();
    b.received.mockClear();

    await server.put(createEmail(4, { userId: '2' }));
    await settle();

    expect(a.received).not.toHaveBeenCalled();
    expect(b.client.items.map((x) => x.id)).toEqual(['2', '4']);
  });

  test('when an item is handed over to another user, the previous user loses it', async () => {
    const { createPeer, server } = setupPrivate();
    const a = createPeer(alice);
    const b = createPeer(bob);

    using _a = a.client.getQuery({}).subscribe(() => undefined);
    using _b = b.client.getQuery({}).subscribe(() => undefined);
    await settle();

    await server.put(createEmail(1, { userId: '2' }));
    await settle();

    expect(a.client.items.map((x) => x.id)).toEqual(['3']);
    expect(sortById(b.client.items).map((x) => x.id)).toEqual(['1', '2']);
  });

  test('users with the same query but different permissions do not share match results', async () => {
    const { createPeer, server } = setupPrivate();
    const a = createPeer(alice);
    const b = createPeer(bob);
    const c = createPeer(admin);

    using _a = a.client.getQuery({}).subscribe(() => undefined);
    using _b = b.client.getQuery({}).subscribe(() => undefined);
    using _c = c.client.getQuery({}).subscribe(() => undefined);
    await settle();

    await server.put(createEmail(5, { userId: '1' }));
    await server.put(createEmail(6, { userId: '2' }));
    await settle();

    expect(sortById(a.client.items).map((x) => x.id)).toEqual(['1', '3', '5']);
    expect(sortById(b.client.items).map((x) => x.id)).toEqual(['2', '6']);
    expect(sortById(c.client.items).map((x) => x.id)).toEqual(['1', '2', '3', '5', '6']);
  });
});

describe('many connections', () => {
  test('a query that many connections share is only evaluated once per change', async () => {
    const { createPeer, server, store } = setup();
    const peers = Array.from({ length: 50 }, () => createPeer());

    for (const [index, peer] of peers.entries()) {
      const query = peer.client.getQuery(index % 2 ? { userId: '1' } : { userId: '2' });
      query.subscribe(() => undefined);
    }
    await settle();

    // Count how often the field that the queries look at is read
    let evaluations = 0;
    const item = createEmail(9);
    Object.defineProperty(item, 'userId', {
      enumerable: true,
      get() {
        evaluations++;
        return '1';
      },
    });

    for (const peer of peers) {
      peer.clear();
    }
    // Straight to the store and on to the clients: `server.put` would validate the item, which copies it
    (server as any).publish(store.put(item));

    // 2 distinct queries - not 50 subscriptions. And the item is encoded once for all of them, which reads the field twice.
    // The changelog estimates its size once. (Checked before the clients receive the item and look at it themselves.)
    expect(evaluations).toBe(5);
    await settle();
    expect(peers.filter((peer) => peer.receivedOps('update').length === 1)).toHaveLength(25);
    expect(peers.filter((peer) => peer.receivedOps().length === 0)).toHaveLength(25);
  });

  test('subscriptions are cleaned up when queries or connections end', async () => {
    const { createPeer, server } = setup();
    const subscriptions = (server as any).subscriptions as Map<string, unknown>;
    const a = createPeer();
    const b = createPeer();

    const cancelA = a.client.getQuery({ userId: '1' }).subscribe(() => undefined);
    const cancelA2 = a.client.getQuery({}).subscribe(() => undefined);
    b.client.getQuery({ userId: '1' }).subscribe(() => undefined);
    await settle();
    expect(subscriptions.size).toBe(2);

    cancelA();
    await settle();
    expect(subscriptions.size).toBe(2);

    cancelA2();
    await settle();
    expect(subscriptions.size).toBe(1);

    b.link.disconnect();
    expect(subscriptions.size).toBe(0);
  });
});

describe('changing rights', () => {
  function setupPrivate() {
    const store = new InMemoryStore({
      collection: privateEmailCollection,
      initialData: exampleEmails,
    });
    const server = new ServerCollection({ collection: privateEmailCollection, store });
    const link = new DirectConnection<User>({
      user: alice,
      accept: (connection) => server.connect(connection),
    });
    const client = createClientCollection({
      collection: privateEmailCollection,
      connection: link.client,
    });
    const query = client.getQuery({});
    const received = vi.spyOn(link.client, 'receive');

    return { store, server, link, client, query, received };
  }

  const ids = (items: Iterable<{ id: string }>) => sortById(items).map((x) => x.id);

  test('when the user of a connection changes, the client gets what it may see now and loses the rest', async () => {
    const { link, query } = setupPrivate();
    using _ = query.subscribe(() => undefined);
    await settle();
    expect(ids(query.get().items)).toEqual(['1', '3']);

    link.server.setUser(bob);
    await settle();
    expect(ids(query.get().items)).toEqual(['2']);
    expect(query.get().status).toBe('synced');

    link.server.setUser(admin);
    await settle();
    expect(ids(query.get().items)).toEqual(['1', '2', '3']);
  });

  test('new rights apply to live changes immediately, whatever the client does', async () => {
    const { link, server, query, received } = setupPrivate();
    using _ = query.subscribe(() => undefined);
    await settle();

    // A client that ignores the request to revalidate
    const send = link.client.send.bind(link.client);
    link.client.send = () => undefined;
    received.mockClear();

    link.server.setUser(bob);
    await server.put(createEmail(1, { subject: 'Not for Bob' }));
    await server.put(createEmail(2, { userId: '2', subject: 'For Bob' }));
    await settle();

    const messages = received.mock.calls.flatMap(([, batch]) => decodeMessages(batch));
    expect(messages).toEqual([
      ['resync', expect.any(String)],
      ['update', createEmail(2, { userId: '2', subject: 'For Bob' }), 5],
      ['seq', 5],
    ]);
    link.client.send = send;
  });

  test('a user change that does not change the rules sends nothing', async () => {
    const { link, server, query, received } = setupPrivate();
    using _ = query.subscribe(() => undefined);
    await settle();
    received.mockClear();

    link.server.setUser({ ...alice, name: 'Alice, renamed' });
    link.server.setUser({ ...alice });
    await settle();
    expect(received).not.toHaveBeenCalled();

    // The subscription is still alive
    await server.put(createEmail(1, { subject: 'Updated' }));
    await settle();
    expect(query.get().items.find((x) => x.id === '1')?.subject).toBe('Updated');
    expect(query.get().status).toBe('synced');
  });

  test('only queries whose rules have changed are revalidated', async () => {
    // Two collections on one connection: Reading emails depends on being an admin, reading notes on the team.
    type Member = User & { team: string };
    const Note = z.object({ id: z.string(), team: z.string() });
    const notes = createCollection({
      domain: 'notes',
      schema: Note,
      id: 'id',
      authorizeRead: (user: Member) => ({ team: user.team }),
    });
    const emails = createCollection({
      domain: 'email',
      schema: Email,
      id: 'id',
      authorizeRead: (user: Member) => (user.isAdmin ? true : { userId: user.id }),
    });
    const hub = new ServerCollectionHub({
      collections: [
        new ServerCollection({
          collection: emails,
          store: new InMemoryStore({ collection: emails, initialData: exampleEmails }),
        }),
        new ServerCollection({
          collection: notes,
          store: new InMemoryStore({
            collection: notes,
            initialData: [
              { id: 'a', team: 'red' },
              { id: 'b', team: 'blue' },
            ],
          }),
        }),
      ],
    });
    const link = new DirectConnection<Member>({
      user: { ...alice, team: 'red' },
      accept: (connection) => hub.connect(connection),
    });
    const emailClient = createClientCollection({ collection: emails, connection: link.client });
    const noteClient = createClientCollection({ collection: notes, connection: link.client });
    const mine = emailClient.getQuery({});
    const first = emailClient.getQuery({ id: '1' });
    const teamNotes = noteClient.getQuery({});
    using _1 = mine.subscribe(() => undefined);
    using _2 = first.subscribe(() => undefined);
    using _3 = teamNotes.subscribe(() => undefined);
    await settle();

    const received = vi.spyOn(link.client, 'receive');
    const sent = vi.spyOn(link.client, 'send');

    // Becoming an admin changes what can be read of emails, but not of notes
    link.server.setUser({ ...alice, team: 'red', isAdmin: true });
    await settle();

    expect(mine.get().items).toHaveLength(3);
    expect(received.mock.calls.filter(([domain]) => domain === 'notes')).toEqual([]);
    expect(sent.mock.calls.filter(([domain]) => domain === 'notes')).toEqual([]);
    expect(
      received.mock.calls
        .filter(([domain]) => domain === 'email')
        .flatMap(([, batch]) => batch)
        .filter((message) => message[0] === 'resync'),
    ).toHaveLength(2);

    // Changing the team is the other way around
    received.mockClear();
    sent.mockClear();
    link.server.setUser({ ...alice, team: 'blue', isAdmin: true });
    await settle();

    expect(teamNotes.get().items).toEqual([{ id: 'b', team: 'blue' }]);
    expect(received.mock.calls.filter(([domain]) => domain === 'email')).toEqual([]);
    expect(sent.mock.calls.filter(([domain]) => domain === 'email')).toEqual([]);
  });

  test('a user who loses all rights is told so', async () => {
    const collection = createCollection({
      domain: 'email',
      schema: Email,
      id: 'id',
      authorizeRead: (user: User) => !!user.isAdmin,
    });
    const server = new ServerCollection({
      collection,
      store: new InMemoryStore({ collection, initialData: exampleEmails }),
    });
    const link = new DirectConnection<User>({
      user: admin,
      accept: (connection) => server.connect(connection),
    });
    const client = createClientCollection({ collection, connection: link.client });
    const query = client.getQuery({});
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    using _ = query.subscribe(() => undefined);
    await settle();
    expect(query.get().items).toHaveLength(3);

    link.server.setUser(alice);
    await settle();

    expect(query.get().error).toBe('Forbidden');
    error.mockRestore();
  });

  test('a connection can be closed from the outside', async () => {
    const { link, server, query, received } = setupPrivate();
    using _ = query.subscribe(() => undefined);
    await settle();
    received.mockClear();

    link.server.close();
    await server.put(createEmail(1, { subject: 'Updated' }));
    await settle();

    expect(link.server.isClosed).toBe(true);
    expect(received).not.toHaveBeenCalled();
  });
});

describe('hub', () => {
  test('multiple collections share a connection', async () => {
    const emailServer = new ServerCollection({
      collection: emailCollection,
      store: new InMemoryStore({ collection: emailCollection, initialData: exampleEmails }),
    });
    const userServer = new ServerCollection({
      collection: userCollection,
      store: new InMemoryStore({ collection: userCollection, initialData: exampleUsers }),
    });
    const hub = new ServerCollectionHub({ collections: [emailServer, userServer] });

    const link = new DirectConnection<User>({
      user: alice,
      accept: (connection) => hub.connect(connection),
    });
    const emailClient = createClientCollection({
      collection: emailCollection,
      connection: link.client,
    });
    const userClient = createClientCollection({
      collection: userCollection,
      connection: link.client,
    });

    expect(await emailClient.get({})).toEqual(exampleEmails);
    expect(await userClient.get({ name: 'Bob' })).toEqual([bob]);
    expect(emailClient.items).toHaveLength(3);
    expect(userClient.items).toHaveLength(1);
  });

  test('a connection can only be connected once', () => {
    const { server } = setup();
    const link = new DirectConnection<User>();
    server.connect(link.server);

    expect(() => server.connect(link.server)).toThrow('Connection already exists');
  });

  test('disconnecting a connection stops all its queries', async () => {
    const { server } = setup();
    const link = new DirectConnection<User>();
    const cancel = server.connect(link.server);
    const client = createClientCollection({ collection: emailCollection, connection: link.client });
    const received = vi.spyOn(link.client, 'receive');

    using _ = client.getQuery({}).subscribe(() => undefined);
    await settle();
    received.mockClear();
    cancel();

    await server.put(createEmail(4));
    await settle();

    expect(received).not.toHaveBeenCalled();
  });
});
