import { createEmail, emailCollection, Email, settle, setup } from './fixtures';
import { createClientCollection } from '@collection/client';
import { DirectConnection } from '@collection/directConnection';
import { CollectionValidationError } from '@collection/server';
import { stripUndefined } from '@collection/store';
import { describe, expect, test } from 'vite-plus/test';

describe('server writes are validated', () => {
  test('an invalid item is neither stored nor sent', async () => {
    const { server, store, createPeer } = setup();
    const peer = createPeer();
    using _ = peer.client.getQuery({}).subscribe(() => undefined);
    await settle();
    peer.clear();

    const invalid = { ...createEmail(9), subject: 42 } as unknown as Email;
    await expect(server.put(invalid)).rejects.toThrow(CollectionValidationError);
    await expect(server.put(invalid)).rejects.toThrow('subject');
    await expect(server.update('1', { subject: 42 as unknown as string })).rejects.toThrow(
      CollectionValidationError,
    );

    expect(store.get('9')).toBe(null);
    expect(store.get('1')?.item.subject).toBe('Hello 1');
    await settle();
    expect(peer.receivedOps('update', 'patch')).toEqual([]);
  });

  test('a batch with an invalid item writes nothing', async () => {
    const { server, store } = setup();
    const invalid = { ...createEmail(9), subject: 42 } as unknown as Email;

    await expect(server.putMany([createEmail(8), invalid])).rejects.toThrow(
      CollectionValidationError,
    );
    expect(store.get('8')).toBe(null);
  });

  test('undefined fields are left out', async () => {
    const { server, store } = setup();
    await server.put({ ...createEmail(9), extra: undefined } as Email);

    expect(Object.keys(store.get('9')!.item)).not.toContain('extra');
  });

  test('stripUndefined only copies what it changes', () => {
    const nested = { a: 1 };
    const value = { nested, list: [nested], gone: undefined, deep: { gone: undefined, keep: 1 } };
    const result = stripUndefined(value);

    expect(result).toEqual({ nested, list: [nested], deep: { keep: 1 } });
    expect(result.nested).toBe(nested);
    expect(result.list).toBe(value.list);
    expect(stripUndefined(nested)).toBe(nested);
  });
});

describe('invalid items on the client', () => {
  test('the query reports an item that does not fit the schema instead of dropping it silently', async () => {
    const { server, createPeer } = setup();

    // A client with a stricter schema than the server - as after a deployment that only reached one side
    const link = new DirectConnection({ accept: (connection) => server.connect(connection) });
    const strict = createClientCollection({
      collection: {
        ...emailCollection,
        schema: Email.extend({ subject: Email.shape.subject.min(6) }),
      },
      connection: link.client,
    });
    const query = strict.getQuery({ userId: '1' });
    using _ = query.subscribe(() => undefined);
    await settle();
    expect(query.get().error).toBeUndefined();

    await server.put(createEmail(1, { subject: 'Hi' }));
    await settle();
    expect(query.get().error).toMatch(/Invalid item "1": subject: /);
    expect(query.get().items.map((item) => item.id)).toEqual(['3']);

    // Queries the item does not belong to are not affected
    const other = strict.getQuery({ userId: '2' });
    using _2 = other.subscribe(() => undefined);
    await settle();
    expect(other.get().error).toBeUndefined();

    // A valid state replaces the error
    await server.put(createEmail(1, { subject: 'Hello again' }));
    await settle();
    expect(query.get().error).toBeUndefined();
    expect(
      query
        .get()
        .items.map((item) => item.id)
        .sort(),
    ).toEqual(['1', '3']);
    createPeer();
  });
});
