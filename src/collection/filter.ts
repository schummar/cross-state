import { deepEqual } from '@lib/equals';
import { isPlainObject } from '@lib/helpers';

type IsAny<T> = 0 extends 1 & T ? true : false;

/** Objects whose fields can be addressed. Arrays, dates and other built-ins are treated as values. */
type Nested<T> = T extends
  | readonly unknown[]
  | Date
  | Map<any, any>
  | Set<any>
  | ((...args: any[]) => any)
  ? never
  : T extends object
    ? T
    : never;

/** The type of the field at a path. Fields below something optional are optional themselves. */
export type FilterPathValue<T, P extends string> = P extends keyof T
  ? T[P]
  : P extends `${infer K}.${infer Rest}`
    ? K extends keyof T
      ? FilterPathValue<Nested<NonNullable<T[K]>>, Rest> extends infer V
        ? // A path that leads nowhere stays invalid, even if it goes through something optional
          [V] extends [never]
          ? never
          : V | Extract<T[K], null | undefined>
        : never
      : never
    : never;

/**
 * For array fields, a filter can refer to the whole array or to its elements - like in MongoDB.
 * Optional fields can be compared with null, which also stands for "not there".
 */
export type FilterValue<V> =
  | (V extends readonly (infer U)[] ? U | V : V)
  | (undefined extends V ? null : never);

export interface FilterOperators<V> {
  /** Equal. For array fields: The array contains the value. */
  $eq?: FilterValue<V>;
  /** Not equal */
  $ne?: FilterValue<V>;
  /** Equal to any of the values */
  $in?: readonly FilterValue<V>[];
  /** Equal to none of the values */
  $nin?: readonly FilterValue<V>[];
  $gt?: FilterValue<V>;
  $gte?: FilterValue<V>;
  $lt?: FilterValue<V>;
  $lte?: FilterValue<V>;
  /** Whether the field is present. null counts as present, undefined does not. */
  $exists?: boolean;
  /** For arrays of objects: At least one element matches all conditions of the filter. */
  $elemMatch?: NonNullable<V> extends readonly (infer U)[]
    ? [Nested<U>] extends [never]
      ? never
      : Filter<Nested<U>>
    : never;
}

export type FieldFilter<V> = FilterValue<V> | FilterOperators<V>;

/**
 * Describes a subset of the items of a collection, using a subset of the MongoDB query language:
 * `{ userId: '123', folder: { $in: ['inbox', 'sent'] }, modifiedOn: { $lt: new Date() } }`
 *
 * All conditions have to be met. `{}` matches everything.
 *
 * This type only knows the direct fields of an item, which keeps it cheap.
 * Fields of nested objects can be addressed in dot notation (`{ 'address.city': 'Berlin' }`) wherever a filter is passed to a function - see `ValidFilter`.
 */
export type Filter<T> =
  IsAny<T> extends true
    ? Record<string, any>
    : { [K in keyof T & string]?: FieldFilter<T[K]> } & {
        /** All filters have to match */
        $and?: readonly Filter<T>[];
        /** At least one filter has to match */
        $or?: readonly Filter<T>[];
        /** None of the filters may match */
        $nor?: readonly Filter<T>[];
      };

type ValidCondition<V, C> = C extends { $elemMatch: infer E }
  ? Omit<FilterOperators<V>, '$elemMatch'> & {
      $elemMatch: NonNullable<V> extends readonly (infer U)[]
        ? [Nested<U>] extends [never]
          ? never
          : ValidFilter<Nested<U>, E>
        : never;
    }
  : FieldFilter<V>;

// A mapped type over a type parameter keeps tuples and arrays intact
type ValidFilterList<T, L> = { [I in keyof L]: ValidFilter<T, L[I]> };

// Keys of `string` would match any text - including wrong keys - so they are left out
type FieldNames<T> = keyof T extends infer K
  ? K extends string
    ? string extends K
      ? never
      : K
    : never
  : never;

