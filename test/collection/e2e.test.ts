import {
  admin,
  alice,
  bob,
  createEmail,
  exampleEmails,
  exampleUsers,
  privateEmailCollection,
  sortById,
  TestStorage,
  type Email,
  userCollection,
  type User,
} from './fixtures';
// @vitest-environment node
import { createClientCollection, type ClientCollection } from '@collection/client';
import type { Filter } from '@collection/filter';
import { InMemoryStore } from '@collection/inMemoryStore';
import { ServerCollection, ServerCollectionHub } from '@collection/server';
import { WebSocketClientConnection } from '@collection/websocketClientConnection';
import { WebSocketServerConnection } from '@collection/websocketServerConnection';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, test, vi } from 'vite-plus/test';
import { WebSocket, WebSocketServer } from 'ws';

const ids = (items: Iterable<{ id: string }>) => sortById(items).map((x) => x.id);
const users: Record<string, User> = { alice, bob, admin };
const cleanup: (() => void)[] = [];

afterEach(() => {
  for (const action of cleanup.splice(0)) {
    action();
  }
});

/** A real server: WebSocket server + hub with two collections. The user is taken from the url. */
function startServer(options: { port?: number; emailStore?: InMemoryStore<any> } = {}) {
  const emailStore: InMemoryStore<typeof privateEmailCollection> =
    options.emailStore ??
    new InMemoryStore({ collection: privateEmailCollection, initialData: exampleEmails });
  const emailServer = new ServerCollection({
    collection: privateEmailCollection,
    store: emailStore,
    changelogSize: 20,
  });
  const userServer = new ServerCollection({
    collection: userCollection,
    store: new InMemoryStore({ collection: userCollection, initialData: exampleUsers }),
  });
  const hub = new ServerCollectionHub({ collections: [emailServer, userServer] });
  const wss = new WebSocketServer({ port: options.port ?? 0 });

  wss.on('connection', (socket, request) => {
    const name = new URL(request.url ?? '/', 'http://localhost').searchParams.get('user') ?? '';
    const user = users[name];

    if (!user) {
      socket.close();
      return;
    }

    hub.connect(new WebSocketServerConnection(socket, user));
  });

  const stop = () => {
    for (const socket of wss.clients) {
      socket.terminate();
    }

    wss.close();
    hub.dispose();
  };
  cleanup.push(stop);

  return {
    emailStore,
    emailServer,
    userServer,
    wss,
    stop,
    get port() {
      return (wss.address() as AddressInfo).port;
    },
    /** Kill all sockets without stopping the server */
    dropConnections() {
      for (const socket of wss.clients) {
        socket.terminate();
      }
    },
  };
}

function connect(port: number | (() => number), user: string, storage?: TestStorage) {
  const connection = new WebSocketClientConnection({
    url: () => `ws://localhost:${typeof port === 'function' ? port() : port}/?user=${user}`,
    WebSocket: WebSocket as any,
    reconnectDelay: 20,
    maxReconnectDelay: 50,
  });
  cleanup.push(() => connection.close());

  const emails = createClientCollection({
    collection: privateEmailCollection,
    connection,
    storage,
    storageKey: `${user}:email:`,
  });
  const userClient = createClientCollection({ collection: userCollection, connection });

  return { connection, emails, users: userClient };
}

function watch(client: ClientCollection<typeof privateEmailCollection>, query: Filter<Email> = {}) {
  const collQuery = client.getQuery(query);
  cleanup.push(collQuery.subscribe(() => undefined));
  return collQuery;
}

const synced = (...queries: { get(): { status: string } }[]) =>
  vi.waitFor(() => {
    for (const query of queries) {
      expect(query.get().status).toBe('synced');
    }
  });

