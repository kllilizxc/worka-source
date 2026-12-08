import { HttpError } from '../http/status-error';
import { sessionParentId } from '../service-helpers';
import type { DispatchContext } from './types';
import { callerDesktop, requireSameDesktop } from '../note-control';

export async function connectionSession(request: DispatchContext) {
  let id = request.caller.sessionId;
  const own = id ? (await request.service.core.getSession(id))?.value : undefined;
  const seen = new Set<string>();
  while (id && !seen.has(id)) {
    seen.add(id);
    const session = (await request.service.core.getSession(id))?.value;
    if (session?.skillConnectionId && own) return { ...own, skillConnectionId: session.skillConnectionId, skillConnectionOriginRequestId: own.skillConnectionOriginRequestId ?? session.skillConnectionOriginRequestId, desktopId: await callerDesktop(request.service.core, request.caller) };
    id = session && sessionParentId(session);
  }
  return own;
}

export async function readableRelation(request: DispatchContext, id?: string) {
  const session = await connectionSession(request);
  id ??= session?.skillConnectionId ?? session?.openContext?.connectionId;
  if (!id) throw new HttpError(400, '需要连线 ID 或当前连线会话');
  if (request.caller.kind === 'agent' && !session) throw new HttpError(403, '需要原生 Agent 会话');
  const relation = await request.service.skillConnections.get(id);
  await requireSameDesktop(request.service.core, request.caller, relation.desktopId);
  return relation;
}
