import {
  applyChangeOps,
  diffChangeOps,
  mergeChangeOps,
  toChangeOps,
  type ChangeOp,
  type ChangesInput,
} from '@collection/changes';
import {
  ClientStorage,
  type ClientStorageBackend,
  type StoredItem,
  type StoredMeta,
  type StoredMutation,
  type StoredState,
} from '@collection/clientStorage';
import { decodeMessages, encodeMessages } from '@collection/codec';
import type { Collection } from '@collection/collection';
import { type ClientConnection, type ConnectionState } from '@collection/connection';
import {
  bucketIndex,
  calcBuckets,
  chooseBucketCount,
  contentHash,
  DigestAccumulator,
  digestEquals,
  entryHash,
  type DigestEntry,
} from '@collection/digest';
import { matchesUntyped, type FilterInput } from '@collection/filter';
import type {
  CollectionDownMessage,
  CollectionUpMessage,
  Cursor,
  DigestMode,
  RejectReason,
} from '@collection/protocol';
import { randomId } from '@collection/randomId';
import { formatIssues, type StandardSchemaIssue } from '@collection/standardSchema';
import { TabConnection } from '@collection/tabConnection';
import { TabRelay, type TabRelayHost } from '@collection/tabRelay';
import type { GetIdType, GetParam } from '@collection/types';
import type { Duration } from '@core/commonTypes';
import { Store } from '@core/store';
import { calcDuration } from '@lib/duration';
import { simpleHash } from '@lib/hash';
import isPromise from '@lib/isPromise';
import { queue, type Queue } from '@lib/queue';

export interface CollectionRejection<TCollection extends Collection> {
  type: 'put' | 'update' | 'delete';
  /** Set for type 'put' */
  item?: GetParam<TCollection, 'item'>;
  /** Set for type 'update': The fields that should have been set, or removed if there is no value */
  changes?: ChangeOp[];
  id: GetIdType<TCollection>;
  reason: RejectReason;
  message?: string;
}

export class CollectionRejectError<TCollection extends Collection = Collection> extends Error {
  constructor(public readonly rejection: CollectionRejection<TCollection>) {
    super(
      `Mutation rejected: ${rejection.reason}${rejection.message ? ` (${rejection.message})` : ''}`,
    );
    this.name = 'CollectionRejectError';
  }
}

/** The part of the Web Locks API that is needed. */
export interface ClientLocks {
  request(name: string, callback: () => Promise<unknown>): Promise<unknown>;
}

export interface ClientCollectionOptions<TCollection extends Collection> {
  collection: TCollection;
  connection: ClientConnection;
  /** If set, items, sync positions and pending mutations survive reloads - and the collection can be used offline.
   * Data of different users has to be kept apart, e.g. by using a `storageKey` per user.
   */
  storage?: ClientStorageBackend;
  /**
   * Coordinates several clients that share a storage - usually the tabs of a browser. Only one of them writes to the storage at a time.
   * The others work normally, but nothing they do is persisted until they take over, which happens when the writing client is gone.
   * Set to false if you are sure that there only ever is one client per storage.
   * @default navigator.locks, where available
   */
  locks?: ClientLocks | false;
  /**
   * Whether changes that the server has not confirmed yet are written to the storage, so they survive a reload and are sent later.
   * Meant for offline-first apps. By default they only live as long as the page: A reload drops them - see `guardPendingChanges`.
   * @default false
   */
  persistPending?: boolean;
  /**
   * A change that has been waiting for longer than this before it is sent - e.g. because the client was offline - is only applied if the item has not changed on the server in the meantime.
   * Otherwise it is rejected with reason 'conflict'. That also holds for servers with the write policy 'lastWriteWins'.
   * 0: always, Infinity: never.
   * @default { seconds: 10 }
   */
  conditionalAfter?: Duration;
  /**
   * Wait this long after the last change to an item before it is sent. Changes to the same item that are made in the meantime are merged into one.
   * `maxWait` limits how long a steady stream of changes can hold it back.
   * Independent of this, changes to an item that is still waiting for the confirmation of an earlier change are merged as well.
   * They are sent right away when the visibility of the page changes or the page is left - or when you call `client.flushWrites()`.
   * @default 0
   */
  writeDebounce?: Duration | { wait: Duration; maxWait?: Duration };
  /** Prefix for all storage keys
   * @default `cross-state:collection:${domain}:`
   */
  storageKey?: string;
  /** How long persisted data of queries that are not used anymore is kept.
   * @default { days: 7 }
   */
  retention?: Duration;
  /** How often the storage is searched for items that no query asks for anymore. The first search happens a minute after the start.
   * Set to false to turn it off; `client.cleanStorage()` does it on demand.
   * @default { hours: 24 }
   */
  storageCleanup?: Duration | false;
  /** How long the items of queries that are not used anymore are kept in memory.
   * When such a query is used again, its items are read from the storage and revalidated with the server - or fetched again, if there is no storage.
   * Set to `Infinity` to keep everything for the lifetime of the client.
   * @default { minutes: 5 }
   */
  memoryRetention?: Duration;
  /** If set, all active queries are revalidated periodically. Detects changes that the server did not notice. */
  verifyInterval?: Duration;
  /**
   * How long a query stays subscribed on the server after its last subscriber is gone. Bridges short gaps - like a calculated store
   * that drops and renews its subscriptions while it recalculates, or a page that is replaced by another one using the same query.
   * @default 0
   */
  queryRetain?: Duration;
  /** Called when the server refuses a mutation. The optimistic change has been rolled back at that point. */
  onReject?: (rejection: CollectionRejection<TCollection>) => void;
}

export type QueryStatus =
  /** Nothing is known yet */
  | 'pending'
  /** Items are available locally, but might be outdated */
  | 'local'
  /** In sync with the server and receiving live changes */
  | 'synced';

export interface QueryState<TCollection extends Collection> {
  items: GetParam<TCollection, 'item'>[];
  /** Whether items are available - either from the server or from local storage */
  isInitialized: boolean;
  status: QueryStatus;
  /** Whether the query is currently being (re-)synchronized with the server */
  isSyncing: boolean;
  /** Why the query failed - or the first item that the server has sent for it, that did not fit the schema and is left out. */
  error?: string;
}

/**
 * How a query is compared with the server:
 * - true: The server works out its fingerprint from the store - finds everything, also what the server has not noticed.
 * - 'cached': The server may use the fingerprint it keeps up to date. Enough when only our own state is in doubt.
 */
type Verify = boolean | 'cached';

/** Version of items that have to be confirmed by the server again */
const UNKNOWN_VERSION = -1;

/** Items that only exist locally are listed after all others */
const LOCAL_ORDER = Number.MAX_SAFE_INTEGER / 2;

interface BaseRecord<TCollection extends Collection> {
  item: GetParam<TCollection, 'item'>;
  v: number;
  /** Position among all items. Items keep it for as long as they exist. */
  order: number;
  /** Whether the item is in the storage - as far as this client knows. */
  stored?: boolean;
}

/** Callers are free to ignore the result, so it must not count as unhandled */
function rejected(error: unknown): Promise<never> {
  const promise = Promise.reject(error);
  promise.catch(() => undefined);
  return promise;
}

function then<T, S>(value: T | Promise<T>, next: (value: T) => S | Promise<S>): S | Promise<S> {
  return isPromise(value) ? value.then(next) : next(value);
}

interface PendingMutation<TCollection extends Collection> extends StoredMutation {
  /** simpleHash of the item's id */
  key: string;
  id: GetIdType<TCollection>;
  /** On its way to the server over the current connection */
  sent: boolean;
  /** Has been sent at some point, so the server might know it. It has to stay as it is. */
  tried: boolean;
  /** Not sent before this time, so that further changes to the item can be merged into it */
  readyAt: number;
  /** One per call that has been merged into this change */
  settle: {
    resolve: (v: number | null) => void;
    reject: (error: unknown) => void;
    /** The call came from another tab */
    isRelayed?: boolean;
  }[];
  /** Has to be applied conditionally, however old it is */
  conditional?: boolean;
}

/** How often subscribers of a query that is still in its first sync hear of the items received so far. */
const PENDING_NOTIFY_MS = 100;

export class CollQuery<TCollection extends Collection> extends Store<QueryState<TCollection>> {
  status: QueryStatus = 'pending';
  cursor: Cursor | null = null;
  isSyncing = false;
  error?: string;
  lastActive: number = Date.now();
  /** Key of the current subscription on the server. Changes with every (re-)subscription, so late messages can be told apart. */
  wireKey?: string;
  generation = 0;
  /** Items the server has sent for this query that did not fit the schema: key -> description */
  invalidItems: Map<string, string> = new Map();
  /** Keys of all items that match the query, maintained by the client. Undefined while the query is not tracked. */
  members?: Set<string>;
  /** Since when the query has no subscribers. Decides when its items are dropped from memory. */
  idleSince: number = Date.now();
  /** Whether the storage has been asked for the items of the query. Without a storage there is nothing to ask. */
  loaded = false;
  loading = false;
  /** Start to sync as soon as the items have been read from the storage */
  enableAfterLoad?: { verify: Verify };
  /** The items in memory have been confirmed by the server at the position of the cursor - and kept up to date since. */
  verified = false;
  /** The items came from the storage: The next sync has to compare them with the server. */
  needsVerify = false;
  /** Items were added from the storage while the query was being synced: The result of that sync does not cover them. */
  verifyAgain = false;
  /**
   * Fingerprint of the server confirmed items that match the query, kept up to date with the changes that arrive.
   * Only valid as long as `revision` is the client's current one.
   */
  digest?: { mode: DigestMode; accumulator: DigestAccumulator; revision: number };

