import type { Backplane } from '@collection/backplane';
import { Changelog, estimateSize, type Change, type LogEntry } from '@collection/changelog';
import {
  applyChangeOps,
  diffDeep,
  isChangeOps,
  type ChangeOp,
  toChangeOps,
  type ChangesInput,
} from '@collection/changes';
import { decodeMessages, encodeMessages, messageToJson } from '@collection/codec';
import type { Collection, Projection } from '@collection/collection';
import type { ServerConnection } from '@collection/connection';
import {
  calcBuckets,
  contentHash,
  DigestAccumulator,
  entryHash,
  MAX_BUCKETS,
  type DigestEntry,
} from '@collection/digest';
import { andFilters, matchesUntyped, validateFilter, type FilterInput } from '@collection/filter';
import { isValidId } from '@collection/id';
import type {
  CollectionDownMessage,
  CollectionUpMessage,
  Cursor,
  Digest,
  DigestMode,
  MutationId,
  RejectReason,
} from '@collection/protocol';
import { randomId } from '@collection/randomId';
import { formatIssues, type StandardSchemaIssue } from '@collection/standardSchema';
import {
  isConflict,
  isUnchanged,
  stripUndefined,
  type CollectionStore,
  type StoreChange,
  type StoreConflict,
  type StoreRecord,
  type StoreWrite,
  type StoreWriteResult,
} from '@collection/store';
import type { GetIdType, GetParam, GetParamIntersection } from '@collection/types';
import type { DisposableCancel } from '@core/commonTypes';
import disposable from '@lib/disposable';
import { deepEqual } from '@lib/equals';
import { simpleHash } from '@lib/hash';
import { isPlainObject } from '@lib/helpers';
import isPromise from '@lib/isPromise';
import { queue, type Queue } from '@lib/queue';

export type WritePolicy =
  /** The last write that reaches the server wins. */
  | 'lastWriteWins'
  /** Writes are rejected if the item has changed since the client has last seen it. */
  | 'rejectStale';

export interface ServerCollectionOptions<TCollection extends Collection> {
  collection: TCollection;
  store: CollectionStore<TCollection>;
  /** How many messages are sent at once during the initial sync of a query.
   * @default 1000
   */
  chunkSize?: number;
  /** Size (estimated, in bytes of JSON) at which a chunk of the initial sync is sent, even if it has fewer than `chunkSize` items.
   * Small chunks keep the memory down while a large sync is compressed and sent: The next chunk is only prepared when the transport is ready for it.
   * @default 32_000
   */
  chunkBytes?: number;
  /** How many of the latest changes are kept in memory. Clients that reconnect within that range are caught up from the log, without accessing the store.
   * @default 1000
   */
  changelogSize?: number;
  /** How much memory the changelog may take at most - estimated from the size of the items. Older changes are dropped first.
   * @default 10_000_000 (10 MB)
   */
  changelogMaxBytes?: number;
  /** What the revalidation covers: Only ids and versions - or also the content, which detects changes that bypassed the store's versioning.
   * @default 'version'
   */
  verify?: DigestMode;
  /** @default 'lastWriteWins' */
  writePolicy?: WritePolicy;
  /** Connects multiple nodes that serve the same store. */
  backplane?: Backplane;
  /** How often (ms) clients are told that they are up to date, even though there were no relevant changes for them. 0 to disable.
   * @default 10_000
   */
  watermarkInterval?: number;
  /** Protection against clients that misbehave. */
  limits?: ServerLimits;
  /** Send only what has changed of an item to clients that have its previous version - when that is smaller than the whole item.
   * @default true
   */
  partialUpdates?: boolean;
  /** How long (ms) to wait for changes that seem to be missing, before clients are told to revalidate.
   * @default 5000
   */
  gapTimeout?: number;
  /** Called for errors that are not passed on to a caller: the start failed, a message or query could not be processed, ...
   * @default logs to console.error
   */
  onError?: (error: unknown, context: string) => void;
  /** Views of the collection that are served along with it - see `createProjection`. They share the store, the changelog and the write path. */
  projections?: readonly Projection<TCollection, any, any, any>[];
  /**
   * Batch the server's own writes (`put`, `putMany`, `delete`, `deleteMany`): writes that arrive while another one is being written
   * are written together afterwards - with `writeMany`, in one transaction. A write that arrives while nothing is written starts at once,
   * so batching adds no delay. `{ wait }` holds the first write of a batch back for that many ms to collect more.
   * If a batch fails, all writes of it fail.
   * @default true
   */
  batchWrites?: boolean | { wait: number };
}

export interface ServerLimits {
  /** Queries a connection can be subscribed to at the same time. More are refused.
   * @default 100
   */
  maxSubscriptions?: number;
  /** Conditions (fields and operators) a filter may consist of. Larger filters are refused.
   * @default 100
   */
  maxFilterConditions?: number;
  /** Values that `$in` and `$nin` may list.
   * @default 1000
   */
  maxFilterValues?: number;
  /** Changes a connection may send per second. More are rejected.
   * @default 100
   */
  maxMutationsPerSecond?: number;
  /** Items that a client may ask for at once while revalidating.
   * @default 10_000
   */
  maxPullIds?: number;
  /** Items a single query may return. Queries with more results fail.
   * @default Infinity
   */
  maxQueryItems?: number;
  /** Requests other than changes - queries, revalidation, asking for items - a connection may send per second. A connection that sends more is closed.
   * @default 1000
   */
  maxRequestsPerSecond?: number;
  /** Messages of a connection that may wait to be processed. A connection that sends faster than the server can work is closed at that point.
   * @default 10_000
   */
  maxQueuedMessages?: number;
  /** Queries of a connection whose initial sync runs at the same time. Further ones wait for their turn.
   * @default 4
   */
  maxConcurrentSyncs?: number;
  /** Clients - e.g. tabs that share the connection, or earlier sessions with changes that are still to be sent - a connection may send changes for.
   * @default 100
   */
  maxClients?: number;
}

const DEFAULT_LIMITS: Required<ServerLimits> = {
  maxSubscriptions: 100,
  maxFilterConditions: 100,
  maxFilterValues: 1000,
  maxMutationsPerSecond: 100,
  maxPullIds: 10_000,
  maxQueryItems: Infinity,
  maxRequestsPerSecond: 1000,
  maxQueuedMessages: 10_000,
  maxConcurrentSyncs: 4,
  maxClients: 100,
};

/** Longer client ids are nothing that our client would send */
const MAX_CLIENT_ID_LENGTH = 128;

/** Counts what makes a filter expensive: its conditions and the longest list of values. */
function measureFilter(filter: unknown): { conditions: number; values: number } {
  let conditions = 0;
  let values = 0;

  const visit = (value: unknown, key?: string) => {
    if (Array.isArray(value)) {
      if (key === '$in' || key === '$nin') {
        values = Math.max(values, value.length);
      } else {
        for (const entry of value) {
          visit(entry);
        }
      }
    } else if (typeof value === 'object' && value !== null && !(value instanceof Date)) {
      for (const [entryKey, entry] of Object.entries(value)) {
        conditions++;
        visit(entry, entryKey);
      }
    }
  };

  visit(filter);
  return { conditions, values };
}

const isMutationId = (value: unknown): boolean =>
  Array.isArray(value) &&
  value.length === 2 &&
  typeof value[0] === 'string' &&
  value[0].length <= MAX_CLIENT_ID_LENGTH &&
  Number.isSafeInteger(value[1]);

const isVersion = (value: unknown): boolean => value === null || Number.isSafeInteger(value);

/** Whether something that a client has sent is a message at all. Its content is checked where it is used. */
function isValidMessage(message: unknown): message is CollectionUpMessage {
  if (!Array.isArray(message)) {
    return false;
  }

  const [op, a, b, c, d] = message as unknown[];

  switch (op) {
    case 'enable':
      return (
        typeof a === 'string' &&
        a.length <= 10_000 &&
        (c === null ||
          (Array.isArray(c) && typeof c[0] === 'string' && Number.isSafeInteger(c[1]))) &&
        (d === undefined || typeof d === 'boolean' || d === 'cached')
      );

    case 'disable':
      return typeof a === 'string';

    case 'reconcile':
      return typeof a === 'string' && Array.isArray(b) && b.every((x) => typeof x === 'string');

    case 'pull':
      return typeof a === 'string' && Array.isArray(b) && b.every((id) => isValidId(id));

    case 'fetch':
      return Array.isArray(a) && a.every((id) => isValidId(id));

    case 'put':
      return (
        isMutationId(a) && isVersion(c) && (d === undefined || d === null || typeof d === 'boolean')
      );

    case 'delete':
      return (
        isMutationId(a) &&
        isValidId(b) &&
        isVersion(c) &&
        (d === undefined || d === null || typeof d === 'boolean')
      );

    case 'update':
      return (
        isMutationId(a) &&
        typeof b === 'object' &&
        b !== null &&
        isValidId((b as { id?: unknown }).id) &&
        isChangeOps((b as { ops?: unknown }).ops) &&
        isVersion(c) &&
        (d === undefined || d === null || typeof d === 'boolean')
      );

    default:
      return false;
  }
}

interface QueryState<TCollection extends Collection> {
  /** The key the client has chosen for this subscription */
  key: string;
  /** The query as the client has asked for it */
  raw: GetParam<TCollection, 'query'>;
  /** The query after read authorization has been applied */
  query: GetParam<TCollection, 'query'>;
  /** Identifies the effective query. Equal queries of different connections share match results. */
  hash: string;
  ac: AbortController;
  synced: boolean;
}

interface ConnectionState<TCollection extends Collection> {
  id: number;
  connection: ServerConnection<GetParam<TCollection, 'user'>>;
  /** For projections with a `project` function: what the user gets to see of stored items */
  projected?: WeakMap<object, unknown>;
  queries: Map<string, QueryState<TCollection>>;
  q: Queue;
  /** Up to which change the connection has been told that it is up to date */
  sentSeq: number;
  /** For the rate limit: The second that is currently counted, and the changes within it */
  mutationWindow: number;
  mutationCount: number;
  /** Changes that have been received, but not answered yet */
  openMutations: number;
  /** The same for everything else a client can ask for */
  requestWindow: number;
  requestCount: number;
  /** Clients that have sent changes through this connection */
  clients: Set<string>;
  /** Initial syncs that are running, and those that wait for their turn */
  syncs: number;
  syncWaiters: (() => void)[];
  /** Changes that are about to be sent. Changes that happen at the same time - like those of a batch - go out in one message. */
  outgoing: CollectionDownMessage[];
}

