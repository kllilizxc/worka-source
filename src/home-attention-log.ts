import { ATTENTION_RUN_PREFIX, HOME_BRIEFING_RECEIPT_PREFIX } from './home-attention-observations';
import { createHash } from 'node:crypto';
import type { CoreStore } from './core/store';
import { CoreRecordNotFoundError, RevisionConflictError } from './core/store-errors';
import { callerDesktop } from './note-control';
import type { RecordFilter } from './core/record-storage';
import type { RecordCommitWrite } from './core/types';

/** Stable references to the primary data; the log never owns that data. */
export type AttentionPointer =
  | { noteId: string; itemId?: string; space?: string }
  | { sessionId: string; firstMessageId: string; lastMessageId: string; count?: number; startOffset?: number; hasHumanMessage?: boolean; noteId?: string; desktopId?: string; space?: string }
  | { sessionId: string; noteId?: string; desktopId?: string; space?: string }
  | { executionId: string; sessionId?: string; noteId?: string; scheduleId?: string; space?: string }
  | { connectionId: string; threadId: string; desktopId?: string; space?: string }
  | { todoId: string; desktopId?: string; space?: string };
export type AttentionEvent = { object: AttentionPointer; line: string; at: number; caller?: 'user' };
export type AttentionTurnProgress = {
  sessionId: string;
  expectedRevision: string | null;
  afterSeq: number;
  throughSeq: number;
  lastMessageId: string;
  hasHumanMessage?: boolean;
};

export const MEMORY_SESSION_PREFIX = 'memory:session:';
export type PendingMemoryRange = {
  firstMessageId?: string;
  startOffset?: number;
  afterSeq: number;
  lastMessageId: string;
  throughSeq: number;
};
export type PendingMemorySession = {
  sessionId: string;
  ranges: PendingMemoryRange[];
  at: number;
  noteId?: string;
  desktopId?: string;
};

export type AttentionStatus = 'new' | 'decided' | 'done';
export type AttentionReaction = { kind: 'dismissed' | 'opened' | 'ignored'; text?: string; at: number; reviewedAt?: number };
export type AttentionDeliveryBinding = {
  batchId: string;
  requestId: string;
  sessionId: string;
  attempt?: number;
};
export type AttentionDecision = {
  /** now and later are historical decisions. */
  outcome: 'report' | 'drop' | 'now' | 'later';
  reportedText?: string;
  reportSubject?: string;
  reviewAfter?: number;
  reviewedAt?: number;
  decidedAt?: number;
  alertedAt?: number;
  text?: string;
  suggestion?: string;
  reaction?: AttentionReaction;
  todo?: import('./home-todo').HomeTodoInput;
  capture?: 'keep' | 'ephemeral';
  reviewRequestId?: string;
  delivery?: AttentionDeliveryBinding;
};
export type LoggedAttentionEvent = {
  id: string;
  status: AttentionStatus;
  event: AttentionEvent;
  /** Readers acknowledge this exact logged-event version. */
  version: number;
  openedAt: number;
  count?: number;
  decidedAt?: number;
  doneAt?: number;
  decision?: AttentionDecision;
};

type Store = Pick<CoreStore, 'updateRecord' | 'deleteRecord' | 'scanRecords' | 'queryRecords' | 'readRecord' | 'commitRecords'>;
type DesktopStore = Pick<CoreStore, 'readRecord' | 'getNote' | 'getSession' | 'getExecution'> & Partial<Pick<CoreStore, 'getExecutionMeta'>>;
const PREFIX = 'home:attention:event:';
const SOURCE_PREFIX = 'home:attention:source:';
/** One unresolved scheduled operation; identities come from its admitted target. */
export type AttentionIssue = {
  identity: string;
  state: 'failed' | 'needs-input' | 'ambiguous' | 'resolved';
  /** The owning schedule's claim revision, comparable only for this identity. */
  sourceRevision?: string;
  /** A distinct effect must remain observable even when the issue state agrees. */
  changed?: boolean;
  /** The owner explicitly confirmed no meaningful effect for this occurrence. */
  repeatable?: boolean;
  /** An unchanged success is evidence only unless it resolves an open issue. */
  quiet?: boolean;
};
type SourceHead = { generation: number; entryId: string; receipt?: string; at: number;
  issue?: { identity: string; state: AttentionIssue['state']; latestExecutionId?: string; sourceRevision?: string } };
