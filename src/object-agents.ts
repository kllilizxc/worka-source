import { validateScheduleRule } from './core/timezone';
import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { mkdir } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import type { CoreStore } from './core/store';
import type { Caller } from './application/contracts';
import type { SessionApplication } from './application/sessions';
import type { WorkaAgentRun } from './agent-runtime';
import { ExecutionAdmission } from './execution/serial-lanes';
import { connectionAgentGrant, sameAgentGrant } from './agent-grants';
import type { ScheduleModel } from './core/types';
import { isRelayProvider } from './relay-context';

export type AgentObject = { kind: 'note' | 'connection'; id: string };
export type ObjectAgentDefinition = Omit<WorkaAgentRun, 'wakeReason'> & { readonly schedule?: import('./core/types').ScheduleRule };
export interface ObjectAgentRecord {
  object: AgentObject;
  definition: ObjectAgentDefinition;
  creationRequestId: string;
}
/** Owner-verified rejection before native dispatch; no work has been admitted. */
export class AutomaticWorkPausedError extends Error {
  readonly code = 'automatic-work-paused';
  constructor() { super('对象已暂停自动运行'); }
}
interface ObjectAgentHost {
  core: CoreStore;
  objects: import('./worka-objects').WorkaObjects;
  dataRoot: string;
  triggers: import('./agent-triggers').AgentTriggers;
  prepare: SessionApplication['prepare'];
  run: SessionApplication['run'];
  connection(id: string): Promise<Pick<import('./skill-connection-model').SkillConnectionRecord, 'id' | 'goal' | 'archived' | 'enabled' | 'desktopId' | 'defaultFollowUp'>>;
  openConnection(id: string): Promise<{ sessionId: string }>;
  resolveModel(object: AgentObject): Promise<ScheduleModel | undefined>;
}
const keyFor = (object: AgentObject) => `object-agent:${object.kind}:${object.id}`;

/** An attachment is configuration on an existing object, never a second model/session owner. */
export class ObjectAgents {
  private readonly admissions = new ExecutionAdmission('Object agents are closing');
  constructor(private readonly host: ObjectAgentHost) {}
  workspace(object: AgentObject) { return join(this.host.dataRoot, 'agents', 'objects', createHash('sha256').update(keyFor(object)).digest('hex')); }

