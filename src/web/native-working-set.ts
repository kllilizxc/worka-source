import { isProtectedWorkingSetKind, validWorkingSetMetadata,
  type NativeWorkingSetBridge, type NativeWorkingSetRequest, type WorkingSetBackend,
  type WorkingSetEntry, type WorkingSetMetadata, type WorkingSetMutation } from '../working-set-contract';

export interface NativeWorkingSetOptions { bridge?: NativeWorkingSetBridge; timeoutMs?: number }

/** The bridge's existence selects the native driver. Failure must not silently
 * switch to another database and claim that a draft is durably saved there. */
export function nativeWorkingSetBackend(options: NativeWorkingSetOptions = {}): WorkingSetBackend | undefined {
  const bridge = options.bridge ?? (typeof window === 'undefined' ? undefined
    : (window as unknown as { webkit?: { messageHandlers?: { workaStorage?: NativeWorkingSetBridge } } }).webkit?.messageHandlers?.workaStorage);
  if (!bridge) return;
  const timeoutMs = options.timeoutMs ?? 8_000;
  const request = async (body: NativeWorkingSetRequest): Promise<unknown> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        Promise.resolve().then(() => bridge.postMessage(body)),
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('Local storage request timed out')), timeoutMs); }),
      ]);
    } finally { clearTimeout(timer); }
  };
  const read = async (id: string, protectedRecord: boolean): Promise<WorkingSetEntry | undefined> => {
      const result = await request({ version: 1, method: 'workingSet.read', id, protected: protectedRecord });
      if (!result || typeof result !== 'object' || !('entry' in result)) throw new Error('Invalid local storage reply');
      if (result.entry === null) return;
      const entry = result.entry as WorkingSetEntry;
      if (!validWorkingSetMetadata(entry) || entry.format !== 1 || typeof entry.json !== 'string' || !Number.isFinite(entry.savedAt)
        || entry.id !== id || isProtectedWorkingSetKind(entry.kind) !== protectedRecord) throw new Error('Invalid local storage entry');
      return entry;
  };
  const snapshot = async () => {
    const value = await request({ version: 1, method: 'workingSet.snapshot' });
    if (!value || typeof value !== 'object' || !('revision' in value) || typeof value.revision !== 'string'
      || !('metadata' in value) || !Array.isArray(value.metadata)
      || !value.metadata.every(entry => validWorkingSetMetadata(entry) && !isProtectedWorkingSetKind(entry.kind))) throw new Error('Invalid local storage snapshot');
    return { revision: value.revision, metadata: value.metadata as WorkingSetMetadata[] };
  };
  const commit = async (revision: string, mutation: WorkingSetMutation) => {
    const result = await request({ version: 1, method: 'workingSet.commit', revision, ...mutation });
    if (!result || typeof result !== 'object' || !('committed' in result) || typeof result.committed !== 'boolean') throw new Error('Invalid local storage commit');
    return result.committed;
  };
  return {
    read,
    async mutate(build: (metadata: readonly WorkingSetMetadata[]) => WorkingSetMutation) {
      for (let attempt = 0; attempt < 4; attempt++) {
        const current = await snapshot();
        if (await commit(current.revision, build(current.metadata))) return;
      }
      throw new Error('Local storage changed during save');
    },
    async updateProtected(id, build) {
      for (let attempt = 0; attempt < 4; attempt++) {
        // Snapshot must precede the read. Any writer between snapshot/read or
        // read/commit changes the revision, so a conflict rereads and recomputes
        // the entire transform, rather than resending stale merged JSON.
        const current = await snapshot();
        const previous = await read(id, true);
        const next = build(previous);
        if (next && (next.id !== id || !isProtectedWorkingSetKind(next.kind))) throw new Error('Invalid protected storage update');
        if (await commit(current.revision, { put: next ? [next] : [], delete: [], touch: [] })) return next ?? previous;
      }
      throw new Error('Local storage changed during save');
    },
  };
}
