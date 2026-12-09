import {
  alice,
  bob,
  createEmail,
  Email,
  emailCollection,
  exampleEmails,
  InMemoryBackplane,
  privateEmailCollection,
  settle,
  setup,
  sortById,
  type User,
} from './fixtures';
import { CollectionRejectError, createClientCollection } from '@collection/client';
import { createCollection } from '@collection/collection';
import { DirectConnection } from '@collection/directConnection';
import { InMemoryStore } from '@collection/inMemoryStore';
import { ServerCollection, ServerCollectionHub } from '@collection/server';
import { afterEach, describe, expect, test, vi } from 'vite-plus/test';

const ids = (items: Iterable<{ id: string }>) => sortById(items).map((x) => x.id);

describe('optimistic updates', () => {
  test('local item is updated immediately when update is called', async () => {
    const { createPeer } = setup();
    const peer = createPeer();
    const query = peer.client.getQuery({});
    const listener = vi.fn();
    using _ = query.subscribe((state) => listener(state.items.find((x) => x.id === '1')?.subject));
    await settle();
    listener.mockClear();

    void peer.client.put(createEmail(1, { subject: 'Updated' }));

    expect(peer.client.getItem('1')?.subject).toBe('Updated');
    expect(query.get().items.find((x) => x.id === '1')?.subject).toBe('Updated');
    expect(listener.mock.calls).toEqual([['Updated']]);
    expect(peer.client.pending).toEqual([{ type: 'put', id: '1' }]);
  });

  test('local item is removed immediately when delete is called', async () => {
    const { createPeer } = setup();
    const peer = createPeer();
    const query = peer.client.getQuery({});
    using _ = query.subscribe(() => undefined);
    await settle();

    void peer.client.delete('1');

    expect(peer.client.getItem('1')).toBe(undefined);
    expect(ids(query.get().items)).toEqual(['2', '3']);
    expect(ids(peer.client.items)).toEqual(['2', '3']);
  });

  test('new items show up in matching queries immediately', async () => {
    const { createPeer } = setup();
    const peer = createPeer();
    const mine = peer.client.getQuery({ userId: '1' });
    const others = peer.client.getQuery({ userId: '2' });
    using _1 = mine.subscribe(() => undefined);
    using _2 = others.subscribe(() => undefined);
    await settle();

    void peer.client.put(createEmail(4));

    expect(ids(mine.get().items)).toEqual(['1', '3', '4']);
    expect(ids(others.get().items)).toEqual(['2']);
  });

  test('an item moves between queries immediately', async () => {
    const { createPeer } = setup();
    const peer = createPeer();
    const mine = peer.client.getQuery({ userId: '1' });
    const others = peer.client.getQuery({ userId: '2' });
    using _1 = mine.subscribe(() => undefined);
    using _2 = others.subscribe(() => undefined);
    await settle();

    void peer.client.put(createEmail(1, { userId: '2' }));

    expect(ids(mine.get().items)).toEqual(['3']);
    expect(ids(others.get().items)).toEqual(['1', '2']);
  });

  test('the server confirms the change and all other clients receive it', async () => {
    const { createPeer, store } = setup();
    const peer = createPeer();
    const other = createPeer(bob);
    using _1 = peer.client.getQuery({}).subscribe(() => undefined);
    using _2 = other.client.getQuery({}).subscribe(() => undefined);
    await settle();
    peer.clear();

    const updated = createEmail(1, { subject: 'Updated' });
    await peer.client.put(updated);
    await settle();

    expect(store.get('1')).toEqual({ item: updated, v: 4 });
    // Only what has changed - the client has the previous version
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
      ['ack', [peer.client.clientId, 1], 4],
    ]);
    expect(peer.client.pending).toEqual([]);
    expect(peer.client.getVersion('1')).toBe(4);
    expect(other.client.getItem('1')).toEqual(updated);
  });

  test('deletes are confirmed and forwarded', async () => {
    const { createPeer, store } = setup();
    const peer = createPeer();
    const other = createPeer(bob);
    using _1 = peer.client.getQuery({}).subscribe(() => undefined);
    using _2 = other.client.getQuery({}).subscribe(() => undefined);
    await settle();

    await peer.client.delete('1');
    await settle();

    expect(store.get('1')).toBe(null);
    expect(ids(peer.client.items)).toEqual(['2', '3']);
    expect(ids(other.client.items)).toEqual(['2', '3']);
    expect(peer.client.pending).toEqual([]);
  });

  test('deleting an item that does not exist is fine', async () => {
    const { createPeer } = setup();
    const peer = createPeer();

    await expect(peer.client.delete('nope')).resolves.toBe(undefined);
    expect(peer.client.pending).toEqual([]);
  });

  test('subscribers do not see the item flicker when the confirmation arrives', async () => {
    const { createPeer } = setup();
    const peer = createPeer();
    const query = peer.client.getQuery({});
    const subjects: unknown[] = [];
    using _ = query.subscribe((state) =>
      subjects.push(state.items.find((x) => x.id === '1')?.subject),
    );
    await settle();

    await peer.client.put(createEmail(1, { subject: 'Updated' }));
    await settle();

    expect(subjects).toEqual([undefined, 'Hello 1', 'Updated']);
  });

  test('local update prevails while it is not confirmed, even if other changes arrive', async () => {
    const { createPeer, server } = setup({ connection: { delay: 20 } });
    const peer = createPeer();
    const query = peer.client.getQuery({});
    using _ = query.subscribe(() => undefined);
    await vi.waitFor(() => expect(query.get().status).toBe('synced'));

    await server.put(createEmail(1, { subject: 'From server' }));
    void peer.client.put(createEmail(1, { subject: 'Local' }));
    await new Promise((resolve) => setTimeout(resolve, 30));

    // The server's change has arrived, the confirmation has not
    expect(peer.client.getVersion('1')).toBe(4);
    expect(peer.client.getItem('1')?.subject).toBe('Local');

    await vi.waitFor(() => expect(peer.client.pending).toEqual([]));
    expect(peer.client.getItem('1')?.subject).toBe('Local');
    expect(peer.client.getVersion('1')).toBe(5);
  });

  test('multiple changes to the same item are applied in order', async () => {
    const { createPeer, store } = setup();
    const peer = createPeer();
    using _ = peer.client.getQuery({}).subscribe(() => undefined);
    await settle();

    void peer.client.put(createEmail(1, { subject: 'a' }));
    void peer.client.delete('1');
    void peer.client.put(createEmail(1, { subject: 'b' }));
    const last = peer.client.put(createEmail(1, { subject: 'c' }));

    expect(peer.client.getItem('1')?.subject).toBe('c');
    // The first one is on its way, the others have become one
    expect(peer.client.pending).toHaveLength(2);

    await last;
    await settle();

    expect(store.get('1')?.item.subject).toBe('c');
    expect(peer.client.getItem('1')?.subject).toBe('c');
    expect(peer.client.pending).toEqual([]);
  });

  test('the later update prevails when two clients update the same item at the same time', async () => {
    const { createPeer, store } = setup();
    const peer1 = createPeer();
    const peer2 = createPeer(bob);
    using _1 = peer1.client.getQuery({}).subscribe(() => undefined);
    using _2 = peer2.client.getQuery({}).subscribe(() => undefined);
    await settle();

    void peer1.client.put(createEmail(1, { subject: 'First' }));
    void peer2.client.put(createEmail(1, { subject: 'Second' }));

    expect(peer1.client.getItem('1')?.subject).toBe('First');
    expect(peer2.client.getItem('1')?.subject).toBe('Second');

    await settle();

    expect(store.get('1')?.item.subject).toBe('Second');
    expect(peer1.client.getItem('1')?.subject).toBe('Second');
    expect(peer2.client.getItem('1')?.subject).toBe('Second');
  });

  test('items that are not part of any query disappear after they are confirmed', async () => {
    const { createPeer, store } = setup();
    const peer = createPeer();
    using _ = peer.client.getQuery({ userId: '1' }).subscribe(() => undefined);
    await settle();

    const promise = peer.client.put(createEmail(9, { userId: '2' }));
    expect(peer.client.getItem('9')).toBeDefined();

    await promise;
    expect(store.get('9')).not.toBe(null);
    expect(peer.client.getItem('9')).toBe(undefined);
  });
});

