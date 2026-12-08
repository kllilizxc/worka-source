import type { CoreStore } from '../core/store';
import type { ExecutionRef, RecordWriteOptions } from '../core/types';

export const inferenceExecutionId = (requestId: string) => 'inference:' + requestId;

export type ExecutionReceiptStore = Pick<CoreStore, 'getExecutionMeta' | 'getExecutionReceipt' | 'saveExecution'>;
export type ExecutionAdmissionResult =
  | { admitted: true; status: ExecutionRef['status'] }
  | { admitted: false; status: ExecutionRef['status'] };

/**
 * Call inside the owner's serial admission lane. The store is the authority for
 * identity, including receipt-only rows whose payload/metadata was retained away.
 * Always validate through saveExecution; matching a status is not authorization.
 */
export async function admitExecution(
  store: ExecutionReceiptStore,
  execution: ExecutionRef,
  options: RecordWriteOptions = {},
  beforeCreate?: () => void,
): Promise<ExecutionAdmissionResult> {
  const receipt = await store.getExecutionReceipt(execution.id);
  const previous = receipt?.status ?? (await store.getExecutionMeta(execution.id))?.value.status;
  if (!previous) beforeCreate?.();
  try {
    const row = await store.saveExecution(execution, { ...options, expectedRevision: null });
    return { admitted: previous === undefined, status: row.value.status };
  } catch (error) {
    if (receipt && errorCode(error) === 'execution-replay-denied') return { admitted: false, status: receipt.status };
    throw error;
  }
}

export function errorCode(error: unknown): unknown {
  return error && typeof error === 'object' && 'code' in error ? error.code : undefined;
}

/** Missing evidence is never evidence that an effect did not run. */
export type StartEvidence = 'not-started' | 'possibly-started' | 'unavailable';
export type RecoveryDecision<Result> =
  | { kind: 'confirmed'; result: Result }
  | { kind: 'not-started' }
  | { kind: 'uncertain' };

export function recoverReceipt<Result>(evidence: StartEvidence, verified?: Result): RecoveryDecision<Result> {
  if (verified !== undefined) return { kind: 'confirmed', result: verified };
  return evidence === 'not-started' ? { kind: 'not-started' } : { kind: 'uncertain' };
}
