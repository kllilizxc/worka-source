import { notificationOwners, notificationSessionFields } from '../notification-owner';
import { SessionDeliveryBlockedError } from '../session-delivery-blocked';
import { agentToolDenial } from '../agent-runtime';
import { createHash, randomUUID } from 'node:crypto';
import { SerialLanes } from '../execution/serial-lanes';
import {connectionSessionAccess} from '../connection-session-access';
import { continuationIdentity, currentInterruptedTurn, listHostInterruptedConversations, HOST_CONTINUATION_PROMPT } from '../host-interrupted-conversations';
import { isListedSession } from '../session-list-visibility';
import { interactionView } from '../view-projections';
import { canvasPoint, iso, text, sessionParentId } from '../service-helpers';
import { findRecordSessions } from '../record-session-lookup';
import { findSessionReferences } from '../session-reference-lookup';
import type { SessionRef } from '../core/types';
import type { ExecutionReceipt } from '../core/execution-store';
import type { DispatchHandler, DispatchHandlers } from './types';
import { callerDesktop, isWorkspaceCaller } from '../note-control';
import { communicationSession, connectionMessageRequestId, requireCommunicationDesktop } from '../session-communication';
import { provisionalConversationTitle } from '../conversation-title';
import { placeHandoffBubble } from '../session-bubble-placement';
import { activeHomeDesktop, readHomeSettings } from '../home-settings';
import { homeReplyRun, releaseUnadmittedHomeWorkerReply, reserveHomeWorkerReply, sendHomeWorkerReply } from '../home-worker-reply';
import { activeSession } from '../session-continuation';
import { NativeSessionNotFoundError } from '../harness';
import { isHistoryNotFound } from '../../vendor/dsh-session-controller/src/history-source';
import { dependencyKey } from '../core/query-dependencies';
import { transcriptPage } from '../history-transcript';
import { conversationPage } from '../conversation-history';
import { HttpError } from '../http/status-error';

const prepareSessionAddress: DispatchHandler<'session.prepare'> = async ({ service, input, caller }) => {
    if (input.noteId?.startsWith('connection:')) {
      const object = await service.objects.resolve({ kind: 'note', id: input.noteId });
      if (object.kind !== 'connection') throw new Error('无效成员型便笺');
      if (input.sessionId || input.newSession || input.initialTitle || input.creationRequestId || input.parentSessionId || input.childId || input.delegationId || input.delegationStateRef || input.adoptNote || input.modelSelection) throw new Error('连线使用自己的持久会话；已有会话用 sessionId 打开');
      const relation = await service.skillConnections.get(object.id);
      await requireCommunicationDesktop(service, caller, relation.desktopId);
      if (input.desktopId && input.desktopId !== relation.desktopId) throw new Error('Session identity does not match');
      return service.skillCoordinator.open(object.id);
    }
    // Resolve peer addresses in the target's desktop and workspace.
    if (caller.kind === 'agent' && !input.parentSessionId && !input.childId && !input.delegationId && !input.delegationStateRef && !input.adoptNote) {
      const existingAddress = !input.newSession && !input.creationRequestId && !input.modelSelection;
      if (input.sessionId && existingAddress) {
        const session = await communicationSession(service, caller, input.sessionId);
        if (input.noteId && input.noteId !== session.noteId || input.desktopId && input.desktopId !== session.desktopId) throw new Error('Session identity does not match');
        return service.prepare({ ...input, noteId: session.noteId, desktopId: session.desktopId, cwd: session.cwd }, { ...caller, noteId: undefined });
      }
      if (input.noteId && (existingAddress || input.newSession && !input.sessionId)) {
        const note = (await service.core.getNote(input.noteId))?.value;
        if (!note || note.archived) throw new Error('找不到可通信的便笺');
        await requireCommunicationDesktop(service, caller, note.desktopId);
        if (input.desktopId && input.desktopId !== note.desktopId) throw new Error('Session identity does not match');
        return service.prepare({ ...input, cwd: note.cwd, desktopId: note.desktopId }, { ...caller, noteId: undefined });
      }
    }
    return service.prepare(input, caller);
  };

async function prepareHandoff(
  { service, input, caller }: Parameters<DispatchHandler<'session.send'>>[0],
  requestId: string, prior: ExecutionReceipt | undefined, desktopId?: string, placeBubble = false,
) {
  const creationRequestId = `session-send:${requestId}`;
  if (prior) {
    const expectedId = `session-creation-${createHash('sha256').update(creationRequestId).digest('hex')}`;
    if (prior.sessionId !== expectedId) throw new Error('该请求 ID 已用于另一份会话');
    if (caller.kind === 'agent' && prior.noteId !== input.noteId) throw new Error('该请求 ID 已用于另一份便笺');
    return expectedId;
  }
  const preparation = {
    desktopId, noteId: input.noteId, newSession: true, creationRequestId, modelSelection: input.modelSelection,
    ...(placeBubble ? { handoffPending: true } : {}),
    initialTitle: input.title, ...(input.title === undefined ? {} : { handoffTitleIdentity: input.title.trim() }),
    fallbackTitle: provisionalConversationTitle(input.content),
  };
  return (await prepareSessionAddress({ service, caller: { ...caller, noteId: undefined }, input: preparation })).sessionId;
}

