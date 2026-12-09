import { isPlainObject } from '@lib/helpers';

const MAX_DEPTH = 4;
const MAX_ENTRIES = 32;
const MAX_STRING_LENGTH = 1024;

/**
 * Whether something that a client has sent can be the id of an item: a string, number, boolean or date - or a plain structure of those.
 * Anything that a database could mistake for an expression (like `{ $ne: null }`) is not, and neither is anything oversized.
 */
export function isValidId(value: unknown, depth = 0): boolean {
  switch (typeof value) {
    case 'string':
      return value.length <= MAX_STRING_LENGTH;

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
        return value.length <= MAX_ENTRIES && value.every((entry) => isValidId(entry, depth + 1));
      }

      if (!isPlainObject(value)) {
        return false;
      }

      const entries = Object.entries(value);

      return (
        entries.length <= MAX_ENTRIES &&
        entries.every(
          ([key, entry]) =>
            // Neither an operator, nor something that a database refuses to store
            key !== '' &&
            !key.startsWith('$') &&
            !key.includes('\0') &&
            key.length <= MAX_STRING_LENGTH &&
            isValidId(entry, depth + 1),
        )
      );
    }

    default:
      return false;
  }
}
