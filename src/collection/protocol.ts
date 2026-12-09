import type { ChangeOp } from '@collection/changes';
/** Position in the change sequence of a collection. `epoch` identifies the lifetime of the sequence: When it changes, sequence numbers are not comparable anymore. */
export type Cursor = [epoch: string, seq: number];

/** Mutation id. `n` is strictly increasing per client. */
export type MutationId = [clientId: string, n: number];

export type DigestMode = 'version' | 'content';

/** Order independent fingerprint of the set of items matching a query. */
export type Digest = [mode: DigestMode, count: number, hash: string];

export type DiffEntry = [id: unknown, v: number, contentHash?: string];

export type RejectReason = 'invalid' | 'forbidden' | 'conflict' | 'error';

export type CollectionUpMessage =
  /**
   * Start syncing a query. `cursor` is the last known position for that query.
   * `verify` makes the server skip its changelog and send a fingerprint to compare with:
   * - true: The server works it out from the store. Finds everything, also changes that the server has not noticed.
   * - 'cached': The server may use a fingerprint that it keeps up to date itself. Enough to check the client's state.
   */
  | [op: 'enable', key: string, query: unknown, cursor: Cursor | null, verify?: boolean | 'cached']
  | [op: 'disable', key: string]
  /** Second step of the revalidation: Hashes of all buckets of local items matching the query. */
  | [op: 'reconcile', key: string, bucketHashes: string[]]
  /** Third step of the revalidation: Request the current state of specific items. */
  | [op: 'pull', key: string, ids: unknown[]]
  /** Request the current state of items, e.g. because a `patch` did not fit the local state. Answered with `update` or `remove` per item. */
  | [op: 'fetch', ids: unknown[]]
  /**
   * `conditional`: Only apply the change if the item still has `baseVersion` - whatever the write policy of the server is.
   * A client has at most one unconfirmed change per item on its way, so `baseVersion` is always a version that the server has assigned.
   */
  | [
      op: 'put',
      mutationId: MutationId,
      item: unknown,
      baseVersion: number | null,
      conditional?: boolean,
    ]
  /** Partial update: Only the given fields of the item are changed. Fails with 'conflict' if the item does not exist. */
  | [
      op: 'update',
      mutationId: MutationId,
      changes: { id: unknown; ops: ChangeOp[] },
      baseVersion: number | null,
      conditional?: boolean,
    ]
  | [
      op: 'delete',
      mutationId: MutationId,
      id: unknown,
      baseVersion: number | null,
      conditional?: boolean,
    ];

export type CollectionDownMessage =
  /** Sent before anything else if the client's position belongs to another epoch (or is unknown): Versions the client knows are worthless. */
  | [op: 'epoch', epoch: string]
  | [op: 'update', item: unknown, v: number]
  /** Only what has changed: Applies to the item in version `baseV` and results in version `v`. Sent instead of `update` when it is smaller. */
  | [op: 'patch', id: unknown, ops: ChangeOp[], v: number, baseV: number]
  /**
   * The item was deleted or does not match any of the connection's queries anymore.
   * States of the item that are older than `tombstone` are ignored from now on.
   * @default tombstone = seq
   */
  | [op: 'remove', id: unknown, seq: number, tombstone?: number]
  /** The server has sent everything it knows for the query. If a digest is present, the client has to compare it with its local state. */
  | [op: 'init', key: string, cursor: Cursor, digest: Digest | null]
  /** Response to `reconcile`: The server's entries of all buckets whose hashes did not match. */
  | [
      op: 'diff',
      key: string,
      bucketCount: number,
      buckets: [index: number, entries: DiffEntry[]][],
      cursor: Cursor,
    ]
  /** Watermark: Everything up to `seq` has been sent for all initialized queries. */
  | [op: 'seq', seq: number]
  | [op: 'ack', mutationId: MutationId, v: number | null]
  | [op: 'reject', mutationId: MutationId, reason: RejectReason, message?: string]
  /** The server can't guarantee that all changes were delivered. Clients revalidate all queries. */
  | [op: 'resync', key?: string]
  | [op: 'error', key: string, message: string];
