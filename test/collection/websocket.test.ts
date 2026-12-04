// @vitest-environment node
import { createClientCollection } from '@collection/client';
import { createCollection } from '@collection/collection';
import { CLOSE_UNAUTHORIZED, type ConnectionState } from '@collection/connection';
import { InMemoryStore } from '@collection/inMemoryStore';
import { ServerCollection } from '@collection/server';
import { WebSocketClientConnection } from '@collection/websocketClientConnection';
import {
  COLLECTION_DEFLATE,
  WebSocketServerConnection,
} from '@collection/websocketServerConnection';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, describe, expect, test, vi } from 'vite-plus/test';
import { WebSocket, WebSocketServer, type PerMessageDeflateOptions } from 'ws';
import { z } from 'zod';

const Job = z.object({
  id: z.string(),
  name: z.string(),
  status: z.string(),
  progress: z.number(),
  history: z.array(z.object({ at: z.number(), message: z.string() })),
});

const jobCollection = createCollection({ domain: 'job', schema: Job, id: 'id' });

const jobs = Array.from({ length: 500 }, (_, index) => ({
  id: `job-${index}`,
  name: `Index job number ${index} for the main catalogue`,
  status: index % 3 ? 'done' : 'running',
  progress: index % 100,
  history: Array.from({ length: 10 }, (_, step) => ({
    at: 1_700_000_000_000 + index * 10_000 + step * 1000,
    message: `Step ${step} of job ${index} finished without problems`,
  })),
}));

const cleanup: (() => unknown)[] = [];

afterEach(async () => {
  for (const action of cleanup.splice(0).toReversed()) {
    await action();
  }
});

const results: Record<string, number> = {};

afterAll(() => {
  if (Object.keys(results).length > 0) {
    // oxlint-disable-next-line no-console
    console.log('\nWebSocket transport\n' + JSON.stringify(results, null, 2));
  }
});

async function startServer(
  options: {
    perMessageDeflate?: boolean | PerMessageDeflateOptions;
    path?: string;
    onConnection?: (connection: WebSocketServerConnection) => void;
  } = {},
) {
  const server = new ServerCollection({
    collection: jobCollection,
    store: new InMemoryStore({ collection: jobCollection, initialData: jobs }),
  });
  const wss = new WebSocketServer({
    port: 0,
    path: options.path,
    perMessageDeflate: options.perMessageDeflate ?? false,
  });
  await new Promise((resolve) => wss.once('listening', resolve));

  wss.on('connection', (socket) => {
    const connection = new WebSocketServerConnection(socket);
    server.connect(connection);
    options.onConnection?.(connection);
  });

  cleanup.push(() => {
    for (const socket of wss.clients) {
      socket.terminate();
    }
    wss.close();
    server.dispose();
  });

  return { server, wss, port: (wss.address() as AddressInfo).port };
}

function connectClient(options: ConstructorParameters<typeof WebSocketClientConnection>[0]) {
  const connection = new WebSocketClientConnection({
    WebSocket: WebSocket as unknown as typeof globalThis.WebSocket,
    reconnectDelay: 20,
    ...options,
  });
  const client = createClientCollection({ collection: jobCollection, connection });
  cleanup.push(() => {
    client.dispose();
    connection.close();
  });
  return { connection, client };
}

/** Bytes that arrived at the client's socket - after compression */
function bytesRead(connection: WebSocketClientConnection): number {
  return (connection.ws as unknown as { _socket: { bytesRead: number } })._socket.bytesRead;
}

describe('compression', () => {
  async function initialSync(perMessageDeflate: boolean | PerMessageDeflateOptions) {
    const { port } = await startServer({ perMessageDeflate });
    const { connection, client } = connectClient({ url: `ws://localhost:${port}` });
    const items = await client.get({});
    expect(items).toHaveLength(500);
    return bytesRead(connection);
  }

  test('the initial sync shrinks to a fraction with permessage-deflate', async () => {
    const plain = await initialSync(false);
    const recommended = await initialSync(COLLECTION_DEFLATE);
    const defaults = await initialSync(true);

    results['initial sync of 500 items, uncompressed (bytes)'] = plain;
    results['initial sync, with COLLECTION_DEFLATE (bytes)'] = recommended;
    results['initial sync, with ws defaults for perMessageDeflate (bytes)'] = defaults;

    expect(recommended).toBeLessThan(plain / 5);
  });

  test('live changes are compressed, too', async () => {
    const measure = async (perMessageDeflate: boolean | PerMessageDeflateOptions) => {
      const { port, server } = await startServer({ perMessageDeflate });
      const { connection, client } = connectClient({ url: `ws://localhost:${port}` });
      await client.get({});
      const before = bytesRead(connection);

      await server.putMany(jobs.map((job) => ({ ...job, status: 'archived' })));
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(client.getItem('job-499')?.status).toBe('archived');
      return bytesRead(connection) - before;
    };

    results['batch of 500 changes, uncompressed (bytes)'] = await measure(false);
    results['batch of 500 changes, with COLLECTION_DEFLATE (bytes)'] =
      await measure(COLLECTION_DEFLATE);
  });
});

