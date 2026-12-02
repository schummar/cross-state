import { InMemoryBackplane } from '@collection/backplane';
import { createClientCollection, type ClientCollectionOptions } from '@collection/client';
import { decodeMessages } from '@collection/codec';
import { createCollection } from '@collection/collection';
import type { ServerConnection } from '@collection/connection';
import { DirectConnection, type DirectConnectionOptions } from '@collection/directConnection';
import { InMemoryStore } from '@collection/inMemoryStore';
import type { CollectionDownMessage, CollectionUpMessage } from '@collection/protocol';
import {
  ServerCollection,
  ServerCollectionHub,
  type ServerCollectionOptions,
} from '@collection/server';
import { filterSchema } from '@collection/zod';
import { vi, type Mock } from 'vite-plus/test';
import { z } from 'zod';

export type Email = z.infer<typeof Email>;
export const Email = z.object({
  id: z.string(),
  userId: z.string(),
  subject: z.string(),
  body: z.string(),
  modifiedOn: z.coerce.date(),
});

export type User = z.infer<typeof User>;
export const User = z.object({
  id: z.string(),
  name: z.string(),
  isAdmin: z.boolean().optional(),
});

/** No access restrictions */
export const emailCollection = createCollection({
  domain: 'email',
  schema: Email,
  filter: filterSchema(Email),
  id: 'id',
  authorizeWrite: 'allow-all',
});

/** Users can only read and write their own emails. Admins can do everything. */
export const privateEmailCollection = createCollection({
  domain: 'privateEmail',
  schema: Email,
  id: 'id',
  authorizeRead(user: User) {
    return user.isAdmin ? true : { userId: user.id };
  },
  authorizeWrite({ oldItem, newItem }, user: User) {
    return (
      !!user.isAdmin ||
      ((!oldItem || oldItem.userId === user.id) && (!newItem || newItem.userId === user.id))
    );
  },
});

export const userCollection = createCollection({
  domain: 'user',
  schema: User,
  id: 'id',
  authorizeWrite: 'allow-all',
});

export const exampleEmails: readonly Email[] = [
  {
    id: '1',
    userId: '1',
    subject: 'Hello 1',
    body: 'World 1',
    modifiedOn: new Date('2026-01-01'),
  },
  {
    id: '2',
    userId: '2',
    subject: 'Hello 2',
    body: 'World 2',
    modifiedOn: new Date('2026-01-02'),
  },
  {
    id: '3',
    userId: '1',
    subject: 'Hello 3',
    body: 'World 3',
    modifiedOn: new Date('2026-01-03'),
  },
];

export const alice: User = { id: '1', name: 'Alice' };
export const bob: User = { id: '2', name: 'Bob' };
export const admin: User = { id: '0', name: 'Admin', isAdmin: true };
export const exampleUsers: readonly User[] = [alice, bob];

export function createEmail(id: string | number, overrides: Partial<Email> = {}): Email {
  return {
    id: String(id),
    userId: '1',
    subject: `Subject ${id}`,
    body: `Body ${id}`,
    modifiedOn: new Date('2026-01-01'),
    ...overrides,
  };
}

/** Let all pending messages be delivered and processed. */
export async function settle(rounds = 20): Promise<void> {
  for (let round = 0; round < rounds; round++) {
    await new Promise((resolve) => setTimeout(resolve));
  }
}

/** A store that lets tests change data behind the back of all servers: No new version, no notification. */
export class TestStore extends InMemoryStore<typeof emailCollection> {
  tamper(item: Email | null, id?: string): void {
    if (item === null) {
      this.data.delete(this.key(id as string));
      return;
    }

    const key = this.key(item.id);
    this.data.set(key, { item, v: this.data.get(key)?.v ?? 0 });
  }
}

export interface Peer {
  link: DirectConnection<User>;
  client: ReturnType<typeof createClientCollection<typeof emailCollection>>;
  /** Everything the server has sent to this peer */
  received: Mock<(domain: string, messages: CollectionDownMessage[]) => void>;
  /** Everything this peer has sent to the server */
  sent: Mock<(domain: string, messages: CollectionUpMessage[]) => void>;
  /** All messages of the given types that the peer has received, flattened */
  receivedOps(...ops: CollectionDownMessage[0][]): CollectionDownMessage[];
  sentOps(...ops: CollectionUpMessage[0][]): CollectionUpMessage[];
  clear(): void;
}

export interface SetupOptions {
  initialData?: readonly Email[];
  server?: Partial<ServerCollectionOptions<typeof emailCollection>>;
  connection?: Partial<DirectConnectionOptions<User>>;
}

/** One server with a single email collection and any number of clients. */
export function setup(options: SetupOptions = {}): {
  store: TestStore;
  server: ServerCollection<typeof emailCollection>;
  hub: ServerCollectionHub<[typeof emailCollection]>;
  createPeer: (
    user?: User,
    clientOptions?: Partial<ClientCollectionOptions<typeof emailCollection>>,
    accept?: (connection: ServerConnection<User>) => void,
  ) => Peer;
} {
  const store = new TestStore({
    collection: emailCollection,
    initialData: options.initialData ?? exampleEmails,
  });

  const server = new ServerCollection({
    collection: emailCollection,
    store,
    ...options.server,
  });

  const hub = new ServerCollectionHub({ collections: [server] });

  function createPeer(
    user: User = alice,
    clientOptions: Partial<ClientCollectionOptions<typeof emailCollection>> = {},
    accept: (connection: ServerConnection<User>) => void = (connection) => {
      hub.connect(connection);
    },
  ): Peer {
    const link = new DirectConnection<User>({ user, accept, ...options.connection });
    const received = vi.spyOn(link.client, 'receive');
    const sent = vi.spyOn(link.client, 'send');

    const client = createClientCollection({
      collection: emailCollection,
      connection: link.client,
      ...clientOptions,
    });

    return {
      link,
      client,
      received,
      sent,
      receivedOps(...ops) {
        return received.mock.calls
          .flatMap(([, messages]) => decodeMessages(messages))
          .filter((message) => ops.length === 0 || ops.includes(message[0]));
      },
      sentOps(...ops) {
        return sent.mock.calls
          .flatMap(([, messages]) => decodeMessages(messages))
          .filter((message) => ops.length === 0 || ops.includes(message[0]));
      },
      clear() {
        received.mockClear();
        sent.mockClear();
      },
    };
  }

  return { store, server, hub, createPeer };
}

export function sortById<T extends { id: string }>(items: Iterable<T>): T[] {
  return Array.from(items).sort((a, b) => a.id.localeCompare(b.id, undefined, { numeric: true }));
}

export { InMemoryBackplane };

/** Key value storage like localStorage (sync) or IndexedDB wrappers (async, if a delay is given). */
export class TestStorage {
  items: Map<string, string> = new Map();
  writes = 0;

  constructor(public delay?: number) {}

  protected run<T>(action: () => T): T | Promise<T> {
    if (this.delay === undefined) {
      return action();
    }

    return new Promise((resolve) => setTimeout(() => resolve(action()), this.delay));
  }

  getItem(key: string): string | null | Promise<string | null> {
    return this.run(() => this.items.get(key) ?? null);
  }

  setItem(key: string, value: string): void | Promise<void> {
    return this.run(() => {
      this.writes++;
      this.items.set(key, value);
    });
  }

  removeItem(key: string): void | Promise<void> {
    return this.run(() => {
      this.writes++;
      this.items.delete(key);
    });
  }

  keys(): string[] | Promise<string[]> {
    return this.run(() => Array.from(this.items.keys()));
  }
}