/** Home routes fresh work through send so blank conversations are not stranded. */
async function isHomeCaller(service: Parameters<DispatchHandler<'session.prepare'>>[0]['service'], caller: Parameters<DispatchHandler<'session.prepare'>>[0]['caller']) {
  if (caller.kind !== 'agent' || !caller.sessionId || !(await readHomeSettings(service.core)).enabled) return false;
  let id: string | undefined = caller.sessionId;
  const seen = new Set<string>();
  while (id) {
    if (seen.has(id)) throw new Error('Agent 会话祖先形成循环，无法核对首页交办');
    seen.add(id);
    const session: SessionRef | undefined = (await service.core.getSession(id))?.value;
    if (session?.desktopId && (await service.desktops.get(session.desktopId)).homeSessionId === id) return true;
    // A Workbench caller is registered before dispatch, but an intermediate
    // native parent may not have called Workbench and therefore has no row.
    // Consult its native header rather than silently stopping the ancestry.
    id = session ? sessionParentId(session) : (await service.native.sessionHeader(id)).parentSession;
  }
  return false;
}

const switchSendLanesByCore = new WeakMap<object, SerialLanes<string>>();
function switchSendLanes(core: object): SerialLanes<string> {
  let lanes = switchSendLanesByCore.get(core);
  if (!lanes) {
    lanes = new SerialLanes<string>();
    switchSendLanesByCore.set(core, lanes);
  }
  return lanes;
}

async function isCallerSelfOrAncestor(
  service: Pick<Parameters<DispatchHandler<'session.stop'>>[0]['service'], 'core' | 'native'>,
  callerSessionId: string | undefined,
  targetSessionId: string,
): Promise<boolean> {
  if (!callerSessionId) return false;
  let cursor: string | undefined = callerSessionId;
  const seen = new Set<string>();
  while (cursor && !seen.has(cursor) && seen.size < 32) {
    if (cursor === targetSessionId) return true;
    seen.add(cursor);
    const row: SessionRef | undefined = (await service.core.getSession(cursor))?.value;
    cursor = row ? sessionParentId(row) : (await service.native.sessionHeader?.(cursor).catch(() => undefined))?.parentSession;
  }
  return false;
}

async function stopTargetSession(
  service: Parameters<DispatchHandler<'session.stop'>>[0]['service'],
  sessionId: string,
  signal?: AbortSignal,
) {
  if (service.stopSession) return service.stopSession(sessionId, signal);
  const page = await service.core.queryExecutionMeta({ sessionId, kind: 'agent', activeOnly: true, limit: 100 });
  let stopped = false;
  for (const run of page.rows) {
    const res = await service.stopRun(run.key);
    if (res.message !== '执行已结束') stopped = true;
  }
  return { accepted: true as const, sessionId, stopped, message: stopped ? '已停止会话当前工作' : '会话当前没有正在运行的工作' };
}

async function switchExistingTargetModel(options: {
  service: Parameters<DispatchHandler<'session.send'>>[0]['service'];
  targetId: string;
  requestId: string;
  modelSelection: NonNullable<Parameters<DispatchHandler<'session.send'>>[0]['input']['modelSelection']>;
  contextMode?: Parameters<DispatchHandler<'session.send'>>[0]['input']['contextMode'];
  delivery: 'queue' | 'steer';
  signal?: AbortSignal;
}): Promise<string> {
  const { service, requestId, modelSelection, contextMode, delivery, signal } = options;
  const activeId = await activeSession(service.core, options.targetId);
  const busy = Boolean(service.native.isRunning?.(activeId) || service.native.hasQueuedInput?.(activeId));
  if (busy) {
    if (delivery === 'steer') {
      await stopTargetSession(service, activeId, signal);
    } else if (await service.modelSwitches?.requiresHandoff?.(activeId, modelSelection)) {
      throw new HttpError(409, '目标会话正在运行，跨后端切换模型请先调用 session.stop 或使用 delivery:"steer"');
    }
  }
  const operationId = `send-switch:${requestId}`;
  const switchTargetId = `session-switch-${createHash('sha256').update(requestId).digest('hex')}`;
  if (service.modelSwitches?.switchForSend) {
    const switched = await service.modelSwitches.switchForSend(activeId, modelSelection, {
      operationId,
      targetSessionId: switchTargetId,
      contextMode,
      signal,
    });
    return switched.sessionId;
  }
  await service.native.selectModel(activeId, modelSelection);
  return activeId;
}

