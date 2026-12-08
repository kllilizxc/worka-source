/** Host-readable record relationships. Paths are JSON pointers into a source row. */
export interface RecordRoutingDeclaration {
  /** Native collection or a read-only paged note query. */
  collection?: string;
  query?: string;
  input?: Record<string, import('./types').JsonValue>;
  /** Query result row array and optional continuation token. */
  items?: string;
  next?: string;
  route?: {path:string;param:string};
  id: string;
  label?: string;
  /** Additional stable addresses of this same record, read from row fields. */
  aliases?: readonly (string|{items:string;id:string})[];
  session?: string;
  /** Optional durable follow-up facts on the owning record (owner, version, pause and next step). */
  followUp?: string;
  links?: readonly { noteId: string; recordId: string }[];
  /** Equal identities connect records within one desktop. */
  identities?: readonly { namespace: string; value: string }[];
}
export function validateRecordRouting(value: unknown): RecordRoutingDeclaration[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 32) throw Error('Invalid record routing declarations');
  const pointer = (v: unknown) => typeof v === 'string' && v.startsWith('/') && v.length <= 512;
  return value.map(raw => {
    if (!raw || typeof raw !== 'object') throw Error('Invalid record routing declaration');
    const d = raw as RecordRoutingDeclaration;
    if (Object.keys(d).some(key=>!['collection','query','input','items','next','route','id','label','aliases','session','followUp','links','identities'].includes(key)) || !!d.collection === !!d.query || [d.collection, d.query].some(v => v !== undefined && !/^[A-Za-z][A-Za-z\d_-]*$/.test(v))
      || d.route !== undefined && (!d.route || typeof d.route.path!=='string' || !d.route.path.startsWith('/') || typeof d.route.param!=='string' || !d.route.path.split('/').includes(':'+d.route.param))
      || !pointer(d.id) || [d.label,d.session,d.followUp,d.items,d.next].some(v => v !== undefined && !pointer(v))
      || d.query && !d.items
      || d.aliases !== undefined && (!Array.isArray(d.aliases) || d.aliases.length>16 || d.aliases.some(value=>typeof value==='string'?!pointer(value):!value||!pointer(value.items)||!pointer(value.id)))
      || d.links !== undefined && (!Array.isArray(d.links) || d.links.length > 32 || d.links.some(link => !link || !(link.noteId === '$self' || pointer(link.noteId)) || !pointer(link.recordId)))
      || d.identities !== undefined && (!Array.isArray(d.identities) || d.identities.length > 16 || d.identities.some(key => !key || typeof key.namespace !== 'string' || !key.namespace.trim() || !pointer(key.value))))
      throw Error('Invalid record routing declaration');
    if (d.input !== undefined && (!d.input || typeof d.input !== 'object' || Array.isArray(d.input))) throw Error('Invalid record routing query input');
    return JSON.parse(JSON.stringify(d));
  });
}
