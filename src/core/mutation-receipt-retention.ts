/** Retry receipts are not business documents. Unknown identities/timestamps stay protected. */
export interface MutationReceiptRetention {
  maxAgeMs?: number;
  retiredVersionAgeMs?: number;
  batchSize?: number;
}
export const DEFAULT_MUTATION_RECEIPT_RETENTION = {
  maxAgeMs: 7 * 86400_000,
  retiredVersionAgeMs: 86400_000,
  batchSize: 256,
} as const;

export function expiredMutationReceipt(raw: unknown, now: number, currentVersion: string | undefined,
  protectedNoteIds: ReadonlySet<string>, options: MutationReceiptRetention = {}): boolean {
  if (!raw || typeof raw !== 'object') return false;
  const envelope = raw as Record<string, any>, value = envelope.value;
  if (envelope.__dshWorkbenchRecord !== 1 || !Number.isFinite(envelope.createdAt) || envelope.createdAt > now
    || !value || value.kind !== 'note-mutation-receipt' || typeof value.noteId !== 'string'
    || typeof value.codeVersion !== 'string' || typeof value.invocationId !== 'string'
    || protectedNoteIds.has(value.noteId)) return false;
  // A missing note is not evidence of retirement: imports/recovery may not be complete.
  if (currentVersion === undefined) return false;
  const policy = {...DEFAULT_MUTATION_RECEIPT_RETENTION, ...options};
  if (![policy.maxAgeMs, policy.retiredVersionAgeMs].every(n => Number.isFinite(n) && n > 0)) throw new TypeError('Invalid mutation receipt retention');
  return now - envelope.createdAt >= (value.codeVersion === currentVersion ? policy.maxAgeMs : policy.retiredVersionAgeMs);
}

/** Only a known terminal outcome releases retry protection. */
export function mutationReceiptExecutionProtected(status: unknown): boolean {
  return !['completed','failed','cancelled'].includes(String(status));
}
