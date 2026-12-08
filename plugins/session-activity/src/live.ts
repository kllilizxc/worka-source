import type {ResourceDefinition, WorkaExtensionHost} from '@realiz3r/worka/host';
import {requestedSessionIds} from './resource';

/** A local, note-scoped projection of currently attached native agents. */
export function liveSessionActivity(
  host: Pick<WorkaExtensionHost, 'app'>,
  running: (id: string) => boolean,
  listen: (ids: readonly string[], changed: (id: string) => void) => () => void,
): ResourceDefinition {
  const load: ResourceDefinition['load'] = async (input, context) => {
    const ids = requestedSessionIds(input);
    const owner = await context.note();
    if (!owner) throw new Error('Session activity requires a note');
    const desktopId = (await host.app.note(owner.id)).value.desktopId;
    if (!desktopId) throw new Error('Note has no desktop');
    return Promise.all(ids.map(async id => {
      const session = (await host.app.core.getSession(id))?.value;
      return {id, status: session?.desktopId !== desktopId ? 'unavailable' : running(id) ? 'running' : 'idle'};
    }));
  };
  const subscribe: NonNullable<ResourceDefinition['subscribe']> = async (input, invalidate, context) => {
    const ids = requestedSessionIds(input), owner = await context.note();
    if (!owner) throw new Error('Session activity requires a note');
    context.signal.throwIfAborted();
    let closed = false;
    const stop = listen(ids, id => {
      void Promise.all([host.app.note(owner.id), host.app.core.getSession(id)]).then(([note, session]) => {
        if (!closed && note.value.desktopId && note.value.desktopId === session?.value.desktopId) invalidate();
      }).catch(() => { if (!closed) invalidate(); });
    });
    return () => { closed = true; stop(); };
  };
  return {version:'1',access:'owner',load,subscribe,query:{load,subscribe}};
}