  constructor(
    public readonly client: ClientCollection<TCollection>,
    public readonly key: string,
    public readonly query: GetParam<TCollection, 'query'>,
  ) {
    super((): QueryState<TCollection> => {
      return {
        items: client.itemsOf(this),
        isInitialized: this.status !== 'pending',
        status: this.status,
        isSyncing: this.isSyncing,
        error: this.error ?? this.invalidItems.values().next().value,
      };
    });
  }

  /** Drop the cached state, so the next access sees the current one. Unless `silent`, subscribers are notified. */
  refresh(silent = false): void {
    if (silent) {
      this.calculatedValue?.stop();
      this.calculatedValue = undefined;
    } else {
      this.invalidate();
    }
  }
}

export class ClientCollection<TCollection extends Collection> implements Disposable {
  /** Resolves when persisted state has been loaded. */
  readonly ready: Promise<void>;
  readonly clientId: string = randomId();
  /** Whether there currently is a connection to the server. A store, so it can be subscribed to. */
  readonly isConnected: Store<boolean>;
  /** Where the connection to the server stands: `status`, failed attempts, when the next one starts, how the last one ended. A store, so it can be subscribed to. */
  readonly connectionState: Store<ConnectionState>;
  /** Whether this client is the one that writes to the storage. Always true without a storage or without `locks`. */
  readonly isPersisting: Store<boolean> = new Store<boolean>(true);
  /** Whether there are changes that the server has not confirmed yet. A store, so it can be subscribed to. */
  readonly hasPendingChanges: Store<boolean> = new Store<boolean>(false);
  protected releaseLock?: () => void;

  /** Items as confirmed by the server */
  protected base: Map<string, BaseRecord<TCollection>> = new Map();
  /** Local changes that the server has not confirmed yet, in order */
  protected outbox: PendingMutation<TCollection>[] = [];
  /** Result of applying the outbox: Shadows the base items. null means deleted. */
  protected overlay: Map<string, GetParam<TCollection, 'item'> | null> = new Map();
  /** Keys with pending partial updates: Their overlay depends on the confirmed item. */
  protected patched: Set<string> = new Set();
  /** Recently removed items. Protects against outdated updates arriving late while a sync is in progress. */
  protected tombstones: Map<string, number> = new Map();
  protected queries: Map<string, CollQuery<TCollection>> = new Map();
  protected wire: Map<string, CollQuery<TCollection>> = new Map();
  protected storage?: ClientStorage;
  protected loaded = false;
  /** The epoch that all known versions belong to */
  protected epoch?: string;
  protected nextMutation = 1;
  /** Set if the connection is shared with other tabs */
  protected tabs?: TabConnection;
  protected relay?: TabRelay<TCollection>;
  /** Highest number of an own change that has been sent */
  protected lastSent = 0;
  protected flushTimer?: ReturnType<typeof setTimeout>;
  protected cancels: (() => void)[] = [];
  protected q: Queue = queue();
  /** Incremented whenever confirmed items change in a way that the kept fingerprints of queries do not follow. That makes them invalid. */
  protected digestRevision = 0;
  protected inFlight = 0;
  protected dirty: Set<CollQuery<TCollection>> = new Set();
  protected nextOrder = 0;
  /** Positions of items that only exist locally. Rebuilt when needed. */
  protected localOrder?: Map<string, number>;
  protected memoryRetention: number;
  protected releaseTimer?: ReturnType<typeof setTimeout>;
  protected disposed = false;
  /** The epoch that the versions of the stored items belong to */
  protected storageEpoch?: string;
  protected clearChannel?: BroadcastChannel;

  constructor(public readonly options: ClientCollectionOptions<TCollection>) {
    const { collection, connection } = options;
    this.isConnected = new Store(connection.isUpstreamConnected);
    this.connectionState = new Store(connection.connectionState);

    if (connection instanceof TabConnection) {
      this.tabs = connection;
    }
    this.memoryRetention = calcDuration(options.memoryRetention ?? { minutes: 5 });

    // Changes that are held back should not wait any longer when the user turns away: The page might never come back.
    const onLeave = () => this.flushWrites();
    const page = globalThis as {
      document?: Pick<Document, 'addEventListener' | 'removeEventListener'>;
      addEventListener?: (type: string, listener: () => void) => void;
      removeEventListener?: (type: string, listener: () => void) => void;
    };
    page.document?.addEventListener?.('visibilitychange', onLeave);
    page.addEventListener?.('pagehide', onLeave);
    this.cancels.push(() => {
      page.document?.removeEventListener?.('visibilitychange', onLeave);
      page.removeEventListener?.('pagehide', onLeave);
    });

    this.cancels.push(
      connection.onUpstreamStatus((isConnected) => {
        this.isConnected.set(isConnected);
      }),
      connection.onConnectionState((state) => {
        this.connectionState.set(state);
      }),
      connection.onMessage(collection.domain, (message) => {
        this.receive(decodeMessages([message])[0]!);
      }),
      connection.onStatus((isConnected) => {
        if (isConnected) {
          this.online();
        } else {
          this.offline();
        }
      }),
    );

    if (options.storage && options.storageCleanup !== false) {
      const interval = calcDuration(options.storageCleanup ?? { hours: 24 });
      let timer = setTimeout(function run(this: void) {
        void cleanup();
        timer = setTimeout(run, interval);
        unrefTimer(timer);
      }, 60_000);
      const cleanup = () => this.cleanStorage();

      unrefTimer(timer);
      this.cancels.push(() => clearTimeout(timer));
    }

    if (options.verifyInterval !== undefined) {
      const timer = setInterval(() => this.resync(), calcDuration(options.verifyInterval));
      this.cancels.push(() => clearInterval(timer));
    }

    if (options.storage) {
      this.storage = new ClientStorage(
        options.storage,
        options.storageKey ?? `cross-state:collection:${collection.domain}:`,
      );

      const storageKey = options.storageKey ?? `cross-state:collection:${collection.domain}:`;

      // Tells other clients of the same storage - in other tabs - that it is being cleared
      const Channel = (globalThis as { BroadcastChannel?: typeof BroadcastChannel })
        .BroadcastChannel;
      if (Channel) {
        const channel = (this.clearChannel = new Channel(`cross-state:clear:${storageKey}`));
        channel.onmessage = (event: MessageEvent) => {
          if ((event.data as { clear?: string } | null)?.clear !== this.clientId) {
            void this.clearLocal().catch((error) => {
              console.error(`[${collection.domain}] Failed to clear the storage:`, error);
            });
          }
        };
        this.cancels.push(() => channel.close());
      }

      const locks =
        options.locks ?? (globalThis.navigator as { locks?: ClientLocks } | undefined)?.locks;

      if (this.tabs) {
        // The tab that holds the connection is also the one that writes to the storage
        const { tabs } = this;
        this.storage.writable = tabs.isLeader;
        this.isPersisting.set(tabs.isLeader);

        this.cancels.push(
          tabs.onRole((isLeader) => {
            if (isLeader) {
              this.takeOver();
            } else if (this.storage) {
              this.storage.writable = false;
              this.isPersisting.set(false);
            }
          }),
        );
      } else if (locks) {
        this.storage.writable = false;
        this.isPersisting.set(false);

        void locks
          .request(`cross-state:${storageKey}`, () => {
            if (this.disposed) {
              return Promise.resolve();
            }

            this.takeOver();

            // The lock is held until this client is disposed - or its tab is closed
            return new Promise<void>((resolve) => {
              this.releaseLock = resolve;
            });
          })
          .catch((error) => {
            console.error(`[${collection.domain}] Failed to coordinate storage access:`, error);
          });
      }

      const state = this.storage.load();

      if (isPromise(state)) {
        this.ready = state.then(
          (state) => this.load(state),
          (error) => {
            console.error(`[${collection.domain}] Failed to load persisted state:`, error);
            this.load({ mutations: [], meta: null });
          },
        );
      } else {
        this.load(state);
        this.ready = Promise.resolve();
      }
    } else {
      this.loaded = true;
      this.ready = Promise.resolve();
    }

    if (this.tabs) {
      const relay = (this.relay = new TabRelay(this.tabs, this.relayHost()));
      this.cancels.push(
        this.tabs.serve(collection.domain, relay),
        () => relay.onStop(),
        // Timers of background tabs hardly run, so a visible tab reminds the one in charge
        this.tabs.onNudge(() => this.flushOutbox()),
      );
    }
  }

  protected relayHost(): TabRelayHost<TCollection> {
    return {
      collection: this.options.collection,
      epoch: () => this.epoch,
      watch: (query, onChange) => {
        const collQuery = this.getQuery(
          query as FilterInput<GetParam<TCollection, 'item'>, unknown>,
        );
        const cancel = collQuery.subscribe(onChange, { runNow: false });

        return {
          state: () => ({
            isReady: collQuery.status === 'synced' && !collQuery.isSyncing,
            cursor: collQuery.cursor,
            error: collQuery.error,
          }),
          entries: () =>
            this.entries(collQuery) as Iterable<{
              id: GetIdType<TCollection>;
              v: number;
              item: GetParam<TCollection, 'item'>;
            }>,
          verify: () => {
            if (collQuery.isActive()) {
              this.enable(collQuery, true);
            }
          },
          cancel,
        };
      },
      get: (key) => this.base.get(key),
      mutate: (type, id, payload, options) => this.enqueue(type, id, payload, options),
    };
  }

