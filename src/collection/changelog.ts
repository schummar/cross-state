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
 * Bounded, in-memory log of the most recent changes. Used to catch up clients after short gaps.
 * Changes may arrive out of order (e.g. via a backplane). The log only vouches for the gapless range `start..end`.
 */
export class Changelog<TItem = unknown> {
  /** Gapless, ordered by seq */
  protected entries: Change<TItem>[] = [];
  /** Changes that arrived early. Waiting for the gap before them to be filled. */
  protected pending: Map<number, Change<TItem>> = new Map();

  /**
   * @param end The sequence number of the latest change that happened before the log was created.
   */
  constructor(
    public readonly size: number,
    protected endSeq: number = 0,
  ) {}

  /** All changes with `start <= seq <= end` are known. */
  get start(): number {
    return this.endSeq - this.entries.length + 1;
  }

  /** Watermark: All changes up to and including this sequence number have been seen. */
  get end(): number {
    return this.endSeq;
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
      this.entries.push(next);
      added.push(next);
      this.endSeq = next.seq;
      this.pending.delete(next.seq);
      next = this.pending.get(this.endSeq + 1);
    }

    if (this.entries.length > this.size * 2 || this.size === 0) {
      this.entries = this.size === 0 ? [] : this.entries.slice(-this.size);
    }

    return added;
  }

  /** Give up waiting for missing changes: Drop everything and continue after `seq`. */
  reset(seq: number = Math.max(this.endSeq, ...this.pending.keys())): void {
    this.entries = [];
    this.pending.clear();
    this.endSeq = seq;
  }

  /** @returns all changes after `seq` - or null if the log does not reach back that far. */
  since(seq: number): Change<TItem>[] | null {
    if (seq > this.endSeq || seq < this.start - 1) {
      return null;
    }

    return this.entries.slice(seq - this.start + 1);
  }
}
