import type { Context } from '@deepseek-ai/cordis';
import type { SessionId } from '@deepseek-ai/dsh-session';
import type { SessionSelectModelRequest, SessionSelectModelValue } from '@deepseek-ai/dsh-api-session-controller';
import { z } from 'zod';
import { holdNativeAgent } from './native-agent-retention';
import type { SessionSwitch, SwitchContextMode } from './session-switch-contract';
import type { SessionContinuation } from './session-switch-contract';
import type {} from '@deepseek-ai/dsh-agent-preset-registry';
import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection';
import type { ScheduleModel } from './core/types';
import { createUserMessage, type UserMessage } from '@deepseek-ai/dsh-llm';
import { HISTORY_READ_CHUNK, openHistorySource } from '../vendor/dsh-session-controller/src/history-source';
import { hasQueuedInboxInput, workaMarker, workaSource } from './message-source';
import { isCodexRebindRequired } from './failure-classification';
import { settleIdleContext } from './session-context-record';

type Route = (request: SessionSelectModelRequest, next: () => Promise<SessionSelectModelValue>) => Promise<SessionSelectModelValue>;
type Controller = Context['sessionController'] & {
  registerConversationRouting(route: Route, admit: (id: string) => Promise<void>, prepare?: (id: string) => Promise<string>): () => void;
  prepareConversationPrompt(id: string): Promise<string>;
  selectModelForRun(request: SessionSelectModelRequest): Promise<SessionSelectModelValue>;
  continueSession(source: SessionId, target: SessionId, preset: string, model: ScheduleModel): Promise<{sessionId: SessionId}>;
  admitConversationPrompt<T>(id: string, operation: (resolvedId: string) => Promise<T>, prepare?: boolean): Promise<T>;
};

const DIRECT_HANDOFF_CHUNK_CHARS = 64_000;

function blockCharSize(block: UserMessage['content'][number]): number {
  return block.type === 'text' ? block.text.length : 256;
}

type MutableContent = Array<UserMessage['content'][number]>;

/** Split large direct handoff payloads into balanced surface nodes so step-pressure compaction can retain a tail without deadlocking on one monolithic message. */
export function splitDirectHandoffContent(content: UserMessage['content'], maxChunkChars = DIRECT_HANDOFF_CHUNK_CHARS): UserMessage['content'][] {
  let total = 0;
  for (const block of content) total += blockCharSize(block);
  if (total <= maxChunkChars || content.length <= 2) return [content];
  const opening = content[0]!, closing = content.at(-1)!;
  const wrapped = opening.type === 'text' && opening.text.endsWith('\n<conversation-history>')
    && closing.type === 'text' && closing.text.startsWith('\n</conversation-history>\n');
  const inner = wrapped ? content.slice(1, -1) : content;
  const groups: MutableContent[] = [];
  for (const block of inner) {
    const startsMessage = block.type === 'text' && block.text.startsWith('\n\n## ');
    if (startsMessage || !groups.length) groups.push([block]);
    else groups.at(-1)!.push(block);
  }
  const rawChunks: MutableContent[] = [];
  let current: MutableContent = [];
  let currentChars = 0;
  for (const group of groups) {
    let groupChars = 0;
    for (const block of group) groupChars += blockCharSize(block);
    if (current.length && currentChars + groupChars > maxChunkChars) {
      rawChunks.push(current);
      current = [];
      currentChars = 0;
    }
    if (groupChars > maxChunkChars && group.length > 1) {
      for (const block of group) {
        const size = blockCharSize(block);
        const onlyHeader = current.length === 1 && current[0]!.type === 'text' && current[0]!.text.startsWith('\n\n## ');
        if (current.length && !onlyHeader && currentChars + size > maxChunkChars) {
          rawChunks.push(current);
          current = [];
          currentChars = 0;
        }
        current.push(block);
        currentChars += size;
      }
    } else {
      current.push(...group);
      currentChars += groupChars;
    }
  }
  if (current.length) rawChunks.push(current);
  if (rawChunks.length <= 1) return [content];
  if (!wrapped) return rawChunks;
  const continuationOpening = { type: 'text' as const, text: '切换前的有效对话上下文（续，仅作接续资料，不重放已执行操作）：\n<conversation-history>' };
  const chunkClosing = { type: 'text' as const, text: '\n</conversation-history>' };
  return rawChunks.map((chunk, index) => {
    const head = index === 0 ? opening : continuationOpening;
    const tail = index === rawChunks.length - 1 ? closing : chunkClosing;
    return [head, ...chunk, tail];
  });
}

