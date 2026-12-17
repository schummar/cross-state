import { createEmail, exampleEmails, settle, setup, sortById, TestStorage } from './fixtures';
import { guardPendingChanges } from '@collection/client';
import { afterEach, describe, expect, test, vi } from 'vite-plus/test';

const ids = (items: Iterable<{ id: string }>) => sortById(items).map((x) => x.id);

describe.each([
  ['sync storage', undefined],
  ['async storage', 2],
])('persistence with %s', (_name, delay) => {
  async function synced(storage: TestStorage, context: ReturnType<typeof setup>, query = {}) {
    const peer = context.createPeer(undefined, { storage, persistPending: true });
    const collQuery = peer.client.getQuery(query);
    const cancel = collQuery.subscribe(() => undefined);
    await vi.waitFor(() => expect(collQuery.get().status).toBe('synced'));
    await peer.client.flushStorage();
    return { ...peer, query: collQuery, cancel };
  }

  test('items read from the storage notify the subscribers once, not once per item', async () => {
    const storage = new TestStorage(delay);
    const context = setup({
      initialData: Array.from({ length: 200 }, (_, i) => createEmail(i + 1)),
    });
    const first = await synced(storage, context);
    first.cancel();
    first.link.disconnect();

    const peer = context.createPeer(undefined, { storage });
    peer.link.disconnect();
    await peer.client.ready;
    const query = peer.client.getQuery({});
    const counts: number[] = [];
    const cancel = query.subscribe((state) => counts.push(state.items.length));
    await vi.waitFor(() => expect(query.get().status).toBe('local'));

    expect(counts.at(-1)).toBe(200);
    expect(counts.length).toBeLessThan(5);
    cancel();
  });

  test('items and positions are written to storage', async () => {
    const storage = new TestStorage(delay);
    const context = setup();
    await synced(storage, context);

    expect(Array.from(storage.items.keys()).sort()).toEqual([
      'cross-state:collection:email:item:"1"',
      'cross-state:collection:email:item:"2"',
      'cross-state:collection:email:item:"3"',
      'cross-state:collection:email:meta',
    ]);
    expect(JSON.parse(storage.items.get('cross-state:collection:email:meta')!)).toEqual({
      epoch: context.server.cursor[0],
      queries: [{ query: {}, cursor: context.server.cursor, lastActive: expect.any(Number) }],
    });
  });

  test('items are available after a reload, even without a connection', async () => {
    const storage = new TestStorage(delay);
    const context = setup();
    const first = await synced(storage, context);
    first.link.disconnect();

    const peer = context.createPeer(undefined, { storage, persistPending: true });
    peer.link.disconnect();
    await peer.client.ready;

    // Items are read from the storage when a query is looked at for the first time
    const query = peer.client.getQuery({});
    await vi.waitFor(() =>
      expect(query.get()).toMatchObject({ status: 'local', isInitialized: true, isSyncing: false }),
    );
    expect(query.get().items).toEqual(exampleEmails);
    expect(query.get().items[0]?.modifiedOn).toBeInstanceOf(Date);
    expect(await peer.client.get({})).toEqual(exampleEmails);
    expect(peer.sentOps()).toEqual([]);
  });

  test('queries that were never synced stay pending after a reload', async () => {
    const storage = new TestStorage(delay);
    const context = setup();
    await synced(storage, context, { userId: '1' });

    const peer = context.createPeer(undefined, { storage, persistPending: true });
    peer.link.disconnect();
    await peer.client.ready;

    await vi.waitFor(() =>
      expect(peer.client.getQuery({ userId: '1' }).get().status).toBe('local'),
    );
    await settle();
    expect(peer.client.getQuery({}).get().status).toBe('pending');
    // What is there for other queries is shown, but not passed off as the whole result
    expect(ids(peer.client.getQuery({}).get().items)).toEqual(['1', '3']);
  });

  test('after a reload, only changes are fetched', async () => {
    const storage = new TestStorage(delay);
    const context = setup();
    const first = await synced(storage, context);
    first.link.disconnect();

    await context.server.put(createEmail(1, { subject: 'Updated' }));
    await context.server.put(createEmail(4));
    await context.server.delete('2');

    const peer = await synced(storage, context);

    // Starts where the storage left off - and has the server compare what the storage had
    expect(peer.sentOps('enable')).toEqual([
      ['enable', expect.any(String), {}, [context.server.cursor[0], 3], 'cached'],
    ]);
    expect(peer.receivedOps('update')).toHaveLength(2);
    expect(peer.sentOps('reconcile')).toHaveLength(1);
    expect(peer.sentOps('pull')).toEqual([]);
    expect(ids(peer.query.get().items)).toEqual(['1', '3', '4']);
    expect(ids(peer.client.items)).toEqual(['1', '3', '4']);

    await peer.client.flushStorage();
    expect(storage.items.has('cross-state:collection:email:item:"2"')).toBe(false);
    expect(storage.items.has('cross-state:collection:email:item:"4"')).toBe(true);
  });

  test('after a long time offline, the state is revalidated', async () => {
    const storage = new TestStorage(delay);
    const context = setup({ server: { changelogSize: 1 } });
    const first = await synced(storage, context);
    first.link.disconnect();

    await context.server.put(createEmail(4));
    await context.server.delete('2');
    await context.server.put(createEmail(5));

    const peer = await synced(storage, context);

    expect(peer.sentOps('reconcile')).toHaveLength(1);
    expect(peer.receivedOps('update')).toHaveLength(2);
    expect(ids(peer.query.get().items)).toEqual(['1', '3', '4', '5']);
  });

  test('persisted state of another epoch is revalidated completely', async () => {
    const storage = new TestStorage(delay);
    await synced(storage, setup());

    const context = setup({
      initialData: [createEmail(1, { subject: 'New world' }), createEmail(7)],
    });
    const peer = await synced(storage, context);

    expect(ids(peer.query.get().items)).toEqual(['1', '7']);
    expect(peer.client.getItem('1')?.subject).toBe('New world');

    await peer.client.flushStorage();
    expect(
      Array.from(storage.items.keys())
        .filter((key) => key.includes(':item:'))
        .sort(),
    ).toEqual(['cross-state:collection:email:item:"1"', 'cross-state:collection:email:item:"7"']);
  });

  test('pending mutations survive a reload and are sent afterwards', async () => {
    const storage = new TestStorage(delay);
    const context = setup();
    const first = await synced(storage, context);
    first.link.disconnect();

    void first.client.put(createEmail(1, { subject: 'Offline 1' }));
    void first.client.put(createEmail(1, { subject: 'Offline 2' }));
    void first.client.put(createEmail(4));
    void first.client.delete('2');
    await first.client.flushStorage();
    first.client.dispose();

    // Reload while still offline: The local changes are visible
    const peer = context.createPeer(undefined, { storage, persistPending: true });
    peer.link.disconnect();
    await peer.client.ready;
    const query = peer.client.getQuery({});
    using _ = query.subscribe(() => undefined);

    // The two changes to item 1 have become one
    expect(peer.client.pending).toHaveLength(3);
    await vi.waitFor(() => expect(ids(query.get().items)).toEqual(['1', '3', '4']));
    expect(peer.client.getItem('1')?.subject).toBe('Offline 2');
    expect(context.store.get('1')?.item.subject).toBe('Hello 1');

    // New changes are queued behind the old ones
    void peer.client.put(createEmail(1, { subject: 'Offline 3' }));

    peer.clear();
    peer.link.connect();
    await vi.waitFor(() => expect(peer.client.pending).toEqual([]));
    await vi.waitFor(() => expect(query.get().status).toBe('synced'));

    expect(peer.sentOps('put', 'delete').map((x: any) => x[1][1])).toEqual([1, 2, 3, 1]);
    expect(context.store.get('1')?.item.subject).toBe('Offline 3');
    expect(context.store.get('4')).not.toBe(null);
    expect(context.store.get('2')).toBe(null);
    expect(ids(query.get().items)).toEqual(['1', '3', '4']);

    await peer.client.flushStorage();
    expect(Array.from(storage.items.keys()).filter((key) => key.includes(':out:'))).toEqual([]);
  });

  test('mutations made before the storage has loaded are queued behind persisted ones', async () => {
    const storage = new TestStorage(delay);
    const context = setup();
    const first = await synced(storage, context);
    first.link.disconnect();
    void first.client.put(createEmail(1, { subject: 'Old session' }));
    await first.client.flushStorage();

    const peer = context.createPeer(undefined, { storage, persistPending: true });
    void peer.client.put(createEmail(1, { subject: 'New session' }));
    await vi.waitFor(() => expect(peer.client.pending).toEqual([]));

    expect(peer.sentOps('put').map((x: any) => x[2].subject)).toEqual([
      'Old session',
      'New session',
    ]);
    expect(context.store.get('1')?.item.subject).toBe('New session');
  });

  test('rejected mutations are removed from storage', async () => {
    const storage = new TestStorage(delay);
    const context = setup();
    const peer = await synced(storage, context);

    await expect(peer.client.put({ id: '1' } as any)).rejects.toThrow();
    await peer.client.flushStorage();

    expect(Array.from(storage.items.keys()).filter((key) => key.includes(':out:'))).toEqual([]);
  });

  test('data of queries that have not been used for a long time is dropped', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });

    try {
      const storage = new TestStorage(delay);
      const context = setup();
      vi.setSystemTime(new Date('2026-01-01'));
      const first = context.createPeer(undefined, { storage, persistPending: true });
      await first.client.get({ userId: '1' });
      await first.client.flushStorage();

      vi.setSystemTime(new Date('2026-01-05'));
      const second = context.createPeer(undefined, { storage, persistPending: true });
      await second.client.get({ userId: '2' });
      await second.client.flushStorage();
      expect(Array.from(storage.items.keys()).filter((key) => key.includes(':item:'))).toHaveLength(
        3,
      );

      // 9 days after the first, 5 days after the second query was used
      vi.setSystemTime(new Date('2026-01-10'));
      const peer = context.createPeer(undefined, { storage, retention: { days: 7 } });
      peer.link.disconnect();
      await peer.client.ready;

      // The old query is forgotten. Its items are removed when the storage is walked through the next time.
      await vi.waitFor(() =>
        expect(peer.client.getQuery({ userId: '2' }).get().status).toBe('local'),
      );
      await settle();
      await peer.client.flushStorage();

      expect(ids(peer.client.items)).toEqual(['2']);
      expect(peer.client.getQuery({ userId: '1' }).get()).toMatchObject({
        status: 'pending',
        items: [],
      });
      expect(Array.from(storage.items.keys()).filter((key) => key.includes(':item:'))).toEqual([
        'cross-state:collection:email:item:"2"',
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  test('different storage keys do not interfere', async () => {
    const storage = new TestStorage(delay);
    const context = setup();
    const a = context.createPeer(undefined, { storage, storageKey: 'a:' });
    await a.client.get({});
    await a.client.flushStorage();

    const b = context.createPeer(undefined, { storage, storageKey: 'b:' });
    b.link.disconnect();
    await b.client.ready;

    expect(b.client.items).toEqual([]);
    expect(Array.from(storage.items.keys()).every((key) => key.startsWith('a:'))).toBe(true);
  });

  test('queries can be used before the storage has loaded', async () => {
    const storage = new TestStorage(delay);
    const context = setup();
    await synced(storage, context);

    const peer = context.createPeer(undefined, { storage, persistPending: true });
    const emails = await peer.client.get({});

    expect(emails).toEqual(exampleEmails);
    expect(peer.sentOps('enable')[0]?.[3]).toEqual(context.server.cursor);
  });
});

describe('pending changes', () => {
  test('are not persisted by default: a reload drops them', async () => {
    const storage = new TestStorage();
    const context = setup();
    const first = context.createPeer(undefined, { storage });
    await first.client.get({});
    first.link.disconnect();

    void first.client.put(createEmail(1, { subject: 'Not confirmed' }));
    void first.client.delete('2');
    await first.client.flushStorage();

    expect(first.client.pending).toHaveLength(2);
    expect(Array.from(storage.items.keys()).filter((key) => key.includes(':out:'))).toEqual([]);

    const reloaded = context.createPeer(undefined, { storage });
    expect(reloaded.client.pending).toEqual([]);
    expect(await reloaded.client.get({})).toEqual(exampleEmails);
    expect(context.store.get('1')?.item.subject).toBe('Hello 1');
  });

  test('left over entries are cleaned up when persisting is turned off', async () => {
    const storage = new TestStorage();
    const context = setup();
    const first = context.createPeer(undefined, { storage, persistPending: true });
    await first.client.get({});
    first.link.disconnect();
    void first.client.put(createEmail(1, { subject: 'Persisted' }));
    await first.client.flushStorage();
    expect(Array.from(storage.items.keys()).filter((key) => key.includes(':out:'))).toHaveLength(1);

    const reloaded = context.createPeer(undefined, { storage });
    await reloaded.client.get({});
    await reloaded.client.flushStorage();

    expect(reloaded.client.pending).toEqual([]);
    expect(Array.from(storage.items.keys()).filter((key) => key.includes(':out:'))).toEqual([]);
    expect(context.store.get('1')?.item.subject).toBe('Hello 1');
  });

  test('hasPendingChanges tells whether something is waiting for confirmation', async () => {
    const { createPeer } = setup();
    const peer = createPeer();
    const states: boolean[] = [];
    using _ = peer.client.hasPendingChanges.subscribe((pending) => states.push(pending));

    const first = peer.client.put(createEmail(1, { subject: 'a' }));
    const second = peer.client.put(createEmail(1, { subject: 'b' }));
    await Promise.all([first, second]);

    await expect(peer.client.put({ id: 'x' } as any)).rejects.toThrow();

    expect(states).toEqual([false, true, false, true, false]);
  });

  test('guardPendingChanges asks before leaving the page while something is pending', async () => {
    const { createPeer } = setup();
    const a = createPeer();
    const b = createPeer();
    const add = vi.spyOn(globalThis, 'addEventListener');
    const remove = vi.spyOn(globalThis, 'removeEventListener');
    const calls = (spy: { mock: { calls: unknown[][] } }) =>
      spy.mock.calls.filter(([type]) => type === 'beforeunload').length;

    const cancel = guardPendingChanges(a.client, b.client);
    expect(calls(add)).toBe(0);

    const promise = a.client.put(createEmail(1, { subject: 'Updated' }));
    void b.client.put(createEmail(2, { subject: 'Updated' }));
    expect(calls(add)).toBe(1);

    // The dialog is requested the standard way
    const event = new Event('beforeunload', { cancelable: true });
    globalThis.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);

    await promise;
    await settle();
    expect(calls(remove)).toBe(1);

    b.link.disconnect();
    void b.client.put(createEmail(2, { subject: 'Again' }));
    expect(calls(add)).toBe(2);

    cancel();
    expect(calls(remove)).toBe(2);
    void a.client.put(createEmail(1, { subject: 'After cancel' }));
    expect(calls(add)).toBe(2);

    add.mockRestore();
    remove.mockRestore();
  });
});

describe('storage cleanup', () => {
  const storedIds = (storage: TestStorage) =>
    Array.from(storage.items.keys())
      .filter((key) => key.includes(':item:'))
      .map((key) => JSON.parse(key.split(':item:')[1]!) as string)
      .sort();

  /** A storage that holds the items of two queries, one of which has not been used for too long. */
  async function setupStale() {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    vi.setSystemTime(new Date('2026-01-01'));

    const storage = new TestStorage();
    const context = setup();
    const first = context.createPeer(undefined, { storage });
    first.client.getQuery({ userId: '2' }).subscribe(() => undefined)();
    const promise = first.client.get({ userId: '2' });
    await vi.advanceTimersByTimeAsync(50);
    await promise;
    await first.client.flushStorage();
    first.link.disconnect();
    first.client.dispose();

    vi.setSystemTime(new Date('2026-01-10'));
    return { storage, context };
  }

  afterEach(() => {
    vi.useRealTimers();
  });

  test('items that no query asks for anymore are removed a minute after the start', async () => {
    const { storage, context } = await setupStale();
    const peer = context.createPeer(undefined, { storage, retention: { days: 7 } });
    using _ = peer.client.getQuery({ id: '1' }).subscribe(() => undefined);
    await vi.advanceTimersByTimeAsync(1000);
    await peer.client.flushStorage();
    expect(storedIds(storage)).toEqual(['1', '2']);

    await vi.advanceTimersByTimeAsync(60_000);
    await peer.client.flushStorage();
    expect(storedIds(storage)).toEqual(['1']);

    peer.client.dispose();
  });

  test('it can be run on demand and turned off', async () => {
    const { storage, context } = await setupStale();
    const peer = context.createPeer(undefined, {
      storage,
      retention: { days: 7 },
      storageCleanup: false,
    });
    await peer.client.ready;

    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(storedIds(storage)).toEqual(['2']);

    await peer.client.cleanStorage();
    await peer.client.flushStorage();
    expect(storedIds(storage)).toEqual([]);

    peer.client.dispose();
  });

  test('items of queries that are still remembered stay', async () => {
    const { storage, context } = await setupStale();
    const peer = context.createPeer(undefined, { storage, retention: { days: 30 } });
    await peer.client.ready;

    await peer.client.cleanStorage();
    await peer.client.flushStorage();
    expect(storedIds(storage)).toEqual(['2']);

    peer.client.dispose();
  });
});

describe('storage failures', () => {
  test('a broken storage does not break the collection', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const storage = new TestStorage();
    storage.setItem = () => {
      throw new Error('quota exceeded');
    };
    storage.keys = () => Promise.reject(new Error('unavailable'));

    const { createPeer } = setup();
    const peer = createPeer(undefined, { storage, persistPending: true });

    using _ = peer.client.getQuery({}).subscribe(() => undefined);
    expect(await peer.client.get({})).toEqual(exampleEmails);
    await peer.client.put(createEmail(1, { subject: 'Updated' }));
    await settle();

    expect(peer.client.getItem('1')?.subject).toBe('Updated');
    expect(error).toHaveBeenCalled();
    error.mockRestore();
  });

  test('corrupt entries are skipped', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const storage = new TestStorage();
    const context = setup();
    const first = context.createPeer(undefined, { storage, persistPending: true });
    await first.client.get({});
    await first.client.flushStorage();
    storage.items.set('cross-state:collection:email:item:"1"', '{not json');

    const peer = context.createPeer(undefined, { storage, persistPending: true });
    peer.link.disconnect();

    expect(ids(peer.client.getQuery({}).get().items)).toEqual(['2', '3']);
    peer.link.connect();
    expect(ids(await peer.client.get({}))).toEqual(['1', '2', '3']);
    error.mockRestore();
  });

  test('meta data is not written for every single change', async () => {
    const storage = new TestStorage(5);
    const context = setup();
    const peer = context.createPeer(undefined, { storage, persistPending: true });
    using _ = peer.client.getQuery({}).subscribe(() => undefined);
    await settle();
    await peer.client.flushStorage();
    storage.writes = 0;

    for (let index = 0; index < 20; index++) {
      await context.server.put(createEmail(1, { subject: `Version ${index}` }));
    }
    await settle();
    await peer.client.flushStorage();

    // 20 item writes, but far fewer meta writes
    expect(storage.writes).toBeLessThan(30);
    expect(
      JSON.parse(storage.items.get('cross-state:collection:email:meta')!).queries[0].cursor[1],
    ).toBe(23);
  });
});
