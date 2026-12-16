// @vitest-environment node
import {
  alice,
  bob,
  createEmail,
  Email,
  emailCollection,
  exampleEmails,
  sortById,
  type User,
} from './fixtures';
import { createClientCollection } from '@collection/client';
import { createCollection } from '@collection/collection';
import { DirectConnection } from '@collection/directConnection';
import { defineFilter, matchesFilter } from '@collection/filter';
import { ServerCollection } from '@collection/server';
import { SqliteStore } from '@collection/sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, test, vi } from 'vite-plus/test';
import { z } from 'zod';

const cleanup: (() => unknown)[] = [];

afterEach(() => {
  for (const action of cleanup.splice(0).toReversed()) {
    action();
  }
});

function tempFile(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cross-state-sqlite-'));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'db.sqlite');
}

function openDb(path = ':memory:'): DatabaseSync {
  const db = new DatabaseSync(path);
  cleanup.push(() => db.close());
  return db;
}

function createStore(
  db = openDb(),
  initialData: readonly Email[] = exampleEmails,
  indexes: string[] = ['userId'],
) {
  const store = new SqliteStore({ collection: emailCollection, db, indexes });
  for (const item of initialData) {
    store.put(item);
  }
  return store;
}

async function collect<T>(iterable: AsyncIterable<T> | Iterable<T>): Promise<T[]> {
  const result: T[] = [];
  for await (const entry of iterable) {
    result.push(entry);
  }
  return result;
}

const ids = (items: Iterable<{ id: string }>) => sortById(items).map((x) => x.id);

describe('SqliteStore', () => {
  test('put assigns the next sequence number as version', async () => {
    const store = createStore();
    const item = createEmail(1, { subject: 'changed' });

    expect(store.getState().seq).toBe(3);
    expect(store.put(item)).toEqual({
      seq: 4,
      id: '1',
      old: { item: exampleEmails[0], v: 1 },
      new: { item, v: 4 },
    });
    expect(store.get('1')).toEqual({ item, v: 4 });
    expect(store.put(createEmail(9))).toMatchObject({ seq: 5, old: null });
  });

  test('delete consumes a sequence number', () => {
    const store = createStore();

    expect(store.delete('2')).toEqual({
      seq: 4,
      id: '2',
      old: { item: exampleEmails[1], v: 2 },
      new: null,
    });
    expect(store.get('2')).toBe(null);
    expect(store.delete('2')).toBe(null);
    expect(store.getState().seq).toBe(4);
  });

  test('list filters by version, ordered by version, page by page', async () => {
    const store = new SqliteStore({ collection: emailCollection, db: openDb(), pageSize: 2 });
    for (const item of exampleEmails) {
      store.put(item);
    }
    store.put(createEmail(1, { subject: 'changed' }));

    const list = async (filter: object, since: number | null) =>
      (await collect(store.list(filter, since))).map((x) => x.item.id);

    expect(await list({ userId: '1' }, null)).toEqual(['3', '1']);
    expect(await list({}, null)).toEqual(['2', '3', '1']);
    expect(await list({}, 2)).toEqual(['3', '1']);
    expect(await list({}, 4)).toEqual([]);
    expect(await list({ userId: '1', $nor: [{ id: '3' }] }, null)).toEqual(['1']);
  });

  test('conditional writes', () => {
    const store = createStore();

    expect(store.put(createEmail(1), { ifVersion: 2 })).toEqual({ conflict: true });
    expect(store.put(createEmail(1), { ifVersion: null })).toEqual({ conflict: true });
    expect(store.put(createEmail(1), { ifVersion: 1 })).toMatchObject({ seq: 4 });
    expect(store.put(createEmail(9), { ifVersion: 1 })).toEqual({ conflict: true });
    expect(store.put(createEmail(9), { ifVersion: null })).toMatchObject({ seq: 5 });
    expect(store.delete('9', { ifVersion: 1 })).toEqual({ conflict: true });
    expect(store.delete('9', { ifVersion: 5 })).toMatchObject({ seq: 6 });
    expect(store.getState().seq).toBe(6);
  });

  test('skipUnchanged writes nothing for an equal item', () => {
    const store = createStore();
    const { ...copy } = exampleEmails[0]!;

    expect(store.put(copy, { skipUnchanged: true })).toEqual({
      unchanged: true,
      record: { item: exampleEmails[0], v: 1 },
    });
    expect(store.getState().seq).toBe(3);
  });

  test('epoch, sequence and items survive a reopen', () => {
    const path = tempFile();
    const first = createStore(openDb(path));
    first.delete('3');
    const { epoch, seq } = first.getState();

    const second = new SqliteStore({ collection: emailCollection, db: openDb(path) });
    expect(second.getState()).toEqual({ epoch, seq });
    expect(second.get('1')?.item).toEqual(exampleEmails[0]);
    expect(second.count()).toBe(2);
    expect(second.put(createEmail(4))).toMatchObject({ seq: seq + 1 });
  });

  test('every collection of a database has its own sequence', () => {
    const db = openDb();
    const other = createCollection({ domain: 'other', schema: emailCollection.schema, id: 'id' });
    const a = createStore(db);
    const b = new SqliteStore({ collection: other, db });

    expect(b.getState().seq).toBe(0);
    b.put(createEmail(1));
    expect(a.getState().seq).toBe(3);
    expect(b.getState().seq).toBe(1);
  });

  test('indexes added later are filled for existing items', async () => {
    const db = openDb();
    createStore(db, exampleEmails, []);
    const store = new SqliteStore({ collection: emailCollection, db, indexes: ['userId'] });

    expect((await collect(store.list({ userId: '1' }, null))).map((x) => x.item.id)).toEqual([
      '1',
      '3',
    ]);
    expect(db.prepare(`SELECT count(*) AS n FROM email WHERE i0_userId = '1'`).get()).toEqual({
      n: 2,
    });
  });

  test('an indexed field that holds an object is refused, and the batch is rolled back', () => {
    const Thing = z.object({ id: z.string(), meta: z.unknown() });
    const things = createCollection({ domain: 'thing', schema: Thing, id: 'id' });
    const store = new SqliteStore({ collection: things, db: openDb(), indexes: ['meta'] });

    expect(() =>
      store.writeMany([
        { type: 'put', item: { id: 'a', meta: 'fine' } },
        { type: 'put', item: { id: 'b', meta: { not: 'fine' } } },
      ]),
    ).toThrow(/indexed field "meta"/);
    expect(store.count()).toBe(0);
    expect(store.getState().seq).toBe(0);
    expect(store.put({ id: 'a', meta: 'fine' })).toMatchObject({ seq: 1 });
  });

  test('writeMany writes in one transaction with consecutive sequence numbers', () => {
    const store = createStore();
    const results = store.writeMany([
      { type: 'put', item: createEmail(4) },
      { type: 'delete', id: '1' },
      { type: 'put', item: createEmail(2), options: { ifVersion: 1 } },
    ]);

    expect(results.map((r) => (r && 'seq' in r ? r.seq : r))).toEqual([4, 5, { conflict: true }]);
  });
});

