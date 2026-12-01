import { settle } from './fixtures';
import { createClientCollection } from '@collection/client';
import { createCollection } from '@collection/collection';
import { DirectConnection } from '@collection/directConnection';
import { matchesFilter, validateFilter, type Filter } from '@collection/filter';
import { InMemoryStore } from '@collection/inMemoryStore';
import { ServerCollection } from '@collection/server';
import { filterSchema } from '@collection/zod';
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
  meta: z.object({ source: z.string() }).optional(),
});

const schema = filterSchema(Doc);
const viaJson = (filter: Filter<Doc>) => schema.parse(JSON.parse(JSON.stringify(filter)));

describe('filterSchema', () => {
  test('has the type of the filter for the model', () => {
    expectTypeOf(schema.parse({})).toEqualTypeOf<Filter<Doc>>();
  });

  test('accepts all kinds of filters', () => {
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
      { $or: [{ userId: '1' }, { $and: [{ size: 1 }, { $nor: [{ starred: true }] }] }] },
    ];

    for (const filter of filters) {
      expect(schema.parse(filter)).toEqual(filter);
      expect(() => validateFilter(schema.parse(filter))).not.toThrow();
    }
  });

  test('restores dates after a transport that only supports JSON', () => {
    const date = new Date('2026-01-10T12:00:00Z');

    expect(viaJson({ modifiedOn: date })).toEqual({ modifiedOn: date });
    expect(viaJson({ modifiedOn: { $lt: date, $gte: date } })).toEqual({
      modifiedOn: { $lt: date, $gte: date },
    });
    expect(viaJson({ modifiedOn: { $in: [date] } })).toEqual({ modifiedOn: { $in: [date] } });
    expect(viaJson({ $or: [{ deletedOn: { $gt: date } }, { deletedOn: null }] })).toEqual({
      $or: [{ deletedOn: { $gt: date } }, { deletedOn: null }],
    });

    const parsed = viaJson({ modifiedOn: { $lt: date } });
    expect((parsed.modifiedOn as { $lt: Date }).$lt).toBeInstanceOf(Date);
    expect(matchesFilter({ modifiedOn: new Date('2026-01-01') } as Doc, parsed)).toBe(true);
  });

  test.each([
    ['unknown fields', { nope: 1 }],
    ['unknown operators', { userId: { $regex: '.*' } }],
    ['unknown top level operators', { $where: 'true' }],
    ['values of the wrong type', { size: 'big' }],
    ['operands of the wrong type', { size: { $gt: 'big' } }],
    ['values outside of an enum', { folder: 'archive' }],
    ['$in with the wrong element type', { userId: { $in: [1, 2] } }],
    ['$in without an array', { userId: { $in: 'a' } }],
    ['$exists without a boolean', { userId: { $exists: 'yes' } }],
    ['invalid dates', { modifiedOn: { $lt: 'not a date' } }],
    ['invalid nested filters', { $or: [{ nope: 1 }] }],
    ['logical operators without an array', { $and: { userId: '1' } }],
    ['things that are not filters', 'userId=1'],
  ])('rejects %s', (_name, filter) => {
    expect(schema.safeParse(filter).success).toBe(false);
  });

  test('operators hidden in values do not get through', () => {
    // The model's own schema decides about unknown keys: z.object drops them
    expect(schema.parse({ meta: { source: 'x', $gt: 1 } })).toEqual({ meta: { source: 'x' } });
  });

  test('the server rejects filters that do not fit the model', async () => {
    const collection = createCollection({
      domain: 'doc',
      schema: Doc,
      filter: schema,
      id: 'id',
    });
    const server = new ServerCollection({
      collection,
      store: new InMemoryStore({ collection }),
    });
    const client = createClientCollection({
      collection,
      connection: new DirectConnection({ accept: (connection) => server.connect(connection) })
        .client,
    });
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const query = client.getQuery({ nope: 1 } as any);
    using _ = query.subscribe(() => undefined);
    await settle();

    expect(query.get()).toMatchObject({
      status: 'pending',
      error: expect.stringContaining('Invalid query'),
    });
    expect(await client.get({ folder: 'inbox' })).toEqual([]);
    error.mockRestore();
  });
});
