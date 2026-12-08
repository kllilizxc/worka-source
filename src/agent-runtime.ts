import { dirname, isAbsolute, resolve, win32, posix } from 'node:path';
import type { AgentGrant } from './agent-grants';
import { agentMethodDenial, CONNECTION_AGENT_GRANT, DEFAULT_FOLLOW_UP_AGENT_GRANT, HOME_AGENT_GRANT, READ_ONLY_AGENT_GRANT, UPDATE_AGENT_GRANT } from './agent-grants';
import type { CoreStore } from './core/store';
import type { ScheduleModel } from './core/types';
import { isAgentLoopRequest, markAgentLoopRequest } from '@deepseek-ai/dsh-llm';
import { relayAdaptedRequests } from './relay-context';
import { sessionParentId } from './service-helpers';
import { activeHomeDesktop, activeHomeSession } from './home-settings';
import { SESSION_SEND_SIGNATURE } from './session-send-guidance';

declare module '@deepseek-ai/dsh-llm' {
  interface GenerateOptions {
    /** Trusted host restriction for adapters with provider-native tools outside
     * DSH's dynamic schemas. Omission retains the adapter's normal policy. */
    nativeToolAllowlist?: readonly string[];
  }
}

/** Worka describes work; DSH owns models, credentials, native sessions and execution. */
export interface WorkaAgentRun {
  readonly goal: string;
  readonly contextFiles: readonly string[];
  /** null retains the user's existing DSH/domain authority; it grants nothing new. */
  readonly grant: AgentGrant | null;
  readonly wakeReason: string;
  readonly model?: ScheduleModel;
  /** User-approved alternatives, only while model selection precedes native dispatch. */
  readonly modelFallbacks?: readonly ScheduleModel[];
}

type GrantStore = Pick<CoreStore, 'getSession' | 'readRecord'> & Partial<Pick<CoreStore, 'getNote'>>;
const guardedStores = new WeakMap<object, number>();

/** Candidate write authority is active only while the persisted merge turn runs; historical update sessions stay read-only. */
async function updateSessionGrant(core: GrantStore, sessionId: string): Promise<AgentGrant | undefined> {
  const binding = (await core.readRecord<{ roundId?: string; itemId?: string }>('records', `updates:session:${sessionId}`))?.value;
  if (!binding) return undefined;
  if (!binding.roundId || !binding.itemId) return READ_ONLY_AGENT_GRANT;
  const round = (await core.readRecord<Pick<import('./updates/types').UpdateState, 'round'>>('records', 'updates:state'))?.value.round;
  const execution = round?.execution;
  const item = round?.items.find(entry => entry.id === binding.itemId);
  const active = round?.id === binding.roundId && round?.sessionId === sessionId && !round.paused
    && execution?.status === 'active' && execution.itemIds?.includes(binding.itemId)
    && item?.status === 'updating' && !!item.preparedPath
    && (execution.expiresAt === undefined || Date.now() < execution.expiresAt);
  if (!active) return READ_ONLY_AGENT_GRANT;
  return {
    ...UPDATE_AGENT_GRANT,
    nativeTools: ['read', 'read_image', 'glob', 'grep', 'write', 'edit', 'ask_user_question'],
    fileWriteRoots: [resolve(item!.preparedPath!, 'candidate')],
    fileWriteBoundary: item!.preparedPath!,
  };
}
/** All ancestor restrictions apply, including children not registered in Worka yet. */
export async function sessionAgentGrants(core: GrantStore, sessionId?: string,
  nativeParent?: (id: string) => string | undefined): Promise<AgentGrant[]> {
  const grants: AgentGrant[] = [], visited = new Set<string>();
  let persistedParent = false;
  while (sessionId) {
    if (visited.has(sessionId)) throw new Error('Agent 会话祖先形成循环，无法核对授权');
    visited.add(sessionId);
    const session = (await core.getSession(sessionId))?.value;
    if (!session && persistedParent) throw new Error('Agent 会话祖先记录缺失，无法核对授权');
    if (session?.agentAttachment) {
      const attachment = await core.readRecord('records', session.agentAttachment.key);
      if (!attachment || attachment.revision !== session.agentAttachment.revision) throw new Error('对象 Agent 配置已变更，原会话授权已撤销');
    }
    if (await activeHomeDesktop(core, sessionId)) grants.push(HOME_AGENT_GRANT);
    else if (session?.agentGrant) grants.push(session.agentGrant);
    // A newly opened connection conversation is restricted before its first event.
    if (session?.skillConnectionId) {
      const relation = (await core.readRecord<import('./skill-connection-model').SkillConnectionRecord>('connections', session.skillConnectionId))?.value;
      grants.push(relation?.defaultFollowUp ? DEFAULT_FOLLOW_UP_AGENT_GRANT : CONNECTION_AGENT_GRANT);
    }
    const updateGrant = await updateSessionGrant(core, sessionId);
    if (updateGrant) grants.push(updateGrant);
    const savedParent = session && sessionParentId(session);
    persistedParent = !!savedParent;
    sessionId = savedParent ?? nativeParent?.(sessionId);
  }
  return grants;
}

