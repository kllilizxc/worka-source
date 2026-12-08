export const NOTE_STARTUP_QUERY = 'worka-startup';
export const NOTE_STARTUP_HEADER = 'x-worka-note-startup';
export type NoteStartupMode = 'compact' | 'expanded';
export const NOTE_STARTUP_MAX_MODULES = 40;

export function noteStartupName(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 160
    && (value === 'entry-bundle.js' || /^[A-Za-z0-9_-]+-[a-z0-9]{8}\.js$/.test(value));
}

export function noteStartupHeader(value: unknown): string {
  if (!Array.isArray(value) || value.length > NOTE_STARTUP_MAX_MODULES
    || value.some(name => !noteStartupName(name)) || new Set(value).size !== value.length)
    throw new Error('Invalid note startup modules');
  return JSON.stringify(value);
}

export function readNoteStartupHeader(value: string | null): string[] | undefined {
  if (value === null) return;
  if (value.length > 8192) throw new Error('Invalid note startup modules');
  const parsed: unknown = JSON.parse(value); noteStartupHeader(parsed);
  return parsed as string[];
}

/** Static imports always load. Only compiler-owned wrappers imply eager dynamic
 * branches; authored dynamic imports keep their original lazy behavior. */
export function eagerNoteImport(importer: string, target: string, mode: NoteStartupMode, dynamic: boolean): boolean {
  return !dynamic || importer === 'entry-bundle.js' && /^(?:view-runtime|view)-[a-z0-9]{8}\.js$/.test(target)
    || /^view-[a-z0-9]{8}\.js$/.test(importer) && new RegExp(`^(?:view-)?${mode}-[a-z0-9]{8}\\.js$`).test(target);
}
