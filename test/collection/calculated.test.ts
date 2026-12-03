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