describe('rejected mutations', () => {
  function setupPrivate() {
    const store = new InMemoryStore({
      collection: privateEmailCollection,
      initialData: exampleEmails,
    });
    const server = new ServerCollection({ collection: privateEmailCollection, store });
    const onReject = vi.fn();

    function createPeer(user: User) {
      const link = new DirectConnection<User>({
        user,
        accept: (connection) => server.connect(connection),
      });
      const client = createClientCollection({
        collection: privateEmailCollection,
        connection: link.client,
        onReject,
      });
      return { link, client };
    }

    return { store, server, createPeer, onReject };
  }

  test('a forbidden update is rolled back', async () => {
    const { createPeer, store, onReject } = setupPrivate();
    const { client } = createPeer(alice);
    const query = client.getQuery({});
    using _ = query.subscribe(() => undefined);
    await settle();

    // Trying to hand over an email to another user
    const item = createEmail(1, { userId: '2' });
    const promise = client.put(item);
    expect(client.getItem('1')?.userId).toBe('2');

    await expect(promise).rejects.toThrow(CollectionRejectError);
    await expect(promise).rejects.toMatchObject({
      rejection: { type: 'put', id: '1', reason: 'forbidden', item },
    });

    expect(ids(query.get().items)).toEqual(['1', '3']);
    expect(client.getItem('1')).toEqual(exampleEmails[0]);
    expect(client.pending).toEqual([]);
    expect(store.get('1')?.item).toEqual(exampleEmails[0]);
    expect(onReject).toHaveBeenCalledExactlyOnceWith({
      type: 'put',
      id: '1',
      item,
      reason: 'forbidden',
      message: undefined,
    });
  });

  test("users can not change or delete other users' items", async () => {
    const { createPeer, store } = setupPrivate();
    const { client } = createPeer(alice);

    await expect(client.put(createEmail(2, { userId: '1' }))).rejects.toMatchObject({
      rejection: { reason: 'forbidden' },
    });
    // They can't read the item, so they are not told that it exists: The answer is the same as for an item that is not there
    await expect(client.delete('2')).resolves.toBeUndefined();
    await expect(client.delete('missing')).resolves.toBeUndefined();
    expect(store.get('2')?.item).toEqual(exampleEmails[1]);
  });

  test('a forbidden delete is rolled back', async () => {
    // Everybody reads everything, but only the owner writes
    const collection = createCollection({
      ...privateEmailCollection,
      domain: 'readableEmail',
      authorizeRead: 'allow-all',
    });
    const store = new InMemoryStore({ collection, initialData: exampleEmails });
    const server = new ServerCollection({ collection, store });
    const link = new DirectConnection<User>({
      user: alice,
      accept: (connection) => server.connect(connection),
    });
    const reader = createClientCollection({ collection, connection: link.client });
    using _ = reader.getQuery({}).subscribe(() => undefined);
    await settle();

    const promise = reader.delete('2');
    await expect(promise).rejects.toThrow('Mutation rejected: forbidden');
    expect(ids(reader.items)).toEqual(['1', '2', '3']);
    expect(store.get('2')?.item).toEqual(exampleEmails[1]);
  });

  test('an invalid item is rejected', async () => {
    const { createPeer, store } = setup();
    const peer = createPeer();
    using _ = peer.client.getQuery({}).subscribe(() => undefined);
    await settle();

    const promise = peer.client.put({ id: '1', subject: 42 } as any);

    await expect(promise).rejects.toMatchObject({
      rejection: { reason: 'invalid', message: expect.any(String) },
    });
    expect(store.get('1')?.item).toEqual(exampleEmails[0]);
    expect(peer.client.getItem('1')).toEqual(exampleEmails[0]);
  });

  test('ignoring the result of a rejected mutation does not cause unhandled rejections', async () => {
    const { createPeer } = setup();
    const peer = createPeer();
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);

    void peer.client.put({ id: '1', subject: 42 } as any);
    await settle();
    await new Promise((resolve) => setTimeout(resolve, 20));

    process.off('unhandledRejection', unhandled);
    expect(unhandled).not.toHaveBeenCalled();
  });

  test('errors of the store are reported as rejection', async () => {
    const { createPeer, store } = setup();
    const peer = createPeer();
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(store, 'put').mockImplementation(() => {
      throw new Error('disk full');
    });

    await expect(peer.client.put(createEmail(1))).rejects.toMatchObject({
      rejection: { reason: 'error' },
    });
    expect(error).toHaveBeenCalled();
    error.mockRestore();
  });

  test('later mutations still work after a rejection', async () => {
    const { createPeer, store } = setup();
    const peer = createPeer();

    await expect(peer.client.put({ id: '1' } as any)).rejects.toThrow();
    await peer.client.put(createEmail(1, { subject: 'Valid' }));

    expect(store.get('1')?.item.subject).toBe('Valid');
  });
});