describe('filters mean the same in SQLite and on the client', () => {
  const Doc = z.object({
    id: z.string(),
    name: z.string(),
    size: z.number(),
    starred: z.boolean(),
    modifiedOn: z.date(),
    deletedOn: z.date().nullable().optional(),
    tags: z.array(z.string()),
    owner: z.object({ name: z.string(), address: z.object({ city: z.string() }).nullable() }),
  });
  type Doc = z.infer<typeof Doc>;
  const docCollection = createCollection({ domain: 'doc', schema: Doc, id: 'id' });

  const docs: Doc[] = Array.from({ length: 24 }, (_, index) => ({
    id: `d${index}`,
    name: ['alpha', 'beta', 'gamma', 'delta', 'Ärger', '😀'][index % 6]!,
    size: index * 10,
    starred: index % 3 === 0,
    modifiedOn: new Date(Date.UTC(2026, 0, 1 + index)),
    ...(index % 4 === 0
      ? {}
      : { deletedOn: index % 4 === 1 ? null : new Date(Date.UTC(2026, 5, index)) }),
    tags: [['work'], ['work', 'urgent'], [], ['private']][index % 4]!,
    owner: {
      name: index % 2 ? 'Ann' : 'Bob',
      address: index % 5 === 0 ? null : { city: ['Berlin', 'Paris', 'Rome'][index % 3]! },
    },
  }));

  const define = defineFilter<Doc>();
  const filters = [
    define({}),
    define({ name: 'alpha' }),
    define({ name: 'alpha', starred: true }),
    define({ name: { $ne: 'alpha' } }),
    define({ name: { $in: ['alpha', 'gamma'] } }),
    define({ name: { $nin: ['alpha', 'gamma'] } }),
    define({ name: { $in: [] } }),
    define({ size: { $gt: 50 } }),
    define({ size: { $gte: 50, $lt: 120 } }),
    define({ size: { $lte: 0 } }),
    define({ size: 30 }),
    define({ name: { $gt: 'b', $lte: 'delta' } }),
    define({ name: { $gt: 'z' } }),
    define({ starred: true }),
    define({ starred: { $ne: true } }),
    define({ modifiedOn: new Date(Date.UTC(2026, 0, 5)) }),
    define({ modifiedOn: { $lt: new Date(Date.UTC(2026, 0, 10)) } }),
    define({
      modifiedOn: { $gte: new Date(Date.UTC(2026, 0, 10)), $lte: new Date(Date.UTC(2026, 0, 12)) },
    }),
    define({ deletedOn: null }),
    define({ deletedOn: { $ne: null } }),
    define({ deletedOn: { $exists: true } }),
    define({ deletedOn: { $exists: false } }),
    define({ deletedOn: { $gt: new Date(Date.UTC(2026, 5, 10)) } }),
    define({ tags: 'work' }),
    define({ tags: ['work', 'urgent'] }),
    define({ 'owner.name': 'Ann' }),
    define({ 'owner.address.city': { $in: ['Berlin', 'Rome'] } }),
    define({ 'owner.address.city': null }),
    define({ 'owner.address': null }),
    define({ $or: [{ name: 'alpha' }, { size: { $gt: 200 } }] }),
    define({ $or: [{ name: 'alpha' }, { tags: 'private' }] }),
    define({ $and: [{ starred: true }, { 'owner.name': 'Bob' }] }),
    define({ $nor: [{ name: 'alpha' }, { tags: 'urgent' }] }),
    define({ $or: [] }),
    define({
      starred: false,
      $or: [{ tags: 'private' }, { $and: [{ size: { $lt: 100 } }, { 'owner.name': 'Ann' }] }],
    }),
    define({ name: undefined, size: { $gt: undefined, $lt: 100 } }),
  ];

  const store = new SqliteStore({
    collection: docCollection,
    // Shared by the tests of this block: not closed after each
    db: new DatabaseSync(':memory:'),
    indexes: [
      'name',
      'size',
      'starred',
      'modifiedOn',
      'deletedOn',
      'owner.name',
      'owner.address.city',
    ],
    pageSize: 5,
  });
  for (const doc of docs) {
    store.put(doc);
  }

  test.each(filters.map((filter) => [JSON.stringify(filter), filter] as const))(
    '%s',
    async (_name, filter) => {
      const expected = docs
        .filter((doc) => matchesFilter(doc, filter))
        .map((doc) => doc.id)
        .sort();

      const listed = (await collect(store.list(filter, null))).map((r) => r.item.id).sort();
      const versions = (await collect(store.listVersions(filter))).map((r) => r.id).sort();

      expect(listed).toEqual(expected);
      expect(versions).toEqual(expected);
    },
  );

  test('items come back as they were stored', async () => {
    const [record] = await collect(store.list({ id: 'd5' }, null));
    expect(record?.item).toEqual(docs[5]);
    expect(record?.item.modifiedOn).toBeInstanceOf(Date);
  });
});

