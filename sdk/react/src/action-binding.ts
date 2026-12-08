import { CommandOutcomeError, isCommandOutcomeError, waitForCommand, type Runtime } from '@dsh-workbench/runtime/view';

/** Internal ownership metadata on the existing typed note action functions. */
export const noteActionBinding = Symbol('worka.note-action-binding');
export type NoteActionBinding = { runtime: Runtime; name: string };

/** Read the durable command outcome; this function never submits business work. */
export async function readActionReceipt(runtime: Runtime, executionId: string, signal?: AbortSignal): Promise<any> {
  const snapshot = await runtime.resources.revalidate<{status:string; result?:any; error?:string; detailExpired?:boolean}>({name:'command',input:{executionId}});
  if (snapshot.error || snapshot.stale || !snapshot.data) throw new Error(snapshot.error || 'The command receipt is not current');
  const state = snapshot.data;
  if (state.status === 'completed') {
    if (state.detailExpired) throw new CommandOutcomeError('Command completed, but its result is unavailable; do not resubmit automatically',executionId,state.status,true);
    return state.result;
  }
  if (state.status === 'failed' || state.status === 'cancelled' || state.status === 'ambiguous') throw new CommandOutcomeError(state.error || state.status,executionId,state.status,state.detailExpired === true);
  return waitForCommand(runtime.resources,{executionId,status:state.status},{signal});
}

/** Only a host pre-execution rejection or cancellation permits a new attempt. */
export const actionNotExecuted = (cause: unknown) => isCommandOutcomeError(cause) && (cause.status === 'failed' || cause.status === 'cancelled');

/** Preserve typed execution facts across iframe/realm Error identities. */
export const actionError = (cause: unknown): Error => cause instanceof Error ? cause : isCommandOutcomeError(cause)
  ? Object.assign(new Error(cause.message), { code: cause.code, executionId: cause.executionId, status: cause.status, detailExpired: cause.detailExpired })
  : new Error(String(cause));
