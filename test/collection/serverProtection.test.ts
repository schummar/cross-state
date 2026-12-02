import {
  createEmail,
  emailCollection,
  exampleEmails,
  InMemoryBackplane,
  settle,
  setup,
} from './fixtures';
import type { CollectionUpMessage } from '@collection/protocol';
import { ServerCollection } from '@collection/server';
import { WebSocketServerConnection } from '@collection/websocketServerConnection';
import { describe, expect, test, vi } from 'vite-plus/test';

describe('writes that change nothing', () => {
  test('are confirmed without a new version, a store write or a broadcast', async () => {
    const { createPeer, store } = setup();
    const peer = createPeer();
    const other = createPeer();
    using _1 = peer.client.getQuery({}).subscribe(() => undefined);
    using _2 = other.client.getQuery({}).subscribe(() => undefined);
    await settle();
    const put = vi.spyOn(store, 'put');
    peer.clear();
    other.clear();

    await peer.client.put({ ...exampleEmails[0]! });
    await settle();

    expect(put).not.toHaveBeenCalled();
    expect(store.get('1')?.v).toBe(1);
    expect(store.getState().seq).toBe(3);
    expect(peer.receivedOps()).toEqual([['ack', [peer.client.clientId, 1], 1]]);
    expect(other.receivedOps()).toEqual([]);
    expect(peer.client.pending).toEqual([]);
  });

  test('that also holds under rejectStale, even if the client is behind', async () => {
    const { createPeer, server, store } = setup({ server: { writePolicy: 'rejectStale' } });
    const peer = createPeer();
    await server.put(createEmail(1, { subject: 'Changed' }));

    // The client has never seen the item, so its change is based on "does not exist"
    await expect(peer.client.put(createEmail(1, { subject: 'Changed' }))).resolves.toBe(undefined);
    expect(store.get('1')?.v).toBe(4);
  });

  test('a change whose confirmation got lost can be sent again to another server under rejectStale', async () => {
    const backplane = new InMemoryBackplane();
    const context = setup({ server: { writePolicy: 'rejectStale', backplane } });
    const other = new ServerCollection({
      collection: emailCollection,
      store: context.store,
      writePolicy: 'rejectStale',
      backplane,
    });
    const peer = context.createPeer();
    using _ = peer.client.getQuery({}).subscribe(() => undefined);
    await settle();

    // The first server stores the change, but the connection breaks before it can confirm
    const put = context.store.put.bind(context.store);
    const spy = vi.spyOn(context.store, 'put').mockImplementation((...args) => {
      peer.link.disconnect();
      return put(...args);
    });
    const promise = peer.client.put(createEmail(1, { subject: 'Mine' }));
    await settle();
    spy.mockRestore();
    expect(context.store.get('1')).toMatchObject({ v: 4, item: { subject: 'Mine' } });
    expect(peer.client.pending).toHaveLength(1);

    // The client comes back on the other server, which has never heard of that change request
    peer.link.options.accept = (connection) => other.connect(connection);
    peer.link.connect();

    await expect(promise).resolves.toBe(undefined);
    await settle();
    expect(context.store.get('1')).toMatchObject({ v: 4, item: { subject: 'Mine' } });
    expect(peer.client.getItem('1')?.subject).toBe('Mine');
    expect(peer.client.pending).toEqual([]);
  });

  test('if somebody else wrote in between, the resend is rejected as conflict - and the client ends up correct', async () => {
    const backplane = new InMemoryBackplane();
    const context = setup({ server: { writePolicy: 'rejectStale', backplane } });
    const other = new ServerCollection({
      collection: emailCollection,
      store: context.store,
      writePolicy: 'rejectStale',
      backplane,
    });
    const peer = context.createPeer();
    using _ = peer.client.getQuery({}).subscribe(() => undefined);
    await settle();

    const put = context.store.put.bind(context.store);
    const spy = vi.spyOn(context.store, 'put').mockImplementation((...args) => {
      peer.link.disconnect();
      return put(...args);
    });
    const promise = peer.client.put(createEmail(1, { subject: 'Mine' }));
    await settle();
    spy.mockRestore();

    await context.server.put(createEmail(1, { subject: 'Theirs' }));
    peer.link.options.accept = (connection) => other.connect(connection);
    peer.link.connect();

    await expect(promise).rejects.toMatchObject({ rejection: { reason: 'conflict' } });
    await settle();
    expect(peer.client.getItem('1')?.subject).toBe('Theirs');
  });

  test('deletes are not affected', async () => {
    const { createPeer, store } = setup({ server: { writePolicy: 'rejectStale' } });
    const peer = createPeer();
    using _ = peer.client.getQuery({}).subscribe(() => undefined);
    await settle();

    await peer.client.delete('1');
    await peer.client.delete('1');

    expect(store.get('1')).toBe(null);
    expect(store.getState().seq).toBe(4);
  });
});

