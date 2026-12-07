import { createEmail, emailCollection, settle, setup } from './fixtures';
import { CLOSE_UNAUTHORIZED, ServerConnection } from '@collection/connection';
import { InMemoryStore } from '@collection/inMemoryStore';
import { ServerCollection } from '@collection/server';
import { describe, expect, test, vi } from 'vite-plus/test';

describe('reading on the server', () => {
  test('get and list', async () => {
    const { server } = setup();

    expect(await server.get('1')).toMatchObject({ id: '1', subject: 'Hello 1' });
    expect(await server.get('nope')).toBe(null);
    expect((await server.list({ userId: '1' })).map((item) => item.id).sort()).toEqual(['1', '3']);
    expect(await server.list()).toHaveLength(3);
  });
});

describe('loaded', () => {
  test('a store that has been filled before is loaded right away', async () => {
    const { server } = setup();
    await server.ready;

    expect(server.isLoaded).toBe(true);
    await server.loaded;
  });

  test('an empty store is loaded with the first write', async () => {
    const server = new ServerCollection({
      collection: emailCollection,
      store: new InMemoryStore({ collection: emailCollection }),
    });
    const loaded = vi.fn();
    void server.loaded.then(loaded);
    await settle();
    expect(server.isLoaded).toBe(false);
    expect(loaded).not.toHaveBeenCalled();

    await server.putMany([createEmail(1)]);
    await settle();
    expect(server.isLoaded).toBe(true);
    expect(loaded).toHaveBeenCalled();
  });
});

describe('onError', () => {
  test('errors that have no caller go to onError', async () => {
    const onError = vi.fn();
    const server = new ServerCollection({
      collection: emailCollection,
      store: Object.assign(new InMemoryStore({ collection: emailCollection }), {
        getState: () => Promise.reject(new Error('Database down')),
      }),
      onError,
    });

    await expect(server.ready).rejects.toThrow('Database down');
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'Database down' }),
      'Failed to start',
    );
  });
});

class TestConnection extends ServerConnection {
  closedWith?: [number | undefined, string | undefined];

  send(): void {}

  close(code?: number, reason?: string): void {
    this.closedWith = [code, reason];
    this.notifyClose();
  }
}

describe('sessions', () => {
  test('a connection closes when its session expires', () => {
    vi.useFakeTimers();
    try {
      const connection = new TestConnection();
      connection.expireAt(Date.now() + 60_000);

      vi.advanceTimersByTime(59_000);
      expect(connection.isClosed).toBe(false);

      vi.advanceTimersByTime(1000);
      expect(connection.isClosed).toBe(true);
      expect(connection.closedWith).toEqual([CLOSE_UNAUTHORIZED, 'Session expired']);
    } finally {
      vi.useRealTimers();
    }
  });

  test('the expiry can be moved and cancelled', () => {
    vi.useFakeTimers();
    try {
      const connection = new TestConnection();
      connection.expireAt(Date.now() + 1000);
      connection.expireAt(new Date(Date.now() + 5000));
      vi.advanceTimersByTime(2000);
      expect(connection.isClosed).toBe(false);

      connection.expireAt(null);
      vi.advanceTimersByTime(10_000);
      expect(connection.isClosed).toBe(false);

      connection.expireAt(Date.now() - 1);
      expect(connection.isClosed).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('write batching', () => {
  /** The first write has reached the store */
  const inFlight = () => new Promise((resolve) => setTimeout(resolve, 2));

  // like a database: every write takes a while
  function slowStore() {
    const inner = new InMemoryStore({ collection: emailCollection });
    const delay = () => new Promise((resolve) => setTimeout(resolve, 10));
    const put = vi.fn(async (...args: Parameters<typeof inner.put>) => {
      await delay();
      return inner.put(...args);
    });
    const writeMany = vi.fn(async (...args: Parameters<typeof inner.writeMany>) => {
      await delay();
      return inner.writeMany(...args);
    });
    const store: InMemoryStore<typeof emailCollection> = Object.assign(Object.create(inner), {
      put,
      writeMany,
    });
    return { store, put, writeMany };
  }

  test('writes that arrive while another one is written are written together', async () => {
    const { store, put, writeMany } = slowStore();
    const server = new ServerCollection({ collection: emailCollection, store });
    await server.ready;

    const first = server.put(createEmail(1));
    await inFlight();
    const rest = [2, 3, 4].map((i) => server.put(createEmail(i)));
    const deleted = server.delete('1');

    expect(await first).toMatchObject({ item: { id: '1' } });
    const records = await Promise.all(rest);
    expect(records.map((record) => record.item.id)).toEqual(['2', '3', '4']);
    expect(await deleted).toBe(true);

    // the first one alone, everything that came in meanwhile in one go
    expect(put).toHaveBeenCalledTimes(1);
    expect(writeMany).toHaveBeenCalledTimes(1);
    expect(writeMany.mock.calls[0]![0]).toHaveLength(4);
    expect((await server.list()).map((item) => item.id).sort()).toEqual(['2', '3', '4']);
  });

  test('putMany callers get their own results back', async () => {
    const { store } = slowStore();
    const server = new ServerCollection({ collection: emailCollection, store });
    await server.ready;

    const [a, b, c] = await Promise.all([
      server.putMany([createEmail(1), createEmail(2)]),
      server.putMany([createEmail(3)]),
      server.putMany([createEmail(4), createEmail(5), createEmail(6)]),
    ]);

    expect(a.map((record) => record.item.id)).toEqual(['1', '2']);
    expect(b.map((record) => record.item.id)).toEqual(['3']);
    expect(c.map((record) => record.item.id)).toEqual(['4', '5', '6']);
  });

  test('wait holds the first write back to collect more', async () => {
    const { store, put, writeMany } = slowStore();
    const server = new ServerCollection({
      collection: emailCollection,
      store,
      batchWrites: { wait: 20 },
    });
    await server.ready;

    await Promise.all([1, 2, 3].map((i) => server.put(createEmail(i))));

    expect(put).not.toHaveBeenCalled();
    expect(writeMany).toHaveBeenCalledTimes(1);
  });

  test('can be turned off', async () => {
    const { store, put, writeMany } = slowStore();
    const server = new ServerCollection({ collection: emailCollection, store, batchWrites: false });
    await server.ready;

    await Promise.all([1, 2, 3].map((i) => server.put(createEmail(i))));

    expect(put).toHaveBeenCalledTimes(3);
    expect(writeMany).not.toHaveBeenCalled();
  });

  test('if a batch fails, all its writes fail', async () => {
    const { store, writeMany } = slowStore();
    const server = new ServerCollection({
      collection: emailCollection,
      store,
      onError: () => undefined,
    });
    await server.ready;

    const first = server.put(createEmail(1));
    await inFlight();
    writeMany.mockRejectedValueOnce(new Error('Database down'));
    const rest = Promise.allSettled([2, 3].map((i) => server.put(createEmail(i))));

    await first;
    expect(
      (await rest).map((result) => result.status === 'rejected' && String(result.reason)),
    ).toEqual(['Error: Database down', 'Error: Database down']);
  });
});
