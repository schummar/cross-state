import { createEmail, settle, setup, sortById, type Email, type Peer } from './fixtures';
import { matchesFilter, type Filter } from '@collection/filter';
import seedrandom from 'seedrandom';
import { describe, expect, test } from 'vite-plus/test';

const queries: Filter<Email>[] = [
  {},
  { userId: '1' },
  { userId: '2' },
  { userId: { $in: ['2', '3'] } },
  { id: '5' },
  { id: { $in: ['17', '18', '19'] }, userId: { $ne: '1' } },
  { $or: [{ userId: '3' }, { subject: { $gte: 'Subject 5' } }] },
];

interface Actor {
  peer: Peer;
  subscriptions: Map<number, () => void>;
}

/**
 * Random operations by multiple clients and the server, with random connection losses and tiny changelogs.
 * No matter what happens: When everything has calmed down, every client has to see exactly what the server has.
 */
async function simulate(seed: string, steps: number, serverOptions = {}, slowStore = false) {
  const random = seedrandom(seed);
  const int = (max: number) => Math.floor(random() * max);
  const pick = <T>(list: readonly T[]): T => list[int(list.length)]!;
  const randomEmail = () =>
    createEmail(int(30), { userId: String(1 + int(3)), subject: `Subject ${int(1000)}` });

  const context = setup({
    initialData: Array.from({ length: 20 }, (_, index) =>
      createEmail(index, { userId: String(1 + (index % 3)) }),
    ),
    server: { changelogSize: 1 + int(8), ...serverOptions },
    connection: { serialize: true },
  });

  const listNow = context.store.list.bind(context.store);

  if (slowStore) {
    // Like a real database: Reads take a while and reflect the state at some point in between
    const list = context.store.list.bind(context.store);
    const delays = seedrandom(`${seed}-delays`);

    context.store.list = (async (...args: Parameters<typeof list>) => {
      await settle(Math.floor(delays() * 3));
      const result = list(...args);
      await settle(Math.floor(delays() * 3));
      return result;
    }) as any;
  }

  const actors: Actor[] = Array.from({ length: 4 }, () => ({
    peer: context.createPeer(),
    subscriptions: new Map(),
  }));

  for (let step = 0; step < steps; step++) {
    const actor = pick(actors);
    const action = int(100);

    if (action < 25) {
      void actor.peer.client.update(randomEmail());
    } else if (action < 35) {
      void actor.peer.client.delete(String(int(30)));
    } else if (action < 50) {
      await context.server.put(randomEmail());
    } else if (action < 58) {
      await context.server.delete(String(int(30)));
    } else if (action < 70) {
      if (actor.peer.link.isConnected) {
        actor.peer.link.disconnect();
      } else {
        actor.peer.link.connect();
      }
    } else if (action < 90) {
      const index = int(queries.length);
      const cancel = actor.subscriptions.get(index);

      if (cancel) {
        cancel();
        actor.subscriptions.delete(index);
      } else {
        actor.subscriptions.set(
          index,
          actor.peer.client.getQuery(queries[index]!).subscribe(() => undefined),
        );
      }
    }

    // Sometimes let things settle, sometimes pile up
    if (int(3) === 0) {
      await settle(int(4));
    }
  }

  for (const actor of actors) {
    actor.peer.link.connect();
  }

  await settle(60);

  const expected = (query: Filter<Email>) =>
    sortById(listNow(query, null).map((record) => record.item));

  for (const [index, actor] of actors.entries()) {
    expect(actor.peer.client.pending, `seed ${seed}, client ${index}: pending`).toEqual([]);

    for (const queryIndex of actor.subscriptions.keys()) {
      const query = queries[queryIndex]!;
      const state = actor.peer.client.getQuery(query).get();

      expect(state.status, `seed ${seed}, client ${index}, query ${JSON.stringify(query)}`).toBe(
        'synced',
      );
      expect(
        sortById(state.items as Email[]),
        `seed ${seed}, client ${index}, query ${JSON.stringify(query)}`,
      ).toEqual(expected(query));
    }

    // Whatever the client holds for active queries is what the server would return
    for (const item of actor.peer.client.items) {
      const isWatched = Array.from(actor.subscriptions.keys()).some((queryIndex) =>
        matchesFilter(item, queries[queryIndex]!),
      );

      if (isWatched) {
        expect(context.store.get(item.id)?.item, `seed ${seed}, client ${index}`).toEqual(item);
      }
    }
  }
}

describe('convergence under random operations', () => {
  test.each(Array.from({ length: 40 }, (_, index) => `seed-${index}`))('%s', async (seed) => {
    await simulate(seed, 150);
  });

  test.each(Array.from({ length: 10 }, (_, index) => `no-log-${index}`))('%s', async (seed) => {
    await simulate(seed, 150, { changelogSize: 0 });
  });

  test.each(Array.from({ length: 10 }, (_, index) => `content-${index}`))('%s', async (seed) => {
    await simulate(seed, 150, { verify: 'content' });
  });

  test.each(Array.from({ length: 30 }, (_, index) => `slow-${index}`))('%s', async (seed) => {
    await simulate(seed, 150, {}, true);
  });

  test('long run', async () => {
    await simulate('long', 1500);
  });
});
