import { createEmail, settle, setup } from './fixtures';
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
