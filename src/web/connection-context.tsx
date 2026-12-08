import { createContext, useContext } from 'react';
import { defaultWorkbenchClient, type WorkbenchClient } from './api';

/** A backend boundary owns every UI request, including deferred callbacks. */
export const WorkbenchConnectionContext = createContext<WorkbenchClient>(defaultWorkbenchClient);
export const useWorkbenchClient = () => useContext(WorkbenchConnectionContext);
export const useWorkbenchRpc = () => useWorkbenchClient().rpc;

/** Draft checkpoints freeze each native composer until the old frontend is
 * removed, or resume it if another save/navigation guard blocks the switch. */
export class ConnectionExitCoordinator {
  private generation = 0;
  private entries = new Set<{ checkpoint(): Promise<void>; resume(): void }>();
  register(entry: { checkpoint(): Promise<void>; resume(): void }) { this.entries.add(entry); return () => { this.entries.delete(entry); }; }
  async checkpoint() {
    const generation = ++this.generation;
    try { await Promise.all([...this.entries].map(entry => entry.checkpoint())); }
    catch (error) { if (this.generation === generation) this.resume(); throw error; }
  }
  resume() { this.generation++; for (const entry of this.entries) entry.resume(); }
}
export const ConnectionExitContext = createContext<ConnectionExitCoordinator | undefined>(undefined);