type RecordSourceHead = { entryId: string; revision: string; operation: string; index: number; at: number };
export const ATTENTION_DROP_KEEP_MS = 24 * 60 * 60_000;
export const ATTENTION_KEEP_MS = 14 * 24 * 60 * 60_000;
export const ATTENTION_HARD_KEEP_MS = 30 * 24 * 60 * 60_000;
export const ATTENTION_UNOPENED_MS = 60 * 60_000;

function mergePendingMemoryRanges(existing: readonly PendingMemoryRange[], next: PendingMemoryRange): PendingMemoryRange[] {
  const prev = existing.at(-1);
  if (prev && next.startOffset === undefined && prev.throughSeq === next.afterSeq) {
    return [...existing.slice(0, -1), { ...prev, lastMessageId: next.lastMessageId, throughSeq: next.throughSeq }];
  }
  return [...existing, next];
}

function isRoutineDroppedEntry(entry: LoggedAttentionEvent): boolean {
  if (entry.status !== 'done') return false;
  if (entry.decision?.reportedText || entry.decision?.reaction) return false;
  const space = entry.event.object.space;
  if (typeof space === 'string' && space.startsWith('handoff:')) return false;
  return true;
}

/** Store revisions are comparable only inside the same record, never across source records or publications. */
function compareRecordRevision(a: string, b: string): number | undefined {
  const left = /^(\d+)(?:-(\d+))?$/u.exec(a), right = /^(\d+)(?:-(\d+))?$/u.exec(b);
  if (!left || !right || Boolean(left[2]) !== Boolean(right[2])) return a === b ? 0 : undefined;
  for (let i = 1; i <= 2; i++) {
    const av = BigInt(left[i] ?? '0'), bv = BigInt(right[i] ?? '0');
    if (av !== bv) return av < bv ? -1 : 1;
  }
  return 0;
}

export function validAttentionEvent(value: unknown): value is AttentionEvent {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const event = value as Record<string, unknown>, object = event.object;
  if (!object || typeof object !== 'object' || Array.isArray(object) || typeof event.line !== 'string'
    || !event.line.trim() || event.line.length > 1000 || /[\r\n]/u.test(event.line) || !Number.isFinite(event.at)
    || event.caller !== undefined && event.caller !== 'user') return false;
  const ref = object as Record<string, unknown>, text = (key: string) => typeof ref[key] === 'string' && !!ref[key];
  if (ref.space !== undefined && !text('space')) return false;
  if (text('sessionId')) {
    if (ref.hasHumanMessage !== undefined && typeof ref.hasHumanMessage !== 'boolean') return false;
    const hasFirst = ref.firstMessageId !== undefined, hasLast = ref.lastMessageId !== undefined;
    return (!hasFirst && !hasLast) || (text('firstMessageId') && text('lastMessageId'));
  }
  if (text('executionId')) return (ref.noteId === undefined || text('noteId')) && (ref.scheduleId === undefined || text('scheduleId'));
  if (text('noteId')) return ref.itemId === undefined || text('itemId');
  if (text('connectionId')) return text('threadId') && (ref.desktopId === undefined || text('desktopId'));
  return text('todoId') && (ref.desktopId === undefined || text('desktopId'));
}

function sourceHash(event: AttentionEvent): string {
  const object = event.object;
  const identity = 'sessionId' in object ? ['session', object.sessionId]
    : 'executionId' in object ? (object.scheduleId ? ['schedule', object.scheduleId] : ['execution', object.executionId])
    : 'noteId' in object ? ['note', object.noteId, ...(object.itemId ? [object.itemId] : [])]
    : 'connectionId' in object ? ['connection', object.connectionId, object.threadId]
    : ['todo', object.desktopId ?? null, object.todoId];
  return createHash('sha256').update(JSON.stringify([object.space ?? null, identity, event.caller ?? null])).digest('hex').slice(0, 16);
}

async function sessionDesktop(core: DesktopStore, sessionId: string): Promise<string | null> {
  const session = (await core.getSession(sessionId))?.value;
  if (!session || session.archived || session.scope === 'workspace') return null;
  return await callerDesktop(core, { kind: 'agent', sessionId }) ?? null;
}

