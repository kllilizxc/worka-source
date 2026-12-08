import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { JsonValue, RecordSnapshot } from './core/types';
import type { CoreStore } from './core/store';
import type { SkillConnectionRegistry } from './skill-connection-model';
import type { Caller } from './application/contracts';
import type { SkillNodeEvent } from './skill-events';
import type { SkillConnectionCause } from '@dsh-workbench/runtime/internal';
import type { RuntimeCaller } from './runtime/types';

export interface SkillConnectionOperation {
  schemaVersion: 1;
  id: string;
  connectionId: string;
  connectionRevision?: string;
  itemKey?: string;
  sessionId?: string;
  sourceEventId?: string;
  cause: SkillConnectionCause;
  noteId: string;
  action: string;
  codeVersion: string | null;
  input: JsonValue;
  status: 'started' | 'completed' | 'unknown';
  result?: JsonValue;
  error?: string;
  startedAt: number;
  finishedAt?: number;
}

export interface SkillConnectionCallHost {
  query(noteId: string, name: string, input: JsonValue, expectedVersion?: string | null, options?: { signal?: AbortSignal; caller?: RuntimeCaller }): Promise<JsonValue>;
  invoke(noteId: string, action: string, input: JsonValue, operationId: string, sessionId?: string, cause?: SkillConnectionCause, expectedVersion?: string | null, caller?: Caller): Promise<JsonValue>;
  /** Inspect the registered action receipt without invoking it again. */
  receipt(operationId: string): Promise<{ status: 'completed'; result: JsonValue } | { status: 'unknown' }>;
}

/** Same-desktop calls retain public interface checks and durable write receipts. */
export class SkillConnectionCalls {
  constructor(private readonly core: CoreStore, private readonly registry: SkillConnectionRegistry, private readonly host: SkillConnectionCallHost) {}

  private async authorize(connectionId: string, noteId: string, kind: 'queries' | 'actions', name: string) {
    return (await this.registry.capability(connectionId, noteId, kind, name)).codeVersion;
  }

  /** Admission-only lookup for durable cross-note dispatch; never invokes note code. */
  authorizeAction(connectionId: string, noteId: string, name: string) {
    return this.registry.capability(connectionId, noteId, 'actions', name);
  }

  authorizeNoteAction(noteId: string, name: string) {
    return this.registry.noteCapability(noteId, 'actions', name);
  }

  async queryNote(input: { noteId: string; name: string; input: JsonValue }, expectedVersion: string, options?: { signal?: AbortSignal; caller?: RuntimeCaller }) {
    const allowed = await this.registry.noteCapability(input.noteId, 'queries', input.name);
    if (allowed.codeVersion !== expectedVersion) throw new Error('Cross-note target version changed');
    options?.signal?.throwIfAborted();
    return this.host.query(input.noteId, input.name, input.input, expectedVersion, options);
  }

  async query(input: { connectionId: string; connectionRevision?: string; noteId: string; name: string; input: JsonValue; sourceEventId?: string }, options?: { signal?: AbortSignal }) {
    options?.signal?.throwIfAborted();
    const caller: RuntimeCaller = {kind:'system',skillCause:{chain:[input.connectionId], ...(input.sourceEventId ? {eventId:input.sourceEventId} : {})}};
    const version = await this.authorize(input.connectionId, input.noteId, 'queries', input.name);
    options?.signal?.throwIfAborted();
    return this.host.query(input.noteId, input.name, input.input, version, {...options,caller});
  }