describe('write authorization', () => {
  function setupWith(authorizeWrite: any) {
    const collection = createCollection({
      domain: 'email',
      schema: Email,
      id: 'id',
      ...(authorizeWrite === undefined ? {} : { authorizeWrite }),
    });
    const store = new InMemoryStore({ collection, initialData: exampleEmails });
    const server = new ServerCollection({ collection, store });
    const link = new DirectConnection<User>({
      user: alice,
      accept: (connection) => server.connect(connection),
    });
    const client = createClientCollection({ collection, connection: link.client });

    return { store, server, client };
  }

  test('by default, clients can read but not write', async () => {
    const { store, client } = setupWith(undefined);

    expect(await client.get({})).toEqual(exampleEmails);
    await expect(client.put(createEmail(1, { subject: 'Nope' }))).rejects.toMatchObject({
      rejection: { reason: 'forbidden' },
    });
    await expect(client.put(createEmail(9))).rejects.toMatchObject({
      rejection: { reason: 'forbidden' },
    });
    await expect(client.delete('1')).rejects.toMatchObject({
      rejection: { reason: 'forbidden' },
    });
    expect(store.list({}, null).map((x) => x.item)).toEqual(exampleEmails);
  });

  test("'disallow-all' is the same as the default", async () => {
    const { client } = setupWith('disallow-all');

    await expect(client.put(createEmail(9))).rejects.toMatchObject({
      rejection: { reason: 'forbidden' },
    });
  });

  test('the server itself can always write', async () => {
    const { server, client } = setupWith(undefined);
    using _ = client.getQuery({}).subscribe(() => undefined);
    await settle();

    await server.put(createEmail(1, { subject: 'By server' }));
    await settle();

    expect(client.getItem('1')?.subject).toBe('By server');
  });

  test("authorizeWrite: 'allow-all' turns off the check", async () => {
    const { store, client } = setupWith('allow-all');

    await client.put(createEmail(1, { subject: 'Yes' }));
    await client.delete('2');

    expect(store.get('1')?.item.subject).toBe('Yes');
    expect(store.get('2')).toBe(null);
  });

  test('a function decides per write and sees the old and the new item', async () => {
    const authorizeWrite = vi.fn(
      ({ newItem }: { newItem: Email | null }) => newItem?.subject !== 'Forbidden',
    );
    const { client } = setupWith(authorizeWrite);

    await client.put(createEmail(1, { subject: 'Allowed' }));
    await expect(client.put(createEmail(1, { subject: 'Forbidden' }))).rejects.toThrow();
    await client.delete('2');

    expect(authorizeWrite.mock.calls).toEqual([
      [{ oldItem: exampleEmails[0], newItem: createEmail(1, { subject: 'Allowed' }) }, alice],
      [
        {
          oldItem: createEmail(1, { subject: 'Allowed' }),
          newItem: createEmail(1, { subject: 'Forbidden' }),
        },
        alice,
      ],
      [{ oldItem: exampleEmails[1], newItem: null }, alice],
    ]);
  });
});

