/** Current native activity only; a finished turn is not a completed business task. */
export function sessionCurrentStatus(input: {
  pendingInteraction: boolean;
  /** False means a native question projection read failed and has not recovered yet. */
  questionReady?: boolean;
  running: boolean;
  queued?: boolean;
  lastTurnStatus?: string;
}): 'needs-input' | 'running' | 'queued' | 'failed' | 'idle' | 'unknown' {
  if (input.pendingInteraction) return 'needs-input';
  if (input.running) return 'running';
  if (input.queued) return 'queued';
  if (input.questionReady === false) return 'unknown';
  if (input.lastTurnStatus === 'failed') return 'failed';
  return 'idle';
}