describe('collections on top of SQLite', () => {
  function setup(path = ':memory:', initialData: readonly Email[] = exampleEmails) {
    const db = openDb(path);
    const store = createStore(db, initialData);

    const createServer = (serverStore = store) => {
      const server = new ServerCollection({ collection: emailCollection, store: serverStore });
      cleanup.push(() => server.dispose());
      return server;
    };

    const createPeer = (
      server: ServerCollection<typeof emailCollection>,
      user: User = alice,
      subscribe = true,
    ) => {
      const link = new DirectConnection<User>({
        user,
        accept: (connection) => server.connect(connection),
      });
      const peerClient = createClientCollection({
        collection: emailCollection,
        connection: link.client,
      });
      const query = peerClient.getQuery({});
      if (subscribe) {
        cleanup.push(query.subscribe(() => undefined));
      }
      return { link, client: peerClient, query };
    };

    return { db, store, createServer, createPeer };
  }

  const synced = (...peers: { query: { get(): { status: string } } }[]) =>
    vi.waitFor(() => {
      for (const peer of peers) {
        expect(peer.query.get().status).toBe('synced');
      }
    });

  test('clients sync, write optimistically and receive live changes', async () => {
    const { store, createServer, createPeer } = setup();
    const server = createServer();
    const a = createPeer(server);
    const b = createPeer(server, bob);
    await synced(a, b);

    expect(ids(a.query.get().items)).toEqual(['1', '2', '3']);

    const updated = createEmail(1, { subject: 'Updated' });
    await a.client.put(updated);
    await vi.waitFor(() => expect(b.client.getItem('1')).toEqual(updated));
    expect(store.get('1')?.item).toEqual(updated);

    await b.client.delete('2');
    await vi.waitFor(() => expect(ids(a.query.get().items)).toEqual(['1', '3']));
  });

  test('queries only receive what matches - also when items leave the query', async () => {
    const { createServer, createPeer } = setup();
    const server = createServer();
    const peer = createPeer(server, alice, false);
    const mine = peer.client.getQuery({ userId: '1' });
    cleanup.push(mine.subscribe(() => undefined));
    await vi.waitFor(() => expect(mine.get().status).toBe('synced'));

    await server.put(createEmail(1, { userId: '2' }));
    await server.putMany([createEmail(5, { userId: '1' }), createEmail(6, { userId: '2' })]);

    await vi.waitFor(() => expect(ids(mine.get().items)).toEqual(['3', '5']));
  });

  test('clients are caught up by a server restarted on the same database', async () => {
    const path = tempFile();
    const first = setup(path);
    const server = first.createServer();
    const peer = first.createPeer(server);
    await synced(peer);
    peer.link.disconnect();
    server.dispose();

    const store = new SqliteStore({ collection: emailCollection, db: openDb(path) });
    store.put(createEmail(4));
    store.put(createEmail(1, { userId: '9' }));
    store.delete('2');

    const restarted = new ServerCollection({ collection: emailCollection, store });
    cleanup.push(() => restarted.dispose());
    peer.link.options.accept = (connection) => restarted.connect(connection);
    peer.link.connect();
    await synced(peer);

    expect(ids(peer.query.get().items)).toEqual(['1', '3', '4']);
    expect(peer.client.getItem('1')?.userId).toBe('9');
  });
});
