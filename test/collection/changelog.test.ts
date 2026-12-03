import { Changelog, estimateSize, type Change } from '@collection/changelog';
import { describe, expect, test } from 'vite-plus/test';

function change(seq: number): Change<{ id: string }> {
  return { seq, id: 'a', old: null, new: { item: { id: 'a' }, v: seq } };
}

describe('changelog', () => {
  test('an empty log knows that nothing happened', () => {
    const log = new Changelog(10, 5);

    expect(log.end).toBe(5);
    expect(log.since(5)).toEqual([]);
    expect(log.since(4)).toBe(null);
    expect(log.since(6)).toBe(null);
  });

  test('returns all changes after a position', () => {
    const log = new Changelog(10);
    for (let seq = 1; seq <= 5; seq++) {
      log.add(change(seq));
    }

    expect(log.start).toBe(1);
    expect(log.end).toBe(5);
    expect(log.since(0)?.map((x) => x.seq)).toEqual([1, 2, 3, 4, 5]);
    expect(log.since(3)?.map((x) => x.seq)).toEqual([4, 5]);
    expect(log.since(5)).toEqual([]);
  });

  test('forgets old changes', () => {
    const log = new Changelog(10);
    for (let seq = 1; seq <= 100; seq++) {
      log.add(change(seq));
    }

    expect(log.end).toBe(100);
    expect(log.start).toBeGreaterThan(80);
    expect(log.start).toBeLessThanOrEqual(91);
    expect(log.since(log.start - 2)).toBe(null);
    expect(log.since(log.start - 1)?.[0]?.seq).toBe(log.start);
    expect(log.since(95)?.map((x) => x.seq)).toEqual([96, 97, 98, 99, 100]);
  });

  test('size 0 keeps nothing, but still tracks the position', () => {
    const log = new Changelog(0);
    expect(log.add(change(1)).map((x) => x.seq)).toEqual([1]);
    expect(log.add(change(2)).map((x) => x.seq)).toEqual([2]);

    expect(log.end).toBe(2);
    expect(log.since(2)).toEqual([]);
    expect(log.since(1)).toBe(null);
  });

  test('ignores duplicates', () => {
    const log = new Changelog(10);
    expect(log.add(change(1))).toHaveLength(1);
    expect(log.add(change(1))).toHaveLength(0);
    expect(log.since(0)).toHaveLength(1);
  });

  test('holds back changes that arrive early until the gap is filled', () => {
    const log = new Changelog(10);
    log.add(change(1));

    expect(log.add(change(3))).toEqual([]);
    expect(log.add(change(4))).toEqual([]);
    expect(log.hasGap).toBe(true);
    expect(log.end).toBe(1);
    expect(log.since(1)).toEqual([]);

    expect(log.add(change(2)).map((x) => x.seq)).toEqual([2, 3, 4]);
    expect(log.hasGap).toBe(false);
    expect(log.end).toBe(4);
    expect(log.since(1)?.map((x) => x.seq)).toEqual([2, 3, 4]);
  });

  test('reset skips the gap and drops everything before', () => {
    const log = new Changelog(10);
    log.add(change(1));
    log.add(change(3));
    log.add(change(5));
    log.reset();

    expect(log.hasGap).toBe(false);
    expect(log.end).toBe(5);
    expect(log.since(1)).toBe(null);
    expect(log.since(5)).toEqual([]);
    expect(log.add(change(6)).map((x) => x.seq)).toEqual([6]);
  });

  test('does not keep the state before a change, unless asked to keep a part of it', () => {
    const big = { id: 'a', text: 'x'.repeat(1000) };
    const plain = new Changelog<typeof big>(10);
    plain.add({ seq: 1, id: 'a', old: { item: big, v: 0 }, new: { item: big, v: 1 } });
    expect(plain.since(0)?.[0]?.old).toBeUndefined();
    expect(plain.byteSize).toBeLessThan(1200);

    const projecting = new Changelog<typeof big>(10, 0, { keepOld: (old) => ({ id: old.item.id }) });
    projecting.add({ seq: 1, id: 'a', old: { item: big, v: 0 }, new: { item: big, v: 1 } });
    projecting.add({ seq: 2, id: 'a', old: null, new: { item: big, v: 2 } });
    expect(projecting.since(0)?.map((x) => x.old)).toEqual([{ id: 'a' }, null]);
  });

  test('drops old changes when it would take more memory than allowed', () => {
    const item = { id: 'a', text: 'x'.repeat(1000) };
    const log = new Changelog<typeof item>(100, 0, { maxBytes: 5000 });

    for (let seq = 1; seq <= 20; seq++) {
      log.add({ seq, id: 'a', old: null, new: { item, v: seq } });
    }

    expect(log.byteSize).toBeLessThanOrEqual(5000);
    expect(log.length).toBe(4);
    expect(log.since(16)?.map((x) => x.seq)).toEqual([17, 18, 19, 20]);
    expect(log.since(15)).toBe(null);
  });

  test('a change that is too large for the log empties it', () => {
    const log = new Changelog<{ text: string }>(100, 0, { maxBytes: 500 });
    log.add({ seq: 1, id: 'a', old: null, new: { item: { text: 'small' }, v: 1 } });
    log.add({ seq: 2, id: 'a', old: null, new: { item: { text: 'x'.repeat(1000) }, v: 2 } });

    expect(log.end).toBe(2);
    expect(log.length).toBe(0);
    expect(log.since(2)).toEqual([]);
    expect(log.since(1)).toBe(null);
  });

  test('keeps working after many changes', () => {
    const log = new Changelog(10);
    for (let seq = 1; seq <= 5000; seq++) {
      log.add(change(seq));
    }

    expect(log.length).toBe(10);
    expect(log.since(4995)?.map((x) => x.seq)).toEqual([4996, 4997, 4998, 4999, 5000]);
  });

  test('estimates sizes close to the length of the JSON', () => {
    const value = { id: '1', list: [1, 2, 3], nested: { text: 'hello world', flag: true }, none: null };
    const json = JSON.stringify(value).length;

    expect(estimateSize(value)).toBeGreaterThan(json * 0.7);
    expect(estimateSize(value)).toBeLessThan(json * 1.5);
  });
});
