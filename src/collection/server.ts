import type { Backplane } from '@collection/backplane';
import { Changelog, type Change } from '@collection/changelog';
import type { Collection } from '@collection/collection';
import type { ServerConnection } from '@collection/connection';
import {
  calcBuckets,
  contentHash,
  DigestAccumulator,
  entryHash,
  MAX_BUCKETS,
  type DigestEntry,
} from '@collection/digest';
import { andFilters, matchesUntyped, validateFilter } from '@collection/filter';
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
import {
  isConflict,
  type CollectionStore,
  type StoreChange,
  type StoreRecord,
} from '@collection/store';
import type { GetIdType, GetParam, GetParamIntersection } from '@collection/types';
import type { DisposableCancel } from '@core/commonTypes';
import disposable from '@lib/disposable';
import { simpleHash } from '@lib/hash';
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
  /** How many of the latest changes are kept in memory. Clients that reconnect within that range are caught up from the log, without accessing the store.
   * @default 1000
   */
  changelogSize?: number;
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
  /** How long (ms) to wait for changes that seem to be missing, before clients are told to revalidate.
   * @default 5000
   */
  gapTimeout?: number;
}

interface QueryState<TCollection extends Collection> {
  /** The key the client has chosen for this subscription */
  key: string;
  /** The query after read authorization has been applied */
  query: GetParam<TCollection, 'query'>;
  /** Identifies the effective query. Equal queries of different connections share match results. */
  hash: string;
  ac: AbortController;
  synced: boolean;
}

interface ConnectionState<TCollection extends Collection> {
  queries: Map<string, QueryState<TCollection>>;
  q: Queue;
  /** Up to which change the connection has been told that it is up to date */
  sentSeq: number;
}

/** All connections that are subscribed to the same effective query. */
interface Subscription<TCollection extends Collection> {
  query: GetParam<TCollection, 'query'>;
  connections: Map<ServerConnection<GetParam<TCollection, 'user'>>, number>;
}

interface BackplaneMessage<TCollection extends Collection> {
  node: string;
  change: StoreChange<TCollection>;
}

type KeyedEntry<TCollection extends Collection> = DigestEntry & { id: GetIdType<TCollection> };

const MAX_TRACKED_CLIENTS = 10_000;

export class ServerCollection<TCollection extends Collection> {
  readonly nodeId: string = randomId();
  /** Resolves when the store has been contacted and the server can process messages. */
  readonly ready: Promise<void>;

  protected isReady = false;
  protected isDisposed = false;
  protected epoch = '';
  protected log: Changelog<GetParam<TCollection, 'item'>>;
  protected connections: Map<
    ServerConnection<GetParam<TCollection, 'user'>>,
    ConnectionState<TCollection>
  > = new Map();
  protected writeQueue: Queue = queue();
  /** Last processed mutation per client. Makes resent mutations idempotent. */
  protected mutations: Map<string, number> = new Map();
  protected cancelBackplane?: () => void;
  protected cancelWatch?: () => void;
  /** Index for forwarding changes: effective query -> connections */
  protected subscriptions: Map<string, Subscription<TCollection>> = new Map();
  protected watermarkTimer?: ReturnType<typeof setTimeout>;
  protected gapTimer?: ReturnType<typeof setTimeout>;
  protected waiting: { seq: number; callback: () => void }[] = [];

