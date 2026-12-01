import { settle } from './fixtures';
import { createClientCollection } from '@collection/client';
import { createCollection } from '@collection/collection';
import { DirectConnection } from '@collection/directConnection';
import { matchesFilter, validateFilter, type Filter } from '@collection/filter';
import { filterSchema } from '@collection/filterSchema';
import { InMemoryStore } from '@collection/inMemoryStore';
import { ServerCollection } from '@collection/server';
import type { StandardSchemaV1 } from '@collection/standardSchema';
import * as v from 'valibot';
import { describe, expect, expectTypeOf, test, vi } from 'vite-plus/test';
import { z } from 'zod';

type Doc = z.infer<typeof Doc>;
const Doc = z.object({
  id: z.string(),
  userId: z.string(),
  folder: z.enum(['inbox', 'sent', 'trash']),
  size: z.number(),
  starred: z.boolean().default(false),
  modifiedOn: z.coerce.date(),
  deletedOn: z.coerce.date().nullable().optional(),
  tags: z.array(z.string()),
  meta: z.object({ source: z.string(), importedOn: z.coerce.date().optional() }).optional(),
  attachments: z
    .array(z.object({ name: z.string(), size: z.number(), addedOn: z.coerce.date() }))
    .optional(),
});

const ValibotDoc = v.object({
  id: v.string(),
  size: v.number(),
  tags: v.optional(v.array(v.string())),
  meta: v.nullable(v.object({ source: v.string() })),
  attachments: v.array(v.object({ name: v.string(), size: v.number() })),
});

async function parse<T>(schema: StandardSchemaV1<unknown, T>, value: unknown): Promise<T> {
  const result = await schema['~standard'].validate(value);

  if (result.issues) {
    throw new Error(result.issues.map((issue) => issue.message).join(', '));
  }

  return result.value;
}

const schema = filterSchema(Doc);
const viaJson = (filter: Filter<Doc>) => parse(schema, JSON.parse(JSON.stringify(filter)));