/**
 * The keys that could be meant by the key `K`, as far as it is written:
 * the fields next to its last segment, and - if it leads to an object - the fields of that object.
 * Only the path that `K` describes is looked at.
 */
type NextKeys<T, K, Prefix extends string = ''> = K extends `$${string}`
  ? never
  : K extends `${infer Head}.${infer Rest}`
    ? Head extends keyof T
      ? [Nested<NonNullable<T[Head]>>] extends [never]
        ? never
        : NextKeys<Nested<NonNullable<T[Head]>>, Rest, `${Prefix}${Head}.`>
      : `${Prefix}${FieldNames<T>}`
    : | `${Prefix}${FieldNames<T>}`
      | (K extends keyof T & string
          ? [Nested<NonNullable<T[K]>>] extends [never]
            ? never
            : `${Prefix}${K}.${FieldNames<Nested<NonNullable<T[K]>>>}`
          : never);

/**
 * Keys that are not part of the given filter, but could be written next. They only serve completions and error messages:
 * the direct fields, the logical operators and - one step at a time - the next segments of the paths that are already there.
 */
type SuggestedKeys<T, F> = {
  [K in FieldNames<T> | '$and' | '$or' | '$nor' | NextKeys<T, keyof F>]?: unknown;
};

/**
 * Checks a given filter `F` against the item type `T` - including fields of nested objects in dot notation.
 * Only the keys that are actually used are looked at, instead of listing all possible paths of `T`. So big item types stay cheap.
 * Arrays are not traversed by paths - use `$elemMatch` to look into their elements.
 *
 * Meant for function parameters: `function find<const F>(filter: FilterInput<T, F>)`
 */
export type ValidFilter<T, F> =
  IsAny<T> extends true
    ? F
    : {
        [K in keyof F]: K extends '$and' | '$or' | '$nor'
          ? F[K] extends readonly unknown[]
            ? ValidFilterList<T, F[K]>
            : readonly Filter<T>[] | undefined
          : K extends keyof T
            ? ValidCondition<T[K], F[K]> | undefined
            : K extends `${string}.${string}`
              ? [FilterPathValue<T, K>] extends [never]
                ? never
                : ValidCondition<FilterPathValue<T, K>, F[K]> | undefined
              : never;
      } & SuggestedKeys<T, F>;

/** A filter as function parameter: Evaluates to the given filter `F` if it is valid - and otherwise to what would be valid, so the error shows up at the wrong key. */
// The bare `F` in the true branch is what lets TypeScript infer it. The other members only serve completions:
// `Filter<T>` describes the direct fields, the checked filter offers the next segments of dotted keys - also inside of logical operators and `$elemMatch`.
export type FilterInput<T, F> = [F] extends [ValidFilter<T, F>]
  ? F | Filter<T> | NoInfer<ValidFilter<T, F>>
  : ValidFilter<T, F>;

export const LOGICAL_OPERATORS: Set<string> = new Set(['$and', '$or', '$nor']);
export const FIELD_OPERATORS: Set<string> = new Set([
  '$eq',
  '$ne',
  '$in',
  '$nin',
  '$gt',
  '$gte',
  '$lt',
  '$lte',
  '$exists',
  '$elemMatch',
]);
const MAX_DEPTH = 8;

export function isOperators(value: unknown): value is Record<string, unknown> {
  if (!isPlainObject(value)) {
    return false;
  }

  const keys = Object.keys(value);
  return keys.length > 0 && keys.every((key) => key.startsWith('$'));
}

function equals(a: unknown, b: unknown): boolean {
  if (a === null || a === undefined || b === null || b === undefined) {
    // Like in MongoDB, null also stands for "not there"
    return (a ?? null) === (b ?? null);
  }

  if (a instanceof Date && b instanceof Date) {
    return a.getTime() === b.getTime();
  }

  if (typeof a === 'object' && typeof b === 'object') {
    return deepEqual(a, b);
  }

  return a === b;
}

