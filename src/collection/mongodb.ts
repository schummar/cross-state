import type { Collection } from '@collection/collection';
import { randomId } from '@collection/randomId';
import type {
  CollectionStore,
  StoreChange,
  StoreConflict,
  StoreEvent,
  StoreRecord,
  StoreState,
  StoreWriteOptions,
} from '@collection/store';
import type { GetIdType, GetParam } from '@collection/types';
import { simpleHash } from '@lib/hash';
import { isPlainObject } from '@lib/helpers';
import type {
  ChangeStream,
  ChangeStreamDocument,
  ClientSession,
  Collection as MongoCollection,
  Document,
  MongoClient,
  Timestamp,
} from 'mongodb';

export interface MongoStoreOptions<TCollection extends Collection> {
  collection: TCollection;
  client: MongoClient;
  /** Name of the database
   * @default the database of the connection string
   */
  db?: string;
  /** Name of the MongoDB collection
   * @default the domain of the collection
   */
  name?: string;
  /** Field that holds the version of a document. It is not part of the items.
   * @default '_v'
   */
  versionField?: string;
  /** Name of the MongoDB collection that holds the sequence counters.
   * @default 'cross-state.meta'
   */
  metaCollection?: string;
  /** Create the collection and the index for the version field and enable pre- and post-images, if necessary.
   * Pre- and post-images are required. If they can not be enabled - with `setup: false` or for lack of rights - the collection has to be prepared.
   * @default true
   */
  setup?: boolean;
  /** Called when the change stream fails. It is re-opened automatically. */
  onError?: (error: unknown) => void;
}

interface MetaDocument {
  _id: string;
  epoch: string;
  seq: number;
}

const DELETED = '_deleted';
const ABORT: unique symbol = Symbol('abort');

const NOTHING = { $nor: [{}] };

/**
 * Makes a filter digestible for MongoDB:
 * - Conditions that are undefined mean "no condition".
 * - MongoDB does not accept empty lists for logical operators.
 */
function clean(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(clean);
  }

  if (!isPlainObject(value)) {
    return value;
  }

  const result: Record<string, unknown> = {};
  let matchesNothing = false;

  for (const [key, entry] of Object.entries(value)) {
    if (entry === undefined) {
      continue;
    }

    if ((key === '$and' || key === '$or' || key === '$nor') && Array.isArray(entry)) {
      if (entry.length === 0) {
        matchesNothing ||= key === '$or';
        continue;
      }
    }

    result[key] = clean(entry);
  }

  return matchesNothing ? { $and: [result, NOTHING] } : result;
}

/**
 * Keeps the items of a collection in MongoDB. Requires a replica set, since it relies on transactions and change streams.
 *
 * - Documents are the items as they are, plus a version field. The id of an item is also used as `_id`.
 * - Filters are passed on to MongoDB as they are.
 * - All servers that use the same collection learn about each other's changes via change streams - without a backplane.
 * - Changes that other applications make directly in MongoDB are picked up, too.
 */
export class MongoStore<
  const TCollection extends Collection,
