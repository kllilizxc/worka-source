import type { JsonObject, StoreHost, StoreMutateOptions, StoreRef, StoreSnapshot } from './types';

/** True when a store update lost an optimistic-concurrency race and may be retried. */
export function isRevisionConflict(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  if ((error as { code?: unknown }).code === 'revision-conflict') return true;
  const message = error instanceof Error ? error.message : String(error);
  return /revision conflict/i.test(message);
}

/**
 * Read-modify-write over the optimistic store: re-reads and re-runs `fn`
 * when the base revision changed mid-flight. Errors thrown by `fn` itself
 * propagate immediately and are never retried.
 */
export async function mutateWithRetry<T extends JsonObject = JsonObject>(
  store: Pick<StoreHost, 'read' | 'update'>,
  ref: StoreRef,
  fn: (current: T) => Partial<T> | Promise<Partial<T>>,
  options?: StoreMutateOptions,
): Promise<StoreSnapshot<T>> {
  const { maxAttempts = 8, ...storeOptions } = options ?? {};
  for (let attempt = 1; ; attempt++) {
    const current = await store.read<T>(ref, storeOptions);
    const patch = await fn(structuredClone(current.value)); // host reads are frozen; fn may edit its copy
    try {
      return await store.update<T>(ref, { baseRevision: current.revision, patch }, storeOptions);
    } catch (error) {
      if (attempt >= maxAttempts || !isRevisionConflict(error)) throw error;
    }
  }
}
