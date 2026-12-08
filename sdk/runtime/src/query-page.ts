import { boundedJsonStringify, JsonLimitError, utf8Bytes } from './bounded-json';
import { decodePageCursor, encodePageCursor } from './page-cursor';
import { resourceKey } from './resources';
import type { JsonValue } from './types';
import { defaultQueryPageBytes, DISPLAY_JSON_BYTES } from './display-budget';

export interface QueryPageInput { cursor?: string; limit?: number; maxBytes?: number }
export interface QueryPage<T> { items: T[]; revision: string; total: number; next?: string }
/** Business owns filtering/order/projection; the SDK owns continuations and wire bounds. */
export async function queryPage<T>(rows: Pick<readonly T[], 'length' | 'at'>, input: QueryPageInput, options: { revision: string; scope: JsonValue }): Promise<QueryPage<T>> {
  const total = rows.length;
  if (!Number.isSafeInteger(total) || total < 0) throw new Error('Invalid query row count');
  const { cursor, limit = 50, maxBytes = defaultQueryPageBytes(), ...business } = input;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100 || !Number.isSafeInteger(maxBytes) || maxBytes < 256 || maxBytes > DISPLAY_JSON_BYTES)
    throw new Error('Invalid query page budget');
  if (typeof options.revision !== 'string' || !options.revision) throw new Error('A query page requires a source revision');
  const identity = resourceKey('query-page', [options.scope, business as JsonValue, options.revision]);
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(identity));
  const signature = [...new Uint8Array(digest)].map(value => value.toString(16).padStart(2, '0')).join('');
  const after = decodePageCursor(cursor, signature);
  if (after >= total) throw Object.assign(new Error('Collection cursor is stale or belongs to another query; restart pagination'), { code: 'collection-stale' });
  const page: QueryPage<T> = { items: [], revision: options.revision, total };
  let itemBytes = 0;
  for (let index = after + 1; index < total && page.items.length < limit; index++) {
    const next = index + 1 < total ? encodePageCursor(signature, index) : undefined;
    const envelope = { items: [], revision: page.revision, total: page.total, ...(next ? { next } : {}) };
    const item = rows.at(index)!;
    let bytes: number;
    try { bytes = utf8Bytes(boundedJsonStringify(item, maxBytes)); }
    catch (error) { if (!(error instanceof JsonLimitError) || !page.items.length) throw error; break; }
    const required = utf8Bytes(boundedJsonStringify(envelope, maxBytes)) + itemBytes + bytes + page.items.length;
    if (required > maxBytes) { if (!page.items.length) throw new JsonLimitError(maxBytes); break; }
    page.items.push(item);
    itemBytes += bytes;
    if (next) page.next = next; else delete page.next;
  }
  // Even an empty page's metadata belongs to the same byte budget.
  boundedJsonStringify(page, maxBytes);
  return page;
}
