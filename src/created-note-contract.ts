import { isNotePalette, type NoteIcon, type NotePaletteId } from '@dsh-workbench/runtime/internal';
export type HomeHandoffNote = { id: string; title: string; icon?: NoteIcon; accent: string; pale: string };
export type HomeHandoffTag = HomeHandoffNote & { kind?: 'connection'; gradient?: readonly [string, string] };
export type CreatedNoteEntry = HomeHandoffNote & { callId: string };
export type HomeHandoffStatus = 'queued' | 'running' | 'idle' | 'needs-you' | 'failed' | 'unknown';
export type HomeHandoffSession = {
  id: string;
  title: string;
  status: HomeHandoffStatus;
  paletteId?: NotePaletteId;
  updatedAt?: number;
  parentId?: string;
  conversationId?: string;
  continuedFromSessionId?: string;
  connection?: boolean;
  note?: HomeHandoffTag;
};

/** A session link describes present activity, never completion of a business task. */
export function homeHandoffStatus(session: { status?: string; lastReplyAt?: number }, pendingInteraction = false): HomeHandoffStatus {
  // Missing or explicitly unavailable authority cannot preserve a stale pending label.
  if (!session.status || session.status === 'unknown') return 'unknown';
  if (pendingInteraction || session.status === 'needs-input') return 'needs-you';
  if (session.status === 'running') return 'running';
  if (session.status === 'queued') return 'queued';
  if (session.status === 'failed') return 'failed';
  if (['idle', 'completed', 'stopped'].includes(session.status)) return 'idle';
  return 'unknown';
}
function validNoteTag(note: unknown): note is HomeHandoffNote {
  if (!note || typeof note !== 'object') return false;
  const record = note as Record<string, unknown>;
  const bounded = (value: unknown, max = 1024) => typeof value === 'string' && value.length > 0 && value.length <= max;
  const icon = record.icon as NoteIcon | undefined;
  return bounded(record.id) && typeof record.title === 'string' && record.title.length <= 10000
    && bounded(record.accent) && bounded(record.pale) && (icon === undefined || icon?.type === 'emoji' && bounded(icon.value, 100)
      || icon?.type === 'svg' && bounded(icon.src, 1048576) && (icon.monochrome === undefined || typeof icon.monochrome === 'boolean'));
}
export function validHandoffTag(value: unknown): value is HomeHandoffTag {
  if (!validNoteTag(value)) return false;
  const { kind, gradient } = value as HomeHandoffTag;
  return (kind === undefined || kind === 'connection')
    && (gradient === undefined || kind === 'connection' && Array.isArray(gradient) && gradient.length === 2
      && gradient.every(color => typeof color === 'string' && color.length > 0 && color.length <= 1024));
}
export function validHomeHandoffSessions(value: unknown): value is HomeHandoffSession[] {
  const optId = (v: unknown) => v === undefined || typeof v === 'string' && v.length > 0 && v.length <= 1024;
  return Array.isArray(value) && value.length <= 10000 && value.every(item => item && typeof item === 'object'
    && typeof item.id === 'string' && item.id.length > 0 && item.id.length <= 1024
    && optId(item.parentId) && optId(item.conversationId) && optId(item.continuedFromSessionId)
    && (item.connection === undefined || typeof item.connection === 'boolean')
    && typeof item.title === 'string' && item.title.length <= 10000
    && (item.paletteId === undefined || isNotePalette(item.paletteId))
    && (item.updatedAt === undefined || typeof item.updatedAt === 'number' && Number.isFinite(item.updatedAt))
    && ['queued', 'running', 'idle', 'needs-you', 'failed', 'unknown'].includes(item.status)
    && (item.note === undefined || validHandoffTag(item.note)));
}
export function validCreatedNotes(value: unknown): value is CreatedNoteEntry[] {
  return Array.isArray(value) && value.length <= 10000 && value.every(note => {
    if (!validNoteTag(note)) return false;
    const callId = (note as Record<string, unknown>).callId;
    return typeof callId === 'string' && callId.length > 0 && callId.length <= 1024;
  }) && new Set(value.map(note => note.id)).size === value.length;
}
