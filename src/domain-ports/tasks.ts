import type {SessionTaskProgress, SessionTaskUnblock} from '../session-notification-policy';
import type { SessionRef } from '../core/types';
import { SingleProvider } from '../lifecycle/registrations';

export type TaskSessionScope = ReadonlyMap<string, Pick<SessionRef, 'id' | 'desktopId' | 'scope'>>;

/** Host task protocol; the extension owns reference and result schemas. */
export interface TaskProvider {
  progress?(noteId: string): Promise<readonly SessionTaskProgress[]>;
  unblocks?(noteId: string, sessions?: TaskSessionScope): Promise<readonly SessionTaskUnblock[]>;
}
export class TaskPort {
  private readonly listeners = new Set<() => void>();
  subscribe(listener: () => void) { this.listeners.add(listener); return () => {this.listeners.delete(listener);}; }
  private readonly provider = new SingleProvider<TaskProvider>('tasks');
  async progress(noteId: string): Promise<readonly SessionTaskProgress[]> { return await this.provider.optional(provider => provider.progress?.(noteId) ?? Promise.resolve([])) ?? []; }
  async unblocks(noteId: string, sessions?: TaskSessionScope): Promise<readonly SessionTaskUnblock[]> { return await this.provider.optional(provider => provider.unblocks?.(noteId, sessions) ?? Promise.resolve([])) ?? []; }
  get available() { return this.provider.available; }
  register(provider: TaskProvider) {
    const dispose = this.provider.register(provider);
    for (const listener of this.listeners) listener();
    return dispose;
  }
}
