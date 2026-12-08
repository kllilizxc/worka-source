import { isDeepStrictEqual } from 'node:util';

/**
 * Workbench method admission for host-owned agent roles. These declarations
 * restrict existing authority; they never authorize a target or a new run.
 * Domains still check their durable request, owner, revision and current lease.
 * DSH file sandbox modes do not authorize business MCP calls.
 */
export type MethodGrant = {
  /** Presentation text; the remaining fields define the enforced scope. */
  readonly name: string;
  readonly methods: readonly string[];
  /** Explicit object restriction, intersected with the existing domain authorization. */
  readonly noteIds?: readonly string[];
  /** Restrict skill.instantiate to these bundled templates. */
  readonly templateIds?: readonly string[];
  /** Native tool names; omission retains DSH policy, an empty array denies all. */
  readonly nativeTools?: readonly string[];
  /** Host-resolved DSH file writes, intersected across session ancestry. */
  readonly fileWriteRoots?: readonly string[];
  readonly fileWriteFiles?: readonly string[];
  readonly fileWriteBoundary?: string;
}
/** A method boundary that does not grant ownership. */
export type AgentGrant = MethodGrant;

/** Renaming a description must not replace a session or change its enforced scope. */
export function sameAgentGrant(a: AgentGrant | null | undefined, b: AgentGrant | null | undefined) {
  if (a == null || b == null) return a === b;
  const {name: _a, ...scopeA} = a, {name: _b, ...scopeB} = b;
  return isDeepStrictEqual(scopeA, scopeB);
}

/** Methods may be removed in place only when every other enforced boundary stays identical. */
export function narrowsAgentGrant(previous: AgentGrant, next: AgentGrant) {
  const { name: _previous, methods: before, ...scopeBefore } = previous;
  const { name: _next, methods: after, ...scopeAfter } = next;
  return isDeepStrictEqual(scopeBefore, scopeAfter) && after.every(method => before.includes(method));
}

export const CONNECTION_AGENT_GRANT: AgentGrant = Object.freeze({
  name: '连线使用工作台方法与同桌便笺协作',
  methods: Object.freeze([
    'workbench.discover', 'skills.list', 'note.find', 'note.read', 'note.contract.read', 'note.describe', 'note.interface', 'connection.get', 'connection.events', 'connection.event',
    'connection.history', 'note.query', 'action.invoke', 'call', 'connection.bindingList', 'connection.bindingLink',
    'connection.candidates', 'connection.update', 'workbench.help', 'memory.read', 'memory.write',
    'session.list', 'session.get', 'session.prepare', 'session.send', 'session.stop', 'session.record', 'session.watch', 'session.unwatch', 'run.get', 'run.reconcile', 'run.stop',
  ]),
  nativeTools: Object.freeze(['read_image']),
  fileWriteRoots: Object.freeze([]),
});

/** Default intake may create one reusable local task note through its normal receipt path. */
export const DEFAULT_FOLLOW_UP_AGENT_GRANT: AgentGrant = Object.freeze({
  ...CONNECTION_AGENT_GRANT,
  name: '日常跟进使用同桌公开接口；缺少事项便笺时可创建标准 Todo',
  methods: Object.freeze([...CONNECTION_AGENT_GRANT.methods, 'skill.instantiate', 'note.query.revalidate']),
  templateIds: Object.freeze(['template:todo-note']),
});

export const connectionAgentGrant = (defaultFollowUp?: true): AgentGrant =>
  defaultFollowUp ? DEFAULT_FOLLOW_UP_AGENT_GRANT : CONNECTION_AGENT_GRANT;

/** A native read-only session is represented by the same inherited tool grant. */
export const READ_ONLY_AGENT_GRANT: AgentGrant = Object.freeze({
  name: '只读会话',
  methods: Object.freeze(['workbench.help','workbench.discover','skills.list','note.find','note.get','note.read','note.describe','note.interface','note.contract.read','note.query','note.query.revalidate','note.config.get','note.model.get','note.files.info','note.files.read','code.get','session.list','session.get','session.getBatch','session.children','run.list','run.get','run.failures','connection.get','connection.events','connection.event','connection.history','schedule.list','memory.read']),
  nativeTools: Object.freeze(['read','read_image','glob','grep']), fileWriteRoots: Object.freeze([]),
});

/** Home can inspect, communicate, and ask the user structured questions, without executing work itself. */
export const HOME_AGENT_GRANT: AgentGrant = Object.freeze({
  name: '首页读取信息并交接',
  methods: Object.freeze([
    'workbench.discover', 'note.find', 'note.get', 'note.read', 'note.describe', 'note.interface', 'note.query', 'code.get', 'navigation.open', 'memory.read', 'memory.write',
    'session.list', 'session.get', 'session.prepare', 'session.send', 'session.stop', 'run.list', 'run.get', 'run.failures', 'run.stop', 'schedule.list', 'schedule.models', 'connection.get',
  ]),
  nativeTools: Object.freeze(['ask_user_question']),
});

export const UPDATE_AGENT_GRANT: AgentGrant = Object.freeze({
  name: '更新合并只能修改候选目录并用 updates.activate 验证发布；禁止执行真实业务或修改运行草稿',
  methods: Object.freeze([
    'updates.get', 'updates.validate', 'updates.activate', 'updates.candidate.read', 'updates.candidate.write',
    'workbench.help', 'note.get', 'note.read', 'note.describe', 'note.interface', 'note.contract.read', 'code.get',
  ]),
  nativeTools: Object.freeze(['read', 'read_image', 'glob', 'grep']),
  fileWriteRoots: Object.freeze([]),
});

/** The same declaration supplies the model's facts and admission failures. */
export function agentGrantDescription(grant: AgentGrant): string {
  return `${grant.name}。工作台方法：${grant.methods.join('、') || '无'}。${grant.noteIds ? `便笺范围=${JSON.stringify(grant.noteIds)}。` : ''}${grant.templateIds ? `可创建模板=${JSON.stringify(grant.templateIds)}。` : ''}${grant.nativeTools ? `原生工具=${JSON.stringify(grant.nativeTools)}。` : ''}${grant.fileWriteRoots ? `文件写范围=${JSON.stringify(grant.fileWriteRoots)}。` : ''}仍须遵守桌面范围与修订检查。`;
}

export function agentMethodDenial(grant: AgentGrant, method: string, input: Record<string, unknown> = {}): string | undefined {
  const sessionMethod = method === 'session.list' || (method === 'session.send' && !input.newSession);
  if (!grant.methods.includes(method)
    || (method === 'skill.instantiate' && grant.templateIds !== undefined
      && (typeof input.skillId !== 'string' || !grant.templateIds.includes(input.skillId)))
    || (grant.noteIds !== undefined && method !== 'workbench.help' && !sessionMethod
      && (typeof input.noteId !== 'string' || !grant.noteIds.includes(input.noteId)))) {
    return `${agentGrantDescription(grant)}可用工作台方法：${grant.methods.join('、')}。拒绝：${method || '无效方法'}。`;
  }
  return undefined;
}
