import { alice, bob, settle, type User } from './fixtures';
import {
  applyChangeOps,
  diffChangeOps,
  mergeChangeOps,
  toChangeOps,
  type ChangeOp,
} from '@collection/changes';
import { createClientCollection, type ClientCollectionOptions } from '@collection/client';
import { decodeMessages } from '@collection/codec';
import { createCollection } from '@collection/collection';
import { DirectConnection } from '@collection/directConnection';
import { InMemoryStore } from '@collection/inMemoryStore';
import { ServerCollection, type ServerCollectionOptions } from '@collection/server';
import { describe, expect, test, vi } from 'vite-plus/test';
import { z } from 'zod';

type Todo = z.infer<typeof Todo>;
const Todo = z.object({
  id: z.string(),
  owner: z.string(),
  title: z.string(),
  done: z.boolean(),
  note: z.string().optional(),
  due: z.date().optional(),
  details: z
    .object({
      color: z.string(),
      tags: z.array(z.string()),
      location: z.object({ city: z.string(), zip: z.string().optional() }).optional(),
    })
    .optional(),
});

const todos = createCollection({
  domain: 'todo',
  schema: Todo,
  id: 'id',
  // Nobody may take a todo away from its owner
  authorizeWrite: ({ oldItem, newItem }, user: User) =>
    (!oldItem || oldItem.owner === user.id) && (!newItem || newItem.owner === user.id),
});

const initial: Todo[] = [
  { id: '1', owner: '1', title: 'One', done: false, details: { color: 'red', tags: ['a'] } },
  { id: '2', owner: '1', title: 'Two', done: false, note: 'Note' },
  { id: '3', owner: '2', title: 'Three', done: true },
];

function setup(serverOptions: Partial<ServerCollectionOptions<typeof todos>> = {}, delay = 0) {
  const store = new InMemoryStore({ collection: todos, initialData: initial });
  const server = new ServerCollection({ collection: todos, store, ...serverOptions });

  function createPeer(
    user: User = alice,
    options: Partial<ClientCollectionOptions<typeof todos>> = {},
  ) {
    const link = new DirectConnection<User>({
      user,
      delay,
      accept: (connection) => server.connect(connection),
    });
    const sent = vi.spyOn(link.client, 'send');
    const client = createClientCollection({
      collection: todos,
      connection: link.client,
      ...options,
    });
    const query = client.getQuery({});
    query.subscribe(() => undefined);

    return {
      link,
      client,
      query,
      writes: () =>
        sent.mock.calls
          .flatMap(([, messages]) => decodeMessages(messages))
          .filter((message) => ['put', 'update', 'delete'].includes(message[0]))
          .map((message: any) => [message[0], message[2]?.ops ?? message[2]]),
    };
  }

  return { store, server, createPeer };
}

const loaded = (peer: ReturnType<ReturnType<typeof setup>['createPeer']>) =>
  vi.waitFor(() => expect(peer.client.items).toHaveLength(3));

describe('change helpers', () => {
  test('applyChangeOps sets and removes fields without touching the original', () => {
    const item = { a: 1, b: { c: 2, d: { e: 3 } }, f: 4 };
    const frozen = structuredClone(item);
    const result = applyChangeOps(item, [['a', 10], ['b.d.e', 30], ['b.x.y', 1], ['f']]);

    expect(result).toEqual({ a: 10, b: { c: 2, d: { e: 30 }, x: { y: 1 } } });
    expect(item).toEqual(frozen);
  });

  test('applyChangeOps refuses paths through arrays, values and prototypes', () => {
    expect(() => applyChangeOps({ a: [{ b: 1 }] }, [['a.0.b', 2]])).toThrow();
    expect(() => applyChangeOps({ a: 'text' }, [['a.b', 2]])).toThrow();
    expect(() => applyChangeOps({ a: new Date() }, [['a.b', 2]])).toThrow();
    expect(() => applyChangeOps({}, [['__proto__.polluted', true]])).toThrow();
    expect(() => applyChangeOps({}, [['a..b', true]])).toThrow();
    expect(({} as any).polluted).toBe(undefined);
  });

  test('toChangeOps and diffChangeOps', () => {
    expect(toChangeOps({ a: 1, 'b.c': undefined, d: null })).toEqual([
      ['a', 1],
      ['b.c'],
      ['d', null],
    ]);
    expect(
      diffChangeOps({ a: 1, b: { c: 1 }, d: 1, e: 1 }, { a: 1, b: { c: 2 }, e: undefined, f: 1 }),
    ).toEqual([['b', { c: 2 }], ['d'], ['e'], ['f', 1]]);
  });

  test('mergeChangeOps drops what later steps override', () => {
    const merged = mergeChangeOps(
      [
        ['a', 1],
        ['b.c', 1],
        ['b.d', 1],
        ['e', { f: 1 }],
      ],
      [
        ['a', 2],
        ['b', { x: 1 }],
        ['e.f', 2],
      ],
    );

    expect(merged).toEqual([
      ['e', { f: 1 }],
      ['a', 2],
      ['b', { x: 1 }],
      ['e.f', 2],
    ]);

    // Same result as applying them one after the other
    const item = { a: 0, b: { c: 0 }, e: {} };
    const ops: ChangeOp[][] = [
      [
        ['a', 1],
        ['b.c', 1],
        ['b.d', 1],
        ['e', { f: 1 }],
      ],
      [
        ['a', 2],
        ['b', { x: 1 }],
        ['e.f', 2],
      ],
    ];
    expect(applyChangeOps(item, merged)).toEqual(
      applyChangeOps(applyChangeOps(item, ops[0]!), ops[1]!),
    );
  });
});

