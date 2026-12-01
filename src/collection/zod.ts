import type { Filter } from '@collection/filter';
import { createFilterSchema, type FilterField, type FilterFields } from '@collection/filterSchema';
import type { StandardSchemaV1 } from '@collection/standardSchema';
import { z } from 'zod';

function unwrap(schema: z.ZodType): z.ZodType {
  while (
    schema instanceof z.ZodOptional ||
    schema instanceof z.ZodNullable ||
    schema instanceof z.ZodDefault ||
    schema instanceof z.ZodReadonly ||
    schema instanceof z.ZodLazy
  ) {
    schema = schema.unwrap() as z.ZodType;
  }

  return schema;
}

function toFields(model: z.ZodObject): FilterFields {
  return Object.fromEntries(
    Object.entries(model.shape).map(([key, field]) => [key, toField(field as z.ZodType)]),
  );
}

function toField(schema: z.ZodType): FilterField {
  return {
    schema,
    fields() {
      const inner = unwrap(schema);
      return inner instanceof z.ZodObject ? toFields(inner) : undefined;
    },
    element() {
      const inner = unwrap(schema);
      return inner instanceof z.ZodArray ? toField(inner.element as z.ZodType) : undefined;
    },
  };
}

/**
 * Creates the schema for filters of a collection from the zod schema of its items.
 * Pass it as `filter` to `createCollection`: The server then only accepts filters that address known fields and whose values are valid for these fields.
 * Schemas that coerce (e.g. `z.coerce.date()`) also restore values that a transport has turned into something else.
 */
export function filterSchema<T extends z.ZodObject>(
  model: T,
): StandardSchemaV1<unknown, Filter<z.output<T>>> {
  return createFilterSchema(toFields(model));
}
