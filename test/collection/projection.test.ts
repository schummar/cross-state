import { settle } from './fixtures';
import { CollectionRejectError, createClientCollection } from '@collection/client';
import { decodeMessages } from '@collection/codec';
import { createCollection, createProjection } from '@collection/collection';
import type { ServerConnection } from '@collection/connection';
import { DirectConnection } from '@collection/directConnection';
import { InMemoryStore } from '@collection/inMemoryStore';
import type { CollectionDownMessage } from '@collection/protocol';
import { ServerCollection, type ServerCollectionOptions } from '@collection/server';
import { filterSchema } from '@collection/zod';
import { describe, expect, test, vi } from 'vite-plus/test';
import { z } from 'zod';

interface User {
  id: string;
  isAdmin?: boolean;
}

const Account = z.object({
  id: z.string(),
  name: z.string(),
  ownerId: z.string(),
  secret: z.object({ pin: z.string() }),
});
type Account = z.infer<typeof Account>;

const accountCollection = createCollection({
  domain: 'account',
  schema: Account,
  filter: filterSchema(Account),
  id: 'id',
  authorizeRead: 'disallow-all',
  authorizeWrite: 'disallow-all',
});

const Summary = Account.omit({ secret: true, ownerId: true });

/** Without a `project` function: The stored item is parsed with the schema */
const accountSummary = createProjection(accountCollection, {
  domain: 'accountSummary',
  schema: Summary,
  authorizeRead: (user: User) => (user.isAdmin ? true : { ownerId: user.id }),
  authorizeWrite: ({ oldItem, newItem }, user: User) =>
    !!user.isAdmin || (oldItem?.ownerId === user.id && newItem?.ownerId === user.id),
});

const WithSecret = Account.omit({ ownerId: true }).extend({
  secret: z.union([z.object({ pin: z.string() }), z.object({})]),
});

/** With `project` and `merge`: Admins see the secret, everybody else an empty object */
const accountWithSecret = createProjection(accountCollection, {
  domain: 'accountWithSecret',
  schema: WithSecret,
  project: (item, user: User) => ({ ...item, secret: user.isAdmin ? item.secret : {} }),
  merge: (item, projection, user: User) => ({
    ...item!,
    ...projection,
    ownerId: item?.ownerId ?? user.id,
    secret: user.isAdmin ? (projection.secret as Account['secret']) : item!.secret,
  }),
  authorizeWrite: 'allow-all',
});

const accounts: Account[] = [
  { id: '1', name: 'Alice main', ownerId: 'alice', secret: { pin: '1111' } },
  { id: '2', name: 'Bob main', ownerId: 'bob', secret: { pin: '2222' } },
  { id: '3', name: 'Alice savings', ownerId: 'alice', secret: { pin: '3333' } },
];

const alice: User = { id: 'alice' };
const admin: User = { id: 'admin', isAdmin: true };

function setup(options: Partial<ServerCollectionOptions<typeof accountCollection>> = {}) {
  const store = new InMemoryStore({ collection: accountCollection, initialData: accounts });
  const server = new ServerCollection({
    collection: accountCollection,
    store,
    projections: [accountSummary, accountWithSecret],
    ...options,
  });

  function connect<T extends typeof accountSummary | typeof accountWithSecret>(
    collection: T,
    user: User = alice,
  ) {
    const link = new DirectConnection<User>({
      user,
      accept: (connection: ServerConnection<User>) => {
        server.connect(connection);
      },
    });
    const received = vi.spyOn(link.client, 'receive');
    const client = createClientCollection({ collection, connection: link.client });
    const receivedOps = (...ops: CollectionDownMessage[0][]) =>
      received.mock.calls
        .flatMap(([, messages]) => decodeMessages(messages))
        .filter((message) => ops.includes(message[0]));

    return { link, client, received, receivedOps };
  }

  return { store, server, connect };
}