/** When a desktop has an active Home, business option questions route through Home rather than popping per-session forms. */
export async function routesQuestionsThroughHome(
  core: GrantStore,
  sessionId?: string,
  nativeParent?: (id: string) => string | undefined,
): Promise<boolean> {
  if (!sessionId) return false;
  if (await activeHomeDesktop(core, sessionId)) return false;
  const visited = new Set<string>();
  let currentId: string | undefined = sessionId;
  let desktopId: string | undefined;
  while (currentId && !visited.has(currentId)) {
    visited.add(currentId);
    if (await core.readRecord('records', `updates:session:${currentId}`) || await core.readRecord('records', `updates:repair:${currentId}`)) {
      return false;
    }
    const session: import('./core/types').SessionRef | undefined = (await core.getSession(currentId))?.value;
    if (session?.scope === 'workspace' || session?.setupConnection || session?.purpose) return false;
    if (!desktopId && session) {
      desktopId = session.desktopId
        ?? (session.noteId && typeof core.getNote === 'function' ? (await core.getNote(session.noteId))?.value.desktopId : undefined);
    }
    currentId = (session && sessionParentId(session)) ?? nativeParent?.(currentId);
  }
  if (!desktopId) return false;
  const home = await activeHomeSession(core, desktopId);
  return Boolean(home && home.id !== sessionId);
}

/** Native sandbox state is an ephemeral per-invocation constraint, not a session grant. */
export function readOnlyWorkbenchDenial(readOnly: boolean, method: string, input: Record<string, unknown>): string | undefined {
  if (!readOnly) return;
  // The unified call adapter delegates to a query or action after this admission.
  const target = method === 'call' ? input.kind === 'query' ? 'note.query' : 'action.invoke' : method;
  return agentMethodDenial(READ_ONLY_AGENT_GRANT, target, input);
}

