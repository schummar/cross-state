// @vitest-environment node
import { createEmail, emailCollection, settle, setup, TestStorage } from './fixtures';
import { createClientCollection } from '@collection/client';
import { DirectConnection } from '@collection/directConnection';
import { createIndexedDBStorage } from '@collection/indexedDBStorage';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { describe, expect, test } from 'vite-plus/test';

describe('clearing the storage', () => {
  test('a client forgets everything and starts over with the server', async () => {
    const { createPeer } = setup();
    const storage = new TestStorage();
    const peer = createPeer(undefined, { storage, storageKey: 'user-1:' });
    const query = peer.client.getQuery({});
    using _ = query.subscribe(() => undefined);
    await settle();
    expect(query.get().items).toHaveLength(3);
    expect(storage.items.size).toBeGreaterThan(0);

    peer.link.disconnect();
    const pending = peer.client.put(createEmail(9));
    await settle();

    await peer.client.clearStorage();
    await expect(pending).rejects.toThrow('cleared');
    expect(peer.client.items).toEqual([]);
    expect(query.get().status).toBe('pending');
    expect(Array.from(storage.items.keys()).filter((key) => key.startsWith('user-1:'))).toEqual([]);

    // Starts over when the connection is back
    peer.link.connect();
    await settle();
    expect(query.get().items).toHaveLength(3);
    expect(query.get().status).toBe('synced');
  });

  test('clients of the same storage in other tabs clear their state, too, and write nothing old back', async () => {
    const { server } = setup();
    const storage = new TestStorage();

    const createTab = () => {
      const link = new DirectConnection({ accept: (connection) => server.connect(connection) });
      const client = createClientCollection({
        collection: emailCollection,
        connection: link.client,
        storage,
        storageKey: 'shared:',
      });
      return { link, client };
    };

    const a = createTab();
    const b = createTab();
    using _a = a.client.getQuery({}).subscribe(() => undefined);
    using _b = b.client.getQuery({}).subscribe(() => undefined);
    await settle();
    expect(b.client.items).toHaveLength(3);

    a.link.disconnect();
    b.link.disconnect();
    await a.client.clearStorage();
    // The message reaches the other tab asynchronously
    await new Promise((resolve) => setTimeout(resolve, 50));
    await b.client.flushStorage();

    expect(a.client.items).toEqual([]);
    expect(b.client.items).toEqual([]);
    expect(Array.from(storage.items.keys())).toEqual([]);

    a.client.dispose();
    b.client.dispose();
  });
});

describe('destroying an IndexedDB storage', () => {
  test('deletes the database', async () => {
    const indexedDB = new IDBFactory();
    const storage = createIndexedDBStorage({ indexedDB, IDBKeyRange, name: 'to-destroy' });
    await storage.setItem('a', '1');

    await storage.destroy();
    expect((await indexedDB.databases()).map((db) => db.name)).not.toContain('to-destroy');

    // Can be used again - as a new, empty database
    expect(await storage.getItem('a')).toBe(null);
  });
});

describe('storageUser', () => {
  test.each([
    ['sync storage', undefined],
    ['async storage', 1],
  ])('%s: the next user does not get what the previous one has left', async (_name, delay) => {
    const { createPeer, store } = setup();
    const storage = new TestStorage(delay);
    const options = { storage, persistPending: true, locks: false as const };

    // The first user works offline for a while and leaves without signing out properly
    const first = createPeer(undefined, { ...options, storageUser: 'user-1' });
    using _1 = first.client.getQuery({}).subscribe(() => undefined);
    await settle(40);
    expect(first.client.items).toHaveLength(3);

    first.link.disconnect();
    void first.client
      .put(createEmail(9, { subject: 'Written by the first user' }))
      .catch(() => undefined);
    await settle(40);
    await first.client.flushStorage();
    first.client.dispose();
    expect(Array.from(storage.items.keys()).some((key) => key.includes('out:'))).toBe(true);

    // The server is not reachable, so all there is to show is what the storage has
    const second = createPeer(undefined, { ...options, storageUser: 'user-2' });
    second.link.disconnect();
    const query = second.client.getQuery({});
    using _2 = query.subscribe(() => undefined);
    await settle(40);

    expect(second.client.items).toEqual([]);
    expect(second.client.pending).toEqual([]);

    second.link.connect();
    await settle(40);

    expect(store.get('9')).toBeNull();
    expect(second.client.items).toHaveLength(3);
  });

  test('a tab of the previous user that is still open does not hand its data to the next user', async () => {
    const { createPeer } = setup();
    const storage = new TestStorage();

    const first = createPeer(undefined, { storage, locks: false, storageUser: 'user-1' });
    using _1 = first.client.getQuery({}).subscribe(() => undefined);
    await settle(40);

    const second = createPeer(undefined, { storage, locks: false, storageUser: 'user-2' });
    second.link.disconnect();
    using _2 = second.client.getQuery({}).subscribe(() => undefined);
    await settle(40);
    await first.client.flushStorage();
    await settle(40);

    // The first tab goes on as before, and the second one gets nothing of it
    expect(first.client.items).toHaveLength(3);
    expect(second.client.items).toEqual([]);

    first.client.dispose();
    second.client.dispose();
  });

  test('the same user gets their data back', async () => {
    const { createPeer, store } = setup();
    const storage = new TestStorage();
    const options = { storage, persistPending: true, locks: false as const, storageUser: 'user-1' };

    const first = createPeer(undefined, options);
    using _1 = first.client.getQuery({}).subscribe(() => undefined);
    await settle();
    first.link.disconnect();
    void first.client.put(createEmail(9)).catch(() => undefined);
    await settle();
    await first.client.flushStorage();
    first.client.dispose();

    const second = createPeer(undefined, options);
    second.link.disconnect();
    using _2 = second.client.getQuery({}).subscribe(() => undefined);
    await settle();
    expect(second.client.items).toHaveLength(4);

    second.link.connect();
    await settle();
    expect(store.get('9')).not.toBeNull();
  });

  test('data that was stored without a user is not trusted either', async () => {
    const { createPeer } = setup();
    const storage = new TestStorage();

    const first = createPeer(undefined, { storage, locks: false });
    using _1 = first.client.getQuery({}).subscribe(() => undefined);
    await settle();
    await first.client.flushStorage();
    first.client.dispose();

    const second = createPeer(undefined, { storage, locks: false, storageUser: 'user-2' });
    second.link.disconnect();
    using _2 = second.client.getQuery({}).subscribe(() => undefined);
    await settle();

    expect(second.client.items).toEqual([]);
  });
});
