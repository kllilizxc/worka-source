/** The budget is decoded UTF-8 JSON bytes, not JavaScript heap usage. */
export class JsonLimitError extends Error {
  readonly code = 'resource_json_limit';
  constructor(readonly limitBytes: number) {
    super(`Display resource JSON exceeds ${limitBytes} bytes; use a smaller projection or pagination`);
    this.name = 'JsonLimitError';
  }
}

/** Count without allocating a second, encoded copy of an already received frame. */
export function utf8Bytes(text: string): number {
  let bytes = 0;
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    if (code < 0x80) bytes++;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && index + 1 < text.length && text.charCodeAt(index + 1) >= 0xdc00 && text.charCodeAt(index + 1) <= 0xdfff) { bytes += 4; index++; }
    else bytes += 3;
  }
  return bytes;
}

/**
 * Serialize JSON incrementally: reject while visiting a string/collection instead
 * of first allocating JSON.stringify(value), which can be arbitrarily large.
 * Inputs are resource wire values (plain JSON); undefined object fields are omitted.
 * This cannot prevent a provider, getter or toJSON hook from allocating its input.
 */
export function boundedJsonStringify(value: unknown, limitBytes: number): string {
  if (!Number.isSafeInteger(limitBytes) || limitBytes < 0) throw new RangeError('Invalid JSON byte limit');
  const chunks: string[] = [];
  let chunk = '', bytes = 0;
  const append = (text: string, size = text.length) => {
    if (bytes + size > limitBytes) throw new JsonLimitError(limitBytes);
    bytes += size;
    chunk += text;
    if (chunk.length >= 4096) { chunks.push(chunk); chunk = ''; }
  };
  const string = (text: string) => {
    // Every UTF-16 code unit costs at least one byte, even before JSON escaping.
    if (text.length + bytes + 2 > limitBytes) throw new JsonLimitError(limitBytes);
    append('"');
    for (let index = 0; index < text.length; index++) {
      const code = text.charCodeAt(index);
      if (code === 0x22) append('\\"');
      else if (code === 0x5c) append('\\\\');
      else if (code === 8) append('\\b');
      else if (code === 9) append('\\t');
      else if (code === 10) append('\\n');
      else if (code === 12) append('\\f');
      else if (code === 13) append('\\r');
      else if (code < 0x20) append(`\\u${code.toString(16).padStart(4, '0')}`);
      else if (code < 0x80) append(text[index]!);
      else if (code < 0x800) append(text[index]!, 2);
      else if (code >= 0xd800 && code <= 0xdbff && index + 1 < text.length && text.charCodeAt(index + 1) >= 0xdc00 && text.charCodeAt(index + 1) <= 0xdfff) { append(text.slice(index, index + 2), 4); index++; }
      else if (code >= 0xd800 && code <= 0xdfff) append(`\\u${code.toString(16)}`);
      else append(text[index]!, 3);
    }
    append('"');
  };
  const normalize = (input: unknown, key: string): unknown => {
    if (input !== null && (typeof input === 'object' || typeof input === 'bigint') && typeof (input as { toJSON?: unknown }).toJSON === 'function') {
      input = (input as { toJSON(key: string): unknown }).toJSON(key);
    }
    if (input instanceof Number || input instanceof String || input instanceof Boolean) input = input.valueOf();
    return input;
  };
  const omitted = (input: unknown) => input === undefined || typeof input === 'function' || typeof input === 'symbol';
  type Container = { value: object; iterator: Iterator<[string, unknown]>; array: boolean; first: boolean };
  const stack: Container[] = [];
  const ancestors = new Set<object>();
  function* entries(input: object, array: boolean): Generator<[string, unknown]> {
    if (array) {
      const list = input as unknown[];
      const length = list.length;
      for (let index = 0; index < length; index++) yield [String(index), list[index]];
    } else {
      // Avoid allocating Object.entries() and copying an unbounded set of values.
      for (const key in input) if (Object.hasOwn(input, key)) yield [key, (input as Record<string, unknown>)[key]];
    }
  }
  const visit = (input: unknown) => {
    if (input === null || omitted(input)) { append('null'); return; }
    if (typeof input === 'string') { string(input); return; }
    if (typeof input === 'number') { append(Number.isFinite(input) ? String(input) : 'null'); return; }
    if (typeof input === 'boolean') { append(String(input)); return; }
    if (typeof input === 'bigint') throw new TypeError('Cannot serialize BigInt as JSON');
    const object = input as object;
    if (ancestors.has(object)) throw new TypeError('Cannot serialize circular JSON');
    const array = Array.isArray(object);
    append(array ? '[' : '{');
    ancestors.add(object);
    stack.push({ value: object, iterator: entries(object, array), array, first: true });
  };
  value = normalize(value, '');
  if (omitted(value)) throw new TypeError('Resource result must be JSON');
  visit(value);
  while (stack.length) {
    const frame = stack[stack.length - 1]!;
    const next = frame.iterator.next();
    if (next.done) {
      append(frame.array ? ']' : '}');
      ancestors.delete(frame.value); stack.pop(); continue;
    }
    const [key, input] = next.value;
    const item = normalize(input, key);
    if (!frame.array && omitted(item)) continue;
    if (!frame.first) append(',');
    frame.first = false;
    if (!frame.array) { string(key); append(':'); }
    visit(item);
  }
  if (chunk) chunks.push(chunk);
  return chunks.join('');
}

/** Fetch bodies are decoded by the carrier before these bytes reach the reader. */
export async function readBoundedJson(response: Response, limitBytes: number): Promise<unknown> {
  if (!Number.isSafeInteger(limitBytes) || limitBytes < 0) throw new RangeError('Invalid JSON byte limit');
  if (!response.body) return JSON.parse('');
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const parts: string[] = [];
  let bytes = 0, part = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > limitBytes) throw new JsonLimitError(limitBytes);
      part += decoder.decode(value, { stream: true });
      if (part.length >= 4096) { parts.push(part); part = ''; }
    }
    parts.push(part + decoder.decode());
    return JSON.parse(parts.join(''));
  } catch (error) {
    // Cancel before exposing an overflow; do not continue buffering the remainder.
    // Cancellation may itself fail when the carrier is already disconnected.
    void reader.cancel(error).catch(() => {});
    throw error;
  } finally { reader.releaseLock(); }
}