/** Present only native schemas allowed by every active grant, retaining DSH admission checks. */
export function installAgentToolSchemas(ctx: import('@deepseek-ai/cordis').Context, core: GrantStore) {
  const adapted = new WeakSet<object>();
  return ctx.on('llm/stream', (options, next) => {
    if (adapted.has(options) || (!options.sessionId && options.nativeToolAllowlist === undefined)) return next();
    return (async function* () {
      const sessionId = options.sessionId;
      const parent = (id: string) => ctx.agents?.list().find(agent => agent.id === id)?.session.header?.parentSession;
      const [grants, suppressQuestions] = await Promise.all([
        sessionAgentGrants(core, sessionId, parent),
        routesQuestionsThroughHome(core, sessionId, parent),
      ]);
      if (!grants.length && options.nativeToolAllowlist === undefined && !suppressQuestions) { yield* next(); return; }
      const limits = [...grants.flatMap(grant => grant.nativeTools ? [grant.nativeTools] : []),
        ...(options.nativeToolAllowlist === undefined ? [] : [options.nativeToolAllowlist])];
      const baseAllowlist = limits.length ? limits[0]!.filter(name => limits.every(allowed => allowed.includes(name))) : undefined;
      const nativeToolAllowlist = baseAllowlist && suppressQuestions ? baseAllowlist.filter(name => name !== 'ask_user_question') : baseAllowlist;
      const isHome = grants.includes(HOME_AGENT_GRANT);
      const isConnection = grants.includes(CONNECTION_AGENT_GRANT) || grants.includes(DEFAULT_FOLLOW_UP_AGENT_GRANT);
      const stripWorkspaceInstructions = isHome || isConnection;
      const messages = stripWorkspaceInstructions && Array.isArray(options.messages)
        ? options.messages.filter(msg => {
            if (msg?.role !== 'user') return true;
            const kind = (msg.source as { kind?: unknown } | undefined)?.kind;
            if (kind === 'agent-instructions' || kind === 'skill-catalog') return false;
            return true;
          })
        : options.messages;
      const allowedMethods = (isHome || isConnection) && grants.length
        ? grants[0]!.methods.filter(method => grants.every(grant => grant.methods.includes(method)))
        : undefined;
      const tools = (options.tools ?? [])
        .filter(tool => (!suppressQuestions || tool.name !== 'ask_user_question') && (tool.name === 'workbench' || limits.every(allowed => allowed.includes(tool.name))))
        .map(tool => allowedMethods && tool.name === 'workbench' ? { ...tool,
          ...(isHome ? {
            description: `读取 Worka 信息、用 memory.write({path,content}) 更新记忆与用户偏好，通过 session.stop({sessionId}) 停止会话，或通过 session.send 交接（已有会话传 modelSelection 可切换模型接续）。${SESSION_SEND_SIGNATURE} 返回目标 sessionId。关联不明时 session.list({query, includeArchived:true}) 搜索，再用 session.get 查看。结果过大时传 query/search/cursor/id 缩小范围。`,
          } : {}),
          parameters: { ...tool.parameters, properties: {
            ...(tool.parameters.properties as Record<string, unknown> | undefined),
            method: { type: 'string', enum: allowedMethods },
          } },
        } : tool);
      // Historical declarations can otherwise reintroduce removed schemas on routes
      // with dynamic tool updates. DSH projects current tools when history is absent.
      const restrictTools = Boolean(limits.length || suppressQuestions);
      const filtered = {
        ...options,
        ...(messages !== options.messages ? { messages } : {}),
        tools: restrictTools ? tools : options.tools,
        nativeToolAllowlist,
        ...(restrictTools ? { toolHistory: undefined } : {}),
      };
      if (isAgentLoopRequest(options)) markAgentLoopRequest(filtered);
      if (relayAdaptedRequests.has(options)) relayAdaptedRequests.add(filtered);
      adapted.add(filtered);
      const context = (sessionId && ctx.agents?.get(sessionId)?.ctx) ?? ctx;
      yield* context.llm.stream(filtered);
    })();
  }, { global: true, prepend: true });
}

export async function agentToolDenial(core: GrantStore, sessionId: string | undefined,
  tool: string, args: unknown, nativeParent?: (id: string) => string | undefined): Promise<string | undefined> {
  if (tool === 'ask_user_question' && await routesQuestionsThroughHome(core, sessionId, nativeParent)) {
    return '当前桌面由 Home 统一向用户确认选项，本会话不直接调用 ask_user_question；请在本轮回复中直接列出已完成部分、候选项与建议交由 Home 处理。';
  }
  for (const grant of await sessionAgentGrants(core, sessionId, nativeParent)) {
    if (grant.noteIds && tool !== 'workbench' && !['read', 'glob', 'grep'].includes(tool)) return `${grant.name}。拒绝：对象范围不授权本机文件、shell或其他MCP访问`;
    if (grant.noteIds && ['read', 'read_image', 'glob', 'grep'].includes(tool)) {
      const input = args && typeof args === 'object' ? args as Record<string, unknown> : {};
      const raw = input.file_path ?? input.path;
      const path = typeof raw === 'string' && raw.startsWith('/') ? posix.normalize(raw) : '';
      if (tool === 'read_image' || !(path === '/worka' || path.startsWith('/worka/'))) return `${grant.name}。对象范围读取只能使用授权 /worka 文件树`;
    }
    if (tool === 'workbench') {
      const call = args && typeof args === 'object' ? args as Record<string, unknown> : {};
      const method = typeof call.method === 'string' ? call.method : '';
      // These adapters enforce the underlying method and object grant at their read/call boundary.
      if (['call'].includes(method)) continue;
      const input = call.input && typeof call.input === 'object' ? call.input as Record<string, unknown> : {};
      let authorizationInput = input;
      if (['connection.get', 'connection.update'].includes(method)) {
        let connectionId = typeof input.id === 'string' ? input.id : undefined;
        let ancestor = sessionId;
        const seen = new Set<string>();
        while (!connectionId && ancestor && !seen.has(ancestor)) {
          seen.add(ancestor);
          const saved = (await core.getSession(ancestor))?.value;
          connectionId = saved?.skillConnectionId;
          ancestor = (saved && sessionParentId(saved)) ?? nativeParent?.(ancestor);
        }
        if (connectionId) authorizationInput = { ...input, noteId: `connection:${encodeURIComponent(connectionId)}` };
      }
      const denial = agentMethodDenial(grant, method, authorizationInput);
      if (denial) return denial;
    } else if (['write', 'edit'].includes(tool) && (grant.fileWriteRoots || grant.fileWriteFiles) && (!guardedStores.has(core) || !(grant.fileWriteRoots?.length || grant.fileWriteFiles?.length))) {
      return '未登记写范围：原生文件授权不可用';
    } else if ((grant.fileWriteRoots || grant.fileWriteFiles) && !['read', 'read_image', 'glob', 'grep', 'write', 'edit'].includes(tool)
      && !(tool === 'ask_user_question' && grant.nativeTools?.includes(tool))) {
      return `${grant.name}。文件范围授权不允许绕过原生文件检查：${tool}。`;
    } else if (grant.nativeTools && !grant.nativeTools.includes(tool)) {
      return `${grant.name}。可用原生工具：${grant.nativeTools.join('、') || '无'}。拒绝：${tool}。`;
    }
  }
}

