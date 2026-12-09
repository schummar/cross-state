// @vitest-environment node
import {
  alice,
  bob,
  createEmail,
  exampleEmails,
  privateEmailCollection,
  type User,
} from './fixtures';
import { decodeMessages, encodeMessages } from '@collection/codec';
import { createCollection, createProjection } from '@collection/collection';
import { ServerConnection } from '@collection/connection';
import { InMemoryStore } from '@collection/inMemoryStore';
import type { CollectionDownMessage, CollectionUpMessage } from '@collection/protocol';
import { ServerCollection, type ServerLimits } from '@collection/server';
import {
  WebSocketServerConnection,
  type WebSocketLike,
} from '@collection/websocketServerConnection';
import { filterSchema } from '@collection/zod';
import { connect, type AddressInfo } from 'node:net';
import { afterEach, describe, expect, test, vi } from 'vite-plus/test';
import { WebSocketServer } from 'ws';
import { z } from 'zod';

/** A client that sends whatever it likes - instead of what our client would send. */
class RawConnection<TUser> extends ServerConnection<TUser> {
  received: CollectionDownMessage[] = [];

  constructor(
    public domain: string,
    user?: TUser,
  ) {
    super();
    this.user = user;
  }

  send(_domain: string, messages: CollectionDownMessage[]): void {
    this.received.push(...decodeMessages(messages));
  }

  close(): void {
    this.notifyClose();
  }

  /** Send messages to the server and wait until they are processed */
  async up(...messages: unknown[]): Promise<CollectionDownMessage[]> {
    const before = this.received.length;
    this.receive(this.domain, encodeMessages(messages as CollectionUpMessage[]));
    await settle();
    return this.received.slice(before);
  }

  ops(...ops: CollectionDownMessage[0][]): CollectionDownMessage[] {
    return this.received.filter((message) => ops.includes(message[0]));
  }
}

async function settle(rounds = 10): Promise<void> {
  for (let round = 0; round < rounds; round++) {
    await new Promise((resolve) => setTimeout(resolve));
  }
}

function setupPrivate(limits?: ServerLimits) {
  const store = new InMemoryStore({
    collection: privateEmailCollection,
    initialData: exampleEmails,
  });
  const onError = vi.fn();
  const server = new ServerCollection({
    collection: privateEmailCollection,
    store,
    limits,
    onError,
  });

  function open(user: User = alice) {
    const connection = new RawConnection<User>(privateEmailCollection.domain, user);
    server.connect(connection);
    return connection;
  }

  return { store, server, open, onError };
}

const cleanup: (() => unknown)[] = [];

afterEach(async () => {
  for (const action of cleanup.splice(0).toReversed()) {
    await action();
  }
});

describe('websocket', () => {
  test('a frame that violates the protocol ends the connection - not the process', async () => {
    const wss = new WebSocketServer({ port: 0 });
    cleanup.push(() => new Promise((resolve) => wss.close(resolve)));
    await new Promise((resolve) => wss.once('listening', resolve));

    const connections: WebSocketServerConnection[] = [];
    wss.on('connection', (socket) => {
      connections.push(new WebSocketServerConnection(socket));
    });

    const uncaught = vi.fn();
    process.on('uncaughtException', uncaught);
    cleanup.push(() => process.off('uncaughtException', uncaught));

    const socket = connect((wss.address() as AddressInfo).port, '127.0.0.1');
    cleanup.push(() => socket.destroy());
    socket.write(
      [
        'GET / HTTP/1.1',
        'Host: localhost',
        'Upgrade: websocket',
        'Connection: Upgrade',
        'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
        'Sec-WebSocket-Version: 13',
        '',
        '',
      ].join('\r\n'),
    );
    await vi.waitFor(() => expect(connections).toHaveLength(1));

    // A text frame with the reserved bits RSV2 and RSV3 set
    socket.write(Buffer.from([0xf1, 0x01, 0x41]));

    await vi.waitFor(() => expect(connections[0]!.isClosed).toBe(true));
    await settle();
    expect(uncaught).not.toHaveBeenCalled();
  });

  test('a client that does not read is disconnected instead of being buffered for without limit', () => {
    const sent: string[] = [];
    const ws: WebSocketLike = {
      // Never confirms that anything has left
      send: (data: string, _callback?: (error?: Error) => void) => {
        sent.push(data);
      },
      close: vi.fn(),
      addEventListener: () => undefined,
    };
    const connection = new WebSocketServerConnection(ws, undefined, { maxBufferedSize: 1000 });
    const message: CollectionDownMessage = ['update', { text: 'x'.repeat(400) }, 1];

    connection.send('domain', [message]);
    connection.send('domain', [message]);
    expect(connection.isClosed).toBe(false);

    connection.send('domain', [message]);
    expect(connection.isClosed).toBe(true);
    expect(sent).toHaveLength(2);
    expect(ws.close).toHaveBeenCalled();
  });
});

