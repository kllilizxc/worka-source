import { createHash } from 'node:crypto';

type Cursor = { kind: 'body' | 'directory'; revision: string; offset: number; key: string };
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const encode = (value: Cursor) => Buffer.from(JSON.stringify(value)).toString('base64url');
function offset(cursor: string | undefined, kind: Cursor['kind'], revision: string, key: string): number {
  if (!cursor) return 0;
  let value: Cursor;
  try { value = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')); }
  catch { throw new Error('分页游标无效，请重新读取'); }
  if (value.kind !== kind || value.revision !== revision || value.key !== key || !Number.isSafeInteger(value.offset) || value.offset < 0)
    throw new Error('内容已变化或分页游标无效，请重新读取');
  return value.offset;
}

/** Code-point boundaries preserve Unicode while bounding each UTF-8 response. */
export function bodyPage(id: string, body: string, revision: string, cursor?: string) {
  const characters = Array.from(body), start = offset(cursor, 'body', revision, id);
  if (start > characters.length) throw new Error('分页游标超出正文范围');
  const end = Math.min(start + 8000, characters.length);
  return { text: characters.slice(start, end).join(''), revision,
    ...(end < characters.length ? { next: encode({ kind: 'body', revision, offset: end, key: id }) } : {}) };
}

export type DirectoryEntry = { id: string; title: string; summary: string; links: { repo: string; repository?: string; branches: string[] }[] };
/** Page metadata only; fail explicitly if even one record exceeds the response budget. */
export function directoryPage(entries: DirectoryEntry[], search = '', cursor?: string) {
  const term = search.trim().toLocaleLowerCase();
  const matching = entries.filter(entry => [entry.id, entry.title, entry.summary].some(value => value.toLocaleLowerCase().includes(term)));
  const revision = hash(JSON.stringify(matching)), key = hash(term), start = offset(cursor, 'directory', revision, key);
  if (start > matching.length) throw new Error('分页游标超出目录范围');
  const items: DirectoryEntry[] = [];
  for (const entry of matching.slice(start, start + 40)) {
    if (Buffer.byteLength(JSON.stringify([...items, entry])) > 48000) {
      if (!items.length) throw new Error('单条功能目录记录过大，无法分页读取');
      break;
    }
    items.push(entry);
  }
  const end = start + items.length;
  return { items, revision, ...(end < matching.length ? { next: encode({ kind: 'directory', revision, offset: end, key }) } : {}) };
}
