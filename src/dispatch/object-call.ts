import type { DispatchHandlers } from './types';
import { memberNoteId } from '../worka-objects';
import { isObject, sessionParentId, wireValue } from '../service-helpers';
import { createHash } from 'node:crypto';
import { connectionSession } from './connection-scope';
import type { SkillConnectionInboxItem } from '../skill-connection-inbox';
import type { SkillConnectionCause } from '@dsh-workbench/runtime/internal';
import type { RequestHandoffCause } from '../core/request-origin';

type CauseStore = Partial<Pick<import('../core/store').CoreStore, 'getSession' | 'getExecutionMeta' | 'getExecution' | 'readRecord' | 'scanRecords'>>;

/** Recover event and handoff provenance only from the current host-recorded request chain. */
export async function resolveRequestCause(
  core: CauseStore,
  caller: Pick<import('../application/contracts').Caller, 'sessionId' | 'originRequestId' | 'requestId' | 'skillCause'>,
  expectedConnectionId?: string,
): Promise<{ skillCause?: SkillConnectionCause; handoff?: RequestHandoffCause }> {
  let sessionId = caller.sessionId, requestId = caller.originRequestId ?? caller.requestId;
  if (sessionId && !requestId && core.getSession) {
    const visited = new Set<string>();
    let currentId: string | undefined = sessionId;
    while (currentId && !visited.has(currentId) && visited.size < 16) {
      visited.add(currentId);
      const row: import('../core/types').SessionRef | undefined = (await core.getSession(currentId))?.value;
      if (row?.lastRequestId) { sessionId = row.id; requestId = row.lastRequestId; break; }
      const parentId: string | undefined = row ? sessionParentId(row) : undefined;
      if (!parentId) break;
      const parent: import('../core/types').SessionRef | undefined = (await core.getSession(parentId))?.value;
      if (parent?.lastRequestId) { sessionId = parent.id; requestId = parent.lastRequestId; break; }
      currentId = parentId;
    }
  }
  const seen = new Set<string>();
  let handoffHop: { sessionId: string; requestId: string } | undefined;
  while (sessionId && requestId && !seen.has(requestId) && seen.size < 32) {
    seen.add(requestId);
    const meta = (await core.getExecutionMeta?.(requestId))?.value;
    if (!meta || meta.sessionId !== sessionId) break;
    if (requestId.startsWith('connection-event:')) {
      const connectionId = meta.connectionId ?? expectedConnectionId;
      if (!connectionId || (expectedConnectionId && connectionId !== expectedConnectionId)) return {};
      const inbox = (await core.readRecord?.<SkillConnectionInboxItem>('records', `skill-inbox:${requestId.slice('connection-event:'.length)}`))?.value;
      if (inbox?.connectionId !== connectionId) return {};
      const event = (await core.readRecord?.<import('../skill-events').SkillNodeEvent>('records', `skill-event:${inbox.eventId}`))?.value;
      if (!event || event.id !== inbox.eventId) return {};
      const skillCause: SkillConnectionCause = { eventId: event.id, chain: [...(event.cause?.chain ?? []), connectionId] };
      const handoff = handoffHop ? { connectionId, sessionId: handoffHop.sessionId, requestId: handoffHop.requestId } : undefined;
      return { skillCause, ...(handoff ? { handoff } : {}) };
    }
    const execution = (await core.getExecution?.(requestId))?.value;
    const input = execution?.input;
    const rawMessage = meta.sessionMessage ?? (isObject(input) && isObject(input.sessionMessage) ? input.sessionMessage : undefined);
    const sourceSessionId = isObject(rawMessage) && typeof rawMessage.sourceSessionId === 'string' ? rawMessage.sourceSessionId : undefined;
    const sourceRequestId = isObject(rawMessage) && typeof rawMessage.sourceRequestId === 'string' ? rawMessage.sourceRequestId : undefined;
    if (!handoffHop && sourceSessionId) handoffHop = { sessionId, requestId };
    if (sourceSessionId && sourceRequestId) {
      sessionId = sourceSessionId; requestId = sourceRequestId;
      continue;
    }
    const connectionId = meta.connectionId ?? (sourceSessionId ? (await core.getSession?.(sourceSessionId))?.value.skillConnectionId : undefined);
    if (connectionId && (!expectedConnectionId || connectionId === expectedConnectionId)) {
      const skillCause: SkillConnectionCause = { chain: [connectionId] };
      const handoff = handoffHop ? { connectionId, sessionId: handoffHop.sessionId, requestId: handoffHop.requestId } : undefined;
      return { skillCause, ...(handoff ? { handoff } : {}) };
    }
    break;
  }
  if (!handoffHop && sessionId) {
    const sessionRow = (await core.getSession?.(sessionId))?.value;
    if (sessionRow?.noteId && !sessionRow.skillConnectionId) {
      return { handoff: { sessionId, ...(requestId ? { requestId } : {}) } };
    }
    if (core.scanRecords) {
      const matches: string[] = [];
      for await (const row of core.scanRecords<{ connectionId: string; sessionId: string; requestId?: string; terminalEventId?: string }>('records', {
        prefix: 'session-watch:', filters: [{ field: 'sessionId', value: sessionId }],
      })) {
        if (!row.value.terminalEventId && (!row.value.requestId || !requestId || row.value.requestId === requestId)
          && (!expectedConnectionId || row.value.connectionId === expectedConnectionId) && !matches.includes(row.value.connectionId)) {
          matches.push(row.value.connectionId);
        }
      }
      if (matches.length >= 1) {
        return { handoff: { ...(matches.length === 1 ? { connectionId: matches[0]! } : {}), sessionId, ...(requestId ? { requestId } : {}) } };
      }
    }
  }
  return {};
}

