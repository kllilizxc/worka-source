import type { CoreStore } from './core/store';
import type { RecordStorageCheck } from './core/record-storage';
import type { InvocationRequest, NoteInvocation, NoteTriggerRuntime } from './runtime/triggers';
import type { SkillConnectionCalls } from './skill-connection-calls';

export type NoteActionTaskRef = import('@dsh-workbench/runtime/internal').ManagedTaskRef;
export interface NoteActionDispatcher {
  enqueue(request: InvocationRequest, checks: readonly RecordStorageCheck[]): Promise<NoteActionTaskRef>;
}

/** Enqueue only. Completion belongs to the target, never to the source's held action lane. */
export function createNoteActionDispatcher(core: CoreStore, runtime: Pick<NoteTriggerRuntime, 'stageInvocation'>): NoteActionDispatcher {
  return { enqueue: async (request, checks) => {
    const staged = await runtime.stageInvocation(request);
    await core.commitRecords(staged.writes, { checks: [...staged.checks, ...checks] });
    return { id: staged.id, status: 'queued' };
  } };
}

/** Recheck desktop, source version and target capability before executing a queued call. */
export async function admitNoteAction(core: CoreStore, calls: Pick<SkillConnectionCalls, 'authorizeNoteAction'>, task: Readonly<NoteInvocation>): Promise<boolean> {
  const authority = task.authority;
  if (!authority) return true;
  const source = await core.getNote(authority.sourceNoteId);
  const target = await core.getNote(task.noteId);
  if (!source || source.value.codeVersion !== authority.sourceCodeVersion
    || !source.value.desktopId || source.value.desktopId !== target?.value.desktopId
    || target.value.codeVersion !== task.codeVersion) return false;
  try {
    const allowed = await calls.authorizeNoteAction(task.noteId, task.target.name);
    return allowed.codeVersion === task.codeVersion && (allowed.capability.executionKind ?? 'action') === task.target.kind;
  } catch { return false; }
}
