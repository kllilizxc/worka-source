import { noteCodeIndexHeader, type NoteCodeIndex } from '../note-code-contract';
import { noteCodePrefix } from './note-code';

/** Bounded current-file descriptions, returned only inside an authorized HTML
 * response. Cache misses continue through their original static GET. */
export function addNoteCodeIndex(index: NoteCodeIndex, name: string, body: Buffer, type: string) {
  const prefix = noteCodePrefix(body, type);
  if (!prefix || body.length - prefix.bytes > 1536) return;
  const candidate = { ...index, [name]: { ...prefix, tail: body.subarray(prefix.bytes).toString('base64') } };
  try { noteCodeIndexHeader(candidate); Object.assign(index, candidate); } catch { /* The remaining files keep their ordinary requests. */ }
}

/** Only the compiled document's local stylesheet links, never media or state. */
export function noteStylesheets(html: string): string[] {
  const files = new Set<string>();
  for (const [tag] of html.matchAll(/<link\b[^>]*>/gi)) {
    const rel = /\brel\s*=\s*(["'])(.*?)\1/i.exec(tag)?.[2];
    const href = /\bhref\s*=\s*(["'])(.*?)\1/i.exec(tag)?.[2];
    if (!rel?.split(/\s+/).includes('stylesheet') || !href) continue;
    const name = href.replace(/^\.\//, '');
    if (name.length <= 160 && /^[A-Za-z0-9_-][A-Za-z0-9_.-]*\.css$/.test(name) && !name.includes('..')) files.add(name);
    if (files.size === 8) break;
  }
  return [...files];
}
