import { createCollection, typedSchema } from '../../src/collection';
import type { GetParam } from '../../src/collection/types';
import { describe, expect, expectTypeOf, test } from 'vite-plus/test';
import { z } from 'zod';

interface Repo {
  id: string;
  name: string;
  project: { name: string };
}

describe('typedSchema', () => {
  const schema = typedSchema<Repo>()(z.looseObject({ id: z.string() }));

  test('types items as T', () => {
    const repos = createCollection({ domain: 'repos', schema, id: 'id' });

    expectTypeOf<GetParam<typeof repos, 'item'>>().toEqualTypeOf<Repo>();
  });

  test('validates with the given schema and keeps the other fields', async () => {
    const repo = { id: 'a', name: 'A', project: { name: 'P' } };

    expect(await schema['~standard'].validate(repo)).toEqual({ value: repo });
    expect(await schema['~standard'].validate({ name: 'A' })).toHaveProperty('issues');
  });

  test('rejects types that contradict the schema', () => {
    // @ts-expect-error id is a string in the schema
    typedSchema<{ id: number }>()(z.looseObject({ id: z.string() }));
  });
});