describe('partial updates', () => {
  test('only the given fields are sent and changed', async () => {
    const { store, createPeer } = setup();
    const peer = createPeer();
    const other = createPeer();
    await loaded(peer);
    await loaded(other);

    const promise = peer.client.update('1', { title: 'Changed', done: true });
    // Visible at once
    expect(peer.client.getItem('1')).toMatchObject({ title: 'Changed', done: true, owner: '1' });

    await promise;
    await settle();
    expect(peer.writes()).toEqual([
      [
        'update',
        [
          ['title', 'Changed'],
          ['done', true],
        ],
      ],
    ]);
    expect(store.get('1')?.item).toEqual({ ...initial[0], title: 'Changed', done: true });
    expect(other.client.getItem('1')).toEqual({ ...initial[0], title: 'Changed', done: true });
    expect(peer.client.pending).toEqual([]);
  });

  test('two clients changing different fields at the same time both keep their change', async () => {
    const { store, createPeer } = setup({}, 5);
    const a = createPeer();
    const b = createPeer();
    await loaded(a);
    await loaded(b);

    await Promise.all([
      a.client.update('1', { title: 'By A' }),
      b.client.update('1', { done: true }),
    ]);
    await vi.waitFor(() => {
      expect(a.client.getItem('1')).toMatchObject({ title: 'By A', done: true });
      expect(b.client.getItem('1')).toMatchObject({ title: 'By A', done: true });
    });
    expect(store.get('1')?.item).toMatchObject({ title: 'By A', done: true });
  });

  test('while an update is pending, changes of others to other fields show through', async () => {
    const { server, createPeer } = setup();
    const peer = createPeer();
    await loaded(peer);
    peer.link.disconnect();

    void peer.client.update('1', { title: 'Mine' });
    peer.link.connect();
    // Arrives before the confirmation of the own change
    const theirs = server.update('1', { done: true });
    await vi.waitFor(() =>
      expect(peer.client.getItem('1')).toMatchObject({ title: 'Mine', done: true }),
    );
    await theirs;
    await vi.waitFor(() => expect(peer.client.pending).toEqual([]));
    expect(peer.client.getItem('1')).toMatchObject({ title: 'Mine', done: true });
  });

  test('nested fields in dot notation, removing fields, values with types', async () => {
    const { store, createPeer } = setup();
    const peer = createPeer();
    await loaded(peer);
    const due = new Date('2027-01-01');

    await peer.client.update('1', {
      'details.color': 'blue',
      'details.location': { city: 'Berlin' },
    });
    await peer.client.update('1', { 'details.location.zip': '10115', due });
    await peer.client.update('2', { note: undefined });

    expect(store.get('1')?.item).toEqual({
      ...initial[0],
      due,
      details: { color: 'blue', tags: ['a'], location: { city: 'Berlin', zip: '10115' } },
    });
    expect(store.get('1')?.item.due).toBeInstanceOf(Date);
    expect(store.get('2')?.item).toEqual({ id: '2', owner: '1', title: 'Two', done: false });
    expect('note' in store.get('2')!.item).toBe(false);
  });

  test('a function gets the item and only the fields that differ are sent', async () => {
    const { store, createPeer } = setup();
    const peer = createPeer();
    await loaded(peer);

    await peer.client.update('2', (item) => ({ ...item, done: !item.done, note: undefined }));
    expect(peer.writes()).toEqual([['update', [['done', true], ['note']]]]);
    expect(store.get('2')?.item).toEqual({ id: '2', owner: '1', title: 'Two', done: true });

    // Nothing to do
    await peer.client.update('2', (item) => ({ ...item }));
    expect(peer.writes()).toHaveLength(1);

    await expect(peer.client.update('99', (item) => item)).rejects.toThrow('not known locally');
  });

  test('the result has to be valid', async () => {
    const { store, createPeer } = setup();
    const peer = createPeer();
    await loaded(peer);

    await expect(peer.client.update('1', { title: 5 as any })).rejects.toMatchObject({
      rejection: { type: 'update', id: '1', reason: 'invalid', changes: [['title', 5]] },
    });
    await expect(peer.client.update('1', { title: undefined as any })).rejects.toMatchObject({
      rejection: { reason: 'invalid' },
    });
    await expect(peer.client.update('1', { id: '9' })).rejects.toMatchObject({
      rejection: { reason: 'invalid' },
    });
    // Can be told locally
    await expect(peer.client.update('1', { 'title.x': 1 } as any)).rejects.toThrow();
    await settle();
    expect(store.get('1')?.item).toEqual(initial[0]);
    expect(store.get('9')).toBe(null);
    expect(peer.client.getItem('1')).toEqual(initial[0]);
  });

  test('write authorization sees the old and the resulting item', async () => {
    const { store, createPeer } = setup();
    const peer = createPeer(bob);
    await loaded(peer);

    // Not his
    await expect(peer.client.update('1', { done: true })).rejects.toMatchObject({
      rejection: { reason: 'forbidden' },
    });
    // His, but he may not give it away
    await expect(peer.client.update('3', { owner: '1' })).rejects.toMatchObject({
      rejection: { reason: 'forbidden' },
    });
    await peer.client.update('3', { title: 'Fine' });
    expect(store.get('1')?.item.done).toBe(false);
    expect(store.get('3')?.item).toMatchObject({ owner: '2', title: 'Fine' });
  });

  test('an item that does not exist anymore can not be updated', async () => {
    const { server, store, createPeer } = setup();
    const peer = createPeer();
    await loaded(peer);
    peer.link.disconnect();
    await server.delete('1');

    const promise = peer.client.update('1', { done: true });
    peer.link.connect();
    await expect(promise).rejects.toMatchObject({ rejection: { reason: 'conflict' } });
    await settle();
    expect(store.get('1')).toBe(null);
    expect(peer.client.getItem('1')).toBe(undefined);

    // Deleted locally
    void peer.client.delete('2');
    await expect(peer.client.update('2', { done: true })).rejects.toThrow('deleted');
  });

  test('an update that changes nothing is confirmed without a new version', async () => {
    const { store, createPeer } = setup();
    const peer = createPeer();
    await loaded(peer);
    const before = store.get('1')!.v;

    await peer.client.update('1', { title: 'One', 'details.color': 'red' });
    expect(store.get('1')!.v).toBe(before);
  });

  test('rejectStale: an update based on an outdated item is refused', async () => {
    const { server, store, createPeer } = setup({ writePolicy: 'rejectStale' });
    const peer = createPeer();
    await loaded(peer);
    peer.link.disconnect();
    await server.update('1', { done: true });

    const promise = peer.client.update('1', { title: 'Late' });
    peer.link.connect();
    await expect(promise).rejects.toMatchObject({ rejection: { reason: 'conflict' } });
    expect(store.get('1')?.item).toMatchObject({ title: 'One', done: true });

    await settle();
    await peer.client.update('1', { title: 'Now' });
    await peer.client.update('1', { 'details.color': 'green' });
    expect(store.get('1')?.item).toMatchObject({
      title: 'Now',
      done: true,
      details: { color: 'green' },
    });
  });

  test('the server can update as well', async () => {
    const { server, store, createPeer } = setup();
    const peer = createPeer();
    await loaded(peer);

    expect((await server.update('1', { 'details.color': 'black', note: 'x' }))?.item).toMatchObject(
      {
        note: 'x',
        details: { color: 'black', tags: ['a'] },
      },
    );
    expect(await server.update('99', { done: true })).toBe(null);
    await settle();
    expect(peer.client.getItem('1')).toEqual(store.get('1')?.item);
  });
});

