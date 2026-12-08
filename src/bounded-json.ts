/**
 * Bounded JSON encoding for preview payloads. Serializes only enough of a
 * value to render a short preview, stopping at the requested limit, so a
 * large stored result never materializes its full JSON text for a summary.
 */

export interface BoundedText { text: string; truncated: boolean }

/** Serialize only enough JSON to render a short preview, stopping at the limit. */
export function boundedJson(value: unknown, limit: number): string {
  const max = Math.max(0, Math.trunc(limit));
  const result = writeBoundedJson(value, max, new WeakSet<object>());
  if (!result.truncated) return result.text;
  // Keep the public preview contract stable: the visible marker is one
  // character beyond the requested content budget, just like truncateDetail.
  return result.text.slice(0, max).padEnd(max, ' ') + '…';
}

export function writeBoundedJson(value: unknown, limit: number, seen: WeakSet<object>): BoundedText {
  if (value === null) return fits('null', limit);
  if (typeof value === 'string') return quoteBounded(value, limit);
  if (typeof value === 'number' || typeof value === 'boolean') return fits(JSON.stringify(value) ?? 'null', limit);
  if (typeof value !== 'object') return fits('null', limit);
  if (seen.has(value)) return fits('[Circular]', limit, true);

  const array = Array.isArray(value);
  const open = array ? '[' : '{';
  const close = array ? ']' : '}';
  if (limit <= open.length) return { text: open.slice(0, limit), truncated: true };
  seen.add(value);
  let text = open;
  let truncated = false;
  if (array) {
    for (let index = 0; index < value.length; index += 1) {
      const prefix = index === 0 ? '' : ',';
      const childLimit = limit - text.length - prefix.length;
      if (childLimit <= 0) { truncated = true; break; }
      const child = writeBoundedJson(value[index], childLimit, seen);
      text += prefix + child.text;
      if (child.truncated) { truncated = true; break; }
    }
  } else {
    let first = true;
    for (const key in value) {
      if (!Object.prototype.hasOwnProperty.call(value, key)) continue;
      const prefix = first ? '' : ',';
      const keyValue = quoteBounded(key, Math.max(0, limit - text.length - prefix.length - 2));
      const propertyPrefix = prefix + keyValue.text + ':';
      const childLimit = limit - text.length - propertyPrefix.length;
      if (keyValue.truncated || childLimit <= 0) { truncated = true; break; }
      const child = writeBoundedJson((value as Record<string, unknown>)[key], childLimit, seen);
      text += propertyPrefix + child.text;
      if (child.truncated) { truncated = true; break; }
      first = false;
    }
  }
  seen.delete(value);
  if (!truncated && text.length + close.length <= limit) text += close;
  else truncated = true;
  return { text, truncated };
}

function fits(text: string, limit: number, truncated = false): BoundedText {
  return text.length <= limit ? { text, truncated } : { text: text.slice(0, limit), truncated: true };
}

export function quoteBounded(value: string, limit: number): BoundedText {
  if (limit <= 0) return { text: '', truncated: true };
  let text = '"';
  for (const character of value) {
    const encoded = JSON.stringify(character)?.slice(1, -1) ?? '';
    if (text.length + encoded.length + 1 > limit) return { text, truncated: true };
    text += encoded;
  }
  if (text.length + 1 > limit) return { text, truncated: true };
  return { text: text + '"', truncated: false };
}
