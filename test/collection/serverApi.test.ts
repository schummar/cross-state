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
      store: {
        ...new InMemoryStore({ collection: emailCollection }),
        getState: () => Promise.reject(new Error('Database down')),
      } as unknown as InMemoryStore<typeof emailCollection>,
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