/** @returns negative, zero or positive - or undefined if the values can not be compared, because they are of different types */
function compare(a: unknown, b: unknown): number | undefined {
  if (a instanceof Date && b instanceof Date) {
    return a.getTime() - b.getTime();
  }

  if (
    (typeof a === 'number' && typeof b === 'number') ||
    (typeof a === 'bigint' && typeof b === 'bigint') ||
    (typeof a === 'string' && typeof b === 'string') ||
    (typeof a === 'boolean' && typeof b === 'boolean')
  ) {
    return a < b ? -1 : a > b ? 1 : 0;
  }

  return undefined;
}

/** Applies a test to a value - or, if it is an array, to the array itself and each of its elements. */
function some(value: unknown, test: (value: unknown) => boolean): boolean {
  return test(value) || (Array.isArray(value) && value.some(test));
}

function matchesOperator(value: unknown, operator: string, operand: unknown): boolean {
  switch (operator) {
    case '$eq':
      return some(value, (x) => equals(x, operand));

    case '$ne':
      return !some(value, (x) => equals(x, operand));

    case '$in':
      return (operand as unknown[]).some((option) => some(value, (x) => equals(x, option)));

    case '$nin':
      return !(operand as unknown[]).some((option) => some(value, (x) => equals(x, option)));

    case '$gt':
      return some(value, (x) => (compare(x, operand) ?? 0) > 0);

    case '$gte':
      return some(value, (x) => (compare(x, operand) ?? -1) >= 0);

    case '$lt':
      return some(value, (x) => (compare(x, operand) ?? 0) < 0);

    case '$lte':
      return some(value, (x) => (compare(x, operand) ?? 1) <= 0);

    case '$exists':
      return (value !== undefined) === operand;

    case '$elemMatch':
      return (
        Array.isArray(value) &&
        value.some(
          (element) => isPlainObject(element) && matchesUntyped(element, operand as object),
        )
      );

    default:
      return false;
  }
}

/** Dot notation only leads through objects. Arrays are not traversed. */
function getPath(item: unknown, path: string): unknown {
  if (!path.includes('.')) {
    return (item as Record<string, unknown>)[path];
  }

  let value = item;

  for (const key of path.split('.')) {
    if (!isPlainObject(value)) {
      return undefined;
    }

    value = value[key];
  }

  return value;
}

/** Decides whether an item is part of a filter. Runs on the client and the server. */
export function matchesFilter<T, const F>(item: T, filter: FilterInput<T, F>): boolean {
  return matchesUntyped(item, filter as object);
}

/** The direct fields of an item that a filter looks at: `{ 'address.city': 'Berlin', $or: [{ a: 1 }] }` -> address, a */
export function filterFields(filter: object, fields: Set<string> = new Set()): Set<string> {
  for (const [key, condition] of Object.entries(filter)) {
    if (LOGICAL_OPERATORS.has(key)) {
      for (const part of condition as object[]) {
        filterFields(part, fields);
      }
    } else {
      fields.add(key.split('.')[0]!);
    }
  }

  return fields;
}

/** Like matchesFilter, for places where the type of the item is not known. */
export function matchesUntyped(item: unknown, filter: object): boolean {
  for (const [key, condition] of Object.entries(filter)) {
    if (condition === undefined) {
      continue;
    }

    if (key === '$and') {
      if (!(condition as object[]).every((part) => matchesUntyped(item, part))) {
        return false;
      }
    } else if (key === '$or') {
      if (!(condition as object[]).some((part) => matchesUntyped(item, part))) {
        return false;
      }
    } else if (key === '$nor') {
      if ((condition as object[]).some((part) => matchesUntyped(item, part))) {
        return false;
      }
    } else {
      const value = getPath(item, key);

      if (isOperators(condition)) {
        for (const [operator, operand] of Object.entries(condition)) {
          if (operand !== undefined && !matchesOperator(value, operator, operand)) {
            return false;
          }
        }
      } else if (!matchesOperator(value, '$eq', condition)) {
        return false;
      }
    }
  }

  return true;
}

