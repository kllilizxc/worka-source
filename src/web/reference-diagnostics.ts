import type { DOM_SNAPSHOT_ERRORS } from '../dom-snapshot-contract';

/** Local, bounded lifecycle facts. Never include text, pixels, URLs or error messages. */
export type ReferenceDiagnostic = {
  stage: 'selection' | 'capture' | 'draft-save' | 'upload' | 'reference-add' | 'submission';
  status: 'started' | 'completed' | 'failed' | 'unknown' | 'accepted';
  referenceId: string;
  sessionId?: string;
  requestId?: string;
  hasScreenshot?: boolean;
  hasText?: boolean;
  surfaceCount?: number;
  imageBytes?: number;
  probeSucceeded?: boolean;
  captureFailure?: keyof typeof DOM_SNAPSHOT_ERRORS | 'unsupported';
  draftStatus?: 'draft' | 'pending' | 'review' | 'review-sending';
  attachmentImageCount?: number;
};
type Entry = ReferenceDiagnostic & { time: number };
type StoragePort = Pick<Storage, 'getItem' | 'setItem'>;
export const REFERENCE_DIAGNOSTICS_KEY = 'worka.reference-diagnostics.v1';
const LIMIT = 200;
const MAX_AGE_MS = 24 * 60 * 60 * 1000;

export function readReferenceDiagnostics(storage: StoragePort = window.localStorage, now = Date.now()): Entry[] {
  try {
    const entries = JSON.parse(storage.getItem(REFERENCE_DIAGNOSTICS_KEY) ?? '[]');
    return Array.isArray(entries) ? entries.filter(entry => entry.time > now - MAX_AGE_MS).slice(-LIMIT) : [];
  } catch { return []; }
}

export function recordReferenceDiagnostic(event: ReferenceDiagnostic, storage?: StoragePort): void {
  try {
    // Explicit projection also protects against a caller accidentally spreading a draft.
    const fact: ReferenceDiagnostic = { stage: event.stage, status: event.status, referenceId: event.referenceId,
      sessionId: event.sessionId, requestId: event.requestId, hasScreenshot: event.hasScreenshot,
      hasText: event.hasText, surfaceCount: event.surfaceCount, imageBytes: event.imageBytes,
      probeSucceeded: event.probeSucceeded, captureFailure: event.captureFailure,
      draftStatus: event.draftStatus, attachmentImageCount: event.attachmentImageCount };
    const target = storage ?? window.localStorage;
    const entries = readReferenceDiagnostics(target);
    const { time: _time, ...last } = entries.at(-1) ?? {};
    // Typing saves need no repeated facts when the captured evidence is unchanged.
    if (JSON.stringify(last) === JSON.stringify(fact)) return;
    target.setItem(REFERENCE_DIAGNOSTICS_KEY, JSON.stringify([...entries, { ...fact, time: Date.now() }].slice(-LIMIT)));
  } catch { /* Diagnostics must never prevent saving or sending a reference. */ }
}