describe('projections', () => {
  const Account = z.object({
    id: z.string(),
    name: z.string(),
    ownerId: z.string(),
    pin: z.string(),
    flag: z.boolean().optional(),
  });

  const accountCollection = createCollection({
    domain: 'account',
    schema: Account,
    filter: filterSchema(Account),
    id: 'id',
    authorizeRead: 'disallow-all',
  });

  /** Hides `ownerId`, `pin` and `flag` - and has no filter schema of its own */
  const publicAccount = createProjection(accountCollection, {
    domain: 'publicAccount',
    schema: Account.pick({ id: true, name: true }),
    authorizeWrite: 'allow-all',
  });

  const accounts = [
    { id: '1', name: 'One', ownerId: 'alice', pin: '1111', flag: true },
    { id: '2', name: 'Two', ownerId: 'bob', pin: '2222' },
    { id: '3', name: 'Three', ownerId: 'alice', pin: '3333' },
  ];

  function setup() {
    const store = new InMemoryStore({ collection: accountCollection, initialData: accounts });
    const server = new ServerCollection({
      collection: accountCollection,
      store,
      projections: [publicAccount],
    });
    const connection = new RawConnection<unknown>(publicAccount.domain);
    server.connect(connection);

    async function query(filter: unknown) {
      const answer = await connection.up(['enable', 'q', filter, null]);
      await connection.up(['disable', 'q']);
      return answer
        .filter((message) => message[0] === 'update')
        .map((message) => (message[1] as { id: string }).id)
        .toSorted();
    }

    return { store, server, connection, query };
  }

  test.each([
    ['$ne', { pin: { $ne: '1111' } }],
    ['$nin', { ownerId: { $nin: ['alice'] } }],
    ['$nor', { $nor: [{ pin: { $gt: '15' } }] }],
    ['$exists: false', { flag: { $exists: false } }],
    ['$ne on an optional field', { flag: { $ne: true } }],
    ['$or with a visible field', { $or: [{ pin: '1111' }, { name: 'Two' }] }],
  ])('a filter with %s on hidden fields tells nothing about them', async (_name, filter) => {
    const { query } = setup();
    const result = await query(filter);

    // What the filter matches is decided by what the client gets to see - where the hidden fields don't exist
    const visible = accounts.map(({ id, name }) => ({ id, name }));
    const { matchesUntyped } = await import('@collection/filter');
    const expected = visible.filter((item) => matchesUntyped(item, filter)).map((item) => item.id);

    expect(result).toEqual(expected);
  });

  test('positive conditions on hidden fields match nothing', async () => {
    const { query } = setup();

    expect(await query({ pin: '1111' })).toEqual([]);
    expect(await query({ ownerId: { $in: ['alice'] } })).toEqual([]);
    expect(await query({ name: 'Two' })).toEqual(['2']);
  });

  test('a put replaces what the client sees: fields it leaves out are removed, hidden ones stay', async () => {
    const withFlag = createProjection(accountCollection, {
      domain: 'accountWithFlag',
      schema: Account.pick({ id: true, name: true, flag: true }),
      authorizeWrite: 'allow-all',
    });
    const store = new InMemoryStore({ collection: accountCollection, initialData: accounts });
    const server = new ServerCollection({
      collection: accountCollection,
      store,
      projections: [withFlag],
    });
    const connection = new RawConnection<unknown>(withFlag.domain);
    server.connect(connection);

    const answers = await connection.up(['put', ['c', 1], { id: '1', name: 'Renamed' }, null]);

    expect(answers).toEqual([['ack', ['c', 1], 4]]);
    expect(store.get('1')?.item).toEqual({
      id: '1',
      name: 'Renamed',
      ownerId: 'alice',
      pin: '1111',
    });
  });

  test('live changes are matched the same way', async () => {
    const { server, connection } = setup();
    await connection.up(['enable', 'q', { pin: { $ne: '1111' } }, null]);
    connection.received.length = 0;

    // With the stored item, this change would move the item out of the query
    await server.update('2', { pin: '1111' });
    await settle();

    expect(connection.ops('remove')).toEqual([]);
    expect(JSON.stringify(connection.received)).not.toContain('1111');
  });
});

