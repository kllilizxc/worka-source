import type { ExecutionRef } from '../core/types';

export interface ExecutionObservation {
  requestActivity(sessionId: string, requestId: string, afterSeq?: number): 'queued' | 'running' | undefined;
  needsInput(sessionId: string): boolean;
}

export type ExecutionStatus = Exclude<ExecutionRef['status'], 'accepted' | 'started' | 'ambiguous'>;

/** One read-only interpretation of receipts and exact native activity, shared by every consumer. */
export function executionStatus(
  run: Pick<ExecutionRef, 'id' | 'kind' | 'status' | 'sessionId' | 'nativeRecoveryAfterSeq' | 'activeContinuationId'>,
  observation?: ExecutionObservation,
): ExecutionStatus {
  if (run.kind === 'agent' && run.sessionId
    && ['accepted', 'started', 'queued', 'running', 'cancel-requested', 'needs-input'].includes(run.status)) {
    const targetId = typeof run.activeContinuationId === 'string' && run.activeContinuationId
      ? run.activeContinuationId
      : run.id;
    const activity = observation?.requestActivity(run.sessionId, targetId, targetId === run.id ? run.nativeRecoveryAfterSeq : undefined);
    if (!activity) return run.status === 'needs-input' ? 'needs-input' : 'unknown';
    if (run.status === 'cancel-requested') return 'cancel-requested';
    if (activity === 'queued') return 'queued';
    return observation?.needsInput(run.sessionId) ? 'needs-input' : 'running';
  }
  if (run.status === 'accepted' || run.status === 'started') return 'running';
  return run.status === 'ambiguous' ? 'unknown' : run.status;
}