  dispose(): void {
    this.disposed = true;
    clearTimeout(this.releaseTimer);
    clearTimeout(this.flushTimer);
    for (const timer of this.notifyLater.values()) {
      clearTimeout(timer);
    }
    this.notifyLater.clear();
    // Let another client take over the storage
    this.releaseLock?.();

    for (const cancel of this.cancels) {
      cancel();
    }

    this.cancels = [];
  }

  [Symbol.dispose](): void {
    this.dispose();
  }

  ///////////////////////////////////////////////////////////////////////////////
  // Public API
  ///////////////////////////////////////////////////////////////////////////////

  /** All items that are currently in memory, including optimistic changes. Items that are only in the storage are not included. */
  get items(): GetParam<TCollection, 'item'>[] {
    return Array.from(this.values());
  }

  /** Items keep their position while they have pending changes. Items that only exist locally come last. */
  *values(): IterableIterator<GetParam<TCollection, 'item'>> {
    for (const [key, record] of this.base) {
      const local = this.overlay.get(key);

      if (local === undefined) {
        yield record.item;
      } else if (local !== null) {
        yield local;
      }
    }

    for (const [key, item] of this.overlay) {
      if (item !== null && !this.base.has(key)) {
        yield item;
      }
    }
  }

  /**
   * The items of a query, in the same order as `values()`.
   * @internal
   */
  itemsOf(collQuery: CollQuery<TCollection>): GetParam<TCollection, 'item'>[] {
    const entries: [order: number, item: GetParam<TCollection, 'item'>][] = [];

    for (const key of this.track(collQuery)) {
      const item = this.view(key);

      if (item !== undefined) {
        entries.push([this.orderOf(key), item]);
      }
    }

    // Mostly sorted already, which makes this cheap
    return entries.sort((a, b) => a[0] - b[0]).map((entry) => entry[1]);
  }

  /** Get a locally known item. Does not fetch anything. */
  getItem(id: GetIdType<TCollection>): GetParam<TCollection, 'item'> | undefined {
    return this.view(simpleHash(id));
  }

  /** Version of the item as last confirmed by the server */
  getVersion(id: GetIdType<TCollection>): number | undefined {
    return this.base.get(simpleHash(id))?.v;
  }

  /** Mutations that have not been confirmed by the server yet */
  get pending(): { type: 'put' | 'update' | 'delete'; id: GetIdType<TCollection> }[] {
    return this.outbox.map(({ type, id }) => ({ type, id }));
  }

  getQuery<const F>(filter: FilterInput<GetParam<TCollection, 'item'>, F>): CollQuery<TCollection> {
    const query = filter as GetParam<TCollection, 'query'>;
    const key = simpleHash(query);
    let collQuery = this.queries.get(key);

    if (!collQuery) {
      collQuery = this.createQuery(key, query);
    }

    return collQuery;
  }

  /**
   * Resolves with the items of a query, as soon as they are in sync with the server.
   * While offline, it resolves with local items, if there are any.
   */
  async get<const F>(
    filter: FilterInput<GetParam<TCollection, 'item'>, F>,
  ): Promise<GetParam<TCollection, 'item'>[]> {
    const collQuery = this.getQuery(filter as GetParam<TCollection, 'query'>);
    const result = await collQuery.once(
      (x) => x.status === 'synced' || (x.status === 'local' && !x.isSyncing),
    );
    return result.items;
  }

  /**
   * Create or replace an item. The change is visible locally right away.
   * The promise resolves when the server has confirmed the change and rejects with a `CollectionRejectError` if the server refuses it.
   */
  put(item: GetParam<TCollection, 'item'>): Promise<void> {
    const id = item[this.options.collection.id] as GetIdType<TCollection>;
    return this.mutate('put', id, item);
  }

  /**
   * Change some fields of an item and leave the rest alone - also what others change in the meantime. See `put`.
   * Pass the fields to set (`undefined` removes a field; fields of nested objects in dot notation: `{ 'address.city': 'Berlin' }`),
   * or a function that gets the item as it is known locally and returns the changed item: Then the direct fields that differ are sent.
   */
  update<const C>(
    id: GetIdType<TCollection>,
    changes:
      | ChangesInput<GetParam<TCollection, 'item'>, C>
      | ((item: GetParam<TCollection, 'item'>) => GetParam<TCollection, 'item'>),
  ): Promise<void> {
    let ops: ChangeOp[];

    try {
      if (typeof changes === 'function') {
        const item = this.getItem(id);

        if (item === undefined) {
          throw new Error('The item is not known locally');
        }

        ops = diffChangeOps(item, (changes as (item: unknown) => Record<string, unknown>)(item));
      } else {
        ops = toChangeOps(changes as Record<string, unknown>);
      }

      // Fails for paths that can't be followed
      applyChangeOps(this.getItem(id) ?? {}, ops);
    } catch (error) {
      return rejected(error);
    }

    if (ops.length === 0) {
      return Promise.resolve();
    }

    if (this.overlay.get(simpleHash(id)) === null && !this.patched.has(simpleHash(id))) {
      return rejected(new Error('The item has been deleted'));
    }

    return this.mutate('update', id, { id, ops });
  }

  /** Delete an item. See `put`. */
  delete(id: GetIdType<TCollection>): Promise<void> {
    return this.mutate('delete', id, id);
  }

  /** Revalidate all active queries against the server. */
  resync(): void {
    for (const collQuery of this.queries.values()) {
      if (collQuery.isActive()) {
        this.enable(collQuery, true);
      }
    }
  }

  /** Resolves when everything has been written to storage. */
  async flushStorage(): Promise<void> {
    await this.storage?.whenDone();
  }

  /**
   * Forget everything this client knows - e.g. when the user signs out: items in memory and in the storage, sync positions and pending changes
   * (their promises reject). Other clients of the same storage in other tabs do the same, so none of them writes old data back.
   * Active queries start over with the server, as far as the connection still allows.
   */
  async clearStorage(): Promise<void> {
    this.clearChannel?.postMessage({ clear: this.clientId });
    await this.clearLocal();
  }

  protected async clearLocal(): Promise<void> {
    const error = new Error('The storage has been cleared');

    for (const mutation of this.outbox.splice(0)) {
      for (const { reject } of mutation.settle) {
        reject(error);
      }
    }

    this.base.clear();
    this.overlay.clear();
    this.patched.clear();
    this.tombstones.clear();
    this.digestRevision++;
    this.epoch = undefined;
    this.storageEpoch = undefined;

    const active: CollQuery<TCollection>[] = [];

    for (const collQuery of this.queries.values()) {
      collQuery.cursor = null;
      collQuery.status = 'pending';
      collQuery.error = undefined;
      collQuery.invalidItems.clear();
      collQuery.verified = false;
      collQuery.needsVerify = false;
      collQuery.verifyAgain = false;
      collQuery.members = undefined;
      collQuery.digest = undefined;
      collQuery.loaded = true;

      if (collQuery.isActive()) {
        active.push(collQuery);
      }
    }

    // Whoever writes to the storage removes it all. In other tabs, a write that was on its way might land after that - their own clean up removes it.
    const cleared = this.storage?.clearAll();

    for (const collQuery of active) {
      this.enable(collQuery);
      collQuery.invalidate();
    }

    await cleared;
  }

  ///////////////////////////////////////////////////////////////////////////////
  // Queries
  ///////////////////////////////////////////////////////////////////////////////

  protected createQuery(
    key: string,
    query: GetParam<TCollection, 'query'>,
  ): CollQuery<TCollection> {
    const collQuery = new CollQuery(this, key, query);
    collQuery.loaded = !this.storage;

    collQuery.addEffect(
      () => {
        collQuery.lastActive = Date.now();
        // Subscribers are about to read the state anyway. Notifying them while they are still subscribing would be too early.
        this.enable(collQuery, false, true);

        if (!collQuery.loaded && !collQuery.loading) {
          // Not connected: Still show what the storage has
          this.ensureLoaded(collQuery);
        }

        return () => {
          this.disable(collQuery);
        };
      },
      { retain: this.options.queryRetain },
    );

    this.queries.set(key, collQuery);
    return collQuery;
  }

  protected send(messages: CollectionUpMessage[]): void {
    this.options.connection.send(this.options.collection.domain, encodeMessages(messages));
  }

  protected canSend(): boolean {
    return this.loaded && this.options.connection.isConnected;
  }

  protected enable(
    collQuery: CollQuery<TCollection>,
    verify: Verify = false,
    silent = false,
  ): void {
    if (!this.canSend()) {
      return;
    }

    if (!this.ensureLoaded(collQuery)) {
      // Continues when the storage has answered
      const earlier = collQuery.enableAfterLoad?.verify ?? false;
      collQuery.enableAfterLoad = {
        verify: verify === true || earlier === true || verify || earlier,
      };
      return;
    }

    let { cursor } = collQuery;
    if (!verify && collQuery.needsVerify) {
      // Our own state is in doubt, not the server's: A fingerprint that the server keeps up to date is good enough.
      verify = 'cached';
    }

    if (!cursor && this.epoch !== undefined) {
      // Nothing is known about the query as a whole, but maybe about some of its items.
      // Unless the server knows that we have them, we start from the latest of them and let the server compare the rest.
      const live = Array.from(this.wire.values()).filter(
        (other) => other !== collQuery && other.status === 'synced',
      );
      let latest = -1;

      for (const entry of this.entries(collQuery)) {
        if (entry.v > latest && !live.some((other) => matchesUntyped(entry.item, other.query))) {
          latest = entry.v;
        }
      }

      if (latest >= 0) {
        cursor = [this.epoch, latest];
        verify ||= 'cached';
      }
    }

    if (cursor && collQuery.needsVerify) {
      // Items might have arrived through other queries since. They don't have to be sent again:
      // The server compares fingerprints anyway, so it is safe to start at the latest item that we have.
      let latest = cursor[1];

      for (const entry of this.entries(collQuery)) {
        latest = Math.max(latest, entry.v);
      }

      cursor = [cursor[0], latest];
    }

    const messages: CollectionUpMessage[] = [];

    if (collQuery.wireKey) {
      this.wire.delete(collQuery.wireKey);
      messages.push(['disable', collQuery.wireKey]);
    }

    collQuery.wireKey = `${collQuery.key}#${++collQuery.generation}`;
    collQuery.isSyncing = true;
    collQuery.error = undefined;
    this.wire.set(collQuery.wireKey, collQuery);

    messages.push(['enable', collQuery.wireKey, collQuery.query, cursor, verify]);
    this.send(messages);
    collQuery.refresh(silent);
  }