/** One public verb; domain routes still own authorization, identities and receipts. */
export const objectCallHandlers = {
  call: async ({ service, caller, input, signal }) => {
    if (input.noteId.startsWith('connection:')) {
      const object = await service.objects.resolve({ kind: 'note', id: input.noteId });
      if (object.kind !== 'connection') throw new Error('无效成员型便笺');
      const id = object.id;
      if (input.kind === 'query' && ['get', 'members'].includes(input.name)) {
        const connection = await service.dispatch('connection.get', { id }, caller, signal) as import('../skill-connection-model').SkillConnectionView;
        const meta = { id: memberNoteId(id), kind: 'note', connectionId: id, desktopId: connection.desktopId, name: connection.name,
          goal: connection.goal, members: connection.nodeIds, enabled: connection.enabled, archived: connection.archived, revision: connection.revision };
        return wireValue(input.name === 'members' ? { id: meta.id, members: meta.members, revision: meta.revision } : meta);
      }
      if (input.kind === 'query' && input.name === 'bindings') {
        await service.dispatch('connection.get', { id }, caller, signal);
        const projection = await service.objects.get(object);
        return wireValue({ id: input.noteId, state: projection.state, ...('stateRevision' in projection ? { stateRevision: projection.stateRevision } : {}) });
      }
      if (input.kind === 'action' && input.name === 'update') {
        const update = input.input;
        if (!isObject(update) || typeof update.baseRevision !== 'string'
          || Object.keys(update).some(key => !['baseRevision', 'change'].includes(key))) throw new Error('成员更新需要 {baseRevision,change}');
        return wireValue(await service.dispatch('connection.update', { id, revision: update.baseRevision, change: update.change }, caller, signal));
      }
      throw new Error('成员型便笺只支持 query get/members/bindings 或 action update');
    }
    const session = caller.sessionId ? await connectionSession({ service, caller, signal }) : undefined;
    const connectionId = session?.skillConnectionId;
    const noteId = connectionId ? service.skillSources.resolveNoteId(connectionId, input.noteId) : input.noteId;
    const query = input.kind === 'query';
    const method = query ? 'note.query' : 'action.invoke';
    let requestId = input.requestId;
    let actionCaller = caller;
    if (!query) {
      if (connectionId && session) {
        const operationId = requestId ?? (caller.toolCallId ? `${session.id}:${caller.toolCallId}` : undefined);
        if (!operationId) throw new Error('工具调用缺少调用 ID');
        // Keep the existing connection operation receipt identity without requiring the relation.
        requestId = createHash('sha256').update(JSON.stringify([connectionId, operationId])).digest('hex');
      }
      const resolved = await resolveRequestCause(service.core, caller, connectionId);
      if (resolved.skillCause) actionCaller = { ...caller, skillCause: resolved.skillCause };
      if (resolved.handoff) {
        const { withRequestCaller, currentRequestCaller } = await import('../core/request-origin');
        const args = { noteId, action: input.name, input: input.input ?? {}, ...(requestId ? { requestId } : {}) };
        return wireValue(await withRequestCaller(currentRequestCaller(), () => service.dispatch(method, args, actionCaller, signal), resolved.handoff));
      }
    }
    const args = query ? { noteId, name: input.name, input: input.input ?? {} }
      : { noteId, action: input.name, input: input.input ?? {}, ...(requestId ? { requestId } : {}) };
    return wireValue(await service.dispatch(method, args, actionCaller, signal));
  },
} satisfies DispatchHandlers;
