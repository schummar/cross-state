import { fromExtendedJson, toExtendedJson } from '@lib/extendedJson';

/**
 * Messages are handed to connections in a form that survives plain JSON: Dates, Maps, Sets and bigints are encoded.
 * So a transport does not have to know anything about the values it carries - `JSON.stringify` is enough.
 */
export function encodeMessages<T>(messages: T[]): T[] {
  return toExtendedJson(messages) as T[];
}

/** Throws if the messages contain something that is not a valid encoding. */
export function decodeMessages<T>(messages: T[]): T[] {
  return fromExtendedJson(messages) as T[];
}