  protected disable(collQuery: CollQuery<TCollection>): void {
    if (collQuery.wireKey) {
      if (this.options.connection.isConnected) {
        this.send([['disable', collQuery.wireKey]]);
      }

      this.wire.delete(collQuery.wireKey);
      collQuery.wireKey = undefined;
    }

    collQuery.isSyncing = false;
    collQuery.lastActive = Date.now();
    collQuery.idleSince = Date.now();

    if (collQuery.status === 'synced') {
      collQuery.status = 'local';
    }

    this.persistMeta();
    collQuery.invalidate();
    this.scheduleRelease();
  }

  protected online(silent = false): void {
    if (!this.loaded) {
      return;
    }

    for (const collQuery of this.queries.values()) {
      if (collQuery.isActive()) {
        this.enable(collQuery, false, silent);
      }
    }

    this.flushOutbox();
  }

  protected offline(): void {
    this.wire.clear();
    this.tombstones.clear();

    for (const mutation of this.outbox) {
      mutation.sent = false;
    }

    for (const collQuery of this.queries.values()) {
      const changed = collQuery.wireKey !== undefined || collQuery.isSyncing;
      collQuery.wireKey = undefined;
      collQuery.isSyncing = false;

      if (collQuery.status === 'synced') {
        collQuery.status = 'local';
      }

      if (changed) {
        collQuery.invalidate();
      }
    }
  }

  protected markSynced(collQuery: CollQuery<TCollection>, cursor: Cursor): void {
    collQuery.cursor = cursor;
    collQuery.status = 'synced';
    collQuery.isSyncing = false;
    collQuery.lastActive = Date.now();
    collQuery.verified = true;
    collQuery.needsVerify = false;

    if (collQuery.verifyAgain) {
      collQuery.verifyAgain = false;
      collQuery.needsVerify = true;
    }

    if (!Array.from(this.wire.values()).some((other) => other.isSyncing)) {
      this.tombstones.clear();
    }

    this.persistMeta();
    this.touch(collQuery);

    if (collQuery.needsVerify && collQuery.isActive()) {
      this.enable(collQuery, 'cached');
    }
  }

  /** Server confirmed entries of all items that match the query */
  protected *entries(
    collQuery: CollQuery<TCollection>,
  ): IterableIterator<DigestEntry & { id: GetIdType<TCollection> }> {
    const { collection } = this.options;

    for (const [key, record] of this.base) {
      if (matchesUntyped(record.item, collQuery.query)) {
        yield { key, id: record.item[collection.id], v: record.v, item: record.item };
      }
    }
  }

  ///////////////////////////////////////////////////////////////////////////////
  // Incoming messages
  ///////////////////////////////////////////////////////////////////////////////

  protected receive(message: CollectionDownMessage): void {
    this.inFlight++;

    this.q(() => this.handle(message))
      .catch((error) => {
        console.error(`[${this.options.collection.domain}] Failed to process message:`, error);
      })
      .finally(() => this.endBatch());
  }

  /** Subscribers are only notified once per batch of messages - or of items read from the storage. */
  protected endBatch(): void {
    if (--this.inFlight === 0) {
      const dirty = Array.from(this.dirty);
      this.dirty.clear();

      for (const collQuery of dirty) {
        this.notify(collQuery);
      }
    }
  }

  /** Queries whose subscribers hear of the progress of their first sync later. */
  protected notifyLater: Map<CollQuery<TCollection>, ReturnType<typeof setTimeout>> = new Map();

  /**
   * Tell the subscribers of a query that its state has changed. While a query knows nothing yet and is being synced, that happens
   * at most every `PENDING_NOTIFY_MS`: each notification lists all items received so far, which would make a large first sync quadratic.
   */
  protected notify(collQuery: CollQuery<TCollection>): void {
    if (collQuery.status === 'pending' && collQuery.isSyncing) {
      if (!this.notifyLater.has(collQuery)) {
        this.notifyLater.set(
          collQuery,
          setTimeout(() => {
            this.notifyLater.delete(collQuery);
            collQuery.invalidate();
          }, PENDING_NOTIFY_MS),
        );
      }
      return;
    }

    clearTimeout(this.notifyLater.get(collQuery));
    this.notifyLater.delete(collQuery);
    collQuery.invalidate();
  }

  /** The state of a query has changed. While messages are being processed, notifications are collected. */
  protected touch(collQuery: CollQuery<TCollection>): void {
    if (this.inFlight > 0) {
      collQuery.refresh(true);
      this.dirty.add(collQuery);
    } else {
      this.notify(collQuery);
    }
  }

  protected async handle(message: CollectionDownMessage): Promise<void> {
    const { collection } = this.options;

    switch (message[0]) {
      case 'update': {
        const [, item, v] = message;
        let result = collection.schema['~standard'].validate(item);
        if (isPromise(result)) {
          result = await result;
        }

        if (result.issues) {
          this.rejectItem(item, v, result.issues);
          return;
        }

        this.applyUpdate(result.value, v);
        break;
      }

      case 'patch': {
        const [, id, ops, v, baseV] = message;
        const key = simpleHash(id);
        const current = this.base.get(key);
        const tombstone = this.tombstones.get(key);

        if ((current && current.v >= v) || (tombstone !== undefined && tombstone > v)) {
          // We know something newer already
          return;
        }

        if (!current || current.v !== baseV) {
          // The change does not fit what we have. Ask for the whole item.
          if (this.options.connection.isConnected) {
            this.send([['fetch', [id]]]);
          }
          return;
        }

        let patched: GetParam<TCollection, 'item'>;

        try {
          patched = applyChangeOps(current.item, ops);
        } catch {
          this.send([['fetch', [id]]]);
          return;
        }

        let result = collection.schema['~standard'].validate(patched);
        if (isPromise(result)) {
          result = await result;
        }

        if (result.issues) {
          this.rejectItem(patched, v, result.issues);
          return;
        }

        this.applyUpdate(result.value, v);
        break;
      }

      case 'epoch': {
        const [, epoch] = message;

        if (this.epoch !== undefined && this.epoch !== epoch) {
          this.resetVersions();
        }

        if (this.epoch !== epoch) {
          this.epoch = epoch;

          if (this.storage?.writable) {
            this.storageEpoch = epoch;
          }

          this.persistMeta();
        }
        break;
      }

      case 'remove': {
        const [, id, seq] = message;
        this.applyRemove(simpleHash(id), seq);
        break;
      }

      case 'seq': {
        const [, seq] = message;
        let changed = false;

        for (const collQuery of this.wire.values()) {
          if (collQuery.status === 'synced' && collQuery.cursor && collQuery.cursor[1] < seq) {
            collQuery.cursor = [collQuery.cursor[0], seq];
            changed = true;
          }
        }

        if (changed) {
          this.persistMeta();
        }
        break;
      }

      case 'init': {
        const [, wireKey, cursor, digest] = message;
        const collQuery = this.wire.get(wireKey);

        if (!collQuery) {
          return;
        }

        if (digest) {
          const [mode, count] = digest;
          let local = this.currentDigest(collQuery, mode);

          if (!local || !digestEquals(digest, [mode, local.count, local.toString()])) {
            // Either we have no fingerprint yet, or it does not fit. Go through the items - which also tells whether ours was wrong.
            const entries = Array.from(this.entries(collQuery));
            local = new DigestAccumulator();

            for (const entry of entries) {
              local.add(entryHash(mode, entry));
            }

            collQuery.digest = { mode, accumulator: local, revision: this.digestRevision };

            if (!digestEquals(digest, [mode, local.count, local.toString()])) {
              // Something is off. Find out what, by comparing smaller parts.
              const bucketCount = chooseBucketCount(Math.max(count, entries.length));
              this.send([['reconcile', wireKey, calcBuckets(mode, entries, bucketCount).hashes]]);
              return;
            }
          }
        }

        this.markSynced(collQuery, cursor);
        break;
      }

      case 'diff': {
        const [, wireKey, bucketCount, buckets, cursor] = message;
        const collQuery = this.wire.get(wireKey);

        if (collQuery) {
          this.applyDiff(collQuery, wireKey, bucketCount, buckets, cursor);
        }
        break;
      }

      case 'ack':
      case 'reject': {
        const [op, [clientId, n]] = message;
        const index = this.outbox.findIndex(
          (mutation) => mutation.clientId === clientId && mutation.n === n,
        );
        const mutation = this.outbox[index];

        if (!mutation) {
          return;
        }

        this.outbox.splice(index, 1);
        this.hasPendingChanges.set(this.outbox.length > 0);

        if (this.options.persistPending) {
          this.storage?.setMutation(mutation, true);
        }

        this.rebuildOverlay();
        this.changed(mutation.key);

        if (op === 'ack') {
          const v = message[2];

          // What was changed on top of this one has been waiting. Now it is known which version it builds on.
          const next = this.outbox.find((later) => later.key === mutation.key);

          if (next && !next.tried) {
            if (mutation.type === 'delete') {
              next.baseVersion = null;
              this.persistMutation(next);
            } else if (v !== null) {
              next.baseVersion = v;
              this.persistMutation(next);
            }
          }

          for (const { resolve } of mutation.settle) {
            resolve(v);
          }
        } else {
          const rejection: CollectionRejection<TCollection> = {
            type: mutation.type,
            id: mutation.id,
            item: mutation.type === 'put' ? mutation.payload : undefined,
            changes:
              mutation.type === 'update'
                ? (mutation.payload as { ops: ChangeOp[] }).ops
                : undefined,
            reason: message[2],
            message: message[3] ?? undefined,
          };

          const error = new CollectionRejectError(rejection);

          for (const { reject } of mutation.settle) {
            reject(error);
          }

          if (mutation.settle.length === 0 || mutation.settle.some((entry) => !entry.isRelayed)) {
            // Other tabs tell their own applications
            this.options.onReject?.(rejection);
          }
        }

        this.flushOutbox();
        break;
      }

      case 'resync': {
        const [, wireKey] = message;

        if (wireKey === undefined || wireKey === null) {
          this.resync();
        } else {
          const collQuery = this.wire.get(wireKey);

          if (collQuery?.isActive()) {
            this.enable(collQuery, true);
          }
        }
        break;
      }

      case 'error': {
        const [, wireKey, text] = message;
        const collQuery = this.wire.get(wireKey);

        if (collQuery) {
          console.error(`[${collection.domain}] Query failed:`, text);
          collQuery.error = text;
          collQuery.isSyncing = false;
          this.touch(collQuery);
        }
        break;
      }
    }
  }

