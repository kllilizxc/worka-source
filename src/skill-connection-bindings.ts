import { createHash } from 'node:crypto';
import type { CoreStore } from './core/store';
import { isDeepStrictEqual } from 'node:util';
import type { ConnectionState, ConnectionBinding } from '../sdk/runtime/src/connection';
import type { RecordCommitWrite } from './core/types';
import type { SkillConnectionRegistry } from './skill-connection-model';

export interface SkillConnectionObjectRef { noteId: string; objectId: string }
export interface SkillConnectionBinding {
  schemaVersion: 1;
  id: string;
  connectionId: string;
  kind: string;
  source: SkillConnectionObjectRef;
  target: SkillConnectionObjectRef;
  createdAt: number;
}

/** Stable cross-node object identity belongs to the relation, never a node's private state. */
export class SkillConnectionBindings {
  constructor(private readonly core: CoreStore, private readonly relations: SkillConnectionRegistry) {}

  /** Revision covers both membership/subscriptions and the sole binding records. */
  async readState(connectionId: string): Promise<ConnectionState> {
    const relation = await this.relations.get(connectionId);
    const bindings = await this.list(connectionId);
    return { revision: this.stateRevision(relation.revision, bindings), bindings };
  }

  private stateRevision(revision: string, bindings: SkillConnectionBinding[]) {
    return createHash('sha256').update(JSON.stringify([revision, bindings])).digest('hex');
  }

  async updateState(input: ConnectionState & { connectionId: string; operationId: string }, authority:
    { kind: 'user' } | { kind: 'script'; eventId: string; connectionRevision?: string }) {
    if (!input.operationId?.trim() || !input.revision || !Array.isArray(input.bindings)) throw new Error('状态写入需要修订和稳定操作 ID');
    const relation = await this.relations.get(input.connectionId);
    if (relation.archived) throw new Error('连线已移除');
    if (authority.kind === 'script') {
      // Reject stale deliveries after a subscription or relation changes.
      // The durable event and inbox retain the original operation identity.
      const id = createHash('sha256').update(JSON.stringify([relation.id, authority.eventId])).digest('hex');
      const inbox = await this.core.readRecord<{ connectionId: string; eventId: string }>('records', `skill-inbox:${id}`);
      const event = await this.core.readRecord<{ id: string; noteId: string; name: string }>('records', `skill-event:${authority.eventId}`);
      if (!relation.enabled || authority.connectionRevision && authority.connectionRevision !== relation.revision
        || !inbox || inbox.value.connectionId !== relation.id || inbox.value.eventId !== authority.eventId
        || !event || event.value.id !== authority.eventId
        || !relation.subscriptions.some(subscription => subscription.noteId === event.value.noteId && subscription.events.includes(event.value.name)))
        throw new Error('事件投递已失效或连线已变化');
    }
    const normalized = input.bindings.map(binding => {
      if (!binding || typeof binding.kind !== 'string' || !binding.kind.trim() || binding.kind.length > 100) throw new Error('关联类型无效');
      for (const ref of [binding.source, binding.target]) if (!ref || !relation.nodeIds.includes(ref.noteId)
        || typeof ref.objectId !== 'string' || !ref.objectId.trim() || ref.objectId.length > 512) throw new Error('关联对象不在当前连线节点内');
      if (binding.source.noteId === binding.target.noteId && binding.source.objectId === binding.target.objectId) throw new Error('关联对象无效');
      return { kind: binding.kind.trim(), source: { noteId: binding.source.noteId, objectId: binding.source.objectId }, target: { noteId: binding.target.noteId, objectId: binding.target.objectId } };
    });
    const receiptKey = `skill-state-receipt:${createHash('sha256').update(JSON.stringify([relation.id, input.operationId])).digest('hex')}`;
    type Receipt = { bindings: ConnectionBinding[]; result: ConnectionState };
    const settled = async () => {
      const receipt = await this.core.readRecord<Receipt>('records', receiptKey);
      if (!receipt) return;
      if (!isDeepStrictEqual(receipt.value.bindings, normalized)) throw new Error('操作 ID 已用于不同输入');
      return receipt.value.result;
    };
    const prior = await settled();
    if (prior) return prior;
    const before = await this.list(relation.id);
    if (this.stateRevision(relation.revision, before) !== input.revision) throw new Error('状态版本已变化，请重新读取');
    const byIdentity = (binding: ConnectionBinding) => JSON.stringify([binding.kind, binding.source, binding.target]);
    const existing = new Map(before.map(binding => [byIdentity(binding), binding]));
    const next = new Map<string, SkillConnectionBinding>();
    for (const binding of normalized) {
      const old = existing.get(byIdentity(binding));
      const id = old?.id ?? createHash('sha256').update(JSON.stringify([relation.id, binding.kind, binding.source, binding.target])).digest('hex');
      next.set(id, old ?? { schemaVersion: 1, id, connectionId: relation.id, ...binding, createdAt: Date.now() });
    }
    const bindings = [...next].sort(([a], [b]) => a.localeCompare(b)).map(([, binding]) => binding);
    const result = { revision: this.stateRevision(relation.revision, bindings), bindings };
    const writes: RecordCommitWrite[] = [];
    for (const binding of before) if (!next.has(binding.id)) {
      const row = await this.core.readRecord('records', `skill-binding:${binding.id}`);
      writes.push({ table: 'records', key: `skill-binding:${binding.id}`, expectedRevision: row!.revision, delete: true });
    }
    for (const binding of bindings) if (!before.some(old => old.id === binding.id))
      writes.push({ table: 'records', key: `skill-binding:${binding.id}`, expectedRevision: null, value: binding });
    writes.push({ table: 'records', key: receiptKey, expectedRevision: null, value: { bindings: normalized, result } });
    try {
      await this.core.commitRecords(writes, {
        checks: [{ table: 'connections', key: relation.id, expectedRevision: relation.revision }],
        scopes: [{ table: 'records', prefix: 'skill-binding:' }],
        verify: async () => { if (this.stateRevision(relation.revision, await this.list(relation.id)) !== input.revision) throw new Error('状态版本已变化，请重新读取'); },
      });
      return result;
    } catch (error) { const winner = await settled(); if (winner) return winner; throw error; }
  }

