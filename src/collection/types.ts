import { type Collection } from '@collection/collection';
import type { Filter } from '@collection/filter';

export type GetParams<T extends Collection> =
  T extends Collection<infer TDomain, infer TItem, infer TId, infer TUser>
    ? {
        domain: TDomain;
        item: TItem;
        query: Filter<TItem>;
        id: TId;
        user: TUser;
      }
    : never;

type ParamKey = keyof GetParams<any>;

export type GetParam<
  TCollection extends Collection,
  TParam extends ParamKey,
> = GetParams<TCollection>[TParam];

export type GetParamIntersection<
  TCollections extends Collection[],
  TParam extends ParamKey,
> = TCollections extends [infer TFirst extends Collection, ...infer TRest extends Collection[]]
  ? GetParam<TFirst, TParam> & GetParamIntersection<TRest, TParam>
  : unknown;

export type GetIdType<TCollection extends Collection> = GetParam<TCollection, 'item'>[GetParam<
  TCollection,
  'id'
>];
