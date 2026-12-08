/** Revision/query-bound continuations shared by generated and derived pages. */
export function encodePageCursor(signature: string, position: number): string {
  return btoa(JSON.stringify({ signature, position })).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}
export function decodePageCursor(cursor: string | undefined, signature: string): number {
  if (cursor === undefined) return -1;
  if (typeof cursor !== 'string' || cursor.length > 32768) throw new Error('Invalid collection cursor');
  let value: { signature?: unknown; position?: unknown };
  try { value = JSON.parse(atob(cursor.replaceAll('-', '+').replaceAll('_', '/'))); }
  catch { throw new Error('Invalid collection cursor'); }
  if (!value || value.signature !== signature || !Number.isSafeInteger(value.position) || (value.position as number) < 0)
    throw Object.assign(new Error('Collection cursor is stale or belongs to another query; restart pagination'), { code: 'collection-stale' });
  return value.position as number;
}
