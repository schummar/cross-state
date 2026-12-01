import {
  bucketIndex,
  calcBuckets,
  calcDigest,
  chooseBucketCount,
  contentHash,
  digestEquals,
  hash64,
  hashToString,
  MAX_BUCKETS,
  type DigestEntry,
} from '@collection/digest';
import { describe, expect, test } from 'vite-plus/test';

function entries(count: number, v = 1): DigestEntry[] {
  return Array.from({ length: count }, (_, index) => ({
    key: JSON.stringify(`id-${index}`),
    v,
    item: { id: `id-${index}`, value: index },
  }));
}

describe('hash64', () => {
  test('is deterministic', () => {
    expect(hash64('hello')).toEqual(hash64('hello'));
    expect(hashToString(hash64('hello'))).toMatch(/^[0-9a-f]{16}$/);
  });

  test('produces unsigned 32 bit halves', () => {
    for (const value of ['', 'a', 'hello world', '🎉', 'x'.repeat(1000)]) {
      const [hi, lo] = hash64(value);
      expect(hi).toBeGreaterThanOrEqual(0);
      expect(lo).toBeGreaterThanOrEqual(0);
      expect(hi).toBeLessThanOrEqual(0xff_ff_ff_ff);
      expect(lo).toBeLessThanOrEqual(0xff_ff_ff_ff);
    }
  });

  test('has no collisions for 100k similar strings', () => {
    const hashes = new Set<string>();

    for (let index = 0; index < 100_000; index++) {
      hashes.add(hashToString(hash64(`"id-${index}"|${index % 7}`)));
    }

    expect(hashes.size).toBe(100_000);
  });
});

describe('calcDigest', () => {
  test('does not depend on the order', () => {
    const list = entries(100);
    expect(calcDigest('version', list)).toEqual(calcDigest('version', list.toReversed()));
  });

  test('empty set', () => {
    expect(calcDigest('version', [])).toEqual(['version', 0, '0:0000000000000000']);
  });

  test('changes when an entry is added, removed or gets a new version', () => {
    const list = entries(100);
    const digest = calcDigest('version', list);

    expect(digestEquals(digest, calcDigest('version', list.slice(1)))).toBe(false);
    expect(digestEquals(digest, calcDigest('version', [...list, ...entries(101).slice(100)]))).toBe(
      false,
    );
    expect(
      digestEquals(
        digest,
        calcDigest(
          'version',
          list.map((entry, index) => (index === 50 ? { ...entry, v: 2 } : entry)),
        ),
      ),
    ).toBe(false);
  });

  test('two entries that changed do not cancel each other out', () => {
    const list = entries(2);
    const changed = list.map((entry) => ({ ...entry, v: 2 }));
    expect(digestEquals(calcDigest('version', list), calcDigest('version', changed))).toBe(false);
  });

  test("version mode ignores the content, content mode doesn't", () => {
    const list = entries(10);
    const tampered = list.map((entry, index) =>
      index === 3 ? { ...entry, item: { id: 'id-3', value: 'tampered' } } : entry,
    );

    expect(digestEquals(calcDigest('version', list), calcDigest('version', tampered))).toBe(true);
    expect(digestEquals(calcDigest('content', list), calcDigest('content', tampered))).toBe(false);
  });

  test('digests of different modes are never equal', () => {
    expect(digestEquals(calcDigest('version', []), calcDigest('content', []))).toBe(false);
  });
});

describe('contentHash', () => {
  test('does not depend on the key order', () => {
    expect(contentHash({ a: 1, b: new Date(0) })).toBe(contentHash({ b: new Date(0), a: 1 }));
  });

  test('treats undefined like absent', () => {
    expect(contentHash({ a: 1, b: undefined })).toBe(contentHash({ a: 1 }));
  });
});

describe('buckets', () => {
  test('chooseBucketCount grows with the item count and is capped', () => {
    expect(chooseBucketCount(0)).toBe(1);
    expect(chooseBucketCount(8)).toBe(1);
    expect(chooseBucketCount(9)).toBe(2);
    expect(chooseBucketCount(1000)).toBe(128);
    expect(chooseBucketCount(10_000_000)).toBe(MAX_BUCKETS);
  });

  test('the bucket of an entry only depends on its key', () => {
    expect(bucketIndex('"a"', 16)).toBe(bucketIndex('"a"', 16));
    expect(bucketIndex('"a"', 16)).toBeLessThan(16);
    expect(bucketIndex('"a"', 1)).toBe(0);
  });

  test('entries are distributed evenly', () => {
    const { buckets } = calcBuckets('version', entries(16_000), 16);

    for (const bucket of buckets) {
      expect(bucket.length).toBeGreaterThan(800);
      expect(bucket.length).toBeLessThan(1200);
    }
  });

  test('only the buckets of changed entries differ', () => {
    const list = entries(1000);
    const changed = list.map((entry, index) => (index === 123 ? { ...entry, v: 2 } : entry));

    const a = calcBuckets('version', list, 64);
    const b = calcBuckets('version', changed, 64);
    const different = a.hashes.flatMap((hash, index) => (hash === b.hashes[index] ? [] : [index]));

    expect(different).toEqual([bucketIndex(list[123]!.key, 64)]);
  });
});
