import { readFile, access } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { writeFileAtomic } from '../atomic-file';
import { markUpdateBusinessReleased, readUpdateCommit, UpdateRound } from './app-round';

/** The existing desktop shell removes this journal only after startup.verify succeeds. */
export class DesktopUpdateStartup {
  private readonly abort = new AbortController();
  private verified = false;
  private readonly release = Promise.withResolvers<void>();
  constructor(readonly journal: string, readonly roundId: string, readonly kind: 'candidate' | 'recovery' = 'candidate', readonly requireCommit = false) {}
  static async pending(packageRoot: string): Promise<DesktopUpdateStartup | undefined> {
    if (process.env.WORKA_DESKTOP !== '1' || !process.env.DSH_HOME) return;
    const journal = resolve(process.env.DSH_HOME, '../worka-maintenance.json');
    let state: { kind?: string; started?: boolean; failed?: boolean; commitFormat?: number; roundId: string; plan?: { version?: string } };
    try { state = JSON.parse(await readFile(journal, 'utf8')); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
    const manifest = JSON.parse(await readFile(resolve(packageRoot, 'package.json'), 'utf8'));
    // Neither a candidate nor a restored host may start background work while
    // its journal can still cause the saved data to be restored again.
    const recovery = state.kind === 'app' && state.failed === true;
    if (recovery || state.started && state.plan?.version === manifest.version) {
      // Recovery must wait for this host too, even if its parent crashes during boot.
      await writeFileAtomic(resolve(process.env.DSH_HOME, 'workbench/updates/runtime.json'), JSON.stringify({ pid: process.pid }));
      return new DesktopUpdateStartup(journal, state.roundId, recovery ? 'recovery' : 'candidate', state.commitFormat === 1 && !recovery);
    }
  }
  confirm(roundId: string) {
    if (roundId !== this.roundId) throw new Error('启动核验不属于当前更新');
    this.verified = true;
  }
  async committed() {
    for (;;) {
      this.abort.signal.throwIfAborted();
      try { await access(this.journal); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        if (!this.verified) throw new Error('更新尚未核验，不能启动业务');
        if (this.requireCommit && !await readUpdateCommit(dirname(this.journal), this.roundId)) throw new Error('更新尚未提交，不能启动业务');
        return;
      }
      await delay(100, undefined, { signal: this.abort.signal });
    }
  }
  async released(diagnostics = false) {
    try {
      if (this.kind === 'candidate' && this.requireCommit) {
        const at = await markUpdateBusinessReleased(dirname(this.journal), this.roundId);
        await new UpdateRound(dirname(this.journal), this.roundId).mark('business-released', { diagnostics }, at);
      }
    } catch {
      // Business admission has already happened after a durable commit. A full
      // diagnostic disk may postpone cleanup, but cannot undo admission or hang IPC.
    } finally { this.release.resolve(); }
  }
  async waitReleased(roundId: string) {
    if (roundId !== this.roundId) throw new Error('业务恢复不属于当前更新');
    await this.release.promise;
    return { released: true };
  }
  close() { this.abort.abort(); }
}
