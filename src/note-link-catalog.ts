import type { NoteSummary } from './protocol';
import { validHandoffTag, type HomeHandoffTag } from './created-note-contract';

/** Public identity from the same note summaries used by the library. */
export type NoteLinkIdentity = Pick<NoteSummary, 'id' | 'title' | 'icon'> & { accent?: string; pale?: string };
export type ConnectionLinkIdentity = HomeHandoffTag & { kind: 'connection' };
export type SessionLinkIdentity = {
  id: string; title: string; accent: string; pale: string;
  conversationId?: string; continuedFromSessionId?: string; note?: HomeHandoffTag;
};
const text = (value: unknown, max = 1024): value is string => typeof value === 'string' && value.length > 0 && value.length <= max;
const optionalText = (value: unknown) => value === undefined || text(value);

export function validNoteLinkCatalog(value: unknown): value is NoteLinkIdentity[] {
  if (!Array.isArray(value) || value.length > 10000) return false;
  const ids = new Set<string>();
  return value.every(note => {
    if (!note || typeof note !== 'object' || typeof note.id !== 'string' || !note.id || note.id.length > 1024
      || typeof note.title !== 'string' || note.title.length > 10000 || ids.has(note.id)
      || !optionalText(note.accent) || !optionalText(note.pale)) return false;
    ids.add(note.id);
    const icon = note.icon;
    return icon === undefined || icon?.type === 'emoji' && typeof icon.value === 'string' && icon.value.length > 0 && icon.value.length <= 100
      || icon?.type === 'svg' && typeof icon.src === 'string' && icon.src.length > 0 && icon.src.length <= 1048576
        && (icon.monochrome === undefined || typeof icon.monochrome === 'boolean');
  });
}

export function validConnectionLinkCatalog(value: unknown): value is ConnectionLinkIdentity[] {
  return Array.isArray(value) && value.length <= 10000
    && value.every(item => validHandoffTag(item) && item.kind === 'connection')
    && new Set(value.map(item => item.id)).size === value.length;
}

export function validSessionLinkCatalog(value: unknown): value is SessionLinkIdentity[] {
  return Array.isArray(value) && value.length <= 10000 && value.every(item => item && typeof item === 'object'
    && text(item.id) && typeof item.title === 'string' && item.title.length <= 10000
    && text(item.accent) && text(item.pale)
    && optionalText(item.conversationId) && optionalText(item.continuedFromSessionId)
    && (item.note === undefined || validHandoffTag(item.note)))
    && new Set(value.map(item => item.id)).size === value.length;
}
