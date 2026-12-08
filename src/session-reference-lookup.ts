import { connectionSessionAccess } from './connection-session-access';
import { isListedSession } from './session-list-visibility';
import { sessionParentId } from './service-helpers';
import { activeSession } from './session-continuation';
import { callerDesktop, isWorkspaceCaller } from './note-control';
import type { SessionRef } from './core/types';
import type { Caller } from './application/contracts';
import type { DispatchServices } from './dispatch/types';

type LookupServices = Pick<DispatchServices, 'core' | 'skillConnections' | 'sessionReferences' | 'sessionView'>;

/** Resolve indexed evidence through the same lineage, visibility and access rules at every entry point. */
export async function findSessionReferences(service: LookupServices, references: string[], caller: Caller, limit = 5) {
  const scoped = (caller.kind === 'agent' || caller.kind === 'action' && !!caller.noteId) && !await isWorkspaceCaller(service.core, caller);
  const access = scoped ? await connectionSessionAccess(service, caller) : undefined;
  const desktopId = scoped ? await callerDesktop(service.core, caller) : undefined;
  if (!service.sessionReferences) throw new Error('会话引用索引尚未就绪');
  const reachable = async (id: string): Promise<SessionRef | undefined> => {
    const seen = new Set<string>();
    let row = (await service.core.getSession(id))?.value;
    while (row) {
      if (seen.has(row.id)) return undefined;
      seen.add(row.id);
      const parent = sessionParentId(row);
      if (!parent) break;
      row = (await service.core.getSession(parent))?.value;
    }
    if (!row) return undefined;
    return (await service.core.getSession(await activeSession(service.core, row.id)))?.value;
  };
  const own = caller.sessionId ? await reachable(caller.sessionId) : undefined;
  const best = new Map<string, { session: SessionRef; evidence: { sessionId: string; matchedCount: number; firstAt: number } }>();
  const compare = (a: { matchedCount: number; firstAt: number }, b: { matchedCount: number; firstAt: number }) => b.matchedCount - a.matchedCount || a.firstAt - b.firstAt;
  for (const evidence of service.sessionReferences.lookup(references)) {
    const session = await reachable(evidence.sessionId);
    if (!session || session.id === own?.id || !isListedSession(session) || (access && !await access.permits(session))) continue;
    if (scoped && (!desktopId || await callerDesktop(service.core, {kind:'agent',sessionId:session.id}) !== desktopId
      || await callerDesktop(service.core, {kind:'agent',sessionId:evidence.sessionId}) !== desktopId)) continue;
    const previous = best.get(session.id);
    if (!previous || compare(evidence, previous.evidence) < 0) best.set(session.id, { session, evidence });
  }
  return [...best.values()].sort((a, b) => compare(a.evidence, b.evidence)).slice(0, Math.min(limit, 5)).map(({session, evidence}) => ({
    ...service.sessionView(session), reference: { matchedSessionId: evidence.sessionId, matchedCount: evidence.matchedCount, firstAt: evidence.firstAt },
  }));
}