describe('reads', () => {
  test('clients get the projected items - and only those they may read', async () => {
    const { connect } = setup();
    const { client } = connect(accountSummary);

    const items = await client.get({});
    expect(items.toSorted((a, b) => a.id.localeCompare(b.id))).toEqual([
      { id: '1', name: 'Alice main' },
      { id: '3', name: 'Alice savings' },
    ]);
  });

  test('the base collection stays closed', async () => {
    const { server } = setup();
    const link = new DirectConnection<User>({ user: admin, accept: (c) => server.connect(c) });
    const client = createClientCollection({
      collection: accountCollection,
      connection: link.client,
    });
    const query = client.getQuery({});
    using _ = query.subscribe(() => undefined);
    await settle();

    expect(query.get().error).toBeDefined();
  });

  test('a project function decides per user', async () => {
    const { connect } = setup();
    const user = connect(accountWithSecret, alice);
    const boss = connect(accountWithSecret, admin);

    expect((await user.client.get({ id: '1' }))[0]?.secret).toEqual({});
    expect((await boss.client.get({ id: '1' }))[0]?.secret).toEqual({ pin: '1111' });
  });

  test('hidden fields can not be probed with filters', async () => {
    const { connect } = setup();
    const { client, receivedOps } = connect(accountWithSecret, alice);

    // Matches the stored item, but not what alice gets to see. The server must not even send it - the client would filter it out anyway.
    expect(await client.get({ 'secret.pin': '1111' } as any)).toEqual([]);
    expect(await client.get({ ownerId: 'alice' } as any)).toEqual([]);
    expect(receivedOps('update', 'patch')).toEqual([]);
  });

  test('filters have to fit the base collection as well', async () => {
    const { connect } = setup();
    const { client } = connect(accountSummary);
    const query = client.getQuery({ name: 1 } as any);
    using _ = query.subscribe(() => undefined);
    await settle();

    expect(String(query.get().error)).toMatch(/Invalid query/);
  });

  test('changes are projected, too - a change of hidden fields only moves the version on', async () => {
    const { server, connect } = setup();
    const { client, receivedOps } = connect(accountSummary);
    const query = client.getQuery({});
    using _ = query.subscribe(() => undefined);
    await settle();
    receivedOps().length = 0;

    await server.update('1', { name: 'Alice checking' });
    await server.update('1', { secret: { pin: '9999' } });
    await settle();

    const changes = receivedOps('update', 'patch');
    expect(changes.slice(-2)).toEqual([
      ['patch', '1', [['name', 'Alice checking']], expect.any(Number), expect.any(Number)],
      ['patch', '1', [], expect.any(Number), expect.any(Number)],
    ]);
    expect(client.getItem('1')).toEqual({ id: '1', name: 'Alice checking' });
    expect(client.getVersion('1')).toBe((await server.store.get('1'))!.v);
    expect(JSON.stringify(changes)).not.toContain('9999');
  });

  test('items that leave what a user may see are removed', async () => {
    const { server, connect } = setup();
    const { client } = connect(accountSummary);
    const query = client.getQuery({});
    using _ = query.subscribe(() => undefined);
    await settle();

    await server.update('3', { ownerId: 'bob' });
    await settle();

    expect(query.get().items.map((item) => item.id)).toEqual(['1']);
  });

  test('clients that reconnect are caught up with projected items', async () => {
    const { server, connect } = setup();
    const { client, link, receivedOps } = connect(accountSummary);
    const query = client.getQuery({});
    using _ = query.subscribe(() => undefined);
    await settle();

    link.disconnect();
    await server.update('1', { name: 'Changed' });
    await server.update('2', { ownerId: 'alice' });
    link.connect();
    await settle();

    expect(query.get().items.toSorted((a, b) => a.id.localeCompare(b.id))).toEqual([
      { id: '1', name: 'Changed' },
      { id: '2', name: 'Bob main' },
      { id: '3', name: 'Alice savings' },
    ]);
    expect(JSON.stringify(receivedOps('update', 'patch'))).not.toContain('pin');
  });

  test('revalidation compares what the client gets to see', async () => {
    const { connect } = setup({ verify: 'content' });
    const { client, receivedOps } = connect(accountWithSecret, alice);
    const query = client.getQuery({});
    using _ = query.subscribe(() => undefined);
    await settle();
    const before = query.get().items;

    client.resync();
    await settle();

    // The fingerprints fit, no need to compare item by item
    expect(receivedOps('diff')).toEqual([]);
    expect(query.get().status).toBe('synced');
    expect(query.get().items).toEqual(before);
  });
});

describe('writes', () => {
  test('partial updates leave hidden fields alone', async () => {
    const { store, connect } = setup();
    const { client } = connect(accountSummary);
    await client.get({});

    await client.update('1', { name: 'Renamed' });

    expect((await store.get('1'))?.item).toEqual({
      id: '1',
      name: 'Renamed',
      ownerId: 'alice',
      secret: { pin: '1111' },
    });
    expect(client.getItem('1')).toEqual({ id: '1', name: 'Renamed' });
  });

  test('a put replaces only what the client gets to see - nothing else gets through', async () => {
    const { store, connect } = setup();
    const { client } = connect(accountSummary);
    await client.get({});

    await client.put({ id: '1', name: 'Put', ownerId: 'mallory', secret: { pin: '0' } } as any);

    expect((await store.get('1'))?.item).toEqual({
      id: '1',
      name: 'Put',
      ownerId: 'alice',
      secret: { pin: '1111' },
    });
  });

  test('merge puts the projection back together', async () => {
    const { store, connect } = setup();
    const user = connect(accountWithSecret, alice);
    const boss = connect(accountWithSecret, admin);
    await user.client.get({});
    await boss.client.get({});

    await user.client.update('1', { name: 'By alice', secret: { pin: '0000' } });
    expect((await store.get('1'))?.item.secret).toEqual({ pin: '1111' });
    expect((await store.get('1'))?.item.name).toBe('By alice');

    await boss.client.update('1', { secret: { pin: '4242' } });
    expect((await store.get('1'))?.item.secret).toEqual({ pin: '4242' });
  });

  test('new items have to be complete after merging', async () => {
    const { store, connect } = setup();
    const summary = connect(accountSummary);
    const withSecret = connect(accountWithSecret, admin);

    // The default merge can't fill in the hidden fields
    await expect(summary.client.put({ id: '4', name: 'New' })).rejects.toBeInstanceOf(
      CollectionRejectError,
    );
    expect(await store.get('4')).toBe(null);

    await withSecret.client.put({ id: '4', name: 'New', secret: { pin: '4444' } });
    expect((await store.get('4'))?.item).toEqual({
      id: '4',
      name: 'New',
      ownerId: 'admin',
      secret: { pin: '4444' },
    });
  });

  test('authorizeWrite sees the stored items', async () => {
    const { store, connect } = setup();
    const { client } = connect(accountSummary);
    await client.get({});

    // Bob's account: alice can't see it, and she can't write it either
    await expect(client.update('2', { name: 'Mine now' })).rejects.toBeInstanceOf(
      CollectionRejectError,
    );
    await expect(client.put({ id: '2', name: 'Mine now' })).rejects.toBeInstanceOf(
      CollectionRejectError,
    );
    expect((await store.get('2'))?.item.name).toBe('Bob main');
  });
});

test('projections have to belong to the collection', () => {
  const other = createCollection({ domain: 'other', schema: Account, id: 'id' });

  expect(
    () =>
      new ServerCollection({
        collection: other,
        store: new InMemoryStore({ collection: other }),
        projections: [accountSummary as any],
      }),
  ).toThrow(/not a projection/);
});
