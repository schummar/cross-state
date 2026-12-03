import { createEmail, emailCollection, exampleEmails, settle, setup, sortById } from './fixtures';
import { InMemoryStore } from '@collection/inMemoryStore';
import { ServerCollection } from '@collection/server';
import { describe, expect, test, vi } from 'vite-plus/test';

const ids = (items: Iterable<{ id: string }>) => sortById(items).map((x) => x.id);

describe('short gaps are caught up from the changelog', () => {
  test('client receives changed, new and deleted items after reconnection', async () => {
    const { createPeer, server } = setup();
    const peer = createPeer();
    const query = peer.client.getQuery({});
    using _ = query.subscribe(() => undefined);
    await settle();

    peer.link.disconnect();
    expect(query.get()).toMatchObject({ status: 'local', isSyncing: false });

    await server.put(createEmail(1, { subject: 'Updated' }));
    await server.put(createEmail(4));
    await server.delete('2');
    await settle();
    expect(ids(query.get().items)).toEqual(['1', '2', '3']);
    peer.clear();

    peer.link.connect();
    await settle();

    expect(peer.sentOps()).toEqual([
      ['enable', expect.any(String), {}, [expect.any(String), 3], false],
    ]);
    expect(peer.receivedOps()).toEqual([
      ['update', createEmail(1, { subject: 'Updated' }), 4],
      ['update', createEmail(4), 5],
      ['remove', '2', 6],
      ['init', expect.any(String), [expect.any(String), 6], null],
    ]);
    expect(query.get()).toMatchObject({ status: 'synced', isSyncing: false });
    expect(ids(query.get().items)).toEqual(['1', '3', '4']);
    expect(peer.client.getItem('1')?.subject).toBe('Updated');
  });

  test('nothing is sent if nothing has changed', async () => {
    const { createPeer } = setup();
    const peer = createPeer();
    using _ = peer.client.getQuery({}).subscribe(() => undefined);
    await settle();
    peer.link.disconnect();
    peer.clear();

    peer.link.connect();
    await settle();

    expect(peer.receivedOps()).toEqual([
      ['init', expect.any(String), [expect.any(String), 3], null],
    ]);
  });

  test('only the latest state of an item is sent', async () => {
    const { createPeer, server } = setup();
    const peer = createPeer();
    using _ = peer.client.getQuery({}).subscribe(() => undefined);
    await settle();
    peer.link.disconnect();

    await server.put(createEmail(1, { subject: 'a' }));
    await server.put(createEmail(1, { subject: 'b' }));
    await server.put(createEmail(1, { subject: 'c' }));
    peer.clear();
    peer.link.connect();
    await settle();

    expect(peer.receivedOps('update')).toEqual([['update', createEmail(1, { subject: 'c' }), 6]]);
  });

  test('items that were created and deleted in the meantime are not sent as items', async () => {
    const { createPeer, server } = setup();
    const peer = createPeer();
    using _ = peer.client.getQuery({}).subscribe(() => undefined);
    await settle();
    peer.link.disconnect();

    await server.put(createEmail(4));
    await server.delete('4');
    peer.clear();
    peer.link.connect();
    await settle();

    expect(peer.receivedOps('update')).toEqual([]);
    expect(ids(peer.client.items)).toEqual(['1', '2', '3']);
  });

  test('client receives a remove when an item is changed so that it no longer matches the query', async () => {
    const { createPeer, server } = setup();
    const peer = createPeer();
    const query = peer.client.getQuery({ userId: '1' });
    using _ = query.subscribe(() => undefined);
    await settle();
    peer.link.disconnect();

    await server.put(createEmail(1, { userId: '2' }));
    peer.clear();
    peer.link.connect();
    await settle();

    expect(peer.receivedOps('update', 'remove')).toEqual([['remove', '1', 4]]);
    expect(ids(query.get().items)).toEqual(['3']);
  });

  test('changes that do not concern the query are not sent', async () => {
    const { createPeer, server } = setup();
    const peer = createPeer();
    using _ = peer.client.getQuery({ userId: '1' }).subscribe(() => undefined);
    await settle();
    peer.link.disconnect();

    await server.put(createEmail(2, { userId: '2', subject: 'Updated' }));
    await server.put(createEmail(5, { userId: '2' }));
    await server.delete('2');
    peer.clear();
    peer.link.connect();
    await settle();

    expect(peer.receivedOps('update', 'remove')).toEqual([]);
  });

  test('an item that left the query while the client was away is removed, although the server has forgotten the query', async () => {
    const { createPeer, server } = setup();
    const peer = createPeer();
    using _ = peer.client.getQuery({ subject: 'Hello 1' }).subscribe(() => undefined);
    await settle();
    expect(ids(peer.client.items)).toEqual(['1']);
    peer.link.disconnect();

    // The server forgets the query while the client is away. The change happens without anybody looking at the subject.
    await settle();
    await server.put(createEmail(1, { subject: 'Changed' }));
    await server.put(createEmail(2, { subject: 'Changed' }));
    peer.clear();
    peer.link.connect();
    await settle();

    expect(peer.receivedOps('update', 'remove').map((message) => message.slice(0, 2))).toEqual(
      expect.arrayContaining([['remove', '1']]),
    );
    expect(peer.client.items).toEqual([]);
  });

  test('if the log does not know whether items matched before, the client is not told about items it never had', async () => {
    const { createPeer, server } = setup();
    const peer = createPeer();
    using _ = peer.client.getQuery({ subject: 'Hello 1' }).subscribe(() => undefined);
    await settle();
    peer.link.disconnect();
    await settle();

    // As if another node, which has never seen a filter on the subject, had recorded the changes
    (server as any).knownFields.clear();
    await server.put(createEmail(2, { subject: 'Changed' }));
    await server.put(createEmail(1, { subject: 'Changed' }));
    peer.clear();
    peer.link.connect();
    await settle();

    expect(peer.receivedOps('remove').map((message) => message[1])).not.toContain('2');
    expect(peer.client.items).toEqual([]);
  });

  test('an item that moved from one query to another is not lost', async () => {
    const { createPeer, server } = setup();
    const peer = createPeer();
    const query1 = peer.client.getQuery({ userId: '1' });
    const query2 = peer.client.getQuery({ userId: '2' });
    using _1 = query1.subscribe(() => undefined);
    using _2 = query2.subscribe(() => undefined);
    await settle();
    peer.link.disconnect();

    await server.put(createEmail(1, { userId: '2' }));
    peer.link.connect();
    await settle();

    expect(ids(query1.get().items)).toEqual(['3']);
    expect(ids(query2.get().items)).toEqual(['1', '2']);
  });

  test('works for many reconnects in a row', async () => {
    const { createPeer, server } = setup();
    const peer = createPeer();
    const query = peer.client.getQuery({});
    using _ = query.subscribe(() => undefined);
    await settle();

    for (let round = 0; round < 10; round++) {
      peer.link.disconnect();
      await server.put(createEmail(100 + round));
      await server.delete(String(99 + round));
      peer.link.connect();
      await settle();
    }

    expect(ids(query.get().items)).toEqual(['1', '2', '3', '109']);
    expect(peer.sentOps('reconcile')).toEqual([]);
  });
});

