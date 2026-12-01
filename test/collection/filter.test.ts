import {
  andFilters,
  defineFilter,
  InvalidFilterError,
  matchesFilter,
  validateFilter,
  type Filter,
  type FilterInput,
  type ValidFilter,
} from '@collection/filter';
import { describe, expect, expectTypeOf, test } from 'vite-plus/test';

interface Doc {
  id: string;
  userId: string;
  folder: string;
  size: number;
  big?: bigint;
  starred: boolean;
  modifiedOn: Date;
  tags: string[];
  deletedOn?: Date | null;
  meta?: { source: string; details?: { importedOn: Date; pages: number } };
  owner: { name: string; address: { city: string } | null };
  attachments?: { name: string; size: number }[];
}

const doc: Doc = {
  id: 'a',
  userId: '123',
  folder: 'inbox',
  size: 10,
  starred: false,
  modifiedOn: new Date('2026-01-10'),
  tags: ['work', 'urgent'],
  deletedOn: null,
  meta: { source: 'import' },
  owner: { name: 'Ann', address: { city: 'Berlin' } },
  attachments: [
    { name: 'a.pdf', size: 100 },
    { name: 'b.png', size: 5 },
  ],
};

const matches = <const F>(filter: FilterInput<Doc, F>, item: Doc = doc) =>
  matchesFilter(item, filter as Filter<Doc>);
const define = defineFilter<Doc>();

