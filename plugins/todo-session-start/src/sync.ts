import type {WorkaExtensionHost} from '@realiz3r/worka/host';

/** React to a native turn once; all writes remain owned by the Todo mutation. */
export async function syncTurn(host: Pick<WorkaExtensionHost, 'app' | 'runtime'>, sessionId: string, isCurrent: () => boolean = () => true) {
  const session = (await host.app.core.getSession(sessionId))?.value;
  if (!session?.desktopId) return;
  const notes = await host.app.core.listNotes({desktopId: session.desktopId});
  const descriptionErrors: unknown[] = [];
  for (const {value: note} of notes) {
    if (note.followingPaused || note.draft || !note.codeVersion) continue;
    try {
      const current = await host.runtime.notes.read(note.id);
      if (current.activeVersion !== note.codeVersion || !current.actions?.includes('sessionStarted')) continue;
    } catch (error) {
      // Finish healthy notes before the turn listener reports an unrelated bad publication.
      descriptionErrors.push(error);
      continue;
    }
    const engine = host.app.requireEngine();
    if (!engine.query) throw Error('Todo session sync requires note queries');
    let cursor: string | undefined;
    do {
      const page = await engine.query(note.id, 'sessionItems', cursor ? {cursor} : {}, note.codeVersion, {kind:'system'}) as {
        items: Array<{itemId:string;archived?:boolean;sessions:Array<{sessionId:string;archived?:boolean}>}>; next?:string
      };
      for (const item of page.items) {
        if (item.archived || !item.sessions.some(link => link.sessionId === sessionId && !link.archived)) continue;
        const current = await engine.query(note.id, 'item', {itemId:item.itemId}, note.codeVersion, {kind:'system'}) as {revision:string};
        if (!isCurrent()) return;
        await engine.invoke(note.id, 'sessionStarted', {itemId:item.itemId,sessionId,expectedRevision:current.revision}, {kind:'action',noteId:note.id,sessionId,...(session.lastRequestId?{originRequestId:session.lastRequestId,requestId:session.lastRequestId}:{})});
      }
      cursor = page.next;
    } while (cursor);
  }
  if (descriptionErrors.length) throw descriptionErrors[0];
}