export async function resolveAttentionDesktop(
  core: DesktopStore,
  pointer: AttentionPointer | { sessionId: string },
): Promise<string | null> {
  const owners: (string | null | undefined)[] = [];
  const noteDesktop = async (id: string) => {
    const note = (await core.getNote(id))?.value;
    return note && !note.archived ? note.desktopId : undefined;
  };
  if ('space' in pointer && pointer.space?.startsWith('handoff:')) {
    const reply = (await core.readRecord<{ homeSessionId?: string }>('records', pointer.space.slice('handoff:'.length)))?.value;
    if (!reply?.homeSessionId) return null;
    owners.push(await sessionDesktop(core, reply.homeSessionId));
  } else {
    if ('noteId' in pointer && pointer.noteId) owners.push(await noteDesktop(pointer.noteId));
    if ('sessionId' in pointer && pointer.sessionId) owners.push(await sessionDesktop(core, pointer.sessionId));
    if ('executionId' in pointer) {
      const run = (await core.getExecution(pointer.executionId))?.value
        ?? (await core.getExecutionMeta?.(pointer.executionId))?.value;
      if (!run) {
        if (!('scheduleId' in pointer && pointer.scheduleId && owners.length)) return null;
      } else {
        const executionOwners: (string | null | undefined)[] = [];
        if (run.noteId) executionOwners.push(await noteDesktop(run.noteId));
        if (run.sessionId) executionOwners.push(await sessionDesktop(core, run.sessionId));
        if (run.connectionId) {
          const connection = (await core.readRecord<{ desktopId?: string; archived?: boolean }>('connections', run.connectionId))?.value;
          executionOwners.push(connection && !connection.archived ? connection.desktopId : undefined);
        }
        if (!executionOwners.length) return null;
        owners.push(...executionOwners);
      }
    }
    if ('connectionId' in pointer) owners.push(await noteDesktop(pointer.connectionId));
    if ('desktopId' in pointer && pointer.desktopId) owners.push(pointer.desktopId);
  }
  if (!owners.length || owners.some(owner => !owner || owner !== owners[0])) return null;
  return owners[0]!;
}

/** Shared ownership rule for daytime delivery and briefings. */
export async function routeAttentionEntryDesktop<T extends { desktopId: string }>(
  core: DesktopStore,
  entry: Pick<LoggedAttentionEvent, 'event'>,
  homes: readonly T[],
): Promise<T | undefined> {
  const desktopId = await resolveAttentionDesktop(core, entry.event.object);
  if (!desktopId) return undefined;
  const desktop = (await core.readRecord<import('./core/types').DesktopRecord>('desktops', desktopId))?.value;
  return desktop && !desktop.archived ? homes.find(home => home.desktopId === desktopId) : undefined;
}

/** One record per source version with a single daytime lifecycle status: new → decided (awaiting Home) → done. */
export class HomeAttentionLog {
  constructor(private readonly core: Store) {}

