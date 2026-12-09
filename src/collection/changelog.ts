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

/** A change as the log keeps it */
export interface LogEntry<TItem = unknown> extends Change<TItem> {
  /** Estimated size in bytes - of the states before and after the change */
  size: number;
}

export interface ChangelogOptions {
  /** How much heap (estimated with `estimateHeapSize`) the kept changes may take at most. */
  maxBytes?: number;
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
  /** The items of the kept changes, with their size and how many changes hold them */
  protected held: WeakMap<object, { size: number; count: number }> = new WeakMap();
  /** Changes that arrived early. Waiting for the gap before them to be filled. */
  protected pending: Map<number, Change<TItem>> = new Map();

  /**
   * @param size How many changes are kept at most.
   * @param endSeq The sequence number of the latest change that happened before the log was created.
   */
  constructor(
    public readonly size: number,
    protected endSeq: number = 0,
    public readonly options: ChangelogOptions = {},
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

    // the entry itself, plus the { item, v } wrappers of both sides
    const size = 64 + estimateHeapSize(change.id) + (change.new ? 40 : 0) + (change.old ? 40 : 0);
    const items = this.retain(change.new?.item) + this.retain(change.old?.item);

    if (size + items > this.maxBytes) {
      // Can't be kept. Neither can anything before it, since the log has to be gapless.
      this.clear();
      return;
    }

    this.entries.push({ ...change, size });
    this.bytes += size;

    while (this.length > this.size || this.bytes > this.maxBytes) {
      const dropped = this.entries[this.head]!;
      this.bytes -= dropped.size;
      this.release(dropped.new?.item);
      this.release(dropped.old?.item);
      this.entries[this.head++] = undefined;
    }

    // Drop the empty slots now and then, rather than shifting the array for every change
    if (this.head > 1024 && this.head * 2 > this.entries.length) {
      this.entries = this.entries.slice(this.head);
      this.head = 0;
    }
  }

  /**
   * An item is part of the log now. The state of an item after one change is usually the very same object as its state before the next one:
   * It takes its memory once, so it is counted once - and measured once.
   * @returns the size of the item
   */
  protected retain(item: unknown): number {
    if (typeof item !== 'object' || item === null) {
      return 0;
    }

    let held = this.held.get(item);

    if (!held) {
      held = { size: estimateHeapSize(item), count: 0 };
      this.held.set(item, held);
    }

    if (held.count++ === 0) {
      this.bytes += held.size;
    }

    return held.size;
  }

  protected release(item: unknown): void {
    if (typeof item !== 'object' || item === null) {
      return;
    }

    const held = this.held.get(item);

    if (held && --held.count === 0) {
      this.bytes -= held.size;
      this.held.delete(item);
    }
  }

  protected clear(): void {
    this.entries = [];
    this.head = 0;
    this.bytes = 0;
    this.held = new WeakMap();
  }

  /** Give up waiting for missing changes: Drop everything and continue after `seq`. */
  reset(seq?: number): void {
    if (seq === undefined) {
      seq = this.endSeq;

      for (const pending of this.pending.keys()) {
        seq = Math.max(seq, pending);
      }
    }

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

/**
 * Roughly how many bytes of V8 heap a value takes (64-bit, without pointer compression, as in Node): object and array
 * headers, 8 bytes per property or element, string headers, heap numbers. Property names are shared by objects of the
 * same shape and are not counted. Values that are shared between items are counted for each of them.
 * Within about 10% for JSON-like data; cheap enough to be done for every change.
 */
export function estimateHeapSize(value: unknown, depth = 0): number {
  switch (typeof value) {
    case 'string':
      // one-byte strings; single characters are shared
      return value.length <= 1 ? 0 : 16 + ((value.length + 7) & ~7);

    case 'number':
      // small integers are stored in the slot itself, other numbers are boxed
      return Number.isInteger(value) && Math.abs(value) < 2 ** 30 ? 0 : 16;

    case 'bigint':
      return 24;

    case 'object':
      break;

    default:
      return 0;
  }

  if (value === null) {
    return 0;
  }

  if (value instanceof Date) {
    return 96;
  }

  if (depth > 64) {
    return 0;
  }

  let size: number;

  if (Array.isArray(value)) {
    size = value.length > 0 ? 48 + 8 * value.length : 32;
    for (const entry of value) {
      size += estimateHeapSize(entry, depth + 1);
    }
  } else if (value instanceof Map) {
    size = 184;
    for (const [key, entry] of value) {
      size += 32 + estimateHeapSize(key, depth + 1) + estimateHeapSize(entry, depth + 1);
    }
  } else if (value instanceof Set) {
    size = 184;
    for (const entry of value) {
      size += 24 + estimateHeapSize(entry, depth + 1);
    }
  } else {
    size = 24;
    for (const key in value) {
      if (Object.prototype.hasOwnProperty.call(value, key)) {
        size += 8 + estimateHeapSize((value as Record<string, unknown>)[key], depth + 1);
      }
    }
  }

  return size;
}