describe('write policy "rejectStale"', () => {
  test('a write is rejected if the item has changed since the client has last seen it', async () => {
    const { createPeer, store, server } = setup({
      server: { writePolicy: 'rejectStale' },
      connection: { delay: 10 },
    });
    const peer = createPeer();
    using _ = peer.client.getQuery({}).subscribe(() => undefined);
    await vi.waitFor(() => expect(peer.client.items).toHaveLength(3));

    await server.put(createEmail(1, { subject: 'From server' }));
    const promise = peer.client.put(createEmail(1, { subject: 'Local' }));

    await expect(promise).rejects.toMatchObject({ rejection: { reason: 'conflict' } });
    expect(store.get('1')?.item.subject).toBe('From server');
    await vi.waitFor(() => expect(peer.client.getItem('1')?.subject).toBe('From server'));
  });

  test('a write based on the current version is accepted', async () => {
    const { createPeer, store } = setup({ server: { writePolicy: 'rejectStale' } });
    const peer = createPeer();
    using _ = peer.client.getQuery({}).subscribe(() => undefined);
    await settle();

    await peer.client.put(createEmail(1, { subject: 'a' }));
    await settle();
    await peer.client.put(createEmail(1, { subject: 'b' }));
    await peer.client.put(createEmail(8));
    await peer.client.delete('2');

    expect(store.get('1')?.item.subject).toBe('b');
    expect(store.get('8')).not.toBe(null);
    expect(store.get('2')).toBe(null);
  });

  test('quick edits to the same item by one client build on each other', async () => {
    const { createPeer, store } = setup({ server: { writePolicy: 'rejectStale' } });
    const peer = createPeer();
    using _ = peer.client.getQuery({}).subscribe(() => undefined);
    await settle();

    // None of these has been confirmed when the next one is made
    const results = await Promise.allSettled([
      peer.client.put(createEmail(1, { subject: 'a' })),
      peer.client.put(createEmail(1, { subject: 'b' })),
      peer.client.put(createEmail(1, { subject: 'c' })),
      peer.client.delete('1'),
      peer.client.put(createEmail(1, { subject: 'd' })),
      peer.client.put(createEmail(9, { subject: 'new' })),
      peer.client.put(createEmail(9, { subject: 'new, changed' })),
    ]);

    expect(results.map((result) => result.status)).toEqual(
      Array.from({ length: 7 }, () => 'fulfilled'),
    );
    expect(store.get('1')?.item.subject).toBe('d');
    expect(store.get('9')?.item.subject).toBe('new, changed');
    await settle();
    expect(peer.client.getItem('1')?.subject).toBe('d');
    expect(peer.client.pending).toEqual([]);
  });

  test('that also works for edits that were queued while offline', async () => {
    const { createPeer, store } = setup({ server: { writePolicy: 'rejectStale' } });
    const peer = createPeer();
    using _ = peer.client.getQuery({}).subscribe(() => undefined);
    await settle();
    peer.link.disconnect();

    const first = peer.client.put(createEmail(1, { subject: 'a' }));
    const second = peer.client.put(createEmail(1, { subject: 'b' }));
    peer.link.connect();

    await Promise.all([first, second]);
    expect(store.get('1')?.item.subject).toBe('b');
  });

  test('if somebody else gets in between, the later edit is rejected', async () => {
    const { createPeer, store, server } = setup({ server: { writePolicy: 'rejectStale' } });
    const peer = createPeer();
    using _ = peer.client.getQuery({}).subscribe(() => undefined);
    await settle();

    // The second edit only reaches the server after somebody else has changed the item
    const put = store.put.bind(store);
    let calls = 0;
    const spy = vi.spyOn(store, 'put').mockImplementation((...args) => {
      const result = put(...args);

      if (++calls === 1) {
        put(createEmail(1, { subject: 'Somebody else' }));
      }

      return result;
    });

    const first = peer.client.put(createEmail(1, { subject: 'a' }));
    const second = peer.client.put(createEmail(1, { subject: 'b' }));

    await first;
    await expect(second).rejects.toMatchObject({ rejection: { reason: 'conflict' } });
    expect(store.get('1')?.item.subject).toBe('Somebody else');
    spy.mockRestore();
    void server;
  });

  test('if an edit is rejected, the ones that build on it are rejected too', async () => {
    const { createPeer, store, server } = setup({ server: { writePolicy: 'rejectStale' } });
    const peer = createPeer();
    using _ = peer.client.getQuery({}).subscribe(() => undefined);
    await settle();
    peer.link.disconnect();
    await server.put(createEmail(1, { subject: 'Changed while offline' }));

    const first = peer.client.put(createEmail(1, { subject: 'a' }));
    const second = peer.client.put(createEmail(1, { subject: 'b' }));
    const other = peer.client.put(createEmail(2, { subject: 'unrelated' }));
    peer.link.connect();

    await expect(first).rejects.toMatchObject({ rejection: { reason: 'conflict' } });
    await expect(second).rejects.toMatchObject({ rejection: { reason: 'conflict' } });
    await other;
    expect(store.get('1')?.item.subject).toBe('Changed while offline');
    expect(store.get('2')?.item.subject).toBe('unrelated');
  });

  test('under lastWriteWins nothing changes, unless edits were held back', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });

    try {
      const { createPeer, store, server } = setup();
      const peer = createPeer();
      using _ = peer.client.getQuery({}).subscribe(() => undefined);
      await settle();
      peer.link.disconnect();

      const first = peer.client.put(createEmail(1, { subject: 'a' }));
      const second = peer.client.put(createEmail(1, { subject: 'b' }));
      const third = peer.client.put(createEmail(2, { subject: 'c' }));
      const fourth = peer.client.put(createEmail(2, { subject: 'd' }));

      // Held back long enough to become conditional. Only item 2 has changed on the server in the meantime.
      vi.setSystemTime(Date.now() + 60_000);
      await server.put(createEmail(2, { subject: 'Server' }));
      peer.link.connect();

      await Promise.all([first, second]);
      await expect(third).rejects.toMatchObject({ rejection: { reason: 'conflict' } });
      await expect(fourth).rejects.toMatchObject({ rejection: { reason: 'conflict' } });
      expect(store.get('1')?.item.subject).toBe('b');
      expect(store.get('2')?.item.subject).toBe('Server');
    } finally {
      vi.useRealTimers();
    }
  });

  test('creating an item that already exists is rejected', async () => {
    const { createPeer } = setup({ server: { writePolicy: 'rejectStale' } });
    const peer = createPeer();

    // The client does not know the item, so it assumes that it creates it
    await expect(peer.client.put(createEmail(1))).rejects.toMatchObject({
      rejection: { reason: 'conflict' },
    });
  });
});