  async append(event: AttentionEvent, receipt?: string, decision?: AttentionDecision, turn?: AttentionTurnProgress, issue?: AttentionIssue): Promise<LoggedAttentionEvent> {
    if (!validAttentionEvent(event)) throw new TypeError('Invalid attention event');
    const source = sourceHash(event);
    const sourceKey = SOURCE_PREFIX + source;
    let receiptParts: unknown[] = [];
    try { const parsed: unknown = receipt && JSON.parse(receipt); if (Array.isArray(parsed)) receiptParts = parsed; } catch {}
    const [kind, key, revision, operation, index] = receiptParts;
    const record = ['note_db', 'executions', 'session-outcomes', 'notifications'].includes(String(kind)) && typeof key === 'string'
      && typeof revision === 'string' && typeof operation === 'string' && typeof index === 'number'
      ? { key: SOURCE_PREFIX + 'record:' + createHash('sha256').update(JSON.stringify([kind, key])).digest('hex').slice(0, 16), revision, operation, index } : undefined;
    const publication = kind === 'publication' && typeof key === 'string' && typeof revision === 'number'
      ? { key, index: revision } : undefined;
    const status: AttentionStatus = decision
      ? (decision.outcome === 'drop' && !decision.todo ? 'done' : 'decided')
      : 'new';
    const decidedAt = decision ? (decision.decidedAt ?? event.at) : undefined;
    for (;;) {
      const sourceRow = await this.core.readRecord<SourceHead>('records', sourceKey);
      const head = sourceRow?.value;
      const entryRow = head ? await this.core.readRecord<LoggedAttentionEvent>('records', PREFIX + head.entryId) : undefined;
      const current = entryRow?.value;
      const replay = (): LoggedAttentionEvent => current ?? {
        id: head?.entryId ?? `${source}:0`, status: 'done', event, version: 1,
        openedAt: head?.at ?? event.at, doneAt: head?.at ?? event.at,
      };
      const progressWrites: RecordCommitWrite[] = [];
      let recordRow: Awaited<ReturnType<Store['readRecord']>> | undefined;
      if (record) {
        const row = await this.core.readRecord<RecordSourceHead>('records', record.key);
        recordRow = row;
        if (row) {
          const order = compareRecordRevision(record.revision, row.value.revision);
          const operationOrder = record.operation === 'delete' ? 1 : 0;
          const previousOperationOrder = row.value.operation === 'delete' ? 1 : 0;
          if (order !== undefined && (order < 0 || order === 0
            && (operationOrder < previousOperationOrder || operationOrder === previousOperationOrder && record.index <= row.value.index))) return replay();
        }
      }
      if (publication) {
        const row = await this.core.readRecord<Record<string, unknown>>('records', publication.key);
        if (!row) throw new CoreRecordNotFoundError('records', publication.key);
        const next = typeof row.value.attentionNextIndex === 'number' ? row.value.attentionNextIndex : 0;
        if (row.value.attentionRecorded === true || publication.index < next) return replay();
        if (publication.index !== next) throw Error('Attention publication must consume items in order');
        progressWrites.push({ table: 'records', key: publication.key, expectedRevision: row.revision,
          value: { ...row.value, attentionNextIndex: next + 1 } });
      }
      if (turn) {
        const cursorKey = `home:attention:cursor:${turn.sessionId}`;
        const row = await this.core.readRecord<{ afterSeq?: number; offset?: number }>('records', cursorKey);
        if (row?.value.offset === undefined && row?.value.afterSeq !== undefined && turn.throughSeq <= row.value.afterSeq) return replay();
        if ((row?.revision ?? null) !== turn.expectedRevision) throw new RevisionConflictError('records', cursorKey, turn.expectedRevision, row);
        progressWrites.push({ table: 'records', key: cursorKey, expectedRevision: turn.expectedRevision,
          value: { lastMessageId: turn.lastMessageId, afterSeq: turn.throughSeq } });
        const hasHuman = turn.hasHumanMessage ?? ('firstMessageId' in event.object ? event.object.hasHumanMessage : undefined);
        if (hasHuman !== false && 'firstMessageId' in event.object && decision?.capture !== 'ephemeral') {
          const memKey = MEMORY_SESSION_PREFIX + turn.sessionId;
          const memRow = await this.core.readRecord<PendingMemorySession>('records', memKey);
          const nextRange: PendingMemoryRange = {
            firstMessageId: event.object.firstMessageId,
            ...(event.object.startOffset === undefined ? {} : { startOffset: event.object.startOffset }),
            afterSeq: turn.afterSeq,
            lastMessageId: turn.lastMessageId,
            throughSeq: turn.throughSeq,
          };
          const memValue: PendingMemorySession = {
            sessionId: turn.sessionId,
            ranges: mergePendingMemoryRanges(memRow?.value.ranges ?? [], nextRange),
            at: event.at,
            ...(event.object.noteId ? { noteId: event.object.noteId } : memRow?.value.noteId ? { noteId: memRow.value.noteId } : {}),
            ...(event.object.desktopId ? { desktopId: event.object.desktopId } : memRow?.value.desktopId ? { desktopId: memRow.value.desktopId } : {}),
          };
          progressWrites.push({ table: 'records', key: memKey, expectedRevision: memRow?.revision ?? null, value: memValue });
        }
      }
      if (head && receipt !== undefined && head.receipt === receipt) {
        if (progressWrites.length) {
          try { await this.core.commitRecords(progressWrites); }
          catch (error) { if (error instanceof RevisionConflictError) continue; throw error; }
        }
        return replay();
      }
      const staleIssue = issue?.sourceRevision && head?.issue?.sourceRevision && issue.identity === head.issue.identity
        && compareRecordRevision(issue.sourceRevision, head.issue.sourceRevision) === -1;
      if (staleIssue && !issue.changed && issue.repeatable) {
        if (record) progressWrites.push({ table: 'records', key: record.key, expectedRevision: recordRow?.revision ?? null,
          value: { entryId: head.entryId, revision: record.revision, operation: record.operation, index: record.index, at: event.at } satisfies RecordSourceHead });
        try { if (progressWrites.length) await this.core.commitRecords(progressWrites); return replay(); }
        catch (error) { if (!(error instanceof RevisionConflictError)) throw error; continue; }
      }
      const sameExecution = 'executionId' in event.object && event.object.executionId === head?.issue?.latestExecutionId;
      const sameIssue = !staleIssue && issue && head?.issue?.identity === issue.identity && head.issue.state === issue.state
        && (sameExecution || !issue.changed && issue.repeatable);
      const quietIssue = !staleIssue && issue?.quiet && (!head?.issue || head.issue.state === 'resolved');
      const issueState = issue && !staleIssue ? { identity: issue.identity, state: issue.state,
        ...('executionId' in event.object ? { latestExecutionId: event.object.executionId } : {}),
        ...(issue.sourceRevision ? { sourceRevision: issue.sourceRevision } : {}) } : head?.issue;
      if (sameIssue || quietIssue) {
        const entryId = head?.entryId ?? `${source}:0`;
        if (record) progressWrites.push({ table: 'records', key: record.key, expectedRevision: recordRow?.revision ?? null,
          value: { entryId, revision: record.revision, operation: record.operation, index: record.index, at: event.at } satisfies RecordSourceHead });
        try {
          await this.core.commitRecords([
            { table: 'records', key: sourceKey, expectedRevision: sourceRow?.revision ?? null,
              value: { generation: head?.generation ?? 0, entryId, receipt, at: event.at, issue: issueState } satisfies SourceHead },
            ...progressWrites,
          ]);
          return replay();
        } catch (error) {
          if (!(error instanceof RevisionConflictError)) throw error;
          continue;
        }
      }
      const merge = !issue && (
        current?.status === 'new'
        || (status === 'done' && current?.status === 'done' && event.caller === 'user' && current.event.caller === 'user'
          && !current.decision?.reportedText && !current.decision?.reaction && !current.decision?.todo)
      );
      const generation = merge ? head!.generation : (head?.generation ?? 0) + 1;
      const id = merge ? current.id : `${source}:${generation}`;
      const saved: LoggedAttentionEvent = {
        ...(merge ? current : {}),
        id,
        status,
        event,
        version: merge ? current.version + 1 : 1,
        count: merge ? (current.count ?? 1) + 1 : 1,
        openedAt: merge ? current.openedAt : event.at,
        ...(decidedAt !== undefined ? { decidedAt } : {}),
        ...(status === 'done' && decidedAt !== undefined ? { doneAt: decidedAt } : {}),
        ...(decision ? { decision } : {}),
      };
      if (record) progressWrites.push({ table: 'records', key: record.key, expectedRevision: recordRow?.revision ?? null,
        value: { entryId: id, revision: record.revision, operation: record.operation, index: record.index, at: event.at } satisfies RecordSourceHead });
      try {
        await this.core.commitRecords([
          { table: 'records', key: PREFIX + id, expectedRevision: merge ? entryRow!.revision : null, value: saved },
          { table: 'records', key: sourceKey, expectedRevision: sourceRow?.revision ?? null,
            value: { generation, entryId: id, receipt, at: event.at, ...(issueState ? { issue: issueState } : {}) } satisfies SourceHead },
          ...progressWrites,
        ]);
        return saved;
      } catch (error) {
        if (!(error instanceof RevisionConflictError)) throw error;
        if (turn && error.key === `home:attention:cursor:${turn.sessionId}`) throw error;
      }
    }
  }

