import { alice, Email, exampleEmails } from './fixtures';
import { CollectionRejectError, createClientCollection } from '@collection/client';
import { createCollection } from '@collection/collection';
import { DirectConnection } from '@collection/directConnection';
import { InMemoryStore } from '@collection/inMemoryStore';
import { ServerCollection, StoreRejection } from '@collection/server';
import type { StoreWriteOptions } from '@collection/store';
import { describe, expect, test, vi } from 'vite-plus/test';

const collection = createCollection({
  domain: 'emails',
  schema: Email,
  id: 'id',
  authorizeWrite: 'allow-all',
});

class RuleStore extends InMemoryStore<typeof collection> {
  seen: (StoreWriteOptions | undefined)[] = [];

  override put(item: Email, options?: StoreWriteOptions) {
    this.seen.push(options);
    if (item.subject === 'taken') throw new StoreRejection('conflict', 'That subject is taken.');
    if (item.subject === 'broken') throw new Error('disk full');
    if (item.subject === 'twin') return super.put({ ...item, subject: 'twin (2)' }, options);
    return super.put(item, options);
  }
}

function setup() {
  const store = new RuleStore({ collection, initialData: exampleEmails });
  const onError = vi.fn();
  const server = new ServerCollection({ collection, store, onError });
  const link = new DirectConnection({ user: alice, accept: (c) => server.connect(c) });
  const onReject = vi.fn();
  const client = createClientCollection({ collection, connection: link.client, onReject });
  return { store, server, client, onReject, onError };
}

describe('stores and client writes', () => {
  test('a store learns the user of a client write, not of its own writes', async () => {
    const { store, server, client } = setup();
    await client.get({});
    await client.update(exampleEmails[0]!.id, { subject: 'changed' });
    await server.put({ ...exampleEmails[1]!, subject: 'by the server' });

    expect(store.seen.map((options) => options?.user)).toEqual([alice, undefined]);
  });

  test('a StoreRejection rejects the write with its reason and message', async () => {
    const { client, onReject, onError } = setup();
    await client.get({});
    const result = client.update(exampleEmails[0]!.id, { subject: 'taken' });

    await expect(result).rejects.toBeInstanceOf(CollectionRejectError);
    expect(onReject).toHaveBeenCalledWith(
      expect.objectContaining({ reason: 'conflict', message: 'That subject is taken.' }),
    );
    expect(onError).not.toHaveBeenCalled();
    expect(client.getItem(exampleEmails[0]!.id)?.subject).toBe(exampleEmails[0]!.subject);
  });

  test('other errors of a store are reported and rejected as error', async () => {
    const { client, onReject, onError } = setup();
    await client.get({});

    await expect(client.update(exampleEmails[0]!.id, { subject: 'broken' })).rejects.toThrow();
    expect(onReject).toHaveBeenCalledWith(expect.objectContaining({ reason: 'error' }));
    expect(onError).toHaveBeenCalled();
  });

  test('a client gets what the store has made of its write', async () => {
    const { client } = setup();
    const query = client.getQuery({});
    const unsubscribe = query.subscribe(() => undefined);
    await client.get({});
    await client.update(exampleEmails[0]!.id, { subject: 'twin' });

    await vi.waitFor(() => expect(client.getItem(exampleEmails[0]!.id)?.subject).toBe('twin (2)'));
    expect(query.get().items.find((x) => x.id === exampleEmails[0]!.id)?.subject).toBe('twin (2)');
    unsubscribe();
  });
});
