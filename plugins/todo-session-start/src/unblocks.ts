import type { TaskSessionScope } from '../../../src/domain-ports/tasks';
import type { WorkaBackendApp, SessionTaskUnblock } from '@realiz3r/worka/host';
import { z } from '@realiz3r/worka-runtime';
import { activeExecutableContract } from '../../../src/note-capabilities';
import { sessionLinkSchema, todoStatusSchema, unblockActionSchema } from '../../../templates/todo-note/model';

const sessionItemsPage = z.object({
  items: z.array(z.object({itemId: z.string(), title: z.string(), status: todoStatusSchema,
    sessions: z.array(sessionLinkSchema), archived: z.boolean().optional()})),
  next: z.string().optional(),
});
const progressPage = z.object({items: z.array(z.object({status: z.string().optional(), recordedAt: z.number().int().nonnegative().optional()}))});
type Host = {core: Pick<WorkaBackendApp['core'], 'getNote' | 'getSession' | 'subscribe'>; requireEngine: WorkaBackendApp['requireEngine']};
type Note = NonNullable<Awaited<ReturnType<Host['core']['getNote']>>>['value'];
const unblockContract = (note: Note | undefined) => {
  const contract = note && activeExecutableContract(note);
  return note?.codeVersion && note.desktopId && !note.archived && !note.draft
    && contract?.update?.dataVersion === 'todo-note@4'
    && ['sessionItems', 'unblockRequest'].every(name => contract.queries.some(query => query.name === name)) ? contract : undefined;
};

/** Read the Todo's published queries; the host never scans private Todo records. */
export class TodoUnblocks {
  private readonly cached = new Map<string, {revision:string;stateRef?:string;work:Promise<SessionTaskUnblock[]>}>();
  private readonly unsubscribe: () => void;
  constructor(private readonly host: Host) {
    // Business facts change with their note data, not with every native stream
    // delta. This rebuildable, bounded cache is shared by snapshot and notices.
    this.unsubscribe = host.core.subscribe(event => {
      for (const change of event.changes) {
        if (change.table === 'notes') { this.cached.clear(); break; } // Source or proposal target changed.
        if (change.table === 'states') for (const [id, entry] of this.cached)
          if (entry.stateRef === change.key || change.key === `${id}:config`) this.cached.delete(id);
        if (change.table === 'note_db') {
          const current = change.current?.value as {owner?:string} | undefined;
          const previous = change.previous?.value as {owner?:string} | undefined;
          if (current?.owner) this.cached.delete(current.owner);
          if (previous?.owner) this.cached.delete(previous.owner);
        }
      }
    });
  }
  close() {this.unsubscribe();this.cached.clear();}

  async unblocks(noteId: string, sessions?: TaskSessionScope): Promise<SessionTaskUnblock[]> {
    const row = await this.host.core.getNote(noteId), note = row?.value;
    // Ordinary notes cannot yield Todo facts and must not evict useful cache
    // entries on large desktops. Eligibility is already stored note metadata.
    if (!note || !unblockContract(note)) {this.cached.delete(noteId);return [];}
    let cached = this.cached.get(noteId);
    if (!cached || cached.revision !== row!.revision) {
      cached = {revision:row!.revision,stateRef:note.stateRef,work:this.readFacts(noteId)};
      this.cached.set(noteId,cached);
      if (this.cached.size > 64) this.cached.delete(this.cached.keys().next().value!);
    }
    let facts: SessionTaskUnblock[];
    try { facts = await cached.work; }
    catch (error) { if (this.cached.get(noteId) === cached) this.cached.delete(noteId); throw error; }
    // A mutation during a paged read revokes that result instead of publishing
    // a stale action. The next read rebuilds from the current public queries.
    if (this.cached.get(noteId) !== cached) return [];
    const workers = new Map<string, Promise<boolean>>();
    return (await Promise.all(facts.map(async fact => {
      let valid = workers.get(fact.sessionId);
      if (!valid) {
        valid = (async () => {
          const worker = sessions ? sessions.get(fact.sessionId) : (await this.host.core.getSession(fact.sessionId))?.value;
          return !!worker && worker.desktopId === note.desktopId && worker.scope !== 'workspace';
        })();
        workers.set(fact.sessionId,valid);
      }
      return await valid ? fact : undefined;
    }))).filter((fact):fact is SessionTaskUnblock=>!!fact);
  }

  private async readFacts(noteId: string): Promise<SessionTaskUnblock[]> {
    const note = (await this.host.core.getNote(noteId))?.value;
    const contract = unblockContract(note);
    if (!note?.codeVersion || !note.desktopId || !contract) return [];
    const engine = this.host.requireEngine();
    if (!engine.query) throw Error('Todo unblock facts require note queries');
    const query = (name: string, input: {cursor?: string; itemId?: string}) => engine.query!(noteId, name, input, note.codeVersion, {kind: 'system'});
    const facts: SessionTaskUnblock[] = [], cursors = new Set<string>();
    let cursor: string | undefined;
    do {
      const page = sessionItemsPage.parse(await query('sessionItems', cursor ? {cursor} : {}));
      for (const item of page.items) {
        if (item.archived || item.status !== 'blocking') continue;
        const workers = [...new Set(item.sessions.filter(link => !link.archived).map(link => link.sessionId))];
        if (!workers.length) continue;
        const proposal = unblockActionSchema.nullable().parse(await query('unblockRequest', {itemId: item.itemId}));
        if (!proposal) continue;
        const target = (await this.host.core.getNote(proposal.target.noteId))?.value;
        if (!target?.codeVersion || target.archived || target.draft || target.desktopId !== note.desktopId) continue;
        let updatedAt: number | undefined;
        if (contract.queries.some(query => query.name === 'progressTimeline')) {
          // One existing bounded page, never an invented timestamp or a history scan.
          const history = progressPage.parse(await query('progressTimeline', {itemId: item.itemId}));
          const latest = history.items.find(entry => entry.recordedAt !== undefined);
          if (latest?.status === 'blocking') updatedAt = latest.recordedAt;
        }
        for (const sessionId of workers) facts.push({sourceNoteId: noteId, itemId: item.itemId, sessionId, title: item.title,
          ...proposal, ...(updatedAt === undefined ? {} : {updatedAt})});
      }
      cursor = page.next;
      if (cursor && cursors.has(cursor)) throw Error('Todo session items repeated a page cursor');
      if (cursor) cursors.add(cursor);
    } while (cursor);
    const current = (await this.host.core.getNote(noteId))?.value;
    return current?.codeVersion === note.codeVersion && current.desktopId === note.desktopId && !current.archived && !current.draft ? facts : [];
  }
}
