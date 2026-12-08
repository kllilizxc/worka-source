import type { JsonValue } from '../runtime/types';

/** Same limits as the SDK's useViewState; the host is the authority. */
export const NOTE_VIEW_STATE_LIMITS = Object.freeze({ keys: 64, keyLength: 128, bytes: 64 * 1024 });
const PREFIX = 'worka:note-view-state:';

type Storage = Pick<globalThis.Storage, 'getItem' | 'setItem' | 'removeItem'>;
type Values = Record<string, JsonValue>;

function storage(): Storage | undefined {
  try { return globalThis.localStorage; } catch { return undefined; }
}

/** Per-viewer UI memory for one note: this browser profile only, never synced or shared. */
export function readNoteViewState(noteId: string, store: Storage | undefined = storage()): Values | null {
  const raw = store?.getItem(PREFIX + noteId);
  if (!raw) return null;
  try {
    const value: unknown = JSON.parse(raw);
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Values : null;
  } catch { return null; }
}

export function writeNoteViewState(noteId: string, input: unknown, store: Storage | undefined = storage()): { accepted: boolean } {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('View state must be an object of keys');
  const entries = Object.entries(input as Record<string, unknown>);
  if (entries.length > NOTE_VIEW_STATE_LIMITS.keys) throw new Error(`View state keeps at most ${NOTE_VIEW_STATE_LIMITS.keys} keys per note`);
  for (const [key] of entries) if (!key || key.length > NOTE_VIEW_STATE_LIMITS.keyLength) throw new Error('Invalid view state key');
  const encoded = JSON.stringify(input);
  if (new TextEncoder().encode(encoded).byteLength > NOTE_VIEW_STATE_LIMITS.bytes) throw new Error('View state exceeds 64 KiB');
  if (!store) return { accepted: false };
  try {
    if (entries.length) store.setItem(PREFIX + noteId, encoded); else store.removeItem(PREFIX + noteId);
    return { accepted: true };
  } catch {
    // Quota or a blocked profile: UI memory is a convenience, never a failure.
    return { accepted: false };
  }
}
