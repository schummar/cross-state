import { ClientStorage, type StoredMeta, type StoredMutation } from '@collection/clientStorage';
import type { Collection } from '@collection/collection';
import { type ClientConnection } from '@collection/connection';
import {
  bucketIndex,
  calcBuckets,
  calcDigest,
  chooseBucketCount,
  contentHash,
  digestEquals,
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
import type { GetIdType, GetParam } from '@collection/types';
import type { Duration } from '@core/commonTypes';
import { Store } from '@core/store';
import { calcDuration } from '@lib/duration';
import { simpleHash } from '@lib/hash';
import isPromise from '@lib/isPromise';
import { queue, type Queue } from '@lib/queue';
import type { PersistStorage } from '@persist/persistStorage';

export interface CollectionRejection<TCollection extends Collection> {
  type: 'put' | 'delete';
  /** Set for type 'put' */
  item?: GetParam<TCollection, 'item'>;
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

export interface ClientCollectionOptions<TCollection extends Collection> {
  collection: TCollection;
  connection: ClientConnection;
  /** If set, items, sync positions and pending mutations survive reloads - and the collection can be used offline.
   * Data of different users has to be kept apart, e.g. by using a `storageKey` per user.
   */
  storage?: PersistStorage;
  /** Prefix for all storage keys
   * @default `cross-state:collection:${domain}:`
   */
  storageKey?: string;
  /** How long persisted data of queries that are not used anymore is kept.
   * @default { days: 7 }
   */
  retention?: Duration;
  /** If set, all active queries are revalidated periodically. Detects changes that the server did not notice. */
  verifyInterval?: Duration;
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
  error?: string;
}

/** Version of items that have to be confirmed by the server again */
const UNKNOWN_VERSION = -1;

interface BaseRecord<TCollection extends Collection> {
  item: GetParam<TCollection, 'item'>;
  v: number;
}

interface PendingMutation<TCollection extends Collection> extends StoredMutation {
  /** simpleHash of the item's id */
  key: string;
  id: GetIdType<TCollection>;
  sent: boolean;
  resolve?: () => void;
  reject?: (error: unknown) => void;
}

export class CollQuery<TCollection extends Collection> extends Store<QueryState<TCollection>> {
  status: QueryStatus = 'pending';
  cursor: Cursor | null = null;
  isSyncing = false;
  error?: string;
  lastActive: number = Date.now();
  /** Key of the current subscription on the server. Changes with every (re-)subscription, so late messages can be told apart. */
  wireKey?: string;
  generation = 0;

  constructor(
    public readonly client: ClientCollection<TCollection>,
    public readonly key: string,
    public readonly query: GetParam<TCollection, 'query'>,
  ) {
    super((): QueryState<TCollection> => {
      const items: GetParam<TCollection, 'item'>[] = [];

      for (const item of client.values()) {
        if (matchesUntyped(item, this.query)) {
          items.push(item);
        }
      }

      return {
        items,
        isInitialized: this.status !== 'pending',
        status: this.status,
        isSyncing: this.isSyncing,
        error: this.error,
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

  /** Items as confirmed by the server */
  protected base: Map<string, BaseRecord<TCollection>> = new Map();
  /** Local changes that the server has not confirmed yet, in order */
  protected outbox: PendingMutation<TCollection>[] = [];
  /** Result of applying the outbox: Shadows the base items. null means deleted. */
  protected overlay: Map<string, GetParam<TCollection, 'item'> | null> = new Map();
  /** Recently removed items. Protects against outdated updates arriving late while a sync is in progress. */
  protected tombstones: Map<string, number> = new Map();
  protected queries: Map<string, CollQuery<TCollection>> = new Map();
  protected wire: Map<string, CollQuery<TCollection>> = new Map();
  protected storage?: ClientStorage;
  protected loaded = false;
  /** The epoch that all known versions belong to */
  protected epoch?: string;
  protected nextMutation = 1;
  protected cancels: (() => void)[] = [];
  protected q: Queue = queue();
  protected inFlight = 0;
  protected dirty: Set<CollQuery<TCollection>> = new Set();

  constructor(public readonly options: ClientCollectionOptions<TCollection>) {
    const { collection, connection } = options;
    this.isConnected = new Store(connection.isConnected);

    this.cancels.push(
      connection.onMessage(collection.domain, (message) => {
        this.receive(message);
      }),
      connection.onStatus((isConnected) => {
        if (isConnected) {
          this.online();
        } else {
          this.offline();
        }
      }),
    );

    if (options.verifyInterval !== undefined) {
      const timer = setInterval(() => this.resync(), calcDuration(options.verifyInterval));
      this.cancels.push(() => clearInterval(timer));
    }

    if (options.storage) {
      this.storage = new ClientStorage(
        options.storage,
        options.storageKey ?? `cross-state:collection:${collection.domain}:`,
      );

      const state = this.storage.load();

      if (isPromise(state)) {
        this.ready = state.then(
          (state) => this.load(state),
          (error) => {
            console.error(`[${collection.domain}] Failed to load persisted state:`, error);
            this.load({ items: new Map(), mutations: [], meta: null, isCorrupt: false });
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
  }

  dispose(): void {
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

  /** All locally known items, including optimistic changes. */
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

  /** Get a locally known item. Does not fetch anything. */
  getItem(id: GetIdType<TCollection>): GetParam<TCollection, 'item'> | undefined {
    return this.view(simpleHash(id));
  }

  /** Version of the item as last confirmed by the server */
  getVersion(id: GetIdType<TCollection>): number | undefined {
    return this.base.get(simpleHash(id))?.v;
  }

  /** Mutations that have not been confirmed by the server yet */
  get pending(): { type: 'put' | 'delete'; id: GetIdType<TCollection> }[] {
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

  ///////////////////////////////////////////////////////////////////////////////
  // Queries
  ///////////////////////////////////////////////////////////////////////////////

  protected createQuery(
    key: string,
    query: GetParam<TCollection, 'query'>,
  ): CollQuery<TCollection> {
    const collQuery = new CollQuery(this, key, query);

    collQuery.addEffect(() => {
      collQuery.lastActive = Date.now();
      // Subscribers are about to read the state anyway. Notifying them while they are still subscribing would be too early.
      this.enable(collQuery, false, true);

      return () => {
        this.disable(collQuery);
      };
    });

    this.queries.set(key, collQuery);
    return collQuery;
  }

  protected send(messages: CollectionUpMessage[]): void {
    this.options.connection.send(this.options.collection.domain, messages);
  }

  protected canSend(): boolean {
    return this.loaded && this.options.connection.isConnected;
  }

  protected enable(collQuery: CollQuery<TCollection>, verify = false, silent = false): void {
    if (!this.canSend()) {
      return;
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

    messages.push(['enable', collQuery.wireKey, collQuery.query, collQuery.cursor, verify]);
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

    if (collQuery.status === 'synced') {
      collQuery.status = 'local';
    }

    this.persistMeta();
    collQuery.invalidate();
  }

  protected online(silent = false): void {
    this.isConnected.set(true);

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
    this.isConnected.set(false);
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

    if (!Array.from(this.wire.values()).some((other) => other.isSyncing)) {
      this.tombstones.clear();
    }

    this.persistMeta();
    this.touch(collQuery);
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
      .finally(() => {
        if (--this.inFlight === 0) {
          // Subscribers are only notified once per batch of messages
          const dirty = Array.from(this.dirty);
          this.dirty.clear();

          for (const collQuery of dirty) {
            collQuery.invalidate();
          }
        }
      });
  }

  /** The state of a query has changed. While messages are being processed, notifications are collected. */
  protected touch(collQuery: CollQuery<TCollection>): void {
    if (this.inFlight > 0) {
      collQuery.refresh(true);
      this.dirty.add(collQuery);
    } else {
      collQuery.invalidate();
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
          console.error(`[${collection.domain}] Invalid item received from server:`, result.issues);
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
          const entries = Array.from(this.entries(collQuery));

          if (!digestEquals(digest, calcDigest(mode, entries))) {
            // Something is off. Find out what, by comparing smaller parts.
            const bucketCount = chooseBucketCount(Math.max(count, entries.length));
            this.send([['reconcile', wireKey, calcBuckets(mode, entries, bucketCount).hashes]]);
            return;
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

        const before = this.view(mutation.key);
        this.outbox.splice(index, 1);
        this.storage?.setMutation(mutation, true);
        this.rebuildOverlay();
        this.notify(before, this.view(mutation.key));

        if (op === 'ack') {
          mutation.resolve?.();
        } else {
          const rejection: CollectionRejection<TCollection> = {
            type: mutation.type,
            id: mutation.id,
            item: mutation.type === 'put' ? mutation.payload : undefined,
            reason: message[2],
            message: message[3],
          };

          mutation.reject?.(new CollectionRejectError(rejection));
          this.options.onReject?.(rejection);
        }
        break;
      }

      case 'resync': {
        this.resync();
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
  protected resetVersions(): void {
    this.tombstones.clear();

    for (const [key, record] of this.base) {
      record.v = UNKNOWN_VERSION;
      this.storage?.setItem(key, record);
    }

    for (const collQuery of this.queries.values()) {
      collQuery.cursor = null;
    }
  }

  protected applyUpdate(item: GetParam<TCollection, 'item'>, v: number): void {
    const key = simpleHash(item[this.options.collection.id]);
    const current = this.base.get(key);
    const tombstone = this.tombstones.get(key);

    if ((current && current.v > v) || (tombstone !== undefined && tombstone > v)) {
      return;
    }

    const before = this.view(key);
    this.base.set(key, { item, v });
    this.tombstones.delete(key);
    this.storage?.setItem(key, { item, v });
    this.notify(before, this.view(key), current?.item, item);
  }

  /**
   * @param seq The position at which the item was found to be gone. Newer local states are kept.
   * @param tombstone Updates with a lower version are ignored from now on.
   */
  protected applyRemove(key: string, seq: number, tombstone: number = seq): void {
    const current = this.base.get(key);

    if (current && current.v > seq) {
      return;
    }

    if (this.wire.size > 0) {
      this.tombstones.set(key, Math.max(tombstone, this.tombstones.get(key) ?? 0));
    }

    if (!current) {
      return;
    }

    const before = this.view(key);
    this.base.delete(key);
    this.storage?.setItem(key, undefined);
    this.notify(before, this.view(key), current.item);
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
    type: 'put' | 'delete',
    id: GetIdType<TCollection>,
    payload: unknown,
  ): Promise<void> {
    const key = simpleHash(id);
    const before = this.view(key);

    const mutation: PendingMutation<TCollection> = {
      clientId: this.clientId,
      n: this.nextMutation++,
      t: Date.now(),
      type,
      payload,
      baseVersion: this.base.get(key)?.v ?? null,
      key,
      id,
      sent: false,
    };

    const promise = new Promise<void>((resolve, reject) => {
      mutation.resolve = resolve;
      mutation.reject = reject;
    });
    // Callers are free to ignore the result
    promise.catch(() => undefined);

    this.outbox.push(mutation);
    this.overlay.set(key, type === 'put' ? (payload as GetParam<TCollection, 'item'>) : null);
    this.persistMutation(mutation);
    this.notify(before, this.view(key));
    this.flushOutbox();

    return promise;
  }

  protected flushOutbox(): void {
    if (!this.canSend()) {
      return;
    }

    const messages: CollectionUpMessage[] = [];

    for (const mutation of this.outbox) {
      if (!mutation.sent) {
        mutation.sent = true;
        messages.push([
          mutation.type,
          [mutation.clientId, mutation.n],
          mutation.payload,
          mutation.baseVersion,
        ]);
      }
    }

    if (messages.length > 0) {
      this.send(messages);
    }
  }

  protected rebuildOverlay(): void {
    this.overlay.clear();

    for (const mutation of this.outbox) {
      this.overlay.set(
        mutation.key,
        mutation.type === 'put' ? (mutation.payload as GetParam<TCollection, 'item'>) : null,
      );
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

  /** Invalidate all queries that are affected by a change of the given states of an item. */
  protected notify(...states: (GetParam<TCollection, 'item'> | undefined)[]): void {
    for (const collQuery of Array.from(this.queries.values())) {
      if (states.some((item) => item !== undefined && matchesUntyped(item, collQuery.query))) {
        this.touch(collQuery);
      }
    }
  }

  ///////////////////////////////////////////////////////////////////////////////
  // Persistence
  ///////////////////////////////////////////////////////////////////////////////

  protected persistMutation(mutation: PendingMutation<TCollection>): void {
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

  protected load(state: Awaited<ReturnType<ClientStorage['load']>>): void {
    const { collection } = this.options;
    const threshold = Date.now() - calcDuration(this.options.retention ?? { days: 7 });
    const retained: GetParam<TCollection, 'query'>[] = [];
    this.epoch ??= state.meta?.epoch;

    for (const stored of state.meta?.queries ?? []) {
      if (stored.lastActive < threshold) {
        continue;
      }

      const query = stored.query as GetParam<TCollection, 'query'>;
      retained.push(query);
      const collQuery = this.getQuery(query);

      // Queries might have been used already, while the storage was still loading
      // If items are missing, positions can't be trusted: Everything is fetched again.
      if (collQuery.cursor === null && !state.isCorrupt) {
        collQuery.cursor = stored.cursor;
        collQuery.lastActive = stored.lastActive;
      }

      if (collQuery.status === 'pending') {
        collQuery.status = 'local';
      }
    }

    for (const [key, record] of state.items) {
      const item = record.item as GetParam<TCollection, 'item'>;

      if (!retained.some((query) => matchesUntyped(item, query))) {
        // Not covered by any query anymore: Nothing keeps it up to date.
        this.storage?.setItem(key, undefined);
      } else if (!this.base.has(key)) {
        this.base.set(key, { item, v: record.v });
      }
    }

    // Mutations of earlier sessions come first
    const restored = state.mutations.map((mutation): PendingMutation<TCollection> => {
      const id = (
        mutation.type === 'put'
          ? (mutation.payload as GetParam<TCollection, 'item'>)[collection.id]
          : mutation.payload
      ) as GetIdType<TCollection>;

      return { ...mutation, id, key: simpleHash(id), sent: false };
    });

    this.outbox = [...restored, ...this.outbox];
    this.rebuildOverlay();
    this.loaded = true;

    if (this.options.connection.isConnected) {
      this.online(true);
    }

    for (const collQuery of this.queries.values()) {
      collQuery.invalidate();
    }
  }
}

export function createClientCollection<TCollection extends Collection>(
  options: ClientCollectionOptions<TCollection>,
): ClientCollection<TCollection> {
  return new ClientCollection<TCollection>(options);
}

export type { DigestMode };
