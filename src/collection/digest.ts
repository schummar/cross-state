import type { Digest, DigestMode } from '@collection/protocol';
import { simpleHash } from '@lib/hash';

export type Hash64 = [hi: number, lo: number];

/** Fast, non cryptographic 64 bit string hash (cyrb53 style, but keeping all 64 bits). */
export function hash64(value: string): Hash64 {
  let h1 = 0xde_ad_be_ef;
  let h2 = 0x41_c6_ce_57;

  for (let index = 0; index < value.length; index++) {
    const ch = value.charCodeAt(index);
    h1 = Math.imul(h1 ^ ch, 2_654_435_761);
    h2 = Math.imul(h2 ^ ch, 1_597_334_677);
  }

  h1 = Math.imul(h1 ^ (h1 >>> 16), 2_246_822_507) ^ Math.imul(h2 ^ (h2 >>> 13), 3_266_489_909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2_246_822_507) ^ Math.imul(h1 ^ (h1 >>> 13), 3_266_489_909);

  return [h2 >>> 0, h1 >>> 0];
}

export function hashToString([hi, lo]: Hash64): string {
  return hi.toString(16).padStart(8, '0') + lo.toString(16).padStart(8, '0');
}

/** Items are never changed in place, so the hash of an item object stays the same. */
const contentHashes = new WeakMap<object, string>();

export function contentHash(item: unknown): string {
  if (typeof item !== 'object' || item === null) {
    return hashToString(hash64(simpleHash(item)));
  }

  let result = contentHashes.get(item);

  if (result === undefined) {
    result = hashToString(hash64(simpleHash(item)));
    contentHashes.set(item, result);
  }

  return result;
}

export interface DigestEntry {
  /** simpleHash of the item's id */
  key: string;
  v: number;
  /** Only needed in 'content' mode */
  item?: unknown;
}

/** Order independent accumulator: The hashes of all entries are xor-ed, so entries can be added in any order. */
export class DigestAccumulator {
  count = 0;
  protected hi = 0;
  protected lo = 0;

  add(hash: Hash64): void {
    this.count++;
    this.hi ^= hash[0];
    this.lo ^= hash[1];
  }

  /** Take an entry out again. Only valid for entries that have been added before. */
  remove(hash: Hash64): void {
    this.count--;
    this.hi ^= hash[0];
    this.lo ^= hash[1];
  }

  toString(): string {
    return `${this.count.toString(36)}:${hashToString([this.hi >>> 0, this.lo >>> 0])}`;
  }
}

export function entryHash(mode: DigestMode, entry: DigestEntry): Hash64 {
  return hash64(
    mode === 'content'
      ? `${entry.key}|${entry.v}|${contentHash(entry.item)}`
      : `${entry.key}|${entry.v}`,
  );
}

export function calcDigest(mode: DigestMode, entries: Iterable<DigestEntry>): Digest {
  const accumulator = new DigestAccumulator();

  for (const entry of entries) {
    accumulator.add(entryHash(mode, entry));
  }

  return [mode, accumulator.count, accumulator.toString()];
}

export function digestEquals(a: Digest, b: Digest): boolean {
  return a[0] === b[0] && a[1] === b[1] && a[2] === b[2];
}

/** The bucket only depends on the id, so the same item ends up in the same bucket on both sides - no matter the version. */
export function bucketIndex(key: string, bucketCount: number): number {
  return hash64(key)[1] % bucketCount;
}

export const MAX_BUCKETS = 4096;
const TARGET_BUCKET_SIZE = 8;

/** Number of buckets to use for a set of the given size: A power of two so that buckets contain a handful of items each. */
export function chooseBucketCount(itemCount: number): number {
  let count = 1;

  while (count < MAX_BUCKETS && count * TARGET_BUCKET_SIZE < itemCount) {
    count *= 2;
  }

  return count;
}

export function calcBuckets<TEntry extends DigestEntry>(
  mode: DigestMode,
  entries: Iterable<TEntry>,
  bucketCount: number,
): { hashes: string[]; buckets: TEntry[][] } {
  const accumulators = Array.from({ length: bucketCount }, () => new DigestAccumulator());
  const buckets: TEntry[][] = Array.from({ length: bucketCount }, () => []);

  for (const entry of entries) {
    const index = bucketIndex(entry.key, bucketCount);
    accumulators[index]!.add(entryHash(mode, entry));
    buckets[index]!.push(entry);
  }

  return {
    hashes: accumulators.map((accumulator) => accumulator.toString()),
    buckets,
  };
}