describe('changes that were held back', () => {
  async function setupHeld(clientOptions = {}, serverOptions = {}) {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-01-01T12:00:00Z'));

    const context = setup({ server: serverOptions });
    const peer = context.createPeer(undefined, clientOptions);
    const query = peer.client.getQuery({});
    query.subscribe(() => undefined);
    await settle();
    peer.link.disconnect();

    const later = (seconds: number) => vi.setSystemTime(Date.now() + seconds * 1000);
    return { ...context, peer, query, later };
  }

  afterEach(() => {
    vi.useRealTimers();
  });

  test('are only applied if the item has not changed in the meantime', async () => {
    const { peer, server, store, later } = await setupHeld();
    const onServer = peer.client.put(createEmail(1, { subject: 'Held, changed on server' }));
    const untouched = peer.client.put(createEmail(2, { subject: 'Held, untouched' }));

    later(60);
    await server.put(createEmail(1, { subject: 'Server' }));
    peer.clear();
    peer.link.connect();

    await expect(onServer).rejects.toMatchObject({ rejection: { reason: 'conflict' } });
    await expect(untouched).resolves.toBe(undefined);
    await settle();

    expect(peer.sentOps('put').map((message) => message[4])).toEqual([true, true]);
    expect(store.get('1')?.item.subject).toBe('Server');
    expect(store.get('2')?.item.subject).toBe('Held, untouched');
    expect(peer.client.getItem('1')?.subject).toBe('Server');
  });

  test('changes that are sent right away are not conditional', async () => {
    const { peer, server, store, later } = await setupHeld();
    const promise = peer.client.put(createEmail(1, { subject: 'Quick' }));

    later(5);
    await server.put(createEmail(1, { subject: 'Server' }));
    peer.clear();
    peer.link.connect();
    await promise;

    expect(peer.sentOps('put')[0]).toHaveLength(4);
    expect(store.get('1')?.item.subject).toBe('Quick');
  });

  test('a held create only succeeds if the item still does not exist', async () => {
    const { peer, server, store, later } = await setupHeld();
    const taken = peer.client.put(createEmail(7, { subject: 'Mine' }));
    const free = peer.client.put(createEmail(8, { subject: 'Mine' }));

    later(60);
    await server.put(createEmail(7, { subject: 'Somebody else was first' }));
    peer.link.connect();

    await expect(taken).rejects.toMatchObject({ rejection: { reason: 'conflict' } });
    await free;
    expect(store.get('7')?.item.subject).toBe('Somebody else was first');
    expect(store.get('8')?.item.subject).toBe('Mine');
  });

  test('held deletes are checked the same way', async () => {
    const { peer, server, store, later } = await setupHeld();
    const changed = peer.client.delete('1');
    const unchanged = peer.client.delete('2');
    const gone = peer.client.delete('3');

    later(60);
    await server.put(createEmail(1, { subject: 'Still needed' }));
    await server.delete('3');
    peer.link.connect();

    await expect(changed).rejects.toMatchObject({
      rejection: { type: 'delete', reason: 'conflict' },
    });
    await unchanged;
    await gone;
    await settle();
    expect(store.get('1')?.item.subject).toBe('Still needed');
    expect(store.get('2')).toBe(null);
    expect(peer.client.getItem('1')?.subject).toBe('Still needed');
  });

  test('the age counts from when the change was made, not from the last attempt', async () => {
    const { peer, server, later } = await setupHeld({ conditionalAfter: { seconds: 30 } });
    const promise = peer.client.put(createEmail(1, { subject: 'Held' }));

    // Several short phases without a connection add up
    for (let attempt = 0; attempt < 4; attempt++) {
      later(10);
    }

    await server.put(createEmail(1, { subject: 'Server' }));
    peer.clear();
    peer.link.connect();

    await expect(promise).rejects.toMatchObject({ rejection: { reason: 'conflict' } });
    expect(peer.sentOps('put')[0]?.[4]).toBe(true);
  });

  test('conditionalAfter: 0 makes every change conditional', async () => {
    const { peer, server } = await setupHeld({ conditionalAfter: 0 });
    const promise = peer.client.put(createEmail(1, { subject: 'Mine' }));
    await server.put(createEmail(1, { subject: 'Server' }));
    peer.link.connect();

    await expect(promise).rejects.toMatchObject({ rejection: { reason: 'conflict' } });
  });

  test('conditionalAfter: Infinity never does', async () => {
    const { peer, server, store, later } = await setupHeld({ conditionalAfter: Infinity });
    const promise = peer.client.put(createEmail(1, { subject: 'Mine' }));

    later(60 * 60 * 24 * 365);
    await server.put(createEmail(1, { subject: 'Server' }));
    peer.clear();
    peer.link.connect();
    await promise;

    expect(peer.sentOps('put')[0]).toHaveLength(4);
    expect(store.get('1')?.item.subject).toBe('Mine');
  });

  test('rejections arrive through onReject', async () => {
    const onReject = vi.fn();
    const { peer, server, later } = await setupHeld({ onReject });
    void peer.client.put(createEmail(1, { subject: 'Held' }));

    later(60);
    await server.put(createEmail(1, { subject: 'Server' }));
    peer.link.connect();
    await settle();

    expect(onReject).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ type: 'put', id: '1', reason: 'conflict' }),
    );
  });

  test('with the write policy rejectStale, the option makes no difference', async () => {
    const { peer, server, later } = await setupHeld(
      { conditionalAfter: Infinity },
      { writePolicy: 'rejectStale' },
    );
    const promise = peer.client.put(createEmail(1, { subject: 'Quick' }));

    later(1);
    await server.put(createEmail(1, { subject: 'Server' }));
    peer.link.connect();

    await expect(promise).rejects.toMatchObject({ rejection: { reason: 'conflict' } });
  });
});

