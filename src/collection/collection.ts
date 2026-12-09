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
   *   It has to answer synchronously: Anything else - like a promise - allows nothing.
   */
  authorizeRead?: AuthorizeAll | ((user: TUser) => Filter<TItem> | boolean);
  /**
   * Decides what a user can create, change or delete. Runs on the server only. Writes by the server itself are never checked.
   * - 'disallow-all' (default): Clients can't write anything.
   * - 'allow-all': Clients can write everything.
   * - A function that decides for each write. Only `true` allows it. It may return a promise, e.g. to look something up -
   *   keep in mind that the writes of a collection are processed one after another, so everyone waits for it.
   */
  authorizeWrite?:
    | AuthorizeAll
    | ((change: WriteAuthorization<TItem>, user: TUser) => boolean | Promise<boolean>);
}

export function createCollection<
  TDomain extends string,
  TItem extends object,
  TId extends keyof TItem,
  TUser = unknown,
>(collection: Collection<TDomain, TItem, TId, TUser>): Collection<TDomain, TItem, TId, TUser> {
  return collection;
}

type BaseItem<TBase extends Collection> =
  TBase extends Collection<any, infer TItem> ? TItem : never;
type BaseId<TBase extends Collection> = TBase extends Collection<any, any, infer TId> ? TId : never;
type BaseUser<TBase extends Collection> =
  TBase extends Collection<any, any, any, infer TUser> ? TUser : never;

export interface ProjectionOptions<
  TBase extends Collection,
  TDomain extends string,
  TItem extends object,
  TUser = BaseUser<TBase>,
> {
  /** Unique name of the projection. Clients use it like the domain of a collection. */
  domain: TDomain;
  /**
   * What clients get to see of an item. Required: Whatever clients write is parsed with it before it is merged into the stored item,
   * so they can't smuggle in anything else. Use a schema that drops unknown fields (like zod objects by default, but not `.passthrough()`).
   */
  schema: StandardSchemaV1<any, TItem>;
  /** Validates the filters that clients send - in addition to the `filter` of the base collection. */
  filter?: StandardSchemaV1<any, Filter<TItem>>;
  /**
   * Turns a stored item into what a user gets to see. The result is parsed with `schema`.
   * Without it, the stored item is parsed with `schema` - that is only done once per change, for all connections.
   */
  project?: (item: BaseItem<TBase>, user: TUser) => unknown;
  /**
   * Turns what a user has written back into a stored item. `item` is the stored item, or null if it is about to be created.
   * `projection` has been parsed with `schema`. The result is validated with the schema of the base collection.
   * @default The fields that the user can see are replaced by `projection`: a visible field that is left out is removed. Hidden fields stay.
   */
  merge?: (item: BaseItem<TBase> | null, projection: TItem, user: TUser) => BaseItem<TBase>;
  /** Decides what a user can read - as a filter on the stored items. Runs on the server only. @default 'allow-all' */
  authorizeRead?: AuthorizeAll | ((user: TUser) => Filter<BaseItem<TBase>> | boolean);
  /** Decides what a user can write - with the stored items before and after the change. Runs on the server only. @default 'disallow-all' */
  authorizeWrite?:
    | AuthorizeAll
    | ((change: WriteAuthorization<BaseItem<TBase>>, user: TUser) => boolean | Promise<boolean>);
}

/** A view of a collection: Clients use it like a collection, the server derives it from the base collection. */
export type Projection<
  TBase extends Collection = Collection,
  TDomain extends string = any,
  TItem extends object = any,
  TUser = BaseUser<TBase>,
> = Collection<TDomain, TItem, Extract<BaseId<TBase>, keyof TItem>, TUser> & {
  base: TBase;
  project?: (item: any, user: any) => unknown;
  merge?: (item: any, projection: any, user: any) => any;
};

/**
 * Defines what clients get to see of a collection - instead of the full items. Serve it with the `projections` option of the base collection's server.
 * Clients use it like any other collection.
 */
export function createProjection<
  TBase extends Collection,
  TDomain extends string,
  TItem extends object,
  TUser = BaseUser<TBase>,
>(
  base: TBase,
  options: ProjectionOptions<TBase, TDomain, TItem, TUser>,
): Projection<TBase, TDomain, TItem, TUser> {
  return { ...options, id: base.id, base } as unknown as Projection<TBase, TDomain, TItem, TUser>;
}

export function isProjection(collection: Collection): collection is Projection {
  return 'base' in collection && !!(collection as { base?: unknown }).base;
}