  private async object(object: AgentObject) {
    if (object.kind === 'connection') {
      const connection = await this.host.connection(object.id);
      if (connection.archived) throw new Error('连线已移除');
      if (!await this.host.core.desktopRunnable(connection.desktopId)) throw new Error('桌面不可运行');
      return;
    }
    const note = await this.host.core.getNote(object.id);
    if (!note || note.value.archived) throw new Error('找不到可用便笺');
    if (!await this.host.core.desktopRunnable(note.value.desktopId)) throw new Error('桌面不可运行');
    return note.value;
  }
  async get(object: AgentObject): Promise<(Partial<Pick<ObjectAgentRecord, 'creationRequestId'>> & { object: AgentObject; definition: ObjectAgentDefinition; revision: string | null }) | null> {
    object = await this.host.objects.resolve(object);
    await this.object(object);
    const row = await this.host.core.readRecord<ObjectAgentRecord>('records', keyFor(object));
    if (row) return { ...row.value, revision: row.revision };
    if (object.kind === 'connection') {
      const connection = await this.host.connection(object.id);
      return { object, definition: { goal: connection.goal, contextFiles: [], grant: connectionAgentGrant(connection.defaultFollowUp) }, revision: null };
    }
    return null;
  }
  async attach(object: AgentObject, definition: ObjectAgentDefinition, expectedRevision: string | null, caller: Caller) {
    if (!['user', 'agent'].includes(caller.kind)) throw new Error('对象 Agent 配置需要交互调用者');
    object = await this.host.objects.resolve(object);
    return this.admissions.enqueue(keyFor(object), async () => {
      await this.object(object);
      if (definition.modelFallbacks?.length && (!definition.model || definition.modelFallbacks.length > 3)) throw new Error('模型备选需要初始模型且最多三个已授权备选');
      if (!definition.goal.trim()) throw new Error('Agent 目标不能为空');
      if (definition.schedule) validateScheduleRule(definition.schedule);
      const key = keyFor(object);
      const row = await this.host.core.readRecord<ObjectAgentRecord>('records', key);
      // A changed restriction gets a fresh note session. Existing native work keeps its original grant.
      if (object.kind === 'connection' && definition.grant && !sameAgentGrant(definition.grant, connectionAgentGrant((await this.host.connection(object.id)).defaultFollowUp))) throw new Error('连线会话工具边界由宿主管理；不能通过对象 Agent 改写');
      const sameGrant = row && sameAgentGrant(row.value.definition.grant, definition.grant) && isDeepStrictEqual(row.value.definition.model, definition.model) && isDeepStrictEqual(row.value.definition.modelFallbacks, definition.modelFallbacks);
      const saved = await this.host.core.writeRecord<ObjectAgentRecord>('records', key, { object, definition,
        creationRequestId: sameGrant ? row.value.creationRequestId : `object-agent:${randomUUID()}` }, { expectedRevision });
      const triggerId = `object-agent:${createHash('sha256').update(key).digest('hex')}`;
      if (definition.schedule) {
        await this.host.core.upsertSchedule(triggerId, { when: definition.schedule, paused: true,
          target: { name: definition.goal, ...(object.kind === 'note' ? { noteId: object.id } : {}), agentObjectKind: object.kind, agentObjectId: object.id } });
        await this.host.triggers.configure(triggerId, { kind: 'schedule' }, { minIntervalMs: 60_000, maxRunsPerDay: 24 });
        await this.host.core.updateSchedule(triggerId, { paused: false });
      } else if (row?.value.definition.schedule) await this.host.core.pauseSchedule(triggerId);
      return { ...saved.value, revision: saved.revision };
    });
  }
  async updateModel(object: AgentObject, modelSelection: ScheduleModel | null, baseRevision: string, caller: { kind: 'user' }) {
    if (caller.kind !== 'user') throw new Error('对象 Agent 模型设置需要用户操作');
    object = await this.host.objects.resolve(object);
    return this.admissions.enqueue(keyFor(object), async () => {
      await this.object(object);
      const key = keyFor(object);
      const row = await this.host.core.readRecord<ObjectAgentRecord>('records', key);
      if (!row) throw new Error('对象尚未配置 Agent');
      const { model: _model, modelFallbacks: _fallbacks, ...unchanged } = row.value.definition;
      const model = modelSelection ? { ...modelSelection } : undefined;
      const fallbacks = model ? row.value.definition.modelFallbacks : undefined;
      const backend = (provider: string) => isRelayProvider(provider) ? provider : undefined;
      if (model && fallbacks?.some(fallback => backend(fallback.provider) !== backend(model.provider)))
        throw new Error('模型备选不能跨执行后端；请先恢复默认以清除原备选');
      const definition: ObjectAgentDefinition = { ...unchanged, ...(model ? { model } : {}), ...(fallbacks ? { modelFallbacks: fallbacks } : {}) };
      const changed = !isDeepStrictEqual(row.value.definition.model, definition.model)
        || !isDeepStrictEqual(row.value.definition.modelFallbacks, definition.modelFallbacks);
      const saved = await this.host.core.writeRecord<ObjectAgentRecord>('records', key, { ...row.value, definition,
        creationRequestId: changed ? `object-agent:${randomUUID()}` : row.value.creationRequestId }, { expectedRevision: baseRevision });
      return { modelSelection: saved.value.definition.model ?? null, revision: saved.revision };
    });
  }
  run(object: AgentObject, input: { requestId: string; wakeReason: string }, caller: Caller) {
    return this.execute(object, input, caller);
  }
  private async runnable(object: AgentObject, caller: Caller) {
    const note = await this.object(object);
    if (caller.kind !== 'user' && (note?.followingPaused || object.kind === 'connection' && !(await this.host.connection(object.id)).enabled))
      throw new AutomaticWorkPausedError();
    return note;
  }
  private async execute(object: AgentObject, input: { requestId: string; wakeReason: string }, caller: Caller) {
    object = await this.host.objects.resolve(object);
    return this.admissions.enqueue(keyFor(object), async () => {
      const note = await this.runnable(object, caller);
      const attachment = await this.get(object);
      if (!attachment) throw new Error('对象尚未配置 Agent');
      // Defaults are resolved for each new run. A retry keeps its already-admitted
      // choice so changing an owner preference never changes the receipt identity.
      const inherited = !caller.scheduleModel && !attachment.definition.model;
      const priorModel = inherited ? (await this.host.core.getExecutionMeta(input.requestId))?.value.modelSelection : undefined;
      const model = caller.scheduleModel ?? attachment.definition.model ?? priorModel ?? await this.host.resolveModel(object);
      // Execution authority/workspace is independent of optional note memory; working state lives in ObjectNotebooks.
      if (object.kind === 'note') await mkdir(this.workspace(object), { recursive: true, mode: 0o700 });
      const target = object.kind === 'connection' ? await this.host.openConnection(object.id)
        : await this.host.prepare({ noteId: object.id, newSession: true,
          creationRequestId: attachment.creationRequestId, cwd: this.workspace(object),
          ...(attachment.definition.model ? { modelSelection: attachment.definition.model } : {}),
          ...(attachment.definition.modelFallbacks ? { modelFallbacks: attachment.definition.modelFallbacks } : {}) }, caller);
      const session = await this.host.core.getSession(target.sessionId);
      if (session?.value.agentAttachment && session.value.agentAttachment.revision !== attachment.revision
        && (await this.host.core.queryExecutionMeta({ sessionId: target.sessionId, activeOnly: true, limit: 1 })).rows.length) throw new Error('原对象运行尚未结束；不能把新授权交给旧请求');
      await this.host.core.updateRecord('sessions', target.sessionId, (session: import('./core/types').SessionRef | undefined) => {
        if (!session || session.agentObject && !isDeepStrictEqual(session.agentObject, object)) throw new Error('对象会话身份不匹配');
        return { ...session, agentObject: object, ...(attachment.revision ? { agentAttachment: { key: keyFor(object), revision: attachment.revision } } : {}) };
      });
      // Timers already consumed this same schedule admission; interactive agents did not.
      if (caller.kind !== 'user' && !(caller.kind === 'schedule' && caller.scheduleId)) {
        await this.host.triggers.admitFollowup(object.kind === 'note' ? object.id : `connection:${encodeURIComponent(object.id)}`, input.requestId);
      }
      return this.host.run({ ...attachment.definition, ...(model ? { model } : {}),
        ...(caller.scheduleModel ? { modelFallbacks: undefined } : {}),
        contextFiles: [...attachment.definition.contextFiles], wakeReason: input.wakeReason }, {
        sessionId: target.sessionId, requestId: input.requestId, ...(note ? { noteId: note.id } : {}),
      }, caller, async () => {
        // SessionApplication invokes this at native dispatch, after workspace,
        // context, model selection and request-watch preparation have finished.
        await this.runnable(object, caller);
      });
    });
  }
  beginClose() { this.admissions.close(); }
  async close() { this.beginClose(); await this.admissions.drain(); }
}
