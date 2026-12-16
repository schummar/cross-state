import { decodeFromString, encodeToString } from '@collection/codec';
import type { Collection } from '@collection/collection';
import { isOperators, matchesUntyped } from '@collection/filter';
import { randomId } from '@collection/randomId';
import type {
  CollectionStore,
  StoreChange,
  StoreConflict,
  StoreRecord,
  StoreState,
  StoreUnchanged,
  StoreWrite,
  StoreWriteOptions,
  StoreWriteResult,
} from '@collection/store';
import type { GetIdType, GetParam } from '@collection/types';
import { deepEqual } from '@lib/equals';
import { simpleHash } from '@lib/hash';

type SqlValue = string | number | bigint | null;

/** The part of a prepared statement that is used. `node:sqlite`'s `StatementSync` and `better-sqlite3`'s statements fit. */
export interface SqliteStatement {
  run(...params: SqlValue[]): unknown;
  get(...params: SqlValue[]): unknown;
  all(...params: SqlValue[]): unknown[];
}

/** The part of a synchronous SQLite connection that is used. `node:sqlite`'s `DatabaseSync` and `better-sqlite3`'s `Database` fit. */
export interface SqliteDatabase {
  exec(sql: string): unknown;
  prepare(sql: string): SqliteStatement;
}

export interface SqliteStoreOptions<TCollection extends Collection> {
  collection: TCollection;
  /** A synchronous connection, e.g. `new DatabaseSync(path)` from `node:sqlite`. Writes of this store run in a savepoint on it. */
  db: SqliteDatabase;
  /** Name of the table that holds the items.
   * @default the domain of the collection, with everything but letters, digits and `_` replaced by `_`
   */
  table?: string;
  /** Name of the table that holds epoch and sequence of every store in the database.
   * @default 'cross_state_meta'
   */
  metaTable?: string;
  /**
   * Fields (dot notation for nested ones) that get a column and an index of their own, so filters on them are answered by SQLite
   * instead of reading every item. Only for fields that hold strings, numbers, booleans, Dates or nothing - other values are refused when written.
   * Everything else in a filter is still checked for each item that SQLite returns, so the results are the same either way.
   */
  indexes?: readonly string[];
  /** How many items are read from SQLite at a time when listing.
   * @default 1000
   */
  pageSize?: number;
}

interface Row {
  id: string;
  v: number;
  data: string;
}

interface Pushdown {
  sql: string;
  params: SqlValue[];
  /** Whether SQLite answers the condition exactly - so items don't have to be checked again. */
  exact: boolean;
}

function quote(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

function getPath(item: unknown, path: string): unknown {
  let value = item;

  for (const key of path.split('.')) {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      return undefined;
    }

    value = (value as Record<string, unknown>)[key];
  }

  return value;
}

/** The value of an indexed field as SQLite keeps it. Dates and booleans become numbers: comparing them is still right, filters are checked again in that case. */
function columnValue(value: unknown, field: string): SqlValue {
  if (value === undefined || value === null) {
    return null;
  }

  if (typeof value === 'string' || typeof value === 'bigint') {
    return value;
  }

  if (typeof value === 'number') {
    return Number.isNaN(value) ? null : value;
  }

  if (typeof value === 'boolean') {
    return value ? 1 : 0;
  }

  if (value instanceof Date) {
    return value.getTime();
  }

  throw new TypeError(
    `SqliteStore: the indexed field "${field}" may only hold strings, numbers, booleans, Dates or nothing`,
  );
}

/** A filter value that can be compared with a column. undefined if it can't be used for SQL. */
function operand(value: unknown): { value: SqlValue; exact: boolean } | undefined {
  if (typeof value === 'string') {
    return { value, exact: true };
  }

  if (typeof value === 'number' && !Number.isNaN(value)) {
    return { value, exact: false };
  }

  if (typeof value === 'boolean') {
    return { value: value ? 1 : 0, exact: false };
  }

  if (value instanceof Date) {
    return { value: value.getTime(), exact: false };
  }

  return undefined;
}