describe('offline', () => {
  test('mutations are kept while offline and sent when the connection comes back', async () => {
    const { createPeer, store } = setup();
    const peer = createPeer();
    const query = peer.client.getQuery({});
    using _ = query.subscribe(() => undefined);
    await settle();
    peer.link.disconnect();
    peer.clear();

    const promise1 = peer.client.put(createEmail(1, { subject: 'Offline' }));
    const promise2 = peer.client.put(createEmail(4));
    const promise3 = peer.client.delete('2');
    await settle();

    expect(peer.sentOps()).toEqual([]);
    expect(store.get('1')?.item.subject).toBe('Hello 1');
    expect(ids(query.get().items)).toEqual(['1', '3', '4']);
    expect(peer.client.pending).toHaveLength(3);

    peer.link.connect();
    await Promise.all([promise1, promise2, promise3]);
    await settle();

    expect(store.get('1')?.item.subject).toBe('Offline');
    expect(store.get('4')).not.toBe(null);
    expect(store.get('2')).toBe(null);
    expect(ids(query.get().items)).toEqual(['1', '3', '4']);
    expect(peer.client.pending).toEqual([]);
    expect(query.get().status).toBe('synced');
  });

  test('offline changes win over changes that happened on the server in the meantime', async () => {
    const { createPeer, store, server } = setup();
    const peer = createPeer();
    using _ = peer.client.getQuery({}).subscribe(() => undefined);
    await settle();
    peer.link.disconnect();

    void peer.client.put(createEmail(1, { subject: 'Offline' }));
    await server.put(createEmail(1, { subject: 'Server' }));
    await server.put(createEmail(3, { subject: 'Server' }));
    peer.link.connect();
    await settle();

    expect(store.get('1')?.item.subject).toBe('Offline');
    expect(peer.client.getItem('1')?.subject).toBe('Offline');
    expect(peer.client.getItem('3')?.subject).toBe('Server');
  });

  test('mutations whose confirmation got lost are sent again, but not applied twice', async () => {
    const { createPeer, store, server } = setup();
    const peer = createPeer();
    using _ = peer.client.getQuery({}).subscribe(() => undefined);
    await settle();

    // The server processes the mutation, but the connection breaks before the answer arrives
    const put = store.put.bind(store);
    const spy = vi.spyOn(store, 'put').mockImplementation((...args) => {
      peer.link.disconnect();
      return put(...args);
    });
    const promise = peer.client.put(createEmail(1, { subject: 'Mine' }));
    await settle();
    spy.mockRestore();
    expect(store.get('1')?.item.subject).toBe('Mine');
    expect(peer.client.pending).toHaveLength(1);

    // Somebody else changes the item afterwards
    await server.put(createEmail(1, { subject: 'Theirs' }));
    peer.clear();
    peer.link.connect();
    await promise;
    await settle();

    expect(peer.sentOps('put')).toHaveLength(1);
    expect(peer.receivedOps('ack')).toEqual([['ack', [peer.client.clientId, 1], null]]);
    expect(store.get('1')?.item.subject).toBe('Theirs');
    expect(peer.client.getItem('1')?.subject).toBe('Theirs');
    expect(peer.client.pending).toEqual([]);
  });

  test('mutations that did not reach the server are sent again', async () => {
    const { createPeer, store } = setup();
    const peer = createPeer();
    using _ = peer.client.getQuery({}).subscribe(() => undefined);
    await settle();

    const promise = peer.client.put(createEmail(1, { subject: 'Mine' }));
    peer.link.disconnect();
    await settle();
    expect(store.get('1')?.item.subject).toBe('Hello 1');

    peer.link.connect();
    await promise;

    expect(store.get('1')?.item.subject).toBe('Mine');
  });

  test('the order of mutations is preserved across reconnects', async () => {
    const { createPeer, store } = setup();
    const peer = createPeer();
    peer.link.disconnect();

    for (let index = 0; index < 20; index++) {
      void peer.client.put(createEmail(1, { subject: `Version ${index}` }));
    }

    peer.link.connect();
    peer.link.disconnect();
    peer.link.connect();
    await settle();

    expect(store.get('1')?.item.subject).toBe('Version 19');
    expect(peer.client.pending).toEqual([]);
  });
});

