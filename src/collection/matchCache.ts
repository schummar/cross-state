import type { Collection } from '@collection/collection';
import { matchesUntyped } from '@collection/filter';
import type { GetParam } from '@collection/types';

/** Remembers for one item, which queries it matches - so equal queries of many connections are only evaluated once. */
export default class MatchCache<TCollection extends Collection> {
  private cache: Map<string, boolean> = new Map();
  private item?: GetParam<TCollection, 'item'>;

  matches(
    item: GetParam<TCollection, 'item'>,
    queryHash: string,
    query: GetParam<TCollection, 'query'>,
  ): boolean {
    if (item !== this.item) {
      this.cache.clear();
      this.item = item;
    }

    let matches = this.cache.get(queryHash);

    if (matches === undefined) {
      matches = matchesUntyped(item, query);
      this.cache.set(queryHash, matches);
    }

    return matches;
  }
}
