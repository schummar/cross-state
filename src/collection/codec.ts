/**
 * Encodes values so that they survive plain JSON - on the wire and in the client's storage.
 *
 * Dates and bigints become strings with a marker in front: `~d<milliseconds>` and `~n<digits>`.
 * Maps and sets become objects with a single marked key: `{ "~m": [[key, value], ...] }` and `{ "~s": [...] }`.
 * Strings and keys that happen to start with the marker get it doubled, so nothing can be mistaken for something else.
 * Everything else stays as it is: Values without such content are not even copied.
 */
const MARK = '~';

export function encode(value: unknown): unknown {
  switch (typeof value) {
    case 'string':
      return value.startsWith(MARK) ? MARK + value : value;

    case 'bigint':
      return `${MARK}n${value}`;

    case 'object':
      break;

    default:
      return value;
  }

  if (value === null) {
    return value;
  }

  if (value instanceof Date) {
    return `${MARK}d${value.getTime()}`;
  }

  if (value instanceof Map) {
    return { [`${MARK}m`]: Array.from(value, ([k, v]) => [encode(k), encode(v)]) };
  }

  if (value instanceof Set) {
    return { [`${MARK}s`]: Array.from(value, encode) };
  }

  if (Array.isArray(value)) {
    let result: unknown[] | undefined;

    for (let index = 0; index < value.length; index++) {
      const encoded = encode(value[index]);

      if (encoded !== value[index]) {
        result ??= value.slice();
        result[index] = encoded;
      }
    }

    return result ?? value;
  }

  const keys = Object.keys(value);
  let result: Record<string, unknown> | undefined;

  for (const [index, key] of keys.entries()) {
    const item = (value as Record<string, unknown>)[key];
    const encoded = encode(item);
    const escape = key.startsWith(MARK);

    if (!result && (encoded !== item || escape)) {
      result = copyFirst(value as Record<string, unknown>, keys, index);
    }

    if (result) {
      result[escape ? MARK + key : key] = encoded;
    }
  }

  return result ?? value;
}

/** A new object with the first `count` fields of the given one */
function copyFirst(
  value: Record<string, unknown>,
  keys: string[],
  count: number,
): Record<string, unknown> {
  const result: Record<string, unknown> = {};

  for (let index = 0; index < count; index++) {
    result[keys[index]!] = value[keys[index]!];
  }

  return result;
}

/** Throws if the value contains something that `encode` would not produce. */
export function decode(value: unknown): unknown {
  if (typeof value === 'string') {
    if (!value.startsWith(MARK)) {
      return value;
    }

    const rest = value.slice(2);

    switch (value[1]) {
      case MARK:
        return value.slice(1);

      case 'd': {
        const time = Number(rest);

        if (rest === '' || (Number.isNaN(time) && rest !== 'NaN')) {
          throw new Error('Invalid encoding: date');
        }

        return new Date(time);
      }

      case 'n':
        return BigInt(rest);

      default:
        throw new Error('Invalid encoding: unknown marker');
    }
  }

  if (typeof value !== 'object' || value === null) {
    return value;
  }

  if (Array.isArray(value)) {
    let result: unknown[] | undefined;

    for (let index = 0; index < value.length; index++) {
      const decoded = decode(value[index]);

      if (decoded !== value[index]) {
        result ??= value.slice();
        result[index] = decoded;
      }
    }

    return result ?? value;
  }

  const keys = Object.keys(value);
  let result: Record<string, unknown> | undefined;

  for (const [index, key] of keys.entries()) {
    if (key === '__proto__') {
      // Nothing that `encode` would produce from the objects we send. Copied into a new object, it would become that object's prototype.
      throw new Error('Invalid encoding: __proto__');
    }

    const item = (value as Record<string, unknown>)[key];
    const marked = key.startsWith(MARK);

    if (marked && key[1] !== MARK) {
      if (!Array.isArray(item) || keys.length !== 1) {
        throw new Error('Invalid encoding: container');
      }

      if (key === `${MARK}m`) {
        return new Map(
          item.map((entry) => {
            if (!Array.isArray(entry) || entry.length !== 2) {
              throw new Error('Invalid encoding: map entry');
            }

            return [decode(entry[0]), decode(entry[1])];
          }),
        );
      }

      if (key === `${MARK}s`) {
        return new Set(item.map(decode));
      }

      throw new Error('Invalid encoding: unknown marker');
    }

    const decoded = decode(item);

    if (!result && (decoded !== item || marked)) {
      result = copyFirst(value as Record<string, unknown>, keys, index);
    }

    if (result) {
      result[marked ? key.slice(1) : key] = decoded;
    }
  }

  return result ?? value;
}

/**
 * Messages are handed to connections in a form that survives plain JSON.
 * So a transport does not have to know anything about the values it carries - `JSON.stringify` is enough.
 */
export function encodeMessages<T>(messages: T[]): T[] {
  return encode(messages) as T[];
}

/** Throws if the messages contain something that is not a valid encoding. */
export function decodeMessages<T>(messages: T[]): T[] {
  return decode(messages) as T[];
}

export function encodeToString(value: unknown): string {
  return JSON.stringify(encode(value));
}

export function decodeFromString(value: string): unknown {
  return decode(JSON.parse(value));
}

const serialized = new WeakMap<object, string>();

/**
 * The JSON of an encoded message. Kept per message object: A change that goes to many connections is the same object for all of them,
 * so it is serialized once - not once per connection.
 */
export function messageToJson(message: unknown): string {
  if (typeof message !== 'object' || message === null) {
    return JSON.stringify(message);
  }

  let json = serialized.get(message);

  if (json === undefined) {
    json = JSON.stringify(message);
    serialized.set(message, json);
  }

  return json;
}

/** `JSON.stringify([domain, messages])` - with the messages serialized by `messageToJson` */
export function frameToJson(domain: string, messages: readonly unknown[]): string {
  let json = `[${JSON.stringify(domain)},[`;

  for (let index = 0; index < messages.length; index++) {
    json += (index > 0 ? ',' : '') + messageToJson(messages[index]);
  }

  return `${json}]]`;
}