/** All connections that are subscribed to the same effective query. */
interface Subscription<TCollection extends Collection> {
  query: GetParam<TCollection, 'query'>;
  /** For projections: The query as the client has asked for it - it also has to match what the client gets to see */
  raw: GetParam<TCollection, 'query'>;
  /** For projections with a `project` function: Each connection has its own subscriptions */
  state?: ConnectionState<TCollection>;
  connections: Map<ServerConnection<GetParam<TCollection, 'user'>>, number>;
  /**
   * Fingerprint of all items that match the query, kept up to date with every change that passes through this server.
   * Saves reading all ids and versions from the store whenever a client has to compare its state.
   */
  digest?: DigestAccumulator;
}

interface BackplaneMessage<TCollection extends Collection> {
  node: string;
  change: StoreChange<TCollection>;
}

type KeyedEntry<TCollection extends Collection> = DigestEntry & { id: GetIdType<TCollection> };

const MAX_TRACKED_CLIENTS = 10_000;

/** How often a write is done again, because somebody else has written the item in the meantime */
const MAX_WRITE_ATTEMPTS = 5;

const NOT_FOUND = 'The item does not exist';

/** What all servers of a collection and its projections share */
interface ServerCore<TCollection extends Collection> {
  isReady: boolean;
  epoch: string;
  log: Changelog<GetParam<TCollection, 'item'>>;
  /** Changes of clients that wait to be written - of the collection and its projections */
  jobs: MutationJob[];
  /** Whether somebody is on their way to write them */
  draining: boolean;
}

type MutationMessage = CollectionUpMessage & { 0: 'put' | 'update' | 'delete' };

interface MutationJob {
  /** The server of the collection or projection that the change was sent to */
  server: ServerCollection<any>;
  connection: ServerConnection<any>;
  state: ConnectionState<any>;
  message: MutationMessage;
  done: () => void;
}

/** A change of a client on its way to the store */
interface MutationDraft {
  op: MutationMessage[0];
  id: unknown;
  payload: unknown;
  /** For `put`: the item as the schema has returned it */
  value?: unknown;
  baseVersion: number | null;
  /** Whether the change only applies to the version that the client knows */
  checked: boolean;
  ack: (v: number | null) => void;
  reject: (reason: RejectReason, text?: string) => void;
}

/** How many changes of clients are written at once at most */
const MAX_MUTATION_BATCH = 1000;

let nextConnectionId = 0;

/** Thrown when the server writes an item that does not fit the schema of the collection. */
export class CollectionValidationError extends Error {
  constructor(
    public readonly domain: string,
    public readonly issues: readonly StandardSchemaIssue[],
  ) {
    super(`[${domain}] Invalid item: ${formatIssues(issues)}`);
  }
}

export class ServerCollection<TCollection extends Collection> {
  readonly nodeId: string = randomId();
  /** Resolves when the store has been contacted and the server can process messages. */
  readonly ready: Promise<void>;

  protected isDisposed = false;
  protected core: ServerCore<TCollection>;
  /** The server of the base collection - for projections */
  protected root?: ServerCollection<any>;
  protected projection?: Projection;
  /** Servers of the projections */
  protected views: ServerCollection<any>[] = [];
  /** For projections without a `project` function: what clients get to see of stored items */
  protected projected: WeakMap<object, unknown> = new WeakMap();
  protected connections: Map<
    ServerConnection<GetParam<TCollection, 'user'>>,
    ConnectionState<TCollection>
  > = new Map();
  protected writeQueue: Queue = queue();
  /** Server writes that wait for the current write to finish, to be written together */
  protected openBatch?: {
    writes: StoreWrite<TCollection>[];
    callers: {
      start: number;
      count: number;
      resolve: (results: StoreWriteResult<TCollection>[]) => void;
      reject: (error: unknown) => void;
    }[];
  };
  /** Last processed mutation per client. Makes resent mutations idempotent. */
  protected mutations: Map<string, number> = new Map();
  protected cancelBackplane?: () => void;
  protected cancelWatch?: () => void;
  protected limits: Required<ServerLimits>;
  /** Index for forwarding changes: effective query -> connections */
  protected subscriptions: Map<string, Subscription<TCollection>> = new Map();
  protected watermarkTimer?: ReturnType<typeof setTimeout>;
  protected gapTimer?: ReturnType<typeof setTimeout>;
  protected waiting: { seq: number; callback: () => void }[] = [];
  protected flushScheduled = false;
  protected loadedState: { isLoaded: boolean; promise: Promise<void>; resolve: () => void } =
    (() => {
      let resolve!: () => void;
      const promise = new Promise<void>((r) => (resolve = r));
      return { isLoaded: false, promise, resolve };
    })();

  /** @param internal - only used to create the servers of projections */
  constructor(
    public readonly options: ServerCollectionOptions<TCollection>,
    internal?: { root: ServerCollection<any>; projection: Projection },
  ) {
    this.limits = { ...DEFAULT_LIMITS, ...options.limits };

    if (internal) {
      const { root, projection } = internal;
      this.root = root;
      this.projection = projection;
      this.core = root.core;
      this.ready = root.ready;
      this.writeQueue = root.writeQueue;
      this.mutations = root.mutations;
      this.loadedState = root.loadedState;
      return;
    }

    const createLog = (seq?: number) =>
      new Changelog<GetParam<TCollection, 'item'>>(options.changelogSize ?? 1000, seq, {
        maxBytes: options.changelogMaxBytes ?? 10_000_000,
      });
    this.core = { isReady: false, epoch: '', log: createLog(), jobs: [], draining: false };

    const init = (state: { epoch: string; seq: number }) => {
      this.epoch = state.epoch;
      this.log = createLog(state.seq);
      this.isReady = true;

      if (state.seq > 0) {
        this.markLoaded();
      }

      this.cancelWatch = options.store.watch?.((event) => {
        if (event === 'reset') {
          void this.reset();
        } else {
          this.applyChange(event);
        }
      });

      this.cancelBackplane = options.backplane?.subscribe(options.collection.domain, (message) => {
        const { node, change } = message as BackplaneMessage<TCollection>;

        if (node !== this.nodeId) {
          this.applyChange(change);
        }
      });
    };

    const state = options.store.getState();

    if (isPromise(state)) {
      this.ready = state.then(init);
      this.ready.catch((error) => {
        this.reportError(error, 'Failed to start');
      });
    } else {
      init(state);
      this.ready = Promise.resolve();
    }

    for (const projection of options.projections ?? []) {
      if (projection.base !== options.collection) {
        throw new Error(
          `Projection ${projection.domain} is not a projection of ${options.collection.domain}`,
        );
      }

      this.views.push(
        new ServerCollection(
          {
            ...options,
            collection: projection,
            projections: undefined,
          } as ServerCollectionOptions<any>,
          { root: this, projection },
        ),
      );
    }
  }

  protected get isReady(): boolean {
    return this.core.isReady;
  }

  protected set isReady(value: boolean) {
    this.core.isReady = value;
  }

  protected get epoch(): string {
    return this.core.epoch;
  }

  protected set epoch(value: string) {
    this.core.epoch = value;
  }

  protected get log(): Changelog<GetParam<TCollection, 'item'>> {
    return this.core.log;
  }

  protected set log(value: Changelog<GetParam<TCollection, 'item'>>) {
    this.core.log = value;
  }

  get store(): CollectionStore<TCollection> {
    return this.options.store;
  }

  /** Whether the collection has ever had an item written to it - in this or an earlier run. False for a fresh, empty store. */
  get isLoaded(): boolean {
    return this.loadedState.isLoaded;
  }

  /** Resolves as soon as the collection has had an item written to it - right away for a store that has been filled before. */
  get loaded(): Promise<void> {
    return this.loadedState.promise;
  }

  /** Read an item - for code on the server. Not subject to `authorizeRead`. */
  async get(id: GetIdType<TCollection>): Promise<GetParam<TCollection, 'item'> | null> {
    if (!this.isReady) {
      await this.ready;
    }

    return (await this.options.store.get(id))?.item ?? null;
  }

  /** Read all items that match the filter - for code on the server. Not subject to `authorizeRead`. */
  async list<const F>(
    filter: FilterInput<GetParam<TCollection, 'item'>, F> = {} as FilterInput<
      GetParam<TCollection, 'item'>,
      F
    >,
  ): Promise<GetParam<TCollection, 'item'>[]> {
    if (!this.isReady) {
      await this.ready;
    }

    const items: GetParam<TCollection, 'item'>[] = [];
    let records = this.options.store.list(filter as GetParam<TCollection, 'query'>, null);
    if (isPromise(records)) {
      records = await records;
    }

    for await (const record of records) {
      items.push(record.item);
    }

    return items;
  }

  protected reportError(error: unknown, context: string): void {
    if (this.options.onError) {
      this.options.onError(error, context);
    } else {
      console.error(`[${this.options.collection.domain}] ${context}:`, error);
    }
  }

  /** The position of the latest change this node knows about */
  get cursor(): Cursor {
    return [this.epoch, this.log.end];
  }

  connect(connection: ServerConnection<GetParam<TCollection, 'user'>>): DisposableCancel {
    if (this.connections.has(connection)) {
      throw new Error('Connection already exists');
    }

    const state: ConnectionState<TCollection> = {
      id: nextConnectionId++,
      connection,
      queries: new Map(),
      q: queue(),
      sentSeq: this.log.end,
      mutationWindow: 0,
      mutationCount: 0,
      openMutations: 0,
      requestWindow: 0,
      requestCount: 0,
      clients: new Set(),
      syncs: 0,
      syncWaiters: [],
      outgoing: [],
    };
    this.connections.set(connection, state);

    const cancelMessage = connection.onMessage(this.options.collection.domain, (encoded) => {
      let message: typeof encoded;

      try {
        [message] = decodeMessages([encoded]) as [typeof encoded];
      } catch {
        // Nothing that our client would send
        connection.close();
        return;
      }

      if (state.q.size >= this.limits.maxQueuedMessages) {
        // Faster than we can work - and nothing that our client would do
        connection.close();
        return;
      }

      state
        .q(() => this.receive(connection, state, message))
        .catch((error) => {
          this.reportError(error, 'Failed to process message');
        });
    });

    const cancel = () => {
      if (this.connections.get(connection) !== state) {
        return;
      }

      this.removeQueries(connection, state);
      state.q.clear();
      for (const resolve of state.syncWaiters.splice(0)) {
        resolve();
      }
      this.connections.delete(connection);
      cancelMessage();
      cancelClose();
      cancelUser();
    };

    const cancelUser = connection.onUserChange(() => {
      this.reauthorize(connection, state);
    });

    const cancelClose = connection.onClose(cancel);
    const cancelViews = this.views.map((view) => view.connect(connection));

    return disposable(() => {
      cancel();

      for (const cancelView of cancelViews) {
        cancelView();
      }
    });
  }

