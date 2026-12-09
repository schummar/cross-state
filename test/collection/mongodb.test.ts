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
// @vitest-environment node
import { createClientCollection } from '@collection/client';
import { createCollection } from '@collection/collection';
import { DirectConnection } from '@collection/directConnection';
import { defineFilter, matchesFilter, type Filter } from '@collection/filter';
import { MongoStore } from '@collection/mongodb';
import { ServerCollection } from '@collection/server';
import { isConflict, type StoreChange, type StoreConflict } from '@collection/store';
import { MongoClient } from 'mongodb';
import seedrandom from 'seedrandom';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
  vi,
} from 'vite-plus/test';
import { z } from 'zod';

/**
 * These tests need a MongoDB replica set.
 * Set MONGODB_URI to use an existing one - otherwise a temporary one is started, which downloads MongoDB on the first run.
 * If neither works (e.g. without network access), the tests are skipped.
 */
let stopServer: (() => Promise<unknown>) | undefined;
let dbCounter = 0;
const cleanup: (() => unknown)[] = [];

async function connect(): Promise<MongoClient> {
  let uri = process.env.MONGODB_URI;

  if (!uri) {
    const { MongoMemoryReplSet } = await import('mongodb-memory-server');
    const replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    stopServer = () => replSet.stop();
    uri = replSet.getUri();
  }

  return MongoClient.connect(uri, { serverSelectionTimeoutMS: 5000 });
}

let client: MongoClient;

beforeAll(async () => {
  client = (await connect().catch((error) => {
    if (process.env.CI) {
      // Nothing is published without these tests
      throw error;
    }

    console.warn('MongoDB is not available, skipping the MongoDB tests:', String(error));
    return undefined;
  })) as MongoClient;
}, 300_000);

beforeEach((context) => {
  if (!client) {
    context.skip();
  }
});

afterAll(async () => {
  await client?.close();
  await stopServer?.();
});

afterEach(async () => {
  for (const action of cleanup.splice(0).toReversed()) {
    await action();
  }
});

const ids = (items: Iterable<{ id: string }>) => sortById(items).map((x) => x.id);

async function collect<T>(iterable: AsyncIterable<T>): Promise<T[]> {
  const result: T[] = [];
  for await (const entry of iterable) {
    result.push(entry);
  }
  return result;
}