describe('filterSchema', () => {
  test('has the type of the filter for the model', async () => {
    expectTypeOf(await parse(schema, {})).toEqualTypeOf<Filter<Doc>>();
    expectTypeOf(filterSchema(ValibotDoc)).toEqualTypeOf<
      StandardSchemaV1<unknown, Filter<v.InferOutput<typeof ValibotDoc>>>
    >();
  });

  test('accepts all kinds of filters', async () => {
    const filters: Filter<Doc>[] = [
      {},
      { userId: '123' },
      { userId: '123', folder: { $in: ['inbox', 'sent'] }, modifiedOn: { $lt: new Date() } },
      { size: { $gt: 1, $lte: 5 }, starred: { $ne: true } },
      { deletedOn: null },
      { deletedOn: { $exists: false } },
      { tags: 'work' },
      { tags: ['work', 'urgent'] },
      { tags: { $in: ['work'] } },
      { meta: { source: 'import' } },
      { 'meta.source': 'import' },
      { 'meta.source': { $in: ['import', 'manual'] }, 'meta.importedOn': { $lt: new Date() } },
      { attachments: { $elemMatch: { name: 'a.pdf', size: { $gt: 100 } } } },
      { $or: [{ userId: '1' }, { $and: [{ size: 1 }, { $nor: [{ starred: true }] }] }] },
    ];

    for (const filter of filters) {
      const parsed = await parse(schema, filter);
      expect(parsed).toEqual(filter);
      expect(() => validateFilter(parsed)).not.toThrow();
    }
  });

  test('undefined conditions are dropped', async () => {
    expect(await parse(schema, { userId: undefined, size: { $gt: undefined, $lt: 5 } })).toEqual({
      size: { $lt: 5 },
    });
  });

  test('restores dates after a transport that only supports JSON', async () => {
    const date = new Date('2026-01-10T12:00:00Z');

    expect(await viaJson({ modifiedOn: date })).toEqual({ modifiedOn: date });
    expect(await viaJson({ modifiedOn: { $lt: date, $gte: date } })).toEqual({
      modifiedOn: { $lt: date, $gte: date },
    });
    expect(await viaJson({ modifiedOn: { $in: [date] } })).toEqual({
      modifiedOn: { $in: [date] },
    });
    expect(await viaJson({ $or: [{ deletedOn: { $gt: date } }, { deletedOn: null }] })).toEqual({
      $or: [{ deletedOn: { $gt: date } }, { deletedOn: null }],
    });
    expect(await viaJson({ 'meta.importedOn': { $gt: date } })).toEqual({
      'meta.importedOn': { $gt: date },
    });
    expect(await viaJson({ attachments: { $elemMatch: { addedOn: { $lt: date } } } })).toEqual({
      attachments: { $elemMatch: { addedOn: { $lt: date } } },
    });

    const parsed = await viaJson({ modifiedOn: { $lt: date } });
    expect((parsed.modifiedOn as { $lt: Date }).$lt).toBeInstanceOf(Date);
    expect(matchesFilter({ modifiedOn: new Date('2026-01-01') } as Doc, parsed)).toBe(true);
  });

  test.each([
    ['unknown fields', { nope: 1 }, 'filter.nope: unknown field'],
    ['inherited properties', { constructor: 1 }, 'filter.constructor: unknown field'],
    ['unknown nested fields', { 'meta.nope': 1 }, 'filter.meta.nope: unknown field'],
    ['paths through values', { 'userId.length': 1 }, 'unknown field'],
    ['paths through arrays', { 'attachments.name': 'a' }, 'unknown field'],
    ['unknown operators', { userId: { $regex: '.*' } }, 'filter.userId.$regex: unknown operator'],
    ['unknown top level operators', { $where: 'true' }, 'filter.$where: unknown operator'],
    ['values of the wrong type', { size: 'big' }, 'filter.size:'],
    ['operands of the wrong type', { size: { $gt: 'big' } }, 'filter.size.$gt:'],
    ['values outside of an enum', { folder: 'archive' }, 'filter.folder:'],
    ['$in with the wrong element type', { userId: { $in: ['a', 2] } }, 'filter.userId.$in[1]:'],
    ['$in without an array', { userId: { $in: 'a' } }, 'expected an array'],
    ['$exists without a boolean', { userId: { $exists: 'yes' } }, 'expected a boolean'],
    ['invalid dates', { modifiedOn: { $lt: 'not a date' } }, 'filter.modifiedOn.$lt:'],
    ['invalid nested filters', { $or: [{ nope: 1 }] }, 'filter.$or[0].nope: unknown field'],
    ['logical operators without an array', { $and: { userId: '1' } }, 'expected an array'],
    ['$elemMatch on values', { userId: { $elemMatch: {} } }, 'only possible for arrays of objects'],
    ['$elemMatch on arrays of values', { tags: { $elemMatch: {} } }, 'only possible for arrays'],
    [
      'unknown fields in $elemMatch',
      { attachments: { $elemMatch: { nope: 1 } } },
      'filter.attachments.$elemMatch.nope: unknown field',
    ],
    [
      'wrong types in $elemMatch',
      { attachments: { $elemMatch: { size: 'big' } } },
      'filter.attachments.$elemMatch.size:',
    ],
    ['things that are not filters', 'userId=1', 'filter: expected an object'],
  ])('rejects %s', async (_name, filter, message) => {
    const result = await schema['~standard'].validate(filter);
    expect(result.issues?.[0]?.message).toContain(message);
  });

  test('operators hidden in values do not get through', async () => {
    // The model's own schema decides about unknown keys: z.object drops them
    expect(await parse(schema, { meta: { source: 'x', $gt: 1 } })).toEqual({
      meta: { source: 'x' },
    });
  });

  test('works with valibot', async () => {
    const valibotSchema = filterSchema(ValibotDoc);

    const filter = {
      size: { $gt: 1 },
      tags: 'work',
      'meta.source': { $in: ['a', 'b'] },
      attachments: { $elemMatch: { name: 'a.pdf' } },
    };
    expect(await parse(valibotSchema, filter)).toEqual(filter);

    for (const invalid of [
      { nope: 1 },
      { size: 'big' },
      { 'meta.nope': 1 },
      { tags: { $in: [1] } },
      { attachments: { $elemMatch: { size: 'big' } } },
    ]) {
      expect((await valibotSchema['~standard'].validate(invalid)).issues).toBeDefined();
    }
  });

  test('works with the schemas of the fields, for libraries that can not be inspected', async () => {
    const opaque = <T>(check: (value: unknown) => value is T): StandardSchemaV1<unknown, T> => ({
      '~standard': {
        version: 1,
        vendor: 'test',
        validate: (value) =>
          check(value) ? { value } : { issues: [{ message: 'Invalid value' }] },
      },
    });

    const fieldSchema = filterSchema<{ id: string; size: number }>({
      id: opaque((value) => typeof value === 'string'),
      size: opaque((value) => typeof value === 'number'),
    });

    expect(await parse(fieldSchema, { id: 'a', size: { $gt: 1 } })).toEqual({
      id: 'a',
      size: { $gt: 1 },
    });
    await expect(parse(fieldSchema, { size: 'big' })).rejects.toThrow('filter.size: Invalid value');
    await expect(parse(fieldSchema, { nope: 1 })).rejects.toThrow('unknown field');

    expect(() => filterSchema(opaque((value) => typeof value === 'object'))).toThrow(
      'Can not tell the fields of the schema',
    );
  });
});