  /**
   * Write an item on behalf of the server itself. The item is validated against the schema first - an invalid item is not stored and the call throws.
   * If the stored item is already like that, nothing is written and nobody is notified: Producers can write everything periodically without comparing first.
   */
  async put(item: GetParam<TCollection, 'item'>): Promise<StoreRecord<TCollection>> {
    const [record] = await this.putMany([item]);
    return record!;
  }

  /**
   * Write several items at once. Stores with `writeMany` (like MongoStore) write them in one transaction with one block of sequence numbers,
   * and clients get the changes in one message per connection. Unchanged items are skipped, like with `put`.
   * All items are validated before anything is written.
   */
  async putMany(
    items: readonly GetParam<TCollection, 'item'>[],
  ): Promise<StoreRecord<TCollection>[]> {
    const validated: GetParam<TCollection, 'item'>[] = [];

    for (const item of items) {
      validated.push(await this.validateItem(item));
    }

    const results = await this.write(
      validated.map((item) => ({ type: 'put', item, options: { skipUnchanged: true } })),
    );

    return results.map((result) => {
      if (isUnchanged<GetParam<TCollection, 'item'>>(result)) {
        return result.record;
      }

      if (!result || isConflict(result)) {
        throw new Error('Unexpected conflict');
      }

      return result.new as StoreRecord<TCollection>;
    });
  }

  /**
   * Change some fields of an item on behalf of the server itself. `undefined` removes a field, nested fields are given in dot notation.
   * The result is validated against the schema. If nothing changes, nothing is written.
   * @returns null if the item does not exist
   */
  async update<const C>(
    id: GetIdType<TCollection>,
    changes: ChangesInput<GetParam<TCollection, 'item'>, C>,
  ): Promise<StoreRecord<TCollection> | null> {
    const ops = toChangeOps(changes as Record<string, unknown>);

    return this.writeQueue(async () => {
      for (;;) {
        const old = await this.options.store.get(id);

        if (!old) {
          return null;
        }

        const item = await this.validateItem(applyChangeOps(old.item, ops));

        if (deepEqual(old.item, item)) {
          return old;
        }

        const change = await this.options.store.put(item, { ifVersion: old.v });

        if (isUnchanged<GetParam<TCollection, 'item'>>(change)) {
          return change.record;
        }

        if (!isConflict(change)) {
          this.publish(change);
          return change.new as StoreRecord<TCollection>;
        }
      }
    });
  }

  /** Delete an item on behalf of the server itself. */
  async delete(id: GetIdType<TCollection>): Promise<boolean> {
    const [deleted] = await this.deleteMany([id]);
    return deleted!;
  }

  /** Delete several items at once. See `putMany`. @returns for each id, whether the item existed */
  async deleteMany(ids: readonly GetIdType<TCollection>[]): Promise<boolean[]> {
    const results = await this.write(ids.map((id) => ({ type: 'delete', id })));
    return results.map((result) => !!result && !isConflict(result));
  }

  /**
   * Executes writes of the server itself - in one go, if the store supports it - and passes the changes on.
   * Writes that arrive while another one is being written are collected and written together afterwards (see `batchWrites`).
   */
  protected write(writes: StoreWrite<TCollection>[]): Promise<StoreWriteResult<TCollection>[]> {
    const { batchWrites = true } = this.options;

    if (!batchWrites) {
      return this.writeQueue(() => this.executeWrites(writes));
    }

    return new Promise((resolve, reject) => {
      let batch = this.openBatch;

      if (!batch) {
        const newBatch: NonNullable<typeof this.openBatch> = { writes: [], callers: [] };
        batch = this.openBatch = newBatch;
        const wait = typeof batchWrites === 'object' ? batchWrites.wait : 0;

        const run = () =>
          this.writeQueue(async () => {
            // Writes of the same tick go into the batch, too
            await Promise.resolve();
            if (this.openBatch === newBatch) {
              this.openBatch = undefined;
            }

            try {
              const results = await this.executeWrites(newBatch.writes);
              for (const caller of newBatch.callers) {
                caller.resolve(results.slice(caller.start, caller.start + caller.count));
              }
            } catch (error) {
              for (const caller of newBatch.callers) {
                caller.reject(error);
              }
            }
          });

        if (wait > 0) {
          setTimeout(() => void run(), wait);
        } else {
          void run();
        }
      }

      batch.callers.push({ start: batch.writes.length, count: writes.length, resolve, reject });
      batch.writes.push(...writes);
    });
  }

  protected async executeWrites(
    writes: StoreWrite<TCollection>[],
  ): Promise<StoreWriteResult<TCollection>[]> {
    if (!this.isReady) {
      await this.ready;
    }

    const { store } = this.options;
    let results: StoreWriteResult<TCollection>[] = [];

    try {
      if (store.writeMany && writes.length > 1) {
        results = await store.writeMany(writes);
      } else {
        for (const write of writes) {
          results.push(
            await (write.type === 'put'
              ? store.put(write.item, write.options)
              : store.delete(write.id, write.options)),
          );
        }
      }
    } catch (error) {
      // Maybe the store has lost its state, e.g. the database was dropped. Find out, so later changes are passed on.
      void this.reset();
      // What has been written so far
      for (const result of results) {
        if (result && !isConflict(result) && !isUnchanged(result)) {
          this.publish(result);
        }
      }
      throw error;
    }

    for (const result of results) {
      if (result && !isConflict(result) && !isUnchanged(result)) {
        this.publish(result);
      }
    }

    return results;
  }

  /** @returns the item as the schema outputs it. Throws if it is invalid. */
  protected async validateItem(
    item: GetParam<TCollection, 'item'>,
  ): Promise<GetParam<TCollection, 'item'>> {
    let result = this.options.collection.schema['~standard'].validate(stripUndefined(item));
    if (isPromise(result)) {
      result = await result;
    }

    if (result.issues) {
      throw new CollectionValidationError(this.options.collection.domain, result.issues);
    }

    return stripUndefined(result.value);
  }

  /** Tell all clients to revalidate their queries. To be called when the data might have changed without the server knowing. */
  resync(): void {
    for (const connection of this.connections.keys()) {
      connection.send(this.options.collection.domain, encodeMessages([['resync']]));
    }

    for (const view of this.views) {
      view.resync();
    }
  }

  dispose(): void {
    this.isDisposed = true;
    this.cancelBackplane?.();
    this.cancelWatch?.();
    clearTimeout(this.watermarkTimer);
    clearTimeout(this.gapTimer);

    for (const [connection, state] of this.connections) {
      this.removeQueries(connection, state);
    }

    this.connections.clear();

    for (const view of this.views) {
      view.dispose();
    }
  }

  [Symbol.dispose](): void {
    this.dispose();
  }

  ///////////////////////////////////////////////////////////////////////////////
  // Incoming messages
  ///////////////////////////////////////////////////////////////////////////////

  protected async receive(
    connection: ServerConnection<GetParam<TCollection, 'user'>>,
    state: ConnectionState<TCollection>,
    message: CollectionUpMessage,
  ): Promise<void> {
    if (!this.isReady) {
      await this.ready;
    }

    if (!isValidMessage(message)) {
      // Nothing that our client would send. Whoever this is, we are done with them.
      connection.close();
      return;
    }

    const limits = this.limits;

    if (message[0] !== 'put' && message[0] !== 'update' && message[0] !== 'delete') {
      const second = Math.floor(Date.now() / 1000);

      if (state.requestWindow !== second) {
        state.requestWindow = second;
        state.requestCount = 0;
      }

      if (++state.requestCount > limits.maxRequestsPerSecond) {
        // Nothing that our client would do
        connection.close();
        return;
      }
    }

    switch (message[0]) {
      case 'enable': {
        const [, key, query, cursor, verify] = message;

        if (!state.queries.has(key) && state.queries.size >= limits.maxSubscriptions) {
          this.send(connection, [['error', key, 'Too many subscriptions']]);
          return;
        }

        await this.enable(connection, state, key, query, cursor, verify ?? false);
        break;
      }

      case 'disable': {
        const [, key] = message;
        this.removeQuery(connection, state, key);
        break;
      }

      case 'reconcile': {
        const [, key, hashes] = message;
        await this.reconcile(connection, state, key, hashes);
        break;
      }

      case 'pull': {
        const [, key, ids] = message;

        if (ids.length > limits.maxPullIds) {
          this.send(connection, [['error', key, 'Too many items requested']]);
          return;
        }

        await this.pull(connection, state, key, ids as GetIdType<TCollection>[]);
        break;
      }

      case 'fetch': {
        const [, ids] = message;

        if (ids.length > limits.maxPullIds) {
          // The client waits for an answer per item. Since it does not get one, it has to start over.
          connection.close();
          return;
        }

        await this.fetch(connection, state, ids as GetIdType<TCollection>[]);
        break;
      }

      case 'put':
      case 'update':
      case 'delete': {
        const second = Math.floor(Date.now() / 1000);

        if (state.mutationWindow !== second) {
          state.mutationWindow = second;
          state.mutationCount = 0;
        }

        if (++state.mutationCount > limits.maxMutationsPerSecond) {
          this.send(connection, [['reject', message[1], 'error', 'Too many changes']]);
          return;
        }

        const [clientId] = message[1];

        if (!state.clients.has(clientId)) {
          if (state.clients.size >= limits.maxClients) {
            this.send(connection, [['reject', message[1], 'error', 'Too many clients']]);
            return;
          }

          state.clients.add(clientId);
        }

        await this.enqueueMutation(connection, state, message);
        break;
      }
    }
  }

  protected send(
    connection: ServerConnection<GetParam<TCollection, 'user'>>,
    messages: CollectionDownMessage[],
  ): void {
    const state = this.connections.get(connection);

    if (!state || (messages.length === 0 && state.outgoing.length === 0)) {
      return;
    }

    // Changes that are waiting go first, so the order is kept
    const encoded = encodeMessages(messages);
    const outgoing = this.takeOutgoing(state);
    connection.send(this.options.collection.domain, outgoing ? outgoing.concat(encoded) : encoded);
  }

  /** @returns the changes that are waiting to be sent to the connection, followed by the watermark */
  protected takeOutgoing(state: ConnectionState<TCollection>): CollectionDownMessage[] | undefined {
    if (state.outgoing.length === 0) {
      return undefined;
    }

    const outgoing = state.outgoing;
    state.outgoing = [];
    outgoing.push(['seq', state.sentSeq]);
    return outgoing;
  }

  protected flushOutgoing(): void {
    this.flushScheduled = false;

    for (const [connection, state] of this.connections) {
      const outgoing = this.takeOutgoing(state);

      if (outgoing) {
        connection.send(this.options.collection.domain, outgoing);
      }
    }
  }