  async link(input: { connectionId: string; revision?: string; kind: string; source: SkillConnectionObjectRef; target: SkillConnectionObjectRef }) {
    const relation = await this.relations.get(input.connectionId);
    if (relation.archived || input.revision && input.revision !== relation.revision) throw new Error('连线版本已变化');
    for (const ref of [input.source, input.target]) {
      if (!relation.nodeIds.includes(ref.noteId) || !ref.objectId?.trim() || ref.objectId.length > 512) throw new Error('关联对象不在当前连线节点内');
    }
    if (!input.kind.trim() || input.kind.length > 100 || input.source.noteId === input.target.noteId && input.source.objectId === input.target.objectId)
      throw new Error('关联类型或对象无效');
    const id = createHash('sha256').update(JSON.stringify([relation.id, input.kind, input.source, input.target])).digest('hex');
    const key = `skill-binding:${id}`;
    const existing = await this.core.readRecord<SkillConnectionBinding>('records', key);
    if (existing) return { binding: existing.value, duplicate: true };
    const binding: SkillConnectionBinding = { schemaVersion: 1, id, connectionId: relation.id, kind: input.kind.trim(), source: input.source, target: input.target, createdAt: Date.now() };
    try { await this.core.writeRecord('records', key, binding, { expectedRevision: null }); return { binding, duplicate: false }; }
    catch (error) {
      const winner = await this.core.readRecord<SkillConnectionBinding>('records', key);
      if (!winner || winner.value.connectionId !== relation.id) throw error;
      return { binding: winner.value, duplicate: true };
    }
  }

  async list(connectionId: string) {
    const bindings: Array<[string, SkillConnectionBinding]> = [];
    for await (const row of this.core.scanRecords<SkillConnectionBinding>('records', {
      prefix: 'skill-binding:', filters: [{ field: 'schemaVersion', value: 1 }, { field: 'connectionId', value: connectionId }],
    })) bindings.push([row.key, row.value]);
    return bindings.sort(([a], [b]) => a.localeCompare(b)).map(([, value]) => value);
  }

  /** A node view can navigate its own related objects without reading another node's state. */
  async forNote(noteId: string) {
    const note = await this.core.getNote(noteId);
    if (!note) throw new Error('节点不可用');
    const bindings = new Map<string, SkillConnectionBinding>();
    for (const side of ['source', 'target']) for await (const row of this.core.scanRecords<SkillConnectionBinding>('records', {
      prefix: 'skill-binding:', filters: [{ field: 'schemaVersion', value: 1 }, { field: `${side}.noteId`, value: noteId }],
    })) bindings.set(row.key, row.value);
    return [...bindings].sort(([a], [b]) => a.localeCompare(b)).map(([, value]) => value);
  }
}
