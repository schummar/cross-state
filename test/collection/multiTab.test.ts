import { createEmail, exampleEmails, settle, setup, sortById, TestStorage } from './fixtures';
import type { ClientLocks } from '@collection/client';
import { describe, expect, test, vi } from 'vite-plus/test';

const ids = (items: Iterable<{ id: string }>) => sortById(items).map((x) => x.id);

/** Like navigator.locks: One holder per name at a time, the others wait in line. */
class FakeLocks implements ClientLocks {
  protected held = new Map<string, Promise<unknown>>();

  async request(name: string, callback: () => Promise<unknown>): Promise<unknown> {
    while (this.held.has(name)) {
      await this.held.get(name)!.catch(() => undefined);
    }

    const promise = callback();
    this.held.set(name, promise);

    try {
      return await promise;
    } finally {
      this.held.delete(name);
    }
  }
}

describe.each([
  ['sync storage', undefined],
  ['async storage', 2],
])('several clients with one storage (%s)', (_name, delay) => {
  function setupTabs(persistPending = false) {
    const context = setup();
    const storage = new TestStorage(delay);
    const locks = new FakeLocks();

    const openTab = () => {
      const peer = context.createPeer(undefined, { storage, locks, persistPending });
      const query = peer.client.getQuery({});
      const cancel = query.subscribe(() => undefined);
      return { ...peer, query, cancel };
    };

    const stored = (kind: 'item' | 'out') =>
      Array.from(storage.items.keys())
        .filter((key) => key.includes(`:${kind}:`))
        .map((key) => key.split(`:${kind}:`)[1]!)
        .sort();

    const storedItem = (id: string) =>
      JSON.parse(storage.items.get(`cross-state:collection:email:item:"${id}"`) ?? 'null')?.item;

    return { ...context, storage, locks, openTab, stored, storedItem };
  }

  const synced = (...tabs: { query: { get(): { status: string } } }[]) =>
    vi.waitFor(() => {
      for (const tab of tabs) {
        expect(tab.query.get().status).toBe('synced');
      }
    });

  test('a single client persists as usual', async () => {
    const { openTab, stored } = setupTabs();
    const tab = openTab();
    await synced(tab);
    await tab.client.flushStorage();

    expect(tab.client.isPersisting.get()).toBe(true);
    expect(stored('item')).toEqual(['"1"', '"2"', '"3"']);
  });

  test('only the first client writes to the storage, the others work without', async () => {
    const { openTab, storage, server, stored } = setupTabs();
    const first = openTab();
    await synced(first);
    await first.client.flushStorage();

    const second = openTab();
    await synced(second);
    await second.client.flushStorage();
    expect(first.client.isPersisting.get()).toBe(true);
    expect(second.client.isPersisting.get()).toBe(false);

    // The second client works normally ...
    first.link.disconnect();
    storage.writes = 0;
    await server.put(createEmail(4));
    await server.delete('1');
    await vi.waitFor(() => expect(ids(second.query.get().items)).toEqual(['2', '3', '4']));
    void second.client.put(createEmail(5));
    second.link.disconnect();
    void second.client.put(createEmail(6));
    await second.client.flushStorage();

    // ... but leaves the storage alone
    expect(storage.writes).toBe(0);
    expect(stored('item')).toEqual(['"1"', '"2"', '"3"']);
    expect(stored('out')).toEqual([]);
  });

  test('a client that starts later sees what the first one has persisted', async () => {
    const { openTab } = setupTabs();
    const first = openTab();
    await synced(first);
    await first.client.flushStorage();

    const second = openTab();
    second.link.disconnect();
    await second.client.ready;

    await vi.waitFor(() =>
      expect(second.query.get()).toMatchObject({ status: 'local', items: exampleEmails }),
    );
  });

  test('with persistPending: pending changes of the first client are not sent by the others', async () => {
    const { openTab, store } = setupTabs(true);
    const first = openTab();
    await synced(first);
    first.link.disconnect();
    void first.client.put(createEmail(1, { subject: 'Offline in first tab' }));
    await first.client.flushStorage();

    const second = openTab();
    await synced(second);
    await settle();

    expect(second.client.pending).toEqual([]);
    expect(second.sentOps('put')).toEqual([]);
    expect(store.get('1')?.item.subject).toBe('Hello 1');
  });

  test('with persistPending: when the first client is gone, the next one takes over the storage with its own state', async () => {
    const { openTab, server, stored, storedItem, storage } = setupTabs(true);
    const first = openTab();
    const second = openTab();
    await synced(first, second);
    await first.client.flushStorage();

    // The first tab falls behind, the second one stays up to date and has a pending change
    first.link.disconnect();
    await server.put(createEmail(1, { subject: 'Updated' }));
    await server.put(createEmail(4));
    await server.delete('2');
    await vi.waitFor(() => expect(ids(second.query.get().items)).toEqual(['1', '3', '4']));
    second.link.disconnect();
    void second.client.put(createEmail(5));
    expect(stored('item')).toEqual(['"1"', '"2"', '"3"']);

    first.client.dispose();
    await vi.waitFor(() => expect(second.client.isPersisting.get()).toBe(true));
    await second.client.flushStorage();

    expect(stored('item')).toEqual(['"1"', '"3"', '"4"']);
    expect(storedItem('1').subject).toBe('Updated');
    expect(stored('out')).toEqual([`${second.client.clientId}:1`]);

    // A reload sees exactly that - and sends the pending change
    second.client.dispose();
    const third = openTab();
    await third.client.ready;
    await vi.waitFor(() => expect(third.client.isPersisting.get()).toBe(true));
    await vi.waitFor(() => expect(ids(third.query.get().items)).toEqual(['1', '3', '4', '5']));
    await synced(third);
    await vi.waitFor(() => expect(third.client.pending).toEqual([]));
    expect(ids(third.query.get().items)).toEqual(['1', '3', '4', '5']);
    await third.client.flushStorage();
    expect(stored('out')).toEqual([]);
    expect(storage.items.size).toBe(5);
  });

  test('with persistPending: pending changes of a client that is gone are sent by the one that takes over', async () => {
    const { openTab, store, stored } = setupTabs(true);
    const first = openTab();
    const second = openTab();
    await synced(first, second);

    first.link.disconnect();
    void first.client.put(createEmail(1, { subject: 'From the first tab' }));
    void first.client.delete('3');
    await first.client.flushStorage();
    expect(stored('out')).toHaveLength(2);

    first.client.dispose();
    await vi.waitFor(() => expect(second.client.isPersisting.get()).toBe(true));
    await vi.waitFor(() => expect(second.client.pending).toEqual([]));
    await settle();

    expect(store.get('1')?.item.subject).toBe('From the first tab');
    expect(store.get('3')).toBe(null);
    expect(ids(second.query.get().items)).toEqual(['1', '2']);
    await second.client.flushStorage();
    expect(stored('out')).toEqual([]);
  });

  test('by default, pending changes stay out of the storage - also when taking over', async () => {
    const { openTab, server, stored, storedItem } = setupTabs();
    const first = openTab();
    const second = openTab();
    await synced(first, second);

    first.link.disconnect();
    void first.client.put(createEmail(1, { subject: 'Pending in first tab' }));
    await first.client.flushStorage();
    expect(stored('out')).toEqual([]);

    await server.put(createEmail(4));
    await vi.waitFor(() => expect(ids(second.query.get().items)).toEqual(['1', '2', '3', '4']));
    second.link.disconnect();
    void second.client.put(createEmail(5));

    first.client.dispose();
    await vi.waitFor(() => expect(second.client.isPersisting.get()).toBe(true));
    await second.client.flushStorage();

    // The second tab has stored what the server confirmed - and nothing that is pending anywhere
    expect(stored('item')).toEqual(['"1"', '"2"', '"3"', '"4"']);
    expect(storedItem('1').subject).toBe('Hello 1');
    expect(stored('out')).toEqual([]);
    expect(second.client.pending).toEqual([{ type: 'put', id: '5' }]);
  });

  test('a client that knows less than the storage adopts what the storage knows when taking over', async () => {
    const { openTab, server } = setupTabs();
    const first = openTab();
    const second = openTab();
    await synced(first, second);

    // This time the second tab falls behind, while the first one persists what happens
    second.link.disconnect();
    await server.put(createEmail(4));
    await server.delete('2');
    await vi.waitFor(() => expect(ids(first.query.get().items)).toEqual(['1', '3', '4']));
    await first.client.flushStorage();

    first.client.dispose();
    await vi.waitFor(() => expect(second.client.isPersisting.get()).toBe(true));

    // It already shows what the storage knew, before it is online again
    await vi.waitFor(() => expect(ids(second.query.get().items)).toEqual(['1', '3', '4']));
    expect(second.query.cursor?.[1]).toBe(5);

    second.link.connect();
    await synced(second);
    expect(ids(second.query.get().items)).toEqual(['1', '3', '4']);

    // And that is what a reload finds
    await second.client.flushStorage();
    second.client.dispose();
    const third = openTab();
    third.link.disconnect();
    await third.client.ready;
    await vi.waitFor(() => expect(ids(third.query.get().items)).toEqual(['1', '3', '4']));
  });

  test('queries that only the previous client had are kept for later', async () => {
    const { createPeer, storage, locks, server } = setupTabs();
    const first = createPeer(undefined, { storage, locks });
    const firstQuery = first.client.getQuery({ userId: '2' });
    firstQuery.subscribe(() => undefined);
    await vi.waitFor(() => expect(firstQuery.get().status).toBe('synced'));
    await first.client.flushStorage();

    const second = createPeer(undefined, { storage, locks });
    const secondQuery = second.client.getQuery({ userId: '1' });
    secondQuery.subscribe(() => undefined);
    await vi.waitFor(() => expect(secondQuery.get().status).toBe('synced'));

    first.client.dispose();
    await vi.waitFor(() => expect(second.client.isPersisting.get()).toBe(true));
    await second.client.flushStorage();
    second.link.disconnect();
    second.client.dispose();
    await server.put(createEmail(2, { userId: '2', subject: 'Updated later' }));

    // Both queries are available offline after a reload and catch up when online
    const third = createPeer(undefined, { storage, locks });
    third.link.disconnect();
    await third.client.ready;
    await vi.waitFor(() =>
      expect(ids(third.client.getQuery({ userId: '2' }).get().items)).toEqual(['2']),
    );
    await vi.waitFor(() =>
      expect(ids(third.client.getQuery({ userId: '1' }).get().items)).toEqual(['1', '3']),
    );

    third.link.connect();
    const query = third.client.getQuery({ userId: '2' });
    query.subscribe(() => undefined);
    await vi.waitFor(() => expect(query.get().status).toBe('synced'));
    expect(query.get().items[0]?.subject).toBe('Updated later');
  });

  test('only the client in charge keeps lists of what dropped queries have in the storage', async () => {
    const context = setup();
    const storage = new TestStorage(delay);
    const locks = new FakeLocks();
    const open = () => {
      const peer = context.createPeer(undefined, { storage, locks, memoryRetention: 30 });
      const all = peer.client.getQuery({});
      const mine = peer.client.getQuery({ userId: '1' });
      return { ...peer, all, mine };
    };
    const dropped = async (tab: ReturnType<typeof open>) => {
      const cancel = tab.mine.subscribe(() => undefined);
      await vi.waitFor(() => expect(tab.mine.get().status).toBe('synced'));
      cancel();
      await vi.waitFor(() => expect(tab.mine.members).toBeUndefined());
      await vi.waitFor(() => expect(tab.mine.loaded).toBe(false));
    };

    const first = open();
    const second = open();
    const keepFirst = first.all.subscribe(() => undefined);
    using _keepSecond = second.all.subscribe(() => undefined);
    await vi.waitFor(() => expect(second.all.get().status).toBe('synced'));
    expect(second.client.isPersisting.get()).toBe(false);

    await dropped(first);
    await dropped(second);
    expect(first.mine.idList).toEqual(new Set(['"1"', '"3"']));
    expect(second.mine.idList).toBeUndefined();

    // The list of the client in charge follows what it writes
    await context.server.put(createEmail(4, { userId: '1' }));
    await context.server.delete('3');
    await vi.waitFor(() => expect(first.mine.idList).toEqual(new Set(['"1"', '"4"'])));

    // After taking over, the second client builds its own lists
    keepFirst();
    first.client.dispose();
    await vi.waitFor(() => expect(second.client.isPersisting.get()).toBe(true));
    await dropped(second);
    expect(second.mine.idList).toEqual(new Set(['"1"', '"4"']));

    // And they lead to the right items
    using _mine = second.mine.subscribe(() => undefined);
    await vi.waitFor(() => expect(second.mine.get().status).toBe('synced'));
    expect(ids(second.mine.get().items)).toEqual(['1', '4']);
  });

  test('locks: false turns the coordination off', async () => {
    const context = setup();
    const storage = new TestStorage(delay);
    const first = context.createPeer(undefined, { storage, locks: false });
    const second = context.createPeer(undefined, { storage, locks: false });

    await first.client.get({});
    await second.client.get({});

    expect(first.client.isPersisting.get()).toBe(true);
    expect(second.client.isPersisting.get()).toBe(true);
  });
});