  async action(input: { connectionId: string; connectionRevision?: string; itemKey?: string; noteId: string; name: string; input: JsonValue; operationId: string; sessionId?: string; sourceEventId?: string; caller?: Caller }, options?: { receiptScope: string }) {
    if (!input.operationId) throw new Error('写操作需要稳定调用 ID');
    const id = createHash('sha256').update(JSON.stringify([options?.receiptScope ?? input.connectionId, input.operationId])).digest('hex');
    const key = `skill-operation:${id}`;
    // The first caller's session, event and relation revision are provenance.
    // They do not change the identity of an already registered business write.
    const same = (operation: SkillConnectionOperation) => operation.connectionId === input.connectionId && operation.noteId === input.noteId && operation.action === input.name && isDeepStrictEqual(operation.input, input.input);
    const settle = async (existing: RecordSnapshot<SkillConnectionOperation>) => {
      if (!same(existing.value)) throw new Error('操作 ID 已用于不同输入');
      if (existing.value.status === 'completed') return existing.value.result;
      const receipt = await this.host.receipt(id);
      if (receipt.status !== 'completed') throw new Error('操作结果尚不能确认，需要核对回执；不会重新调用节点');
      try {
        const completed = await this.core.writeRecord('records', key, { ...existing.value, status: 'completed', result: receipt.result, finishedAt: Date.now(), error: undefined }, { expectedRevision: existing.revision });
        return completed.value.result;
      } catch (error) {
        const winner = await this.core.readRecord<SkillConnectionOperation>('records', key);
        if (winner?.value.status !== 'completed' || !same(winner.value)) throw error;
        return winner.value.result;
      }
    };
    // Receipt lookup precedes live capability validation, but never crosses desktops.
    const relation = await this.core.readRecord<import('./skill-connection-model').SkillConnectionRecord>('connections', input.connectionId);
    const note = await this.core.getNote(input.noteId);
    if (!relation || relation.value.schemaVersion !== 2 || !relation.value.desktopId || !note || note.value.desktopId !== relation.value.desktopId) throw new Error('接口不属于当前连线桌面');
    const existing = await this.core.readRecord<SkillConnectionOperation>('records', key);
    if (existing) return settle(existing);
    const version = await this.authorize(input.connectionId, input.noteId, 'actions', input.name);
    let cause: SkillConnectionCause = { chain: [input.connectionId] };
    if (input.sourceEventId) {
      const inboxId = createHash('sha256').update(JSON.stringify([input.connectionId, input.sourceEventId])).digest('hex');
      const inbox = await this.core.readRecord<{ eventId: string; connectionId: string }>('records', `skill-inbox:${inboxId}`);
      const event = await this.core.readRecord<SkillNodeEvent>('records', `skill-event:${input.sourceEventId}`);
      if (!inbox || inbox.value.eventId !== input.sourceEventId || inbox.value.connectionId !== input.connectionId || !event || event.value.id !== input.sourceEventId) throw new Error('触发事件不属于这条连线');
      cause = { eventId: input.sourceEventId, chain: [...(event.value.cause?.chain ?? []), input.connectionId] };
    }
    const sourceCaller: Caller = { ...input.caller, kind: input.caller?.kind ?? 'agent', sessionId: input.sessionId,
      skillCause: cause, originRequestId: input.caller?.originRequestId ?? input.caller?.requestId };
    const operation: SkillConnectionOperation = { schemaVersion: 1, id, connectionId: input.connectionId, ...(input.connectionRevision ? { connectionRevision: input.connectionRevision } : {}), ...(input.itemKey ? { itemKey: input.itemKey } : {}), ...(input.sessionId ? { sessionId: input.sessionId } : {}), ...(input.sourceEventId ? { sourceEventId: input.sourceEventId } : {}), cause, noteId: input.noteId, action: input.name, codeVersion: version, input: input.input, status: 'started', startedAt: Date.now() };
    let registered;
    try { registered = await this.core.writeRecord('records', key, operation, { expectedRevision: null }); }
    catch (error) {
      const winner = await this.core.readRecord<SkillConnectionOperation>('records', key);
      if (!winner) throw error;
      return settle(winner);
    }
    try {
      const result = await this.host.invoke(input.noteId, input.name, input.input, id, input.sessionId, cause, version, sourceCaller);
      const completed = await this.core.writeRecord('records', key, { ...operation, status: 'completed', result, finishedAt: Date.now() }, { expectedRevision: registered.revision });
      return completed.value.result;
    } catch (error) {
      const current = await this.core.readRecord<SkillConnectionOperation>('records', key);
      if (current?.value.status === 'completed' && same(current.value)) return current.value.result;
      if (current?.revision === registered.revision)
        await this.core.writeRecord('records', key, { ...operation, status: 'unknown', error: error instanceof Error ? error.message : String(error), finishedAt: Date.now() }, { expectedRevision: registered.revision });
      throw error;
    }
  }
}