  ///////////////////////////////////////////////////////////////////////////////
  // Queries
  ///////////////////////////////////////////////////////////////////////////////

  protected async enable(
    connection: ServerConnection<GetParam<TCollection, 'user'>>,
    state: ConnectionState<TCollection>,
    key: string,
    rawQuery: unknown,
    cursor: Cursor | null,
    verify: boolean | 'cached',
  ): Promise<void> {
    const { collection } = this.options;

    this.removeQuery(connection, state, key);

    let query: GetParam<TCollection, 'query'>;

    try {
      // A projection's filters have to fit the projection and the base collection
      for (const schema of [collection.filter, this.root?.options.collection.filter] as (
        | Collection['filter']
        | undefined
      )[]) {
        if (!schema) {
          continue;
        }

        let result = schema['~standard'].validate(rawQuery);
        if (isPromise(result)) {
          result = await result;
        }

        if (result.issues) {
          throw new Error(formatIssues(result.issues));
        }

        rawQuery = result.value;
      }

      query = validateFilter(rawQuery);
    } catch (error) {
      this.send(connection, [['error', key, `Invalid query: ${errorMessage(error)}`]]);
      return;
    }

    const size = measureFilter(query);

    if (
      size.conditions > this.limits.maxFilterConditions ||
      size.values > this.limits.maxFilterValues
    ) {
      this.send(connection, [['error', key, 'Invalid query: filter is too large']]);
      return;
    }

    const raw = query;
    const effective = this.authorize(connection, raw);

    if (effective === null) {
      this.send(connection, [['error', key, 'Forbidden']]);
      return;
    }

    query = effective;

    const queryState: QueryState<TCollection> = {
      key,
      raw,
      query,
      hash: this.queryHash(query, raw, state),
      ac: new AbortController(),
      synced: false,
    };

    // From now on, changes that match the query are forwarded
    state.queries.set(key, queryState);
    this.subscribe(connection, queryState);

    void this.limitSyncs(state, queryState.ac.signal, () =>
      this.syncQuery(connection, state, queryState, cursor, verify),
    ).catch((error) => {
      if (!queryState.ac.signal.aborted) {
        this.reportError(error, 'Failed to sync query');
        this.send(connection, [['error', key, 'Failed to sync query']]);
      }
    });
  }

  /** Runs the initial sync of a query - once fewer than `maxConcurrentSyncs` of the connection are running. */
  protected async limitSyncs(
    state: ConnectionState<TCollection>,
    signal: AbortSignal,
    action: () => Promise<void>,
  ): Promise<void> {
    while (state.syncs >= this.limits.maxConcurrentSyncs && !signal.aborted) {
      await new Promise<void>((resolve) => state.syncWaiters.push(resolve));
    }

    if (signal.aborted) {
      // Not needed anymore, e.g. because the query was started again in the meantime. Whoever is next takes the turn.
      state.syncWaiters.shift()?.();
      return;
    }

    state.syncs++;

    try {
      await action();
    } finally {
      state.syncs--;
      state.syncWaiters.shift()?.();
    }
  }

  protected async syncQuery(
    connection: ServerConnection<GetParam<TCollection, 'user'>>,
    state: ConnectionState<TCollection>,
    queryState: QueryState<TCollection>,
    cursor: Cursor | null,
    verify: boolean | 'cached',
  ): Promise<void> {
    const { store } = this.options;
    const { signal } = queryState.ac;
    const { key, query, raw } = queryState;
    const mode = this.options.verify ?? 'version';
    const chunkSize = this.options.chunkSize ?? 1000;

    // Everything after this position reaches the client as live change
    const newCursor = this.cursor;
    const since = cursor && cursor[0] === this.epoch ? cursor[1] : null;

    const chunkBytes = this.options.chunkBytes ?? 32_000;
    let buffer: CollectionDownMessage[] = [];
    let bufferBytes = 0;
    const flush = (minSize = 1) => {
      if (buffer.length >= minSize || bufferBytes >= chunkBytes) {
        this.send(connection, buffer);
        buffer = [];
        bufferBytes = 0;
        // Don't produce more than the transport can take
        return connection.whenWritable?.();
      }
    };

    if (cursor?.[0] !== this.epoch) {
      buffer.push(['epoch', this.epoch]);
    }

    // Fast path: The changelog reaches back far enough to tell exactly what has happened.
    const changes = since !== null && !verify ? this.log.since(since) : null;

    if (changes) {
      const net = new Map<
        string,
        { matched: boolean; last: LogEntry<GetParam<TCollection, 'item'>> }
      >();
      for (const change of changes) {
        const id = simpleHash(change.id);
        const entry = net.get(id) ?? { matched: false, last: change };
        entry.last = change;
        entry.matched ||=
          (!!change.old && this.visible(change.old.item, query, raw, state) !== undefined) ||
          (!!change.new && this.visible(change.new.item, query, raw, state) !== undefined);
        net.set(id, entry);
      }

      for (const { matched, last } of net.values()) {
        const item = last.new ? this.visible(last.new.item, query, raw, state) : undefined;

        if (last.new && item !== undefined) {
          buffer.push(['update', item, last.new.v]);
        } else if (matched && !(last.new && this.matchesAny(state, last.new.item))) {
          buffer.push(['remove', last.id, last.seq]);
        }
      }

      buffer.push(['init', key, newCursor, null]);
      void flush();
      queryState.synced = true;
      return;
    }

    // Slow path: Send everything that is newer than what the client has.
    // Items that have vanished from the query are detected by comparing digests afterwards.
    // What the client has already received for its other queries, does not have to be sent again.
    const exclude =
      since === null && !verify && !this.projection
        ? Array.from(state.queries.values())
            .filter((other) => other.synced && other !== queryState)
            .map((other) => other.query)
        : [];

    const subscription = this.subscriptions.get(queryState.hash);
    // Only if the client explicitly asks for it, the fingerprint is worked out from scratch - that is how changes are found that passed us by.
    const cached = verify === true ? undefined : subscription?.digest;
    const digestWhileStreaming = !cached && since === null && exclude.length === 0;
    const seqBefore = this.log.end;
    let maxVersion = 0;
    const accumulator = new DigestAccumulator();

    let count = 0;
    let records = store.list(
      exclude.length > 0 ? andFilters(query, { $nor: exclude }) : query,
      since,
    );
    if (isPromise(records)) {
      records = await records;
    }

    if (Symbol.asyncIterator in records) {
      for await (const record of records) {
        if (signal.aborted) {
          return;
        }

        // The store only knows the stored items - for projections, the query also has to match what the client gets to see
        const item = this.projection ? this.visible(record.item, query, raw, state) : record.item;

        if (item === undefined) {
          continue;
        }

        if (digestWhileStreaming) {
          accumulator.add(entryHash(mode, this.toEntry(record, item)));
          maxVersion = Math.max(maxVersion, record.v);
        }

        if (++count > this.limits.maxQueryItems) {
          break;
        }

        buffer.push(['update', item, record.v]);
        bufferBytes += estimateSize(item);
        const writable = flush(chunkSize);
        if (writable) {
          await writable;

          if (signal.aborted) {
            return;
          }
        }
      }
    } else {
      for (const record of records) {
        // The store only knows the stored items - for projections, the query also has to match what the client gets to see
        const item = this.projection ? this.visible(record.item, query, raw, state) : record.item;

        if (item === undefined) {
          continue;
        }

        if (digestWhileStreaming) {
          accumulator.add(entryHash(mode, this.toEntry(record, item)));
          maxVersion = Math.max(maxVersion, record.v);
        }

        if (++count > this.limits.maxQueryItems) {
          break;
        }

        buffer.push(['update', item, record.v]);
        bufferBytes += estimateSize(item);
        const writable = flush(chunkSize);
        if (writable) {
          await writable;

          if (signal.aborted) {
            return;
          }
        }
      }
    }

    if (count > this.limits.maxQueryItems) {
      this.removeQuery(connection, state, key);
      this.send(connection, [['error', key, 'Too many items']]);
      return;
    }

    let digest: Digest;

    if (cached) {
      digest = [mode, cached.count, cached.toString()];
    } else {
      if (!digestWhileStreaming) {
        const entries = await this.listEntries(queryState, state);

        if (!entries) {
          return;
        }

        for (const entry of entries) {
          accumulator.add(entryHash(mode, entry));
          maxVersion = Math.max(maxVersion, entry.v);
        }
      }

      digest = [mode, accumulator.count, accumulator.toString()];

      // From now on the fingerprint can be kept up to date with the changes that are forwarded anyway.
      // But only if it reflects exactly the state that we have seen so far - not if something has changed while it was worked out.
      const current = this.subscriptions.get(queryState.hash);

      if (current && this.log.end === seqBefore && maxVersion <= seqBefore && !this.log.hasGap) {
        current.digest = accumulator;
      }
    }

    if (signal.aborted) {
      return;
    }

    buffer.push(['init', key, newCursor, digest]);
    void flush();
    queryState.synced = true;
  }

  protected async reconcile(
    connection: ServerConnection<GetParam<TCollection, 'user'>>,
    state: ConnectionState<TCollection>,
    key: string,
    hashes: string[],
  ): Promise<void> {
    const queryState = state.queries.get(key);

    if (!queryState) {
      return;
    }

    if (!Array.isArray(hashes) || hashes.length === 0 || hashes.length > MAX_BUCKETS) {
      this.send(connection, [['error', key, 'Invalid bucket count']]);
      return;
    }

    const mode = this.options.verify ?? 'version';
    const newCursor = this.cursor;
    const entries = await this.listEntries(queryState, state);

    if (!entries) {
      return;
    }

    // The client's state did not fit the fingerprint. In case that was the fingerprint's fault: Now that all entries are at hand, it is replaced.
    const subscription = this.subscriptions.get(queryState.hash);

    if (subscription) {
      const accumulator = new DigestAccumulator();
      let maxVersion = 0;

      for (const entry of entries) {
        accumulator.add(entryHash(mode, entry));
        maxVersion = Math.max(maxVersion, entry.v);
      }

      subscription.digest =
        this.log.end === newCursor[1] && maxVersion <= newCursor[1] && !this.log.hasGap
          ? accumulator
          : undefined;
    }

    if (queryState.ac.signal.aborted) {
      return;
    }

    const own = calcBuckets(mode, entries, hashes.length);
    const diff: (CollectionDownMessage & { 0: 'diff' })[3] = [];

    for (let index = 0; index < hashes.length; index++) {
      if (own.hashes[index] !== hashes[index]) {
        diff.push([
          index,
          own.buckets[index]!.map((entry) =>
            mode === 'content' ? [entry.id, entry.v, contentHash(entry.item)] : [entry.id, entry.v],
          ),
        ]);
      }
    }

    this.send(connection, [['diff', key, hashes.length, diff, newCursor]]);
  }

