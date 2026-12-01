import type { Filter } from '@collection/filter';
import { z } from 'zod';

type AnySchema = z.ZodType;

function unwrap(schema: AnySchema): AnySchema {
  while (
    schema instanceof z.ZodOptional ||
    schema instanceof z.ZodNullable ||
    schema instanceof z.ZodDefault ||
    schema instanceof z.ZodReadonly
  ) {
    schema = schema.unwrap() as AnySchema;
  }

  return schema;
}

function fieldFilterSchema(field: AnySchema): AnySchema {
  const inner = unwrap(field);

  // Array fields can be compared with a whole array or with a single element
  const operand = (
    inner instanceof z.ZodArray ? z.union([inner, unwrap(inner.element as AnySchema)]) : inner
  ).nullable();

  const operators = z
    .strictObject({
      $eq: operand,
      $ne: operand,
      $in: z.array(operand),
      $nin: z.array(operand),
      $gt: operand,
      $gte: operand,
      $lt: operand,
      $lte: operand,
      $exists: z.boolean(),
    })
    .partial()
    .refine((value) => Object.keys(value).length > 0);

  // Operators first: Coercing schemas would happily turn an operator object into something else.
  return z.union([operators, operand]).optional();
}

/**
 * Creates the schema for filters of a collection from the schema of its items.
 * Pass it as `filter` to `createCollection`: The server then only accepts filters with known fields and values of the right types.
 * Schemas that coerce (e.g. `z.coerce.date()`) also restore values that a transport has turned into something else.
 */
export function filterSchema<T extends z.ZodObject>(model: T): z.ZodType<Filter<z.output<T>>> {
  const fields = Object.fromEntries(
    Object.entries(model.shape).map(([key, field]) => [key, fieldFilterSchema(field as AnySchema)]),
  );

  const schema: AnySchema = z.lazy(() =>
    z.strictObject({
      ...fields,
      $and: z.array(schema).optional(),
      $or: z.array(schema).optional(),
      $nor: z.array(schema).optional(),
    }),
  );

  return schema as z.ZodType<Filter<z.output<T>>>;
}