export const sessionHandlers = {
  'session.interrupted.list': ({service}) => listHostInterruptedConversations(service),
  'session.interrupted.continue': async ({service,input,caller}) => {
    const identity = continuationIdentity(input);
    const previous = (await service.core.getExecutionMeta(identity.requestId))?.value;
    if (previous?.sessionId === input.sessionId) {
      return {accepted:true as const,sessionId:input.sessionId,runId:identity.requestId,duplicate:true};
    }
    const match = async () => {
      const candidate = await currentInterruptedTurn(service,input.sessionId,input.runId);
      if (!candidate || candidate.turn !== input.turn || candidate.endSeq !== input.endSeq) {
        throw new Error('对话已有新输入或中断记录已变化，请重新查看列表');
      }
    };
    await match();
    const session = (await service.core.getSession(input.sessionId))?.value;
    if (!session) throw new Error('找不到原会话');
    const result = await service.send({sessionId:input.sessionId,...(session.noteId ? {noteId:session.noteId} : {}),
      ...(session.desktopId ? {desktopId:session.desktopId} : {}),content:HOST_CONTINUATION_PROMPT,
      requestId:identity.requestId},caller,match);
    return {accepted:true as const,sessionId:result.sessionId,runId:result.runId,duplicate:false};
  },
  'session.interrupted.dismiss': async ({service,input}) => {
    const match = await currentInterruptedTurn(service,input.sessionId,input.runId);
    if (!match || match.turn !== input.turn || match.endSeq !== input.endSeq) return {accepted:true as const};
    const {requestId} = continuationIdentity(input);
    const session = await service.core.getSession(input.sessionId);
    if (!session) throw new Error('找不到原会话');
    if (session.value.dismissedHostInterruption !== requestId) {
      await service.core.updateSession(input.sessionId, {
        dismissedHostInterruption: requestId,
        // Dismissing a recovery suggestion should not bump the conversation in Recent.
        updatedAt: session.value.updatedAt,
      });
    }
    return {accepted:true as const};
  },
  'session.modelSwitch.choose': async ({service, input}) => {
    if (!service.modelSwitches) throw new Error('模型切换服务尚未就绪');
    await service.modelSwitches.choose(input.sessionId, input.operationId, input.choice);
    return {accepted:true};
  },
  'session.input.request': ({service, input, caller}) => service.inputs.request(input, caller),
  'session.input.submit': ({service, input, caller}) => service.inputs.submit(input.id, input.value, caller, input.generation),
  'session.input.cancel': ({service, input, caller}) => service.inputs.cancel(input.id, caller, input.generation),
  'session.list': async ({ service, input, caller }) => {
    if (input.record !== undefined && (input.query !== undefined || input.references !== undefined)) throw Error('record、query 与 references 请选择一种会话搜索方式');
    if (input.references !== undefined && input.query !== undefined) throw new Error('query 与 references 请选择一种会话搜索方式');
    service.core.dependencies.read(dependencyKey('source', 'native'));
    if (input.record !== undefined) {
      return findRecordSessions(service,input.record,caller,input.limit);
    }
    if (input.references !== undefined) {
      return findSessionReferences(service, input.references, caller, input.limit);
    }
    const scoped = (caller.kind === 'agent' || caller.kind === 'action' && !!caller.noteId) && !await isWorkspaceCaller(service.core, caller);
    const access = scoped ? await connectionSessionAccess(service, caller) : undefined;
    const desktopId = scoped ? await callerDesktop(service.core, caller) : undefined;



    const stored = await service.core.listSessions();
    const archived = new Set(input.includeArchived ? [] : service.native.archivedSessionIds());
    const byId = new Map(stored.map(row => [row.value.id, row.value]));
    const archivedInLineage = (session: SessionRef) => {
      const seen = new Set<string>();
      let current: SessionRef | undefined = session;
      while (current && !seen.has(current.id)) {
        if (archived.has(current.id)) return true;
        seen.add(current.id);
        const parent = sessionParentId(current);
        current = parent ? byId.get(parent) : undefined;
      }
      return false;
    };
    const listed = stored.filter(({ value }) => (!input.noteId || value.noteId === input.noteId) && (input.includeArchived
      ? !value.purpose && !value.continuationPending && !(value.handoffPending && !value.hasMessages)
      : isListedSession(value) && !archivedInLineage(value)));
    const rows = scoped ? await Promise.all(listed.map(async row => {
      const targetDesktop = await callerDesktop(service.core, {kind:'agent',sessionId:row.value.id});
      return !!desktopId && targetDesktop === desktopId && (!access || await access.permits(row.value)) ? row : undefined;
    })) : listed;
    let matching = rows.filter((row): row is NonNullable<typeof row> => !!row);
    const query = input.query?.trim().toLowerCase();
    if (query) {
      const notes = new Map<string, Promise<string | undefined>>();
      const matches = await Promise.all(matching.map(async ({ value }) => {
        if ([value.title, value.lastReplyPreview, ...(value.previousTitles ?? [])].some(text => text?.toLowerCase().includes(query))) return true;
        if (!value.noteId) return false;
        let name = notes.get(value.noteId);
        if (!name) {
          name = service.core.getNote(value.noteId).then(note => note?.value.name);
          notes.set(value.noteId, name);
        }
        return (await name)?.toLowerCase().includes(query) === true;
      }));
      matching = matching.filter((_row, index) => matches[index]);
    }
    const ordered = matching.sort((a, b) => b.value.updatedAt - a.value.updatedAt || a.key.localeCompare(b.key));
    const selected = input.limit === undefined ? ordered : ordered.slice(0, input.limit);
    void service.native.ensureQuestionInteractions?.(selected.slice(0,20).map(row => row.key)).catch(() => {});
    const resolveOwner = notificationOwners(service.core,{sessions:new Map(stored.map(row=>[row.key,row]))});
    return Promise.all(selected.map(async row => ({...service.sessionView(row.value), ...await notificationSessionFields(service.core, row.value, resolveOwner)})));
  },
  'session.get': async ({ service, input, caller }) => {
    const access = await connectionSessionAccess(service, caller);
    if (access) await access.requireSession(input.sessionId);
    let sessionId = text(input.sessionId, 'sessionId');
    let row = await service.core.getSession(sessionId);
    if (!row) throw new HttpError(404, '找不到这个对话', 'session-not-found');
    let value: Awaited<ReturnType<typeof service.native.historyPage>> | import('../protocol').SessionConversation;
    const read = () => input.view === 'conversation' ? service.native.conversationPage(sessionId, input) : service.native.historyPage(sessionId, input);
    let unmaterialized = false;
    try {
      value = await read();
    } catch (error) {
      if (!(error instanceof NativeSessionNotFoundError || isHistoryNotFound(error))) throw error;
      if (row.value.continuedToSessionId) {
        const currentId = await activeSession(service.core, sessionId);
        const currentRow = currentId !== sessionId ? await service.core.getSession(currentId) : undefined;
        if (!currentRow) throw error;
        sessionId = currentId;
        row = currentRow;
        if (access) await access.requireSession(sessionId);
        if (caller.kind === 'agent') await requireCommunicationDesktop(service, caller, await callerDesktop(service.core, { kind: 'agent', sessionId }));
        value = await read();
      } else if (row.value.nativeCreationPending && row.value.hasMessages === false && !row.value.lastRequestId && !row.value.handoffPending && !row.value.historyUnavailable) {
        value = input.view === 'conversation'
          ? await conversationPage(sessionId, { cursor: -1, read: async () => [] }, input)
          : { ...await transcriptPage(sessionId, { cursor: -1, read: async () => [] }, input), interactions: [] };
        unmaterialized = true;
      } else throw error;
    }
    if ('view' in value) return value;
    const messages = value.messages.map(message => ({
      id: message.id, role: message.role, content: message.text, createdAt: iso(message.time), status: message.status, metadata: message.metadata,
    }));
    const messagePage = value.messagePage;
    let continuedToSessionId: string | undefined;
    if (row.value.continuedToSessionId) {
      const currentId = await activeSession(service.core, row.value.id).catch(() => row.value.id);
      if (currentId !== row.value.id && await service.core.getSession(currentId)) continuedToSessionId = currentId;
    }
    const summary = service.sessionView(row.value);
    if (!continuedToSessionId) delete summary.continuedToSessionId;
    else summary.continuedToSessionId = continuedToSessionId;
    return { ...summary, ...await notificationSessionFields(service.core, row.value), messages, messagePage, interactions: value.interactions.map(interactionView), children: unmaterialized ? [] : await service.childViews(sessionId), context: [{ label: String(row.value.cwd ?? service.workspaceRoot), kind: 'workspace' }] };
  },
  'session.getBatch': async ({service, input, caller, signal}) => {
    type Result = {ok:true;data:import('../protocol').SessionGetResult}|{ok:false;error:string};
    const overflow = (): Result => ({ok:false,error:'批次结果过大，请缩小批次或页面；仍过大时使用 session.get 单独读取'});
    const results: Result[] = input.items.map(overflow);
    const put = (index: number, result: Result) => {
      const previous = results[index]!;
      results[index] = result;
      if (Buffer.byteLength(JSON.stringify({results}), 'utf8') > 16 * 1024) results[index] = previous;
    };
    for (const [index, item] of input.items.entries()) {
      signal?.throwIfAborted();
      try {
        const data = await service.dispatch('session.get', item, caller, signal) as import('../protocol').SessionGetResult;
        put(index, {ok:true,data});
      }
      catch (error) { signal?.throwIfAborted(); put(index, {ok:false,error:Buffer.from((error instanceof Error ? error.message : String(error)).replace(/[\u0000-\u001f]/g, ' ')).subarray(0,100).toString('utf8')}); }
    }
    return {results};
  },
  'session.record': async ({service, input, caller}) => {
    const access = await connectionSessionAccess(service, caller);
    if (!access) throw new Error('Session records require a connection session');
    const authorize = async () => {
      const current = await connectionSessionAccess(service, caller);
      if (!current || current.connectionId !== access.connectionId) throw new Error('Session record connection scope changed');
      await current.requireSession(input.sessionId);
    };
    await authorize();
    const marker = 'workbench/record/' + createHash('sha256').update(JSON.stringify([access.connectionId, input.requestId])).digest('hex');
    const inserted = await service.native.ensureContext(input.sessionId, marker, input.content, {matchContent: true, authorize});
    return {accepted: true as const, duplicate: !inserted};
  },
  'session.watch': async ({service, input, caller}) => {
    const access = await connectionSessionAccess(service, caller);
    if (!access) throw new Error('Session watches require a connection session');
    await access.requireSession(input.sessionId);
    return service.sessionEvents.watch(access.connectionId, input.sessionId);
  },
  'session.unwatch': async ({service, input, caller}) => {
    const access = await connectionSessionAccess(service, caller);
    if (!access) throw new Error('Session watches require a connection session');
    return service.sessionEvents.unwatch(access.connectionId, input.sessionId);
  },
  'session.presentation': async ({ service, input, caller }) => {
    if (caller.kind !== 'user') throw new Error('画布会话操作需要用户入口');
    const sessionId = text(input.sessionId, 'sessionId');
    const isHomeSession = Boolean(await activeHomeDesktop(service.core, sessionId));
    const rawPosition = input.canvasPosition === undefined ? undefined : input.canvasPosition === null ? null : canvasPoint(input.canvasPosition);
    const position = isHomeSession && rawPosition ? null : rawPosition;
    if (input.readThrough !== undefined && (typeof input.readThrough !== 'number' || !Number.isFinite(input.readThrough) || input.readThrough < 0)) throw new Error('无效已读游标');
    await service.core.updateRecord<SessionRef>('sessions', sessionId, current => {
      if (!current) throw new Error('找不到工作台会话');
      return { ...current, ...(position === undefined ? {} : { canvasPosition: position }),
        ...(input.readThrough === undefined ? {} : { seenReplyAt: Math.max(current.seenReplyAt ?? 0, Math.min(input.readThrough as number, current.lastReplyAt ?? 0)) }) };
    });
    return { accepted: true };
  },
  'session.moveNote': ({service, input, caller}) => service.moveSessionNote(input, caller),
  'session.prepare': async request => {
    const {input, service, caller} = request;
    const createsBlank = !input.childId && !input.parentSessionId
      && (input.newSession === true || !input.sessionId && !input.noteId);
    if (createsBlank && await isHomeCaller(service, caller))
      throw new Error('Home 不能预建空对话；请用 session.send({newSession:true, requestId, content}) 一次交办。');
    return prepareSessionAddress(request);
  },
  // The note owns the proposal; the host re-reads it at admission and enforces
  // same-desktop addressing. A browser cannot supply the destination or body.
  'session.requestFromNote': async ({service,input,caller,signal}) => {
    const current=async()=>{
      const source=(await service.core.getNote(input.sourceNoteId))?.value;
      if(!source || source.archived || !source.codeVersion || !source.desktopId)throw Error('来源便笺不可用');
      const snapshot=await service.dispatch('note.query.revalidate',{noteId:source.id,name:input.query,input:input.queryInput},caller,signal) as import('../resources/types').ResourceSnapshot;
      const value=snapshot.data;
      if(snapshot.stale || snapshot.error || !value || typeof value!=='object' || Array.isArray(value))throw Error('操作已变化，请重新查看待办');
      const target=value.target;
      if(value.requestId!==input.requestId || typeof value.request!=='string' || !value.request.trim() || !target || typeof target!=='object' || Array.isArray(target) || typeof target.noteId!=='string')throw Error('操作已变化，请重新查看待办');
      const note=(await service.core.getNote(target.noteId))?.value;
      if(!note || note.archived || !note.codeVersion || note.desktopId!==source.desktopId)throw Error('目标便笺不可用或不在同一桌面');
      return {sourceId:source.id,sourceName:source.name,desktopId:source.desktopId,targetId:note.id,content:value.request};
    };
    const offer=await current();
    const requestedSessionId=offer.targetId===offer.sourceId && typeof input.sessionId==='string' && input.sessionId.trim() ? input.sessionId.trim() : undefined;
    const reusableSession=requestedSessionId ? (await service.core.getSession(requestedSessionId))?.value : undefined;
    const reuseOpenSession=Boolean(reusableSession && !reusableSession.archived && reusableSession.desktopId===offer.desktopId && !reusableSession.skillConnectionId && reusableSession.scope!=='workspace' && (!reusableSession.noteId || reusableSession.noteId===offer.targetId));
    const {sessionId}=reuseOpenSession
      ? await service.prepare({sessionId:reusableSession!.id, ...(reusableSession!.noteId ? {noteId:reusableSession!.noteId} : {}), desktopId:offer.desktopId}, caller)
      : await service.prepare({noteId:offer.targetId,desktopId:offer.desktopId},caller);
    const authorize=async()=>{
      const latest=await current();
      if(JSON.stringify(latest)!==JSON.stringify(offer))throw Error('操作已变化，请重新查看待办');
      const session=(await service.core.getSession(sessionId))?.value;
      if(!session || session.archived || session.desktopId!==offer.desktopId || (!reuseOpenSession && session.noteId!==offer.targetId) || (reuseOpenSession && session.noteId && session.noteId!==offer.targetId))throw Error('目标对话已变化');
    };
    return service.send({sessionId,...(!reuseOpenSession || reusableSession?.noteId ? {noteId:offer.targetId} : {}),desktopId:offer.desktopId,content:offer.content,requestId:input.requestId},
      {kind:'action', noteId:offer.sourceId, replyOrigin:'user', noteMessage:{sourceNoteId:offer.sourceId,sourceNoteName:offer.sourceName,userApproved:true}}, authorize);
  },
  'session.stop': async ({ service, input, caller, signal }) => {
    const resolvedId = await activeSession(service.core, text(input.sessionId, 'sessionId'));
    const row = await service.core.getSession(resolvedId);
    if (!row) throw new HttpError(404, '找不到工作台会话', 'session-not-found');
    if (caller.kind === 'agent') {
      if (await isCallerSelfOrAncestor(service, caller.sessionId, resolvedId)
        || row.value.purpose !== undefined
        || row.value.scope === 'workspace'
        || Boolean(await activeHomeDesktop(service.core, resolvedId))) {
        throw new HttpError(403, '不能停止当前自身、桌面首页或宿主内部会话');
      }
      await communicationSession(service, caller, resolvedId);
      await (await connectionSessionAccess(service, caller))?.requireSession(resolvedId);
    }
    return stopTargetSession(service, resolvedId, signal);
  },
  'session.send': async ({ service, input: rawInput, caller, signal }) => {
    const input = rawInput.title !== undefined && (!rawInput.newSession || rawInput.sessionId)
      ? { ...rawInput, title: undefined }
      : rawInput;
    if (caller.kind !== 'agent') {
      if (input.replyToRequestId) throw new Error('replyToRequestId 仅用于会话间回信');
      if (input.newSession) {
        if (input.sessionId || input.noteId) throw new Error('Session target must be exactly one of sessionId, noteId or newSession');
        const requestId = text(input.requestId, 'requestId');
        const prior = await service.core.getExecutionReceipt(requestId);
        const sessionId = await prepareHandoff({ service, input, caller }, requestId, prior, input.desktopId);
        return service.send({ ...input, sessionId }, caller);
      }
      if (input.modelSelection) {
        const requestId = input.requestId !== undefined ? text(input.requestId, 'requestId') : randomUUID();
        return switchSendLanes(service.core).run(requestId, async () => {
          const prior = await service.core.getExecutionReceipt(requestId);
          let sendTargetId = input.sessionId;
          if (!prior) {
            if (!sendTargetId && input.noteId) {
              sendTargetId = (await prepareSessionAddress({ service, caller, input: { noteId: input.noteId, desktopId: input.desktopId } })).sessionId;
            }
            if (!sendTargetId) throw new Error('找不到工作台会话');
            sendTargetId = await switchExistingTargetModel({
              service,
              targetId: sendTargetId,
              requestId,
              modelSelection: input.modelSelection!,
              contextMode: input.contextMode,
              delivery: input.delivery ?? 'queue',
              signal,
            });
          }
          const receipt = await service.send({ ...input, ...(sendTargetId ? { sessionId: sendTargetId } : {}), requestId }, caller);
          return input.sessionId && input.sessionId !== receipt.sessionId
            ? { ...receipt, continuedFromSessionId: input.sessionId }
            : receipt;
        });
      }
      return service.send(input, caller);
    }
    const targets = Number(Boolean(input.sessionId)) + Number(Boolean(input.noteId || input.newSession));
    if (targets !== 1 || input.delegationId || input.delegationStateRef) throw new Error('Session target must be exactly one of sessionId, a primary note address or a new session');
    const desktopId = await callerDesktop(service.core, caller);
    const source = await requireCommunicationDesktop(service, caller, desktopId);
    const requestId = input.requestId ?? (source?.skillConnectionId ? connectionMessageRequestId(source.id, caller.requestId, input) : undefined);
    if (!requestId) throw new Error('Session communication requires a stable requestId');
    if (input.desktopId && input.desktopId !== desktopId) throw new Error('Session identity does not match');
    const runAgentSend = async () => {
      const placeBubble = input.newSession && !input.noteId && desktopId && (await readHomeSettings(service.core)).enabled
        && (await service.desktops.get(desktopId)).homeSessionId === source?.id;
      let targetId = input.sessionId;
      const existingPrior = await service.core.getExecutionReceipt(requestId);
      const priorReceipt = Boolean(existingPrior);
      if (!targetId) {
        // Resolve old receipts before touching mutable primary-session selection or
        // creating anything. A request can never be redirected on retry.
        if (input.newSession) {
          targetId = await prepareHandoff({ service, input, caller }, requestId, existingPrior, desktopId, Boolean(placeBubble));
        } else if (input.noteId) {
          if (existingPrior && existingPrior.noteId !== input.noteId) {
            const session = existingPrior.sessionId ? (await service.core.getSession(existingPrior.sessionId))?.value : undefined;
            if (!input.noteId.startsWith('connection:') || session?.skillConnectionId !== decodeURIComponent(input.noteId.slice('connection:'.length)))
              throw new Error('该请求 ID 已用于另一份便笺');
          }
          targetId = existingPrior?.sessionId ?? (await prepareSessionAddress({ service, caller, input: { noteId: input.noteId, desktopId } })).sessionId;
        }
      }
      if (!targetId) throw new Error('找不到工作台会话');
      let session = await communicationSession(service, caller, targetId);
      if (input.replyToRequestId && source) {
        const original = await homeReplyRun(service.core, input.replyToRequestId, source.id, session.id);
        if (original) {
          return (await sendHomeWorkerReply(service.core, original, input.content, service.send, requestId))!;
        }
      }
      const desktopHomeSessionId = desktopId && source && (await readHomeSettings(service.core)).enabled
        ? (await service.desktops.get(desktopId)).homeSessionId
        : undefined;
      const isHomeOrigin = Boolean(desktopHomeSessionId && desktopHomeSessionId === source?.id);
      let homeRequest = !input.replyToRequestId && isHomeOrigin && session.id !== desktopHomeSessionId && session.id !== source?.id;
      // A new direction from Home to its existing worker must reach the active
      // turn promptly. Explicit queue remains available for independent work.
      // Preserve the delivery mode of a pre-existing receipt on exact retry.
      let delivery = input.delivery;
      if (delivery === undefined && homeRequest && !input.newSession) {
        if (existingPrior) {
          const saved = (await service.core.getExecution(requestId))?.value.input as { delivery?: unknown } | undefined;
          if (saved?.delivery !== 'queue' && saved?.delivery !== 'steer') throw new Error('原请求投递方式不可核对，请查看原执行');
          delivery = saved.delivery;
        } else delivery = 'steer';
      }
      if (!existingPrior && !input.newSession && input.modelSelection) {
        const activeTargetId = await activeSession(service.core, session.id);
        const activeRow = await service.core.getSession(activeTargetId);
        if (!activeRow) throw new Error('找不到工作台会话');
        if (await isCallerSelfOrAncestor(service, source?.id, activeTargetId)
          || activeRow.value.purpose !== undefined
          || activeRow.value.scope === 'workspace'
          || Boolean(await activeHomeDesktop(service.core, activeTargetId))) {
          throw new HttpError(403, '不能切换当前自身、桌面首页或宿主内部会话的模型');
        }
        const denial = await agentToolDenial(service.core, source!.id, 'workbench', {
          method: 'session.send', input: { ...input, sessionId: activeTargetId },
        });
        if (denial) throw new Error(denial);
        await communicationSession(service, caller, activeTargetId);
        await (await connectionSessionAccess(service, caller))?.requireSession(activeTargetId);
        if (!input.replyToRequestId) {
          const pendingSecret = (await service.inputs?.list(activeTargetId, caller, false))?.find(item => item.status === 'pending');
          if (pendingSecret) return new SessionDeliveryBlockedError(activeTargetId, { id: pendingSecret.id, kind: pendingSecret.kind }).result();
          const pendingNative = service.native.interactions?.().find(item => item.sessionId === activeTargetId);
          if (pendingNative) return new SessionDeliveryBlockedError(activeTargetId, { id: pendingNative.id, kind: pendingNative.kind }).result();
        }
        const switchedId = await switchExistingTargetModel({
          service,
          targetId: activeTargetId,
          requestId,
          modelSelection: input.modelSelection,
          contextMode: input.contextMode,
          delivery: delivery ?? 'queue',
          signal,
        });
        session = await communicationSession(service, caller, switchedId);
        homeRequest = !input.replyToRequestId && isHomeOrigin && session.id !== desktopHomeSessionId && session.id !== source?.id;
      }
      // Reserve the seat before a new delivery so failure leaves the request safe
      // to retry. Existing receipts are validated before any repair below.
      if (placeBubble && !priorReceipt) await placeHandoffBubble(service.core, service.desktops, desktopId, session.id);
      if (homeRequest && desktopHomeSessionId && !existingPrior) {
        await reserveHomeWorkerReply(service.core, requestId, session.id, desktopHomeSessionId);
        if (!session.homeOwned) {
          await service.core.updateSession(session.id, { homeOwned: true }).catch(() => undefined);
        }
      }
      // Sender-provided cwd never replaces the target's own workspace.
      let receipt: Awaited<ReturnType<typeof service.send>>;
      try {
        receipt = await service.send({ ...input, ...(delivery ? { delivery } : {}), sessionId: session.id, requestId, noteId: input.newSession ? input.noteId : session.noteId, desktopId: session.desktopId, cwd: session.cwd }, {
          ...caller, noteId: undefined,
          sessionMessage: { sourceSessionId: source!.id, ...(input.newSession ? { newSession: true as const } : {}), ...(caller.requestId ? { sourceRequestId: caller.requestId } : {}),
            ...(homeRequest ? { homeReplyExpected: true as const } : {}),
            ...(input.replyToRequestId ? { replyToRequestId: input.replyToRequestId } : {}) },
        }, undefined, async resolvedId => {
          // Resolve current authority at the actual native admission, including
          // a continuation chosen after the original call began.
          const denial = await agentToolDenial(service.core, source!.id, 'workbench', {
            method: 'session.send', input: { ...input, sessionId: resolvedId },
          });
          if (denial) throw new Error(denial);
          await communicationSession(service, caller, resolvedId);
          await (await connectionSessionAccess(service, caller))?.requireSession(resolvedId);
          if (!input.replyToRequestId) {
            const pending = (await service.inputs?.list(resolvedId, caller, false))?.find(item => item.status === 'pending');
            if (pending) throw new SessionDeliveryBlockedError(resolvedId, { id: pending.id, kind: pending.kind });
          }
        });
      } catch (error) {
        if (homeRequest) await releaseUnadmittedHomeWorkerReply(service.core, requestId).catch(() => undefined);
        if (error instanceof SessionDeliveryBlockedError) return error.result();
        throw error;
      }
      if (placeBubble && priorReceipt) {
        // A prior receipt may predate seat reservation; repair it only after the
        // identity is validated, without masking its already accepted delivery.
        try {
          await placeHandoffBubble(service.core, service.desktops, desktopId!, receipt.sessionId);
        } catch (error) { service.native.logger.warn(`Unable to place handoff bubble: ${String(error)}`); }
      }
      return input.sessionId && input.sessionId !== receipt.sessionId
        ? { ...receipt, continuedFromSessionId: input.sessionId }
        : receipt;
    };
    return !input.newSession && input.modelSelection
      ? switchSendLanes(service.core).run(requestId, runAgentSend)
      : runAgentSend();
  },
  'session.children': ({ service, input }) => service.childViews(text(input.sessionId, 'sessionId')),
  'session.childPrompt': ({ service, input, caller }) => { if (caller.kind !== 'user') throw new Error('此入口需要真实用户输入'); return service.native.childPrompt(text(input.parentId, 'parentId'), text(input.childId, 'childId'), text(input.content, 'content'), text(input.requestId, 'requestId')).then(receipt => ({ ...receipt, accepted: true })); },
  'session.childStop': ({ service, input, caller }) => { if (caller.kind !== 'user') throw new Error('此入口需要真实用户输入'); return service.native.childCancel(text(input.parentId, 'parentId'), text(input.childId, 'childId')); },
  'interaction.answer': async ({ service, input, caller }) => { if (caller.kind !== 'user') throw new Error('Agent 不能替用户回答审批'); service.native.answer(text(input.id, 'id'), input.answer); await service.core.clearNotification(`input:${input.id}`); return { accepted: true }; },
} satisfies DispatchHandlers;