  protected async pull(
    connection: ServerConnection<GetParam<TCollection, 'user'>>,
    state: ConnectionState<TCollection>,
    key: string,
    ids: GetIdType<TCollection>[],
  ): Promise<void> {
    const queryState = state.queries.get(key);

    if (!queryState || !Array.isArray(ids)) {
      return;
    }

    const newCursor = this.cursor;
    const { signal } = queryState.ac;

    if (await this.sendCurrent(connection, state, ids, signal, ['init', key, newCursor, null])) {
      queryState.synced = true;
    }
  }

  /** The current state of items, as far as the connection may see them */
  protected async fetch(
    connection: ServerConnection<GetParam<TCollection, 'user'>>,
    state: ConnectionState<TCollection>,
    ids: GetIdType<TCollection>[],
  ): Promise<void> {
    await this.sendCurrent(connection, state, ids);
  }

  /**
   * Sends the current state of the given items, as far as the connection may see them: `update` or `remove` per item.
   * Like the initial sync, in chunks that wait for the transport - however many items are asked for, they are not all held in memory.
   * @param last sent after the items
   * @returns false if it was aborted
   */
  protected async sendCurrent(
    connection: ServerConnection<GetParam<TCollection, 'user'>>,
    state: ConnectionState<TCollection>,
    ids: readonly GetIdType<TCollection>[],
    signal?: AbortSignal,
    last?: CollectionDownMessage,
  ): Promise<boolean> {
    const chunkSize = this.options.chunkSize ?? 1000;
    const chunkBytes = this.options.chunkBytes ?? 32_000;
    // Asking for an item several times gets one answer
    const unique = Array.from(new Map(ids.map((id) => [simpleHash(id), id])).values());
    const allowed = this.readFilter(connection);
    const end = this.log.end;
    let buffer: CollectionDownMessage[] = [];
    let bufferBytes = 0;

    for (let start = 0; start < unique.length; start += chunkSize) {
      const chunk = unique.slice(start, start + chunkSize);
      const records = await this.getMany(chunk);

      if (signal?.aborted || connection.isClosed) {
        return false;
      }

      for (const [index, id] of chunk.entries()) {
        const record = records[index];
        const item = record ? this.visibleAny(state, record.item) : undefined;

        if (record && item !== undefined) {
          buffer.push(['update', item, record.v]);
          bufferBytes += estimateSize(item);
        } else if (record && this.mayRead(connection, state, record.item, allowed)) {
          // The item exists, it is just not part of the connection's queries right now.
          // That only holds for its current version: It might become visible again without being changed, when another query is started.
          buffer.push(['remove', id, record.v]);
        } else {
          // Gone - or nothing the user may read, which has to look the same: Otherwise they could find out which items exist.
          // Without a version to go by, later states of the item are accepted whatever their version is.
          buffer.push(['remove', id, end, 0]);
        }

        if (buffer.length >= chunkSize || bufferBytes >= chunkBytes) {
          this.send(connection, buffer);
          buffer = [];
          bufferBytes = 0;
          // Don't produce more than the transport can take
          const writable = connection.whenWritable?.();

          if (writable) {
            await writable;

            if (signal?.aborted || connection.isClosed) {
              return false;
            }
          }
        }
      }
    }

    if (last) {
      buffer.push(last);
    }

    this.send(connection, buffer);
    return true;
  }

  /** Reads several items at once, if the store can do that. */
  protected async getMany(
    ids: readonly GetIdType<TCollection>[],
  ): Promise<(StoreRecord<TCollection> | null)[]> {
    const { store } = this.options;

    if (store.getMany && ids.length > 1) {
      return store.getMany(ids);
    }

    const records: (StoreRecord<TCollection> | null)[] = [];

    for (const id of ids) {
      let record = store.get(id);
      if (isPromise(record)) {
        record = await record;
      }

      records.push(record);
    }

    return records;
  }

  /** @param item what the client gets to see of the record */
  protected toEntry(
    record: StoreRecord<TCollection>,
    item: unknown = record.item,
  ): KeyedEntry<TCollection> {
    const id = record.item[this.options.collection.id] as GetIdType<TCollection>;
    return { id, key: simpleHash(id), v: record.v, item };
  }

  /** @returns null if the query was stopped in the meantime */
  protected async listEntries(
    queryState: QueryState<TCollection>,
    state: ConnectionState<TCollection>,
  ): Promise<KeyedEntry<TCollection>[] | null> {
    const { store } = this.options;
    const { query, raw } = queryState;
    const { signal } = queryState.ac;

    if (signal.aborted) {
      return null;
    }

    const entries: KeyedEntry<TCollection>[] = [];
    const add = (record: StoreRecord<TCollection>) => {
      const item = this.projection ? this.visible(record.item, query, raw, state) : record.item;

      if (item !== undefined) {
        entries.push(this.toEntry(record, item));
      }
    };

    // For projections, what matches can only be told from the items
    if (
      (this.options.verify ?? 'version') === 'version' &&
      store.listVersions &&
      !this.projection
    ) {
      for await (const { id, v } of await store.listVersions(query)) {
        if (signal.aborted) {
          return null;
        }

        entries.push({ id, key: simpleHash(id), v });
      }
    } else {
      let records = store.list(query, null);
      if (isPromise(records)) {
        records = await records;
      }

      if (Symbol.asyncIterator in records) {
        for await (const record of records) {
          if (signal.aborted) {
            return null;
          }

          add(record);
        }
      } else {
        for (const record of records) {
          add(record);
        }
      }
    }

    return entries;
  }

  /** @returns the filter that stored items have to match for the user to read them - or null, if they may not read anything */
  protected readFilter(
    connection: ServerConnection<GetParam<TCollection, 'user'>>,
  ): GetParam<TCollection, 'query'> | null {
    const { authorizeRead = 'allow-all' } = this.options.collection;
    const allowed: unknown =
      typeof authorizeRead === 'function'
        ? authorizeRead(connection.user)
        : authorizeRead === 'allow-all';

    if (allowed === true) {
      return {};
    }

    if (allowed === false) {
      return null;
    }

    if (!isPlainObject(allowed)) {
      // E.g. a promise: Anything but a clear answer means no
      this.reportError(
        new Error('authorizeRead has to return a filter or a boolean - synchronously'),
        'Failed to authorize',
      );
      return null;
    }

    return allowed as GetParam<TCollection, 'query'>;
  }

  /**
   * @returns the filter for stored items that results from what the user asks for and what they may read - or null, if that is nothing at all.
   * For projections, it is only what they may read: What they ask for is applied to what they get to see instead (see `visible`) -
   * applied to the stored items, it would tell them about fields that the projection hides.
   */
  protected authorize(
    connection: ServerConnection<GetParam<TCollection, 'user'>>,
    raw: GetParam<TCollection, 'query'>,
  ): GetParam<TCollection, 'query'> | null {
    const allowed = this.readFilter(connection);

    if (allowed === null) {
      return null;
    }

    return this.projection ? allowed : andFilters(raw, allowed);
  }

  /** Whether the user may read a stored item at all - whether or not it is part of one of the connection's queries */
  protected mayRead(
    connection: ServerConnection<GetParam<TCollection, 'user'>>,
    state: ConnectionState<TCollection>,
    item: GetParam<TCollection, 'item'>,
    allowed: GetParam<TCollection, 'query'> | null = this.readFilter(connection),
  ): boolean {
    return (
      allowed !== null && matchesUntyped(item, allowed) && this.present(item, state) !== undefined
    );
  }

  /**
   * The user of a connection or their rights have changed.
   * Queries whose rules are still the same are left alone. The others are switched to the new rules at once - so nothing is forwarded
   * according to the old ones, whatever the client does - and the client is asked to revalidate them.
   */
  protected reauthorize(
    connection: ServerConnection<GetParam<TCollection, 'user'>>,
    state: ConnectionState<TCollection>,
  ): void {
    // What the user gets to see of the items might have changed as well
    const reproject = !!this.projection?.project;
    state.projected = undefined;

    for (const queryState of Array.from(state.queries.values())) {
      const query = this.authorize(connection, queryState.raw);

      if (query === null) {
        this.removeQuery(connection, state, queryState.key);
        this.send(connection, [['error', queryState.key, 'Forbidden']]);
        continue;
      }

      const hash = this.queryHash(query, queryState.raw, state);

      if (hash === queryState.hash && !reproject) {
        continue;
      }

      // What is on its way was collected with the old rights
      queryState.ac.abort();
      queryState.ac = new AbortController();
      queryState.synced = false;

      this.unsubscribe(connection, queryState);
      queryState.query = query;
      queryState.hash = hash;
      this.subscribe(connection, queryState);

      if (reproject) {
        this.subscriptions.get(hash)!.digest = undefined;
      }

      this.send(connection, [['resync', queryState.key]]);
    }
  }

  protected subscribe(
    connection: ServerConnection<GetParam<TCollection, 'user'>>,
    queryState: QueryState<TCollection>,
  ): void {
    const subscription = this.subscriptions.get(queryState.hash) ?? {
      query: queryState.query,
      raw: queryState.raw,
      state: this.projection?.project ? this.connections.get(connection) : undefined,
      connections: new Map(),
    };
    subscription.connections.set(connection, (subscription.connections.get(connection) ?? 0) + 1);
    this.subscriptions.set(queryState.hash, subscription);
  }

  protected unsubscribe(
    connection: ServerConnection<GetParam<TCollection, 'user'>>,
    queryState: QueryState<TCollection>,
  ): void {
    const subscription = this.subscriptions.get(queryState.hash);
    const count = subscription?.connections.get(connection) ?? 0;

    if (count > 1) {
      subscription?.connections.set(connection, count - 1);
    } else {
      subscription?.connections.delete(connection);

      if (subscription?.connections.size === 0) {
        this.subscriptions.delete(queryState.hash);
      }
    }
  }

  protected removeQuery(
    connection: ServerConnection<GetParam<TCollection, 'user'>>,
    state: ConnectionState<TCollection>,
    key: string,
  ): void {
    const queryState = state.queries.get(key);

    if (!queryState) {
      return;
    }

    queryState.ac.abort();
    state.queries.delete(key);
    this.unsubscribe(connection, queryState);
  }

  protected removeQueries(
    connection: ServerConnection<GetParam<TCollection, 'user'>>,
    state: ConnectionState<TCollection>,
  ): void {
    for (const key of Array.from(state.queries.keys())) {
      this.removeQuery(connection, state, key);
    }
  }

