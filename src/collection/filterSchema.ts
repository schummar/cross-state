import {
  FIELD_OPERATORS,
  InvalidFilterError,
  isOperators,
  LOGICAL_OPERATORS,
  type Filter,
} from '@collection/filter';
import type { StandardSchemaV1 } from '@collection/standardSchema';
import { isPlainObject } from '@lib/helpers';

/** What is known about a field of an item. Nested parts are given as functions, so recursive models are possible. */
export interface FilterField {
  /** Validates values of the field */
  schema: StandardSchemaV1<any, any>;
  /** If the field holds an object: Its fields. Makes them addressable in dot notation. */
  fields?: () => FilterFields | undefined;
  /** If the field holds an array: Its elements. */
  element?: () => FilterField | undefined;
}

export type FilterFields = Record<string, FilterField>;

const MAX_DEPTH = 8;

function resolveField(fields: FilterFields, key: string, path: string): FilterField {
  let field: FilterField | undefined;
  let current: FilterFields | undefined = fields;

  for (const part of key.split('.')) {
    field = current && Object.hasOwn(current, part) ? current[part] : undefined;

    if (!field) {
      throw new InvalidFilterError(`${path}: unknown field`);
    }

    current = field.fields?.();
  }

  return field!;
}

async function parseOperand(field: FilterField, value: unknown, path: string): Promise<unknown> {
  if (value === null) {
    // null is always allowed: It also asks for fields that are not there.
    return null;
  }

  const result = await field.schema['~standard'].validate(value);

  if (!result.issues) {
    return result.value;
  }

  const element = Array.isArray(value) ? undefined : field.element?.();

  if (element) {
    // Array fields can also be compared with a single element
    const elementResult = await element.schema['~standard'].validate(value);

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
  fields: FilterFields,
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
        const elementFields = field.element?.()?.fields?.();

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

/**
 * Creates a schema for filters from a description of the fields of an item.
 * Only filters that address known fields and whose values are valid for these fields pass.
 * Values pass through the schema of their field - so schemas that coerce restore values that a transport has turned into something else.
 *
 * This is the building block for adapters of schema libraries, like `cross-state/collection/zod`.
 */
export function createFilterSchema<T>(fields: FilterFields): StandardSchemaV1<unknown, Filter<T>> {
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
