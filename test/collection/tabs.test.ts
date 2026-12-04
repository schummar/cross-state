import {
  alice,
  createEmail,
  emailCollection,
  exampleEmails,
  settle,
  setup,
  sortById,
  TestStorage,
  type User,
} from './fixtures';
import { createClientCollection, type ClientCollectionOptions } from '@collection/client';
import { DirectConnection } from '@collection/directConnection';
import {
  TabConnection,
  type TabChannel,
  type TabConnectionOptions,
  type TabLocks,
} from '@collection/tabConnection';
import seedrandom from 'seedrandom';
import { afterEach, describe, expect, test, vi } from 'vite-plus/test';

const ids = (items: Iterable<{ id: string }>) => sortById(items).map((x) => x.id);

/** Web Locks within one process, including `steal` and `signal`. */
class TestLocks implements TabLocks {
  protected holder?: { reject: (error: Error) => void };
  protected queue: (() => void)[] = [];

  request(
    _name: string,
    options: { steal?: boolean; signal?: AbortSignal },
    callback: () => Promise<unknown>,
  ): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const grant = () => {
        const holder = { reject };
        this.holder = holder;

        const release = () => {
          if (this.holder === holder) {
            this.holder = undefined;
            this.queue.shift()?.();
          }
        };

        callback().then(
          (value) => {
            release();
            resolve(value);
          },
          (error) => {
            release();
            reject(error);
          },
        );
      };

      if (options.steal) {
        const previous = this.holder;
        this.holder = undefined;
        previous?.reject(new Error('AbortError: The lock was stolen'));
        grant();
      } else if (!this.holder) {
        grant();
      } else {
        this.queue.push(grant);
        options.signal?.addEventListener('abort', () => {
          const index = this.queue.indexOf(grant);

          if (index >= 0) {
            this.queue.splice(index, 1);
            reject(new Error('AbortError'));
          }
        });
      }
    });
  }
}

/** BroadcastChannel within one process. A frozen tab neither sends nor receives. */
class TestChannels {
  channels = new Set<TabChannel & { frozen: boolean }>();
  log: any[] = [];

  create = (): TabChannel & { frozen: boolean } => {
    const channel: TabChannel & { frozen: boolean } = {
      frozen: false,
      onmessage: null,
      postMessage: (message: unknown) => {
        if (channel.frozen || !this.channels.has(channel)) {
          return;
        }

        const copy = JSON.parse(JSON.stringify(message));
        this.log.push(copy);

        for (const other of this.channels) {
          if (other !== channel) {
            setTimeout(() => {
              if (!other.frozen && this.channels.has(other)) {
                other.onmessage?.({ data: copy });
              }
            });
          }
        }
      },
      close: () => {
        this.channels.delete(channel);
      },
    };

    this.channels.add(channel);
    return channel;
  };
}

interface Tab {
  connection: TabConnection;
  client: ReturnType<typeof createClientCollection<typeof emailCollection>>;
  query: ReturnType<ReturnType<typeof createClientCollection<typeof emailCollection>>['getQuery']>;
  readonly link: DirectConnection<User> | undefined;
  freeze(): void;
  close(): void;
}

function setupTabs(
  setupOptions: Parameters<typeof setup>[0] = {},
  tabOptions: Partial<TabConnectionOptions> = {},
) {
  const context = setup(setupOptions);
  const locks = new TestLocks();
  const channels = new TestChannels();
  const links: DirectConnection<User>[] = [];
  const tabs: Tab[] = [];

  function createTab(
    clientOptions: Partial<ClientCollectionOptions<typeof emailCollection>> = {},
    user: User = alice,
  ): Tab {
    let channel: (TabChannel & { frozen: boolean }) | undefined;
    let link: DirectConnection<User> | undefined;

    const connection = new TabConnection({
      locks,
      channel: () => (channel = channels.create()),
      pingInterval: 20,
      timeout: 60,
      ...tabOptions,
      connect: () => {
        const created = new DirectConnection<User>({
          user,
          accept: (serverConnection) => context.hub.connect(serverConnection),
        });
        link = created;
        links.push(created);
        return Object.assign(created.client, { [Symbol.dispose]: () => created.disconnect() });
      },
    });
    const client = createClientCollection({
      collection: emailCollection,
      connection,
      ...clientOptions,
    });
    const query = client.getQuery({});
    const cancel = query.subscribe(() => undefined);

    const tab: Tab = {
      connection,
      client,
      query,
      get link() {
        return link;
      },
      /** The browser has frozen the tab */
      freeze() {
        channel!.frozen = true;
      },
      close() {
        cancel();
        client.dispose();
        connection.dispose();
      },
    };
    tabs.push(tab);
    return tab;
  }

  const openLinks = () => links.filter((link) => link.isConnected);
  const leader = () => tabs.find((tab) => tab.connection.isLeader);

  return { ...context, locks, channels, links, tabs, createTab, openLinks, leader };
}

