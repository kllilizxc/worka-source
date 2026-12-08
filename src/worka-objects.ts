import type { CoreStore } from './core/store';
import type { SkillConnectionRegistry } from './skill-connection-model';
import type { SkillConnectionBindings } from './skill-connection-bindings';
import type { ConnectionState } from '../sdk/runtime/src/connection';
import type { AgentObject } from './object-agents';

export const memberNoteId = (connectionId: string) => `connection:${encodeURIComponent(connectionId)}`;
/** One public note shape; connection storage remains its sole writable source. */
export class WorkaObjects {
  constructor(private readonly core: CoreStore, private readonly connections: SkillConnectionRegistry,
    private readonly bindings: SkillConnectionBindings, private readonly lifecycle: (id: string, enabled: boolean) => Promise<unknown>) {}
  async resolve(object: AgentObject): Promise<AgentObject> {
    if (object.kind === 'connection') return object;
    if (!object.id.startsWith('connection:')) return object;
    const id = decodeURIComponent(object.id.slice('connection:'.length));
    if (memberNoteId(id) !== object.id) throw new Error('Invalid member note identity');
    await this.connections.get(id);
    return { kind: 'connection', id };
  }
  async get(object: AgentObject) {
    const source = await this.resolve(object);
    if (source.kind === 'connection') {
      const connection = await this.connections.get(source.id);
      const state = await this.bindings.readState(source.id);
      return { id: memberNoteId(source.id), kind: 'note' as const, revision: connection.revision,
        desktopId: connection.desktopId, name: connection.name, goal: connection.goal,
        members: connection.nodeIds, enabled: connection.enabled, archived: connection.archived,
        state: { bindings: state.bindings }, stateRevision: state.revision,
        // This identifies the existing capability/receipt boundary; it is not a copied entity.
        connectionId: source.id };
    }
    const row = await this.core.getNote(source.id);
    if (!row) throw new Error('找不到对象');
    return { id: row.key, kind: 'note' as const, revision: row.revision, desktopId: row.value.desktopId,
      name: row.value.name, goal: row.value.prompt ?? '', members: [] as string[],
      enabled: !row.value.archived && !row.value.followingPaused, archived: !!row.value.archived,
      state: { stateRef: row.value.stateRef } };
  }
  async update(object: AgentObject, expectedRevision: string, change: { name?: string; goal?: string; enabled?: boolean; state?: ConnectionState & { operationId: string } }) {
    const source = await this.resolve(object);
    if (change.state !== undefined) {
      if (source.kind !== 'connection') throw new Error('普通便笺请通过自己的状态能力更新');
      if (change.name !== undefined || change.goal !== undefined || change.enabled !== undefined) throw new Error('状态和对象设置需分别提交');
      const current = await this.connections.get(source.id);
      if (current.revision !== expectedRevision) throw new Error('对象版本已变化');
      await this.bindings.updateState({ ...change.state, connectionId: source.id }, { kind: 'user' });
      return this.get(source);
    }
    if (source.kind === 'connection') await this.connections.update(source.id, expectedRevision, change);
    else {
      const metadata = { ...(change.name !== undefined ? { name: change.name } : {}),
        ...(change.goal !== undefined ? { prompt: change.goal } : {}) };
      if (change.enabled === undefined) await this.core.updateNote(source.id, metadata, { expectedRevision });
      else {
        if (change.enabled) await this.core.resumeFollowing(source.id, { expectedRevision, metadata });
        else await this.core.pauseFollowing(source.id, { expectedRevision, metadata });
        try { await this.lifecycle(source.id, change.enabled); }
        catch (error) { if (change.enabled) await this.core.pauseFollowing(source.id); throw error; }
      }
    }
    return this.get(source);
  }
}