describe('auth failures', () => {
  test('a connection that is closed as unauthorized does not reconnect by itself', async () => {
    let refuse = true;
    let attempts = 0;
    const { port } = await startServer({
      onConnection(connection) {
        attempts++;
        if (refuse) {
          connection.close(CLOSE_UNAUTHORIZED, 'Not signed in');
        }
      },
    });

    const { connection } = connectClient({ url: `ws://localhost:${port}` });
    const closes: number[] = [];
    connection.onClose((info) => closes.push(info.code));

    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(attempts).toBe(1);
    expect(connection.isConnected).toBe(false);
    expect(connection.lastClose).toEqual({
      code: CLOSE_UNAUTHORIZED,
      reason: 'Not signed in',
      stopped: true,
    });
    expect(closes).toEqual([CLOSE_UNAUTHORIZED]);

    // After signing in
    refuse = false;
    connection.retry();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(attempts).toBe(2);
    expect(connection.isConnected).toBe(true);
    expect(connection.lastClose).toBeUndefined();
  });

  test('other failures are retried', async () => {
    let attempts = 0;
    const { port } = await startServer({
      onConnection(connection) {
        if (++attempts < 3) {
          connection.close();
        }
      },
    });

    const { connection } = connectClient({ url: `ws://localhost:${port}` });
    await new Promise((resolve) => setTimeout(resolve, 400));

    expect(attempts).toBe(3);
    expect(connection.isConnected).toBe(true);
  });
});

describe('url', () => {
  test('a path on the current origin', async () => {
    const { port } = await startServer({ path: '/sync' });
    const previous = (globalThis as { window?: unknown }).window;
    (globalThis as { window?: unknown }).window = {
      location: { origin: `http://localhost:${port}` },
    };
    cleanup.push(() => {
      (globalThis as { window?: unknown }).window = previous;
    });

    const { client } = connectClient({ path: '/sync' });
    expect(await client.get({})).toHaveLength(500);
  });
});

describe('connection state', () => {
  test('tells connecting, connected, reconnecting, stopped and closed apart', async () => {
    let refuse = false;
    const { port } = await startServer({
      onConnection(connection) {
        if (refuse) {
          connection.close(CLOSE_UNAUTHORIZED, 'Not signed in');
        }
      },
    });

    // Nothing listens there yet
    const unused = new WebSocketServer({ port: 0 });
    await new Promise((resolve) => unused.once('listening', resolve));
    const deadPort = (unused.address() as AddressInfo).port;
    await new Promise((resolve) => unused.close(resolve));
    let target = deadPort;

    const { connection, client } = connectClient({
      url: () => `ws://localhost:${target}`,
      reconnectDelay: 200,
    });
    const states: ConnectionState[] = [client.connectionState.get()];
    client.connectionState.subscribe((state) => states.push(state), { runNow: false });

    expect(connection.connectionState).toMatchObject({ status: 'connecting', attempt: 0 });

    // The first attempt fails before there ever was a connection: still connecting, waiting for the next try
    await vi.waitFor(() => expect(connection.connectionState.nextRetryAt).toBeDefined());
    const waiting = connection.connectionState;
    expect(waiting).toMatchObject({ status: 'connecting', attempt: 1 });
    expect(waiting.lastClose).toMatchObject({ stopped: false });
    expect(waiting.nextRetryAt).toBeGreaterThan(Date.now() - 50);
    expect(waiting.nextRetryAt).toBeLessThanOrEqual(Date.now() + 200);

    target = port;
    await vi.waitFor(() => expect(connection.connectionState.status).toBe('connected'));
    expect(connection.connectionState).toEqual({ status: 'connected', attempt: 0 });
    expect(client.connectionState.get()).toEqual(connection.connectionState);
    expect(client.isConnected.get()).toBe(true);

    // Lost after it was connected: reconnecting - until the server refuses the user
    refuse = true;
    connection.reconnect();
    await vi.waitFor(() => expect(connection.connectionState.status).toBe('stopped'));
    expect(connection.connectionState.lastClose).toEqual({
      code: CLOSE_UNAUTHORIZED,
      reason: 'Not signed in',
      stopped: true,
    });
    expect(connection.connectionState.nextRetryAt).toBeUndefined();
    expect(client.isConnected.get()).toBe(false);

    refuse = false;
    connection.retry();
    expect(connection.connectionState.status).toBe('reconnecting');
    await vi.waitFor(() => expect(connection.connectionState.status).toBe('connected'));

    connection.close();
    expect(connection.connectionState.status).toBe('closed');

    const statuses = states
      .map((state) => state.status)
      .filter((status, index, all) => status !== all[index - 1]);
    expect(statuses).toEqual([
      'connecting',
      'connected',
      'reconnecting',
      // The server accepts the socket, then closes it
      'connected',
      'stopped',
      'reconnecting',
      'connected',
      'closed',
    ]);
  });
});