let cleanup: (() => void)[] = [];

afterEach(() => {
  for (const action of cleanup) {
    action();
  }
  cleanup = [];
});

function track<T extends { tabs: { close(): void }[] }>(context: T): T {
  cleanup.push(() => {
    for (const tab of context.tabs) {
      tab.close();
    }
  });
  return context;
}

const synced = (...tabs: { query: { get(): { status: string } } }[]) =>
  vi.waitFor(() => {
    for (const tab of tabs) {
      expect(tab.query.get().status).toBe('synced');
    }
  });

describe('tabs sharing one connection', () => {
  test('only one tab connects to the server, all of them get the data', async () => {
    const context = track(setupTabs());
    const a = context.createTab();
    const b = context.createTab();
    const c = context.createTab();
    await synced(a, b, c);

    expect(context.links).toHaveLength(1);
    expect(a.connection.isLeader).toBe(true);
    expect(b.connection.isLeader).toBe(false);
    expect(c.connection.isLeader).toBe(false);

    for (const tab of [a, b, c]) {
      expect(tab.query.get().items).toEqual(exampleEmails);
      expect(tab.client.isConnected.get()).toBe(true);
      expect(tab.client.getVersion('1')).toBe(1);
    }
  });

  test('changes on the server reach all tabs - also items that leave or enter a query', async () => {
    const context = track(setupTabs());
    const a = context.createTab();
    const b = context.createTab();
    const mine = b.client.getQuery({ userId: '1' });
    using _ = mine.subscribe(() => undefined);
    await synced(a, b);
    await vi.waitFor(() => expect(mine.get().status).toBe('synced'));
    expect(ids(mine.get().items)).toEqual(['1', '3']);

    await context.server.put(createEmail(1, { subject: 'Changed' }));
    await context.server.put(createEmail(4));
    await context.server.delete('3');
    await context.server.put(createEmail(2, { userId: '1' }));
    await settle();

    for (const tab of [a, b]) {
      expect(ids(tab.query.get().items)).toEqual(['1', '2', '4']);
      expect(tab.client.getItem('1')?.subject).toBe('Changed');
    }
    expect(ids(mine.get().items)).toEqual(['1', '2', '4']);

    await context.server.put(createEmail(1, { userId: '2' }));
    await settle();
    expect(ids(mine.get().items)).toEqual(['2', '4']);
    // Still part of the other query
    expect(b.client.getItem('1')?.userId).toBe('2');
  });

  test('a tab can ask for what the tab in charge does not show itself', async () => {
    const context = track(setupTabs());
    const a = context.createTab();
    const b = context.createTab();
    await synced(a, b);

    const narrow = b.client.getQuery({ subject: 'Hello 2' });
    using _ = narrow.subscribe(() => undefined);
    await vi.waitFor(() => expect(narrow.get().status).toBe('synced'));
    expect(ids(narrow.get().items)).toEqual(['2']);
    expect(context.links).toHaveLength(1);
  });

  test('changes of a tab go through the tab in charge', async () => {
    const context = track(setupTabs());
    const a = context.createTab();
    const b = context.createTab();
    const c = context.createTab();
    await synced(a, b, c);

    const promise = b.client.put(createEmail(1, { subject: 'From B' }));
    expect(b.client.getItem('1')?.subject).toBe('From B');
    await promise;
    await b.client.update('2', { subject: 'Updated by B' });
    await b.client.delete('3');
    await b.client.put(createEmail(7));
    await settle();

    expect(context.store.get('1')?.item.subject).toBe('From B');
    expect(context.store.get('2')?.item.subject).toBe('Updated by B');
    expect(context.store.get('3')).toBe(null);

    for (const tab of [a, b, c]) {
      expect(ids(tab.query.get().items)).toEqual(['1', '2', '7']);
      expect(tab.client.getItem('1')?.subject).toBe('From B');
      expect(tab.client.pending).toEqual([]);
      expect(tab.client.hasPendingChanges.get()).toBe(false);
    }
    expect(context.links).toHaveLength(1);
  });

  test('quick changes of a tab are merged and all confirmed', async () => {
    const context = track(setupTabs());
    const a = context.createTab();
    const b = context.createTab();
    await synced(a, b);

    await Promise.all([
      b.client.put(createEmail(1, { subject: 'a' })),
      b.client.put(createEmail(1, { subject: 'b' })),
      b.client.update('1', { body: 'c' }),
      a.client.update('1', { subject: 'by the tab in charge' }),
    ]);
    await settle();

    expect(context.store.get('1')?.item).toMatchObject({ body: 'c' });
    expect(a.client.getItem('1')).toEqual(context.store.get('1')?.item);
    expect(b.client.getItem('1')).toEqual(context.store.get('1')?.item);
  });

  test('a rejection reaches the tab that made the change - and only that one', async () => {
    const context = track(setupTabs({ server: { writePolicy: 'rejectStale' } }));
    const onRejectA = vi.fn();
    const onRejectB = vi.fn();
    const a = context.createTab({ onReject: onRejectA });
    const b = context.createTab({ onReject: onRejectB });
    await synced(a, b);

    await expect(b.client.put(createEmail(1, { subject: 5 as any }))).rejects.toMatchObject({
      rejection: { reason: 'invalid', id: '1' },
    });
    expect(onRejectB).toHaveBeenCalledTimes(1);
    expect(onRejectA).toHaveBeenCalledTimes(0);
    await settle();
    expect(b.client.getItem('1')).toEqual(exampleEmails[0]);
    expect(a.client.getItem('1')).toEqual(exampleEmails[0]);
  });

  test('what a tab has seen decides about conflicts, not what the tab in charge knows', async () => {
    const context = track(setupTabs({ server: { writePolicy: 'rejectStale' } }));
    const a = context.createTab();
    const b = context.createTab();
    await synced(a, b);

    // B does not learn about the change in time
    b.freeze();
    await context.server.put(createEmail(1, { subject: 'Newer' }));
    await vi.waitFor(() => expect(a.client.getItem('1')?.subject).toBe('Newer'));
    const base = b.client.getVersion('1');
    expect(base).toBe(1);

    // Passed on as B has made it
    const relayed = (a.client as any).enqueue('put', '1', createEmail(1, { subject: 'Stale' }), {
      baseVersion: base,
      conditional: false,
    });
    await expect(relayed).rejects.toMatchObject({ rejection: { reason: 'conflict' } });
    expect(context.store.get('1')?.item.subject).toBe('Newer');
  });

  test('when the tab in charge is closed, another one takes over', async () => {
    const context = track(setupTabs());
    const a = context.createTab();
    const b = context.createTab();
    const c = context.createTab();
    await synced(a, b, c);

    a.close();
    await vi.waitFor(() => expect(context.leader()).toBeDefined());
    const leader = context.leader()!;
    const other = leader === b ? c : b;
    await synced(b, c);

    expect(context.links).toHaveLength(2);
    expect(context.openLinks()).toHaveLength(1);
    expect(other.connection.isLeader).toBe(false);

    await context.server.put(createEmail(1, { subject: 'After the change' }));
    await other.client.put(createEmail(8));
    await settle();

    for (const tab of [b, c]) {
      expect(ids(tab.query.get().items)).toEqual(['1', '2', '3', '8']);
      expect(tab.client.getItem('1')?.subject).toBe('After the change');
    }
  });

  test('what has happened while nobody was in charge is caught up - including removals', async () => {
    const context = track(setupTabs());
    const a = context.createTab();
    const b = context.createTab();
    const c = context.createTab();
    await synced(a, b, c);

    a.close();
    await context.server.delete('2');
    await context.server.put(createEmail(1, { subject: 'In between' }));
    await context.server.put(createEmail(5));
    await synced(b, c);
    await settle();

    for (const tab of [b, c]) {
      expect(ids(tab.query.get().items)).toEqual(['1', '3', '5']);
      expect(tab.client.getItem('1')?.subject).toBe('In between');
    }
  });

  test('a change that was on its way when the tab in charge was closed is not lost', async () => {
    const context = track(setupTabs());
    const a = context.createTab();
    const b = context.createTab();
    await synced(a, b);

    const promise = b.client.put(createEmail(1, { subject: 'On its way' }));
    a.close();

    await promise;
    expect(context.store.get('1')?.item.subject).toBe('On its way');
    expect(b.connection.isLeader).toBe(true);
    await settle();
    expect(b.client.pending).toEqual([]);
  });

  test('a visible tab takes over when the tab in charge does not answer anymore', async () => {
    const context = track(setupTabs());
    const a = context.createTab();
    const b = context.createTab();
    await synced(a, b);

    a.freeze();
    await vi.waitFor(() => expect(b.connection.isLeader).toBe(true), { timeout: 2000 });
    await synced(b);

    // The frozen tab has lost its connection and its role
    expect(a.connection.isLeader).toBe(false);
    expect(context.openLinks()).toHaveLength(1);

    await context.server.put(createEmail(1, { subject: 'After the freeze' }));
    await vi.waitFor(() => expect(b.client.getItem('1')?.subject).toBe('After the freeze'));
  });

  test('a tab in charge that answers is left alone', async () => {
    const context = track(setupTabs());
    const a = context.createTab();
    const b = context.createTab();
    await synced(a, b);

    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(a.connection.isLeader).toBe(true);
    expect(context.links).toHaveLength(1);
    expect(b.query.get().status).toBe('synced');
  });

  test('while the server can not be reached, tabs still get local data and queue their changes', async () => {
    const context = track(setupTabs());
    const a = context.createTab();
    const b = context.createTab();
    await synced(a, b);

    a.link!.disconnect();
    await vi.waitFor(() => expect(b.client.isConnected.get()).toBe(false));
    expect(a.client.isConnected.get()).toBe(false);

    // A new tab gets what the tab in charge has
    const c = context.createTab();
    await vi.waitFor(() => expect(ids(c.query.get().items)).toEqual(['1', '2', '3']));
    expect(c.client.isConnected.get()).toBe(false);

    const promise = b.client.put(createEmail(1, { subject: 'Offline' }));
    await settle();
    expect(context.store.get('1')?.item.subject).toBe('Hello 1');

    a.link!.connect();
    await promise;
    await synced(a, b, c);
    await settle();
    expect(context.store.get('1')?.item.subject).toBe('Offline');
    expect(c.client.getItem('1')?.subject).toBe('Offline');
    expect(b.client.isConnected.get()).toBe(true);
  });

  test('all tabs see the state of the connection to the server', async () => {
    const context = track(setupTabs());
    const a = context.createTab();
    const b = context.createTab();
    await synced(a, b);

    for (const tab of [a, b]) {
      expect(tab.client.connectionState.get().status).toBe('connected');
    }

    a.link!.disconnect();
    await vi.waitFor(() => expect(b.client.connectionState.get().status).toBe('reconnecting'));
    expect(a.client.connectionState.get().status).toBe('reconnecting');
    // b's own link to the tab in charge is fine, only the server is gone
    expect(b.connection.isConnected).toBe(true);

    a.link!.connect();
    await vi.waitFor(() => expect(b.client.connectionState.get().status).toBe('connected'));

    // A new tab in charge connects anew: its state is what the others see
    a.close();
    await vi.waitFor(() => expect(b.connection.isLeader).toBe(true));
    await vi.waitFor(() => expect(b.client.connectionState.get().status).toBe('connected'));

    b.close();
    expect(b.connection.connectionState.status).toBe('closed');
  });

  test('when a tab is closed, the tab in charge stops caring for its queries', async () => {
    const context = track(setupTabs());
    const a = context.createTab({ memoryRetention: 0 });
    const b = context.createTab();
    await synced(a, b);
    const sent = vi.spyOn(a.link!.client, 'send');

    const narrow = b.client.getQuery({ subject: 'Hello 2' });
    const cancel = narrow.subscribe(() => undefined);
    await vi.waitFor(() => expect(narrow.get().status).toBe('synced'));
    const enabled = () =>
      sent.mock.calls.flatMap(([, messages]) => messages).filter((m: any) => m[0] === 'enable');
    const disabled = () =>
      sent.mock.calls.flatMap(([, messages]) => messages).filter((m: any) => m[0] === 'disable');
    expect(enabled()).toHaveLength(1);

    cancel();
    b.close();
    await vi.waitFor(() => expect(disabled().length).toBeGreaterThanOrEqual(1));
  });

  test('only the tab in charge uses the storage, and the next one continues with it', async () => {
    const storage = new TestStorage();
    const context = track(setupTabs());
    const a = context.createTab({ storage: storage as any });
    const b = context.createTab({ storage: storage as any });
    await synced(a, b);
    await a.client.flushStorage();

    expect(a.client.isPersisting.get()).toBe(true);
    expect(b.client.isPersisting.get()).toBe(false);
    const reads = vi.spyOn(storage, 'getItem');

    await b.client.put(createEmail(9));
    await settle();
    await a.client.flushStorage();
    const stored = () => Array.from(storage.items.keys()).filter((key) => key.includes(':item:'));
    expect(stored()).toHaveLength(4);
    expect(reads).toHaveBeenCalledTimes(0);

    a.close();
    await vi.waitFor(() => expect(b.client.isPersisting.get()).toBe(true));
    await synced(b);
    await context.server.put(createEmail(10));
    await vi.waitFor(() => expect(b.client.getItem('10')).toBeDefined());
    await b.client.flushStorage();
    expect(stored()).toHaveLength(5);
  });

  test('without locks every tab has its own connection', async () => {
    const context = track(setupTabs({}, { locks: false }));
    const a = context.createTab();
    const b = context.createTab();
    await synced(a, b);

    expect(context.links).toHaveLength(2);
    expect(a.connection.isLeader).toBe(true);
    expect(b.connection.isLeader).toBe(true);
  });
});