  /**
   * The server has started a new sequence, so versions can't be compared with what we know.
   * Items are kept, but they have to be confirmed by the server again.
   */
  /**
   * The server has sent an item that does not fit the schema. It is left out - and the queries it would belong to report it as `error`,
   * so it does not go missing silently.
   */
  protected rejectItem(item: unknown, v: number, issues: readonly StandardSchemaIssue[]): void {
    const { collection } = this.options;
    const id = (item as Record<string, unknown> | null)?.[collection.id as string];
    const key = simpleHash(id);
    const message = `Invalid item ${JSON.stringify(id)}: ${formatIssues(issues)}`;
    console.error(`[${collection.domain}] ${message}`);

    // An earlier state of the item is outdated now
    this.applyRemove(key, v);

    for (const collQuery of this.queries.values()) {
      if (typeof item === 'object' && item !== null && matchesUntyped(item, collQuery.query)) {
        collQuery.invalidItems.set(key, message);
        this.touch(collQuery);
      }
    }
  }

  protected resetVersions(): void {
    this.tombstones.clear();

    for (const [key, record] of this.base) {
      record.v = UNKNOWN_VERSION;
      this.digestRevision++;
      record.stored = this.storage?.writable;
      this.storage?.setItem(key, { item: record.item, v: record.v });
    }

    for (const collQuery of this.queries.values()) {
      collQuery.cursor = null;
      collQuery.verified = false;
      collQuery.needsVerify = false;
    }

    if (this.storage?.writable) {
      // What else is in the storage belongs to the old epoch
      void then(
        this.storage.clearItems((key) => this.base.has(key)),
        () => undefined,
      );
    }
  }

  protected applyUpdate(item: GetParam<TCollection, 'item'>, v: number): void {
    const key = simpleHash(item[this.options.collection.id]);
    this.clearInvalid(key);
    const current = this.base.get(key);
    const tombstone = this.tombstones.get(key);

    if ((current && current.v > v) || (tombstone !== undefined && tombstone > v)) {
      return;
    }

    this.base.set(key, {
      item,
      v,
      order: current?.order ?? this.nextOrder++,
      stored: this.storage?.writable,
    });
    this.updateDigests(key, current, { item, v });
    this.tombstones.delete(key);
    this.storage?.setItem(key, { item, v });
    this.relay?.onItemChange(item[this.options.collection.id], current?.item, { item, v }, v);
    this.changed(key);
  }

  /**
   * @param seq The position at which the item was found to be gone. Newer local states are kept.
   * @param tombstone Updates with a lower version are ignored from now on.
   */
  /** A valid state of the item has arrived - or it is gone */
  protected clearInvalid(key: string): void {
    for (const collQuery of this.queries.values()) {
      if (collQuery.invalidItems.delete(key)) {
        this.touch(collQuery);
      }
    }
  }

  protected applyRemove(key: string, seq: number, tombstone: number = seq): void {
    this.clearInvalid(key);
    const current = this.base.get(key);

    if (current && current.v > seq) {
      return;
    }

    if (this.wire.size > 0) {
      this.tombstones.set(key, Math.max(tombstone, this.tombstones.get(key) ?? 0));
    }

    // Also if we don't have it in memory: It might be in the storage, for a query whose items have been dropped from memory
    this.storage?.setItem(key, undefined);

    if (!current) {
      return;
    }

    this.base.delete(key);
    this.updateDigests(key, current, undefined);
    this.relay?.onItemChange(
      current.item[this.options.collection.id],
      current.item,
      undefined,
      seq,
    );
    this.changed(key);
  }

  /** @returns the fingerprint that is kept for the query - if there is one that can be trusted */
  protected currentDigest(
    collQuery: CollQuery<TCollection>,
    mode: DigestMode,
  ): DigestAccumulator | undefined {
    const { digest } = collQuery;

    return digest?.mode === mode && digest.revision === this.digestRevision
      ? digest.accumulator
      : undefined;
  }

  /** A server confirmed item has changed in the usual way: Fingerprints follow, instead of being worked out again. */
  protected updateDigests(
    key: string,
    before: { item: GetParam<TCollection, 'item'>; v: number } | undefined,
    after: { item: GetParam<TCollection, 'item'>; v: number } | undefined,
  ): void {
    for (const collQuery of this.queries.values()) {
      const { digest } = collQuery;

      if (!digest || digest.revision !== this.digestRevision) {
        continue;
      }

      if (before && matchesUntyped(before.item, collQuery.query)) {
        digest.accumulator.remove(entryHash(digest.mode, { key, v: before.v, item: before.item }));
      }

      if (after && matchesUntyped(after.item, collQuery.query)) {
        digest.accumulator.add(entryHash(digest.mode, { key, v: after.v, item: after.item }));
      }
    }
  }

  protected applyDiff(
    collQuery: CollQuery<TCollection>,
    wireKey: string,
    bucketCount: number,
    buckets: (CollectionDownMessage & { 0: 'diff' })[3],
    cursor: Cursor,
  ): void {
    const serverBuckets = new Map(
      buckets.map(([index, entries]) => [
        index,
        new Map(entries.map((entry) => [simpleHash(entry[0]), entry])),
      ]),
    );
    const pull: unknown[] = [];
    const remove: string[] = [];

    // Items that we have, but the server does not
    for (const entry of this.entries(collQuery)) {
      const serverEntries = serverBuckets.get(bucketIndex(entry.key, bucketCount));

      if (!serverEntries || serverEntries.has(entry.key)) {
        continue;
      }

      const neededElsewhere = Array.from(this.wire.values()).some(
        (other) => other !== collQuery && matchesUntyped(entry.item, other.query),
      );

      if (neededElsewhere) {
        // It does not belong to this query anymore, but maybe still to the other. Let the server decide.
        pull.push(entry.id);
      } else {
        remove.push(entry.key);
      }
    }

    for (const key of remove) {
      // The item might still exist in a newer version that is just not part of this query. So only what we have is known to be outdated.
      this.applyRemove(key, cursor[1], (this.base.get(key)?.v ?? 0) + 1);
    }

    // Items that the server has, but we don't - or in a different state
    for (const serverEntries of serverBuckets.values()) {
      for (const [key, [id, v, hash]] of serverEntries) {
        const local = this.base.get(key);

        if (!local || local.v !== v || (hash !== undefined && contentHash(local.item) !== hash)) {
          pull.push(id);
        }
      }
    }

    if (pull.length > 0) {
      this.send([['pull', wireKey, pull]]);
    } else {
      this.markSynced(collQuery, cursor);
    }
  }

  ///////////////////////////////////////////////////////////////////////////////
  // Mutations
  ///////////////////////////////////////////////////////////////////////////////

  protected mutate(
    type: 'put' | 'update' | 'delete',
    id: GetIdType<TCollection>,
    payload: unknown,
  ): Promise<void> {
    const promise = this.enqueue(type, id, payload).then(() => undefined);
    // Callers are free to ignore the result
    promise.catch(() => undefined);
    return promise;
  }

