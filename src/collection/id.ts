import { isPlainObject } from '@lib/helpers';

const MAX_DEPTH = 4;

/**
 * Whether something that a client has sent can be the id of an item: a string, number, boolean or date - or a plain structure of those.
 * Anything that a database could mistake for an expression (like `{ $ne: null }`) is not.
 */
export function isValidId(value: unknown, depth = 0): boolean {
  switch (typeof value) {
    case 'string':
    case 'boolean':
      return true;

    case 'number':
      return Number.isFinite(value);

    case 'object': {
      if (value === null || depth >= MAX_DEPTH) {
        return false;
      }

      if (value instanceof Date) {
        return !Number.isNaN(value.getTime());
      }

      if (Array.isArray(value)) {
        return value.every((entry) => isValidId(entry, depth + 1));
      }

      return (
        isPlainObject(value) &&
        Object.entries(value).every(
          ([key, entry]) => !key.startsWith('$') && isValidId(entry, depth + 1),
        )
      );
    }

    default:
      return false;
  }
}