export class InvalidFilterError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidFilterError';
  }
}

function validateValue(value: unknown, path: string, depth: number): void {
  if (depth > MAX_DEPTH) {
    throw new InvalidFilterError(`${path}: nested too deeply`);
  }

  if (
    value === null ||
    value === undefined ||
    value instanceof Date ||
    typeof value === 'string' ||
    typeof value === 'boolean' ||
    typeof value === 'bigint' ||
    (typeof value === 'number' && !Number.isNaN(value))
  ) {
    return;
  }

  if (Array.isArray(value)) {
    for (const [index, element] of value.entries()) {
      validateValue(element, `${path}[${index}]`, depth + 1);
    }

    return;
  }

  if (isPlainObject(value)) {
    for (const [key, element] of Object.entries(value)) {
      if (key.startsWith('$')) {
        throw new InvalidFilterError(`${path}: unexpected operator "${key}"`);
      }

      validateValue(element, `${path}.${key}`, depth + 1);
    }

    return;
  }

  throw new InvalidFilterError(`${path}: unsupported value`);
}

/**
 * Makes sure that an untrusted value is a filter and only uses supported operators.
 * That also means, that it is safe to pass on to a database that understands the same query language.
 * @throws InvalidFilterError
 */
export function validateFilter<T = any>(filter: unknown, path = 'filter', depth = 0): Filter<T> {
  if (depth > MAX_DEPTH) {
    throw new InvalidFilterError(`${path}: nested too deeply`);
  }

  if (!isPlainObject(filter)) {
    throw new InvalidFilterError(`${path}: expected an object`);
  }

  for (const [key, condition] of Object.entries(filter)) {
    const keyPath = `${path}.${key}`;

    if (condition === undefined) {
      continue;
    }

    if (LOGICAL_OPERATORS.has(key)) {
      if (!Array.isArray(condition)) {
        throw new InvalidFilterError(`${keyPath}: expected an array`);
      }

      for (const [index, part] of condition.entries()) {
        validateFilter(part, `${keyPath}[${index}]`, depth + 1);
      }
    } else if (key.startsWith('$')) {
      throw new InvalidFilterError(`${keyPath}: unknown operator`);
    } else if (isOperators(condition)) {
      for (const [operator, operand] of Object.entries(condition)) {
        if (!FIELD_OPERATORS.has(operator)) {
          throw new InvalidFilterError(`${keyPath}.${operator}: unknown operator`);
        }

        if ((operator === '$in' || operator === '$nin') && !Array.isArray(operand)) {
          throw new InvalidFilterError(`${keyPath}.${operator}: expected an array`);
        }

        if (operator === '$exists' && typeof operand !== 'boolean') {
          throw new InvalidFilterError(`${keyPath}.${operator}: expected a boolean`);
        }

        if (operator === '$elemMatch') {
          validateFilter(operand, `${keyPath}.${operator}`, depth + 1);
          continue;
        }

        validateValue(operand, `${keyPath}.${operator}`, depth + 1);
      }
    } else {
      validateValue(condition, keyPath, depth + 1);
    }
  }

  return filter as Filter<T>;
}

/**
 * Checks a filter that is not passed to a function right away - including dot notation:
 * `const mine = defineFilter<Email>()({ 'owner.id': '123' })`
 */
export function defineFilter<T>(): <const F>(filter: FilterInput<T, F>) => Filter<T> {
  return (filter) => filter as Filter<T>;
}

/** Combine filters, so that all of them have to match. */
export function andFilters<T>(...filters: Filter<T>[]): Filter<T> {
  const relevant = filters.filter((filter) => Object.keys(filter).length > 0);

  if (relevant.length <= 1) {
    return relevant[0] ?? {};
  }

  return { $and: relevant } as Filter<T>;
}