  /**
   * @param relayed Set for changes of other tabs that go through this one: They say themselves what they are based on.
   * @returns the version of the item after the change, as far as the server has told
   */
  protected enqueue(
    type: 'put' | 'update' | 'delete',
    id: GetIdType<TCollection>,
    payload: unknown,
    relayed?: { baseVersion: number | null; conditional: boolean },
  ): Promise<number | null> {
    const key = simpleHash(id);
    const now = Date.now();
    const { wait, maxWait } = this.writeDebounce;

    const promise = new Promise<number | null>((resolve, reject) => {
      const last = this.outbox.findLast((pending) => pending.key === key);
      const settle = { resolve, reject, isRelayed: relayed !== undefined };

      if (last && !last.tried) {
        // The server has not seen the last change to this item yet, so it simply becomes this one.
        // It keeps its base version and age: What the user has seen dates from then.
        if (type !== 'update') {
          last.type = type;
          last.payload = payload;
        } else if (last.type === 'put') {
          last.payload = applyChangeOps(last.payload, (payload as { ops: ChangeOp[] }).ops);
        } else if (last.type === 'update') {
          last.payload = {
            id,
            ops: mergeChangeOps(
              (last.payload as { ops: ChangeOp[] }).ops,
              (payload as { ops: ChangeOp[] }).ops,
            ),
          };
        }

        last.readyAt = relayed ? now : Math.min(now + wait, last.t + maxWait);
        last.conditional ||= relayed?.conditional;
        last.settle.push(settle);
        this.persistMutation(last);
        return;
      }

      this.outbox.push({
        clientId: this.clientId,
        n: this.nextMutation++,
        t: now,
        type,
        payload,
        baseVersion: relayed ? relayed.baseVersion : (this.base.get(key)?.v ?? null),
        conditional: relayed?.conditional,
        key,
        id,
        sent: false,
        tried: false,
        // The other tab has held it back already
        readyAt: relayed ? now : now + Math.min(wait, maxWait),
        settle: [settle],
      });
    });
    // Callers are free to ignore the result
    promise.catch(() => undefined);

    this.refreshOverlay(key);
    this.localOrder = undefined;
    this.hasPendingChanges.set(true);
    this.persistMutation(this.outbox.findLast((pending) => pending.key === key)!);
    this.changed(key);
    this.flushOutbox();

    return promise;
  }

  /**
   * Send changes now that are held back by `writeDebounce`. Happens on its own when the visibility of the page changes or the page is left.
   * A change that waits for the confirmation of an earlier change to the same item still has to wait for that.
   */
  flushWrites(): void {
    for (const mutation of this.outbox) {
      mutation.readyAt = 0;
    }

    this.flushOutbox();
  }

  protected get writeDebounce(): { wait: number; maxWait: number } {
    const option = this.options.writeDebounce ?? 0;

    if (typeof option === 'object' && 'wait' in option) {
      return {
        wait: calcDuration(option.wait),
        maxWait: option.maxWait === undefined ? Infinity : calcDuration(option.maxWait),
      };
    }

    return { wait: calcDuration(option), maxWait: Infinity };
  }

  /**
   * Send what can be sent. Per item only one change is on its way at a time:
   * The next one waits for the confirmation, so it can say which version it builds on. Changes to different items don't wait for each other.
   */
  protected flushOutbox(): void {
    clearTimeout(this.flushTimer);
    this.flushTimer = undefined;

    if (!this.canSend()) {
      return;
    }

    const messages: CollectionUpMessage[] = [];
    const conditionalAfter = calcDuration(this.options.conditionalAfter ?? { seconds: 10 });
    const now = Date.now();
    const busy = new Set<string>();
    let nextReady = Infinity;
    // Changes that the server might know already go first and keep their number, so it can recognize them
    const candidates = [
      ...this.outbox.filter((mutation) => mutation.tried),
      ...this.outbox.filter((mutation) => !mutation.tried),
    ];

    for (const mutation of candidates) {
      if (busy.has(mutation.key)) {
        continue;
      }

      busy.add(mutation.key);

      if (mutation.sent) {
        continue;
      }

      if (!mutation.tried && mutation.readyAt > now) {
        nextReady = Math.min(nextReady, mutation.readyAt);
        continue;
      }

      if (!mutation.tried && (mutation.clientId !== this.clientId || mutation.n < this.lastSent)) {
        // The server tells resent changes by their number, so numbers have to go up in the order of sending
        this.renumber(mutation);
      }

      if (mutation.clientId === this.clientId) {
        this.lastSent = Math.max(this.lastSent, mutation.n);
      }

      mutation.sent = true;
      mutation.tried = true;
      // The age counts from when the change was made, not from an earlier attempt to send it
      const conditional = mutation.conditional === true || now - mutation.t >= conditionalAfter;

      const message: unknown[] = [
        mutation.type,
        [mutation.clientId, mutation.n],
        mutation.payload,
        mutation.baseVersion,
      ];

      if (conditional) {
        message.push(conditional);
      }

      messages.push(message as CollectionUpMessage);
    }

    if (nextReady < Infinity) {
      this.flushTimer = setTimeout(() => this.flushOutbox(), nextReady - now);
    }

    if (messages.length > 0) {
      this.send(messages);
    }
  }

  protected renumber(mutation: PendingMutation<TCollection>): void {
    if (this.options.persistPending) {
      this.storage?.setMutation(mutation, true);
    }

    mutation.clientId = this.clientId;
    mutation.n = this.nextMutation++;
    this.persistMutation(mutation);
  }

  protected rebuildOverlay(): void {
    this.overlay.clear();
    this.patched.clear();
    this.localOrder = undefined;

    for (const key of new Set(this.outbox.map((mutation) => mutation.key))) {
      this.refreshOverlay(key);
    }
  }

  /** What the pending changes make of an item. Partial updates are applied to the item as the server has last confirmed it. */
  protected refreshOverlay(key: string): void {
    let item: GetParam<TCollection, 'item'> | undefined = this.base.get(key)?.item;
    let isPending = false;
    let isPatched = false;

    for (const mutation of this.outbox) {
      if (mutation.key !== key) {
        continue;
      }

      isPending = true;

      if (mutation.type === 'put') {
        item = mutation.payload as GetParam<TCollection, 'item'>;
      } else if (mutation.type === 'delete') {
        item = undefined;
      } else {
        isPatched = true;

        if (item !== undefined) {
          try {
            item = applyChangeOps(item, (mutation.payload as { ops: ChangeOp[] }).ops);
          } catch {
            // The item has changed in a way that the update does not fit anymore. The server will refuse it.
          }
        }
      }
    }

    if (isPending) {
      this.overlay.set(key, item ?? null);
    } else {
      this.overlay.delete(key);
    }

    if (isPatched) {
      this.patched.add(key);
    } else {
      this.patched.delete(key);
    }
  }

  /** The item as the application sees it: The server's state plus pending local changes. */
  protected view(key: string): GetParam<TCollection, 'item'> | undefined {
    const local = this.overlay.get(key);

    if (local !== undefined) {
      return local ?? undefined;
    }

    return this.base.get(key)?.item;
  }

  /**
   * The item with the given key has changed - or has appeared or disappeared.
   * Updates the results of all queries. That takes one look at the item per query, no matter how many items there are.
   */
  protected changed(key: string): void {
    if (this.patched.has(key)) {
      // The confirmed item might have changed underneath a pending partial update
      this.refreshOverlay(key);
    }

    const item = this.view(key);

    for (const collQuery of Array.from(this.queries.values())) {
      const { members } = collQuery;

      if (!members) {
        // Nobody has asked for the result of this query so far. It will be calculated from scratch then.
        continue;
      }

      const was = members.has(key);
      const is = item !== undefined && matchesUntyped(item, collQuery.query);

      if (is && !was) {
        members.add(key);
      } else if (was && !is) {
        members.delete(key);
      }

      if (was || is) {
        this.touch(collQuery);
      }
    }
  }

  /** From now on, the result of the query is kept up to date with every change. */
  protected track(collQuery: CollQuery<TCollection>): Set<string> {
    if (!collQuery.members) {
      // Whoever looks at a query, wants to see what the storage has for it
      this.ensureLoaded(collQuery);

      const members = (collQuery.members = new Set<string>());

      const add = (key: string) => {
        const item = this.view(key);

        if (item !== undefined && matchesUntyped(item, collQuery.query)) {
          members.add(key);
        }
      };

      for (const key of this.base.keys()) {
        add(key);
      }

      for (const key of this.overlay.keys()) {
        add(key);
      }

      // Now there is something in memory that can be freed again
      if (!collQuery.isActive()) {
        this.scheduleRelease();
      }
    }

    return collQuery.members;
  }

  /** Where an item is listed: Server confirmed items in the order they arrived, then items that only exist locally. */
  protected orderOf(key: string): number {
    const record = this.base.get(key);

    if (record) {
      return record.order;
    }

    if (!this.localOrder) {
      this.localOrder = new Map();

      for (const localKey of this.overlay.keys()) {
        this.localOrder.set(localKey, this.localOrder.size);
      }
    }

    return LOCAL_ORDER + (this.localOrder.get(key) ?? 0);
  }

  ///////////////////////////////////////////////////////////////////////////////
  // Memory
  ///////////////////////////////////////////////////////////////////////////////

  protected scheduleRelease(): void {
    clearTimeout(this.releaseTimer);
    this.releaseTimer = undefined;

    if (this.disposed || !Number.isFinite(this.memoryRetention)) {
      return;
    }

    let next = Number.POSITIVE_INFINITY;

    for (const collQuery of this.queries.values()) {
      if (!collQuery.isActive() && (collQuery.status !== 'pending' || collQuery.members)) {
        next = Math.min(next, collQuery.idleSince + this.memoryRetention);
      }
    }

    if (Number.isFinite(next)) {
      const timer = setTimeout(() => this.release(), Math.max(0, next - Date.now()));
      this.releaseTimer = timer;

      // Don't keep a process alive just for this
      const handle: unknown = timer;
      if (typeof handle === 'object' && handle !== null && 'unref' in handle) {
        (handle as { unref: () => void }).unref();
      }
    }
  }

