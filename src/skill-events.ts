import { capabilityValidator } from './runtime/capability-validation';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { JsonValue, RecordCommitWrite } from './core/types';
import type { RecordStorageCheck } from './core/record-storage';
import type { CoreStore } from './core/store';
import type { NoteDescription } from '@dsh-workbench/runtime/internal';
import type { SkillConnectionCause } from '@dsh-workbench/runtime/internal';
import { currentRequestHandoff, type RequestHandoffCause } from './core/request-origin';
import type { AttentionEvent } from './home-attention-log';
import { validAttentionEvent } from './home-attention-log';
import { eventClock } from './skill-connection-model';

export interface SessionEventObserver {
  generation: string;
  requestId?: string;
  /** Original record addresses captured by the host when this watch began. */
  records?: Array<{noteId:string;recordId:string}>;
}

export interface SkillNodeEvent {
  /** Host-derived restriction from the operation that emitted this event. */
  workOrigin?: import('./external-actions').WorkOrigin;
  /** Request-boundary identity, durable across publication recovery. */
  caller?: 'user';
  /** Handoff that caused a member session's committed write. */
  handoff?: RequestHandoffCause;
  /** Trusted provider's source lines, recorded with the publication for replay. */
  attention?: AttentionEvent[];
  /** Host acknowledged the source lines; survives restarts and log retention. */
  attentionRecorded?: true;
  /** First unconsumed attention item; advanced atomically with each logged source event. */
  attentionNextIndex?: number;
  /** Content identity survives after the source lines leave the outbox. */
  attentionDigest?: string;
  /** Host-only native event source; note publishers cannot supply it. */
  sessionSource?: SessionEventObserver & { connectionId: string; sessionId: string; others?: SessionEventObserver[] };
  schemaVersion: 1;
  /** Host-captured source background policy; a pause revokes older default intake. */
  sourceFollowingRevision?: number;
  id: string;
  noteId: string;
  codeVersion: string;
  name: string;
  key: string;
  payload: JsonValue;
  objectId?: string;
  objectLabel?: string;
  objectRevision?: string;
  settleMs?: number;
  cause?: SkillConnectionCause;
  occurredAt: number;
  /** A user message addressed to one relation uses the same durable event/inbox path. */
  origin?: 'user';
  connectionId?: string;
  /** An explicit business request is delivered to exactly one selected relation. */
  targetConnectionId?: string;
  /** Routing and all original inbox deliveries were committed together. Missing on old/pending events. */
  routingComplete?: true;
}

export function atPointer(value: unknown, path?: string): unknown {
  if (!path) return undefined;
  let current = value;
  for (const part of path.slice(1).split('/').map(item => item.replaceAll('~1', '/').replaceAll('~0', '~'))) {
    if (!current || typeof current !== 'object' || !Object.hasOwn(current, part)) return undefined;
    current = (current as Record<string, unknown>)[part];
  }
  return current;
}

/** Node-owned business events are durable before any connection is woken. */
export class SkillEventJournal {
  constructor(
    private readonly core: CoreStore,
    private readonly descriptions: Pick<{ describe(noteId: string): Promise<NoteDescription> }, 'describe'>,
    private readonly now: () => number = () => Date.now(),
  ) {}

  async publish(input: { noteId: string; codeVersion: string; name: string; payload: JsonValue; key?: string; cause?: SkillConnectionCause; workOrigin?: import('./external-actions').WorkOrigin; handoff?: RequestHandoffCause; targetConnectionId?: string; origin?: 'user'; caller?: 'user'; attention?: AttentionEvent[] }): Promise<{event: SkillNodeEvent; duplicate: boolean}> {
    const staged = await this.prepare(input);
    if (staged.duplicate) return {event: staged.event, duplicate: true};
    try { await this.core.commitRecords(staged.writes, {checks: staged.checks}); }
    catch (error) {
      const winner = await this.prepare(input);
      if (!winner.duplicate) throw error;
      return {event: winner.event, duplicate: true};
    }
    return {event: staged.event, duplicate: false};
  }