  /** All retained entries, ordered by event time. */
  async all(): Promise<LoggedAttentionEvent[]> {
    const entries: LoggedAttentionEvent[] = [];
    for await (const row of this.core.scanRecords<LoggedAttentionEvent>('records', { prefix: PREFIX })) {
      if (row.value && typeof row.value.id === 'string' && validAttentionEvent(row.value.event)) entries.push(row.value);
    }
    return entries.sort((a, b) => a.event.at - b.event.at || a.id.localeCompare(b.id));
  }

  /** Plain indexed query on status for daytime filter and delivery (new and decided entries). */
  async actionable(): Promise<LoggedAttentionEvent[]> {
    const entries: LoggedAttentionEvent[] = [];
    for await (const row of this.core.scanRecords<LoggedAttentionEvent>('records', {
      prefix: PREFIX,
      filters: [{ field: 'status', op: 'in', value: ['new', 'decided'] }],
      indexedOnly: true,
    })) {
      if (typeof row.value.id === 'string' && validAttentionEvent(row.value.event)) entries.push(row.value);
    }
    return entries.sort((a, b) => a.event.at - b.event.at || a.id.localeCompare(b.id));
  }

  /** Read only matching history, with current ownership checked before taking the limit. */
  async recent(filters: readonly RecordFilter[], limit: number, accept: (entry: LoggedAttentionEvent) => Promise<boolean>, orderBy = 'event.at'): Promise<LoggedAttentionEvent[]> {
    const entries: LoggedAttentionEvent[] = [];
    let cursor: string | undefined;
    do {
      const page = await this.core.queryRecords<LoggedAttentionEvent>('records', {
        prefix: PREFIX, filters, orderBy: { field: orderBy, direction: 'desc' }, indexedOnly: true,
        limit: limit - entries.length, ...(cursor ? { cursor } : {}),
      });
      for (const row of page.rows) {
        if (validAttentionEvent(row.value.event) && await accept(row.value)) entries.push(row.value);
      }
      cursor = page.nextCursor;
    } while (cursor && entries.length < limit);
    return entries;
  }