  /**
   * Forget the items of queries that have not been used for a while - as far as no other query needs them.
   * With a storage, the items stay there and the query keeps its position: When it is used again, it reads its items from the storage and has them revalidated by the server.
   * Without a storage, the query starts over.
   */
  protected release(): void {
    const now = Date.now();
    let released = false;

    for (const collQuery of this.queries.values()) {
      if (
        collQuery.isActive() ||
        collQuery.loading ||
        collQuery.idleSince + this.memoryRetention > now ||
        (collQuery.status === 'pending' && !collQuery.members)
      ) {
        continue;
      }

      if (this.storage) {
        collQuery.loaded = false;
      } else {
        collQuery.cursor = null;
      }

      collQuery.status = 'pending';
      collQuery.error = undefined;
      collQuery.verified = false;
      collQuery.members = undefined;
      collQuery.invalidate();
      released = true;
    }

    if (released) {
      // Queries that still have something to show - or are about to
      const retained = Array.from(this.queries.values())
        .filter(
          (collQuery) =>
            collQuery.isActive() || collQuery.status !== 'pending' || collQuery.loading,
        )
        .map((collQuery) => this.track(collQuery));

      for (const key of Array.from(this.base.keys())) {
        if (!this.overlay.has(key) && !retained.some((members) => members.has(key))) {
          // Nothing is written: The stored copy stays as it is
          this.base.delete(key);
          this.digestRevision++;
        }
      }

      this.persistMeta();
    }

    this.scheduleRelease();
  }

  ///////////////////////////////////////////////////////////////////////////////
  // Persistence
  ///////////////////////////////////////////////////////////////////////////////

  /**
   * Makes sure that the storage has been asked for the items of a query.
   * @returns whether that is done. If not, it is on its way.
   */
  protected ensureLoaded(collQuery: CollQuery<TCollection>): boolean {
    if (collQuery.loaded || !this.storage) {
      return true;
    }

    if (this.tabs && !this.tabs.isLeader) {
      // The tab in charge has it in memory, which is much faster than reading the storage ourselves
      return true;
    }

    if (!this.loaded || collQuery.loading) {
      return false;
    }

    collQuery.loading = true;

    const finish = () => {
      collQuery.loading = false;

      if (this.disposed) {
        return;
      }

      collQuery.loaded = true;
      collQuery.idleSince = Date.now();

      if (collQuery.cursor !== null) {
        // What the storage has, was complete at the position of the cursor. Whether it still is, has to be checked.
        collQuery.needsVerify = true;

        if (collQuery.status === 'pending') {
          collQuery.status = 'local';
        }
      }

      const { enableAfterLoad } = collQuery;
      collQuery.enableAfterLoad = undefined;

      if (enableAfterLoad && collQuery.isActive()) {
        this.enable(collQuery, enableAfterLoad.verify, true);
      }

      this.touch(collQuery);
      this.scheduleRelease();
    };

    let result;

    try {
      result = this.loadFromStorage([collQuery]);
    } catch (error) {
      console.error(`[${this.options.collection.domain}] Failed to read from storage:`, error);
    }

    if (isPromise(result)) {
      void result
        .catch((error) => {
          console.error(`[${this.options.collection.domain}] Failed to read from storage:`, error);
        })
        .then(finish);
      return false;
    }

    finish();
    return true;
  }

  /** The keys to look up, if the items of a query can only be the ones with certain ids. */
  protected idKeys(collQuery: CollQuery<TCollection>): string[] | undefined {
    const condition: unknown = (collQuery.query as Record<string, unknown>)[
      this.options.collection.id as string
    ];

    if (condition === undefined || condition === null) {
      return undefined;
    }

    if (typeof condition !== 'object' || condition instanceof Date) {
      return [simpleHash(condition)];
    }

    if (Array.isArray(condition)) {
      return undefined;
    }

    const operators = condition as { $eq?: unknown; $in?: unknown };

    if (operators.$eq !== undefined && operators.$eq !== null) {
      return [simpleHash(operators.$eq)];
    }

    if (Array.isArray(operators.$in)) {
      return operators.$in.map((id) => simpleHash(id));
    }

    return undefined;
  }

  /**
   * Read the items of the given queries from the storage into memory - in the cheapest way that is possible:
   * 1. by key, if the keys are known: from the list that is kept for queries whose items were dropped from memory, or from a filter on the id
   * 2. not at all, if everything that is in the storage is in memory already
   * 3. by walking through all stored items otherwise
   */
  protected loadFromStorage(queries: CollQuery<TCollection>[]): void | Promise<void> {
    const { storage } = this;

    if (
      !storage ||
      queries.length === 0 ||
      // Versions in the storage would mean nothing to us
      (this.storageEpoch !== undefined &&
        this.epoch !== undefined &&
        this.storageEpoch !== this.epoch)
    ) {
      return;
    }

    const add = (key: string, stored: StoredItem) => {
      if (this.base.has(key)) {
        return;
      }

      const item = stored.item as GetParam<TCollection, 'item'>;

      for (const collQuery of this.queries.values()) {
        if (
          collQuery.verified &&
          collQuery.loaded &&
          collQuery.cursor &&
          stored.v <= collQuery.cursor[1] &&
          matchesUntyped(item, collQuery.query)
        ) {
          // A query that is up to date would have the item, if it still existed in that version
          storage.setItem(key, undefined);
          return;
        }
      }

      this.base.set(key, { item, v: stored.v, order: this.nextOrder++, stored: true });
      this.digestRevision++;
      this.relay?.onItemChange(
        item[this.options.collection.id],
        undefined,
        { item, v: stored.v },
        stored.v,
      );
      this.changed(key);

      // Queries that are connected to the server don't expect items to appear out of nowhere
      for (const collQuery of this.wire.values()) {
        if (!queries.includes(collQuery) && matchesUntyped(item, collQuery.query)) {
          suspects.add(collQuery);
        }
      }
    };

    const suspects = new Set<CollQuery<TCollection>>();

    const confirm = () => {
      for (const collQuery of suspects) {
        if (collQuery.isSyncing) {
          collQuery.verifyAgain = true;
        } else if (collQuery.wireKey && collQuery.isActive()) {
          this.enable(collQuery, 'cached');
        }
      }
    };

    const keys = new Set<string>();
    const byKey: CollQuery<TCollection>[] = [];
    const byScan: CollQuery<TCollection>[] = [];

    for (const collQuery of queries) {
      const known = this.idKeys(collQuery);

      if (known) {
        byKey.push(collQuery);

        for (const key of known) {
          if (!this.base.has(key)) {
            keys.add(key);
          }
        }
      } else {
        byScan.push(collQuery);
      }
    }

    const matchesOneOf = (item: unknown, candidates: CollQuery<TCollection>[]) =>
      candidates.some((collQuery) => matchesUntyped(item, collQuery.query));

    const scan = (): void | Promise<void> => {
      if (byScan.length === 0) {
        return;
      }

      return then(storage.countItems(), (count) => {
        let inMemory = 0;

        for (const record of this.base.values()) {
          if (record.stored) {
            inMemory++;
          }
        }

        if (count <= inMemory) {
          // There is nothing in the storage that we don't have
          return;
        }

        const known = Array.from(this.queries.values());

        return storage.scanItems((key, parse) => {
          if (this.base.has(key)) {
            return;
          }

          const stored = parse();

          if (!stored) {
            return;
          }

          if (matchesOneOf(stored.item, byScan)) {
            add(key, stored);
          } else if (!matchesOneOf(stored.item, known)) {
            // No query asks for it anymore, so nothing would ever keep it up to date
            storage.setItem(key, undefined);
          }
        });
      });
    };

    // Each item that is read would otherwise notify the subscribers of its queries, which recalculate their whole result.
    this.inFlight++;
    let result: void | Promise<void>;

    try {
      result = then(
        then(
          storage.readItems(Array.from(keys), (key, stored) => {
            if (matchesOneOf(stored.item, byKey)) {
              add(key, stored);
            }
          }),
          scan,
        ),
        confirm,
      );
    } catch (error) {
      this.endBatch();
      throw error;
    }

    if (isPromise(result)) {
      return result.finally(() => this.endBatch());
    }

    this.endBatch();
    return result;
  }

  /**
   * Remove items from the storage that no query asks for anymore - e.g. because the queries they belonged to have not been used for longer than `retention`.
   * Runs by itself from time to time (`storageCleanup`). Only the client that writes to the storage does anything.
   */
  cleanStorage(): Promise<void> {
    const { storage } = this;

    if (!storage?.writable || !this.loaded || this.disposed) {
      return Promise.resolve();
    }

    const known = Array.from(this.queries.values()).filter(
      (collQuery) => collQuery.cursor !== null || collQuery.isActive() || collQuery.members,
    );

    return Promise.resolve(
      storage.scanItems((key, parse) => {
        if (this.base.has(key)) {
          return;
        }

        const stored = parse();

        if (stored && !known.some((collQuery) => matchesUntyped(stored.item, collQuery.query))) {
          storage.setItem(key, undefined);
        }
      }),
    ).catch((error) => {
      console.error(`[${this.options.collection.domain}] Failed to clean up the storage:`, error);
    });
  }

  protected persistMutation(mutation: PendingMutation<TCollection>): void {
    if (!this.options.persistPending) {
      return;
    }

    const { clientId, n, t, type, payload, baseVersion } = mutation;
    this.storage?.setMutation({ clientId, n, t, type, payload, baseVersion });
  }

  protected persistMeta(): void {
    this.storage?.setMeta((): StoredMeta => {
      return {
        epoch: this.epoch,
        queries: Array.from(this.queries.values())
          .filter((collQuery) => collQuery.cursor !== null)
          .map((collQuery) => ({
            query: collQuery.query,
            cursor: collQuery.cursor,
            lastActive: collQuery.isActive() ? Date.now() : collQuery.lastActive,
          })),
      };
    });
  }

