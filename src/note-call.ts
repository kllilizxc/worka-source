import { capabilityValidator } from './runtime/capability-validation';
import { invocationOrigin, type InvocationCause } from './runtime/triggers';
import type { NoteActionDispatcher, NoteActionTaskRef } from './note-action-dispatch';
import { createHash } from 'node:crypto';
import type { AccessContext, JsonValue } from './runtime/types';
import type { CoreStore } from './core/store';
import type { NoteCallRequest, NoteQueryRequest } from '../sdk/runtime/src/note-call';
import type { SkillConnectionCalls } from './skill-connection-calls';
import { userOrigin } from './external-actions';
import { agentToolDenial } from './agent-runtime';

export interface NoteCallHost {
  query<T = JsonValue>(request: NoteQueryRequest, options: { access: AccessContext; signal?: AbortSignal }): Promise<T>;
  call(request: NoteCallRequest, options: { access: AccessContext; receiptScope?: string; cause?: InvocationCause }): Promise<NoteActionTaskRef>;
}
const text = (value: unknown, label: string) => {
  if (typeof value !== 'string' || !value.trim() || value.length > 512 || value.includes('\0')) throw new Error(`Invalid cross-note ${label}`);
  return value;
};
/** Cross-note calls are scoped to the source desktop and pinned to active code. */
export function noteCallHost(core: CoreStore, calls: SkillConnectionCalls, dispatcher?: NoteActionDispatcher): NoteCallHost {
  const authorize = async (request: NoteQueryRequest, access: AccessContext, method: 'note.query' | 'action.invoke') => {
    if (!request || typeof request !== 'object') throw new Error('Cross-note target is required');
    const source = text(access?.noteId, 'source');
    text(request.noteId, 'noteId'); text(request.name, 'name');
    const note = await core.getNote(source);
    if (!note || !note.value.codeVersion || note.value.codeVersion !== access.version) throw new Error('Cross-note source is unavailable or its version changed');
    const target = await core.getNote(request.noteId);
    if (!target || !note.value.desktopId || target.value.desktopId !== note.value.desktopId) throw new Error('Cross-note target is not on the current desktop');
    if (access.caller.kind === 'agent') {
      const denial = await agentToolDenial(core, access.caller.sessionId, 'workbench', { method, input: { noteId: request.noteId } });
      if (denial) throw new Error(denial);
    }
    return { source, note, target };
  };
  return {
    query: async <T>(request: NoteQueryRequest, { access, signal }: { access: AccessContext; signal?: AbortSignal }) => {
      signal?.throwIfAborted();
      const { target } = await authorize(request, access, 'note.query');
      if (!target.value.codeVersion) throw new Error('Cross-note target is unavailable');
      return await calls.queryNote(request, target.value.codeVersion, { signal, caller:access.caller }) as T;
    },
    call: async (request: NoteCallRequest, { access, receiptScope, cause }: { access: AccessContext; receiptScope?: string; cause?: InvocationCause }) => {
      const { source, note, target } = await authorize(request, access, 'action.invoke');
      const requestId = text(request.requestId, 'requestId');
      const allowed = await calls.authorizeNoteAction(request.noteId, request.name);
      if (!target || !allowed.codeVersion || target.value.codeVersion !== allowed.codeVersion) throw new Error('Cross-note target version changed');
      if (allowed.capability.inputSchema && !capabilityValidator(allowed.capability.inputSchema)(request.input)) throw new Error('Cross-note action input does not match its contract');
      if (!dispatcher) throw new Error('Durable cross-note dispatch is unavailable');
      const kind = allowed.capability.executionKind;
      if (kind !== 'action' && kind !== 'mutation') throw new Error('Cross-note target is not a writable operation');
      const runtimeCaller = access.caller;
      const origin = !runtimeCaller.dryRun && !runtimeCaller.replay && await userOrigin(core, {
        kind: runtimeCaller.kind === 'user' || runtimeCaller.kind === 'iframe' ? 'user' : runtimeCaller.kind === 'agent' ? 'agent' : runtimeCaller.kind === 'schedule' ? 'schedule' : 'action',
        noteId: source, workOrigin:runtimeCaller.workOrigin, userOrigin: runtimeCaller.userOrigin, sessionId: runtimeCaller.sessionId, originRequestId: runtimeCaller.originRequestId ?? runtimeCaller.requestId,
        skillCause: runtimeCaller.skillCause, dryRun: runtimeCaller.dryRun, replay: runtimeCaller.replay,
      });
      // Identity stays source-scoped; authors cannot nominate a privileged session or authority.
      const operationId = `note:${createHash('sha256').update(JSON.stringify([source, receiptScope ?? null, requestId])).digest('hex')}`;
      const parentCause = cause ?? access.caller.invocationCause;
      return dispatcher.enqueue({ noteId: request.noteId, expectedCodeVersion: allowed.codeVersion,
        target: { kind, name: request.name }, input: request.input,
        requestId: operationId, timing: { afterMs: 0 },
        authority: { sourceNoteId: source, sourceCodeVersion: access.version },
        origin: invocationOrigin(runtimeCaller),
        ...(origin ? { userOrigin: true as const } : {}),
        ...(parentCause ? { cause: { workId: parentCause.workId, ...(parentCause.parentId ? { parentId: parentCause.parentId } : {}), depth: parentCause.depth + 1 } } : {}),
      }, [note, target].map(row => ({ table: row.table, key: row.key, expectedRevision: row.revision })));

    },
  };
}
