/** A read-only copy of content actually rendered by the note. No executable
 * HTML, CSS, links, attributes or editor values cross this contract. */
export const NOTE_READ_TAGS = ['div', 'section', 'article', 'p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'ul', 'ol', 'li', 'dl', 'dt', 'dd', 'blockquote', 'pre', 'code', 'strong', 'em', 's', 'small', 'span', 'br', 'hr', 'table', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td', 'figure', 'figcaption'] as const;
export type NoteReadTag = typeof NOTE_READ_TAGS[number];
export type NoteReadNode = string | { tag: NoteReadTag; children: NoteReadNode[] } | { tag: 'img'; alt: string; media?: string };
export interface NoteReadProjection { version: 1; nodes: NoteReadNode[]; truncated: boolean }
export const NOTE_READ_LIMITS = { nodes: 4096, depth: 32, text: 128 * 1024, bytes: 3 * 1024 * 1024 } as const;
const tags = new Set<string>(NOTE_READ_TAGS);

/** Rebuild an allowlisted tree, also when reading fallible local storage. */
export function parseNoteReadProjection(value: unknown, parseMedia: (value: unknown) => string | undefined = () => undefined): NoteReadProjection | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  const row = value as Record<string, unknown>;
  if (row.version !== 1 || typeof row.truncated !== 'boolean' || !Array.isArray(row.nodes)) return;
  let count = 0, text = 0, mediaBytes = 0, images = 0;
  const read = (values: unknown[], depth: number): NoteReadNode[] => {
    if (depth > NOTE_READ_LIMITS.depth) throw new Error('Projection too deep');
    return values.map(item => {
      if (++count > NOTE_READ_LIMITS.nodes) throw new Error('Projection too large');
      if (typeof item === 'string') { text += item.length; if (text > NOTE_READ_LIMITS.text) throw new Error('Projection text too large'); return item; }
      if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error('Invalid projection node');
      const node = item as Record<string, unknown>;
      if (node.tag === 'img' && typeof node.alt === 'string' && node.alt.length <= 1024) {
        const media = parseMedia(node.media);
        if (media) { images++; mediaBytes += Math.ceil((media.length - media.indexOf(',') - 1) * 3 / 4); if (images > 8 || mediaBytes > 2 * 1024 * 1024) throw new Error('Projection media too large'); }
        return { tag: 'img', alt: node.alt, ...(media ? { media } : {}) };
      }
      if (typeof node.tag !== 'string' || !tags.has(node.tag) || !Array.isArray(node.children)) throw new Error('Invalid projection element');
      return { tag: node.tag as NoteReadTag, children: read(node.children, depth + 1) };
    });
  };
  try {
    const projection: NoteReadProjection = { version: 1, nodes: read(row.nodes, 0), truncated: row.truncated };
    if (new TextEncoder().encode(JSON.stringify(projection)).byteLength > NOTE_READ_LIMITS.bytes) return;
    return projection;
  } catch { return; }
}