  async forExecution(executionId: string): Promise<LoggedAttentionEvent[]> {
    return this.matching([{ field: 'event.object.executionId', value: executionId }]);
  }

  private async matching(filters: readonly RecordFilter[]): Promise<LoggedAttentionEvent[]> {
    const entries: LoggedAttentionEvent[] = [];
    for await (const row of this.core.scanRecords<LoggedAttentionEvent>('records', { prefix: PREFIX, filters, indexedOnly: true })) {
      if (validAttentionEvent(row.value.event)) entries.push(row.value);
    }
    return entries.sort((a, b) => a.event.at - b.event.at || a.id.localeCompare(b.id));
  }

  private async byRequest(requestId: string): Promise<LoggedAttentionEvent[]> {
    return this.matching([{ field: 'decision.reviewRequestId', value: requestId }]);
  }

  async find(id: string): Promise<LoggedAttentionEvent | undefined> {
    return (await this.core.readRecord<LoggedAttentionEvent>('records', PREFIX + id))?.value;
  }

  private async updateVersion(
    entry: Pick<LoggedAttentionEvent, 'id' | 'version'>,
    edit: (current: LoggedAttentionEvent) => LoggedAttentionEvent | undefined,
  ): Promise<boolean> {
    let applied = false;
    try {
      await this.core.updateRecord<LoggedAttentionEvent>('records', PREFIX + entry.id, current => {
        if (!current) throw new CoreRecordNotFoundError('records', PREFIX + entry.id);
        applied = false;
        if (current.id !== entry.id || current.version !== entry.version) return current;
        const next = edit(current);
        if (!next) return current;
        applied = true;
        return next;
      });
    } catch (error) {
      if (error instanceof CoreRecordNotFoundError) return false;
      throw error;
    }
    return applied;
  }

  /** A decision only owns the exact event version read by the inference. */
  async decide(entry: LoggedAttentionEvent, decision: AttentionDecision, now = Date.now()): Promise<boolean> {
    return this.updateVersion(entry, current => {
      if (current.status !== 'new') return undefined;
      const status: AttentionStatus = decision.outcome === 'drop' && !decision.todo ? 'done' : 'decided';
      const decidedAt = decision.decidedAt ?? now;
      return {
        ...current,
        status,
        decidedAt,
        ...(status === 'done' ? { doneAt: decidedAt } : {}),
        decision,
      };
    });
  }

  /** Once a decision's todo is applied, strip it so it can never be re-added; drop entries become done. */
  async completeTodo(entry: LoggedAttentionEvent, now = Date.now()): Promise<boolean> {
    return this.updateVersion(entry, current => {
      if (!current.decision?.todo) return undefined;
      const { todo: _todo, ...decision } = current.decision;
      const status: AttentionStatus = decision.outcome === 'drop' ? 'done' : current.status;
      return {
        ...current,
        status,
        ...(status === 'done' ? { doneAt: current.doneAt ?? now } : {}),
        decision,
      };
    });
  }

  /** Retire an older open/decided update once a newer version of the same subject supersedes it. */
  async supersede(entry: Pick<LoggedAttentionEvent, 'id' | 'version'>, now = Date.now()): Promise<boolean> {
    return this.updateVersion(entry, current => {
      if (current.status === 'done' || current.decision?.todo || current.decision?.delivery) return undefined;
      return {
        ...current,
        status: 'done',
        decidedAt: current.decidedAt ?? now,
        doneAt: now,
        decision: { ...(current.decision ?? {}), outcome: 'drop' },
      };
    });
  }

