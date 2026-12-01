import {
  FIELD_OPERATORS,
  InvalidFilterError,
  isOperators,
  LOGICAL_OPERATORS,
  type Filter,
} from '@collection/filter';
import type { StandardSchemaV1 } from '@collection/standardSchema';
import { isObject, isPlainObject } from '@lib/helpers';

type FieldSchemas = Record<string, StandardSchemaV1<any, any>>;

const MAX_DEPTH = 8;

function isSchema(value: unknown): value is StandardSchemaV1<any, any> {
  return (
    (isObject(value) || typeof value === 'function') &&
    isObject((value as any)['~standard']) &&
    typeof (value as any)['~standard'].validate === 'function'
  );
}

/**
 * Standard Schema itself does not tell what a schema consists of. But the common libraries expose it in similar ways:
 * - the fields of an object: `shape` (zod), `entries` (valibot)
 * - the elements of an array: `element` (zod), `item` (valibot)
 * - what is inside of optional(), nullable() etc.: `unwrap()` (zod), `wrapped` (valibot)
 */
function getFields(schema: any): FieldSchemas | undefined {
  const fields = schema.shape ?? schema.entries;
  return isPlainObject(fields) && Object.values(fields).every(isSchema)
    ? (fields as FieldSchemas)
    : undefined;
}

function getElement(schema: any): StandardSchemaV1<any, any> | undefined {
  const element = schema.element ?? schema.item;
  return isSchema(element) ? element : undefined;
}

function unwrap(schema: any): StandardSchemaV1<any, any> {
  for (let depth = 0; depth < MAX_DEPTH; depth++) {
    if (getFields(schema) || getElement(schema)) {
      break;
    }

    const inner: unknown = typeof schema.unwrap === 'function' ? schema.unwrap() : schema.wrapped;

    if (!isSchema(inner)) {
      break;
    }

    schema = inner;
  }

  return schema;
}

function resolveField(
  fields: FieldSchemas,
  key: string,
  path: string,
): { schema: StandardSchemaV1<any, any>; element?: StandardSchemaV1<any, any> } {
  const parts = key.split('.');
  let schema: StandardSchemaV1<any, any> | undefined;
  let current: FieldSchemas | undefined = fields;

  for (const part of parts) {
    schema = current && Object.hasOwn(current, part) ? current[part] : undefined;

    if (!schema) {
      throw new InvalidFilterError(`${path}: unknown field`);
    }

    current = getFields(unwrap(schema));
  }

  return { schema: schema!, element: getElement(unwrap(schema)) };
}

async function parseOperand(
  field: ReturnType<typeof resolveField>,
  value: unknown,
  path: string,
): Promise<unknown> {
  if (value === null) {
    // null is always allowed: It also asks for fields that are not there.
    return null;
  }

  const result = await field.schema['~standard'].validate(value);

  if (!result.issues) {
    return result.value;
  }

  if (field.element && !Array.isArray(value)) {
    // Array fields can also be compared with a single element
    const elementResult = await unwrap(field.element)['~standard'].validate(value);

    if (!elementResult.issues) {
      return elementResult.value;
    }
  }

  throw new InvalidFilterError(
    `${path}: ${result.issues.map((issue) => issue.message).join(', ')}`,
  );
}

async function parseFilter(
  filter: unknown,
  fields: FieldSchemas,
  path: string,
  depth: number,
): Promise<Record<string, unknown>> {
  if (depth > MAX_DEPTH) {
    throw new InvalidFilterError(`${path}: nested too deeply`);
  }

  if (!isPlainObject(filter)) {
    throw new InvalidFilterError(`${path}: expected an object`);
  }

  const parsed: Record<string, unknown> = {};

  for (const [key, condition] of Object.entries(filter)) {
    const keyPath = `${path}.${key}`;

    if (condition === undefined) {
      continue;
    }

    if (LOGICAL_OPERATORS.has(key)) {
      if (!Array.isArray(condition)) {
        throw new InvalidFilterError(`${keyPath}: expected an array`);
      }

      parsed[key] = await Promise.all(
        condition.map((part, index) =>
          parseFilter(part, fields, `${keyPath}[${index}]`, depth + 1),
        ),
      );
      continue;
    }

    if (key.startsWith('$')) {
      throw new InvalidFilterError(`${keyPath}: unknown operator`);
    }

    const field = resolveField(fields, key, keyPath);

    if (!isOperators(condition)) {
      parsed[key] = await parseOperand(field, condition, keyPath);
      continue;
    }

    const operators: Record<string, unknown> = {};

    for (const [operator, operand] of Object.entries(condition)) {
      const operatorPath = `${keyPath}.${operator}`;

      if (operand === undefined) {
        continue;
      }

      if (!FIELD_OPERATORS.has(operator)) {
        throw new InvalidFilterError(`${operatorPath}: unknown operator`);
      }

      if (operator === '$exists') {
        if (typeof operand !== 'boolean') {
          throw new InvalidFilterError(`${operatorPath}: expected a boolean`);
        }

        operators[operator] = operand;
      } else if (operator === '$in' || operator === '$nin') {
        if (!Array.isArray(operand)) {
          throw new InvalidFilterError(`${operatorPath}: expected an array`);
        }

        operators[operator] = await Promise.all(
          operand.map((option, index) => parseOperand(field, option, `${operatorPath}[${index}]`)),
        );
      } else if (operator === '$elemMatch') {
        const elementFields = field.element && getFields(unwrap(field.element));

        if (!elementFields) {
          throw new InvalidFilterError(`${operatorPath}: only possible for arrays of objects`);
        }

        operators[operator] = await parseFilter(operand, elementFields, operatorPath, depth + 1);
      } else {
        operators[operator] = await parseOperand(field, operand, operatorPath);
      }
    }

    parsed[key] = operators;
  }

  return parsed;
}

/** @returns whether a filter schema can be derived from the schema */
export function canDeriveFilterSchema(schema: unknown): boolean {
  return isSchema(schema) && !!getFields(unwrap(schema));
}

/**
 * Creates the schema for filters of a collection from the schema of its items.
 * The server then only accepts filters that address known fields and whose values are valid for these fields.
 * Values pass through the schema of their field - so schemas that coerce (e.g. `z.coerce.date()`) restore values that a transport has turned into something else.
 *
 * Works with object schemas of libraries that expose their fields, like zod and valibot.
 * For anything else, pass the schemas of the fields: `filterSchema({ id: ..., name: ... })`
 */
export function filterSchema<T>(
  model: StandardSchemaV1<any, T>,
): StandardSchemaV1<unknown, Filter<T>>;
export function filterSchema<T>(fields: {
  [K in keyof T]-?: StandardSchemaV1<any, T[K]>;
}): StandardSchemaV1<unknown, Filter<T>>;
export function filterSchema<T>(model: unknown): StandardSchemaV1<unknown, Filter<T>> {
  const fields = isSchema(model) ? getFields(unwrap(model)) : (model as FieldSchemas);

  if (!fields || !Object.values(fields).every(isSchema)) {
    throw new Error(
      'Can not tell the fields of the schema. Pass the schemas of the fields instead: filterSchema({ id: ..., name: ... })',
    );
  }

  return {
    '~standard': {
      version: 1,
      vendor: 'cross-state',
      async validate(value) {
        try {
          return { value: (await parseFilter(value, fields, 'filter', 0)) as Filter<T> };
        } catch (error) {
          if (error instanceof InvalidFilterError) {
            return { issues: [{ message: error.message }] };
          }

          throw error;
        }
      },
    },
  };
}
