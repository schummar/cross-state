import type { Filter } from '@collection/filter';
import type { StandardSchemaV1 } from '@collection/standardSchema';

export type AuthorizeAll = 'allow-all' | 'disallow-all';

export interface WriteAuthorization<TItem> {
  /** The currently stored item. null if it is about to be created. */
  oldItem: TItem | null;
  /** The item that is about to be stored. null if it is about to be deleted. */
  newItem: TItem | null;
}

export interface Collection<
  TDomain extends string = any,
  TItem extends object = any,
  TId extends keyof TItem = any,
  TUser = any,
> {
  /** Unique name of the collection. Used to route messages. */
  domain: TDomain;
  /** Validates items - on the server before they are stored, on the client before they are used. */
  schema: StandardSchemaV1<any, TItem>;
  /**
   * Validates the filters that clients send, before the server uses them.
   * Without it, only the structure of filters is checked: Clients can't smuggle in anything but the supported operators,
   * but they can query every field that is stored and values have to arrive in the right type - so the transport has to preserve types like Date.
   * With it, the server can restrict filters to known fields and valid values. See `filterSchema` in `cross-state/collection/zod`.
   */
  filter?: StandardSchemaV1<any, Filter<TItem>>;
  /** Name of the field that identifies an item */
  id: TId;
  /**
   * Decides what a user can read. Runs on the server only.
   * - 'allow-all' (default): Everything can be read.
   * - 'disallow-all': Nothing can be read.
   * - A function that returns a filter for the user: They only ever get items that match it - in addition to what they ask for.
   *   It may also return true to allow everything and false to allow nothing for that user.
   */
  authorizeRead?: AuthorizeAll | ((user: TUser) => Filter<TItem> | boolean);
  /**
   * Decides what a user can create, change or delete. Runs on the server only. Writes by the server itself are never checked.
   * - 'disallow-all' (default): Clients can't write anything.
   * - 'allow-all': Clients can write everything.
   * - A function that decides for each write.
   */
  authorizeWrite?: AuthorizeAll | ((change: WriteAuthorization<TItem>, user: TUser) => boolean);
}

export function createCollection<
  TDomain extends string,
  TItem extends object,
  TId extends keyof TItem,
  TUser = unknown,
>(collection: Collection<TDomain, TItem, TId, TUser>): Collection<TDomain, TItem, TId, TUser> {
  return collection;
}