  /**
   * This client is now the one that writes to the storage.
   * If another client was in charge before, the storage holds its state. For each item, whoever has seen later changes is right.
   */
  protected takeOver(): void {
    const { storage } = this;

    if (!storage) {
      return;
    }

    if (!this.loaded) {
      // The initial load is still running and will see that we are in charge
      storage.writable = true;
      this.isPersisting.set(true);
      return;
    }

    const merge = (state: StoredState): void | Promise<void> => {
      if (this.disposed) {
        return;
      }

      storage.writable = true;
      this.isPersisting.set(true);

      const sameEpoch =
        state.meta?.epoch === undefined ||
        this.epoch === undefined ||
        state.meta.epoch === this.epoch;
      const storedQueries = sameEpoch ? (state.meta?.queries ?? []) : [];

      // A query that is complete up to some position knows about everything it matches up to that position: what exists, and what does not.
      type Knowledge = { query: GetParam<TCollection, 'query'>; seq: number }[];

      const theirs: Knowledge = storedQueries
        .filter((stored) => stored.cursor)
        .map((stored) => ({
          query: stored.query as GetParam<TCollection, 'query'>,
          seq: stored.cursor![1],
        }));

      const inMemory = Array.from(this.queries.values()).filter((collQuery) => collQuery.loaded);

      const ours: Knowledge = inMemory
        .filter((collQuery) => collQuery.cursor !== null && collQuery.verified)
        .map((collQuery) => ({ query: collQuery.query, seq: collQuery.cursor![1] }));

      const knownUpTo = (knowledge: Knowledge, item: unknown) =>
        Math.max(
          -1,
          ...knowledge.filter(({ query }) => matchesUntyped(item, query)).map(({ seq }) => seq),
        );

      const theirItems = new Map<string, StoredItem>();

      const prepare = sameEpoch
        ? storage.readItems(Array.from(this.base.keys()), (key, stored) => {
            theirItems.set(key, stored);
          })
        : // Versions in the storage mean nothing to us. It is replaced with what we have.
          storage.clearItems(() => false);

      return then(prepare, () => {
        this.storageEpoch = this.epoch ?? state.meta?.epoch;

        for (const [key, record] of Array.from(this.base)) {
          const stored = theirItems.get(key);

          if (stored && stored.v > record.v) {
            // The storage has a later state
            this.base.set(key, {
              ...record,
              item: stored.item as GetParam<TCollection, 'item'>,
              v: stored.v,
              stored: true,
            });
            this.digestRevision++;
            this.changed(key);
          } else if (
            !stored &&
            sameEpoch &&
            knownUpTo(theirs, record.item) > knownUpTo(ours, record.item)
          ) {
            // The storage would have it, if it still existed
            this.base.delete(key);
            this.digestRevision++;
            this.changed(key);
          } else {
            record.stored = true;
            storage.setItem(key, { item: record.item, v: record.v });
          }
        }

        // Pending changes of the previous client must not get lost. Ours are already there.
        state.mutations = state.mutations.filter(
          (stored) =>
            !this.outbox.some(
              (mutation) => mutation.clientId === stored.clientId && mutation.n === stored.n,
            ),
        );

        if (!sameEpoch) {
          state.meta = null;
        }

        this.load(state, true);

        for (const mutation of this.outbox) {
          this.persistMutation(mutation);
        }

        // What the storage has in addition for the queries that we show. They have to be confirmed by the server.
        for (const collQuery of inMemory) {
          // Keeps them from being dropped from memory in the meantime
          collQuery.loading = true;
        }

        const sizeBefore = this.base.size;

        return then(this.loadFromStorage(inMemory), () => {
          for (const collQuery of inMemory) {
            collQuery.loading = false;

            // After that, a query is complete up to the later of both positions
            const stored = storedQueries.find(
              (candidate) => simpleHash(candidate.query) === collQuery.key,
            );

            if (collQuery.cursor && stored?.cursor && stored.cursor[1] > collQuery.cursor[1]) {
              collQuery.cursor = stored.cursor;
            }

            if (this.base.size !== sizeBefore) {
              collQuery.needsVerify = true;

              if (collQuery.wireKey) {
                this.enable(collQuery, 'cached');
              }
            }
          }

          this.persistMeta();
          this.flushOutbox();
          this.scheduleRelease();
        });
      });
    };

    const report = (error: unknown) => {
      console.error(`[${this.options.collection.domain}] Failed to take over storage:`, error);
    };

    try {
      const result = then(storage.load(), merge);

      if (isPromise(result)) {
        result.catch(report);
      }
    } catch (error) {
      report(error);
    }
  }

  /** Called with what the storage knows when the client starts: Sync positions and pending changes. Items are read when queries ask for them. */
  protected load(state: StoredState, isTakeOver = false): void {
    const { collection } = this.options;
    const threshold = Date.now() - calcDuration(this.options.retention ?? { days: 7 });

    if (!isTakeOver) {
      this.storageEpoch = state.meta?.epoch;
      this.epoch ??= state.meta?.epoch;
    }

    for (const stored of state.meta?.queries ?? []) {
      if (stored.lastActive < threshold) {
        continue;
      }

      const collQuery = this.getQuery(stored.query as GetParam<TCollection, 'query'>);

      // Queries might have been used already, while the storage was still loading
      if (collQuery.cursor === null && this.storageEpoch === this.epoch) {
        collQuery.cursor = stored.cursor;
        collQuery.lastActive = stored.lastActive;
      }
    }

    // Mutations of earlier sessions come first.
    // Unless another client is in charge of the storage: Then they are its business.
    let mutations = this.storage?.writable === false ? [] : state.mutations;

    if (!this.options.persistPending && mutations.length > 0) {
      // Left over from a time when pending changes were persisted. They are not wanted anymore.
      for (const mutation of mutations) {
        this.storage?.setMutation(mutation, true);
      }

      mutations = [];
    }

    // Changes that were made while the storage was being read, might have made it there already
    mutations = mutations.filter(
      (stored) =>
        !this.outbox.some(
          (mutation) => mutation.clientId === stored.clientId && mutation.n === stored.n,
        ),
    );

    const restored = mutations.map((mutation): PendingMutation<TCollection> => {
      const id = (
        mutation.type === 'put'
          ? (mutation.payload as GetParam<TCollection, 'item'>)[collection.id]
          : mutation.type === 'update'
            ? (mutation.payload as { id: unknown }).id
            : mutation.payload
      ) as GetIdType<TCollection>;

      return {
        ...mutation,
        id,
        key: simpleHash(id),
        sent: false,
        // An earlier session might have sent it
        tried: true,
        readyAt: 0,
        settle: [],
      };
    });

    // Except for what came after the first change to an item: That has been waiting for its confirmation.
    const seen = new Set<string>();

    for (const mutation of restored) {
      if (seen.has(mutation.key)) {
        mutation.tried = false;
      }

      seen.add(mutation.key);
    }

    this.outbox = [...restored, ...this.outbox];
    this.hasPendingChanges.set(this.outbox.length > 0);
    this.rebuildOverlay();

    for (const mutation of restored) {
      this.changed(mutation.key);
    }

    if (isTakeOver) {
      return;
    }

    this.loaded = true;
    const now = Date.now();

    for (const collQuery of this.queries.values()) {
      if (!collQuery.isActive()) {
        collQuery.idleSince = now;
      }

      if (collQuery.isActive() || collQuery.members) {
        // Somebody has been waiting for this query
        this.ensureLoaded(collQuery);
      }
    }

    if (this.options.connection.isConnected) {
      this.online(true);
    }

    for (const collQuery of this.queries.values()) {
      collQuery.invalidate();
    }

    this.scheduleRelease();
  }
}

/**
 * Asks the user for confirmation before they leave or reload the page, while there are changes that the server has not confirmed yet.
 * Unless `persistPending` is set, those changes would be lost.
 * @returns a function that removes the guard
 */
export function guardPendingChanges(
  ...clients: { hasPendingChanges: Store<boolean> }[]
): () => void {
  const target = globalThis as {
    addEventListener?: (type: string, listener: (event: Event) => void) => void;
    removeEventListener?: (type: string, listener: (event: Event) => void) => void;
  };

  const onBeforeUnload = (event: Event) => {
    event.preventDefault();
    // Some browsers only show the dialog if this is set
    (event as Event & { returnValue: unknown }).returnValue = true;
  };

  let registered = false;

  const update = () => {
    const pending = clients.some((client) => client.hasPendingChanges.get());

    if (pending !== registered) {
      registered = pending;

      // Only registered while needed: The listener alone keeps browsers from caching the page for fast back navigation
      if (pending) {
        target.addEventListener?.('beforeunload', onBeforeUnload);
      } else {
        target.removeEventListener?.('beforeunload', onBeforeUnload);
      }
    }
  };

  const cancels = clients.map((client) => client.hasPendingChanges.subscribe(update));

  return () => {
    for (const cancel of cancels) {
      cancel();
    }

    if (registered) {
      registered = false;
      target.removeEventListener?.('beforeunload', onBeforeUnload);
    }
  };
}

/** Don't keep a process alive just for a timer */
function unrefTimer(timer: unknown): void {
  if (typeof timer === 'object' && timer !== null && 'unref' in timer) {
    (timer as { unref: () => void }).unref();
  }
}

export function createClientCollection<TCollection extends Collection>(
  options: ClientCollectionOptions<TCollection>,
): ClientCollection<TCollection> {
  return new ClientCollection<TCollection>(options);
}

export type { DigestMode };