describe('long gaps are caught up by version and revalidated by digest', () => {
  test('client receives changed items and detects that nothing was removed', async () => {
    const { createPeer, server } = setup({ server: { changelogSize: 0 } });
    const peer = createPeer();
    const query = peer.client.getQuery({});
    using _ = query.subscribe(() => undefined);
    await settle();
    peer.link.disconnect();

    await server.put(createEmail(1, { subject: 'Updated' }));
    await server.put(createEmail(4));
    peer.clear();
    peer.link.connect();
    await settle();

    expect(peer.receivedOps()).toEqual([
      ['update', createEmail(1, { subject: 'Updated' }), 4],
      ['update', createEmail(4), 5],
      ['init', expect.any(String), [expect.any(String), 5], ['version', 4, expect.any(String)]],
    ]);
    expect(peer.sentOps('reconcile', 'pull')).toEqual([]);
    expect(query.get().status).toBe('synced');
    expect(ids(query.get().items)).toEqual(['1', '2', '3', '4']);
  });

  test('client detects deleted items even though the server does not remember them', async () => {
    const { createPeer, server } = setup({ server: { changelogSize: 0 } });
    const peer = createPeer();
    const query = peer.client.getQuery({});
    using _ = query.subscribe(() => undefined);
    await settle();
    peer.link.disconnect();

    await server.delete('2');
    peer.clear();
    peer.link.connect();
    await settle();

    expect(peer.sentOps('reconcile')).toHaveLength(1);
    expect(peer.receivedOps('diff')).toEqual([
      [
        'diff',
        expect.any(String),
        1,
        [
          [
            0,
            [
              ['1', 1],
              ['3', 3],
            ],
          ],
        ],
        [expect.any(String), 4],
      ],
    ]);
    expect(peer.sentOps('pull')).toEqual([]);
    expect(query.get().status).toBe('synced');
    expect(ids(query.get().items)).toEqual(['1', '3']);
    expect(query.cursor?.[1]).toBe(4);
  });

  test('client detects items that no longer match the query', async () => {
    const { createPeer, server } = setup({ server: { changelogSize: 0 } });
    const peer = createPeer();
    const query = peer.client.getQuery({ userId: '1' });
    using _ = query.subscribe(() => undefined);
    await settle();
    peer.link.disconnect();

    await server.put(createEmail(1, { userId: '2' }));
    peer.link.connect();
    await settle();

    expect(query.get().status).toBe('synced');
    expect(ids(query.get().items)).toEqual(['3']);
    expect(peer.client.getItem('1')).toBe(undefined);
  });

  test('an item that left one query but is still part of another one is kept up to date', async () => {
    const { createPeer, server } = setup({ server: { changelogSize: 0 } });
    const peer = createPeer();
    const query1 = peer.client.getQuery({ userId: '1' });
    const query2 = peer.client.getQuery({ userId: '2' });
    using _1 = query1.subscribe(() => undefined);
    using _2 = query2.subscribe(() => undefined);
    await settle();
    peer.link.disconnect();

    await server.put(createEmail(1, { userId: '2' }));
    peer.link.connect();
    await settle();

    expect(query1.get().status).toBe('synced');
    expect(query2.get().status).toBe('synced');
    expect(ids(query1.get().items)).toEqual(['3']);
    expect(ids(query2.get().items)).toEqual(['1', '2']);
  });

  test('only differing buckets are transferred for large collections', async () => {
    const initialData = Array.from({ length: 5000 }, (_, index) => createEmail(index));
    const { createPeer, server } = setup({ initialData, server: { changelogSize: 0 } });
    const peer = createPeer();
    const query = peer.client.getQuery({});
    using _ = query.subscribe(() => undefined);
    await settle();
    peer.link.disconnect();

    await server.delete('1234');
    await server.delete('4321');
    await server.put(createEmail(77, { subject: 'Updated' }));
    peer.clear();
    peer.link.connect();
    await settle();

    const [reconcile] = peer.sentOps('reconcile') as any[];
    const [diff] = peer.receivedOps('diff') as any[];

    expect(reconcile[2]).toHaveLength(1024);
    expect(diff[3]).toHaveLength(2);
    expect(diff[3].flatMap((bucket: any) => bucket[1]).length).toBeLessThan(40);
    expect(peer.receivedOps('update')).toHaveLength(1);
    expect(query.get().items).toHaveLength(4998);
    expect(query.get().status).toBe('synced');
    expect(peer.client.getItem('1234')).toBe(undefined);
    expect(peer.client.getItem('77')?.subject).toBe('Updated');
  });

  test('the changelog is not used when the client is too far behind', async () => {
    const { createPeer, server } = setup({ server: { changelogSize: 2 } });
    const peer = createPeer();
    const query = peer.client.getQuery({});
    using _ = query.subscribe(() => undefined);
    await settle();
    peer.link.disconnect();

    for (let index = 0; index < 10; index++) {
      await server.put(createEmail(10 + index));
    }
    await server.delete('1');
    peer.link.connect();
    await settle();

    expect(peer.sentOps('reconcile')).toHaveLength(1);
    expect(ids(query.get().items)).toEqual([
      '2',
      '3',
      ...Array.from({ length: 10 }, (_, index) => String(10 + index)),
    ]);
  });

  test('a restarted server with new data makes the client start over', async () => {
    const { createPeer } = setup();
    const peer = createPeer();
    const query = peer.client.getQuery({});
    using _ = query.subscribe(() => undefined);
    await settle();
    peer.link.disconnect();

    // Same ids and versions, but a different history
    const newServer = new ServerCollection({
      collection: emailCollection,
      store: new InMemoryStore({
        collection: emailCollection,
        initialData: [createEmail(1, { subject: 'Other' }), createEmail(5)],
      }),
    });
    peer.link.options.accept = (connection) => newServer.connect(connection);
    peer.clear();
    peer.link.connect();
    await settle();

    expect(peer.receivedOps('update')).toHaveLength(2);
    expect(query.get().status).toBe('synced');
    expect(ids(query.get().items)).toEqual(['1', '5']);
    expect(peer.client.getItem('1')?.subject).toBe('Other');
    expect(query.cursor).toEqual(newServer.cursor);
  });

  test('a restarted server with the same store continues where it left off', async () => {
    const { createPeer, store } = setup();
    const peer = createPeer();
    const query = peer.client.getQuery({});
    using _ = query.subscribe(() => undefined);
    await settle();
    peer.link.disconnect();

    store.put(createEmail(4));
    store.delete('1');
    const newServer = new ServerCollection({ collection: emailCollection, store });
    peer.link.options.accept = (connection) => newServer.connect(connection);
    peer.clear();
    peer.link.connect();
    await settle();

    expect(peer.receivedOps('update')).toEqual([['update', createEmail(4), 4]]);
    expect(peer.sentOps('reconcile')).toHaveLength(1);
    expect(ids(query.get().items)).toEqual(['2', '3', '4']);
  });
});