  protected matchesAny(
    state: ConnectionState<TCollection>,
    item: GetParam<TCollection, 'item'>,
  ): boolean {
    return this.visibleAny(state, item) !== undefined;
  }

  /** @returns what the connection gets to see of a stored item - or undefined if it is not part of any of its queries */
  protected visibleAny(
    state: ConnectionState<TCollection>,
    item: GetParam<TCollection, 'item'>,
  ): unknown {
    for (const queryState of state.queries.values()) {
      const value = this.visible(item, queryState.query, queryState.raw, state);

      if (value !== undefined) {
        return value;
      }
    }

    return undefined;
  }

  /**
   * @returns what a connection gets to see of a stored item, if it is part of a query - otherwise undefined.
   * @param query what stored items have to match. For projections, that is only what the user may read (see `authorize`).
   * @param raw what the client asks for. For projections, it is applied to what the client gets to see - and to nothing else,
   * so clients can't find out about hidden fields by filtering for them.
   */
  protected visible(
    item: GetParam<TCollection, 'item'>,
    query: GetParam<TCollection, 'query'>,
    raw: GetParam<TCollection, 'query'>,
    state: ConnectionState<TCollection> | undefined,
  ): unknown {
    if (!matchesUntyped(item, query)) {
      return undefined;
    }

    if (!this.projection) {
      return item;
    }

    const value = this.present(item, state);
    return value !== undefined && matchesUntyped(value, raw) ? value : undefined;
  }

  /** @returns what a connection gets to see of a stored item - for projections. undefined if it does not fit the projection. */
  protected present(
    item: GetParam<TCollection, 'item'>,
    state: ConnectionState<TCollection> | undefined,
  ): unknown {
    const { projection } = this;

    if (!projection) {
      return item;
    }

    const cache = projection.project ? (state!.projected ??= new WeakMap()) : this.projected;

    if (cache.has(item)) {
      return cache.get(item);
    }

    let value: unknown;

    try {
      const input = projection.project ? projection.project(item, state!.connection.user) : item;
      const result = projection.schema['~standard'].validate(input);

      if (isPromise(result)) {
        throw new Error('The schema of a projection has to validate synchronously');
      }

      if (result.issues) {
        throw new CollectionValidationError(projection.domain, result.issues);
      }

      value = stripUndefined(result.value);
    } catch (error) {
      this.reportError(error, 'Failed to project item');
    }

    cache.set(item, value);
    return value;
  }

  /** Identifies the effective query. Connections with the same hash share match results and fingerprints. */
  protected queryHash(
    query: GetParam<TCollection, 'query'>,
    raw: GetParam<TCollection, 'query'>,
    state: ConnectionState<TCollection>,
  ): string {
    if (!this.projection) {
      return simpleHash(query);
    }

    // What matches also depends on what the client asks for - and with a `project` function on who they are
    return simpleHash([query, raw, this.projection.project ? state.id : null]);
  }

  ///////////////////////////////////////////////////////////////////////////////
  // Mutations
  ///////////////////////////////////////////////////////////////////////////////

  /**
   * Changes of clients are written one after another - or, if several have arrived while the last write was running, together:
   * one read for all items, one write for all changes. That is what keeps a store with expensive writes (like a transaction per write)
   * usable with many clients that write at the same time.
   * @returns a promise if the connection has to wait before it sends more
   */
  protected enqueueMutation(
    connection: ServerConnection<GetParam<TCollection, 'user'>>,
    state: ConnectionState<TCollection>,
    message: MutationMessage,
  ): Promise<void> | undefined {
    const { core } = this;
    state.openMutations++;

    const done = new Promise<void>((resolve) => {
      core.jobs.push({
        server: this,
        connection,
        state,
        message,
        done: () => {
          state.openMutations--;
          resolve();
        },
      });
    });

    if (!core.draining) {
      core.draining = true;
      const root = this.root ?? this;
      void this.writeQueue(() => root.drainMutations());
    }

    // A connection can have as many changes in the works as it may send per second. Beyond that, it waits.
    return state.openMutations >= this.limits.maxMutationsPerSecond ? done : undefined;
  }

  protected async drainMutations(): Promise<void> {
    const { core } = this;
    const jobs = core.jobs.splice(0, MAX_MUTATION_BATCH);

    if (core.jobs.length > 0) {
      void this.writeQueue(() => this.drainMutations());
    } else {
      // Whatever arrives from now on is written together afterwards
      core.draining = false;
    }

    if (jobs.length === 1) {
      const [job] = jobs as [MutationJob];
      await job.server.mutate(job.connection, job.state, job.message);
      job.done();
      return;
    }

    type Entry = { job: MutationJob; draft: MutationDraft };
    const batch: Entry[] = [];
    /**
     * Changes that are processed on their own afterwards, in the order in which they arrived.
     * Whether a change is one that the client sends again is decided here and now: later on, a newer change of the same client may be done already.
     */
    const later: { job: MutationJob; resend: boolean }[] = [];
    const ids = new Set<string>();
    const clients = new Set<string>();
    const seen = new Set<string>();
    const finished = new Set<MutationJob>();

    const finish = (job: MutationJob) => {
      if (!finished.has(job)) {
        finished.add(job);
        job.server.trackMutation(job.message[1]);
        job.done();
      }
    };

    const fail = (job: MutationJob, error: unknown) => {
      job.server.reportError(error, 'Failed to process mutation');

      if (!finished.has(job)) {
        job.server.send(job.connection, [['reject', job.message[1], 'error']]);
        finish(job);
      }
    };

    for (const job of jobs) {
      const { server, connection, state, message } = job;
      const [clientId, n] = message[1];
      const mutationKey = `${n}:${clientId}`;

      if (server.connections.get(connection) !== state) {
        job.done();
        continue;
      }

      if (server.wasProcessed(message[1]) || seen.has(mutationKey)) {
        clients.add(clientId);
        later.push({ job, resend: true });
        continue;
      }

      seen.add(mutationKey);

      if (clients.has(clientId)) {
        // An earlier change of this client waits, so this one does as well - the order of a client's changes is kept.
        later.push({ job, resend: false });
        continue;
      }

      try {
        const draft = await server.draft(connection, message);

        if (!draft) {
          finish(job);
          continue;
        }

        const key = simpleHash(draft.id);

        if (ids.has(key)) {
          // Changes to the same item build on each other
          clients.add(clientId);
          later.push({ job, resend: false });
        } else {
          ids.add(key);
          batch.push({ job, draft });
        }
      } catch (error) {
        fail(job, error);
      }
    }

    const written: Entry[] = [];
    const writes: StoreWrite<TCollection>[] = [];
    const retry: MutationJob[] = [];

    try {
      const olds = batch.length > 0 ? await this.getMany(batch.map(({ draft }) => draft.id)) : [];

      for (const [index, entry] of batch.entries()) {
        const { server, connection, state } = entry.job;

        try {
          const write = await server.plan(connection, state, entry.draft, olds[index] ?? null);

          if (write) {
            writes.push(write);
            written.push(entry);
          } else {
            finish(entry.job);
          }
        } catch (error) {
          fail(entry.job, error);
        }
      }

      const results = writes.length > 0 ? await this.writeMany(writes) : [];

      for (const [index, { job, draft }] of written.entries()) {
        const result = results[index] ?? null;

        if (!isConflict(result)) {
          try {
            job.server.settle(draft, result);
          } catch (error) {
            // The item is written. Clients that miss the change now, get it with their next sync.
            job.server.reportError(error, 'Failed to publish change');
          }

          finish(job);
        } else if (draft.checked) {
          draft.reject('conflict');
          finish(job);
        } else {
          // Somebody else has written the item in the meantime. Done again on top of that.
          retry.push(job);
        }
      }
    } catch (error) {
      // The store has refused the changes as a whole - maybe because of a single one that it can't handle.
      // So each of them is tried on its own, and only those that really fail are rejected.
      this.reportError(error, 'Failed to write changes together');

      for (const { job } of batch) {
        if (!finished.has(job) && !retry.includes(job)) {
          retry.push(job);
        }
      }
    }

    for (const { job, resend } of [...retry.map((job) => ({ job, resend: false })), ...later]) {
      if (!finished.has(job)) {
        await job.server.mutate(job.connection, job.state, job.message, resend);
        finished.add(job);
        job.done();
      }
    }
  }

  protected async writeMany(
    writes: StoreWrite<TCollection>[],
  ): Promise<StoreWriteResult<TCollection>[]> {
    const { store } = this.options;

    if (store.writeMany && writes.length > 1) {
      return store.writeMany(writes);
    }

    const results: StoreWriteResult<TCollection>[] = [];

    for (const write of writes) {
      results.push(
        await (write.type === 'put'
          ? store.put(write.item, write.options)
          : store.delete(write.id, write.options)),
      );
    }

    return results;
  }

  protected wasProcessed([clientId, n]: MutationId): boolean {
    return (this.mutations.get(clientId) ?? -1) >= n;
  }

  /** A single change of a client, from start to end. */
  protected async mutate(
    connection: ServerConnection<GetParam<TCollection, 'user'>>,
    state: ConnectionState<TCollection>,
    message: MutationMessage,
    /** Whether the client sends the change again. If not given, that is found out here. */
    resend?: boolean,
  ): Promise<void> {
    const { collection, store } = this.options;
    const [op, mutationId, payload] = message;

    if (this.connections.get(connection) !== state) {
      return;
    }

    if (resend ?? this.wasProcessed(mutationId)) {
      // Has been processed before, the client just did not get the answer.
      // If the item is still as this change has left it, the client learns its version: Its next change to the item can build on that.
      // Only for items that the user may read - otherwise the answer would tell them what items they can't see are like.
      let v: number | null = null;

      try {
        const id =
          op === 'put'
            ? (payload as Record<string, unknown> | null)?.[collection.id]
            : op === 'update'
              ? payload.id
              : undefined;
        const current = isValidId(id) ? await store.get(id as GetIdType<TCollection>) : null;
        const shown =
          current && this.mayRead(connection, state, current.item)
            ? this.present(current.item, state)
            : undefined;

        if (
          current &&
          shown !== undefined &&
          deepEqual(shown, op === 'update' ? applyChangeOps(shown as object, payload.ops) : payload)
        ) {
          v = current.v;
        }
      } catch {
        // Then the client does not learn the version
      }

      this.send(connection, [['ack', mutationId, v]]);
      return;
    }

    try {
      const draft = await this.draft(connection, message);

      if (!draft) {
        return;
      }

      // Whatever the policy is, the item is only written if it is still the one that the write was authorized for.
      // If somebody else has written in between, it is done again on top of that - unless the client insists on its version.
      for (let attempt = 0; ; attempt++) {
        const old = (await store.get(draft.id)) ?? null;
        const write = await this.plan(connection, state, draft, old);

        if (!write) {
          return;
        }

        const result = await (write.type === 'put'
          ? store.put(write.item, write.options)
          : store.delete(write.id, write.options));

        if (!isConflict(result)) {
          this.settle(draft, result);
          return;
        }

        if (draft.checked || attempt >= MAX_WRITE_ATTEMPTS) {
          draft.reject('conflict');
          return;
        }
      }
    } catch (error) {
      this.reportError(error, 'Failed to process mutation');
      this.send(connection, [['reject', mutationId, 'error']]);
    } finally {
      this.trackMutation(mutationId);
    }
  }