describe('matchesFilter', () => {
  test('an empty filter matches everything', () => {
    expect(matches({})).toBe(true);
  });

  test('plain values mean equality and all conditions have to be met', () => {
    expect(matches({ userId: '123' })).toBe(true);
    expect(matches({ userId: '456' })).toBe(false);
    expect(matches({ userId: '123', folder: 'inbox', starred: false })).toBe(true);
    expect(matches({ userId: '123', folder: 'sent' })).toBe(false);
    expect(matches({ size: 10 })).toBe(true);
    expect(matches({ size: '10' as any })).toBe(false);
  });

  test('undefined conditions are ignored', () => {
    expect(matches({ userId: undefined })).toBe(true);
    expect(matches({ userId: { $eq: undefined } })).toBe(true);
    expect(matches({ $or: undefined })).toBe(true);
  });

  test('$eq and $ne', () => {
    expect(matches({ folder: { $eq: 'inbox' } })).toBe(true);
    expect(matches({ folder: { $eq: 'sent' } })).toBe(false);
    expect(matches({ folder: { $ne: 'sent' } })).toBe(true);
    expect(matches({ folder: { $ne: 'inbox' } })).toBe(false);
  });

  test('$in and $nin', () => {
    expect(matches({ folder: { $in: ['inbox', 'sent'] } })).toBe(true);
    expect(matches({ folder: { $in: ['sent', 'trash'] } })).toBe(false);
    expect(matches({ folder: { $in: [] } })).toBe(false);
    expect(matches({ folder: { $nin: ['sent', 'trash'] } })).toBe(true);
    expect(matches({ folder: { $nin: ['inbox'] } })).toBe(false);
    expect(matches({ folder: { $nin: [] } })).toBe(true);
  });

  test('comparisons of numbers, strings, bigints and booleans', () => {
    expect(matches({ size: { $gt: 9 } })).toBe(true);
    expect(matches({ size: { $gt: 10 } })).toBe(false);
    expect(matches({ size: { $gte: 10 } })).toBe(true);
    expect(matches({ size: { $lt: 10 } })).toBe(false);
    expect(matches({ size: { $lte: 10 } })).toBe(true);
    expect(matches({ size: { $gt: 5, $lt: 15 } })).toBe(true);
    expect(matches({ size: { $gt: 5, $lt: 8 } })).toBe(false);
    expect(matches({ folder: { $gte: 'i', $lt: 'j' } })).toBe(true);
    expect(matches({ big: { $gt: 5n } }, { ...doc, big: 6n })).toBe(true);
    expect(matches({ starred: { $lt: true } })).toBe(true);
  });

  test('values of different types are never greater or less than each other', () => {
    expect(matches({ size: { $gt: '5' as any } })).toBe(false);
    expect(matches({ size: { $lt: '50' as any } })).toBe(false);
    expect(matches({ size: { $gte: null as any } })).toBe(false);
    expect(matches({ size: { $lte: null as any } })).toBe(false);
    expect(matches({ big: { $gt: 5n } })).toBe(false);
  });

  test('dates', () => {
    expect(matches({ modifiedOn: new Date('2026-01-10') })).toBe(true);
    expect(matches({ modifiedOn: new Date('2026-01-11') })).toBe(false);
    expect(matches({ modifiedOn: { $lt: new Date('2026-01-11') } })).toBe(true);
    expect(matches({ modifiedOn: { $lt: new Date('2026-01-10') } })).toBe(false);
    expect(matches({ modifiedOn: { $gte: new Date('2026-01-10') } })).toBe(true);
    expect(matches({ modifiedOn: { $in: [new Date('2026-01-10')] } })).toBe(true);
  });

  test('dates are only comparable with dates', () => {
    const iso = new Date('2026-01-10').toISOString() as any;

    expect(matches({ modifiedOn: iso })).toBe(false);
    expect(matches({ modifiedOn: { $lt: '2026-01-11T00:00:00.000Z' as any } })).toBe(false);
    expect(matches({ modifiedOn: { $gte: new Date('2026-01-10').getTime() as any } })).toBe(false);
  });

  test('null and missing values', () => {
    expect(matches({ deletedOn: null })).toBe(true);
    expect(matches({ deletedOn: null }, { ...doc, deletedOn: undefined })).toBe(true);
    expect(matches({ deletedOn: null }, { ...doc, deletedOn: new Date() })).toBe(false);
    expect(matches({ deletedOn: { $ne: null } })).toBe(false);
    expect(matches({ deletedOn: { $ne: null } }, { ...doc, deletedOn: new Date() })).toBe(true);
    expect(matches({ userId: null as any })).toBe(false);
  });

  test('$exists', () => {
    expect(matches({ deletedOn: { $exists: true } })).toBe(true);
    expect(matches({ big: { $exists: true } })).toBe(false);
    expect(matches({ big: { $exists: false } })).toBe(true);
    expect(matches({ userId: { $exists: false } })).toBe(false);
  });

  test('array fields match if any element matches', () => {
    expect(matches({ tags: 'work' })).toBe(true);
    expect(matches({ tags: 'private' })).toBe(false);
    expect(matches({ tags: { $in: ['private', 'urgent'] } })).toBe(true);
    expect(matches({ tags: { $in: ['private'] } })).toBe(false);
    expect(matches({ tags: { $ne: 'work' } })).toBe(false);
    expect(matches({ tags: { $ne: 'private' } })).toBe(true);
    expect(matches({ tags: { $nin: ['private', 'work'] } })).toBe(false);
    expect(matches({ tags: { $gt: 'v' } })).toBe(true);
    expect(matches({ tags: { $gt: 'x' } })).toBe(false);
  });

  test('array fields can be compared as a whole', () => {
    expect(matches({ tags: ['work', 'urgent'] })).toBe(true);
    expect(matches({ tags: ['urgent', 'work'] })).toBe(false);
    expect(matches({ tags: { $ne: ['work'] } })).toBe(true);
  });

  test('object fields are compared deeply', () => {
    expect(matches({ meta: { source: 'import' } })).toBe(true);
    expect(matches({ meta: { source: 'manual' } })).toBe(false);
  });

  test('dot notation addresses fields of nested objects', () => {
    expect(matches({ 'owner.name': 'Ann' })).toBe(true);
    expect(matches({ 'owner.name': 'Bob' })).toBe(false);
    expect(matches({ 'owner.address.city': { $in: ['Berlin', 'Paris'] } })).toBe(true);
    expect(matches({ 'owner.address.city': { $gt: 'C' } })).toBe(false);
    expect(matches({ 'meta.source': { $ne: 'manual' } })).toBe(true);
  });

  test('dot notation through missing objects yields nothing', () => {
    expect(matches({ 'meta.details.pages': 5 })).toBe(false);
    expect(matches({ 'meta.details.pages': null })).toBe(true);
    expect(matches({ 'meta.details.pages': { $exists: false } })).toBe(true);
    expect(
      matches(
        { 'owner.address.city': 'Berlin' },
        { ...doc, owner: { name: 'Ann', address: null } },
      ),
    ).toBe(false);
  });

  test('dot notation does not look into arrays', () => {
    expect(matches({ 'attachments.name': 'a.pdf' } as any)).toBe(false);
    expect(matches({ 'attachments.0.name': 'a.pdf' } as any)).toBe(false);
  });

  test('$elemMatch requires a single element to meet all conditions', () => {
    expect(matches({ attachments: { $elemMatch: { name: 'a.pdf' } } })).toBe(true);
    expect(matches({ attachments: { $elemMatch: { name: 'a.pdf', size: { $gt: 50 } } } })).toBe(
      true,
    );
    expect(matches({ attachments: { $elemMatch: { name: 'b.png', size: { $gt: 50 } } } })).toBe(
      false,
    );
    expect(matches({ attachments: { $elemMatch: { $or: [{ size: 5 }, { size: 6 }] } } })).toBe(
      true,
    );
    expect(matches({ attachments: { $elemMatch: {} } })).toBe(true);
    expect(matches({ attachments: { $elemMatch: {} } }, { ...doc, attachments: [] })).toBe(false);
    expect(matches({ attachments: { $elemMatch: {} } }, { ...doc, attachments: undefined })).toBe(
      false,
    );
  });

  test('$and, $or and $nor', () => {
    expect(matches({ $and: [{ userId: '123' }, { size: { $gt: 5 } }] })).toBe(true);
    expect(matches({ $and: [{ userId: '123' }, { size: { $gt: 50 } }] })).toBe(false);
    expect(matches({ $and: [] })).toBe(true);
    expect(matches({ $or: [{ userId: '456' }, { folder: 'inbox' }] })).toBe(true);
    expect(matches({ $or: [{ userId: '456' }, { folder: 'sent' }] })).toBe(false);
    expect(matches({ $or: [] })).toBe(false);
    expect(matches({ $nor: [{ userId: '456' }, { folder: 'sent' }] })).toBe(true);
    expect(matches({ $nor: [{ userId: '456' }, { folder: 'inbox' }] })).toBe(false);
    expect(matches({ $nor: [] })).toBe(true);
  });

  test('logical operators can be nested and combined with fields', () => {
    const filter: Filter<Doc> = {
      userId: '123',
      $or: [{ folder: 'sent' }, { $and: [{ folder: 'inbox' }, { $nor: [{ starred: true }] }] }],
    };

    expect(matches(filter)).toBe(true);
    expect(matches(filter, { ...doc, starred: true })).toBe(false);
    expect(matches(filter, { ...doc, userId: '456' })).toBe(false);
  });

  test('the example from the docs', () => {
    expect(
      matches({
        userId: '123',
        folder: { $in: ['inbox', 'sent'] },
        modifiedOn: { $lt: new Date('2026-06-01') },
      }),
    ).toBe(true);
  });
});

