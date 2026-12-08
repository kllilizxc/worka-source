/**
 * Strictly ASCII-ordered lexical rank primitives for reorderable note collections.
 * `'!' < '0'..'9' < 'A'..'Z' < 'a'..'z'` holds in standard UTF-16 string order,
 * so constant-width monotonic head keys and fractional midpoints coexist in one index.
 */
export const ORDER_KEY_ALPHABET = '!0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';

/** Constant-width (17 chars) monotonically decreasing front key: newer revisions always sort first in O(1). */
export function prependOrderKey(revision: number): string {
  if (!Number.isFinite(revision)) throw new Error('Order key revision must be finite');
  const clamped = Math.max(0, Math.min(Number.MAX_SAFE_INTEGER, Math.floor(revision)));
  return '!' + String(Number.MAX_SAFE_INTEGER - clamped).padStart(16, '0');
}

/** Constant-width (17 chars) monotonically increasing tail key: newer revisions always sort last in O(1). */
export function appendOrderKey(revision: number): string {
  if (!Number.isFinite(revision)) throw new Error('Order key revision must be finite');
  const clamped = Math.max(0, Math.min(Number.MAX_SAFE_INTEGER, Math.floor(revision)));
  return 'z' + String(clamped).padStart(16, '0');
}

/** Fractional lexical midpoint strictly between `before` and `after`. */
export function betweenOrderKey(before = '', after?: string): string {
  const maxIndex = ORDER_KEY_ALPHABET.length - 1;
  if (after !== undefined && before >= after) throw new Error('Invalid order key bounds');
  let prefix = '';
  for (let i = 0; i < 96; i++) {
    const low = i < before.length ? ORDER_KEY_ALPHABET.indexOf(before[i]!) : 0;
    const high = after !== undefined && i < after.length ? ORDER_KEY_ALPHABET.indexOf(after[i]!) : maxIndex;
    if (low < 0 || high < 0) throw new Error('Order key contains characters outside ORDER_KEY_ALPHABET');
    if (high - low > 1) return prefix + ORDER_KEY_ALPHABET[Math.floor((low + high) / 2)]!;
    prefix += ORDER_KEY_ALPHABET[low]!;
    if (low < high) after = undefined;
  }
  throw new Error('Order key precision exhausted; rebalance the lane with evenOrderKeys');
}

/** Generates `count` evenly-spaced order keys to rebalance a saturated lane in one transaction. */
export function evenOrderKeys(count: number): string[] {
  const n = Math.max(0, Math.floor(count));
  const out: string[] = [];
  for (let i = 0; i < n; i++) {
    out.push('0' + String((i + 1) * 1024).padStart(10, '0'));
  }
  return out;
}
