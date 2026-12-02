import { decode, decodeFromString, encode, encodeToString } from '@collection/codec';
import seedrandom from 'seedrandom';
import { describe, expect, test } from 'vite-plus/test';

const roundTrip = (value: unknown) => decodeFromString(encodeToString(value));

describe('codec', () => {
  test('dates, bigints, maps and sets survive JSON', () => {
    const value = {
      date: new Date('2026-01-01T12:00:00.123Z'),
      big: 12345678901234567890n,
      negative: -5n,
      map: new Map<unknown, unknown>([
        ['a', new Date(0)],
        [new Date(1), new Set([1n])],
      ]),
      set: new Set(['x', new Date(2)]),
      list: [1, 'two', null, true, { nested: [new Date(3)] }],
    };

    const result = roundTrip(value) as typeof value;
    expect(result).toEqual(value);
    expect(result.date).toBeInstanceOf(Date);
    expect(result.map).toBeInstanceOf(Map);
    expect(result.set).toBeInstanceOf(Set);
    expect(typeof result.big).toBe('bigint');
  });

  test('the encoding is compact', () => {
    expect(encodeToString({ at: new Date(1767225600000) })).toBe('{"at":"~d1767225600000"}');
    expect(encodeToString(5n)).toBe('"~n5"');
    expect(encodeToString(new Set([1]))).toBe('{"~s":[1]}');
    expect(encodeToString(new Map([[1, 2]]))).toBe('{"~m":[[1,2]]}');
  });

  test('nothing in the data can be mistaken for an encoded value', () => {
    const tricky = {
      a: '~d1767225600000',
      b: '~',
      c: '~~',
      d: '~n5',
      '~m': [[1, 2]],
      '~s': 'text',
      '~~x': { '~d': 1 },
      __date: '2026-01-01',
      list: ['~d0', { '~m': [] }],
    };

    expect(roundTrip(tricky)).toEqual(tricky);
    expect(roundTrip('~d0')).toBe('~d0');
    expect(roundTrip({ '~m': [[1, 2]] })).toEqual({ '~m': [[1, 2]] });
    expect(roundTrip(new Map([['~m', '~s']]))).toEqual(new Map([['~m', '~s']]));
  });

  test('invalid dates survive as invalid dates', () => {
    const result = roundTrip({ date: new Date(Number.NaN) }) as { date: Date };
    expect(result.date).toBeInstanceOf(Date);
    expect(Number.isNaN(result.date.getTime())).toBe(true);
  });

  test('values without special content are not copied', () => {
    const value = { a: [1, 2, { b: 'text' }], c: null, d: { e: true } };
    expect(encode(value)).toBe(value);
    expect(decode(value)).toBe(value);

    // Only the path to the special value is copied
    const mixed = { plain: { x: 1 }, special: { at: new Date(0) } };
    const encoded = encode(mixed) as typeof mixed;
    expect(encoded).not.toBe(mixed);
    expect(encoded.plain).toBe(mixed.plain);
    expect(mixed.special.at).toBeInstanceOf(Date);
  });

  test('what encode would not produce is refused', () => {
    for (const invalid of [
      '~x',
      '~dabc',
      '~d',
      '~nabc',
      { '~m': 5 },
      { '~m': [[1]] },
      { '~s': {} },
      { '~q': [] },
      { '~m': [], other: 1 },
      [{ a: { '~s': 'x' } }],
    ]) {
      expect(() => decode(invalid), JSON.stringify(invalid)).toThrow();
    }
  });

  test('random values', () => {
    const random = seedrandom('codec');
    const int = (max: number) => Math.floor(random() * max);
    const text = () =>
      ['~', '~~', '~d', '~m', 'a', '', '~n1', 'key'][int(8)]! + (int(2) ? int(100) : '');

    const value = (depth: number): unknown => {
      switch (int(depth > 3 ? 6 : 10)) {
        case 0:
          return int(1000) - 500;
        case 1:
          return text();
        case 2:
          return new Date(int(2_000_000_000_000));
        case 3:
          return BigInt(int(1000)) * 10n ** BigInt(int(30));
        case 4:
          return int(2) === 0;
        case 5:
          return null;
        case 6:
          return Array.from({ length: int(4) }, () => value(depth + 1));
        case 7:
          return Object.fromEntries(
            Array.from({ length: int(4) }, () => [text(), value(depth + 1)]),
          );
        case 8:
          return new Map(
            Array.from({ length: int(3) }, () => [value(depth + 1), value(depth + 1)]),
          );
        default:
          return new Set(Array.from({ length: int(3) }, () => value(depth + 1)));
      }
    };

    for (let index = 0; index < 2000; index++) {
      const original = value(0);
      expect(roundTrip(original)).toEqual(original);
    }
  });
});
