export type ModelSetupOperation = 'loading' | 'installing' | 'saving' | 'removing';
export type ModelSetupPhase = 'loading' | 'downloading' | 'preparing' | 'saving' | 'removing';

/** A byte counter reaching 100 is not an installation or catalog-ready signal. */
export function modelSetupPhase(operation: ModelSetupOperation, percent?: number): ModelSetupPhase {
  if (operation !== 'installing') return operation;
  return typeof percent === 'number' && Number.isFinite(percent) && percent < 100 ? 'downloading' : 'preparing';
}

export function modelDownloadPercent(percent?: number): number | undefined {
  return typeof percent === 'number' && Number.isFinite(percent) ? Math.max(0, Math.min(100, Math.floor(percent))) : undefined;
}

/** Only bound read operations. Never time out an install/save and invite a duplicate write.
 * Callers apply the returned snapshot, not the underlying promise, so a late response
 * cannot overwrite a later successful retry after this promise has timed out.
 */
export async function readModelSetup<T>(read: Promise<T>, timeoutMessage: string, timeoutMs = 30_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      read,
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(timeoutMessage)), timeoutMs); }),
    ]);
  } finally { clearTimeout(timer); }
}