/** A fresh database with one or more servers on top of the same MongoDB collection. */
async function setup(initialData: readonly Email[] = exampleEmails, serverOptions = {}) {
  const db = `cross-state-test-${process.pid}-${Date.now()}-${dbCounter++}`;
  cleanup.push(() => client.db(db).dropDatabase());

  const createStore = () => {
    const store = new MongoStore({ collection: emailCollection, client, db });
    cleanup.push(() => store.close());
    return store;
  };

  const store = createStore();

  for (const item of initialData) {
    await store.put(item);
  }

  const createServer = (serverStore = createStore()) => {
    const server = new ServerCollection({
      collection: emailCollection,
      store: serverStore,
      ...serverOptions,
    });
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

  return {
    db,
    store,
    raw: client.db(db).collection<any>('email'),
    createStore,
    createServer,
    createPeer,
  };
}

const synced = (...peers: { query: { get(): { status: string } } }[]) =>
  vi.waitFor(
    () => {
      for (const peer of peers) {
        expect(peer.query.get().status).toBe('synced');
      }
    },
    { timeout: 5000 },
  );

describe('MongoStore', () => {
  test('starts with a new epoch and sequence 0', async () => {
    const { store, createStore } = await setup([]);

    const state = await store.getState();
    expect(state).toEqual({ epoch: expect.any(String), seq: 0 });
    expect(await createStore().getState()).toEqual(state);
  });

  test('put assigns increasing versions and stores items as plain documents', async () => {
    const { store, raw } = await setup();

    expect(await store.getState()).toMatchObject({ seq: 3 });
    expect(await raw.find().sort({ _v: 1 }).toArray()).toEqual(
      exampleEmails.map((email, index) => ({ ...email, _id: email.id, _v: index + 1 })),
    );

    const updated = createEmail(1, { subject: 'Updated' });
    expect(await store.put(updated)).toEqual({
      seq: 4,
      id: '1',
      old: { item: exampleEmails[0], v: 1 },
      new: { item: updated, v: 4 },
    });
    expect(await store.get('1')).toEqual({ item: updated, v: 4 });
    expect(await store.put(createEmail(9))).toMatchObject({ seq: 5, old: null });
  });

  test('items come back as they went in, including dates', async () => {
    const { store } = await setup();
    const record = await store.get('1');

    expect(record?.item).toEqual(exampleEmails[0]);
    expect(record?.item.modifiedOn).toBeInstanceOf(Date);
    expect(Object.keys(record!.item).sort()).toEqual(Object.keys(exampleEmails[0]!).sort());
  });

  test('delete consumes a sequence number and removes the document', async () => {
    const { store, raw } = await setup();

    expect(await store.delete('2')).toEqual({
      seq: 4,
      id: '2',
      old: { item: exampleEmails[1], v: 2 },
      new: null,
    });
    expect(await store.get('2')).toBe(null);
    expect(await raw.countDocuments()).toBe(2);
    expect(await store.delete('2')).toBe(null);
    expect(await store.getState()).toMatchObject({ seq: 4 });
  });

  test('list filters by query and version, ordered by version', async () => {
    const { store } = await setup();
    await store.put(createEmail(1, { subject: 'changed' }));

    const list = async (filter: Filter<Email>, since: number | null) =>
      (await collect(store.list(filter, since))).map((x) => [x.item.id, x.v]);

    expect(await list({}, null)).toEqual([
      ['2', 2],
      ['3', 3],
      ['1', 4],
    ]);
    expect(await list({ userId: '1' }, null)).toEqual([
      ['3', 3],
      ['1', 4],
    ]);
    expect(await list({}, 2)).toEqual([
      ['3', 3],
      ['1', 4],
    ]);
    expect(await list({ userId: '1', $nor: [{ id: '3' }] }, 3)).toEqual([['1', 4]]);
    expect(await list({}, 4)).toEqual([]);
    expect(await collect(store.listVersions({ userId: '1' }))).toEqual(
      expect.arrayContaining([
        { id: '1', v: 4 },
        { id: '3', v: 3 },
      ]),
    );
  });

  test('conditional writes', async () => {
    const { store } = await setup();

    expect(await store.put(createEmail(1), { ifVersion: 2 })).toEqual({ conflict: true });
    expect(await store.put(createEmail(1), { ifVersion: null })).toEqual({ conflict: true });
    expect(await store.put(createEmail(1), { ifVersion: 1 })).toMatchObject({ seq: 4 });
    expect(await store.put(createEmail(9), { ifVersion: null })).toMatchObject({ seq: 5 });
    expect(await store.delete('9', { ifVersion: 1 })).toEqual({ conflict: true });
    expect(await store.delete('9', { ifVersion: 5 })).toMatchObject({ seq: 6 });
    // Conflicts do not consume sequence numbers
    expect(await store.getState()).toMatchObject({ seq: 6 });
  });

  test('concurrent writes of several stores get distinct, gapless versions', async () => {
    const { store, createStore } = await setup([]);
    const stores = [store, createStore(), createStore()];

    // Without `skipUnchanged`, every put is a change (or a conflict)
    const changes = (await Promise.all(
      Array.from({ length: 30 }, (_, index) =>
        stores[index % 3]!.put(createEmail(index % 10, { subject: `Write ${index}` })),
      ),
    )) as (StoreChange<typeof emailCollection> | StoreConflict)[];

    const seqs = changes
      .map((change) => (isConflict(change) ? -1 : change.seq))
      .sort((a, b) => a - b);
    expect(seqs).toEqual(Array.from({ length: 30 }, (_, index) => index + 1));
    expect(await store.getState()).toMatchObject({ seq: 30 });

    // The latest write of each item is the one with the highest version
    const records = await collect(store.list({}, null));
    expect(records).toHaveLength(10);
    for (const record of records) {
      const last = changes
        .filter((change) => !isConflict(change) && change.id === record.item.id)
        .sort((a, b) => (isConflict(a) || isConflict(b) ? 0 : b.seq - a.seq))[0];
      expect(isConflict(last!) ? undefined : last!.new).toEqual(record);
    }
  });

  test('documents that existed before are served with version 0', async () => {
    const { store, raw } = await setup([]);
    await raw.insertOne({ ...createEmail(7), _id: '7' });

    expect(await store.get('7')).toEqual({ item: createEmail(7), v: 0 });
    expect(await collect(store.list({}, null))).toEqual([{ item: createEmail(7), v: 0 }]);
  });
});

describe('MongoStore and things that are not ids', () => {
  test('an id is never taken for an expression', async () => {
    const { store } = await setup();

    expect(await store.get({ $ne: null } as any)).toBeNull();
    expect(await store.get({ $regex: '^1' } as any)).toBeNull();
    expect(await store.delete({ $ne: null } as any)).toBeNull();
    expect(
      ids(await collect(store.list({}, null)).then((records) => records.map((r) => r.item))),
    ).toEqual(['1', '2', '3']);
  });

  test('getMany returns the items in the order of the ids', async () => {
    const { store } = await setup();

    const records = await store.getMany(['3', 'missing', '1', '3']);

    expect(records.map((record) => record?.item.id ?? null)).toEqual(['3', null, '1', '3']);
    expect(records[0]?.v).toBe(3);
  });

  test('_deleted is reserved', async () => {
    const { store } = await setup();

    await store.put({ ...createEmail(9), _deleted: true } as any);

    expect((await store.get('9'))?.item).toEqual(createEmail(9));
  });
});

describe('MongoStore in less friendly surroundings', () => {
  test('works with a client that prefers secondaries', async () => {
    const { db } = await setup([]);
    const uri = process.env.MONGODB_URI ?? (client as any).s.url;
    const secondary = await MongoClient.connect(uri, {
      readPreference: 'secondaryPreferred',
      serverSelectionTimeoutMS: 5000,
    });
    cleanup.push(() => secondary.close());
    const store = new MongoStore({ collection: emailCollection, client: secondary, db });
    cleanup.push(() => store.close());

    const change = await store.put(createEmail(1));
    expect(isConflict(change)).toBe(false);
    // Reads its own writes
    expect((await store.get('1'))?.item).toEqual(createEmail(1));
    expect(await store.writeMany([{ type: 'delete', id: '1' }])).toHaveLength(1);
  });

  test('undefined fields are left out, not stored as null', async () => {
    const { store, raw } = await setup([]);
    await store.put({ ...createEmail(1), extra: undefined } as Email);

    expect(Object.keys((await raw.findOne({ _id: '1' }))!)).not.toContain('extra');
    expect((await store.get('1'))?.item).toEqual(createEmail(1));
  });

  test('skips writes that change nothing', async () => {
    const { store } = await setup([]);
    await store.put(createEmail(1));

    const result = await store.put(createEmail(1), { skipUnchanged: true });
    expect(result).toEqual({ unchanged: true, record: { item: createEmail(1), v: 1 } });
    expect(await store.getState()).toMatchObject({ seq: 1 });

    const results = await store.writeMany([
      { type: 'put', item: createEmail(1), options: { skipUnchanged: true } },
      { type: 'put', item: createEmail(2), options: { skipUnchanged: true } },
      { type: 'put', item: createEmail(2, { subject: 'Again' }) },
      { type: 'delete', id: '3' },
    ]);
    expect(results).toEqual([
      { unchanged: true, record: { item: createEmail(1), v: 1 } },
      { seq: 2, id: '2', old: null, new: { item: createEmail(2), v: 2 } },
      {
        seq: 3,
        id: '2',
        old: { item: createEmail(2), v: 2 },
        new: { item: createEmail(2, { subject: 'Again' }), v: 3 },
      },
      null,
    ]);
    expect((await store.get('2'))?.v).toBe(3);
  });

  test('a write after the database was dropped fails clearly, and the next one works with a new epoch', async () => {
    const { store, db } = await setup([]);
    await store.put(createEmail(1));
    const { epoch } = await store.getState();

    await client.db(db).dropDatabase();

    await expect(store.put(createEmail(2))).rejects.toThrow(/meta document/);
    await store.put(createEmail(2));
    const state = await store.getState();
    expect(state.epoch).not.toBe(epoch);
    expect((await store.get('2'))?.item).toEqual(createEmail(2));
  });
});

describe('a dropped database', () => {
  test('servers and clients recover', async () => {
    const { createServer, createPeer, db } = await setup();
    const server = createServer();
    const peer = createPeer(server);
    await synced(peer);

    await client.db(db).dropDatabase();
    await server.put(createEmail(9)).catch(() => server.put(createEmail(9)));

    await vi.waitFor(() => expect(ids(peer.query.get().items)).toEqual(['9']), { timeout: 5000 });
    await server.put(createEmail(10));
    await vi.waitFor(() => expect(ids(peer.query.get().items)).toEqual(['9', '10']), {
      timeout: 5000,
    });
  }, 20_000);
});

describe('filters mean the same in MongoDB and on the client', () => {
  const Doc = z.object({
    id: z.string(),
    name: z.string(),
    size: z.number(),
    starred: z.boolean(),
    modifiedOn: z.date(),
    deletedOn: z.date().nullable().optional(),
    tags: z.array(z.string()),
    owner: z.object({ name: z.string(), address: z.object({ city: z.string() }).nullable() }),
    attachments: z.array(z.object({ name: z.string(), size: z.number() })).optional(),
  });
  type Doc = z.infer<typeof Doc>;
  const docCollection = createCollection({ domain: 'doc', schema: Doc, id: 'id' });

  const docs: Doc[] = Array.from({ length: 24 }, (_, index) => ({
    id: `d${index}`,
    name: ['alpha', 'beta', 'gamma', 'delta'][index % 4]!,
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
    ...(index % 3 === 0
      ? {}
      : {
          attachments: Array.from({ length: index % 3 }, (_unused, n) => ({
            name: n ? 'b.png' : 'a.pdf',
            size: index * (n + 1),
          })),
        }),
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
    define({ name: { $gt: 'b', $lte: 'delta' } }),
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
    define({ tags: { $in: ['urgent', 'private'] } }),
    define({ tags: { $ne: 'work' } }),
    define({ tags: { $nin: ['urgent', 'private'] } }),
    define({ tags: [] }),
    define({ 'owner.name': 'Ann' }),
    define({ 'owner.address.city': { $in: ['Berlin', 'Rome'] } }),
    define({ 'owner.address.city': null }),
    define({ 'owner.address': null }),
    define({ 'owner.address.city': { $ne: 'Paris' } }),
    define({ attachments: { $elemMatch: { name: 'b.png' } } }),
    define({ attachments: { $elemMatch: { name: 'a.pdf', size: { $gt: 100 } } } }),
    define({ attachments: { $exists: false } }),
    define({ $or: [{ name: 'alpha' }, { size: { $gt: 200 } }] }),
    define({ $and: [{ starred: true }, { 'owner.name': 'Bob' }] }),
    define({ $nor: [{ name: 'alpha' }, { tags: 'urgent' }] }),
    define({ $or: [] }),
    define({
      starred: false,
      $or: [{ tags: 'private' }, { $and: [{ size: { $lt: 100 } }, { 'owner.name': 'Ann' }] }],
    }),
    define({ name: undefined, size: { $gt: undefined, $lt: 100 } }),
  ];

  test.each(filters.map((filter) => [JSON.stringify(filter), filter] as const))(
    '%s',
    async (_name, filter) => {
      const db = `cross-state-test-filter-${process.pid}`;
      const store = new MongoStore({ collection: docCollection, client, db });

      if ((await store.getState()).seq === 0) {
        for (const doc of docs) {
          await store.put(doc);
        }
      }

      const fromMongo = (await collect(store.list(filter, null)))
        .map((record) => record.item.id)
        .sort();
      const fromMatcher = docs
        .filter((doc) => matchesFilter(doc, filter))
        .map((doc) => doc.id)
        .sort();

      expect(fromMongo).toEqual(fromMatcher);
    },
  );

  afterAll(async () => {
    await client?.db(`cross-state-test-filter-${process.pid}`).dropDatabase();
  });
});

describe('collections on top of MongoDB', () => {
  test('clients sync, write optimistically and receive live changes', async () => {
    const { store, createServer, createPeer } = await setup();
    const server = createServer();
    const a = createPeer(server);
    const b = createPeer(server, bob);
    await synced(a, b);

    expect(ids(a.query.get().items)).toEqual(['1', '2', '3']);

    const updated = createEmail(1, { subject: 'Updated' });
    await a.client.put(updated);
    await vi.waitFor(() => expect(b.client.getItem('1')).toEqual(updated));
    expect((await store.get('1'))?.item).toEqual(updated);

    await b.client.delete('2');
    await vi.waitFor(() => expect(ids(a.query.get().items)).toEqual(['1', '3']));
    expect(a.client.pending).toEqual([]);
    expect(b.client.pending).toEqual([]);
  });

  test('servers that share a MongoDB collection see each other without a backplane', async () => {
    const { createServer, createPeer } = await setup();
    const serverA = createServer();
    const serverB = createServer();
    const a = createPeer(serverA);
    const b = createPeer(serverB);
    await synced(a, b);

    await a.client.put(createEmail(4, { subject: 'From A' }));
    await serverB.put(createEmail(1, { subject: 'From B' }));
    await serverA.delete('2');

    await vi.waitFor(() => {
      expect(ids(a.query.get().items)).toEqual(['1', '3', '4']);
      expect(ids(b.query.get().items)).toEqual(['1', '3', '4']);
    });
    expect(a.client.getItem('1')?.subject).toBe('From B');
    expect(b.client.getItem('4')?.subject).toBe('From A');
    await vi.waitFor(() => expect(serverA.cursor).toEqual(serverB.cursor));
  });

  test('clients that reconnect are caught up, also by a server that was started later', async () => {
    const { createServer, createPeer } = await setup();
    const serverA = createServer();
    const peer = createPeer(serverA);
    await synced(peer);
    peer.link.disconnect();

    await serverA.put(createEmail(4));
    await serverA.put(createEmail(1, { userId: '9' }));
    await serverA.delete('2');

    const serverB = createServer();
    peer.link.options.accept = (connection) => serverB.connect(connection);
    peer.link.connect();
    await synced(peer);

    expect(ids(peer.query.get().items)).toEqual(['1', '3', '4']);
    expect(peer.client.getItem('1')?.userId).toBe('9');
  });

  test('queries only receive what matches - also when items leave the query', async () => {
    const { createServer, createPeer } = await setup();
    const server = createServer();
    const other = createServer();
    const peer = createPeer(server, alice, false);
    const mine = peer.client.getQuery({ userId: '1' });
    cleanup.push(mine.subscribe(() => undefined));
    await vi.waitFor(() => expect(mine.get().status).toBe('synced'));

    // Changed through another server: The item leaves the query
    await other.put(createEmail(1, { userId: '2' }));
    await other.put(createEmail(5, { userId: '1' }));

    await vi.waitFor(() => expect(ids(mine.get().items)).toEqual(['3', '5']));
  });

  test('rejectStale works across servers', async () => {
    const { createServer, createPeer } = await setup(exampleEmails, { writePolicy: 'rejectStale' });
    const a = createPeer(createServer());
    const b = createPeer(createServer());
    await synced(a, b);

    await a.client.put(createEmail(1, { subject: 'First' }));
    await vi.waitFor(() => expect(b.client.getItem('1')?.subject).toBe('First'));
    await b.client.put(createEmail(1, { subject: 'Second' }));

    // A has not heard of the second change yet when it writes again
    const stale = createPeer(createServer());
    await synced(stale);
    stale.link.disconnect();
    await a.client.put(createEmail(1, { subject: 'Third' })).catch(() => undefined);
    const promise = stale.client.put(createEmail(1, { subject: 'Stale' }));
    stale.link.connect();

    await expect(promise).rejects.toMatchObject({ rejection: { reason: 'conflict' } });
  });
});

describe('changes made directly in MongoDB', () => {
  test('updates by other applications reach clients', async () => {
    const { raw, store, createServer, createPeer } = await setup();
    const peer = createPeer(createServer());
    await synced(peer);

    await raw.updateOne({ _id: '1' }, { $set: { subject: 'Changed in MongoDB' } });

    await vi.waitFor(() => expect(peer.client.getItem('1')?.subject).toBe('Changed in MongoDB'));
    // The change got a version of its own
    expect((await store.get('1'))?.v).toBe(4);
    expect(peer.client.getVersion('1')).toBe(4);
  });

  test('inserts by other applications reach clients', async () => {
    const { raw, createServer, createPeer } = await setup();
    const peer = createPeer(createServer());
    await synced(peer);

    await raw.insertOne({ ...createEmail(7), _id: '7' });

    await vi.waitFor(() => expect(ids(peer.query.get().items)).toEqual(['1', '2', '3', '7']));
    expect(peer.client.getItem('7')).toEqual(createEmail(7));
  });

  test('deletes by other applications reach clients', async () => {
    const { raw, createServer, createPeer } = await setup();
    const peer = createPeer(createServer());
    await synced(peer);

    await raw.deleteOne({ _id: '2' });

    await vi.waitFor(() => expect(ids(peer.query.get().items)).toEqual(['1', '3']));
  });

  test('an item that is changed so that it leaves a query is removed from clients', async () => {
    const { raw, createServer, createPeer } = await setup();
    const peer = createPeer(createServer(), alice, false);
    const mine = peer.client.getQuery({ userId: '1' });
    cleanup.push(mine.subscribe(() => undefined));
    await vi.waitFor(() => expect(mine.get().status).toBe('synced'));

    await raw.updateOne({ _id: '1' }, { $set: { userId: '2' } });
    await raw.updateOne({ _id: '2' }, { $set: { userId: '1' } });

    await vi.waitFor(() => expect(ids(mine.get().items)).toEqual(['2', '3']));
  });

  test('with several servers, a change still only gets one version', async () => {
    const { raw, store, createServer, createPeer } = await setup();
    const a = createPeer(createServer());
    const b = createPeer(createServer());
    const c = createPeer(createServer());
    await synced(a, b, c);

    await raw.updateOne({ _id: '1' }, { $set: { subject: 'Changed in MongoDB' } });

    await vi.waitFor(() => {
      for (const peer of [a, b, c]) {
        expect(peer.client.getItem('1')?.subject).toBe('Changed in MongoDB');
      }
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(await store.getState()).toMatchObject({ seq: 4 });
  });

  test('many changes in a row arrive completely', async () => {
    const { raw, createServer, createPeer } = await setup();
    const peer = createPeer(createServer());
    await synced(peer);

    for (let index = 0; index < 20; index++) {
      await raw.updateOne({ _id: '1' }, { $set: { subject: `Version ${index}` } });
    }
    await raw.insertMany(
      Array.from({ length: 5 }, (_, index) => ({
        ...createEmail(10 + index),
        _id: String(10 + index),
      })),
    );
    await raw.deleteMany({ _id: { $in: ['2', '3'] } });

    await vi.waitFor(
      () => {
        expect(peer.client.getItem('1')?.subject).toBe('Version 19');
        expect(ids(peer.query.get().items)).toEqual(['1', '10', '11', '12', '13', '14']);
      },
      { timeout: 10_000 },
    );
  });
});

describe('without pre-images', () => {
  test('the store refuses to work if they are not enabled and it may not enable them', async () => {
    const { db } = await setup([]);
    await client.db(db).createCollection('plain');

    const store = new MongoStore({
      collection: emailCollection,
      client,
      db,
      name: 'plain',
      setup: false,
    });

    await expect(store.getState()).rejects.toThrow(
      'Pre- and post-images are not enabled for the collection "plain"',
    );

    // Once the collection is prepared, the same setting works
    await client
      .db(db)
      .command({ collMod: 'plain', changeStreamPreAndPostImages: { enabled: true } });

    const prepared = new MongoStore({
      collection: emailCollection,
      client,
      db,
      name: 'plain',
      setup: false,
    });
    expect(await prepared.getState()).toMatchObject({ seq: 0 });
  });

  test('if they get lost at runtime, clients still lose items that have left their query', async () => {
    const { db, createServer, createPeer } = await setup();
    const server = createServer();
    const other = createServer();
    const peer = createPeer(server, alice, false);
    const mine = peer.client.getQuery({ userId: '1' });
    cleanup.push(mine.subscribe(() => undefined));
    await vi.waitFor(() => expect(mine.get().status).toBe('synced'));

    await client
      .db(db)
      .command({ collMod: 'email', changeStreamPreAndPostImages: { enabled: false } });

    // Changed through another server, which this one only learns about from the change stream
    await other.put(createEmail(1, { userId: '2' }));

    await vi.waitFor(() => expect(ids(mine.get().items)).toEqual(['3']), { timeout: 5000 });
  });
});

describe('convergence with MongoDB', () => {
  /** Random writes by clients, servers and directly in MongoDB, with random connection losses - on two servers. */
  test.each(['mongo-1', 'mongo-2', 'mongo-3'])(
    '%s',
    async (seed) => {
      const random = seedrandom(seed);
      const int = (max: number) => Math.floor(random() * max);
      const randomEmail = () =>
        createEmail(int(15), { userId: String(1 + int(3)), subject: `Subject ${int(1000)}` });

      const { raw, store, createServer, createPeer } = await setup(
        Array.from({ length: 8 }, (_, index) =>
          createEmail(index, { userId: String(1 + (index % 3)) }),
        ),
        { changelogSize: 3 },
      );
      const servers = [createServer(), createServer()];
      const filters: Filter<Email>[] = [{}, { userId: '1' }, { userId: { $in: ['2', '3'] } }];
      const peers = Array.from({ length: 4 }, (_, index) => {
        const peer = createPeer(servers[index % 2]!, alice, false);
        const query = peer.client.getQuery(filters[index % filters.length]!);
        cleanup.push(query.subscribe(() => undefined));
        return { ...peer, query, filter: filters[index % filters.length]! };
      });

      for (let step = 0; step < 80; step++) {
        const peer = peers[int(peers.length)]!;
        const action = int(100);

        if (action < 30) {
          void peer.client.put(randomEmail()).catch(() => undefined);
        } else if (action < 40) {
          void peer.client.delete(String(int(15))).catch(() => undefined);
        } else if (action < 55) {
          await servers[int(2)]!.put(randomEmail());
        } else if (action < 65) {
          const { id, ...fields } = randomEmail();
          await raw.updateOne({ _id: id }, { $set: fields });
        } else if (action < 72) {
          await raw.deleteOne({ _id: String(int(15)) });
        } else if (action < 78) {
          const email = randomEmail();
          await raw.updateOne({ _id: email.id }, { $setOnInsert: email }, { upsert: true });
        } else if (action < 90) {
          if (peer.link.isConnected) {
            peer.link.disconnect();
          } else {
            peer.link.connect();
          }
        }

        if (int(3) === 0) {
          await new Promise((resolve) => setTimeout(resolve, int(15)));
        }
      }

      for (const peer of peers) {
        peer.link.connect();
      }

      await vi.waitFor(
        async () => {
          const all = (await collect(store.list({}, null))).map((record) => record.item);

          for (const peer of peers) {
            expect(peer.client.pending).toEqual([]);
            expect(peer.query.get().status).toBe('synced');
            expect(sortById(peer.query.get().items)).toEqual(
              sortById(all.filter((item) => matchesFilter(item, peer.filter))),
            );
          }
        },
        { timeout: 15_000, interval: 100 },
      );
    },
    60_000,
  );
});