/**
 * Keeps the items of a collection in a SQLite table - one row per item, the item as JSON, plus a column for each of `indexes`.
 *
 * - Synchronous: Every call runs to its end before anything else can happen, so no two writes of the process interleave.
 * - The sequence is kept in `metaTable`, in the same transaction as the items: A database that is restored from a backup brings the sequence along.
 * - Only this store may write the table. Changes from elsewhere are not noticed - call `resync()` on the server collection after such changes.
 * - One connection per process: Several processes writing the same table would need a backplane.
 */
export class SqliteStore<
  const TCollection extends Collection,
> implements CollectionStore<TCollection> {
  readonly table: string;
  protected meta: string;
  protected name: string;
  protected columns: { field: string; column: string }[];
  protected epoch!: string;
  protected seq!: number;
  protected statements: Map<string, SqliteStatement> = new Map();
  protected savepoint: number = 0;

  constructor(public readonly options: SqliteStoreOptions<TCollection>) {
    this.name = options.collection.domain;
    this.table = options.table ?? options.collection.domain.replaceAll(/[^A-Za-z0-9_]/g, '_');
    this.meta = options.metaTable ?? 'cross_state_meta';
    this.columns = (options.indexes ?? []).map((field, index) => ({
      field,
      column: `i${index}_${field.replaceAll(/[^A-Za-z0-9_]/g, '_')}`,
    }));
    this.setup();
  }

  protected setup(): void {
    const { db } = this.options;
    const table = quote(this.table);

    db.exec(
      `CREATE TABLE IF NOT EXISTS ${quote(this.meta)} (name TEXT PRIMARY KEY, epoch TEXT NOT NULL, seq INTEGER NOT NULL)`,
    );
    db.exec(
      `CREATE TABLE IF NOT EXISTS ${table} (key TEXT PRIMARY KEY, id TEXT NOT NULL, v INTEGER NOT NULL, data TEXT NOT NULL)`,
    );
    db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS ${quote(`${this.table}_v`)} ON ${table} (v)`);

    const existing = new Set(
      (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name),
    );
    const added = this.columns.filter(({ column }) => !existing.has(column));

    this.transaction(() => {
      for (const { column } of added) {
        db.exec(`ALTER TABLE ${table} ADD COLUMN ${quote(column)}`);
      }

      // Fill new columns for the items that are there already
      if (added.length > 0) {
        const update = db.prepare(
          `UPDATE ${table} SET ${added.map(({ column }) => `${quote(column)} = ?`).join(', ')} WHERE key = ?`,
        );

        for (const row of db.prepare(`SELECT key, data FROM ${table}`).all() as {
          key: string;
          data: string;
        }[]) {
          const item = decodeFromString(row.data);
          update.run(
            ...added.map(({ field }) => columnValue(getPath(item, field), field)),
            row.key,
          );
        }
      }

      for (const { column } of this.columns) {
        db.exec(
          `CREATE INDEX IF NOT EXISTS ${quote(`${this.table}_${column}`)} ON ${table} (${quote(column)}, v)`,
        );
      }

      const state = db
        .prepare(`SELECT epoch, seq FROM ${quote(this.meta)} WHERE name = ?`)
        .get(this.name) as { epoch: string; seq: number } | undefined;

      if (state) {
        this.epoch = state.epoch;
        this.seq = Number(state.seq);
      } else {
        this.epoch = randomId();
        this.seq = Number(
          (db.prepare(`SELECT max(v) AS v FROM ${table}`).get() as { v: number | null }).v ?? 0,
        );
        db.prepare(`INSERT INTO ${quote(this.meta)} (name, epoch, seq) VALUES (?, ?, ?)`).run(
          this.name,
          this.epoch,
          this.seq,
        );
      }
    });
  }

  protected statement(sql: string): SqliteStatement {
    let statement = this.statements.get(sql);

    if (!statement) {
      statement = this.options.db.prepare(sql);
      this.statements.set(sql, statement);
    }

    return statement;
  }

  /** Runs in a savepoint: a transaction of its own, or a part of one the caller has opened. */
  protected transaction<T>(action: () => T): T {
    const name = `cross_state_${this.savepoint++}`;
    const { db } = this.options;
    const seq = this.seq;

    db.exec(`SAVEPOINT ${name}`);

    try {
      const result = action();
      db.exec(`RELEASE ${name}`);
      return result;
    } catch (error) {
      this.seq = seq;
      db.exec(`ROLLBACK TO ${name}`);
      db.exec(`RELEASE ${name}`);
      throw error;
    } finally {
      this.savepoint--;
    }
  }

  protected key(id: GetIdType<TCollection>): string {
    return simpleHash(id);
  }

  protected toRecord(row: Row): StoreRecord<TCollection> {
    return { item: decodeFromString(row.data) as GetParam<TCollection, 'item'>, v: Number(row.v) };
  }

  /** Translates what SQLite can answer of a filter into a condition. Everything else is left for the check of each item. */
  protected pushdown(filter: object): Pushdown {
    const parts: string[] = [];
    const params: SqlValue[] = [];
    let exact = true;

    for (const [key, condition] of Object.entries(filter)) {
      if (condition === undefined) {
        continue;
      }

      if (key === '$and') {
        for (const part of condition as object[]) {
          const inner = this.pushdown(part);
          if (inner.sql) {
            parts.push(inner.sql);
            params.push(...inner.params);
          }
          exact &&= inner.exact;
        }
        continue;
      }

      if (key === '$or') {
        const inner = (condition as object[]).map((part) => this.pushdown(part));

        if (inner.length > 0 && inner.every((part) => part.sql)) {
          parts.push(`(${inner.map((part) => `(${part.sql})`).join(' OR ')})`);
          params.push(...inner.flatMap((part) => part.params));
          exact &&= inner.every((part) => part.exact);
        } else {
          exact = false;
        }
        continue;
      }

      const column = this.columns.find((c) => c.field === key)?.column;

      if (!column) {
        exact = false;
        continue;
      }

      const operators: [string, unknown][] = isOperators(condition)
        ? Object.entries(condition)
        : [['$eq', condition]];

      for (const [operator, value] of operators) {
        if (value === undefined) {
          continue;
        }

        const sqlOperator = {
          $eq: '=',
          $gt: '>',
          $gte: '>=',
          $lt: '<',
          $lte: '<=',
        }[operator];

        if (sqlOperator) {
          const op = operand(value);

          // Strings are only compared for equality: SQLite orders them by bytes, JavaScript by UTF-16 code units
          if (!op || (sqlOperator !== '=' && typeof op.value === 'string')) {
            exact = false;
            continue;
          }

          parts.push(`${quote(column)} ${sqlOperator} ?`);
          params.push(op.value);
          exact &&= op.exact && sqlOperator === '=';
          continue;
        }

        if (operator === '$in' && Array.isArray(value)) {
          const ops = value.map(operand);

          if (ops.length > 0 && ops.every((op) => op !== undefined)) {
            parts.push(`${quote(column)} IN (${ops.map(() => '?').join(', ')})`);
            params.push(...ops.map((op) => op!.value));
            exact &&= ops.every((op) => op!.exact);
          } else {
            exact = false;
          }
          continue;
        }

        exact = false;
      }
    }

    return { sql: parts.join(' AND '), params, exact };
  }

  getState(): StoreState {
    return { epoch: this.epoch, seq: this.seq };
  }

  async *list(
    filter: GetParam<TCollection, 'query'>,
    since: number | null,
  ): AsyncIterable<StoreRecord<TCollection>> {
    const { sql, params, exact } = this.pushdown(filter);
    const pageSize = this.options.pageSize ?? 1000;
    const statement = this.statement(
      `SELECT id, v, data FROM ${quote(this.table)} WHERE v > ?${sql ? ` AND ${sql}` : ''} ORDER BY v LIMIT ?`,
    );
    let after = since ?? 0;

    for (;;) {
      const rows = statement.all(after, ...params, pageSize) as unknown as Row[];

      for (const row of rows) {
        const record = this.toRecord(row);

        if (exact || matchesUntyped(record.item, filter)) {
          yield record;
        }
      }

      if (rows.length < pageSize) {
        return;
      }

      after = Number(rows.at(-1)!.v);
      // Let others in between pages
      await Promise.resolve();
    }
  }

  async *listVersions(
    filter: GetParam<TCollection, 'query'>,
  ): AsyncIterable<{ id: GetIdType<TCollection>; v: number }> {
    const { sql, params, exact } = this.pushdown(filter);

    if (!exact) {
      for await (const record of this.list(filter, null)) {
        yield { id: record.item[this.options.collection.id], v: record.v };
      }
      return;
    }

    const rows = this.statement(
      `SELECT id, v FROM ${quote(this.table)}${sql ? ` WHERE ${sql}` : ''} ORDER BY v`,
    ).all(...params) as { id: string; v: number }[];

    for (const row of rows) {
      yield { id: decodeFromString(row.id) as GetIdType<TCollection>, v: Number(row.v) };
    }
  }

  get(id: GetIdType<TCollection>): StoreRecord<TCollection> | null {
    const row = this.statement(`SELECT id, v, data FROM ${quote(this.table)} WHERE key = ?`).get(
      this.key(id),
    ) as Row | undefined;

    return row ? this.toRecord(row) : null;
  }

  protected nextSeq(): number {
    this.seq++;
    this.statement(`UPDATE ${quote(this.meta)} SET seq = ? WHERE name = ?`).run(
      this.seq,
      this.name,
    );
    return this.seq;
  }

  protected putOne(
    item: GetParam<TCollection, 'item'>,
    options?: StoreWriteOptions,
  ): StoreChange<TCollection> | StoreConflict | StoreUnchanged<GetParam<TCollection, 'item'>> {
    const id = item[this.options.collection.id];
    const key = this.key(id);
    const oldRow = this.statement(`SELECT id, v, data FROM ${quote(this.table)} WHERE key = ?`).get(
      key,
    ) as Row | undefined;
    const old = oldRow ? this.toRecord(oldRow) : null;

    if (options?.ifVersion !== undefined && (old?.v ?? null) !== options.ifVersion) {
      return { conflict: true };
    }

    const data = encodeToString(item);

    if (options?.skipUnchanged && old && (oldRow!.data === data || deepEqual(old.item, item))) {
      return { unchanged: true, record: old };
    }

    const values = this.columns.map(({ field }) => columnValue(getPath(item, field), field));
    const v = this.nextSeq();
    const columns = this.columns.map(({ column }) => `, ${quote(column)}`).join('');
    const placeholders = this.columns.map(() => ', ?').join('');

    this.statement(
      `INSERT OR REPLACE INTO ${quote(this.table)} (key, id, v, data${columns}) VALUES (?, ?, ?, ?${placeholders})`,
    ).run(key, encodeToString(id), v, data, ...values);

    return { seq: v, id, old, new: { item, v } };
  }

  protected deleteOne(
    id: GetIdType<TCollection>,
    options?: StoreWriteOptions,
  ): StoreChange<TCollection> | StoreConflict | null {
    const key = this.key(id);
    const oldRow = this.statement(`SELECT id, v, data FROM ${quote(this.table)} WHERE key = ?`).get(
      key,
    ) as Row | undefined;

    if (!oldRow) {
      return null;
    }

    const old = this.toRecord(oldRow);

    if (options?.ifVersion !== undefined && old.v !== options.ifVersion) {
      return { conflict: true };
    }

    this.statement(`DELETE FROM ${quote(this.table)} WHERE key = ?`).run(key);

    return { seq: this.nextSeq(), id, old, new: null };
  }

  put(
    item: GetParam<TCollection, 'item'>,
    options?: StoreWriteOptions,
  ): StoreChange<TCollection> | StoreConflict | StoreUnchanged<GetParam<TCollection, 'item'>> {
    return this.transaction(() => this.putOne(item, options));
  }

  delete(
    id: GetIdType<TCollection>,
    options?: StoreWriteOptions,
  ): StoreChange<TCollection> | StoreConflict | null {
    return this.transaction(() => this.deleteOne(id, options));
  }

  /** All writes in one transaction. */
  writeMany(writes: readonly StoreWrite<TCollection>[]): StoreWriteResult<TCollection>[] {
    return this.transaction(() =>
      writes.map((write) =>
        write.type === 'put'
          ? this.putOne(write.item, write.options)
          : this.deleteOne(write.id, write.options),
      ),
    );
  }

  /** Items of the table, without a filter - for tests and maintenance. */
  count(): number {
    return Number(
      (this.statement(`SELECT count(*) AS n FROM ${quote(this.table)}`).get() as { n: number }).n,
    );
  }
}
