import { FrontendDraftRecovery, type DraftCheckpoint, type ForeignDraftCheckpoint } from './frontend-draft-recovery';
import { getWorkingSetStore, type WorkingSetIdentity, type WorkingSetKey, type WorkingSetStore } from './working-set';

export interface FrontendDraftScope {
  identity: WorkingSetIdentity;
  desktopId: string;
  noteId: string;
  area?: 'content' | 'management';
}
type Recovery = DraftCheckpoint | ForeignDraftCheckpoint | null;

/** Same checkpoint validator, version rules and sequence fences as live frame
 * recovery. Only its storage boundary changes: acknowledgement means the shared
 * protected store committed, not that a tab happened to accept the value. All
 * editors in one note share the existing key/byte budget and write queue. */
export class PersistentFrontendDrafts {
  constructor(private readonly store: WorkingSetStore = getWorkingSetStore()) {}

  private address(scope: FrontendDraftScope, key: string) {
    if (!scope.desktopId || !scope.noteId || !key) throw new Error('草稿恢复需要稳定的桌面和编辑身份');
    const address: WorkingSetKey = { desktopId: scope.desktopId, kind: 'draft', schema: 1,
      objectId: scope.noteId, query: scope.area === 'management' ? 'note.management-checkpoint' : 'note.frontend-checkpoint' };
    return address;
  }

  private async transact<T>(scope: FrontendDraftScope, key: string, active: () => boolean,
    operation: (recovery: FrontendDraftRecovery) => T): Promise<T> {
    const address = this.address(scope, key);
    const assertActive = () => { if (!active()) throw new Error('这份草稿所属的连接已关闭，请重新打开'); };
    assertActive();
    const result = await this.store.updateProtected<string, T>(scope.identity, address, previous => {
      assertActive();
      if (previous !== undefined && typeof previous !== 'string') throw new Error('无效草稿恢复记录');
      let raw = previous;
      // The storage transaction rereads and revalidates on every CAS retry.
      // Two pages editing different keys cannot replace each other's drafts.
      const recovery = new FrontendDraftRecovery(() => ({ getItem: () => raw ?? null,
        setItem: (_key, value) => { raw = value; } }), { evict: false });
      const result = operation(recovery);
      assertActive();
      return { ...(raw !== previous ? { value: raw } : {}), result };
    });
    assertActive();
    return result;
  }

  recover(scope: FrontendDraftScope, version: string, key: string, active: () => boolean): Promise<Recovery> {
    return this.transact(scope, key, active, recovery => recovery.recover(scope.noteId, version, key));
  }
  save(scope: FrontendDraftScope, version: string, generation: string, key: string, sequence: number,
    checkpoint: unknown, active: () => boolean) {
    return this.transact(scope, key, active, recovery => recovery.save(scope.noteId, version, generation, key, sequence, checkpoint));
  }
  clear(scope: FrontendDraftScope, version: string, generation: string, key: string, sequence: number, active: () => boolean) {
    return this.transact(scope, key, active, recovery => recovery.clear(scope.noteId, version, generation, key, sequence));
  }
  // Cleared records keep their small sequence/version fences across reloads.
  // No teardown write can race the final acknowledged checkpoint or clear.
}

let shared: PersistentFrontendDrafts | undefined;
export const persistentFrontendDrafts = () => shared ??= new PersistentFrontendDrafts();
