/** Restore JSON subtree identity after structured-clone transport. Never mutate
 * either snapshot; cursors, errors and revisions remain the caller's concern. */
export function shareJson<T>(before: unknown, after: T): T {
  if (Object.is(before, after)) return before as T;
  if (!before || !after || typeof before !== 'object' || typeof after !== 'object') return after;
  const arrays = Array.isArray(after);
  if (arrays !== Array.isArray(before)) return after;
  const plain = (value: object) => Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null;
  if (!arrays && (!plain(before) || !plain(after))) return after;
  const prior = before as Record<string, unknown>, next = after as Record<string, unknown>;
  const keys = Object.keys(next);
  let equal = keys.length === Object.keys(prior).length && (!arrays || (before as unknown[]).length === (after as unknown[]).length);
  let result: Record<string, unknown> | undefined;
  for (const key of keys) {
    const present = Object.hasOwn(prior, key);
    const value = present ? shareJson(prior[key], next[key]) : next[key];
    if (!present || !Object.is(value, prior[key])) equal = false;
    if (!Object.is(value, next[key])) {
      // Spread/defineProperty keep __proto__ an ordinary own JSON key.
      result ??= arrays ? [...after as unknown[]] as unknown as Record<string, unknown> : { ...next };
      Object.defineProperty(result, key, { value, enumerable: true, configurable: true, writable: true });
    }
  }
  return (equal ? before : result ?? after) as T;
}