describe('changes that are sent again', () => {
  const resend = (n: number) => ['delete', ['attacker', n], 'none', null];

  test('do not tell what items are like that the user can not read', async () => {
    const { open } = setupPrivate();
    const connection = open(alice);

    // Whatever is sent with a lower number afterwards counts as sent again
    await connection.up(resend(1000));
    connection.received.length = 0;

    // Item 2 belongs to bob
    const answers = await connection.up(
      ['update', ['attacker', 1], { id: '2', ops: [] }, null],
      ['update', ['attacker', 2], { id: 'missing', ops: [] }, null],
      ['update', ['attacker', 3], { id: '2', ops: [['subject', 'Hello 2']] }, null],
      ['update', ['attacker', 4], { id: '2', ops: [['subject', 'Something else']] }, null],
      ['put', ['attacker', 5], exampleEmails[1], null],
    );

    expect(answers).toEqual([
      ['ack', ['attacker', 1], null],
      ['ack', ['attacker', 2], null],
      ['ack', ['attacker', 3], null],
      ['ack', ['attacker', 4], null],
      ['ack', ['attacker', 5], null],
    ]);
  });

  test('still tell the version of items that the user can read', async () => {
    const { open } = setupPrivate();
    const connection = open(alice);
    await connection.up(resend(1000));
    connection.received.length = 0;

    expect(
      await connection.up([
        'update',
        ['attacker', 1],
        { id: '1', ops: [['subject', 'Hello 1']] },
        null,
      ]),
    ).toEqual([['ack', ['attacker', 1], 1]]);
  });
});

describe('ids', () => {
  test.each([
    ['fetch', ['fetch', [{ $regex: '^1' }]]],
    ['fetch with $ne', ['fetch', [{ $ne: null }]]],
    ['pull', ['pull', 'q', [{ $gt: '' }]]],
    ['delete', ['delete', ['c', 1], { $ne: null }, null]],
    ['update', ['update', ['c', 1], { id: { $ne: null }, ops: [] }, null]],
    ['nested', ['fetch', [{ a: { $in: ['1'] } }]]],
    ['null', ['fetch', [null]]],
  ])(
    '%s: something that is not an id ends the connection before it reaches the store',
    async (_name, message) => {
      const { open, store } = setupPrivate();
      const get = vi.spyOn(store, 'get');
      const connection = open();

      const answers = await connection.up(message);

      expect(connection.isClosed).toBe(true);
      expect(answers).toEqual([]);
      expect(get).not.toHaveBeenCalled();
    },
  );

  test('an item with something else as id is not stored', async () => {
    const collection = createCollection({
      domain: 'loose',
      schema: z.looseObject({ id: z.any() }),
      id: 'id',
      authorizeWrite: 'allow-all',
    });
    const store = new InMemoryStore({ collection });
    const server = new ServerCollection({ collection, store });
    const connection = new RawConnection<unknown>('loose');
    server.connect(connection);
    const get = vi.spyOn(store, 'get');

    expect(await connection.up(['put', ['c', 1], { id: { $ne: null } }, null])).toEqual([
      ['reject', ['c', 1], 'invalid', 'Invalid id'],
    ]);
    expect(get).not.toHaveBeenCalled();
    expect(store.getState().seq).toBe(0);
  });
});