describe('validateFilter', () => {
  test('accepts everything that Filter allows', () => {
    const filter = define({
      userId: '123',
      folder: { $in: ['inbox', 'sent'], $ne: 'x' },
      size: { $gt: 1, $gte: 1, $lt: 100, $lte: 100 },
      modifiedOn: { $lt: new Date() },
      deletedOn: null,
      big: { $exists: false },
      tags: ['a'],
      meta: { source: 'import' },
      'owner.address.city': { $ne: 'Paris' },
      attachments: { $elemMatch: { name: 'a.pdf', size: { $gt: 1 } } },
      $and: [{ $or: [{ starred: true }, { $nor: [{ id: 'x' }] }] }],
    });

    expect(validateFilter(filter)).toBe(filter);
    expect(validateFilter({})).toEqual({});
    expect(validateFilter({ userId: undefined })).toEqual({});
  });

  test.each([
    ['not an object', 'abc', 'filter: expected an object'],
    ['null', null, 'filter: expected an object'],
    ['an array', [], 'filter: expected an object'],
    ['unknown top level operator', { $where: 'true' }, 'filter.$where: unknown operator'],
    ['unknown field operator', { name: { $regex: '.*' } }, 'filter.name.$regex: unknown operator'],
    ['mixed operators', { size: { $gt: 1, $foo: 2 } }, 'filter.size.$foo: unknown operator'],
    ['operator inside a value', { meta: { a: { $gt: 1 } } }, 'unexpected operator "$gt"'],
    ['operator mixed with fields', { meta: { a: 1, $gt: 1 } }, 'unexpected operator "$gt"'],
    ['$in without array', { folder: { $in: 'inbox' } }, 'filter.folder.$in: expected an array'],
    ['$nin without array', { folder: { $nin: {} } }, 'filter.folder.$nin: expected an array'],
    ['$exists without boolean', { folder: { $exists: 1 } }, 'expected a boolean'],
    ['$or without array', { $or: { a: 1 } }, 'filter.$or: expected an array'],
    [
      'invalid nested filter',
      { $or: [{ $and: [1] }] },
      'filter.$or[0].$and[0]: expected an object',
    ],
    ['functions', { a: () => true }, 'filter.a: unsupported value'],
    ['class instances', { a: new Map() }, 'filter.a: unsupported value'],
    ['NaN', { a: Number.NaN }, 'filter.a: unsupported value'],
    ['operator in $in', { a: { $in: [{ $gt: 1 }] } }, 'unexpected operator "$gt"'],
    [
      'invalid $elemMatch',
      { a: { $elemMatch: { b: { $foo: 1 } } } },
      'filter.a.$elemMatch.b.$foo: unknown operator',
    ],
    [
      '$elemMatch without filter',
      { a: { $elemMatch: 1 } },
      'filter.a.$elemMatch: expected an object',
    ],
  ])('rejects %s', (_name, filter, message) => {
    expect(() => validateFilter(filter)).toThrow(InvalidFilterError);
    expect(() => validateFilter(filter)).toThrow(message);
  });

  test('rejects filters that are nested too deeply', () => {
    let filter: any = { a: 1 };
    for (let depth = 0; depth < 20; depth++) {
      filter = { $and: [filter] };
    }

    expect(() => validateFilter(filter)).toThrow('nested too deeply');
  });
});