describe('fingerprints are kept up to date by the server', () => {
  test('after the first comparison, the store is not read again for that query', async () => {
    const { createPeer, server, store } = setup({ server: { changelogSize: 0 } });
    const peer = createPeer();
    const other = createPeer();
    const query = peer.client.getQuery({ userId: '1' });
    using _ = query.subscribe(() => undefined);
    // Somebody is always subscribed to the same query, so the server keeps its fingerprint
    using _other = other.client.getQuery({ userId: '1' }).subscribe(() => undefined);
    await settle();
    const list = vi.spyOn(store, 'list');
    const fullScans = () => list.mock.calls.filter(([, since]) => since === null).length;

    const reconnect = async (changes: () => Promise<unknown>) => {
      peer.link.disconnect();
      await changes();
      list.mockClear();
      peer.clear();
      peer.link.connect();
      await settle();

      const scans = fullScans();
      expect(query.get().status).toBe('synced');
      expect(ids(query.get().items)).toEqual(
        ids(store.list({ userId: '1' }, null).map((record) => record.item)),
      );
      return { scans, reconciled: peer.sentOps('reconcile').length };
    };

    // The fingerprint was worked out while the items were sent for the first time.
    // From then on, it follows the changes: new, changed, irrelevant ...
    expect(await reconnect(() => server.put(createEmail(10)))).toEqual({ scans: 0, reconciled: 0 });

    for (let round = 0; round < 3; round++) {
      expect(
        await reconnect(async () => {
          await server.put(createEmail(11 + round));
          await server.put(createEmail(1, { subject: `Round ${round}` }));
          await server.put(createEmail(20 + round, { userId: '2' }));
        }),
      ).toEqual({ scans: 0, reconciled: 0 });
    }

    // ... and removed ones. The client has to find out what is gone, which takes one read - but the fingerprint was right.
    expect(
      await reconnect(async () => {
        await server.delete('10');
        await server.put(createEmail(3, { userId: '2' }));
      }),
    ).toEqual({ scans: 1, reconciled: 1 });

    expect(await reconnect(() => server.put(createEmail(30)))).toEqual({ scans: 0, reconciled: 0 });
  });

  test('the client keeps its fingerprint up to date as well', async () => {
    const { createPeer, server } = setup({ server: { changelogSize: 0 } });
    const peer = createPeer();
    const query = peer.client.getQuery({});
    using _ = query.subscribe(() => undefined);
    await settle();

    // Count how often the client goes through its items
    const entries = vi.spyOn(peer.client as any, 'entries');

    for (let round = 0; round < 3; round++) {
      await server.put(createEmail(1, { subject: `Live ${round}` }));
      await server.delete(String(40 + round));
      await settle();
      peer.link.disconnect();
      await server.put(createEmail(40 + round + 1));
      await server.put(createEmail(2, { subject: `Offline ${round}` }));
      peer.link.connect();
      await settle();

      expect(query.get().status).toBe('synced');
    }

    // Three comparisons after long gaps - and the items were never walked through
    expect(peer.receivedOps('init').filter((message) => message[3] !== null)).toHaveLength(4);
    expect(entries).not.toHaveBeenCalled();
    expect(peer.sentOps('reconcile')).toEqual([]);
    expect(ids(query.get().items)).toEqual(['1', '2', '3', '43']);
  });

  test('an explicit revalidation still reads the store, so changes behind the back of the server are found', async () => {
    const { createPeer, server, store } = setup({ server: { changelogSize: 0 } });
    const peer = createPeer();
    const query = peer.client.getQuery({});
    using _ = query.subscribe(() => undefined);
    await settle();

    // Make the server keep a fingerprint
    peer.link.disconnect();
    await server.put(createEmail(4));
    peer.link.connect();
    await settle();
    peer.link.disconnect();
    await server.put(createEmail(5));
    peer.link.connect();
    await settle();

    store.tamper(null, '2');
    peer.client.resync();
    await settle();

    expect(ids(query.get().items)).toEqual(['1', '3', '4', '5']);
  });

  test('a fingerprint that turns out wrong is thrown away', async () => {
    const { createPeer, server, store } = setup({ server: { changelogSize: 0 } });
    const peer = createPeer();
    const query = peer.client.getQuery({});
    using _ = query.subscribe(() => undefined);
    await settle();
    peer.link.disconnect();
    await server.put(createEmail(4));
    peer.link.connect();
    await settle();

    // The server does not notice this, so its fingerprint is wrong from now on
    store.tamper(null, '2');
    peer.client.resync();
    await settle();
    expect(ids(query.get().items)).toEqual(['1', '3', '4']);

    // Later comparisons work again without extra rounds
    peer.clear();
    peer.link.disconnect();
    await server.put(createEmail(5));
    peer.link.connect();
    await settle();

    expect(ids(query.get().items)).toEqual(['1', '3', '4', '5']);
    expect(peer.sentOps('reconcile')).toEqual([]);
  });
});