  /** Only the exact version offered to Home may be acknowledged or deferred. */
  async finishReview(entry: Pick<LoggedAttentionEvent, 'id' | 'version'>, requestId: string,
    reportedText: string | undefined, reviewAfter: number | undefined, now: number, reportSubject?: string, dropUncovered = false): Promise<void> {
    await this.updateVersion(entry, current => {
      if (current.status !== 'decided' || !current.decision || current.decision.outcome === 'drop') return;
      if (current.decision.delivery && current.decision.delivery.requestId !== requestId) return;
      const { delivery: _delivery, reviewAfter: _after, ...decision } = current.decision;
      if (reportedText) {
        return { ...current, status: 'done', doneAt: now, decision: { ...decision, outcome: 'report', reviewRequestId: requestId, reportedText, ...(reportSubject ? { reportSubject } : {}) } };
      }
      if (dropUncovered || (reviewAfter === undefined && decision.reviewedAt !== undefined)) {
        return { ...current, status: 'done', doneAt: now, decision: { ...decision, outcome: 'drop', reviewedAt: now, reviewRequestId: requestId } };
      }
      return { ...current, decision: { ...decision, outcome: decision.outcome === 'later' ? 'later' : 'report', reviewedAt: now, reviewAfter } };
    });
  }

  async markAlertedEntry(id: string, at: number): Promise<boolean> {
    let applied = false;
    try {
      await this.core.updateRecord<LoggedAttentionEvent>('records', PREFIX + id, current => {
        if (!current || !current.decision) throw new CoreRecordNotFoundError('records', PREFIX + id);
        applied = false;
        if (current.decision.alertedAt !== undefined) return current;
        applied = true;
        return { ...current, decision: { ...current.decision, alertedAt: at } };
      });
    } catch (error) {
      if (error instanceof CoreRecordNotFoundError) return false;
      throw error;
    }
    return applied;
  }

  async markAlerted(requestId: string, at: number): Promise<number> {
    if (!requestId) return 0;
    const matched = await this.byRequest(requestId);
    let count = 0;
    for (const entry of matched) {
      if (await this.markAlertedEntry(entry.id, at)) count++;
    }
    return count;
  }

