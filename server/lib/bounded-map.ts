/**
 * bounded-map.ts — the one way to fill a map that lives as long as the server (#948). A memo keyed by folder, file or URL grows with everything the server
 * ever saw unless something drops its old entries, so `test/guards/map-bounds.test.ts` wants a limit on each. No imports, so any module can use it.
 */

/**
 * Put `value` under `key` at the newest end of `map` and drop the oldest entries past `cap`. Call it on a hit as well, with the value found: the oldest
 * entry is then the least recently used one.
 */
export function putNewest<K, V>(map: Map<K, V>, key: K, value: V, cap: number): void {
  map.delete(key);
  map.set(key, value);
  while (map.size > cap) map.delete(map.keys().next().value as K);
}