describe('one change per item at a time', () => {
  const puts = (peer: ReturnType<ReturnType<typeof setup>['createPeer']>) =>
    peer.sentOps('put', 'delete').map((message: any) => ({
      op: message[0],
      n: message[1][1],
      subject: message[2]?.subject,
      baseVersion: message[3],
    }));

  test('the next change to an item waits for the confirmation and then names the confirmed version', async () => {
    const { createPeer, store } = setup({
      server: { writePolicy: 'rejectStale' },
      connection: { delay: 5 },
    });
    const peer = createPeer();
    using _ = peer.client.getQuery({}).subscribe(() => undefined);
    await vi.waitFor(() => expect(peer.client.items).toHaveLength(3));

    const first = peer.client.put(createEmail(1, { subject: 'a' }));
    const second = peer.client.put(createEmail(1, { subject: 'b' }));
    // Other items don't wait
    const other = peer.client.put(createEmail(2, { subject: 'other' }));

    expect(puts(peer)).toEqual([
      { op: 'put', n: 1, subject: 'a', baseVersion: 1 },
      { op: 'put', n: 3, subject: 'other', baseVersion: 2 },
    ]);

    await first;
    expect(puts(peer)[2]).toEqual({ op: 'put', n: 4, subject: 'b', baseVersion: 4 });

    await Promise.all([second, other]);
    expect(store.get('1')?.item.subject).toBe('b');
    expect(store.get('2')?.item.subject).toBe('other');
  });

  test('changes that are made while waiting are merged into one', async () => {
    const { createPeer, store } = setup({ connection: { delay: 5 } });
    const peer = createPeer();
    using _ = peer.client.getQuery({}).subscribe(() => undefined);
    await vi.waitFor(() => expect(peer.client.items).toHaveLength(3));

    const results = await Promise.allSettled([
      peer.client.put(createEmail(1, { subject: 'a' })),
      peer.client.put(createEmail(1, { subject: 'b' })),
      peer.client.put(createEmail(1, { subject: 'c' })),
      peer.client.put(createEmail(1, { subject: 'd' })),
    ]);

    expect(results.map((result) => result.status)).toEqual(
      Array.from({ length: 4 }, () => 'fulfilled'),
    );
    expect(puts(peer).map((x) => x.subject)).toEqual(['a', 'd']);
    expect(store.get('1')?.item.subject).toBe('d');
    // Three items to start with, then two writes
    expect(store.get('1')!.v).toBe(5);
  });

  test('changes that are made offline are merged per item', async () => {
    const { createPeer, store } = setup();
    const peer = createPeer();
    using _ = peer.client.getQuery({}).subscribe(() => undefined);
    await settle();
    peer.link.disconnect();

    const all = [
      peer.client.put(createEmail(1, { subject: 'a' })),
      peer.client.put(createEmail(1, { subject: 'b' })),
      peer.client.put(createEmail(2, { subject: 'c' })),
      peer.client.delete('2'),
      peer.client.delete('3'),
      peer.client.put(createEmail(3, { subject: 'back' })),
      peer.client.put(createEmail(7)),
      peer.client.delete('7'),
    ];

    expect(peer.client.pending).toEqual([
      { type: 'put', id: '1' },
      { type: 'delete', id: '2' },
      { type: 'put', id: '3' },
      { type: 'delete', id: '7' },
    ]);
    expect(peer.client.getItem('1')?.subject).toBe('b');
    expect(peer.client.getItem('2')).toBe(undefined);

    peer.link.connect();
    await Promise.all(all);

    expect(puts(peer)).toHaveLength(4);
    expect(store.get('1')?.item.subject).toBe('b');
    expect(store.get('2')).toBe(null);
    expect(store.get('3')?.item.subject).toBe('back');
    expect(store.get('7')).toBe(null);
  });

  test('a change that has been sent is not touched anymore, even if the connection was lost', async () => {
    const { createPeer, store } = setup({ connection: { delay: 5 } });
    const peer = createPeer();
    using _ = peer.client.getQuery({}).subscribe(() => undefined);
    await vi.waitFor(() => expect(peer.client.items).toHaveLength(3));

    const first = peer.client.put(createEmail(1, { subject: 'a' }));
    peer.link.disconnect();
    const second = peer.client.put(createEmail(1, { subject: 'b' }));
    expect(peer.client.pending).toHaveLength(2);

    peer.link.connect();
    await Promise.all([first, second]);
    expect(puts(peer).map((x) => x.subject)).toEqual(['a', 'a', 'b']);
    expect(store.get('1')?.item.subject).toBe('b');
  });

  test('if a merged change is rejected, every call learns about it - but onReject is called once', async () => {
    const onReject = vi.fn();
    const { createPeer, server } = setup({ server: { writePolicy: 'rejectStale' } });
    const peer = createPeer(undefined, { onReject });
    using _ = peer.client.getQuery({}).subscribe(() => undefined);
    await settle();
    peer.link.disconnect();
    await server.put(createEmail(1, { subject: 'Changed while offline' }));

    const first = peer.client.put(createEmail(1, { subject: 'a' }));
    const second = peer.client.put(createEmail(1, { subject: 'b' }));
    peer.link.connect();

    await expect(first).rejects.toMatchObject({ rejection: { reason: 'conflict' } });
    await expect(second).rejects.toMatchObject({ rejection: { reason: 'conflict' } });
    expect(onReject).toHaveBeenCalledTimes(1);
    await settle();
    expect(peer.client.getItem('1')?.subject).toBe('Changed while offline');
  });

  test('a change that had to wait is not mistaken for one that the server has seen before', async () => {
    // The server recognizes resent changes by their number. A change that waited is sent after changes with higher numbers.
    const { createPeer, store } = setup({ connection: { delay: 5 } });
    const peer = createPeer();
    using _ = peer.client.getQuery({}).subscribe(() => undefined);
    await vi.waitFor(() => expect(peer.client.items).toHaveLength(3));

    const all = [
      peer.client.put(createEmail(1, { subject: 'a' })),
      peer.client.put(createEmail(1, { subject: 'b' })),
      peer.client.put(createEmail(2, { subject: 'c' })),
      peer.client.put(createEmail(3, { subject: 'd' })),
    ];
    await Promise.all(all);

    const numbers = puts(peer).map((x) => x.n);
    expect(numbers).toEqual(numbers.toSorted((a, b) => a - b));
    expect(new Set(numbers).size).toBe(4);
    expect(store.get('1')?.item.subject).toBe('b');
  });

  test('confirmation lost, item changed again, same server: both changes succeed', async () => {
    const { createPeer, store } = setup({
      server: { writePolicy: 'rejectStale' },
      connection: { delay: 5 },
    });
    const peer = createPeer();
    using _ = peer.client.getQuery({}).subscribe(() => undefined);
    await vi.waitFor(() => expect(peer.client.items).toHaveLength(3));

    const first = peer.client.put(createEmail(1, { subject: 'a' }));
    await vi.waitFor(() => expect(store.get('1')?.item.subject).toBe('a'));
    peer.link.disconnect();
    const second = peer.client.put(createEmail(1, { subject: 'b' }));
    peer.link.connect();

    await Promise.all([first, second]);
    expect(store.get('1')?.item.subject).toBe('b');
  });

  test('confirmation lost, item changed again, other server: both changes succeed', async () => {
    const backplane = new InMemoryBackplane();
    const { createPeer, store, hub } = setup({
      server: { writePolicy: 'rejectStale', backplane },
      connection: { delay: 5 },
    });
    const otherHub = new ServerCollectionHub({
      collections: [
        new ServerCollection({
          collection: emailCollection,
          store,
          backplane,
          writePolicy: 'rejectStale',
        }),
      ],
    });
    let current: { connect: (connection: any) => void } = hub;
    const peer = createPeer(undefined, {}, (connection) => current.connect(connection));
    using _ = peer.client.getQuery({}).subscribe(() => undefined);
    await vi.waitFor(() => expect(peer.client.items).toHaveLength(3));

    const first = peer.client.put(createEmail(1, { subject: 'a' }));
    await vi.waitFor(() => expect(store.get('1')?.item.subject).toBe('a'));
    peer.link.disconnect();
    const second = peer.client.put(createEmail(1, { subject: 'b' }));
    current = otherHub;
    peer.link.connect();

    await Promise.all([first, second]);
    expect(store.get('1')?.item.subject).toBe('b');
  });

  test('confirmation lost and somebody else changed the item: the next change is rejected where versions are checked', async () => {
    const { createPeer, store, server } = setup({
      server: { writePolicy: 'rejectStale' },
      connection: { delay: 5 },
    });
    const peer = createPeer();
    using _ = peer.client.getQuery({}).subscribe(() => undefined);
    await vi.waitFor(() => expect(peer.client.items).toHaveLength(3));

    const first = peer.client.put(createEmail(1, { subject: 'a' }));
    await vi.waitFor(() => expect(store.get('1')?.item.subject).toBe('a'));
    peer.link.disconnect();
    const second = peer.client.put(createEmail(1, { subject: 'b' }));
    await server.put(createEmail(1, { subject: 'Somebody else' }));
    peer.link.connect();

    // The first one was applied, and the server still knows that
    await first;
    await expect(second).rejects.toMatchObject({ rejection: { reason: 'conflict' } });
    expect(store.get('1')?.item.subject).toBe('Somebody else');
  });
});