describe('asking for items', () => {
  test('an item that is asked for many times is answered once', async () => {
    const { open } = setupPrivate();
    const connection = open(alice);
    await connection.up(['enable', 'q', {}, null]);
    connection.received.length = 0;

    const answers = await connection.up(['fetch', Array.from({ length: 5000 }, () => '1')]);

    expect(answers).toEqual([['update', exampleEmails[0], 1]]);
  });

  test('answers wait for the transport', async () => {
    const { open, store } = setupPrivate();
    const connection = open({ id: '0', name: 'Admin', isAdmin: true });
    await connection.up(['enable', 'q', {}, null]);

    for (let index = 10; index < 3010; index++) {
      store.put(createEmail(index));
    }

    connection.received.length = 0;
    let release!: () => void;
    connection.whenWritable = vi.fn(() => new Promise<void>((resolve) => (release = resolve)));

    const promise = connection.up([
      'fetch',
      Array.from({ length: 3000 }, (_, index) => String(index + 10)),
    ]);
    await promise;

    // The first chunk is out, the rest waits
    expect(connection.received.length).toBeLessThan(3000);
    expect(connection.received.length).toBeGreaterThan(0);

    connection.whenWritable = undefined;
    release();
    await settle();
    expect(connection.received).toHaveLength(3000);
  });

  test('items that the user can not read look like items that do not exist', async () => {
    const { open } = setupPrivate();
    const connection = open(alice);
    await connection.up(['enable', 'q', {}, null]);
    connection.received.length = 0;

    const [hidden, missing] = await connection.up(['fetch', ['2', 'missing']]);

    expect(hidden).toEqual(['remove', '2', 3, 0]);
    expect(missing).toEqual(['remove', 'missing', 3, 0]);

    const pulled = await connection.up(['pull', 'q', ['2', 'missing']]);
    expect(pulled.slice(0, 2)).toEqual([
      ['remove', '2', 3, 0],
      ['remove', 'missing', 3, 0],
    ]);
  });

  test('items that the user may read, but has not asked for, keep their version', async () => {
    const { open } = setupPrivate();
    const connection = open(alice);
    await connection.up(['enable', 'q', { id: '3' }, null]);
    connection.received.length = 0;

    expect(await connection.up(['fetch', ['1']])).toEqual([['remove', '1', 1]]);
  });
});

describe('changes to items that the user can not read', () => {
  test('fail like changes to items that do not exist', async () => {
    const { open, store } = setupPrivate();
    const connection = open(alice);

    const answers = await connection.up(
      ['update', ['c', 1], { id: '2', ops: [['subject', 'Mine']] }, null],
      ['update', ['c', 2], { id: 'missing', ops: [['subject', 'Mine']] }, null],
      // Would not even be valid
      ['update', ['c', 3], { id: '2', ops: [['subject', 1]] }, null],
      ['update', ['c', 4], { id: 'missing', ops: [['subject', 1]] }, null],
      ['update', ['c', 5], { id: '2', ops: [['subject', 'Mine']] }, 1, true],
      ['delete', ['c', 6], '2', null],
      ['delete', ['c', 7], 'missing', null],
    );

    expect(answers).toEqual([
      ['reject', ['c', 1], 'conflict', 'The item does not exist'],
      ['reject', ['c', 2], 'conflict', 'The item does not exist'],
      ['reject', ['c', 3], 'conflict', 'The item does not exist'],
      ['reject', ['c', 4], 'conflict', 'The item does not exist'],
      ['reject', ['c', 5], 'conflict', 'The item does not exist'],
      ['ack', ['c', 6], null],
      ['ack', ['c', 7], null],
    ]);
    expect(store.get('2')?.item).toEqual(exampleEmails[1]);
  });
});

