export interface ChangeRecord<TItem> {
  item: TItem;
  v: number;
}

/** A single change of an item. `seq` is the collection wide sequence number that the change was assigned. */
export interface Change<TItem = unknown> {
  seq: number;
  id: unknown;
  /** State before the change. null if the item did not exist. */
  old: ChangeRecord<TItem> | null;
  /** State after the change. null if the item was deleted. */
  new: ChangeRecord<TItem> | null;
}

/**
 * What the log keeps of a change: enough to tell a client what the item looks like now.
 * The state before the change is not kept - it is only needed while the change is passed on, and would double the memory the log needs.
 */
export interface LogEntry<TItem = unknown> {
  seq: number;
  id: unknown;
  new: ChangeRecord<TItem> | null;
  /** What is kept of the state before the change (see `ChangelogOptions.keepOld`). null if the item did not exist. */
  old: unknown;
  /** Estimated size in bytes */
  size: number;
}

export interface ChangelogOptions<TItem> {
  /** How much memory (estimated) the kept changes may take at most. */
  maxBytes?: number;
  /** What to keep of the state before a change. By default nothing (undefined). */
  keepOld?: (old: ChangeRecord<TItem>) => unknown;
}

/**
 * Bounded, in-memory log of the most recent changes. Used to catch up clients after short gaps.
 * Changes may arrive out of order (e.g. via a backplane). The log only vouches for the gapless range `start..end`.
 */
export class Changelog<TItem = unknown> {
  /** Gapless, ordered by seq. Entries before `head` have been dropped already. */
  protected entries: (LogEntry<TItem> | undefined)[] = [];
  protected head = 0;
  protected bytes = 0;
  /** Changes that arrived early. Waiting for the gap before them to be filled. */
  protected pending: Map<number, Change<TItem>> = new Map();

  /**
   * @param size How many changes are kept at most.
   * @param endSeq The sequence number of the latest change that happened before the log was created.
   */
  constructor(
    public readonly size: number,
    protected endSeq: number = 0,
    public readonly options: ChangelogOptions<TItem> = {},
  ) {}

  get maxBytes(): number {
    return this.options.maxBytes ?? Infinity;
  }

  /** All changes with `start <= seq <= end` are known. */
  get start(): number {
    return this.endSeq - this.length + 1;
  }

  /** Watermark: All changes up to and including this sequence number have been seen. */
  get end(): number {
    return this.endSeq;
  }

  /** Number of changes that are kept */
  get length(): number {
    return this.entries.length - this.head;
  }

  /** Estimated memory that the kept changes take */
  get byteSize(): number {
    return this.bytes;
  }

  get hasGap(): boolean {
    return this.pending.size > 0;
  }

  get pendingSize(): number {
    return this.pending.size;
  }

  /** @returns the changes that have become part of the gapless range by this call, in order. */
  add(change: Change<TItem>): Change<TItem>[] {
    if (change.seq <= this.endSeq) {
      return [];
    }

    if (change.seq > this.endSeq + 1) {
      this.pending.set(change.seq, change);
      return [];
    }

    const added: Change<TItem>[] = [];
    let next: Change<TItem> | undefined = change;

    while (next) {
      added.push(next);
      this.endSeq = next.seq;
      this.pending.delete(next.seq);
      this.keep(next);
      next = this.pending.get(this.endSeq + 1);
    }

    return added;
  }

  protected keep(change: Change<TItem>): void {
    if (this.size <= 0) {
      return;
    }

    const old = change.old ? this.options.keepOld?.(change.old) : null;
    const size =
      48 +
      estimateSize(change.id) +
      (change.new ? estimateSize(change.new.item) : 0) +
      (old ? estimateSize(old) : 0);

    if (size > this.maxBytes) {
      // Can't be kept. Neither can anything before it, since the log has to be gapless.
      this.clear();
      return;
    }

    this.entries.push({ seq: change.seq, id: change.id, new: change.new, old, size });
    this.bytes += size;

    while (this.length > this.size || this.bytes > this.maxBytes) {
      this.bytes -= this.entries[this.head]!.size;
      this.entries[this.head++] = undefined;
    }

    // Drop the empty slots now and then, rather than shifting the array for every change
    if (this.head > 1024 && this.head * 2 > this.entries.length) {
      this.entries = this.entries.slice(this.head);
      this.head = 0;
    }
  }

  protected clear(): void {
    this.entries = [];
    this.head = 0;
    this.bytes = 0;
  }

  /** Give up waiting for missing changes: Drop everything and continue after `seq`. */
  reset(seq: number = Math.max(this.endSeq, ...this.pending.keys())): void {
    this.clear();
    this.pending.clear();
    this.endSeq = seq;
  }

  /** @returns all changes after `seq` - or null if the log does not reach back that far. */
  since(seq: number): LogEntry<TItem>[] | null {
    if (seq > this.endSeq || seq < this.start - 1) {
      return null;
    }

    return this.entries.slice(this.head + seq - this.start + 1) as LogEntry<TItem>[];
  }
}

/**
 * Roughly how many bytes a value takes in memory - close to the length of its JSON. Cheap enough to be done for every change.
 */
export function estimateSize(value: unknown, depth = 0): number {
  switch (typeof value) {
    case 'string':
      return value.length + 2;

    case 'number':
    case 'bigint':
      return 8;

    case 'boolean':
      return 4;

    case 'object':
      break;

    default:
      return 0;
  }

  if (value === null || value instanceof Date) {
    return 8;
  }

  if (depth > 64) {
    return 0;
  }

  let size = 2;

  if (Array.isArray(value)) {
    for (const entry of value) {
      size += estimateSize(entry, depth + 1) + 1;
    }
  } else if (value instanceof Map || value instanceof Set) {
    for (const entry of value) {
      size += estimateSize(entry, depth + 1) + 1;
    }
  } else {
    for (const key in value) {
      if (Object.prototype.hasOwnProperty.call(value, key)) {
        size += key.length + 4 + estimateSize((value as Record<string, unknown>)[key], depth + 1);
      }
    }
  }

  return size;
}
