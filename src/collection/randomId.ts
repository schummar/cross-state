/**
 * Ids of clients, nodes and epochs. Not guessable: Whoever knows the id of a client could pose as that client -
 * e.g. to make the server take that client's next changes for ones it has processed already.
 */
export function randomId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  let id = '';

  for (const byte of bytes) {
    id += byte.toString(16).padStart(2, '0');
  }

  return id;
}