describe('end to end via WebSocket', () => {
  test('clients fetch items of multiple collections through one socket', async () => {
    const server = startServer();
    const client = connect(server.port, 'alice');

    const [emails, allUsers] = await Promise.all([client.emails.get({}), client.users.get({})]);

    expect(emails).toEqual([exampleEmails[0], exampleEmails[2]]);
    expect(emails[0]?.modifiedOn).toBeInstanceOf(Date);
    expect(allUsers).toEqual(exampleUsers);
    expect(server.wss.clients.size).toBe(1);
  });

  test('queries with dates work', async () => {
    const server = startServer();
    const client = connect(server.port, 'admin');

    expect(ids(await client.emails.get({ modifiedOn: { $gte: new Date('2026-01-02') } }))).toEqual([
      '2',
      '3',
    ]);
    expect(
      ids(
        await client.emails.get({
          modifiedOn: { $lte: new Date('2026-01-02') },
          userId: { $in: ['1', '2'] },
        }),
      ),
    ).toEqual(['1', '2']);
  });

  test('unknown users are turned away', async () => {
    const server = startServer();
    const client = connect(server.port, 'mallory');
    const query = watch(client.emails);

    await new Promise((resolve) => setTimeout(resolve, 100));

    expect(query.get()).toMatchObject({ status: 'pending', items: [] });
  });

  test('a change by one client shows up at all clients that are allowed to see it', async () => {
    const server = startServer();
    const a = connect(server.port, 'alice');
    const b = connect(server.port, 'bob');
    const c = connect(server.port, 'admin');
    const queries = [watch(a.emails), watch(b.emails), watch(c.emails)] as const;
    await synced(...queries);

    const email = createEmail(4, { userId: '1', modifiedOn: new Date('2026-02-01T10:00:00Z') });
    await a.emails.update(email);

    await vi.waitFor(() => expect(c.emails.getItem('4')).toEqual(email));
    expect(server.emailStore.get('4')?.item).toEqual(email);
    expect(a.emails.getItem('4')).toEqual(email);
    expect(b.emails.getItem('4')).toBe(undefined);
    expect(ids(queries[2].get().items)).toEqual(['1', '2', '3', '4']);

    await c.emails.delete('4');
    await vi.waitFor(() => expect(a.emails.getItem('4')).toBe(undefined));
    expect(ids(queries[0].get().items)).toEqual(['1', '3']);
  });

  test('the server rejects what a user is not allowed to do', async () => {
    const server = startServer();
    const a = connect(server.port, 'alice');
    const query = watch(a.emails);
    await synced(query);

    await expect(a.emails.update(createEmail(2, { userId: '2' }))).rejects.toMatchObject({
      rejection: { reason: 'forbidden' },
    });
    await expect(a.emails.update({ id: 'x' } as any)).rejects.toMatchObject({
      rejection: { reason: 'invalid' },
    });

    expect(server.emailStore.get('2')?.item).toEqual(exampleEmails[1]);
    expect(ids(query.get().items)).toEqual(['1', '3']);
  });

  test('clients reconnect automatically and catch up', async () => {
    const server = startServer();
    const a = connect(server.port, 'alice');
    const query = watch(a.emails);
    await synced(query);

    const statuses: boolean[] = [];
    a.connection.onStatus((isConnected) => statuses.push(isConnected));

    server.dropConnections();
    await server.emailServer.put(createEmail(4));
    await server.emailServer.put(createEmail(1, { subject: 'Updated' }));
    await server.emailServer.delete('3');

    await vi.waitFor(() => expect(statuses).toEqual([false, true]));
    await synced(query);

    expect(ids(query.get().items)).toEqual(['1', '4']);
    expect(a.emails.getItem('1')?.subject).toBe('Updated');
  });

  test('changes made while offline are synchronized after reconnecting', async () => {
    const server = startServer();
    const a = connect(server.port, 'alice');
    const c = connect(server.port, 'admin');
    const queryA = watch(a.emails);
    const queryC = watch(c.emails);
    await synced(queryA, queryC);

    // Make reconnecting fail for a while
    let offline = true;
    const start = (a.connection as any).start.bind(a.connection);
    (a.connection as any).start = () => {
      if (offline) {
        (a.connection as any).timer = setTimeout(() => (a.connection as any).start(), 10);
      } else {
        start();
      }
    };
    a.connection.reconnect();
    await vi.waitFor(() => expect(a.connection.isConnected).toBe(false));

    const promise = a.emails.update(createEmail(1, { subject: 'Offline' }));
    void a.emails.delete('3');
    await c.emails.update(createEmail(5, { userId: '1' }));
    expect(ids(queryA.get().items)).toEqual(['1']);
    expect(server.emailStore.get('1')?.item.subject).toBe('Hello 1');

    offline = false;
    await promise;
    await synced(queryA);
    await vi.waitFor(() => expect(a.emails.pending).toEqual([]));

    expect(ids(queryA.get().items)).toEqual(['1', '5']);
    expect(server.emailStore.get('1')?.item.subject).toBe('Offline');
    expect(server.emailStore.get('3')).toBe(null);
    await vi.waitFor(() => expect(ids(queryC.get().items)).toEqual(['1', '2', '5']));
    expect(c.emails.getItem('1')?.subject).toBe('Offline');
  });

  test('clients survive a server restart that keeps the data', async () => {
    const server = startServer();
    const { port, emailStore } = server;
    const a = connect(port, 'admin');
    const query = watch(a.emails);
    await synced(query);

    server.stop();
    await vi.waitFor(() => expect(a.connection.isConnected).toBe(false));

    // Data changes while no server is running
    emailStore.put(createEmail(4));
    emailStore.delete('2');

    startServer({ port, emailStore });
    await synced(query);

    expect(ids(query.get().items)).toEqual(['1', '3', '4']);
  });

  test('clients survive a server restart that loses the data', async () => {
    const server = startServer();
    const { port } = server;
    const a = connect(port, 'admin');
    const query = watch(a.emails);
    await synced(query);
    const oldEpoch = query.cursor?.[0];

    server.stop();
    await vi.waitFor(() => expect(a.connection.isConnected).toBe(false));

    startServer({
      port,
      emailStore: new InMemoryStore({
        collection: privateEmailCollection,
        initialData: [createEmail(1, { subject: 'Fresh' }), createEmail(9)],
      }),
    });
    await synced(query);

    expect(ids(query.get().items)).toEqual(['1', '9']);
    expect(a.emails.getItem('1')?.subject).toBe('Fresh');
    expect(query.cursor?.[0]).not.toBe(oldEpoch);
  });

  test('a reloaded app starts with persisted data and only fetches changes', async () => {
    const server = startServer();
    const storage = new TestStorage(1);

    const first = connect(server.port, 'alice', storage);
    await synced(watch(first.emails));
    await first.emails.flushStorage();
    first.connection.close();

    await server.emailServer.put(createEmail(4));

    const second = connect(server.port, 'alice', storage);
    const received: string[] = [];
    second.connection.onMessage('privateEmail', (message) => received.push(message[0]));
    const query = watch(second.emails);
    await second.emails.ready;

    expect(ids(query.get().items)).toEqual(['1', '3']);
    await synced(query);

    expect(ids(query.get().items)).toEqual(['1', '3', '4']);
    expect(received).toEqual(['update', 'init']);
  });

  test('many items are transferred completely', async () => {
    const initialData = Array.from({ length: 5000 }, (_, index) =>
      createEmail(index, { userId: String(index % 2) }),
    );
    const server = startServer({
      emailStore: new InMemoryStore({ collection: privateEmailCollection, initialData }),
    });
    const a = connect(server.port, 'admin');
    const query = watch(a.emails, { userId: '1' });
    await synced(query);

    expect(query.get().items).toHaveLength(2500);

    const statuses: boolean[] = [];
    a.connection.onStatus((isConnected) => statuses.push(isConnected));

    // More changes than the changelog holds
    server.dropConnections();
    for (let index = 0; index < 50; index++) {
      await server.emailServer.delete(String(index * 2 + 1));
    }
    await vi.waitFor(() => expect(statuses).toEqual([false, true]));
    await synced(query);

    expect(query.get().items).toHaveLength(2450);
  });
});
