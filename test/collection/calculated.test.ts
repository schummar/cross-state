import { createEmail, settle, setup } from './fixtures';
import { combineQueries } from '@collection/combineQueries';
import { createStore } from '@core/store';
import { describe, expect, test } from 'vite-plus/test';

describe('queries in calculated stores', () => {
  test('a store that combines two queries syncs and stays live', async () => {
    const { createPeer, server } = setup();
    const peer = createPeer();
    const q1 = peer.client.getQuery({ userId: '1' });
    const q2 = peer.client.getQuery({ userId: '2' });

    const combined = createStore(({ use }) => {
      const a = use(q1);
      const b = use(q2);
      return {
        count: a.items.length + b.items.length,
        synced: a.status === 'synced' && b.status === 'synced',
      };
    });

    using _ = combined.subscribe(() => undefined);
    await settle();

    expect(combined.get()).toEqual({ count: 3, synced: true });
    // Each query is subscribed once on the server - not again and again
    expect(peer.sentOps('enable')).toHaveLength(2);

    await server.put(createEmail(9, { userId: '2' }));
    await settle();
    expect(combined.get()).toEqual({ count: 4, synced: true });
    expect(peer.sentOps('enable')).toHaveLength(2);
    expect(peer.sentOps('disable')).toHaveLength(0);
  });
});

describe('calculated stores in general', () => {
  test('a dependency that is used again is not torn down while recalculating', () => {
    const trigger = createStore(0);
    let starts = 0;
    let stops = 0;
    const dep = createStore(1, {
      effect: () => {
        starts++;
        return () => stops++;
      },
    });
    const calculated = createStore(({ use }) => use(trigger) + use(dep));

    using _ = calculated.subscribe(() => undefined);
    trigger.set(1);
    trigger.set(2);
    expect(calculated.get()).toBe(3);

    expect(starts).toBe(1);
    expect(stops).toBe(0);
  });
});

describe('combineQueries', () => {
  test('all loaded, any error', async () => {
    const { createPeer } = setup();
    const peer = createPeer();
    const combined = combineQueries(
      peer.client.getQuery({ userId: '1' }),
      peer.client.getQuery({ userId: '2' }),
    );

    expect(combined.get()).toMatchObject({ status: 'pending', isInitialized: false });

    using _ = combined.subscribe(() => undefined);
    await settle();

    const state = combined.get();
    expect(state).toMatchObject({ status: 'synced', isInitialized: true, isSyncing: false });
    expect(state.error).toBeUndefined();
    expect(state.items.map((items) => items.length)).toEqual([2, 1]);
    // Both are subscribed once
    expect(peer.sentOps('enable')).toHaveLength(2);
  });

  test('reports the error of any query', async () => {
    const { createPeer } = setup({ server: { limits: { maxSubscriptions: 1 } } });
    const peer = createPeer();
    const combined = combineQueries(
      peer.client.getQuery({ userId: '1' }),
      peer.client.getQuery({ userId: '2' }),
    );

    using _ = combined.subscribe(() => undefined);
    await settle();
    expect(combined.get().error).toBe('Too many subscriptions');
    expect(combined.get().status).toBe('pending');
  });
});
