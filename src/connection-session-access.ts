import type {Caller} from './application/contracts';
import type {DispatchServices} from './dispatch/types';
import type {SessionRef} from './core/types';
import {sessionParentId} from './service-helpers';
import {callerDesktop, requireSameDesktop} from './note-control';

/** Resolve connection scope from host-owned session ancestry, never tool arguments. */
export async function connectionSessionAccess(service: Pick<DispatchServices, 'core' | 'skillConnections'>, caller: Caller) {
  if (caller.kind !== 'agent' || !caller.sessionId) return;
  const visited = new Set<string>();
  let id: string | undefined = caller.sessionId;
  let connectionId: string | undefined;
  while (id) {
    if (visited.has(id)) throw new Error('Connection session ancestry contains a cycle');
    visited.add(id);
    const session = (await service.core.getSession(id))?.value;
    if (!session) throw new Error('Connection caller session is unavailable');
    if (session.skillConnectionId) { connectionId = session.skillConnectionId; break; }
    id = sessionParentId(session);
  }
  if (!connectionId) return;
  const relation = await service.skillConnections.get(connectionId);
  await requireSameDesktop(service.core, caller, relation.desktopId);
  const requireNote = async (noteId: string) => {
    const note = (await service.core.getNote(noteId))?.value;
    if (!note || note.archived || note.desktopId !== relation.desktopId) throw new Error('Session note is outside the current desktop');
    return note;
  };
  const permits = async (session: SessionRef) => {
    const desktopId = await callerDesktop(service.core, {kind:'agent',sessionId:session.id});
    return !!desktopId && desktopId === relation.desktopId;
  };
  const requireSession = async (sessionId: string) => {
    const session = (await service.core.getSession(sessionId))?.value;
    if (!session || !await permits(session)) throw new Error('Session is outside the current desktop');
    return session;
  };
  return {connectionId: relation.id, requireNote, requireSession, permits};
}