describe('authorization', () => {
  test('a write is authorized for the item that it replaces - also if somebody else writes in between', async () => {
    const { open, store } = setupPrivate();
    const connection = open(alice);

    // Between the check and the write, the item is handed over to bob - e.g. by another node
    const put = store.put.bind(store);
    const spy = vi.spyOn(store, 'put').mockImplementationOnce((item, options) => {
      put(createEmail(1, { userId: bob.id }));
      return put(item, options);
    });

    const answers = await connection.up([
      'put',
      ['c', 1],
      createEmail(1, { subject: 'Mine' }),
      null,
    ]);

    expect(answers).toEqual([['reject', ['c', 1], 'forbidden', undefined]]);
    expect(store.get('1')?.item.userId).toBe(bob.id);
    expect(store.get('1')?.item.subject).not.toBe('Mine');
    spy.mockRestore();
  });

  test('the same goes for deletes', async () => {
    const { open, store } = setupPrivate();
    const connection = open(alice);

    const remove = store.delete.bind(store);
    vi.spyOn(store, 'delete').mockImplementationOnce((id, options) => {
      store.put(createEmail(1, { userId: bob.id }));
      return remove(id, options);
    });

    const answers = await connection.up(['delete', ['c', 1], '1', null]);

    // By now alice can not even read the item
    expect(answers).toEqual([['ack', ['c', 1], null]]);
    expect(store.get('1')?.item.userId).toBe(bob.id);
  });

  test('without somebody in between, the last write still wins', async () => {
    const { open, store } = setupPrivate();
    const connection = open(alice);

    // The client knows an old version, but does not insist on it
    const answers = await connection.up(['put', ['c', 1], createEmail(1, { subject: 'Mine' }), 0]);

    expect(answers).toEqual([['ack', ['c', 1], 4]]);
    expect(store.get('1')?.item.subject).toBe('Mine');
  });

  test('authorizeRead that does not give a clear answer allows nothing', async () => {
    const collection = createCollection({
      ...privateEmailCollection,
      domain: 'asyncRead',
      authorizeRead: (async () => true) as any,
    });
    const onError = vi.fn();
    const server = new ServerCollection({
      collection,
      store: new InMemoryStore({ collection, initialData: exampleEmails }),
      onError,
    });
    const connection = new RawConnection<User>('asyncRead', alice);
    server.connect(connection);

    expect(await connection.up(['enable', 'q', {}, null])).toEqual([['error', 'q', 'Forbidden']]);
    expect(onError).toHaveBeenCalled();
  });

  test.each([
    ['true', true, 'ack'],
    ['a promise for true', Promise.resolve(true), 'ack'],
    ['a promise for false', Promise.resolve(false), 'reject'],
    ['something truthy', 'yes', 'reject'],
    ['a promise for something truthy', Promise.resolve({}), 'reject'],
  ])('authorizeWrite that returns %s', async (_name, result, expected) => {
    const collection = createCollection({
      ...privateEmailCollection,
      domain: 'asyncWrite',
      authorizeWrite: (() => result) as any,
    });
    const store = new InMemoryStore({ collection });
    const server = new ServerCollection({ collection, store });
    const connection = new RawConnection<User>('asyncWrite', alice);
    server.connect(connection);

    const [answer] = await connection.up(['put', ['c', 1], createEmail(1), null]);

    expect(answer?.[0]).toBe(expected);
    expect(store.getState().seq).toBe(expected === 'ack' ? 1 : 0);
  });
});

describe('limits', () => {
  test('a flood of queries ends the connection', async () => {
    const { open, store } = setupPrivate({ maxRequestsPerSecond: 50 });
    const list = vi.spyOn(store, 'list');
    const connection = open(alice);

    connection.receive(
      privateEmailCollection.domain,
      Array.from({ length: 5000 }, () => ['enable', 'q', {}, null] as CollectionUpMessage),
    );
    await settle();

    expect(connection.isClosed).toBe(true);
    // 50 per second - and the second may change while they are processed
    expect(list.mock.calls.length).toBeLessThanOrEqual(100);
  });

  test('a query that is started again and again is only synced once at a time', async () => {
    const { open, store } = setupPrivate();
    // A store that takes its time, like a database
    const list = store.list.bind(store);
    const spy = vi.spyOn(store, 'list').mockImplementation((async (
      ...args: Parameters<typeof list>
    ) => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      return list(...args);
    }) as any);
    const connection = open(alice);

    connection.receive(
      privateEmailCollection.domain,
      Array.from({ length: 500 }, () => ['enable', 'q', {}, null] as CollectionUpMessage),
    );
    await new Promise((resolve) => setTimeout(resolve, 100));

    expect(connection.isClosed).toBe(false);
    // Those that were running when the query was started again, and the last one
    expect(spy.mock.calls.length).toBeLessThanOrEqual(5);
    expect(connection.ops('init')).toHaveLength(1);
  });

  test('more messages than the server can work off end the connection', async () => {
    const { open } = setupPrivate({ maxQueuedMessages: 100 });
    const connection = open(alice);

    connection.receive(
      privateEmailCollection.domain,
      Array.from({ length: 200 }, () => ['disable', 'q'] as CollectionUpMessage),
    );

    expect(connection.isClosed).toBe(true);
  });

  test('client ids are limited in length and number', async () => {
    const { open } = setupPrivate({ maxClients: 3 });
    const connection = open(alice);

    const answers = await connection.up(
      ...Array.from({ length: 5 }, (_, index) => [
        'delete',
        [`client${index}`, 1],
        'missing',
        null,
      ]),
    );
    expect(answers.map((answer) => answer[0]).toSorted()).toEqual([
      'ack',
      'ack',
      'ack',
      'reject',
      'reject',
    ]);

    await connection.up(['delete', ['x'.repeat(1000), 1], 'missing', null]);
    expect(connection.isClosed).toBe(true);
  });
});