export async function assertAgentFileWrite(fs: Pick<import('@deepseek-ai/dsh-fs').FileSystem, 'resolve' | 'contains' | 'processPathFromHostPath'>, grant: AgentGrant, target: import('@deepseek-ai/dsh-fs').FsTarget) {
  if (!grant.fileWriteRoots && !grant.fileWriteFiles) return;
  const resolve = async (path: string) => { const local = fs.processPathFromHostPath(path); if (!local) throw Error('文件系统不在授权执行环境'); return fs.resolve(local); };
  const boundary = grant.fileWriteBoundary ? await resolve(grant.fileWriteBoundary) : undefined;
  for (const path of grant.fileWriteRoots ?? []) {
    const root = await resolve(path);
    if (boundary && !fs.contains(boundary, root)) continue;
    if (fs.contains(root, target)) return;
  }
  for (const path of grant.fileWriteFiles ?? []) {
    const file = await resolve(path);
    const directory = await resolve(win32.isAbsolute(path) && !isAbsolute(path) ? win32.dirname(path) : dirname(path));
    if (fs.contains(directory, file) && file.targetKey === target.targetKey) return;
  }
  throw Error(`${grant.name}。只能写明确授权的文件范围`);
}

/** One canonical DSH mutation seam for every host-owned grant. */
export function installAgentFileGuard(ctx: import('@deepseek-ai/cordis').Context, core: GrantStore) {
  return ctx.effect(function* (): Generator<() => unknown, void, void> {
    let active = true;
    const parent = (id: string) => ctx.agents?.list().find(agent => agent.id === id)?.session.header?.parentSession;
    const check = async (target: import('@deepseek-ai/dsh-fs').FsTarget, actor: object | undefined) => {
      const exec = actor as import('@deepseek-ai/dsh-tools').ToolExecution | undefined;
      if (!exec?.agent) return;
      const grants = await sessionAgentGrants(core, exec.agent.id,
        id => id === exec.agent!.id ? exec.agent!.session.header?.parentSession : parent(id));
      for (const grant of grants) {
        if (!grant.fileWriteRoots && !grant.fileWriteFiles) continue;
        if (!active) throw new Error('Agent 文件授权正在关闭');
        await assertAgentFileWrite(ctx.fs, grant, target);
      }
    };
    yield ctx.on('fs/write-intent', async (target, actor, next) => { await check(target, actor); return next(); }, { prepend: true });
    yield ctx.on('fs/edit-intent', async (target, actor, next) => { await check(target, actor); return next(); }, { prepend: true });
    guardedStores.set(core, (guardedStores.get(core) ?? 0) + 1);
    yield async () => {
      active = false;
      const count = (guardedStores.get(core) ?? 1) - 1;
      if (count) guardedStores.set(core, count); else guardedStores.delete(core);
      await Promise.allSettled((ctx.agents?.list() ?? []).map(async agent => {
        if ((await sessionAgentGrants(core, agent.id, parent)).some(grant => grant.fileWriteRoots || grant.fileWriteFiles)) await agent.whenIdle();
      }));
    };
  });
}
