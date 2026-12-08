import { agentToolDenial } from '../agent-runtime';
import type { Caller } from './contracts';
import type { DispatchServices } from '../dispatch/types';
import { isRepeatableRpcRead, validateRpcCall } from '../rpc-methods';
import { dispatchRoutes } from '../dispatch';
import { ordinaryInitializationSession } from '../note-provider-connection';
import { RpcError } from '../runtime/rpc';
import { observeUserCall } from '../observations';
import { DryRunBlockedError, READ_METHOD } from '../runtime/action-process';
import { beginDesktopResolution, callerDesktop, requireSameDesktop } from '../note-control';
import { HttpError } from '../http/status-error';
import { withRequestCaller } from '../core/request-origin';
import { resolveRequestCause } from '../dispatch/object-call';
/** Caller authorization and transport orchestration. Domain handlers receive explicit ports. */
export class WorkbenchDispatch {
  constructor(private readonly host: DispatchServices) {}
  async dispatchCommitted(method: string, input: Record<string, unknown>, signal?: AbortSignal, caller: Caller = { kind: 'user' }) {
    const {data, reactive} = await this.host.core.dependencies.capture(false, () => this.dispatch(method, input, caller, signal));
    return {data, committedVersions: await this.host.resources.synchronize(reactive)};
  }
  private async invokeExtension(extension: string, method: string, input: Record<string, unknown>, caller: Caller, signal?: AbortSignal): Promise<unknown> {
    // Provider calls can carry their target inside extension.invoke's input.
    // Enforce the caller's desktop before delegating to the provider.
    if ((caller.kind === 'agent' || caller.kind === 'action' && caller.noteId) && typeof input.noteId === 'string') {
      const note = (await this.host.core.getNote(input.noteId))?.value;
      if (note) await requireSameDesktop(this.host.core, caller, note.desktopId);
    }
    // Replay copies still read external systems but never write to them.
    if (this.host.replay && !READ_METHOD.test(method)) return Promise.reject(new DryRunBlockedError(`${extension}.${method}`));
    if (caller.kind === 'agent' && caller.sessionId) {
      const session = (await this.host.core.getSession(caller.sessionId))?.value;
      const binding = session?.setupConnection;
      if (session && binding) {
        if (binding.provider !== extension || caller.noteId || caller.skillCause || !ordinaryInitializationSession(session, undefined, binding.desktopId)
          || session.continuedToSessionId || session.continuationPending)
          throw new HttpError(403, '共享设置只允许当前桌面对话使用已绑定的 provider');
        caller = {...caller, providerConnection: binding};
      }
    }
    return this.host.extensions.invoke(extension, method, input, caller, signal);
  }
  async dispatch(method: string, input: Record<string, unknown>, caller: Caller = { kind: 'user' }, signal?: AbortSignal): Promise<unknown> {
    if (this.host.replay && !caller.replay) caller = {...caller, replay:true};
    if (caller.kind === 'agent' && !caller.sessionId) throw new HttpError(403, 'Agent 调用缺少可信会话身份');
    if (caller.kind === 'agent' && caller.sessionId) {
      const grantDenial = await agentToolDenial(this.host.core, caller.sessionId, 'workbench', { method, input });
      if (grantDenial) throw new HttpError(403, grantDenial);
    }
    if (caller.sessionId) {
      const session = (await this.host.core.getSession(caller.sessionId))?.value;
      caller = { ...caller, noteId: caller.noteId ?? session?.noteId };
    }
    beginDesktopResolution(this.host.core, caller);
    if (caller.kind === 'agent' || caller.kind === 'action' && caller.noteId) {
      const connectionTargetId = method.startsWith('connection.')
        ? (typeof input.id === 'string' && input.id ? input.id : typeof input.connectionId === 'string' && input.connectionId ? input.connectionId : undefined)
        : undefined;
      if (connectionTargetId) {
        const relation = await this.host.skillConnections.get(connectionTargetId);
        await requireSameDesktop(this.host.core, caller, relation.desktopId);
      }
      if (typeof input.noteId === 'string' && input.noteId.startsWith('connection:')) {
        const relation = await this.host.skillConnections.get(decodeURIComponent(input.noteId.slice('connection:'.length)));
        await requireSameDesktop(this.host.core, caller, relation.desktopId);
      }
      if (!method.startsWith('schedule.') && typeof input.desktopId === 'string') await requireSameDesktop(this.host.core, caller, input.desktopId);
      if (!method.startsWith('schedule.') && typeof input.noteId === 'string' && !input.noteId.startsWith('connection:')) {
        const note = (await this.host.core.getNote(input.noteId))?.value;
        if (note) await requireSameDesktop(this.host.core, caller, note.desktopId);
      }
      if (!method.startsWith('schedule.') && typeof input.sessionId === 'string') {
        const target = (await this.host.core.getSession(input.sessionId))?.value;
        if (target) await requireSameDesktop(this.host.core, caller, await callerDesktop(this.host.core, {kind:'agent',sessionId:target.id}));
      }
      if (typeof input.runId === 'string') {
        const run = (await this.host.core.getExecutionMeta(input.runId))?.value;
        if (run) {
          const desktops: string[] = [];
          if (run.noteId) {
            const note = (await this.host.core.getNote(run.noteId))?.value;
            if (note?.desktopId) desktops.push(note.desktopId);
          }
          if (run.sessionId) {
            const desktop = await callerDesktop(this.host.core, {kind:'agent',sessionId:run.sessionId});
            if (desktop) desktops.push(desktop);
          }
          if (run.connectionId) {
            const relation = await this.host.skillConnections.get(run.connectionId).catch(() => undefined);
            if (relation?.desktopId) desktops.push(relation.desktopId);
          }
          // No trusted desktop is not proof that the run belongs to this session.
          if (!desktops.length) {
            const detail = (await this.host.core.getExecution(input.runId))?.value;
            const details = detail?.input;
            const creator = details && typeof details === 'object' && !Array.isArray(details) ? (details as Record<string,unknown>).creatorSessionId : undefined;
            if (!caller.sessionId || creator !== caller.sessionId) throw new HttpError(403, '对象不属于当前桌面');
          }
          for (const desktop of desktops) await requireSameDesktop(this.host.core, caller, desktop);
        }
      }
    }
    const resolved = caller.kind === 'agent' && caller.sessionId && method !== 'session.send' && !READ_METHOD.test(method)
      ? await resolveRequestCause(this.host.core, caller) : undefined;
    if (resolved?.skillCause && !caller.skillCause) caller = { ...caller, skillCause: resolved.skillCause };
    // Sending a conversation starts asynchronous model work; its eventual
    // writes are not direct UI edits merely because the user initiated it.
    return withRequestCaller(caller.kind === 'user' && method !== 'session.send' ? 'user' : undefined,
      () => this.invoke(method, input, caller, signal), resolved?.handoff);
  }
  private async invoke(method: string, input: Record<string, unknown>, caller: Caller, signal?: AbortSignal): Promise<unknown> {
    if (method === 'extension.invoke') { const parsed = validateRpcCall('extension.invoke', input, caller.kind); return this.invokeExtension(parsed.extension, parsed.method, parsed.input ?? {}, caller, signal); }
    if (this.host.extensions.has(method.split('.')[0]!)) return this.invokeExtension(method.split('.')[0]!, method.slice(method.indexOf('.') + 1), input, caller, signal);
    const handler = dispatchRoutes[method];
    if (!handler) throw new RpcError('未知工作台方法，请刷新页面或查看可用方法', 'unknown-method', { method });
    const result = await handler({ service: this.host, input, caller, signal });
    // What the user did by hand on the canvas is an observation daydream reads.
    if (caller.kind === 'user' && !caller.dryRun) await observeUserCall(this.host.core, method, input, result).catch(error => this.host.native.logger.warn(`记录画布动作失败：${String(error)}`));
    return result;
  }
}