  /**
   * First step of a change: what can be told without the stored item - which item it is about, and for a `put` whether the item is valid.
   * @returns undefined if the change has been answered already
   */
  protected async draft(
    connection: ServerConnection<GetParam<TCollection, 'user'>>,
    message: MutationMessage,
  ): Promise<MutationDraft | undefined> {
    const { collection } = this.options;
    const [op, mutationId, payload, baseVersion, conditional] = message;

    const draft: MutationDraft = {
      op,
      id: op === 'update' ? payload.id : payload,
      payload,
      baseVersion,
      // Clients mark changes that they have held back for a while: Those must not overwrite what has happened in the meantime.
      checked: this.options.writePolicy === 'rejectStale' || conditional === true,
      ack: (v) => {
        this.send(connection, [['ack', mutationId, v]]);
      },
      reject: (reason, text) => {
        this.send(connection, [['reject', mutationId, reason, text]]);
      },
    };

    if (op === 'put') {
      // For a projection, that is the projection's schema: Only what fits it gets through to `merge`
      let result = collection.schema['~standard'].validate(payload);
      if (isPromise(result)) {
        result = await result;
      }

      if (result.issues) {
        draft.reject(
          'invalid',
          this.projection
            ? formatIssues(result.issues)
            : result.issues.map((issue) => issue.message).join(', '),
        );
        return undefined;
      }

      draft.value = result.value;
      draft.id = (result.value as Record<string, unknown>)[collection.id as string];

      if (!isValidId(draft.id)) {
        draft.reject('invalid', 'Invalid id');
        return undefined;
      }
    }

    return draft;
  }

  /**
   * Second step of a change: Given the stored item, work out what is to be written - and whether the user may do that.
   * The write only applies to the stored item that was given: If it has changed by the time of the write, the write is a conflict and this is done again.
   * @returns undefined if the change has been answered already
   */
  protected async plan(
    connection: ServerConnection<GetParam<TCollection, 'user'>>,
    state: ConnectionState<TCollection>,
    draft: MutationDraft,
    old: StoreRecord<TCollection> | null,
  ): Promise<StoreWrite<TCollection> | undefined> {
    const { collection } = this.options;
    const { op, baseVersion, checked, ack } = draft;
    const id = draft.id as GetIdType<TCollection>;
    // Whoever may not read the item learns nothing about it from a change that fails - not even that it exists
    const readable = !old || this.mayRead(connection, state, old.item);

    if (op === 'delete') {
      if (!old) {
        ack(null);
        return undefined;
      }

      if (!(await this.mayWrite(connection, old.item, null))) {
        if (readable) {
          draft.reject('forbidden');
        } else {
          ack(null);
        }
        return undefined;
      }

      if (checked && old.v !== baseVersion) {
        draft.reject('conflict');
        return undefined;
      }

      return { type: 'delete', id, options: { ifVersion: old.v } };
    }

    if (this.projection) {
      return this.planProjection(connection, state, draft, old, readable);
    }

    let item: GetParam<TCollection, 'item'>;

    if (op === 'update') {
      if (!old) {
        draft.reject('conflict', NOT_FOUND);
        return undefined;
      }

      const refuse: MutationDraft['reject'] = readable
        ? draft.reject
        : () => draft.reject('conflict', NOT_FOUND);

      let merged: GetParam<TCollection, 'item'>;

      try {
        merged = applyChangeOps(old.item, (draft.payload as { ops: ChangeOp[] }).ops);
      } catch (error) {
        refuse('invalid', errorMessage(error));
        return undefined;
      }

      let result = collection.schema['~standard'].validate(merged);
      if (isPromise(result)) {
        result = await result;
      }

      if (result.issues) {
        refuse('invalid', result.issues.map((issue) => issue.message).join(', '));
        return undefined;
      }

      item = result.value;

      if (!deepEqual(item[collection.id], id)) {
        refuse('invalid', 'The id of an item can not be changed');
        return undefined;
      }

      if (!(await this.mayWrite(connection, old.item, item))) {
        refuse('forbidden');
        return undefined;
      }

      if (checked && old.v !== baseVersion) {
        refuse('conflict');
        return undefined;
      }

      if (deepEqual(old.item, item)) {
        ack(old.v);
        return undefined;
      }
    } else {
      item = draft.value as GetParam<TCollection, 'item'>;

      if (!(await this.mayWrite(connection, old?.item ?? null, item))) {
        draft.reject(await this.refusal(connection, draft, old, readable, item));
        return undefined;
      }

      if (old && deepEqual(old.item, item)) {
        // Nothing would change - typically a change that is sent again, because its confirmation got lost.
        // It is confirmed without a new version, so nobody else is bothered and it can't be in conflict with itself.
        ack(old.v);
        return undefined;
      }

      if (checked && (old?.v ?? null) !== baseVersion) {
        draft.reject('conflict');
        return undefined;
      }
    }

    return { type: 'put', item, options: { ifVersion: old?.v ?? null } };
  }

  /**
   * A projection is written: What the client sends is parsed with the projection's schema and merged into the stored item.
   * The result is validated against the schema of the base collection.
   */
  protected async planProjection(
    connection: ServerConnection<GetParam<TCollection, 'user'>>,
    state: ConnectionState<TCollection>,
    draft: MutationDraft,
    old: StoreRecord<TCollection> | null,
    readable: boolean,
  ): Promise<StoreWrite<TCollection> | undefined> {
    const projection = this.projection!;
    const base = this.root!.options.collection;
    const idKey = projection.id as string;
    const { op, id, baseVersion, checked, ack } = draft;
    const reject: MutationDraft['reject'] = readable
      ? draft.reject
      : () => draft.reject(op === 'update' ? 'conflict' : 'forbidden');

    const validate = async (schema: Collection['schema'], value: unknown) => {
      let result = schema['~standard'].validate(value);
      if (isPromise(result)) {
        result = await result;
      }

      if (result.issues) {
        reject('invalid', formatIssues(result.issues));
        return undefined;
      }

      return result.value as Record<string, unknown>;
    };

    let parsed = draft.value as Record<string, unknown> | undefined;

    if (op === 'update') {
      const shown = old && readable ? this.present(old.item, state) : undefined;

      if (!old || shown === undefined) {
        draft.reject('conflict', NOT_FOUND);
        return undefined;
      }

      let input: unknown;

      try {
        input = applyChangeOps(shown as object, (draft.payload as { ops: ChangeOp[] }).ops);
      } catch (error) {
        reject('invalid', errorMessage(error));
        return undefined;
      }

      // Only what fits the projection gets through to `merge`
      parsed = await validate(projection.schema, input);

      if (parsed && !deepEqual(parsed[idKey], id)) {
        reject('invalid', 'The id of an item can not be changed');
        return undefined;
      }
    }

    if (!parsed) {
      return undefined;
    }

    let merged: unknown;

    if (projection.merge) {
      merged = projection.merge(old?.item ?? null, parsed, connection.user);
    } else {
      // What the client sees of the item is replaced: A visible field that it has left out is removed. Hidden fields stay.
      const rest: Record<string, unknown> = { ...old?.item };
      const shown = old ? this.present(old.item, state) : undefined;

      for (const key of Object.keys((shown as object | undefined) ?? {})) {
        delete rest[key];
      }

      merged = { ...rest, ...parsed };
    }

    const item = (await validate(base.schema, merged)) as GetParam<TCollection, 'item'> | undefined;

    if (!item) {
      return undefined;
    }

    if (!deepEqual(item[idKey as keyof typeof item], id)) {
      reject('invalid', 'The id of an item can not be changed');
      return undefined;
    }

    if (!(await this.mayWrite(connection, old?.item ?? null, item))) {
      draft.reject(
        op === 'update' && !readable
          ? 'conflict'
          : await this.refusal(connection, draft, old, readable, item),
      );
      return undefined;
    }

    if (checked && (old?.v ?? null) !== baseVersion) {
      reject('conflict');
      return undefined;
    }

    if (old && deepEqual(old.item, item)) {
      ack(old.v);
      return undefined;
    }

    return { type: 'put', item, options: { ifVersion: old?.v ?? null } };
  }

  /** Last step of a change: It has been written - pass it on and tell the client. */
  /**
   * How a `put` is refused that the user may not do. If it hits an item that the user can't see, the answer is the one that they would get
   * if the item did not exist - as far as that is possible: An unconditional `put` that the user could do if the item did not exist is refused here.
   */
  protected async refusal(
    connection: ServerConnection<GetParam<TCollection, 'user'>>,
    draft: MutationDraft,
    old: StoreRecord<TCollection> | null,
    readable: boolean,
    item: GetParam<TCollection, 'item'>,
  ): Promise<'forbidden' | 'conflict'> {
    if (
      old &&
      !readable &&
      draft.op === 'put' &&
      draft.checked &&
      draft.baseVersion !== null &&
      (await this.mayWrite(connection, null, item))
    ) {
      return 'conflict';
    }

    return 'forbidden';
  }

  protected settle(
    draft: MutationDraft,
    result: Exclude<StoreWriteResult<TCollection>, StoreConflict>,
  ): void {
    if (!result) {
      // Deleted by somebody else in the meantime
      draft.ack(null);
    } else if (isUnchanged<GetParam<TCollection, 'item'>>(result)) {
      draft.ack(result.record.v);
    } else {
      this.publish(result);
      this.whenApplied(result.seq, () => draft.ack(result.seq));
    }
  }

  /** Anything but a clear yes means no. */
  protected async mayWrite(
    connection: ServerConnection<GetParam<TCollection, 'user'>>,
    oldItem: GetParam<TCollection, 'item'> | null,
    newItem: GetParam<TCollection, 'item'> | null,
  ): Promise<boolean> {
    const { authorizeWrite = 'disallow-all' } = this.options.collection;

    if (typeof authorizeWrite !== 'function') {
      return authorizeWrite === 'allow-all';
    }

    let allowed: unknown = authorizeWrite({ oldItem, newItem }, connection.user);
    if (isPromise(allowed)) {
      allowed = await allowed;
    }

    return allowed === true;
  }

