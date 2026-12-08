import { readWorkaLocale } from './worka-locale';
import { failureCopy } from './model-failure-message';
import { readHomeSettings } from './home-settings';
import type {CoreStore} from './core/store';
import type {TaskPort} from './domain-ports/tasks';

const safeWakeAt = (ts: number): number => Math.max(0, Math.min(Math.trunc(ts), Number.MAX_SAFE_INTEGER - 1));

/** Rebuildable host projection of task facts. Note authors never send these notices. */
export class SessionNotifications {
  private readonly pending = new Map<string, Promise<void>>();
  private unsubscribe?: () => void;
  private unsubscribeTasks?: () => void;
  private readonly refreshes = new Set<Promise<void>>();
  private paused = false;
  private closed = false;
  private dirtyAll = false;
  private readonly dirtyNotes = new Set<string>();
  constructor(private readonly core: CoreStore, private readonly tasks: Pick<TaskPort, 'progress' | 'available' | 'subscribe'> & Partial<Pick<TaskPort,'unblocks'>>, private readonly onError: (error: unknown) => void) {}
  async start() {
    this.closed = false;
    this.unsubscribe = this.core.subscribe(async event => {
      const ids = new Set<string>();
      for (const change of event.changes) {
        if (change.table === 'notes') ids.add(change.key);
        if (change.table === 'states') {
          if (this.paused) { this.dirtyAll = true; continue; }
          for (const note of await this.core.notesForState(change.key)) ids.add(note.key);
        }
        if (change.table === 'note_db') {
          // Private task records carry their note owner, independent of the record's schema.
          const owner = (change.current?.value as {owner?: string} | undefined)?.owner;
          if (owner) ids.add(owner);
        }
      }
      for (const id of ids) void this.reconcile(id).catch(this.onError);
    });
    this.unsubscribeTasks = this.tasks.subscribe(() => {
      if (this.paused) { this.dirtyAll = true; return; }
      const work = this.refresh(); this.refreshes.add(work);
      void work.catch(this.onError).finally(() => this.refreshes.delete(work));
    });
    await this.refresh();
  }
  private async refresh() {
    if (this.paused) { this.dirtyAll = true; return; }
    if (!this.tasks.available) return;
    for (const note of await this.core.listNotes({includeArchived: true})) {
      if (this.paused) { this.dirtyAll = true; return; }
      await this.reconcile(note.key);
    }
  }
  reconcile(noteId: string): Promise<void> {
    if (this.paused) {
      this.dirtyNotes.add(noteId);
      return Promise.resolve();
    }
    const work = (this.pending.get(noteId) ?? Promise.resolve()).catch(() => {}).then(() => this.sync(noteId));
    this.pending.set(noteId, work);
    void work.finally(() => {if (this.pending.get(noteId) === work) this.pending.delete(noteId);}).catch(() => {});
    return work;
  }
  pause(): void {
    this.paused = true;
  }
  async parkSnapshot(): Promise<{ idle: boolean; nextWakeAt: number | null }> {
    const dirty = this.dirtyAll || this.dirtyNotes.size > 0;
    return {
      idle: this.pending.size === 0 && this.refreshes.size === 0 && !dirty,
      nextWakeAt: dirty ? safeWakeAt(Date.now()) : null,
    };
  }
  resume(): void {
    if (!this.paused) return;
    this.paused = false;
    if (this.closed) {
      this.dirtyAll = false;
      this.dirtyNotes.clear();
      return;
    }
    const flushAll = this.dirtyAll;
    const notes = [...this.dirtyNotes];
    this.dirtyAll = false;
    this.dirtyNotes.clear();
    if (flushAll) {
      const work = this.refresh();
      this.refreshes.add(work);
      void work.catch(this.onError).finally(() => this.refreshes.delete(work));
    }
    for (const noteId of notes) {
      void this.reconcile(noteId).catch(this.onError);
    }
  }
  async close() { this.closed = true; this.unsubscribe?.(); this.unsubscribeTasks?.(); await Promise.allSettled(this.refreshes); await Promise.allSettled(this.pending.values()); }
  private async sync(noteId: string) {
    if (!this.tasks.available) return;
    const note = await this.core.getNote(noteId);
    const tasks = note ? await this.tasks.progress(noteId) : [];
    const prefix = `session-task:${noteId}:`, unblockPrefix = `session-unblock:${noteId}:`;
    const homeEnabled = (await readHomeSettings(this.core)).enabled;
    let unblockReadFailed = false;
    const unblocks = homeEnabled && note && !note.value.archived ? await this.tasks.unblocks?.(noteId).catch(error => {
      unblockReadFailed = true; this.onError(error); return [];
    }) ?? [] : [];
    const notices = await this.core.listNotificationProjected(value => value.key.startsWith(prefix) || value.key.startsWith(unblockPrefix) ? value : undefined);
    const live = new Set<string>();
    for (const task of tasks) {
      const key = `${prefix}${task.id}`, occurrenceId = `${task.sessionId}:${task.revision}`;
      const currentRow = notices.find(row => row.key === key);
      const current = currentRow?.value;
      const kind = task.status === 'blocked' || task.status === 'needs-input' ? 'action' : 'info';
      if (note?.value.archived || task.archived || task.status === 'running') continue;
      // Completion of a connection remains in task history but never alerts the user.
      const connectionCompleted = task.status === 'completed' && Boolean((await this.core.getSession(task.sessionId))?.value.skillConnectionId);
      if (!connectionCompleted) live.add(key);
      if (connectionCompleted) continue; // The sweep below clears prior completion or blocker notices.
      if (task.read) {
        if (current?.occurrenceId === occurrenceId && !current.readAt) await this.core.markNotificationRead(key, {occurrenceId});
        else if (current && current.occurrenceId !== occurrenceId && !current.clearedAt) await this.core.clearNotification(key, {occurrenceId: current.occurrenceId});
        continue;
      }
      if (current?.occurrenceId === occurrenceId) continue;
      const copy = failureCopy(await readWorkaLocale(this.core).catch(() => 'zh-CN'));
      const label = task.status === 'completed' ? copy.taskCompleted : task.status === 'needs-input' ? copy.taskInput : task.status === 'failed' ? copy.taskFailed : copy.taskAttention;
      // Task facts own their conversation but carry no execution provenance.
      await this.core.upsertNotification({key, occurrenceId, kind,
        title: `${task.title} · ${label}`, body: task.summary ?? '', summary: task.summary,
        sourceNoteId: noteId, sourceTaskId: task.id, target: {type: 'conversation', id: task.sessionId}});
    }
    for (const action of unblocks) {
      const key = `${unblockPrefix}${action.itemId}`, occurrenceId = action.requestId;
      live.add(key);
      if (notices.some(row => row.key === key && row.value?.occurrenceId === occurrenceId)) continue;
      await this.core.upsertNotification({key,occurrenceId,kind:'action',sourceNoteId:noteId,sourceTaskId:action.itemId,
        title:action.title,body:action.request,summary:action.label,target:{type:'conversation',id:action.sessionId}});
    }
    for (const row of notices) if (row.value && ((homeEnabled && !unblockReadFailed) || !row.key.startsWith(unblockPrefix)) && !live.has(row.key) && !row.value.clearedAt)
      await this.core.clearNotification(row.key, {occurrenceId: row.value.occurrenceId});
  }
}