> implements CollectionStore<TCollection> {
  readonly name: string;
  protected coll: MongoCollection<Document>;
  protected meta: MongoCollection<MetaDocument>;
  protected versionField: string;
  protected ready?: Promise<{ state: StoreState; startAt?: Timestamp }>;
  protected listeners: Set<(event: StoreEvent<TCollection>) => void> = new Set();
  protected stream?: ChangeStream<Document>;
  protected resumeToken?: unknown;
  protected closed = false;
  /** States of documents before they were changed by someone else. Needed once the change got its version. */
  protected outside: Map<string, Document | undefined> = new Map();

  constructor(public readonly options: MongoStoreOptions<TCollection>) {
    const db = options.client.db(options.db);
    this.name = options.name ?? options.collection.domain;
    this.coll = db.collection(this.name);
    this.meta = db.collection<MetaDocument>(options.metaCollection ?? 'cross-state.meta');
    this.versionField = options.versionField ?? '_v';
  }

  ///////////////////////////////////////////////////////////////////////////////
  // Setup
  ///////////////////////////////////////////////////////////////////////////////

  protected init(): Promise<{ state: StoreState; startAt?: Timestamp }> {
    this.ready ??= (async () => {
      const db = this.options.client.db(this.options.db);

      if (this.options.setup ?? true) {
        await db.createCollection(this.name).catch((error) => {
          // 48: NamespaceExists
          if (error?.code !== 48) {
            throw error;
          }
        });
        await this.coll.createIndex({ [this.versionField]: 1 });
        // Needs more rights than reading and writing. If the user lacks them, the collection has to be prepared - which is checked below.
        await db
          .command({ collMod: this.name, changeStreamPreAndPostImages: { enabled: true } })
          .catch(() => undefined);
      }

      // The state of a document before it was changed tells, which queries it has left. Without it, changes can not be forwarded correctly.
      const [info] = await db.listCollections({ name: this.name }, { nameOnly: false }).toArray();
      const options = (info as { options?: Document } | undefined)?.options;

      if (!options?.changeStreamPreAndPostImages?.enabled) {
        throw new Error(
          `MongoStore: Pre- and post-images are not enabled for the collection "${this.name}", and the database user is not allowed to enable them. ` +
            `Enable them once with a user that is: db.runCommand({ collMod: "${this.name}", changeStreamPreAndPostImages: { enabled: true } })`,
        );
      }

      // Everything that happens after this point in time will be reported by the change stream
      const { operationTime } = await db.command({ ping: 1 });

      const meta = await this.meta.findOneAndUpdate(
        { _id: this.name },
        { $setOnInsert: { epoch: randomId(), seq: 0 } },
        { upsert: true, returnDocument: 'after' },
      );

      return {
        state: { epoch: meta!.epoch, seq: meta!.seq },
        startAt: operationTime as Timestamp | undefined,
      };
    })();

    return this.ready;
  }

  async getState(): Promise<StoreState> {
    if (this.ready) {
      await this.ready;
      const meta = await this.meta.findOne({ _id: this.name });
      return { epoch: meta!.epoch, seq: meta!.seq };
    }

    return (await this.init()).state;
  }

  /** Stop watching for changes. */
  async close(): Promise<void> {
    this.closed = true;
    this.listeners.clear();
    await this.stream?.close().catch(() => undefined);
  }

  ///////////////////////////////////////////////////////////////////////////////
  // Reading
  ///////////////////////////////////////////////////////////////////////////////

  protected toRecord(document: Document): StoreRecord<TCollection> {
    const { [this.versionField]: v, [DELETED]: _deleted, ...item } = document;

    if (this.options.collection.id !== '_id') {
      delete item._id;
    }

    return { item: item as GetParam<TCollection, 'item'>, v: typeof v === 'number' ? v : 0 };
  }

  protected toFilter(filter: GetParam<TCollection, 'query'>, since: number | null): Document {
    const cleaned = clean(filter) as Document;
    return since === null ? cleaned : { $and: [cleaned, { [this.versionField]: { $gt: since } }] };
  }

  async *list(
    filter: GetParam<TCollection, 'query'>,
    since: number | null,
  ): AsyncIterable<StoreRecord<TCollection>> {
    await this.init();

    const cursor = this.coll.find(this.toFilter(filter, since)).sort({ [this.versionField]: 1 });

    for await (const document of cursor) {
      yield this.toRecord(document);
    }
  }

  async *listVersions(
    filter: GetParam<TCollection, 'query'>,
  ): AsyncIterable<{ id: GetIdType<TCollection>; v: number }> {
    await this.init();

    const cursor = this.coll
      .find(this.toFilter(filter, null))
      .project({ _id: 1, [this.versionField]: 1 });

    for await (const document of cursor) {
      const v = document[this.versionField];
      yield { id: document._id, v: typeof v === 'number' ? v : 0 };
    }
  }

  async get(id: GetIdType<TCollection>): Promise<StoreRecord<TCollection> | null> {
    await this.init();

    const document = await this.coll.findOne({ _id: id });
    return document ? this.toRecord(document) : null;
  }

  ///////////////////////////////////////////////////////////////////////////////
  // Writing
  ///////////////////////////////////////////////////////////////////////////////

  /**
   * All writes are transactions that start with taking the next sequence number.
   * Since they all touch the same counter, they are executed one after another - so the order of sequence numbers is the order of changes.
   */
  protected async transaction<T>(
    action: (seq: number, session: ClientSession, abort: () => never) => Promise<T>,
  ): Promise<T | typeof ABORT> {
    await this.init();

    const abort = () => {
      throw ABORT;
    };

    try {
      return await this.options.client.withSession((session) =>
        session.withTransaction(async () => {
          const meta = await this.meta.findOneAndUpdate(
            { _id: this.name },
            { $inc: { seq: 1 } },
            { session, returnDocument: 'after' },
          );

          return action(meta!.seq, session, abort);
        }),
      );
    } catch (error) {
      if (error === ABORT) {
        return ABORT;
      }

      throw error;
    }
  }

  async put(
    item: GetParam<TCollection, 'item'>,
    options?: StoreWriteOptions,
  ): Promise<StoreChange<TCollection> | StoreConflict> {
    const id = item[this.options.collection.id];

    const change = await this.transaction(async (seq, session, abort) => {
      const old = await this.coll.findOne({ _id: id }, { session });
      const oldRecord = old ? this.toRecord(old) : null;

      if (options?.ifVersion !== undefined && (oldRecord?.v ?? null) !== options.ifVersion) {
        return abort();
      }

      await this.coll.replaceOne(
        { _id: id },
        { ...item, _id: id, [this.versionField]: seq },
        { upsert: true, session },
      );

      return { seq, id, old: oldRecord, new: { item, v: seq } } as StoreChange<TCollection>;
    });

    return change === ABORT ? { conflict: true } : change;
  }

  async delete(
    id: GetIdType<TCollection>,
    options?: StoreWriteOptions,
  ): Promise<StoreChange<TCollection> | StoreConflict | null> {
    let conflict = false;

    const change = await this.transaction(async (seq, session, abort) => {
      const old = await this.coll.findOne({ _id: id }, { session });

      if (!old) {
        return abort();
      }

      const oldRecord = this.toRecord(old);

      if (options?.ifVersion !== undefined && oldRecord.v !== options.ifVersion) {
        conflict = true;
        return abort();
      }

      // The document leaves with the sequence number of its deletion, so everyone who watches can tell when it happened
      await this.coll.updateOne(
        { _id: id },
        { $set: { [this.versionField]: seq, [DELETED]: true } },
        { session },
      );
      await this.coll.deleteOne({ _id: id }, { session });

      return { seq, id, old: oldRecord, new: null } as StoreChange<TCollection>;
    });

    return change === ABORT ? (conflict ? { conflict: true } : null) : change;
  }

  ///////////////////////////////////////////////////////////////////////////////
  // Watching
  ///////////////////////////////////////////////////////////////////////////////

  watch(listener: (event: StoreEvent<TCollection>) => void): () => void {
    this.listeners.add(listener);

    if (this.listeners.size === 1 && !this.stream) {
      void this.openStream();
    }

    return () => {
      this.listeners.delete(listener);
    };
  }

  protected emit(event: StoreEvent<TCollection>): void {
    for (const listener of Array.from(this.listeners)) {
      listener(event);
    }
  }

  protected async openStream(): Promise<void> {
    try {
      const { startAt } = await this.init();

      if (this.closed) {
        return;
      }

      const stream = (this.stream = this.coll.watch([], {
        fullDocument: 'whenAvailable',
        fullDocumentBeforeChange: 'whenAvailable',
        ...(this.resumeToken
          ? { resumeAfter: this.resumeToken }
          : startAt
            ? { startAtOperationTime: startAt }
            : {}),
      }));

      // Changes are processed one after another, even though some need to talk to the database
      let queue = Promise.resolve();

      stream.on('change', (event) => {
        queue = queue
          .then(() => this.onChange(event))
          .catch((error) => this.options.onError?.(error));
      });

      stream.on('error', (error) => {
        if (this.closed || this.stream !== stream) {
          return;
        }

        this.options.onError?.(error);
        this.stream = undefined;
        void stream.close().catch(() => undefined);

        // History might have been lost. Start from now and let everyone revalidate.
        this.resumeToken = undefined;
        this.ready = undefined;
        this.emit('reset');
        setTimeout(() => void this.openStream(), 1000);
      });
    } catch (error) {
      this.options.onError?.(error);

      if (!this.closed) {
        this.ready = undefined;
        setTimeout(() => void this.openStream(), 1000);
      }
    }
  }

  protected async onChange(event: ChangeStreamDocument<Document>): Promise<void> {
    this.resumeToken = event._id;

    switch (event.operationType) {
      case 'insert':
      case 'replace':
      case 'update': {
        const document = event.fullDocument;
        const before =
          'fullDocumentBeforeChange' in event ? event.fullDocumentBeforeChange : undefined;
        const key = simpleHash(event.documentKey._id);

        if (!document) {
          // Without the document, there is no telling what has happened
          this.emit('reset');
          return;
        }

        if (document[DELETED]) {
          // First half of a delete. The second half follows.
          return;
        }

        const v: unknown = document[this.versionField];

        if (typeof v !== 'number' || (before && before[this.versionField] === v)) {
          // Changed by someone who does not know about versions. Give the change a version, which leads to another event.
          if (!this.outside.has(key)) {
            this.outside.set(key, before);
          }

          await this.adopt(event.documentKey._id, v);
          return;
        }

        // If this is the event for a version we have given, the interesting state is the one before the original change.
        const old = this.outside.has(key) ? this.outside.get(key) : before;
        this.outside.delete(key);

        this.emit({
          seq: v,
          id: event.documentKey._id,
          old: old ? this.toRecord(old) : null,
          new: this.toRecord(document),
        });

        if (!old && event.operationType !== 'insert') {
          // Without the previous state, nobody can tell which queries the document has left. So clients have to find out themselves.
          this.emit('reset');
        }
        break;
      }

      case 'delete': {
        const before = event.fullDocumentBeforeChange;
        this.outside.delete(simpleHash(event.documentKey._id));

        if (before?.[DELETED]) {
          this.emit({
            seq: before[this.versionField],
            id: event.documentKey._id,
            old: this.toRecord(before),
            new: null,
          });
          return;
        }

        if (!before) {
          // Deleted by someone else and we don't know what it was. So we can't tell who had it.
          this.emit('reset');
          return;
        }

        // Deleted by someone who does not know about versions.
        const meta = await this.meta.findOneAndUpdate(
          { _id: this.name },
          { $inc: { seq: 1 } },
          { returnDocument: 'after' },
        );

        this.emit({
          seq: meta!.seq,
          id: event.documentKey._id,
          old: this.toRecord(before),
          new: null,
        });
        break;
      }

      case 'drop':
      case 'rename':
      case 'dropDatabase':
      case 'invalidate': {
        this.emit('reset');
        break;
      }
    }
  }

  /** Give a document that was changed from outside the next version - unless another server was faster. */
  protected async adopt(id: unknown, observed: unknown): Promise<void> {
    await this.transaction(async (seq, session, abort) => {
      const result = await this.coll.updateOne(
        {
          _id: id as any,
          [this.versionField]: typeof observed === 'number' ? observed : { $exists: false },
        },
        { $set: { [this.versionField]: seq } },
        { session },
      );

      if (result.matchedCount === 0) {
        abort();
      }
    });
  }
}
