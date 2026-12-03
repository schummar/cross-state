import {
  bob,
  createEmail,
  emailCollection,
  exampleEmails,
  InMemoryBackplane,
  settle,
  setup,
  sortById,
} from './fixtures';
import type { Backplane } from '@collection/backplane';
import { InMemoryStore } from '@collection/inMemoryStore';
import { ServerCollection } from '@collection/server';
import { describe, expect, test, vi } from 'vite-plus/test';

const ids = (items: Iterable<{ id: string }>) => sortById(items).map((x) => x.id);

/** Messages are only delivered when the test says so. */
class ManualBackplane implements Backplane {
  listeners = new Set<(message: any) => void>();
  messages: any[] = [];

  publish(_domain: string, message: unknown): void {
    this.messages.push(message);
  }

  subscribe(_domain: string, listener: (message: unknown) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  deliver(filter: (message: any) => boolean = () => true): void {
    const messages = this.messages.filter(filter);
    this.messages = this.messages.filter((message) => !filter(message));

    for (const message of messages) {
      for (const listener of this.listeners) {
        listener(message);
      }
    }
  }
}

function setupNodes(backplane: Backplane = new InMemoryBackplane(), options = {}) {
  const context = setup({ server: { backplane, ...options } });
  const nodeA = context.server;
  const nodeB = new ServerCollection({
    collection: emailCollection,
    store: context.store,
    backplane,
    ...options,
  });

  return {
    ...context,
    nodeA,
    nodeB,
    createPeerA: (user = undefined as any) => context.createPeer(user),
    createPeerB: (user = undefined as any) =>
      context.createPeer(user, {}, (connection) => {
        nodeB.connect(connection);
      }),
  };
}

describe('multiple nodes', () => {
  test('changes made on one node reach clients of the other node', async () => {
    const { nodeA, nodeB, createPeerA, createPeerB } = setupNodes();
    const a = createPeerA();
    const b = createPeerB();
    using _a = a.client.getQuery({}).subscribe(() => undefined);
    using _b = b.client.getQuery({}).subscribe(() => undefined);
    await settle();

    await nodeA.put(createEmail(4));
    await nodeB.delete('1');
    await settle();

    expect(ids(a.client.items)).toEqual(['2', '3', '4']);
    expect(ids(b.client.items)).toEqual(['2', '3', '4']);
    expect(nodeA.cursor).toEqual(nodeB.cursor);
  });

  test('mutations of clients reach clients of the other node', async () => {
    const { store, createPeerA, createPeerB } = setupNodes();
    const a = createPeerA();
    const b = createPeerB(bob);
    using _a = a.client.getQuery({}).subscribe(() => undefined);
    using _b = b.client.getQuery({}).subscribe(() => undefined);
    await settle();

    await a.client.put(createEmail(1, { subject: 'From A' }));
    await b.client.put(createEmail(2, { subject: 'From B' }));
    await settle();

    expect(store.get('1')?.item.subject).toBe('From A');
    expect(b.client.getItem('1')?.subject).toBe('From A');
    expect(a.client.getItem('2')?.subject).toBe('From B');
    expect(a.client.pending).toEqual([]);
    expect(b.client.pending).toEqual([]);
  });

  test('a node does not process its own changes twice', async () => {
    const { nodeA, createPeerA } = setupNodes();
    const a = createPeerA();
    using _ = a.client.getQuery({}).subscribe(() => undefined);
    await settle();
    a.clear();

    await nodeA.put(createEmail(4));
    await settle();

    expect(a.receivedOps('update')).toHaveLength(1);
  });

  test('a client can switch nodes and is caught up from the changelog of the new node', async () => {
    const { nodeA, nodeB, createPeerA } = setupNodes();
    const peer = createPeerA();
    const query = peer.client.getQuery({});
    using _ = query.subscribe(() => undefined);
    await settle();
    peer.link.disconnect();

    await nodeA.put(createEmail(4));
    await nodeA.delete('1');
    await settle();

    peer.link.options.accept = (connection) => nodeB.connect(connection);
    peer.clear();
    peer.link.connect();
    await settle();

    expect(peer.sentOps('reconcile')).toEqual([]);
    expect(peer.receivedOps('update', 'remove')).toHaveLength(2);
    expect(ids(query.get().items)).toEqual(['2', '3', '4']);
  });

  test('a node that was started later serves clients with older positions', async () => {
    const { nodeA, store, createPeerA } = setupNodes();
    const peer = createPeerA();
    const query = peer.client.getQuery({});
    using _ = query.subscribe(() => undefined);
    await settle();
    peer.link.disconnect();

    await nodeA.put(createEmail(4));
    await nodeA.delete('1');

    const nodeC = new ServerCollection({ collection: emailCollection, store });
    peer.link.options.accept = (connection) => nodeC.connect(connection);
    peer.link.connect();
    await settle();

    expect(peer.sentOps('reconcile')).toHaveLength(1);
    expect(ids(query.get().items)).toEqual(['2', '3', '4']);
  });

  test('changes that arrive out of order are forwarded in order', async () => {
    const backplane = new ManualBackplane();
    const { nodeA, nodeB, createPeerB } = setupNodes(backplane);
    const b = createPeerB();
    using _ = b.client.getQuery({}).subscribe(() => undefined);
    await settle();
    b.clear();

    await nodeA.put(createEmail(1, { subject: 'First' }));
    await nodeA.put(createEmail(1, { subject: 'Second' }));
    await nodeA.put(createEmail(1, { subject: 'Third' }));

    backplane.deliver((message) => message.change.seq === 6);
    backplane.deliver((message) => message.change.seq === 5);
    await settle();
    expect(b.receivedOps()).toEqual([]);
    expect(nodeB.cursor[1]).toBe(3);

    backplane.deliver();
    await settle();

    expect(
      b
        .receivedOps('update', 'patch')
        .map((x: any) => (x[0] === 'patch' ? x[2][0][1] : x[1].subject)),
    ).toEqual(['First', 'Second', 'Third']);
    expect(nodeB.cursor[1]).toBe(6);
  });

  test('a mutation is confirmed only after it was forwarded, even if earlier changes are still missing', async () => {
    const backplane = new ManualBackplane();
    const { nodeA, createPeerB } = setupNodes(backplane);
    const b = createPeerB();
    using _ = b.client.getQuery({}).subscribe(() => undefined);
    await settle();

    // Node B has not heard of this change yet
    await nodeA.put(createEmail(2, { subject: 'From A' }));

    void b.client.put(createEmail(1, { subject: 'Mine' }));
    await settle();
    expect(b.client.pending).toHaveLength(1);
    expect(b.client.getItem('1')?.subject).toBe('Mine');
    expect(b.client.getVersion('1')).toBe(1);

    backplane.deliver();
    await settle();

    expect(b.client.pending).toEqual([]);
    expect(b.client.getItem('1')?.subject).toBe('Mine');
    expect(b.client.getVersion('1')).toBe(5);
    expect(b.client.getItem('2')?.subject).toBe('From A');
  });

  test('when changes get lost, clients revalidate and converge anyway', async () => {
    vi.useFakeTimers();

    try {
      const backplane = new ManualBackplane();
      const { nodeA, nodeB, createPeerB } = setupNodes(backplane, { gapTimeout: 1000 });
      const b = createPeerB();
      const query = b.client.getQuery({});
      using _ = query.subscribe(() => undefined);
      await vi.advanceTimersByTimeAsync(50);

      await nodeA.delete('1');
      await nodeA.put(createEmail(4));
      await nodeA.put(createEmail(5));

      // The first two changes never arrive
      backplane.deliver((message) => message.change.seq === 6);
      backplane.messages = [];
      await vi.advanceTimersByTimeAsync(500);
      expect(ids(query.get().items)).toEqual(['1', '2', '3']);

      await vi.advanceTimersByTimeAsync(1000);

      expect(b.receivedOps('resync')).toHaveLength(1);
      expect(ids(query.get().items)).toEqual(['2', '3', '4', '5']);
      expect(query.get().status).toBe('synced');
      expect(nodeB.cursor[1]).toBe(6);

      // Back to normal
      await nodeA.put(createEmail(6));
      backplane.deliver();
      await vi.advanceTimersByTimeAsync(50);
      expect(ids(query.get().items)).toEqual(['2', '3', '4', '5', '6']);
    } finally {
      vi.useRealTimers();
    }
  });

  test('a disposed node does not receive changes anymore', async () => {
    const { nodeA, nodeB } = setupNodes();
    nodeB.dispose();

    await nodeA.put(createEmail(4));
    await settle();

    expect(nodeA.cursor[1]).toBe(4);
    expect(nodeB.cursor[1]).toBe(3);
  });

  test('without a backplane, nodes do not know about each other - but clients can still revalidate', async () => {
    const store = new InMemoryStore({ collection: emailCollection, initialData: exampleEmails });
    const nodeA = new ServerCollection({ collection: emailCollection, store });
    const { createPeer } = setup();
    const peer = createPeer(undefined, {}, (connection) => {
      nodeA.connect(connection);
    });
    const query = peer.client.getQuery({});
    using _ = query.subscribe(() => undefined);
    await settle();

    // Another process writes to the same store
    store.put(createEmail(4));
    store.delete('1');
    await settle();
    expect(ids(query.get().items)).toEqual(['1', '2', '3']);

    peer.client.resync();
    await settle();
    expect(ids(query.get().items)).toEqual(['2', '3', '4']);
  });
});
