import type { FilterPathValue } from '@collection/filter';
import { deepEqual } from '@lib/equals';

/**
 * One step of a partial update: Set the field at `path` to `value` - or remove the field, if there is no value.
 * Paths use dot notation and lead through nested objects only.
 */
export type ChangeOp = [path: string, value: unknown] | [path: string];

type IsAny<T> = 0 extends 1 & T ? true : false;

/**
 * Checks the changes `C` against the item type `T`: Direct fields and fields of nested objects in dot notation (`{ 'address.city': 'Berlin' }`).
 * `undefined` removes a field, so it is only accepted for optional fields.
 */
export type ValidChanges<T, C> =
  IsAny<T> extends true
    ? C
    : {
        [K in keyof C]: K extends keyof T
          ? T[K]
          : K extends `${string}.${string}`
            ? FilterPathValue<T, K>
            : never;
      };

/** Changes as function parameter: Evaluates to the given changes `C` if they are valid - and otherwise to what would be valid, so the error shows up at the wrong key. */
export type ChangesInput<T, C> = [C] extends [ValidChanges<T, C>]
  ? C | Partial<T>
  : ValidChanges<T, C>;

const FORBIDDEN_SEGMENTS = new Set(['__proto__', 'constructor', 'prototype']);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) {
    return false;
  }

  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

export function isChangeOps(value: unknown): value is ChangeOp[] {
  return (
    Array.isArray(value) &&
    value.every(
      (op) =>
        Array.isArray(op) && (op.length === 1 || op.length === 2) && typeof op[0] === 'string',
    )
  );
}

/** `{ a: 1, 'b.c': undefined }` -> `[['a', 1], ['b.c']]` */
export function toChangeOps(changes: Record<string, unknown>): ChangeOp[] {
  return Object.entries(changes).map(([path, value]): ChangeOp =>
    value === undefined ? [path] : [path, value],
  );
}

/** What has to be changed in the direct fields of `before` to get `after`. */
export function diffChangeOps(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
): ChangeOp[] {
  const ops: ChangeOp[] = [];

  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (after[key] === undefined) {
      if (before[key] !== undefined) {
        ops.push([key]);
      }
    } else if (!deepEqual(before[key], after[key])) {
      ops.push([key, after[key]]);
    }
  }

  return ops;
}

/**
 * Applies changes without touching the given item. Objects on the way are copied, missing ones are created.
 * Throws if a path leads through something that is not a plain object.
 */
export function applyChangeOps<T>(item: T, ops: readonly ChangeOp[]): T {
  let result: Record<string, unknown> = { ...(item as Record<string, unknown>) };
  const copied = new Set<object>([result]);

  for (const op of ops) {
    const segments = op[0].split('.');
    let target = result;

    for (const [index, segment] of segments.entries()) {
      if (segment === '' || FORBIDDEN_SEGMENTS.has(segment)) {
        throw new Error(`Invalid path "${op[0]}"`);
      }

      if (index === segments.length - 1) {
        if (op.length === 1) {
          delete target[segment];
        } else {
          target[segment] = op[1];
        }
        break;
      }

      let next = target[segment];

      if (next === undefined || next === null) {
        next = {};
      } else if (!isPlainObject(next)) {
        throw new Error(`Path "${op[0]}" does not lead through objects`);
      } else if (!copied.has(next)) {
        next = { ...next };
      }

      copied.add(next as object);
      target[segment] = next;
      target = next as Record<string, unknown>;
    }
  }

  // Keeps the type, e.g. for callers that compare by reference
  result = result as Record<string, unknown>;
  return result as T;
}

/** Combines changes that are made one after the other. Earlier steps that a later one overrides anyway are dropped. */
export function mergeChangeOps(
  earlier: readonly ChangeOp[],
  later: readonly ChangeOp[],
): ChangeOp[] {
  const result = [...earlier];

  for (const op of later) {
    const path = op[0];

    for (let index = result.length - 1; index >= 0; index--) {
      const other = result[index]![0];

      if (other === path || other.startsWith(`${path}.`)) {
        result.splice(index, 1);
      }
    }

    result.push(op);
  }

  return result;
}