describe('writeDebounce', () => {
  const sentSubjects = (peer: ReturnType<ReturnType<typeof setup>['createPeer']>) =>
    peer.sentOps('put', 'delete').map((message: any) => message[2]?.subject);
  const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  test('changes are held back and merged, but visible locally at once', async () => {
    const { createPeer, store } = setup();
    const peer = createPeer(undefined, { writeDebounce: 30 });
    using _ = peer.client.getQuery({}).subscribe(() => undefined);
    await settle();

    const first = peer.client.put(createEmail(1, { subject: 'a' }));
    await wait(10);
    const second = peer.client.put(createEmail(1, { subject: 'ab' }));
    await wait(10);
    const third = peer.client.put(createEmail(1, { subject: 'abc' }));
    const other = peer.client.put(createEmail(2, { subject: 'other' }));

    expect(peer.client.getItem('1')?.subject).toBe('abc');
    expect(peer.client.hasPendingChanges.get()).toBe(true);
    expect(sentSubjects(peer)).toEqual([]);
    expect(store.get('1')?.item.subject).toBe('Hello 1');

    await Promise.all([first, second, third, other]);
    expect(sentSubjects(peer)).toEqual(['abc', 'other']);
    expect(store.get('1')?.item.subject).toBe('abc');
    expect(peer.client.hasPendingChanges.get()).toBe(false);
  });

  test('held back changes are sent at once when the visibility of the page changes, the page is left or on demand', async () => {
    const { createPeer, store } = setup();
    const peer = createPeer(undefined, { writeDebounce: { minutes: 1 } });
    using _ = peer.client.getQuery({}).subscribe(() => undefined);
    await settle();

    const first = peer.client.put(createEmail(1, { subject: 'a' }));
    expect(sentSubjects(peer)).toEqual([]);
    document.dispatchEvent(new Event('visibilitychange'));
    expect(sentSubjects(peer)).toEqual(['a']);
    await first;

    const second = peer.client.put(createEmail(1, { subject: 'b' }));
    globalThis.dispatchEvent(new Event('pagehide'));
    await second;

    const third = peer.client.put(createEmail(1, { subject: 'c' }));
    peer.client.flushWrites();
    await third;
    expect(store.get('1')?.item.subject).toBe('c');

    // Not after the client is gone
    void peer.client.put(createEmail(1, { subject: 'd' }));
    peer.client.dispose();
    document.dispatchEvent(new Event('visibilitychange'));
    expect(sentSubjects(peer)).toEqual(['a', 'b', 'c']);
  });

  test('maxWait limits how long a stream of changes is held back', async () => {
    const { createPeer } = setup();
    const peer = createPeer(undefined, { writeDebounce: { wait: 30, maxWait: 60 } });
    using _ = peer.client.getQuery({}).subscribe(() => undefined);
    await settle();

    for (let index = 0; index < 12; index++) {
      void peer.client.put(createEmail(1, { subject: `Version ${index}` }));
      await wait(10);
    }

    // Without maxWait nothing would have been sent yet
    expect(sentSubjects(peer).length).toBeGreaterThanOrEqual(1);
    await vi.waitFor(() => expect(peer.client.pending).toEqual([]));
    expect(sentSubjects(peer).at(-1)).toBe('Version 11');
    expect(sentSubjects(peer).length).toBeLessThan(6);
  });

  test('held back changes are not lost when the client goes offline in between', async () => {
    const { createPeer, store } = setup();
    const peer = createPeer(undefined, { writeDebounce: 20 });
    using _ = peer.client.getQuery({}).subscribe(() => undefined);
    await settle();

    const change = peer.client.put(createEmail(1, { subject: 'a' }));
    peer.link.disconnect();
    await wait(40);
    expect(sentSubjects(peer)).toEqual([]);
    peer.link.connect();

    await change;
    expect(store.get('1')?.item.subject).toBe('a');
  });
});

describe('changes of several clients at the same time', () => {
  test('are written together: one read and one write for all of them', async () => {
    const { createPeer, store } = setup();
    const peers = Array.from({ length: 20 }, () => createPeer());
    await settle();

    // The store is busy while the changes arrive
    let release!: () => void;
    const busy = new Promise<void>((resolve) => (release = resolve));
    const put = store.put.bind(store);
    vi.spyOn(store, 'put').mockImplementationOnce((async (...args: Parameters<typeof put>) => {
      await busy;
      return put(...args);
    }) as any);
    const first = peers[0]!.client.put(createEmail(100));
    await settle();

    const getMany = vi.spyOn(store, 'getMany');
    const writeMany = vi.spyOn(store, 'writeMany');
    const promises = peers.map((peer, index) => peer.client.put(createEmail(200 + index)));
    // Two changes to the same item: The second one builds on the first
    promises.push(peers[1]!.client.update('1', { subject: 'First' }));
    promises.push(peers[2]!.client.update('1', { body: 'Second' }));
    await settle();
    release();

    await Promise.all([first, ...promises]);

    expect(getMany).toHaveBeenCalledTimes(1);
    expect(writeMany).toHaveBeenCalledTimes(1);
    expect(writeMany.mock.calls[0]![0]).toHaveLength(21);
    expect(store.get('1')?.item).toMatchObject({ subject: 'First', body: 'Second' });
    expect(store.list({}, null)).toHaveLength(3 + 1 + 20);

    for (const peer of peers) {
      expect(peer.client.pending).toEqual([]);
    }
  });

  test('a change that is not allowed does not keep the others from being written', async () => {
    const collection = createCollection({ ...privateEmailCollection, domain: 'batch' });
    const store = new InMemoryStore({ collection, initialData: exampleEmails });
    const server = new ServerCollection({ collection, store });
    const connect = (user: User) => {
      const link = new DirectConnection<User>({ user, accept: (c) => server.connect(c) });
      return createClientCollection({ collection, connection: link.client });
    };
    const a = connect(alice);
    const b = connect({ id: '2', name: 'Bob' });

    const results = await Promise.allSettled([
      a.put(createEmail(1, { subject: 'Mine' })),
      b.put(createEmail(3, { subject: 'Not mine' })),
      b.put(createEmail(2, { userId: '2', subject: 'Mine, too' })),
      a.delete('3'),
    ]);

    expect(results.map((result) => result.status)).toEqual([
      'fulfilled',
      'rejected',
      'fulfilled',
      'fulfilled',
    ]);
    expect(store.get('1')?.item.subject).toBe('Mine');
    expect(store.get('2')?.item.subject).toBe('Mine, too');
    expect(store.get('3')).toBeNull();
  });
});
