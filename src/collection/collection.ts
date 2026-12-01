import type { Filter } from '@collection/filter';
import type { StandardSchemaV1 } from '@collection/standardSchema';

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
   * Restricts what a user can read: Users only ever get items that match the returned filter - in addition to what they ask for.
   * Return true to allow everything and false to allow nothing. Runs on the server only.
   * By default, everything can be read.
   */
  auth?: (user: TUser) => Filter<TItem> | boolean;
  /**
   * Decides whether a user may create, change or delete an item. Runs on the server only.
   * By default, clients can't write anything. Set to false to turn off the check and allow every write.
   */
  authorizeWrite?: false | ((change: WriteAuthorization<TItem>, user: TUser) => boolean);
}

export function createCollection<
  TDomain extends string,
  TItem extends object,
  TId extends keyof TItem,
  TUser = unknown,
>(collection: Collection<TDomain, TItem, TId, TUser>): Collection<TDomain, TItem, TId, TUser> {
  return collection;
}