describe('interrupted syncs', () => {
  test('a connection loss during the initial sync does not leave gaps', async () => {
    const initialData = Array.from({ length: 30 }, (_, index) => createEmail(index));
    const { createPeer, server } = setup({ initialData, server: { chunkSize: 10 } });
    const peer = createPeer();
    const query = peer.client.getQuery({});
    using _ = query.subscribe(() => undefined);

    // Only the first chunk gets through
    const send = peer.link.server.send.bind(peer.link.server);
    let chunks = 0;
    peer.link.server.send = (domain, messages) => {
      send(domain, messages);

      if (++chunks === 1) {
        setTimeout(() => peer.link.disconnect());
      }
    };
    await settle();

    expect(query.get()).toMatchObject({ status: 'pending', isSyncing: false });
    expect(query.get().items).toHaveLength(9);
    expect(query.cursor).toBe(null);

    await server.delete('3');
    await server.put(createEmail(25, { subject: 'Updated' }));
    peer.link.connect();
    await settle();

    expect(query.get().status).toBe('synced');
    expect(query.get().items).toHaveLength(29);
    expect(peer.client.getItem('3')).toBe(undefined);
    expect(peer.client.getItem('25')?.subject).toBe('Updated');
  });

  test('messages of a previous connection are ignored', async () => {
    const { createPeer } = setup({ connection: { delay: 5 } });
    const peer = createPeer();
    const query = peer.client.getQuery({});
    using _ = query.subscribe(() => undefined);
    await settle(1);

    peer.link.disconnect();
    peer.link.connect();
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(query.get().status).toBe('synced');
    expect(peer.receivedOps('init')).toHaveLength(1);
  });

  test('the client exposes the connection state as a store', async () => {
    const { createPeer } = setup();
    const peer = createPeer();
    const states: boolean[] = [];
    using _ = peer.client.isConnected.subscribe((isConnected) => states.push(isConnected));

    peer.link.disconnect();
    peer.link.connect();
    peer.link.disconnect();

    expect(states).toEqual([true, false, true, false]);
  });

  test('going offline while offline or online while online does nothing', async () => {
    const { createPeer } = setup();
    const peer = createPeer();
    using _ = peer.client.getQuery({}).subscribe(() => undefined);
    await settle();
    peer.clear();

    peer.link.connect();
    peer.link.disconnect();
    peer.link.disconnect();
    await settle();

    expect(peer.sentOps()).toEqual([]);
  });

  test('queries that are started while offline are synced when the connection comes back', async () => {
    const { createPeer } = setup();
    const peer = createPeer();
    peer.link.disconnect();

    const query = peer.client.getQuery({});
    using _ = query.subscribe(() => undefined);
    await settle();
    expect(query.get()).toMatchObject({ status: 'pending', isSyncing: false, items: [] });

    peer.link.connect();
    await settle();
    expect(query.get()).toMatchObject({ status: 'synced', items: exampleEmails });
  });

  test('get resolves with local items while offline', async () => {
    const { createPeer } = setup();
    const peer = createPeer();
    await peer.client.get({});
    peer.link.disconnect();

    expect(await peer.client.get({})).toEqual(exampleEmails);
  });
});