  protected trackMutation([clientId, n]: MutationId): void {
    // Re-insert, so the map is ordered by last usage. Changes that were written together are not necessarily done in order.
    const last = Math.max(n, this.mutations.get(clientId) ?? -1);
    this.mutations.delete(clientId);
    this.mutations.set(clientId, last);

    if (this.mutations.size > MAX_TRACKED_CLIENTS) {
      const oldest = this.mutations.keys().next();
      if (!oldest.done) {
        this.mutations.delete(oldest.value);
      }
    }
  }

  ///////////////////////////////////////////////////////////////////////////////
  // Changes
  ///////////////////////////////////////////////////////////////////////////////

  /** The store has lost track of changes. We can't tell what clients have missed, so they have to find out themselves. */
  protected async reset(): Promise<void> {
    if (this.root) {
      return this.root.reset();
    }

    try {
      const state = await this.options.store.getState();

      if (this.isDisposed) {
        return;
      }

      // A new epoch starts a new sequence - which may well start below where the old one ended
      this.log.reset(state.epoch === this.epoch ? Math.max(state.seq, this.log.end) : state.seq);
      this.epoch = state.epoch;

      this.dropDigests();
      this.resync();
      this.runWaiting();
    } catch (error) {
      this.reportError(error, 'Failed to reset');
    }
  }

  /** Fingerprints can't be trusted anymore */
  protected dropDigests(): void {
    for (const subscription of this.subscriptions.values()) {
      subscription.digest = undefined;
    }

    for (const view of this.views) {
      view.dropDigests();
    }
  }

  protected markLoaded(): void {
    if (!this.loadedState.isLoaded) {
      this.loadedState.isLoaded = true;
      this.loadedState.resolve();
    }
  }

  /** A change that was made through this node */
  protected publish(change: StoreChange<TCollection>): void {
    if (this.root) {
      this.root.publish(change);
      return;
    }

    this.applyChange(change);

    try {
      this.options.backplane?.publish(this.options.collection.domain, {
        node: this.nodeId,
        change,
      } satisfies BackplaneMessage<TCollection>);
    } catch (error) {
      // The change is written and the clients of this node have it. Other nodes notice the gap and read it from the store.
      this.reportError(error, 'Failed to publish change');
    }
  }

  /**
   * Run the callback as soon as the change with the given sequence number has been forwarded to clients.
   * Usually that is right away - unless earlier changes of other nodes have not arrived yet.
   */
  protected whenApplied(seq: number, callback: () => void): void {
    if (this.root) {
      this.root.whenApplied(seq, callback);
    } else if (seq <= this.log.end) {
      callback();
    } else {
      this.waiting.push({ seq, callback });
    }
  }

  protected runWaiting(): void {
    if (this.waiting.length === 0) {
      return;
    }

    const due = this.waiting.filter((entry) => entry.seq <= this.log.end);
    this.waiting = this.waiting.filter((entry) => entry.seq > this.log.end);

    for (const { callback } of due) {
      callback();
    }
  }

  /** Any change - made by this node or received from another one. Changes are forwarded to clients strictly in order. */
  protected applyChange(change: StoreChange<TCollection>): void {
    if (this.isDisposed) {
      return;
    }

    this.markLoaded();

    for (const next of this.log.add(change)) {
      this.fanOut(next);

      for (const view of this.views) {
        view.fanOut(next);
      }
    }

    this.runWaiting();

    if (!this.log.hasGap) {
      clearTimeout(this.gapTimer);
      this.gapTimer = undefined;
    } else if (!this.gapTimer) {
      this.gapTimer = setTimeout(() => {
        this.gapTimer = undefined;

        if (this.log.hasGap) {
          // Changes got lost. We can't tell what clients have missed, so they have to find out themselves.
          this.log.reset();

          this.dropDigests();
          this.resync();
          this.runWaiting();
        }
      }, this.options.gapTimeout ?? 5000);
      unref(this.gapTimer);
    }
  }

  /**
   * Forward a change to all connections it concerns.
   * Each distinct query is only evaluated once, no matter how many connections are subscribed to it.
   */
  protected fanOut(change: Change<GetParam<TCollection, 'item'>>): void {
    type Connection = ServerConnection<GetParam<TCollection, 'user'>>;
    /** Connections that get the item - with the key of what they get to see of it */
    const update = new Map<Connection, string>();
    const remove = new Set<Connection>();

    const mode = this.options.verify ?? 'version';

    // Connections that have the item in the version before the change - as far as the server can tell
    const hadOld = new Set<Connection>();
    const patches = (this.options.partialUpdates ?? true) && !!change.old && !!change.new;

    // What clients get to see of the new item: the same for everyone - except for projections with a `project` function, where it depends on the user
    const views = new Map<string, { item: unknown; state?: ConnectionState<TCollection> }>();

    for (const [hash, { query, raw, connections, digest, state }] of this.subscriptions) {
      const newItem = change.new ? this.visible(change.new.item, query, raw, state) : undefined;
      const matchesNew = newItem !== undefined;
      // The old state matters if the item is not part of the query anymore, if a fingerprint has to be kept up to date - or for partial updates
      const oldItem =
        (!matchesNew || !!digest || patches) && change.old
          ? this.visible(change.old.item, query, raw, state)
          : undefined;
      const matchesOld = oldItem !== undefined;

      if (digest) {
        if (matchesOld) {
          digest.remove(entryHash(mode, this.toEntry(change.old!, oldItem)));
        }

        if (matchesNew) {
          digest.add(entryHash(mode, this.toEntry(change.new!, newItem)));
        }
      }

      if (matchesNew) {
        const key = state ? String(state.id) : '';
        views.set(key, { item: newItem, state });

        for (const connection of connections.keys()) {
          update.set(connection, key);

          if (matchesOld && this.hasSynced(connection, hash)) {
            hadOld.add(connection);
          }
        }
      } else if (matchesOld) {
        for (const connection of connections.keys()) {
          remove.add(connection);
        }
      }
    }

    // Encoded once, however many connections receive it
    const encode = (message: CollectionDownMessage) =>
      encodeMessages<CollectionDownMessage>([message])[0]!;
    const encoded = new Map<
      string,
      { update: CollectionDownMessage; patch?: CollectionDownMessage | null }
    >();

    for (const [connection, key] of update) {
      const view = views.get(key)!;
      let entry = encoded.get(key);

      if (!entry) {
        entry = { update: encode(['update', view.item, change.new!.v]) };
        encoded.set(key, entry);
      }

      // Patches only go to connections that are known to have the previous version. Should that be wrong, the client asks for the item.
      if (patches && hadOld.has(connection)) {
        if (entry.patch === undefined) {
          const old = this.present(change.old!.item, view.state);
          entry.patch =
            (old !== undefined && this.encodePatch(change, old, view.item, entry.update)) || null;
        }

        this.sendChange(connection, entry.patch ?? entry.update, change.seq);
      } else {
        this.sendChange(connection, entry.update, change.seq);
      }
    }

    let encodedRemove: CollectionDownMessage | undefined;

    for (const connection of remove) {
      // The item might have left one query of the connection, but still be part of another one
      if (!update.has(connection)) {
        encodedRemove ??= encode(['remove', change.id, change.seq]);
        this.sendChange(connection, encodedRemove, change.seq);
      }
    }

    // Everyone else learns later that they are still up to date
    this.scheduleWatermark();
  }

  /** Whether the connection has received everything for a query - so it has every item that matches the query */
  protected hasSynced(
    connection: ServerConnection<GetParam<TCollection, 'user'>>,
    hash: string,
  ): boolean {
    const state = this.connections.get(connection);

    for (const queryState of state?.queries.values() ?? []) {
      if (queryState.synced && queryState.hash === hash) {
        return true;
      }
    }

    return false;
  }

  /** @returns the change as `patch` - if that is smaller than the whole item */
  protected encodePatch(
    change: Change<GetParam<TCollection, 'item'>>,
    oldItem: unknown,
    newItem: unknown,
    encodedUpdate: CollectionDownMessage,
  ): CollectionDownMessage | undefined {
    const ops = diffDeep(oldItem as object, newItem as object);

    if (!ops) {
      return undefined;
    }

    const [patch] = encodeMessages<CollectionDownMessage>([
      ['patch', change.id, ops, change.new!.v, change.old!.v],
    ]);

    // Both are serialized for sending anyway - and that is kept
    return messageToJson(patch).length < messageToJson(encodedUpdate).length ? patch : undefined;
  }

  protected sendChange(
    connection: ServerConnection<GetParam<TCollection, 'user'>>,
    encoded: CollectionDownMessage,
    seq: number,
  ): void {
    const state = this.connections.get(connection);

    if (!state) {
      return;
    }

    state.sentSeq = seq;
    state.outgoing.push(encoded);

    if (!this.flushScheduled) {
      this.flushScheduled = true;
      queueMicrotask(() => this.flushOutgoing());
    }
  }

  protected scheduleWatermark(): void {
    const interval = this.options.watermarkInterval ?? 10_000;

    if (this.watermarkTimer || interval <= 0) {
      return;
    }

    this.watermarkTimer = setTimeout(() => {
      this.watermarkTimer = undefined;
      const seq = this.log.end;

      for (const [connection, state] of this.connections) {
        if (state.queries.size > 0 && state.sentSeq < seq) {
          state.sentSeq = seq;
          this.send(connection, [['seq', seq]]);
        }
      }
    }, interval);
    unref(this.watermarkTimer);
  }
}

function unref(timer: unknown): void {
  if (typeof timer === 'object' && timer !== null && 'unref' in timer) {
    (timer as { unref: () => void }).unref();
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function createServerCollection<TCollection extends Collection>(
  options: ServerCollectionOptions<TCollection>,
): ServerCollection<TCollection> {
  return new ServerCollection<TCollection>(options);
}

export interface ServerCollectionHubOptions<TCollections extends Collection[]> {
  collections: { [K in keyof TCollections]: ServerCollection<TCollections[K]> };
}

/** Bundles multiple collections, so they can share connections. */
export class ServerCollectionHub<const TCollections extends Collection[]> {
  constructor(public readonly options: ServerCollectionHubOptions<TCollections>) {}

  connect(
    connection: ServerConnection<GetParamIntersection<TCollections, 'user'>>,
  ): DisposableCancel {
    const cancels = this.options.collections.map((collection) => collection.connect(connection));

    return disposable(() => {
      for (const cancel of cancels) {
        cancel();
      }
    });
  }

  dispose(): void {
    for (const collection of this.options.collections) {
      collection.dispose();
    }
  }
}