describe('tabs under random operations', () => {
  test.each(Array.from({ length: 30 }, (_, index) => `tabs-${index}`))('%s', async (seed) => {
    const random = seedrandom(seed);
    const int = (max: number) => Math.floor(random() * max);
    const context = track(
      setupTabs({
        initialData: Array.from({ length: 12 }, (_, index) =>
          createEmail(index, { userId: String(1 + (index % 3)) }),
        ),
      }),
    );
    const queries = [{}, { userId: '1' }, { userId: { $in: ['2', '3'] } }];
    const open: { tab: Tab; extra: any }[] = [];

    const addTab = () => {
      const tab = context.createTab();
      const extra = tab.client.getQuery(queries[int(queries.length)] as any);
      extra.subscribe(() => undefined);
      open.push({ tab, extra });
    };

    addTab();
    addTab();
    addTab();

    for (let step = 0; step < 80; step++) {
      const action = int(100);
      const actor = open[int(open.length)];
      const email = () =>
        createEmail(int(18), { userId: String(1 + int(3)), subject: `Subject ${int(1000)}` });

      if (action < 25 && actor) {
        void actor.tab.client.put(email());
      } else if (action < 40 && actor) {
        void actor.tab.client.update(String(int(18)), { subject: `Updated ${int(1000)}` });
      } else if (action < 48 && actor) {
        void actor.tab.client.delete(String(int(18)));
      } else if (action < 65) {
        await context.server.put(email());
      } else if (action < 72) {
        await context.server.delete(String(int(18)));
      } else if (action < 78 && open.length > 1) {
        // Close a tab - maybe the one in charge
        const [closed] = open.splice(int(open.length), 1);
        closed!.tab.close();
      } else if (action < 84 && open.length < 4) {
        addTab();
      } else if (action < 90) {
        const leader = context.leader();
        const link = leader?.link;

        if (leader && link?.isConnected) {
          link.disconnect();
          setTimeout(() => {
            if (leader.connection.isLeader && leader.link === link) {
              link.connect();
            }
          }, int(10));
        }
      }

      if (int(3) === 0) {
        await new Promise((resolve) => setTimeout(resolve, int(4)));
      }
    }

    await vi.waitFor(
      () => {
        expect(context.leader()?.link?.isConnected).toBe(true);

        for (const { tab, extra } of open) {
          expect(tab.client.pending).toEqual([]);
          expect(tab.query.get().status).toBe('synced');
          expect(extra.get().status).toBe('synced');
        }
      },
      { timeout: 5000 },
    );
    await settle(40);

    const expected = sortById(context.store.list({}, null).map((record) => record.item));

    for (const { tab, extra } of open) {
      expect(sortById(tab.query.get().items)).toEqual(expected);
      expect(sortById(extra.get().items)).toEqual(
        sortById(context.store.list(extra.query, null).map((record) => record.item)),
      );
    }

    expect(context.openLinks()).toHaveLength(1);
  });
});