  /** Pure staging lets the note mutation commit its business rows and event together. */
  async prepare(input: { noteId: string; codeVersion: string; name: string; payload: JsonValue; key?: string; cause?: SkillConnectionCause; workOrigin?: import('./external-actions').WorkOrigin; handoff?: RequestHandoffCause; targetConnectionId?: string; origin?: 'user'; caller?: 'user'; allowArchived?: true; attention?: AttentionEvent[] }): Promise<{id: string; event: SkillNodeEvent; duplicate: boolean; writes: RecordCommitWrite[]; checks: RecordStorageCheck[]}> {
    if (input.attention && (!Array.isArray(input.attention) || input.attention.length > 1000 || input.attention.some(entry => !validAttentionEvent(entry)))) throw Error('Invalid attention source');
    const noteRow = await this.core.getNote(input.noteId);
    const note = noteRow?.value;
    if (!note || note.codeVersion !== input.codeVersion || note.archived && !input.allowArchived || !note.codeVersion) throw new Error('节点版本或状态已变化，事件没有发布');
    const description = await this.descriptions.describe(input.noteId);
    if (description.codeVersion !== input.codeVersion) throw new Error('节点契约版本已变化，事件没有发布');
    const declaration = description.capabilities?.events.find(event => event.name === input.name);
    if (!declaration) throw new Error(`节点没有声明事件 ${input.name}`);
    if (!declaration.outputSchema) throw new Error('事件缺少可执行载荷契约，请重新激活便笺');
    const validate = capabilityValidator(declaration.outputSchema);
    if (!validate(input.payload)) throw new Error(`事件载荷不符合契约：${JSON.stringify(validate.errors)}`);
    const objectId = atPointer(input.payload, declaration.objectRef);
    const objectLabel = atPointer(input.payload, declaration.objectLabel);
    const revisionValue = atPointer(input.payload, declaration.revision);
    const objectRevision = typeof revisionValue === 'number' && Number.isFinite(revisionValue) ? String(revisionValue) : revisionValue;
    if (declaration.objectRef && (typeof objectId !== 'string' || !objectId)) throw new Error('事件缺少稳定对象 ID');
    if (declaration.revision && (typeof objectRevision !== 'string' || !objectRevision)) throw new Error('事件缺少对象修订号');
    if (declaration.objectLabel && (typeof objectLabel !== 'string' || !objectLabel.trim())) throw new Error('事件缺少对象名称');
    const key = input.key ?? (objectId && objectRevision ? `${objectId}:${objectRevision}` : undefined);
    if (typeof key !== 'string' || !key.trim() || key.length > 512) throw new Error('事件需要稳定的去重 key 或对象 ID 与修订号');
    const id = createHash('sha256').update(JSON.stringify([input.noteId, input.name, key])).digest('hex');
    const recordKey = `skill-event:${id}`;
    const existing = await this.core.readRecord<SkillNodeEvent>('records', recordKey);
    const handoff = input.handoff ?? currentRequestHandoff();
    const occurredAt = existing?.value.occurredAt ?? eventClock(this.now);
    const event: SkillNodeEvent = {
      schemaVersion: 1, id, noteId: input.noteId, codeVersion: input.codeVersion, name: input.name,
      sourceFollowingRevision: note.followingRevision ?? 0,
      key, payload: input.payload,
      ...(typeof objectId === 'string' ? { objectId } : {}),
      ...(typeof objectLabel === 'string' ? { objectLabel: objectLabel.trim().slice(0, 240) } : {}),
      ...(typeof objectRevision === 'string' ? { objectRevision } : {}),
      ...(declaration.settleMs !== undefined ? { settleMs: declaration.settleMs } : {}),
      ...(input.cause ? { cause: input.cause } : {}),
      ...(input.workOrigin ? {workOrigin:input.workOrigin} : {}),
      ...(handoff ? { handoff } : {}),
      ...(input.origin ? { origin: input.origin } : {}),
      ...(input.caller ? { caller: input.caller } : {}),
      ...(input.targetConnectionId ? { targetConnectionId: input.targetConnectionId } : {}),
      ...(input.attention?.length ? {attention:input.attention,attentionDigest:createHash('sha256').update(JSON.stringify(input.attention)).digest('hex')} : {}),
      occurredAt,
    };
    const same = (previous: SkillNodeEvent) => previous.noteId === event.noteId && previous.name === event.name && previous.key === event.key && previous.targetConnectionId === event.targetConnectionId && previous.caller === event.caller && previous.workOrigin === event.workOrigin && isDeepStrictEqual(previous.payload, event.payload) && isDeepStrictEqual(previous.cause, event.cause) && isDeepStrictEqual(previous.handoff, event.handoff) && previous.attentionDigest === event.attentionDigest;
    if (existing) {
      if (!same(existing.value)) throw new Error('事件 key 已用于不同内容');
      return {id, event: existing.value, duplicate: true, writes: [], checks: [{table:'records',key:recordKey,expectedRevision:existing.revision}]};
    }
    return {id, event, duplicate: false, writes: [{table:'records',key:recordKey,value:event,expectedRevision:null}],
      checks:[{table:'notes',key:input.noteId,expectedRevision:noteRow!.revision}]};
  }
}