  constructor(public readonly options: ServerCollectionOptions<TCollection>) {
    this.log = new Changelog(options.changelogSize ?? 1000);

    const init = (state: { epoch: string; seq: number }) => {
      this.epoch = state.epoch;
      this.log = new Changelog(options.changelogSize ?? 1000, state.seq);
      this.isReady = true;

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
        console.error(`[${options.collection.domain}] Failed to start:`, error);
      });
    } else {
      init(state);
      this.ready = Promise.resolve();
    }
  }

  get store(): CollectionStore<TCollection> {
    return this.options.store;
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
      queries: new Map(),
      q: queue(),
      sentSeq: this.log.end,
    };
    this.connections.set(connection, state);

    const cancelMessage = connection.onMessage(this.options.collection.domain, (message) => {
      state
        .q(() => this.receive(connection, state, message))
        .catch((error) => {
          console.error(`[${this.options.collection.domain}] Failed to process message:`, error);
        });
    });

    const cancel = () => {
      if (this.connections.get(connection) !== state) {
        return;
      }

      this.removeQueries(connection, state);
      state.q.clear();
      this.connections.delete(connection);
      cancelMessage();
      cancelClose();
      cancelUser();
    };

    // The rights of the user might have changed. Start over, so nothing is forwarded according to the old ones.
    const cancelUser = connection.onUserChange(() => {
      this.removeQueries(connection, state);
      this.send(connection, [['resync']]);
    });

    const cancelClose = connection.onClose(cancel);

    return disposable(cancel);
  }

  /** Write an item on behalf of the server itself. */
  async put(item: GetParam<TCollection, 'item'>): Promise<StoreRecord<TCollection>> {
    return this.writeQueue(async () => {
      const change = await this.options.store.put(item);

      if (isConflict(change)) {
        throw new Error('Unexpected conflict');
      }

      this.publish(change);
      return change.new as StoreRecord<TCollection>;
    });
  }

  /** Delete an item on behalf of the server itself. */
  async delete(id: GetIdType<TCollection>): Promise<boolean> {
    return this.writeQueue(async () => {
      const change = await this.options.store.delete(id);

      if (!change || isConflict(change)) {
        return false;
      }

      this.publish(change);
      return true;
    });
  }

  /** Tell all clients to revalidate their queries. To be called when the data might have changed without the server knowing. */
  resync(): void {
    for (const connection of this.connections.keys()) {
      connection.send(this.options.collection.domain, [['resync']]);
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

    switch (message[0]) {
      case 'enable': {
        const [, key, query, cursor, verify] = message;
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
        await this.pull(connection, state, key, ids as GetIdType<TCollection>[]);
        break;
      }

      case 'put':
      case 'delete': {
        await this.writeQueue(() => this.mutate(connection, message));
        break;
      }
    }
  }

  protected send(
    connection: ServerConnection<GetParam<TCollection, 'user'>>,
    messages: CollectionDownMessage[],
  ): void {
    if (messages.length > 0 && this.connections.has(connection)) {
      connection.send(this.options.collection.domain, messages);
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
    verify: boolean,
  ): Promise<void> {
    const { collection } = this.options;

    this.removeQuery(connection, state, key);

    let query: GetParam<TCollection, 'query'>;

    try {
      if (collection.filter) {
        let result = collection.filter['~standard'].validate(rawQuery);
        if (isPromise(result)) {
          result = await result;
        }

        if (result.issues) {
          throw new Error(result.issues.map((issue) => issue.message).join(', '));
        }

        rawQuery = result.value;
      }

      query = validateFilter(rawQuery);
    } catch (error) {
      this.send(connection, [['error', key, `Invalid query: ${errorMessage(error)}`]]);
      return;
    }

    const { authorizeRead = 'allow-all' } = collection;
    const allowed =
      typeof authorizeRead === 'function'
        ? authorizeRead(connection.user)
        : authorizeRead === 'allow-all';

    if (allowed === false) {
      this.send(connection, [['error', key, 'Forbidden']]);
      return;
    }

    if (allowed !== true) {
      // Users only get what they ask for and what they are allowed to see
      query = andFilters(query, allowed);
    }

    const queryState: QueryState<TCollection> = {
      key,
      query,
      hash: simpleHash(query),
      ac: new AbortController(),
      synced: false,
    };

    // From now on, changes that match the query are forwarded
    state.queries.set(key, queryState);

    const subscription = this.subscriptions.get(queryState.hash) ?? {
      query,
      connections: new Map(),
    };
    subscription.connections.set(connection, (subscription.connections.get(connection) ?? 0) + 1);
    this.subscriptions.set(queryState.hash, subscription);

    void this.syncQuery(connection, state, queryState, cursor, verify).catch((error) => {
      if (!queryState.ac.signal.aborted) {
        console.error(`[${collection.domain}] Failed to sync query:`, error);
        this.send(connection, [['error', key, 'Failed to sync query']]);
      }
    });
  }

  protected async syncQuery(
    connection: ServerConnection<GetParam<TCollection, 'user'>>,
    state: ConnectionState<TCollection>,
    queryState: QueryState<TCollection>,
    cursor: Cursor | null,
    verify: boolean,
  ): Promise<void> {
    const { store } = this.options;
    const { signal } = queryState.ac;
    const { key, query } = queryState;
    const mode = this.options.verify ?? 'version';
    const chunkSize = this.options.chunkSize ?? 1000;

    // Everything after this position reaches the client as live change
    const newCursor = this.cursor;
    const since = cursor && cursor[0] === this.epoch ? cursor[1] : null;

    let buffer: CollectionDownMessage[] = [];
    const flush = (minSize = 1) => {
      if (buffer.length >= minSize) {
        this.send(connection, buffer);
        buffer = [];
      }
    };

    if (cursor?.[0] !== this.epoch) {
      buffer.push(['epoch', this.epoch]);
    }

    // Fast path: The changelog reaches back far enough to tell exactly what has happened.
    const changes = since !== null && !verify ? this.log.since(since) : null;

    if (changes) {
      const net = new Map<string, { matched: boolean; last: StoreChange<TCollection> }>();

      for (const change of changes) {
        const id = simpleHash(change.id);
        const entry = net.get(id) ?? { matched: false, last: change };
        entry.last = change;
        entry.matched ||=
          (!!change.old && matchesUntyped(change.old.item, query)) ||
          (!!change.new && matchesUntyped(change.new.item, query));
        net.set(id, entry);
      }

      for (const { matched, last } of net.values()) {
        if (last.new && matchesUntyped(last.new.item, query)) {
          buffer.push(['update', last.new.item, last.new.v]);
        } else if (matched && !(last.new && this.matchesAny(state, last.new.item))) {
          buffer.push(['remove', last.id, last.seq]);
        }
      }

      buffer.push(['init', key, newCursor, null]);
      flush();
      queryState.synced = true;
      return;
    }

    // Slow path: Send everything that is newer than what the client has.
    // Items that have vanished from the query are detected by comparing digests afterwards.
    // What the client has already received for its other queries, does not have to be sent again.
    const exclude =
      since === null && !verify
        ? Array.from(state.queries.values())
            .filter((other) => other.synced && other !== queryState)
            .map((other) => other.query)
        : [];

    const digestWhileStreaming = since === null && exclude.length === 0;
    const accumulator = new DigestAccumulator();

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

        if (digestWhileStreaming) {
          accumulator.add(entryHash(mode, this.toEntry(record)));
        }

        buffer.push(['update', record.item, record.v]);
        flush(chunkSize);
      }
    } else {
      for (const record of records) {
        if (digestWhileStreaming) {
          accumulator.add(entryHash(mode, this.toEntry(record)));
        }

        buffer.push(['update', record.item, record.v]);
        flush(chunkSize);
      }
    }

    let digest: Digest;

    if (digestWhileStreaming) {
      digest = [mode, accumulator.count, accumulator.toString()];
    } else {
      for (const entry of await this.listEntries(query)) {
        accumulator.add(entryHash(mode, entry));
      }

      digest = [mode, accumulator.count, accumulator.toString()];
    }

    if (signal.aborted) {
      return;
    }

    buffer.push(['init', key, newCursor, digest]);
    flush();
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
    const entries = await this.listEntries(queryState.query);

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
    const messages: CollectionDownMessage[] = [];

    for (const id of ids) {
      let record = this.options.store.get(id);
      if (isPromise(record)) {
        record = await record;
      }

      if (record && this.matchesAny(state, record.item)) {
        messages.push(['update', record.item, record.v]);
      } else {
        // If the item still exists, it is just not visible for this connection right now.
        // That only holds for its current version: It might become visible again without being changed, when another query is started.
        messages.push(['remove', id, record ? record.v : newCursor[1]]);
      }
    }

    if (queryState.ac.signal.aborted) {
      return;
    }

    messages.push(['init', key, newCursor, null]);
    this.send(connection, messages);
    queryState.synced = true;
  }

  protected toEntry(record: StoreRecord<TCollection>): KeyedEntry<TCollection> {
    const id = record.item[this.options.collection.id] as GetIdType<TCollection>;
    return { id, key: simpleHash(id), v: record.v, item: record.item };
  }

  protected async listEntries(
    query: GetParam<TCollection, 'query'>,
  ): Promise<KeyedEntry<TCollection>[]> {
    const { store } = this.options;
    const entries: KeyedEntry<TCollection>[] = [];

    if ((this.options.verify ?? 'version') === 'version' && store.listVersions) {
      for await (const { id, v } of await store.listVersions(query)) {
        entries.push({ id, key: simpleHash(id), v });
      }
    } else {
      let records = store.list(query, null);
      if (isPromise(records)) {
        records = await records;
      }

      if (Symbol.asyncIterator in records) {
        for await (const record of records) {
          entries.push(this.toEntry(record));
        }
      } else {
        for (const record of records) {
          entries.push(this.toEntry(record));
        }
      }
    }

    return entries;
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
    for (const queryState of state.queries.values()) {
      if (matchesUntyped(item, queryState.query)) {
        return true;
      }
    }

    return false;
  }

  ///////////////////////////////////////////////////////////////////////////////
  // Mutations
  ///////////////////////////////////////////////////////////////////////////////

  protected async mutate(
    connection: ServerConnection<GetParam<TCollection, 'user'>>,
    message: CollectionUpMessage & { 0: 'put' | 'delete' },
  ): Promise<void> {
    const { collection, store } = this.options;
    const [op, mutationId, payload, baseVersion, conditional] = message;
    const [clientId, n] = mutationId;

    const reject = (reason: RejectReason, text?: string) => {
      this.send(connection, [['reject', mutationId, reason, text]]);
    };

    if ((this.mutations.get(clientId) ?? -1) >= n) {
      // Has been processed before, the client just did not get the answer.
      this.send(connection, [['ack', mutationId, null]]);
      return;
    }

    try {
      // Clients mark changes that they have held back for a while: Those must not overwrite what has happened in the meantime.
      const writeOptions =
        this.options.writePolicy === 'rejectStale' || conditional === true
          ? { ifVersion: baseVersion }
          : undefined;

      if (op === 'put') {
        let result = collection.schema['~standard'].validate(payload);
        if (isPromise(result)) {
          result = await result;
        }

        if (result.issues) {
          reject('invalid', result.issues.map((issue) => issue.message).join(', '));
          return;
        }

        const item: GetParam<TCollection, 'item'> = result.value;
        const old = await store.get(item[collection.id]);

        if (!this.mayWrite(connection, old?.item ?? null, item)) {
          reject('forbidden');
          return;
        }

        const change = await store.put(item, writeOptions);

        if (isConflict(change)) {
          reject('conflict');
          return;
        }

        this.publish(change);
        this.whenApplied(change.seq, () => {
          this.send(connection, [['ack', mutationId, change.seq]]);
        });
      } else {
        const id = payload as GetIdType<TCollection>;
        const old = await store.get(id);

        if (!old) {
          this.send(connection, [['ack', mutationId, null]]);
          return;
        }

        if (!this.mayWrite(connection, old.item, null)) {
          reject('forbidden');
          return;
        }

        const change = await store.delete(id, writeOptions);

        if (isConflict(change)) {
          reject('conflict');
          return;
        }

        if (change) {
          this.publish(change);
        }

        this.whenApplied(change?.seq ?? 0, () => {
          this.send(connection, [['ack', mutationId, change?.seq ?? null]]);
        });
      }
    } catch (error) {
      console.error(`[${collection.domain}] Failed to process mutation:`, error);
      reject('error');
    } finally {
      this.trackMutation(mutationId);
    }
  }

  protected mayWrite(
    connection: ServerConnection<GetParam<TCollection, 'user'>>,
    oldItem: GetParam<TCollection, 'item'> | null,
    newItem: GetParam<TCollection, 'item'> | null,
  ): boolean {
    const { authorizeWrite = 'disallow-all' } = this.options.collection;

    return typeof authorizeWrite === 'function'
      ? authorizeWrite({ oldItem, newItem }, connection.user)
      : authorizeWrite === 'allow-all';
  }

  protected trackMutation([clientId, n]: MutationId): void {
    // Re-insert, so the map is ordered by last usage
    this.mutations.delete(clientId);
    this.mutations.set(clientId, n);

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
    try {
      const state = await this.options.store.getState();

      if (this.isDisposed) {
        return;
      }

      this.epoch = state.epoch;
      this.log.reset(Math.max(state.seq, this.log.end));
      this.resync();
      this.runWaiting();
    } catch (error) {
      console.error(`[${this.options.collection.domain}] Failed to reset:`, error);
    }
  }

  /** A change that was made through this node */
  protected publish(change: StoreChange<TCollection>): void {
    this.applyChange(change);

    this.options.backplane?.publish(this.options.collection.domain, {
      node: this.nodeId,
      change,
    } satisfies BackplaneMessage<TCollection>);
  }

  /**
   * Run the callback as soon as the change with the given sequence number has been forwarded to clients.
   * Usually that is right away - unless earlier changes of other nodes have not arrived yet.
   */
  protected whenApplied(seq: number, callback: () => void): void {
    if (seq <= this.log.end) {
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

    for (const next of this.log.add(change)) {
      this.fanOut(next);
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
    const update = new Set<Connection>();
    const remove = new Set<Connection>();

    for (const { query, connections } of this.subscriptions.values()) {
      if (change.new && matchesUntyped(change.new.item, query)) {
        for (const connection of connections.keys()) {
          update.add(connection);
        }
      } else if (change.old && matchesUntyped(change.old.item, query)) {
        for (const connection of connections.keys()) {
          remove.add(connection);
        }
      }
    }

    for (const connection of update) {
      this.sendChange(connection, ['update', change.new!.item, change.new!.v], change.seq);
    }

    for (const connection of remove) {
      // The item might have left one query of the connection, but still be part of another one
      if (!update.has(connection)) {
        this.sendChange(connection, ['remove', change.id, change.seq], change.seq);
      }
    }

    // Everyone else learns later that they are still up to date
    this.scheduleWatermark();
  }

  protected sendChange(
    connection: ServerConnection<GetParam<TCollection, 'user'>>,
    message: CollectionDownMessage,
    seq: number,
  ): void {
    const state = this.connections.get(connection);

    if (state) {
      state.sentSeq = seq;
      this.send(connection, [message, ['seq', seq]]);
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