describe('partial updates in the queue', () => {
  test('updates to the same item are merged field by field', async () => {
    const { store, createPeer } = setup({}, 5);
    const peer = createPeer();
    await loaded(peer);

    const all = [
      peer.client.update('1', { title: 'a' }),
      // The first one is on its way, the rest becomes one
      peer.client.update('1', { title: 'b' }),
      peer.client.update('1', { done: true }),
      peer.client.update('1', { title: 'c', 'details.color': 'blue' }),
    ];
    expect(peer.client.getItem('1')).toMatchObject({
      title: 'c',
      done: true,
      details: { color: 'blue' },
    });
    expect(peer.client.pending).toEqual([
      { type: 'update', id: '1' },
      { type: 'update', id: '1' },
    ]);

    await Promise.all(all);
    expect(peer.writes()).toEqual([
      ['update', [['title', 'a']]],
      [
        'update',
        [
          ['done', true],
          ['title', 'c'],
          ['details.color', 'blue'],
        ],
      ],
    ]);
    expect(store.get('1')?.item).toMatchObject({
      title: 'c',
      done: true,
      details: { color: 'blue', tags: ['a'] },
    });
  });

  test('an update after a put folds into the put, a put or delete after an update replaces it', async () => {
    const { store, createPeer } = setup();
    const peer = createPeer();
    await loaded(peer);
    peer.link.disconnect();

    const all = [
      peer.client.put({ id: '7', owner: '1', title: 'New', done: false }),
      peer.client.update('7', { done: true }),
      peer.client.update('1', { title: 'x' }),
      peer.client.put({ ...initial[0]!, title: 'Replaced' }),
      peer.client.update('2', { title: 'x' }),
      peer.client.delete('2'),
    ];
    expect(peer.client.getItem('7')).toMatchObject({ title: 'New', done: true });
    expect(peer.client.pending).toEqual([
      { type: 'put', id: '7' },
      { type: 'put', id: '1' },
      { type: 'delete', id: '2' },
    ]);

    peer.link.connect();
    await Promise.all(all);
    expect(store.get('7')?.item).toEqual({ id: '7', owner: '1', title: 'New', done: true });
    expect(store.get('1')?.item.title).toBe('Replaced');
    expect(store.get('2')).toBe(null);
  });

  test('pending updates survive a reload and are applied to the item again', async () => {
    const { TestStorage } = await import('./fixtures');
    const storage = new TestStorage();
    const { store, createPeer } = setup();
    const first = createPeer(alice, { storage: storage as any, persistPending: true });
    await loaded(first);
    first.link.disconnect();
    void first.client.update('1', { title: 'Offline', 'details.color': 'blue' });
    await first.client.flushStorage();
    first.client.dispose();

    const peer = createPeer(alice, { storage: storage as any, persistPending: true });
    await vi.waitFor(() =>
      expect(peer.client.getItem('1')).toMatchObject({
        title: 'Offline',
        details: { color: 'blue', tags: ['a'] },
      }),
    );
    await vi.waitFor(() => expect(peer.client.pending).toEqual([]));
    expect(store.get('1')?.item).toMatchObject({ title: 'Offline', details: { color: 'blue' } });
  });

  test('types: only fields and paths of the item with fitting values are accepted', () => {
    const { createPeer } = setup();
    const { client } = createPeer();

    const check = () => {
      void client.update('1', { title: 'x', done: true, note: undefined });
      void client.update('1', { 'details.color': 'x', 'details.location.city': 'x' });
      // @ts-expect-error unknown field
      void client.update('1', { nope: 1 });
      // @ts-expect-error wrong type
      void client.update('1', { done: 'yes' });
      // @ts-expect-error unknown path
      void client.update('1', { 'details.nope': 1 });
      // @ts-expect-error wrong type at path
      void client.update('1', { 'details.color': 1 });
      // @ts-expect-error required fields can't be removed
      void client.update('1', { title: undefined });
    };

    expect(check).toBeTypeOf('function');
  });
});