describe('filter validation of collections', () => {
  function connect(collection: any): any {
    const server = new ServerCollection({
      collection,
      store: new InMemoryStore({ collection }),
    });

    return createClientCollection<any>({
      collection,
      connection: new DirectConnection({ accept: (connection) => server.connect(connection) })
        .client,
    });
  }

  test('by default, filters are validated against the item schema', async () => {
    const client = connect(createCollection({ domain: 'doc', schema: Doc, id: 'id' }));
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const query = client.getQuery({ nope: 1 });
    using _ = query.subscribe(() => undefined);
    await settle();

    expect(query.get()).toMatchObject({
      status: 'pending',
      error: 'Invalid query: filter.nope: unknown field',
    });
    expect(await client.get({ folder: 'inbox', 'meta.source': 'import' })).toEqual([]);
    error.mockRestore();
  });

  test('filter: false only checks the structure', async () => {
    const client = connect(
      createCollection({ domain: 'doc', schema: Doc, filter: false, id: 'id' }),
    );
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    expect(await client.get({ nope: 1 })).toEqual([]);

    const query = client.getQuery({ userId: { $regex: '.*' } });
    using _ = query.subscribe(() => undefined);
    await settle();

    expect(query.get().error).toBe('Invalid query: filter.userId.$regex: unknown operator');
    error.mockRestore();
  });

  test('a custom filter schema can be passed', async () => {
    const client = connect(
      createCollection({
        domain: 'doc',
        schema: Doc,
        filter: filterSchema(Doc.pick({ id: true, userId: true })),
        id: 'id',
      }),
    );
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    expect(await client.get({ userId: '1' })).toEqual([]);

    const query = client.getQuery({ size: 1 });
    using _ = query.subscribe(() => undefined);
    await settle();

    expect(query.get().error).toBe('Invalid query: filter.size: unknown field');
    error.mockRestore();
  });

  test('the server refuses to start if it can not derive the filter schema', () => {
    const schema: StandardSchemaV1<unknown, { id: string }> = {
      '~standard': { version: 1, vendor: 'test', validate: (value) => ({ value: value as any }) },
    };
    const collection = createCollection({ domain: 'opaque', schema, id: 'id' });

    expect(
      () => new ServerCollection({ collection, store: new InMemoryStore({ collection }) }),
    ).toThrow('[opaque] Can not derive the filter schema from the item schema');

    expect(
      () =>
        new ServerCollection({
          collection: { ...collection, filter: false },
          store: new InMemoryStore({ collection }),
        }),
    ).not.toThrow();
  });
});