describe('andFilters', () => {
  test('combines filters so that all have to match', () => {
    const filter = andFilters<Doc>({ userId: '123' }, { userId: '456' });

    expect(filter).toEqual({ $and: [{ userId: '123' }, { userId: '456' }] });
    expect(matches(filter)).toBe(false);
    expect(matches(andFilters<Doc>({ userId: '123' }, { folder: 'inbox' }))).toBe(true);
  });

  test('skips empty filters', () => {
    expect(andFilters<Doc>({}, { userId: '123' }, {})).toEqual({ userId: '123' });
    expect(andFilters<Doc>({}, {})).toEqual({});
    expect(andFilters<Doc>()).toEqual({});
  });
});

describe('types', () => {
  test('filters are checked against the item type', () => {
    expectTypeOf<{ userId: string }>().toExtend<Filter<Doc>>();
    expectTypeOf<{ folder: { $in: string[] } }>().toExtend<Filter<Doc>>();
    expectTypeOf<{ modifiedOn: { $lt: Date } }>().toExtend<Filter<Doc>>();
    expectTypeOf<{ tags: string }>().toExtend<Filter<Doc>>();
    expectTypeOf<{ tags: string[] }>().toExtend<Filter<Doc>>();
    expectTypeOf<{ tags: { $in: string[] } }>().toExtend<Filter<Doc>>();
    expectTypeOf<{ deletedOn: null }>().toExtend<Filter<Doc>>();
    expectTypeOf<{ $or: { size: { $gt: number } }[] }>().toExtend<Filter<Doc>>();

    expectTypeOf<{ userId: number }>().not.toExtend<Filter<Doc>>();
    expectTypeOf<{ size: { $gt: string } }>().not.toExtend<Filter<Doc>>();
    expectTypeOf<{ folder: { $in: number[] } }>().not.toExtend<Filter<Doc>>();
    expectTypeOf<{ modifiedOn: { $lt: string } }>().not.toExtend<Filter<Doc>>();
    expectTypeOf<{ $or: { userId: number }[] }>().not.toExtend<Filter<Doc>>();

    // Dot notation is checked where a filter is passed to a function
    define({ 'owner.name': 'Ann' });
    define({ 'owner.address.city': { $in: ['Berlin'] }, userId: '1' });
    define({ 'meta.details.importedOn': { $lt: new Date() } });
    define({ 'meta.details.pages': null });
    define({ $or: [{ 'owner.name': 'Ann' }, { $and: [{ 'meta.source': 'x' }] }] });
    define({ attachments: { $elemMatch: { size: { $gt: 1 }, name: 'a.pdf' } } });
    expectTypeOf(define({ 'owner.name': 'Ann' })).toEqualTypeOf<Filter<Doc>>();

    // @ts-expect-error wrong type of nested field
    define({ 'owner.name': 1 });
    // @ts-expect-error wrong type of nested operand
    define({ 'meta.details.pages': { $gt: 'x' } });
    // @ts-expect-error unknown nested field
    define({ 'owner.nope': 1 });
    // @ts-expect-error arrays are not traversed
    define({ 'attachments.name': 'a.pdf' });
    // @ts-expect-error unknown nested field in $or
    define({ $or: [{ 'owner.nope': 1 }] });
    // @ts-expect-error wrong type in $elemMatch
    define({ attachments: { $elemMatch: { size: 'x' } } });
    // @ts-expect-error $elemMatch needs an array of objects
    define({ tags: { $elemMatch: {} } });
    // @ts-expect-error one wrong key among valid ones
    define({ userId: '1', 'owner.name': 'Ann', nope: 1 });

    // The plain type only knows direct fields
    expectTypeOf<{ attachments: { $elemMatch: { size: { $gt: number } } } }>().toExtend<
      Filter<Doc>
    >();
    expectTypeOf<{ attachments: { $elemMatch: { size: string } } }>().not.toExtend<Filter<Doc>>();
    // @ts-expect-error dot notation needs a function
    const dotted: Filter<Doc> = { 'owner.name': 'Ann' };
    void dotted;

    // @ts-expect-error unknown field
    const unknownField: Filter<Doc> = { nope: 1 };
    // @ts-expect-error unknown operator
    const unknownOperator: Filter<Doc> = { folder: { $regex: 'x' } };
    void unknownField;
    void unknownOperator;
  });

  test('paths that lead nowhere are invalid, also below optional fields', () => {
    // @ts-expect-error unknown field below something that can be null
    define({ 'owner.address.nope': null });
    // @ts-expect-error unfinished path
    define({ 'owner.address.': null });
    // @ts-expect-error unknown field below something optional
    define({ 'meta.details.nope': null });
  });

  test('the keys that could be written next are offered one step at a time', () => {
    type Direct = keyof Doc | '$and' | '$or' | '$nor';
    /** The keys that are expected in place of a filter - which is what editors offer as completions. */
    type Offered<F> = keyof ValidFilter<Doc, F>;

    // Nothing written yet: the direct fields
    expectTypeOf<Offered<{}>>().toEqualTypeOf<Direct>();
    expectTypeOf<Offered<{ '': 1 }>>().toEqualTypeOf<Direct | ''>();

    // An unfinished or wrong path: what is possible at that position - and nothing deeper
    expectTypeOf<Offered<{ 'owner.': 1 }>>().toEqualTypeOf<
      Direct | 'owner.' | 'owner.name' | 'owner.address'
    >();
    expectTypeOf<Offered<{ 'owner.na': 1 }>>().toEqualTypeOf<
      Direct | 'owner.na' | 'owner.name' | 'owner.address'
    >();
    expectTypeOf<Offered<{ 'owner.address.': 1 }>>().toEqualTypeOf<
      Direct | 'owner.address.' | 'owner.address.city'
    >();
    expectTypeOf<Offered<{ 'meta.details.x': 1 }>>().toEqualTypeOf<
      Direct | 'meta.details.x' | 'meta.details.importedOn' | 'meta.details.pages'
    >();
    // A wrong segment in the middle: what is possible there
    expectTypeOf<Offered<{ 'owner.nope.city': 1 }>>().toEqualTypeOf<
      Direct | 'owner.nope.city' | 'owner.name' | 'owner.address'
    >();

    // A valid key that leads to an object: its fields
    expectTypeOf<Offered<{ owner: undefined }>>().toEqualTypeOf<
      Direct | 'owner.name' | 'owner.address'
    >();
    expectTypeOf<Offered<{ 'owner.address': null }>>().toEqualTypeOf<
      Direct | 'owner.name' | 'owner.address' | 'owner.address.city'
    >();
    // A valid key that ends at a value: the fields next to it
    expectTypeOf<Offered<{ 'owner.name': 'Ann' }>>().toEqualTypeOf<
      Direct | 'owner.name' | 'owner.address'
    >();
    expectTypeOf<Offered<{ userId: '1' }>>().toEqualTypeOf<Direct>();

    // Arrays, dates and operators are not traversed
    expectTypeOf<Offered<{ 'tags.': 1 }>>().toEqualTypeOf<Direct | 'tags.'>();
    expectTypeOf<Offered<{ 'attachments.': 1 }>>().toEqualTypeOf<Direct | 'attachments.'>();
    expectTypeOf<Offered<{ 'modifiedOn.': 1 }>>().toEqualTypeOf<Direct | 'modifiedOn.'>();
    expectTypeOf<Offered<{ $or: [] }>>().toEqualTypeOf<Direct>();

    // The same inside of logical operators ...
    type InOr = ValidFilter<Doc, { $or: [{ 'owner.': 1 }, { userId: '1' }] }>['$or'];
    expectTypeOf<keyof InOr[0]>().toEqualTypeOf<
      Direct | 'owner.' | 'owner.name' | 'owner.address'
    >();
    expectTypeOf<keyof InOr[1]>().toEqualTypeOf<Direct>();

    // ... and for the elements of arrays
    type InElemMatch = NonNullable<
      ValidFilter<Doc, { attachments: { $elemMatch: { 'name.': 1 } } }>['attachments']
    >;
    expectTypeOf<keyof (InElemMatch & { $elemMatch: unknown })['$elemMatch']>().toEqualTypeOf<
      'name' | 'size' | '$and' | '$or' | '$nor' | 'name.'
    >();

    // Offering keys does not make wrong filters valid ...
    // @ts-expect-error unfinished path
    define({ 'owner.': 1 });
    // @ts-expect-error unfinished path in a variable, where excess properties are not checked
    define({ userId: '1', 'owner.': 1 } as { userId: string; 'owner.': number });
    // @ts-expect-error wrong value for an offered key
    define({ owner: undefined, 'owner.name': 1 });

    // ... or valid filters invalid
    define({ owner: { name: 'Ann', address: null } });
    define({ 'owner.address': null, 'owner.name': 'Ann' });
    define({ $or: [{ owner: undefined }, { 'owner.address.city': 'Berlin' }] });
  });
});
