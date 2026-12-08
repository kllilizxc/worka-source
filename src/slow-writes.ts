import type { CoreStore, SlowWrite } from './core/store';
import type { RunNarrator } from './run-narrator';
import { noteStateProfile, summarizeProfile } from './state-profile';

/** How often one record may be looked at again after it was reported. */
const RECHECK_MS = 10 * 60_000;
const LARGE_RECORD_BYTES = 256 * 1024;

/**
 * A slow write of a large record may merit moving bulk out of current state.
 * Name it once, on the note that owns it, so the note's Agent can see how
 * large it is and decide what to move out. Repeats of an open card are
 * dropped by the narrator; this only avoids measuring the same record again.
 */
export class SlowWriteReporter {
  private readonly checked = new Map<string, number>();

  constructor(private readonly options: {
    core: CoreStore;
    narrator: Pick<RunNarrator, 'internalFailure'>;
    onError?: (error: unknown) => void;
    now?: () => number;
  }) {}

  report(write: SlowWrite): void {
    const now = this.options.now?.() ?? Date.now();
    const id = `${write.table}\u0000${write.key}`;
    const last = this.checked.get(id);
    if (last !== undefined && now - last < RECHECK_MS) return;
    if (write.valueBytes < LARGE_RECORD_BYTES) return;
    this.checked.set(id, now);
    void this.describe(write).then(described => { if (!described) this.checked.delete(id); }, error => this.options.onError?.(error));
  }

  /** False when the record cannot be attributed yet (a note writes its state before its own record); a later write retries. */
  private async describe(write: SlowWrite): Promise<boolean> {
    const { core, narrator } = this.options;
    const owner = write.table === 'states' ? await this.ownerOf(write.key)
      : write.table === 'note_db' ? await this.noteNamed(write.key.slice(0, write.key.indexOf('/'))) : undefined;
    if ((write.table === 'states' || write.table === 'note_db') && !owner) return false;
    const row = await core.readRecord(write.table, write.key);
    if (!row) return false;
    const bytes = row.revision === write.revision ? write.valueBytes : Buffer.byteLength(JSON.stringify(row.value), 'utf8');
    // A later write may have replaced this record while the report was queued.
    if (bytes < LARGE_RECORD_BYTES) return false;
    const megabytes = (bytes / (1024 * 1024)).toFixed(1);
    const elapsed = Math.round(write.prepareMs + write.persistMs);
    const subject = !owner ? `记录 ${write.table}/${write.key}`
      : write.table === 'note_db' ? `「${owner.name}」的数据库记录 ${write.key.slice(write.key.indexOf('/') + 1)} `
      : `「${owner.name}」的${write.key.endsWith(':config') ? '配置' : '状态'}`;
    const detail = `${subject}约 ${megabytes} MB，一次写入耗时 ${elapsed} ms（准备 ${Math.round(write.prepareMs)} ms，持久化等待 ${Math.round(write.persistMs)} ms）。`;
    // Where the bulk is and how writes treat it: the facts the note's Agent needs to decide what to move out.
    const profile = owner && write.table === 'states' ? await noteStateProfile(core, owner.id, { value: row.value, bytes }).catch(() => undefined) : undefined;
    await narrator.internalFailure(owner ? { noteId: owner.id } : {}, '数据过大拖慢工作台', new Error(detail), profile ? summarizeProfile(profile) : undefined);
    return true;
  }

  private async noteNamed(id: string): Promise<{ id: string; name: string } | undefined> {
    const note = id ? await this.options.core.getNote(id) : undefined;
    return note ? { id: note.key, name: note.value.name } : undefined;
  }

  /** The note whose state or config this is; a shared state belongs to the first note that uses it. */
  private async ownerOf(key: string): Promise<{ id: string; name: string } | undefined> {
    for (const note of await this.options.core.listNotes({ includeArchived: true })) {
      if (note.value.stateRef === key || key === `${note.key}:config`) return { id: note.key, name: note.value.name };
    }
    return undefined;
  }
}
