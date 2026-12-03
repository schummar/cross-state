// @vitest-environment node
import { createEmail, emailCollection, settle, setup, TestStorage } from './fixtures';
import { createClientCollection } from '@collection/client';
import { DirectConnection } from '@collection/directConnection';
import { createIndexedDBStorage } from '@collection/indexedDBStorage';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { describe, expect, test } from 'vite-plus/test';

describe('clearing the storage', () => {
  test('a client forgets everything and starts over with the server', async () => {
    const { server, createPeer } = setup();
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
