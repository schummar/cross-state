import { createEmail, settle, setup } from './fixtures';
import * as filter from '@collection/filter';
import { describe, expect, test, vi } from 'vite-plus/test';

vi.mock('@collection/filter', async (importOriginal) => {
  const original = await importOriginal<typeof filter>();
  return { ...original, matchesUntyped: vi.fn(original.matchesUntyped) };
});

const evaluations = vi.mocked(filter.matchesUntyped);

describe('cost of a change on the client', () => {
  test('does not depend on the number of items', async () => {
    const initialData = Array.from({ length: 20_000 }, (_, index) =>
      createEmail(index, { userId: String(index % 4000) }),
    );
    const { createPeer, server } = setup({ initialData });
    const peer = createPeer();
    const all = peer.client.getQuery({});
    const few = peer.client.getQuery({ userId: '7' });
    using _all = all.subscribe(() => undefined);
    using _few = few.subscribe(() => undefined);
    await settle(40);

    expect(all.get().items).toHaveLength(20_000);
    expect(few.get().items).toHaveLength(5);

    evaluations.mockClear();
    await server.put(createEmail(7, { userId: '7', subject: 'Updated' }));
    await settle();

    expect(few.get().items[0]?.subject).toBe('Updated');
    expect(all.get().items).toHaveLength(20_000);
    expect(all.get().items[7]?.subject).toBe('Updated');

    // Server and client look at the changed item once per query - and at nothing else.
    // Filtering all items again would take at least 20000 evaluations per query.
    expect(evaluations.mock.calls.length).toBeLessThan(20);
  });

  test('grows with the number of queries only', async () => {
    const initialData = Array.from({ length: 5000 }, (_, index) => createEmail(index));
    const { createPeer, server } = setup({ initialData });
    const peer = createPeer();
    using _all = peer.client.getQuery({}).subscribe(() => undefined);
    await settle(20);

    const queries = Array.from({ length: 100 }, (_, index) =>
      peer.client.getQuery({ id: String(index) }),
    );
    const cancels = queries.map((query) => query.subscribe(() => undefined));
    await settle(20);
    expect(queries.every((query) => query.get().items.length === 1)).toBe(true);

    evaluations.mockClear();
    await server.put(createEmail(50, { subject: 'Updated' }));
    await settle();

    expect(queries[50]!.get().items[0]?.subject).toBe('Updated');
    // 101 queries on the client. On the server 101 distinct queries, each checked against the new state
    // and - unless that matched - against the old one. Nothing depends on the 5000 items.
    // Both sides also keep the fingerprint of each query up to date, which looks at the old and the new state.
    expect(evaluations.mock.calls.length).toBeLessThan(600);

    for (const cancel of cancels) {
      cancel();
    }
  });

  test('a local change is just as cheap', async () => {
    const initialData = Array.from({ length: 20_000 }, (_, index) => createEmail(index));
    const { createPeer } = setup({ initialData });
    const peer = createPeer();
    const all = peer.client.getQuery({});
    const one = peer.client.getQuery({ id: '7' });
    using _all = all.subscribe(() => undefined);
    using _one = one.subscribe(() => undefined);
    await settle(40);
    peer.link.disconnect();

    evaluations.mockClear();
    void peer.client.put(createEmail(7, { subject: 'Local' }));
    void peer.client.put(createEmail(99_999, { subject: 'New' }));

    expect(one.get().items[0]?.subject).toBe('Local');
    expect(all.get().items).toHaveLength(20_001);
    expect(all.get().items[7]?.subject).toBe('Local');
    expect(all.get().items.at(-1)?.subject).toBe('New');
    expect(evaluations.mock.calls.length).toBeLessThan(10);
  });

  test('queries that are created later see the items that are already there', async () => {
    const { createPeer } = setup();
    const peer = createPeer();
    using _ = peer.client.getQuery({}).subscribe(() => undefined);
    await settle();
    void peer.client.put(createEmail(9, { userId: '1' }));

    const later = peer.client.getQuery({ userId: '1' });
    expect(later.get().items.map((item) => item.id)).toEqual(['1', '3', '9']);

    void peer.client.delete('3');
    expect(later.get().items.map((item) => item.id)).toEqual(['1', '9']);
  });
});