describe('encoding', () => {
  test('__proto__ as key is refused', () => {
    const message = JSON.parse(
      '[["put",["c",1],{"id":"1","__proto__":{"isAdmin":true},"d":"~d0"},null]]',
    );

    expect(() => decodeMessages(message)).toThrow('Invalid encoding');
  });

  test('a filter with a bigint gets an answer', async () => {
    const { open } = setupPrivate();
    const connection = open(alice);

    const answers = await connection.up(['enable', 'q', { subject: 10n }, null]);

    expect(answers.at(-1)?.[0]).toBe('init');
  });
});

describe('changes that are written together', () => {
  test('a change that has to be done again is not mistaken for one that was sent again', async () => {
    const { store, open } = setupPrivate();
    const connection = open();
    const writeMany = store.writeMany.bind(store);

    // Somebody else has written the first item in the meantime
    vi.spyOn(store, 'writeMany').mockImplementationOnce((writes) => [
      { conflict: true },
      ...writeMany(writes.slice(1)),
    ]);

    await connection.up(
      ['put', ['c', 2], createEmail(101), null],
      ['put', ['c', 3], createEmail(102), null],
    );

    expect(store.get('101')).not.toBeNull();
    expect(store.get('102')).not.toBeNull();
    expect(connection.ops('reject')).toEqual([]);
    expect(connection.ops('ack').map((ack) => [ack[1], typeof ack[2]])).toEqual(
      expect.arrayContaining([
        [['c', 2], 'number'],
        [['c', 3], 'number'],
      ]),
    );
  });

  test('if telling others about a change fails, the change is still confirmed once', async () => {
    let calls = 0;
    const store = new InMemoryStore({ collection: privateEmailCollection });
    const onError = vi.fn();
    const server = new ServerCollection({
      collection: privateEmailCollection,
      store,
      onError,
      backplane: {
        publish() {
          if (++calls === 2) {
            throw new Error('Backplane is down');
          }
        },
        subscribe: () => () => undefined,
      },
    });
    const connection = new RawConnection<User>(privateEmailCollection.domain, alice);
    server.connect(connection);

    await connection.up(
      ['put', ['c', 1], createEmail(101), null],
      ['put', ['c', 2], createEmail(102), null],
      ['put', ['c', 3], createEmail(103), null],
    );

    expect(connection.ops('reject')).toEqual([]);
    expect(connection.ops('ack').map((ack) => ack[1])).toEqual([
      ['c', 1],
      ['c', 2],
      ['c', 3],
    ]);
    expect(onError).toHaveBeenCalled();

    // The connection can still write as much as before
    await connection.up(['put', ['c', 4], createEmail(104), null]);
    expect(store.get('104')).not.toBeNull();
  });

  test('a change that the store can not handle only fails itself', async () => {
    const { store, open, onError } = setupPrivate();
    const victim = open();
    const attacker = open(bob);

    vi.spyOn(store, 'getMany').mockImplementationOnce(() => {
      throw new Error('The store can not handle one of the ids');
    });

    attacker.receive(
      attacker.domain,
      encodeMessages([['delete', ['a', 1], 'whatever', null]] as CollectionUpMessage[]),
    );
    await victim.up(
      ['put', ['v', 1], createEmail(101), null],
      ['put', ['v', 2], createEmail(102), null],
    );

    expect(victim.ops('reject')).toEqual([]);
    expect(store.get('101')).not.toBeNull();
    expect(store.get('102')).not.toBeNull();
    expect(onError).toHaveBeenCalled();
  });

  test('ids that a database would refuse are invalid', async () => {
    const { open } = setupPrivate();
    const connection = open();

    for (const id of [
      { 'x\0y': 1 },
      { '': 1 },
      'x'.repeat(2000),
      Array.from({ length: 100 }, () => 1),
    ]) {
      const answers = await connection.up(['delete', ['c', 1], id, null]);
      expect(answers.filter(([op]) => op === 'ack' || op === 'reject')).toEqual([]);
    }
  });

  test('a put with a version on an item that the user can not see is answered like for a missing item', async () => {
    const { open } = setupPrivate();
    const connection = open(bob);
    const mine = (id: number) => createEmail(id, { userId: bob.id });

    const hidden = await connection.up(['put', ['c', 1], mine(1), 999, true]);
    const missing = await connection.up(['put', ['c', 2], mine(77), 999, true]);

    expect(hidden.map(([op, , reason]) => [op, reason])).toEqual(
      missing.map(([op, , reason]) => [op, reason]),
    );
    expect(missing[0]?.[0]).toBe('reject');
  });
});
