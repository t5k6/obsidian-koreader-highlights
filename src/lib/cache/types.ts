import type { Cache } from "src/types";

/**
 * Extension of the minimal Cache that supports iteration and bulk operations.
 * Enables utility operations like predicate-based deletion without
 * exposing underlying implementation details.
 */
export interface IterableCache<K, V> extends Cache<K, V> {
  /** Number of entries in the cache. */
  readonly size: number;

  /** Iterates over all non-expired keys. */
  keys(): IterableIterator<K>;

  /** Iterates over all non-expired values. */
  values(): IterableIterator<V>;

  /** Iterates over all non-expired entries. */
  entries(): IterableIterator<[K, V]>;

  /** Deletes entries matching the predicate. Returns count deleted. */
  deleteWhere(predicate: (key: K, value: V) => boolean): number;
}