/** Native lifecycle and projection operations stay at the DSH adapter boundary. */
export class NativeSessionSwitch {
  constructor(private readonly ctx: Context) {}
  install(route: Route, admit: (id: string) => Promise<void>, prepare?: (id: string) => Promise<string>) {
    const contextMode = z.enum(['direct','summary','empty']).optional();
    const schema = z.object({ id: z.string(), targetSessionId: z.string(), model: z.object({provider:z.string(),model:z.string(),reasoningEffort:z.string().optional()}),
      phase: z.enum(['choosing','waiting','preparing','summarizing','starting','committing','completed','failed']), contextMode, phaseStartedAt:z.number().optional(), error:z.string().optional(), documentPath:z.string().optional(), homeRoleSwitch:z.literal(true).optional(), targetRoleBaseline:z.string().optional(), homeDesktopId:z.string().optional() }).nullable() as unknown as ProjectionDefinition<'workaSessionSwitch'>['stateSchema'];
    const removeProjection = this.ctx.sessionProjections.register<'workaSessionSwitch', SessionSwitch | null>({ key: 'workaSessionSwitch', stateVersion: 3, stateSchema: schema,
      init: () => null, apply: (state, event) => event.type === 'session/end-seed' && event.data.inherited ? null
        : event.type === 'turn/start' && state?.phase === 'failed' ? null
        : event.type === 'user/message' && event.data.source.kind === 'worka' && event.data.source.modelSwitch ? event.data.source.modelSwitch : state,
      wire: {viewSchema: schema, view: state => state} });
    // Host dependencies carry a second Zod patch version; conformance exercises the real registry.
    const continuation = z.object({sourceSessionId:z.string(),operationId:z.string(),contextMode}).nullable() as unknown as ProjectionDefinition<'workaContinuation'>['stateSchema'];
    const removeContinuation = this.ctx.sessionProjections.register<'workaContinuation', SessionContinuation | null>({key:'workaContinuation',stateVersion:2,stateSchema:continuation,init:()=>null,
      apply:(state,event)=>event.type === 'session/end-seed' && event.data.inherited ? null
        : event.type === 'user/message' && event.data.source.kind === 'worka' && event.data.source.continuation ? event.data.source.continuation : state,
      wire:{viewSchema:continuation,view:state=>state}});
    const removeRoute = (this.ctx.sessionController as Controller).registerConversationRouting(route, admit, prepare);
    return () => { removeRoute(); removeProjection(); removeContinuation(); };
  }
  hasStartedTurns(id: string): Promise<boolean> {
    const hasSystemHead = (events: readonly { type?: unknown }[]) =>
      events.some(event => event.type === 'system/message');
    const live = this.ctx.sessions?.get?.(id as SessionId);
    if (live) return Promise.resolve(hasSystemHead(live.snapshotEvents()));
    return (async () => {
      const persistence = this.ctx.get?.('sessionPersistence') as { historyMetadata?: unknown; readHistoryRange?: unknown } | undefined;
      if (typeof persistence?.historyMetadata === 'function' && typeof persistence.readHistoryRange === 'function') {
        try {
          using source = await openHistorySource(this.ctx, id as SessionId, new AbortController().signal, false);
          for (let offset = 0; offset <= Number(source.cursor);) {
            const events = await source.read(offset, Math.min(HISTORY_READ_CHUNK, Number(source.cursor) + 1 - offset));
            if (!events.length) break;
            if (hasSystemHead(events)) return true;
            offset += events.length;
          }
          return false;
        } catch {
          return false;
        }
      }
      if (typeof this.ctx.sessionQuery?.observeSession === 'function') {
        try {
          using observation = await this.ctx.sessionQuery.observeSession(id as SessionId);
          return hasSystemHead(observation.events);
        } catch {
          return false;
        }
      }
      if (typeof this.ctx.sessionController?.inspect === 'function') {
        try {
          const inspected = await this.ctx.sessionController.inspect(id as SessionId);
          return hasSystemHead(inspected.events);
        } catch {
          return false;
        }
      }
      return false;
    })();
  }
  async preset(id: string) {
    using observation = await this.ctx.sessionQuery.observeSession(id as SessionId);
    return observation.projections?.values.agentPreset ?? observation.header.agentPreset;
  }
  async requiresHandoff(id: string) {
    const { events } = await this.ctx.sessionController.inspect(id as SessionId);
    // Only an explicit backend-resume or rebind failure qualifies. A new turn or inherited fork seed
    // supersedes old errors; network/model/tool failures and cold-reload end-seed markers keep the state.
    const latest = events.findLast(event =>
      event.type === 'turn/start' || event.type === 'turn/end' || (event.type === 'session/end-seed' && event.data.inherited));
    const err = latest?.type === 'turn/end' && latest.data.reason.kind === 'error' ? latest.data.reason.error : undefined;
    return Boolean(err && (err.code === 'CODEX_THREAD_RESUME_FAILED' || isCodexRebindRequired(err.code, err.message)));
  }
  /** DSH permits changing composition before the first turn; no history needs handing off. */
  async selectUnstarted(id: string, preset: string, select: () => Promise<SessionSelectModelValue>): Promise<SessionSelectModelValue | undefined> {
    using hold = holdNativeAgent(this.ctx.sessionController, id as SessionId);
    const resolved = await hold.resolve();
    if ('error' in resolved) throw resolved.error;
    const agent = resolved.agent;
    if (agent.status !== 'idle') return;
    return await agent.runMaintenance(async () => {
      const boundary = this.ctx.sessionProjections.stateOf(agent.session, 'turnBoundary');
      if (boundary && (boundary.openTurnStartSeq !== null || boundary.lastTurn > 0)
        || agent.session.surface.nodes.length || hasQueuedInboxInput(agent.inbox)) return;
      await this.ctx.agentPresets.select(agent, preset);
      const selected = await select();
      if (!await this.ctx.sessions.flush(agent.session)) throw new Error('模型选择未能持久保存');
      return selected;
    });
  }
  async publish(id: string, value: SessionSwitch) {
    const live = this.ctx.sessions?.get?.(id as SessionId);
    if (live && this.ctx.sessionProjections) {
      if (JSON.stringify(this.ctx.sessionProjections.stateOf(live, 'workaSessionSwitch')) === JSON.stringify(value)) return;
    } else if (typeof this.ctx.sessionController?.projections === 'function') {
      const snapshot = await this.ctx.sessionController.projections({ sessionId: id as SessionId }, new AbortController().signal);
      if (snapshot?.kind === 'sequenced' && JSON.stringify(snapshot.values.workaSessionSwitch) === JSON.stringify(value)) return;
    } else if (typeof this.ctx.sessionQuery?.observeSession === 'function') {
      using observation = await this.ctx.sessionQuery.observeSession(id as SessionId);
      if (JSON.stringify(observation.projections?.values.workaSessionSwitch) === JSON.stringify(value)) return;
    }
    using hold = holdNativeAgent(this.ctx.sessionController, id as SessionId);
    const result = await hold.resolve();
    if ('error' in result) throw result.error;
    // Do not insert context between an in-flight tool call and its result, or before
    // the native driver creates the protected first system/message surface head.
    if (value.phase === 'waiting' && result.agent.status === 'running') return;
    if (!result.agent.session.snapshotEvents().some(event => event.type === 'system/message')) return;
    const current = this.ctx.sessionProjections.stateOf(result.agent.session, 'workaSessionSwitch');
    if (JSON.stringify(current) !== JSON.stringify(value)) {
      // Worka uses the existing source-extensible context message vocabulary. Custom event types cannot be cold-read by DSH.
      const statuses = {choosing:'等待选择接续方式',waiting:'等待当前工作结束后切换',preparing:'正在读取交接上下文',summarizing:'正在生成交接文档',starting:'正在准备新模型会话',committing:'正在同步任务关联',completed:'模型已切换',failed:'切换失败，原会话保留'};
      result.agent.session.append('user/message', createUserMessage({
        source:{...workaSource('workbench/context/model-switch'),modelSwitch:value},
        content:[{type:'text',text:`${statuses[value.phase]}：${value.model.provider} / ${value.model.model}${value.error ? `。${value.error}` : ''}`}],
      }), {surfaceOp:'append'});
    }
    if (!await this.ctx.sessions.flush(result.agent.session)) throw new Error('切换状态未能持久保存');
  }
  async idle<T>(id: string, signal: AbortSignal, operation: (signal: AbortSignal) => Promise<T>) {
    using hold = holdNativeAgent(this.ctx.sessionController, id as SessionId);
    const result = await hold.resolve();
    if ('error' in result) throw result.error;
    const agent = result.agent;
    // The public maintenance claim, not status === idle, excludes an overlapping driver.
    let rejectAbort: () => void = () => {};
    try {
      await Promise.race([agent.whenIdle(), new Promise<never>((_, reject) => {
        rejectAbort = () => reject(signal.reason);
        if (signal.aborted) rejectAbort();
        else signal.addEventListener('abort', rejectAbort, {once:true});
      })]);
    } finally { signal.removeEventListener('abort', rejectAbort); }
    signal.throwIfAborted();
    const ownedChildren = this.ctx.agents?.list?.().filter(child => this.ctx.agents.isOwnedBy(child.id, agent)) ?? [];
    if (ownedChildren.length && ownedChildren.every(child => child.status === 'idle' && !hasQueuedInboxInput(child.inbox))) {
      await this.ctx.subagents?.drainChildren?.(agent, ownedChildren.map(child => child.id)).catch(() => undefined);
    }
    return await agent.runMaintenance(async maintenanceSignal => {
      if (hasQueuedInboxInput(agent.inbox)) throw new Error('会话还有排队输入，请等待处理后重试切换');
      if (this.ctx.agents.list().some(child => this.ctx.agents.isOwnedBy(child.id, agent))) throw new Error('子任务尚未结束，请稍后重试切换');
      const activity = await this.ctx.waterfall('workspace/session-activity', {sessionId:agent.id}, () => Promise.resolve([]));
      if (activity.length) throw new Error('会话还有后台工作，请结束后重试切换');
      if (settleIdleContext(agent) && !await this.ctx.sessions.flush(agent.session)) {
        throw new Error('切换前上下文未能持久保存');
      }
      return operation(AbortSignal.any([signal, maintenanceSignal]));
    });
  }
  continue(source: string, target: string, model: ScheduleModel, preset: string) {
    return (this.ctx.sessionController as Controller).continueSession(source as SessionId, target as SessionId, preset, model);
  }
  select(sessionId: string, model: ScheduleModel) {
    return this.ctx.sessionController.selectModel({sessionId:sessionId as SessionId, ...model});
  }
  selectPending(sessionId: string, model: ScheduleModel) {
    return (this.ctx.sessionController as Controller).selectModelForRun({sessionId:sessionId as SessionId,...model});
  }
  prepare(id: string): Promise<string> { return (this.ctx.sessionController as Controller).prepareConversationPrompt(id); }
  admit<T>(id: string, operation: (resolvedId: string) => Promise<T>, prepare = true): Promise<T> {
    return (this.ctx.sessionController as Controller).admitConversationPrompt(id, operation, prepare);
  }
  admitExisting<T>(id: string, operation: () => Promise<T>): Promise<T> {
    return (this.ctx.sessionController as Controller).admitConversationPrompt(id, operation, false);
  }
  /** Replace model context only. Append-origin events remain the complete human transcript. */
  async handoff(id: string, marker: string, content: string | UserMessage['content'], sourceSessionId: string, operationId: string, contextMode?: SwitchContextMode) {
    using hold = holdNativeAgent(this.ctx.sessionController, id as SessionId);
    const result = await hold.resolve();
    if ('error' in result) throw result.error;
    const session = result.agent.session;
    const events = session.snapshotEvents();
    if (!events.some(event => event.type === 'system/message')) return;
    if (!events.some(event => event.type === 'user/message' && workaMarker(event.data.source) === marker)) {
      const nodes = session.surface.nodes.filter((seq, index) => index !== 0 || events[seq]?.type !== 'system/message');
      const chunks = typeof content === 'string'
        ? [[{type:'text' as const,text:content}]]
        : contextMode === 'direct' ? splitDirectHandoffContent(content) : [content];
      const source = {...workaSource(marker),continuation:{sourceSessionId,operationId,...(contextMode ? {contextMode} : {})}};
      chunks.forEach((chunk, index) => {
        const message = createUserMessage({content:chunk, source});
        session.append('user/message', message, index === 0 && nodes.length
          ? {surfaceOp:{op:'replace',startSeq:nodes[0]!,endSeq:nodes.at(-1)!},sourceEventSeqs:[...nodes]}
          : {surfaceOp:'append'});
      });
    }
    if (!await this.ctx.sessions.flush(session)) throw new Error('交接上下文未能持久保存');
  }
}