describe('changes behind the back of the server', () => {
  test('are not noticed in version mode if the version is unchanged', async () => {
    const { createPeer, store } = setup();
    const peer = createPeer();
    const query = peer.client.getQuery({});
    using _ = query.subscribe(() => undefined);
    await settle();

    store.tamper(createEmail(1, { subject: 'Tampered' }));
    peer.client.resync();
    await settle();

    expect(peer.client.getItem('1')?.subject).toBe('Hello 1');
  });

  test('are detected in content mode', async () => {
    const { createPeer, store } = setup({ server: { verify: 'content' } });
    const peer = createPeer();
    const query = peer.client.getQuery({});
    using _ = query.subscribe(() => undefined);
    await settle();
    peer.clear();

    store.tamper(createEmail(1, { subject: 'Tampered' }));
    peer.client.resync();
    await settle();

    expect(peer.sentOps('pull')).toEqual([['pull', expect.any(String), ['1']]]);
    expect(peer.receivedOps('update')).toEqual([
      ['update', createEmail(1, { subject: 'Tampered' }), 1],
    ]);
    expect(peer.client.getItem('1')?.subject).toBe('Tampered');
    expect(query.get()).toMatchObject({ status: 'synced', isSyncing: false });
  });

  test('deletes are detected', async () => {
    const { createPeer, store } = setup();
    const peer = createPeer();
    const query = peer.client.getQuery({});
    using _ = query.subscribe(() => undefined);
    await settle();

    store.tamper(null, '2');
    peer.client.resync();
    await settle();

    expect(ids(query.get().items)).toEqual(['1', '3']);
    expect(query.get().status).toBe('synced');
  });

  test('inserts are detected', async () => {
    const { createPeer, store } = setup();
    const peer = createPeer();
    const query = peer.client.getQuery({});
    using _ = query.subscribe(() => undefined);
    await settle();

    store.tamper(createEmail(7));
    peer.client.resync();
    await settle();

    expect(ids(query.get().items)).toEqual(['1', '2', '3', '7']);
  });

  test('the server can ask all clients to revalidate', async () => {
    const { createPeer, store, server } = setup();
    const peer1 = createPeer();
    const peer2 = createPeer();
    using _1 = peer1.client.getQuery({}).subscribe(() => undefined);
    using _2 = peer2.client.getQuery({ userId: '2' }).subscribe(() => undefined);
    await settle();

    store.tamper(null, '2');
    server.resync();
    await settle();

    expect(ids(peer1.client.items)).toEqual(['1', '3']);
    expect(ids(peer2.client.items)).toEqual([]);
  });

  test('clients can revalidate periodically', async () => {
    vi.useFakeTimers();

    try {
      const { createPeer, store } = setup();
      const peer = createPeer(undefined, { verifyInterval: { minutes: 1 } });
      using _ = peer.client.getQuery({}).subscribe(() => undefined);
      await vi.advanceTimersByTimeAsync(100);

      store.tamper(null, '2');
      await vi.advanceTimersByTimeAsync(30_000);
      expect(ids(peer.client.items)).toEqual(['1', '2', '3']);

      await vi.advanceTimersByTimeAsync(31_000);
      expect(ids(peer.client.items)).toEqual(['1', '3']);

      peer.client.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  test('revalidating a consistent state only costs one round trip without items', async () => {
    const { createPeer } = setup();
    const peer = createPeer();
    using _ = peer.client.getQuery({}).subscribe(() => undefined);
    await settle();
    peer.clear();

    peer.client.resync();
    await settle();

    expect(peer.sentOps().map((x) => x[0])).toEqual(['disable', 'enable']);
    expect(peer.receivedOps().map((x) => x[0])).toEqual(['init']);
  });
});