describe('limits', () => {
  const silence = () => vi.spyOn(console, 'error').mockImplementation(() => undefined);

  test('a connection can only have so many subscriptions', async () => {
    const error = silence();
    const { createPeer } = setup({ server: { limits: { maxSubscriptions: 3 } } });
    const peer = createPeer();
    const queries = Array.from({ length: 5 }, (_, index) => {
      const query = peer.client.getQuery({ id: String(index) });
      return { query, cancel: query.subscribe(() => undefined) };
    });
    await settle();

    expect(queries.map(({ query }) => query.get().error)).toEqual([
      undefined,
      undefined,
      undefined,
      'Too many subscriptions',
      'Too many subscriptions',
    ]);

    // Ending one makes room again
    queries[0]!.cancel();
    queries[3]!.cancel();
    using _ = queries[3]!.query.subscribe(() => undefined);
    await settle();
    expect(queries[3]!.query.get()).toMatchObject({ status: 'synced', error: undefined });
    error.mockRestore();
  });

  test('filters that are too large are refused', async () => {
    const error = silence();
    const { createPeer } = setup({
      server: { limits: { maxFilterConditions: 5, maxFilterValues: 10 } },
    });
    const peer = createPeer();

    const fine = peer.client.getQuery({ userId: '1', id: { $in: ['1', '2', '3'] } });
    const tooManyConditions = peer.client.getQuery({
      $or: [{ id: '1' }, { id: '2' }, { id: '3' }, { id: '4' }, { id: '5' }],
    });
    const tooManyValues = peer.client.getQuery({
      id: { $in: Array.from({ length: 11 }, (_, index) => String(index)) },
    });
    using _1 = fine.subscribe(() => undefined);
    using _2 = tooManyConditions.subscribe(() => undefined);
    using _3 = tooManyValues.subscribe(() => undefined);
    await settle();

    expect(fine.get().status).toBe('synced');
    expect(tooManyConditions.get().error).toBe('Invalid query: filter is too large');
    expect(tooManyValues.get().error).toBe('Invalid query: filter is too large');
    error.mockRestore();
  });

  test('queries with too many results fail', async () => {
    const error = silence();
    const { createPeer } = setup({ server: { limits: { maxQueryItems: 2 } } });
    const peer = createPeer();
    const all = peer.client.getQuery({});
    const some = peer.client.getQuery({ userId: '1' });
    using _1 = all.subscribe(() => undefined);
    using _2 = some.subscribe(() => undefined);
    await settle();

    expect(all.get()).toMatchObject({ status: 'pending', error: 'Too many items' });
    expect(some.get()).toMatchObject({ status: 'synced', error: undefined });
    error.mockRestore();
  });

  test('changes beyond the rate limit are rejected', async () => {
    const { createPeer, store } = setup({ server: { limits: { maxMutationsPerSecond: 5 } } });
    const peer = createPeer();

    const results = await Promise.allSettled(
      Array.from({ length: 8 }, (_, index) => peer.client.put(createEmail(10 + index))),
    );

    expect(results.map((result) => result.status)).toEqual([
      ...Array.from({ length: 5 }, () => 'fulfilled'),
      ...Array.from({ length: 3 }, () => 'rejected'),
    ]);
    expect((results[7] as PromiseRejectedResult).reason).toMatchObject({
      rejection: { reason: 'error', message: 'Too many changes' },
    });
    expect(store.getState().seq).toBe(8);
  });

  test('the rate limit recovers', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });

    try {
      const { createPeer } = setup({ server: { limits: { maxMutationsPerSecond: 1 } } });
      const peer = createPeer();

      await peer.client.put(createEmail(10));
      await expect(peer.client.put(createEmail(11))).rejects.toThrow('Too many changes');

      vi.setSystemTime(Date.now() + 1000);
      await peer.client.put(createEmail(12));
    } finally {
      vi.useRealTimers();
    }
  });

  test.each<[string, unknown]>([
    ['not a message', 'hello'],
    ['an unknown operation', ['drop-everything']],
    ['a subscription without key', ['enable', 42, {}, null]],
    ['a broken position', ['enable', 'key', {}, ['epoch', 'not a number']]],
    ['a change without id', ['put', 'nope', createEmail(1), null]],
    ['a change with a broken version', ['put', ['client', 1], createEmail(1), 'latest']],
    ['a request for items that is not a list', ['pull', 'key', 'all']],
  ])('%s ends the connection', async (_name, message) => {
    const { createPeer, server } = setup();
    const peer = createPeer();
    using _ = peer.client.getQuery({}).subscribe(() => undefined);
    await settle();
    peer.clear();

    peer.link.client.send('email', [message as CollectionUpMessage]);
    await settle();
    expect(peer.link.server.isClosed).toBe(true);

    // Nothing is forwarded to it anymore
    await server.put(createEmail(9));
    await settle();
    expect(peer.receivedOps()).toEqual([]);
  });

  test('asking for too many items at once is refused', async () => {
    const error = silence();
    const { createPeer } = setup({ server: { limits: { maxPullIds: 2 } } });
    const peer = createPeer();
    const query = peer.client.getQuery({});
    using _ = query.subscribe(() => undefined);
    await settle();
    peer.clear();

    const [, wireKey] = peer.sent.mock.calls.flatMap(([, messages]) => messages).at(-1) ?? [];
    peer.link.client.send('email', [['pull', query.wireKey ?? String(wireKey), ['1', '2', '3']]]);
    await settle();

    expect(peer.receivedOps('error')).toEqual([
      ['error', expect.any(String), 'Too many items requested'],
    ]);
    expect(peer.link.server.isClosed).toBe(false);
    error.mockRestore();
  });

  test('a connection is closed when a message contains an invalid encoding', async () => {
    const { createPeer, store } = setup({ server: { authorizeWrite: 'allow-all' } });
    const peer = createPeer();
    using _ = peer.client.getQuery({}).subscribe(() => undefined);
    await settle();

    peer.link.client.send('email', [
      ['put', ['x', 1], { ...createEmail(1), modifiedOn: { __bigint: 'not a number' } }, null],
    ] as any);
    await settle();

    expect(peer.link.server.isClosed).toBe(true);
    expect(store.get('1')?.item.subject).toBe('Hello 1');
  });

  test('values keep their types although the transport only knows JSON', async () => {
    const { createPeer, store } = setup({ server: { authorizeWrite: 'allow-all' } });
    const peer = createPeer();
    const query = peer.client.getQuery({ modifiedOn: { $gte: new Date('2026-01-01') } });
    using _ = query.subscribe(() => undefined);
    await settle();

    await peer.client.put(createEmail(7, { modifiedOn: new Date('2026-05-05') }));
    await settle();

    expect(store.get('7')?.item.modifiedOn).toBeInstanceOf(Date);
    expect(query.get().items.every((item) => item.modifiedOn instanceof Date)).toBe(true);
    expect(query.get().items.some((item) => item.id === '7')).toBe(true);
  });

  test('a WebSocket connection is closed when a message is too large', () => {
    const listeners: Record<string, (event: any) => void> = {};
    const ws = {
      send: vi.fn(),
      close: vi.fn(),
      addEventListener: (type: string, listener: (event: any) => void) => {
        listeners[type] = listener;
      },
    };
    const connection = new WebSocketServerConnection(ws, undefined, { maxMessageSize: 100 });
    const received = vi.fn();
    connection.onMessage('email', received);

    listeners.message?.({ data: JSON.stringify(['email', [['disable', 'a']]]) });
    expect(received).toHaveBeenCalledTimes(1);
    expect(connection.isClosed).toBe(false);

    listeners.message?.({ data: JSON.stringify(['email', [['disable', 'x'.repeat(200)]]]) });
    expect(received).toHaveBeenCalledTimes(1);
    expect(ws.close).toHaveBeenCalled();
    expect(connection.isClosed).toBe(true);
  });
});