  async recordReaction(id: string, reaction: AttentionReaction): Promise<boolean> {
    const found = await this.core.readRecord<LoggedAttentionEvent>('records', PREFIX + id);
    if (!found?.value.decision) return false;
    let applied = false;
    const suffix = `; user reaction: ${reaction.kind}${reaction.text ? ` (${reaction.text.replace(/[\r\n]+/gu, ' ').slice(0, 120)})` : ''}`;
    try {
      await this.core.updateRecord<LoggedAttentionEvent>('records', PREFIX + id, current => {
        if (!current || !current.decision) throw new CoreRecordNotFoundError('records', PREFIX + id);
        applied = false;
        if (current.decision.outcome === 'report' && !current.decision.reportedText) return current;
        const existing = current.decision.reaction;
        if (existing && (existing.kind !== 'ignored' || reaction.kind === 'ignored')) return current;
        applied = true;
        const strippedLine = current.event.line.replace(/;\s*user reaction:\s*(?:dismissed|opened|ignored)(?:\s*\([^)]*\))?$/u, '');
        const updatedLine = `${strippedLine}${suffix}`.slice(0, 1000);
        return {
          ...current,
          status: 'done',
          doneAt: current.doneAt ?? reaction.at,
          version: current.version + 1,
          event: { ...current.event, line: updatedLine },
          decision: { ...current.decision, reaction },
        };
      });
    } catch (error) {
      if (error instanceof CoreRecordNotFoundError) return false;
      throw error;
    }
    return applied;
  }

  async recordReactionByRequest(requestId: string, reaction: AttentionReaction): Promise<number> {
    if (!requestId) return 0;
    const matched = await this.byRequest(requestId);
    let count = 0;
    for (const entry of matched) {
      if (await this.recordReaction(entry.id, reaction)) count++;
    }
    return count;
  }

  /** Record `ignored` on delivered alerts the user has not opened within a reasonable window. */
  async expireUnopenedAlerts(now: number, unopenedMs = ATTENTION_UNOPENED_MS): Promise<number> {
    let count = 0;
    for (const entry of await this.matching([
      { field: 'decision.outcome', op: 'in', value: ['now', 'report'] },
      { field: 'decision.reaction.kind', value: undefined },
      { field: 'decision.alertedAt', op: 'lte', value: now - unopenedMs },
    ])) {
      const alertedAt = entry.decision?.alertedAt;
      if (typeof alertedAt === 'number' && now - alertedAt >= unopenedMs) {
        if (await this.recordReaction(entry.id, { kind: 'ignored', at: now })) count++;
      }
    }
    return count;
  }

  /** Recent reaction entries not yet consolidated into nightly user preferences. */
  async unreviewedReactions(limit = 20): Promise<LoggedAttentionEvent[]> {
    const matched = await this.matching([
      { field: 'decision.reaction.kind', op: 'ne', value: undefined },
    ]);
    return matched
      .filter(entry => Boolean(entry.decision?.reaction && entry.decision.reaction.reviewedAt === undefined))
      .sort((a, b) => (a.decision!.reaction!.at - b.decision!.reaction!.at) || a.id.localeCompare(b.id))
      .slice(-limit);
  }

  /** Mark reaction entries reviewed after nightly consolidation succeeds, without masking a concurrent reaction upgrade. */
  async acknowledgeReactions(entries: readonly Pick<LoggedAttentionEvent, 'id' | 'version'>[], now: number, signal: AbortSignal): Promise<number> {
    let count = 0;
    for (const item of entries) {
      let acked = false;
      await this.updateVersion(item, current => {
        signal.throwIfAborted();
        if (!current.decision?.reaction || current.decision.reaction.reviewedAt !== undefined) return;
        acked = true;
        return {
          ...current,
          decision: {
            ...current.decision,
            reaction: { ...current.decision.reaction, reviewedAt: now },
          },
        };
      });
      if (acked) count++;
    }
    return count;
  }

  /** Expire routine dropped items after 24h, stale candidates/handoffs after 14d, and reported history after 30d. */
  async prune(now: number, options: { limit?: number; signal?: AbortSignal } = {}): Promise<number> {
    let remaining = options.limit ?? Infinity;
    let removed = 0;
    const removeWhere = async <T>(prefix: string, expired: (value: T, key: string) => boolean | Promise<boolean>) => {
      if (remaining <= 0) return;
      const candidates: { key: string; revision: string }[] = [];
      for await (const row of this.core.scanRecords<T>('records', { prefix })) {
        options.signal?.throwIfAborted();
        if (await expired(row.value, row.key)) {
          candidates.push({ key: row.key, revision: row.revision });
          if (candidates.length >= remaining) break;
        }
      }
      for (let i = 0; i < candidates.length; i++) {
        options.signal?.throwIfAborted();
        if (i > 0 && i % 16 === 0) await new Promise<void>(r => setTimeout(r, 5));
        const row = candidates[i]!;
        try {
          await this.core.deleteRecord('records', row.key, { expectedRevision: row.revision });
          removed++;
          if (Number.isFinite(remaining)) remaining--;
        } catch (error) {
          if (!(error instanceof RevisionConflictError)) throw error;
        }
      }
    };
    await removeWhere<LoggedAttentionEvent>(PREFIX, entry => !entry || typeof entry.id !== 'string' || !validAttentionEvent(entry.event)
      || (isRoutineDroppedEntry(entry) && now - (entry.doneAt ?? entry.openedAt) >= ATTENTION_DROP_KEEP_MS)
      || (entry.status === 'new' && entry.event.caller === 'user' && now - entry.openedAt >= ATTENTION_DROP_KEEP_MS)
      || ((entry.status === 'new'
        || entry.status === 'decided' && entry.decision?.outcome === 'drop'
        || entry.status === 'done' && (entry.event.caller === 'user' || (typeof entry.event?.object?.space === 'string' && entry.event.object.space.startsWith('handoff:'))))
        && now - (entry.doneAt ?? entry.openedAt) >= ATTENTION_KEEP_MS)
      || (entry.status === 'decided' && typeof entry.decision?.reviewedAt === 'number' && now - entry.decision.reviewedAt >= ATTENTION_KEEP_MS)
      || (entry.status === 'done' && now - (entry.doneAt ?? entry.openedAt) >= ATTENTION_HARD_KEEP_MS));
    await removeWhere<SourceHead | RecordSourceHead>(SOURCE_PREFIX, async (head, key) => {
      if (!head || typeof head.at !== 'number') return true;
      if (now - head.at < ATTENTION_KEEP_MS) return false;
      if (key.startsWith(SOURCE_PREFIX + 'record:')) {
        const entryId = (head as RecordSourceHead).entryId;
        return !entryId || !(await this.core.readRecord('records', PREFIX + entryId));
      }
      const source = key.slice(SOURCE_PREFIX.length);
      for await (const _row of this.core.scanRecords('records', { prefix: `${PREFIX}${source}:` })) return false;
      return true;
    });
    await removeWhere<{ startedAt?: number; finishedAt?: number }>(ATTENTION_RUN_PREFIX, run => {
      const at = run?.finishedAt ?? run?.startedAt;
      return typeof at !== 'number' || now - at >= ATTENTION_KEEP_MS;
    });
    await removeWhere<{ at?: number }>(HOME_BRIEFING_RECEIPT_PREFIX, briefing =>
      typeof briefing?.at !== 'number' || now - briefing.at >= ATTENTION_KEEP_MS);
    return removed;
  }
}
