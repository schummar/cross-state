import type { Collection } from '@collection/collection';
import { randomId } from '@collection/randomId';
import type {
  CollectionStore,
  StoreChange,
  StoreConflict,
  StoreEvent,
  StoreRecord,
  StoreState,
  StoreUnchanged,
  StoreWrite,
  StoreWriteOptions,
  StoreWriteResult,
} from '@collection/store';
import { stripUndefined } from '@collection/store';
import type { GetIdType, GetParam } from '@collection/types';
import { deepEqual } from '@lib/equals';
import { simpleHash } from '@lib/hash';
import { isPlainObject } from '@lib/helpers';
import type {
  ChangeStream,
  ChangeStreamDocument,
  AnyBulkWriteOperation,
  ClientSession,
  Collection as MongoCollection,
  Db,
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
  /** How many writes of a batch (`writeMany`) go into one transaction. Larger batches are split.
   * @default 1000
   */
  batchSize?: number;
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
    const db = this.db();
    this.name = options.name ?? options.collection.domain;
    this.coll = db.collection(this.name);
    this.meta = db.collection<MetaDocument>(options.metaCollection ?? 'cross-state.meta');
    this.versionField = options.versionField ?? '_v';
  }

  ///////////////////////////////////////////////////////////////////////////////
  // Setup
  ///////////////////////////////////////////////////////////////////////////////

  /**
   * The store reads its own writes and writes in transactions, so it always talks to the primary - whatever the client's read preference is.
   * `undefined` fields are left out instead of being stored as null.
   */
  protected db(): Db {
    return this.options.client.db(this.options.db, {
      readPreference: 'primary',
      ignoreUndefined: true,
    });
  }

  protected init(): Promise<{ state: StoreState; startAt?: Timestamp }> {
    this.ready ??= (async () => {
      const db = this.db();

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

      if (meta) {
        return { epoch: meta.epoch, seq: meta.seq };
      }

      // The meta document is gone, e.g. because the database was dropped. Start over with a new epoch.
      this.ready = undefined;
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

    // `$eq`, so an id is never taken for an expression - whatever it looks like
    const document = await this.coll.findOne({ _id: { $eq: id } });
    return document ? this.toRecord(document) : null;
  }

  async getMany(
    ids: readonly GetIdType<TCollection>[],
  ): Promise<(StoreRecord<TCollection> | null)[]> {
    await this.init();

    const records = new Map<string, StoreRecord<TCollection>>();

    for await (const document of this.coll.find({ _id: { $in: ids as any[] } })) {
      records.set(simpleHash(document._id), this.toRecord(document));
    }

    return ids.map((id) => records.get(simpleHash(id)) ?? null);
  }

  ///////////////////////////////////////////////////////////////////////////////
  // Writing
  ///////////////////////////////////////////////////////////////////////////////

  /**
   * All writes are transactions that take their sequence numbers from a counter.
   * Since they all touch the same counter, they are executed one after another - so the order of sequence numbers is the order of changes.
   * Writes that turn out to change nothing don't take a sequence number - and don't block the counter.
   */
  protected async transaction<T>(
    action: (
      session: ClientSession,
      /** Takes `count` sequence numbers and returns the first of them. */
      takeSeq: (count?: number) => Promise<number>,
      abort: () => never,
    ) => Promise<T>,
  ): Promise<T | typeof ABORT> {
    await this.init();

    const abort = () => {
      throw ABORT;
    };

    try {
      return await this.options.client.withSession((session) =>
        session.withTransaction(
          async () => {
            const takeSeq = async (count = 1) => {
              const meta = await this.meta.findOneAndUpdate(
                { _id: this.name },
                { $inc: { seq: count } },
                { session, returnDocument: 'after' },
              );

              if (!meta) {
                // Recreated with a new epoch on the next access
                this.ready = undefined;
                throw new Error(
                  `MongoStore: The meta document of "${this.name}" in "${this.meta.collectionName}" is missing - was the database dropped? ` +
                    `It is created again with a new epoch: Retry the write.`,
                );
              }

              return meta.seq - count + 1;
            };

            return action(session, takeSeq, abort);
          },
          { readPreference: 'primary' },
        ),
      );
    } catch (error) {
      if (error === ABORT) {
        return ABORT;
      }

      throw error;
    }
  }

  protected toDocument(item: GetParam<TCollection, 'item'>, v: number): Document {
    const id = item[this.options.collection.id];
    const document: Document = { ...stripUndefined(item), _id: id, [this.versionField]: v };
    // Reserved: A document with it would be taken for one that is being deleted
    delete document[DELETED];
    return document;
  }

  async put(
    item: GetParam<TCollection, 'item'>,
    options?: StoreWriteOptions,
  ): Promise<
    StoreChange<TCollection> | StoreConflict | StoreUnchanged<GetParam<TCollection, 'item'>>
  > {
    const [result] = await this.writeMany([{ type: 'put', item, options }]);
    return result as Exclude<StoreWriteResult<TCollection>, null>;
  }

  async delete(
    id: GetIdType<TCollection>,
    options?: StoreWriteOptions,
  ): Promise<StoreChange<TCollection> | StoreConflict | null> {
    const [result] = await this.writeMany([{ type: 'delete', id, options }]);
    return result as StoreChange<TCollection> | StoreConflict | null;
  }

  /** Writes in one transaction per `batchSize` writes: one read for all items, one block of sequence numbers, one bulk write. */
  async writeMany(
    writes: readonly StoreWrite<TCollection>[],
  ): Promise<StoreWriteResult<TCollection>[]> {
    const batchSize = Math.max(1, this.options.batchSize ?? 1000);
    const results: StoreWriteResult<TCollection>[] = [];

    for (let index = 0; index < writes.length; index += batchSize) {
      results.push(...(await this.writeBatch(writes.slice(index, index + batchSize))));
    }

    return results;
  }

  protected async writeBatch(
    writes: readonly StoreWrite<TCollection>[],
  ): Promise<StoreWriteResult<TCollection>[]> {
    const idField = this.options.collection.id;
    const idOf = (write: StoreWrite<TCollection>) =>
      write.type === 'put' ? write.item[idField] : write.id;

    const result = await this.transaction(async (session, takeSeq) => {
      const current = new Map<string, StoreRecord<TCollection> | null>();
      const ids = writes.map(idOf);

      if (ids.length === 1) {
        const document = await this.coll.findOne({ _id: { $eq: ids[0] } }, { session });
        if (document) {
          current.set(simpleHash(document._id), this.toRecord(document));
        }
      } else {
        for await (const document of this.coll.find({ _id: { $in: ids } }, { session })) {
          current.set(simpleHash(document._id), this.toRecord(document));
        }
      }

      // Decide what each write does, as if they were executed one after another
      const planned: {
        index: number;
        old: StoreRecord<TCollection> | null;
        write: StoreWrite<TCollection>;
      }[] = [];
      const results: StoreWriteResult<TCollection>[] = [];

      for (const [index, write] of writes.entries()) {
        const key = simpleHash(idOf(write));
        const old = current.get(key) ?? null;
        const ifVersion = write.options?.ifVersion;

        if (write.type === 'put') {
          if (ifVersion !== undefined && (old?.v ?? null) !== ifVersion) {
            results.push({ conflict: true });
            continue;
          }

          const item = stripUndefined(write.item);

          if (write.options?.skipUnchanged && old && deepEqual(old.item, item)) {
            results.push({ unchanged: true, record: old });
            continue;
          }

          planned.push({ index, old, write: { ...write, item } });
          current.set(key, { item, v: 0 });
        } else {
          if (!old) {
            results.push(null);
            continue;
          }

          if (ifVersion !== undefined && old.v !== ifVersion) {
            results.push({ conflict: true });
            continue;
          }

          planned.push({ index, old, write });
          current.set(key, null);
        }

        results.push(null);
      }

      if (planned.length === 0) {
        return results;
      }

      let seq = await takeSeq(planned.length);
      const operations: AnyBulkWriteOperation<Document>[] = [];
      const versions = new Map<string, number>();

      for (const { index, old, write } of planned) {
        const id = idOf(write);
        const key = simpleHash(id);
        // Writes of the same batch build on each other
        const oldRecord =
          old && versions.has(key) ? { item: old.item, v: versions.get(key)! } : old;
        const v = seq++;

        if (write.type === 'put') {
          operations.push({
            replaceOne: {
              filter: { _id: { $eq: id } },
              replacement: this.toDocument(write.item, v),
              upsert: true,
            },
          });
          results[index] = { seq: v, id, old: oldRecord, new: { item: write.item, v } };
          versions.set(key, v);
        } else {
          // The document leaves with the sequence number of its deletion, so everyone who watches can tell when it happened
          operations.push(
            {
              updateOne: {
                filter: { _id: { $eq: id } },
                update: { $set: { [this.versionField]: v, [DELETED]: true } },
              },
            },
            { deleteOne: { filter: { _id: { $eq: id } } } },
          );
          results[index] = { seq: v, id, old: oldRecord, new: null };
          versions.delete(key);
        }
      }

      const [single] = operations;

      if (operations.length === 1 && single && 'replaceOne' in single) {
        const { filter, replacement, upsert } = single.replaceOne;
        await this.coll.replaceOne(filter, replacement, { session, upsert });
      } else {
        await this.coll.bulkWrite(operations, { session, ordered: true });
      }
      return results;
    });

    return result === ABORT ? writes.map(() => ({ conflict: true })) : result;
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
    await this.transaction(async (session, takeSeq, abort) => {
      const seq = await takeSeq();
      const result = await this.coll.updateOne(
        {
          _id: { $eq: id as any },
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
