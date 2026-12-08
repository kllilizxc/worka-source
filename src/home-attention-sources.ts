import { setTimeout as sleep } from 'node:timers/promises';
import { parseWorkbenchHref } from '@dsh-workbench/runtime';
import type { CoreStore } from './core/store';
import type { ExecutionRef, RecordChange } from './core/types';
import type { HarnessAdapter } from './harness';
import { HomeAttentionLog, type AttentionDecision, type AttentionEvent, type AttentionIssue, type AttentionPointer } from './home-attention-log';
import { activeHomeDesktop } from './home-settings';
import { readableExecutableContract } from './note-capabilities';
import { homeAuthoredNotificationOwner, plainSummary } from './notification-semantics';
import type { SkillConnectionBinding } from './skill-connection-bindings';
import type { SkillConnectionEventFilter, SkillConnectionRecord, SkillConnectionSubscription } from './skill-connection-model';
import { atPointer } from './skill-events';

export const ATTENTION_QUEUE_LIMIT = 512;
// Keep the existing consumer identity and its durable cursor.
const OUTCOME_CONSUMER = 'home-attention-schedule-outcomes';

const line = (value: unknown, limit = 200): string => {
  if (value === undefined || value === null) return '';
  const text = typeof value === 'string' ? value : JSON.stringify(value ?? '');
  return [...text.replace(/\s+/gu, ' ').trim()].slice(0, limit).join('');
};

const OPAQUE_TOKEN_RE = /^(?:session-[A-Za-z0-9_-]{16,}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|[0-9a-f]{24,}|!\d{10,})$/iu;

/** Schema-agnostic record digest: skips opaque hex/session machine tokens so titles, URLs, paths, and conclusions survive truncation. */
function summarizeRecordValue(value: unknown, limit = 320): string {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return line(value, limit);
  if (typeof value !== 'object') return line(value, limit);
  const parts: string[] = [];
  let chars = 0;
  const visit = (node: unknown, keyHint?: string, depth = 0) => {
    if (chars >= limit || depth > 4 || parts.length >= 16 || node === undefined || node === null) return;
    if (typeof node === 'string') {
      const cleaned = node.replace(/\s+/gu, ' ').trim();
      if (!cleaned || OPAQUE_TOKEN_RE.test(cleaned)) return;
      const snippet = [...cleaned].slice(0, 180).join('');
      const piece = keyHint ? `${keyHint}: ${snippet}` : snippet;
      parts.push(piece);
      chars += piece.length + 2;
      return;
    }
    if (Array.isArray(node)) {
      for (const item of node.slice(0, 6)) visit(item, keyHint, depth + 1);
      return;
    }
    if (typeof node === 'object') {
      for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
        if (k === 'view' || k === 'normalizedTitle' || k === 'position') continue;
        visit(v, k, depth + 1);
        if (chars >= limit || parts.length >= 16) break;
      }
    }
  };
  visit(value);
  if (!parts.length) return line(value, limit);
  return [...parts.join('; ')].slice(0, limit).join('');
}
type Row = Record<string, unknown>;
const row = (value: unknown): Row | undefined => value && typeof value === 'object' && !Array.isArray(value) ? value as Row : undefined;
const string = (value: unknown): string | undefined => typeof value === 'string' && value ? value : undefined;
const terminal = new Set(['completed', 'failed', 'cancelled', 'needs-input', 'ambiguous']);
type SourceEvent = AttentionEvent & { issue?: AttentionIssue; decision?: AttentionDecision };
const NON_ATTENTION_EXECUTION_PREFIXES = ['capture:', 'daydream:', 'inference:', 'chatbox-recommendation:', 'connection-script:', 'connection-event:', 'notice:', 'step:', 'host-continue:', 'home-attention-review:', 'home-briefing-review:', 'home-idle-ideas:'];

function isCandidateAcceptedHandoff(key: string, after: Row | undefined): boolean {
  if (!after || after.kind !== 'agent' || after.status !== 'accepted') return false;
  if (NON_ATTENTION_EXECUTION_PREFIXES.some(prefix => key.startsWith(prefix))) return false;
  return Boolean(string(after.sessionId)) && !after.connectionId;
}

function isAdmittedBackgroundHandoff(execSessionId: string, message: Row | undefined): boolean {
  const sourceSessionId = string(message?.sourceSessionId);
  return Boolean(sourceSessionId && sourceSessionId !== execSessionId && !message?.replyToRequestId && !message?.homeReplyExpected);
}

function scheduleIssue(execution: ExecutionRef | undefined): AttentionIssue | undefined {
  if (execution?.kind !== 'schedule' || !execution.scheduleId || typeof execution.scheduleTargetIdentity !== 'string') return;
  const state = execution.status === 'completed' ? 'resolved' : execution.status;
  if (!['failed', 'needs-input', 'ambiguous', 'resolved'].includes(state)) return;
  return { identity: JSON.stringify([execution.scheduleId, execution.scheduleTargetIdentity]),
    state: state as AttentionIssue['state'], changed: execution.changed === true || execution.scheduleManual === true,
    ...(typeof execution.scheduleSourceRevision === 'string' ? { sourceRevision: execution.scheduleSourceRevision } : {}),
    // A local no-change observation cannot prove an externally delegated
    // action had no distinct effect. Keep such failed receipts independent.
    repeatable: execution.changed === false && execution.externalId === undefined,
    ...(state === 'resolved' && execution.changed !== true ? { quiet: true } : {}) };
}

const safeWakeAt = (ts: number): number => Math.max(0, Math.min(Math.trunc(ts), Number.MAX_SAFE_INTEGER - 1));

/** Turns committed source changes into references through one ordered, bounded queue. */
export class HomeAttentionSources {
  private disposeStore?: () => void;
  private disposeTurns?: () => void;
  private queue: Promise<void> = Promise.resolve();
  private readonly stop = new AbortController();
  private readonly pending = new Set<Promise<void>>();
  private readonly slots: (() => void)[] = [];
  private closing = false;
  private paused = false;
  private readonly pausedChanges: RecordChange[] = [];
  private readonly pausedTurns: { sessionId: string; endSeq: number }[] = [];
  private pausedOutcomeSweep = false;
  private outcomeReady?: Promise<void>;
  private queuedOutcomeSweep?: () => Promise<void>;
  constructor(private readonly core: CoreStore, private readonly native: HarnessAdapter, private readonly log: HomeAttentionLog,
    private readonly onError: (error: unknown) => void = () => {},
    private readonly onRecordChange: (event: AttentionEvent) => Promise<void> = async () => {},
    private readonly onActionRecorded?: () => void) {}

  start(): void {
    if (this.closing || this.disposeStore) return;
    // The execution store commits this inbox with terminal receipts, so a
    // stopped Home observer can resume without rescanning/re-executing work.
    void this.registerOutcomes().catch(() => {});
    this.disposeStore = this.core.subscribe(async event => {
      const relevant = event.changes.filter(change =>
        (change.table === 'note_db' && change.key.includes('/$documents/') && change.key.includes('/r/'))
        || change.table === 'executions' && change.current
          && row(change.current.value)?.status !== row(change.previous?.value)?.status
        || change.table === 'run_events' && Array.isArray(change.current?.value)
          && change.current.value.some(item => row(item)?.stage === 'outcome')
        || change.table === 'notifications'
        || (change.table === 'records' && change.key.startsWith('skill-event:') && !change.previous && change.current));
      if (!relevant.length) return;
      if (this.paused) {
        for (const change of relevant) {
          if (change.table === 'run_events') this.pausedOutcomeSweep = true;
          else this.pausedChanges.push(change);
        }
        return;
      }
      for (let offset = 0; offset < relevant.length && !this.closing; offset += ATTENTION_QUEUE_LIMIT) {
        const batch = relevant.slice(offset, offset + ATTENTION_QUEUE_LIMIT);
        await Promise.all(batch.map(change => this.enqueueRecordChange(change)));
      }
    });
    this.disposeTurns = this.native.onTurnEnd((sessionId, endSeq) => {
      if (this.stop.signal.aborted) return;
      if (this.paused) {
        // A human turn and a machine-only turn must be classified separately on drain.
        this.pausedTurns.push({ sessionId, endSeq });
        return;
      }
      // The next turn can recover a failed capture, but there may be no next turn after shutdown.
      void this.enqueue(`session:${sessionId}`, () => this.turn(sessionId, endSeq), { retryOnClose: true });
    });
    void this.enqueueOutcomeSweep();
    void this.enqueue('executions:accepted', async () => {
      let cursor: string | undefined;
      do {
        const page = await this.core.queryExecutionMeta({ kind: 'agent', status: 'accepted', limit: 100, ...(cursor ? { cursor } : {}) });
        for (const item of page.rows) {
          if (!isCandidateAcceptedHandoff(item.key, item.value as unknown as Row)) continue;
          if (!isAdmittedBackgroundHandoff(item.value.sessionId ?? '', item.value.sessionMessage as Row | undefined)) continue;
          await this.retry(`executions:${item.key}`, async () => {
            const entries = await this.events({ table: 'executions', key: item.key, revision: item.revision, current: item, previous: undefined });
            for (let index = 0; index < entries.length; index++) {
              const { issue, decision, ...entry } = entries[index]!;
              await this.log.append(entry, JSON.stringify(['executions', item.key, '1', 'write', index]), decision, undefined, issue);
            }
          });
        }
        cursor = page.nextCursor;
      } while (cursor && !this.closing);
    });
    void this.enqueue('records:skill-event:*', async () => {
      for await (const entry of this.core.scanRecords<Row>('records', { prefix: 'skill-event:' })) {
        if (entry.value.attentionRecorded === true) continue;
        await this.retry(`records:${entry.key}`, () => this.publication(entry.key));
      }
    });
  }

  private enqueueRecordChange(change: RecordChange): Promise<void> {
    if (this.paused) {
      if (change.table === 'run_events') this.pausedOutcomeSweep = true;
      else this.pausedChanges.push(change);
      return Promise.resolve();
    }
    if (change.table === 'run_events') return this.enqueueOutcomeSweep();
    return this.enqueue(`${change.table}:${change.key}`, async () => {
      if (change.table === 'records') {
        await this.publication(change.key);
        return;
      }
      const run = change.table === 'executions' ? row(change.current?.value) : undefined;
      const handoffAdmitted = change.table === 'executions' && isCandidateAcceptedHandoff(change.key, run);
      if (run?.kind === 'agent' && run.sessionId && !handoffAdmitted) return; // The durable outcome inbox owns session results.
      const entries = await this.events(change);
      for (let index = 0; index < entries.length; index++) {
        const { issue, decision, ...entry } = entries[index]!;
        if (change.table === 'note_db') await this.onRecordChange(entry);
        if (change.table === 'note_db' && change.caller !== 'user') {
          if (!change.current) continue;
          if ('space' in entry.object && entry.object.space?.startsWith('collection:')) continue;
          if (change.previous && summarizeRecordValue(row(change.previous.value)?.value, 320) === summarizeRecordValue(row(change.current.value)?.value, 320)) continue;
        }
        if (change.table === 'note_db' && 'noteId' in entry.object && entry.object.noteId) {
          const note = (await this.core.getNote(entry.object.noteId))?.value;
          if (note?.archived || note?.followingPaused) continue;
        }
        const saved = await this.log.append(
          entry,
          JSON.stringify([change.table, change.key, handoffAdmitted ? '1' : change.revision, change.current ? 'write' : 'delete', index]),
          decision ?? (entry.caller === 'user' ? { outcome: 'drop' } : undefined), undefined, issue,
        );
        if (change.table === 'notifications' && row(change.current?.value)?.kind === 'action' && saved.status === 'new') {
          this.onActionRecorded?.();
        }
      }
    });
  }

  pause(): void {
    this.paused = true;
  }

  async parkSnapshot(): Promise<{ idle: boolean; nextWakeAt: number | null }> {
    const dirtyBuffered = this.pausedChanges.length > 0 || this.pausedTurns.length > 0 || this.pausedOutcomeSweep;
    if (this.pending.size > 0 || dirtyBuffered) {
      return { idle: false, nextWakeAt: dirtyBuffered ? safeWakeAt(Date.now()) : null };
    }
    const outcomes = typeof this.core.pendingOutcomes === 'function'
      ? await this.core.pendingOutcomes(OUTCOME_CONSUMER, 1)
      : [];
    if (outcomes.length > 0) {
      if (this.paused) this.pausedOutcomeSweep = true;
      return { idle: false, nextWakeAt: safeWakeAt(Date.now()) };
    }
    const recheckedDirty = this.pausedChanges.length > 0 || this.pausedTurns.length > 0 || this.pausedOutcomeSweep;
    return {
      idle: this.pending.size === 0 && !recheckedDirty,
      nextWakeAt: recheckedDirty ? safeWakeAt(Date.now()) : null,
    };
  }

  resume(): void {
    if (!this.paused) return;
    this.paused = false;
    if (this.closing || this.stop.signal.aborted) {
      this.pausedChanges.length = 0;
      this.pausedTurns.length = 0;
      this.pausedOutcomeSweep = false;
      return;
    }
    const sweep = this.pausedOutcomeSweep;
    const changes = this.pausedChanges.splice(0);
    this.pausedOutcomeSweep = false;
    if (sweep) void this.enqueueOutcomeSweep();
    for (const change of changes) {
      void this.enqueueRecordChange(change);
    }
    this.enqueuePausedTurns();
  }

  private enqueuePausedTurns(): void {
    for (const { sessionId, endSeq } of this.pausedTurns) {
      void this.enqueue(`session:${sessionId}`, () => this.turn(sessionId, endSeq), { retryOnClose: true });
    }
    this.pausedTurns.length = 0;
  }

  private registerOutcomes(): Promise<void> {
    return this.outcomeReady ??= this.core.registerOutcomeConsumer(OUTCOME_CONSUMER).catch(error => {
      this.outcomeReady = undefined;
      throw error;
    });
  }

  private async enqueueOutcomeSweep(): Promise<void> {
    if (this.paused) {
      this.pausedOutcomeSweep = true;
      return;
    }
    if (this.queuedOutcomeSweep) return;
    const sweep = () => {
      // Release on dequeue so a commit racing the final empty read can enqueue
      // one follow-up. A retry must leave any newer queued sweep intact.
      if (this.queuedOutcomeSweep === sweep) this.queuedOutcomeSweep = undefined;
      return this.consumeOutcomes();
    };
    this.queuedOutcomeSweep = sweep;
    return this.enqueue(OUTCOME_CONSUMER, sweep);
  }

  private async consumeOutcomes(): Promise<void> {
    await this.registerOutcomes();
    for (;;) {
      const outcomes = await this.core.pendingOutcomes(OUTCOME_CONSUMER, 128);
      if (!outcomes.length) return;
      for (const outcome of outcomes) {
        const current = await this.core.getExecutionMeta(outcome.runId);
        if (!current) continue;
        const worker = current.value.kind === 'agent' && Boolean(current.value.sessionId);
        if (!worker && current.value.kind !== 'schedule') continue;
        const change: RecordChange = { table: 'executions', key: current.key, revision: current.revision, current, previous: undefined };
        const entries = await this.events(change);
        for (let index = 0; index < entries.length; index++) {
          const { issue, decision, ...event } = entries[index]!;
          if (!worker && !issue) continue;
          await this.log.append(event, JSON.stringify([worker ? 'session-outcomes' : 'executions', current.key, worker ? String(outcome.seq) : current.revision, 'write', index]),
            decision, undefined, issue);
        }
      }
      await this.core.acknowledgeOutcomes(OUTCOME_CONSUMER, outcomes);
    }
  }

  async close(): Promise<void> {
    this.disposeTurns?.(); this.disposeTurns = undefined;
    this.enqueuePausedTurns();
    this.stop.abort();
    for (const release of this.slots.splice(0)) release();
    await this.core.drainSubscriptions?.();
    await Promise.all([...this.pending]);
    this.closing = true;
    this.disposeStore?.(); this.disposeStore = undefined;
    await this.queue;
  }

  private async enqueue(key: string, operation: () => Promise<void>, options?: { retryOnClose: true }): Promise<void> {
    while (this.pending.size >= ATTENTION_QUEUE_LIMIT && !this.stop.signal.aborted)
      await new Promise<void>(resolve => this.slots.push(resolve));
    if (this.closing) return;
    const task = this.queue.then(() => this.retry(key, operation, options?.retryOnClose));
    this.queue = task;
    this.pending.add(task);
    void task.finally(() => { this.pending.delete(task); this.slots.shift()?.(); });
  }

  private async retry(key: string, operation: () => Promise<void>, retryOnClose = false): Promise<void> {
    const signal = retryOnClose ? undefined : this.stop.signal;
    let delay = 25;
    for (let attempt = 1; attempt <= 5; attempt++) {
      try { await operation(); return; }
      catch (error) {
        if (signal?.aborted) return;
        if (attempt === 5) {
          try { this.onError(new Error(`Attention source ${key} skipped after ${attempt} attempts: ${String(error)}`)); } catch {}
          return;
        }
        try { await sleep(delay, undefined, { signal }); } catch { return; }
        delay = Math.min(delay * 2, 1_000);
      }
    }
  }

  private async events(change: RecordChange): Promise<SourceEvent[]> {
    const before = row(change.previous?.value), after = row(change.current?.value);
    const value = after ?? before;
    const at = change.current?.updatedAt ?? Date.now();
    const caller = change.caller ? { caller: change.caller } : {};
    if (change.table === 'notifications' && after) {
      const k = string(after.key) ?? change.key;
      const sourceExecId = string(after.sourceExecutionId);
      const dismissed = Boolean((after.archivedAt && !before?.archivedAt)
        || (after.clearedAt && !before?.clearedAt)
        || (after.resolved && !before?.resolved)
        || (after.resolvedAt && !before?.resolvedAt));
      const opened = !dismissed && (after.unread === false || Boolean(after.readAt)) && before?.unread !== false && !before?.readAt;
      if (k.startsWith('schedule-review:') && dismissed && string(after.sourceScheduleId)) {
        const scheduleId = string(after.sourceScheduleId)!;
        const executionId = sourceExecId ?? k.slice('schedule-review:'.length);
        const schedule = (await this.core.getSchedule(scheduleId))?.value;
        const released = after.resolved === true || Boolean(after.clearedAt)
          && (schedule?.dispatch?.status !== 'ambiguous' || schedule.dispatch.executionId !== executionId);
        const issue = released ? scheduleIssue((await this.core.getExecution(executionId))?.value) : undefined;
        if (issue) return [{ object: { executionId, scheduleId,
          ...(string(after.sourceNoteId) ? { noteId: string(after.sourceNoteId) } : {}), space: `schedule-issue:${issue.identity}` },
          line: 'Schedule review released by its owner', at, issue: { ...issue, state: 'resolved', quiet: true },
          decision: { outcome: 'drop' } }];
      }
      if (k.startsWith('home-attention:')) {
        const entryId = k.slice('home-attention:'.length);
        const createdUnread = after.unread !== false && !after.readAt && !after.archivedAt && !after.clearedAt && !after.resolved && !after.resolvedAt
          && (!before || before.occurrenceId !== after.occurrenceId);
        if (createdUnread) await this.log.markAlertedEntry(entryId, at);
        if (dismissed || opened) {
          await this.log.recordReaction(entryId, { kind: dismissed ? 'dismissed' : 'opened', at });
        }
        return [];
      }
      const homeOwner = await homeAuthoredNotificationOwner(this.core, {
        key: k,
        notificationSessionId: string(after.notificationSessionId),
        sourceSessionId: string(after.sourceSessionId),
      });
      if (homeOwner || (k.startsWith('session-reply:') && sourceExecId?.startsWith('home-attention-review:'))) {
        if (sourceExecId) {
          const createdUnread = after.unread !== false && !after.readAt && !after.archivedAt && !after.clearedAt && !after.resolved && !after.resolvedAt
            && (!before || before.occurrenceId !== after.occurrenceId);
          if (createdUnread) await this.log.markAlerted(sourceExecId, at);
          if (dismissed || opened) {
            await this.log.recordReactionByRequest(sourceExecId, { kind: dismissed ? 'dismissed' : 'opened', at });
          }
        }
        return [];
      }
      if (!after.resolved && !after.resolvedAt && !after.clearedAt && !after.archivedAt && !after.readAt && after.unread !== false && !after.quietDelivery
        && Boolean(after.occurrenceId)
        && (!before || before.occurrenceId !== after.occurrenceId || Boolean(before.resolved || before.resolvedAt || before.clearedAt || before.archivedAt))) {
        const rawExecId = string(after.sourceExecutionId);
        const executionId = (rawExecId && !rawExecId.startsWith('notice:') ? rawExecId : undefined)
          ?? (k.startsWith('schedule-review:') ? k.slice('schedule-review:'.length) : undefined);
        const scheduleId = string(after.sourceScheduleId);
        const target = row(after.target);
        const href = string(after.href);
        const parsedHref = href?.startsWith('/') ? parseWorkbenchHref(href) : undefined;
        const noteId = string(after.sourceNoteId)
          ?? (target?.type === 'note' ? string(target.id) : undefined)
          ?? parsedHref?.noteId;
        const itemId = string(after.sourceTaskId);
        const connectionId = string(after.sourceConnectionId)
          ?? (target?.type === 'connection' ? string(target.id) : undefined);
        const targetSessionId = target?.type === 'conversation' ? string(target.id) : undefined;
        const sessionId = string(after.sourceSessionId)
          ?? (targetSessionId && targetSessionId !== string(after.notificationSessionId) ? targetSessionId : undefined)
          ?? parsedHref?.sessionId;
        if (sessionId && (await this.core.getSession(sessionId))?.value.setupConnection) return [];
        if (executionId && NON_ATTENTION_EXECUTION_PREFIXES.some(p => executionId.startsWith(p))) return [];
        const sourceExec = executionId ? (await this.core.getExecutionMeta(executionId))?.value : undefined;
        const issue = sourceExec?.kind === 'schedule' && executionId
          ? scheduleIssue((await this.core.getExecution(executionId))?.value) : undefined;
        if (sourceExec?.sessionId && sourceExec.sessionMessage?.sourceSessionId === sourceExec.sessionId) return [];
        if (sourceExec?.sessionMessage?.homeReplyExpected) return [];
        if (sessionId && after.kind !== 'action' && await activeHomeDesktop(this.core, sessionId)
          && (!sourceExec || sourceExec.callerKind === 'user' || sourceExec.humanInput === true)) return [];
        const title = line(after.title, 80);
        const summary = line(after.summary ?? plainSummary(string(after.body) ?? ''), 220);
        const baseText = title && summary && title !== summary
          ? `${title}: ${summary}`
          : summary || title || k;
        const defaultNoteHref = noteId ? `/notes/${encodeURIComponent(noteId)}/` : undefined;
        const defaultSessionHref = sessionId ? `/~/session/${encodeURIComponent(sessionId)}` : undefined;
        const hrefHint = href && href !== defaultNoteHref && href !== defaultSessionHref
          ? ` (${line(href, 120)})`
          : '';
        const validExecutionId = sourceExec || k.startsWith('schedule-review:') ? executionId : undefined;
        const object: AttentionPointer = validExecutionId || scheduleId
          ? { executionId: validExecutionId ?? scheduleId!, ...(sessionId ? { sessionId } : {}), ...(noteId ? { noteId } : {}), ...(scheduleId ? { scheduleId } : {}) }
          : noteId && itemId
            ? { noteId, itemId }
            : sessionId
              ? { sessionId, ...(noteId ? { noteId } : {}) }
              : noteId
                ? { noteId }
                : connectionId
                  ? { connectionId, threadId: string(after.occurrenceId) ?? k }
                  : { executionId: k };
        return [{
          object: issue ? { ...object, space: `schedule-issue:${issue.identity}` } : object,
          line: `${baseText}${hrefHint}`.slice(0, 1000),
          at,
          ...(issue ? { issue } : {}),
        }];
      }
      return [];
    }
    if (change.table === 'note_db') {
      const noteId = string(value?.owner), itemId = string(value?.id), collection = string(value?.collection);
      if (!noteId || !itemId) return [];
      const note = (await this.core.getNote(noteId))?.value;
      const contract = note ? readableExecutableContract(note) : undefined;
      const routable = !contract || Boolean(collection && contract.records?.some(source => source.collection === collection));
      const object: AttentionPointer = routable
        ? { noteId, itemId }
        : { noteId, space: `collection:${collection ?? 'item'}:${itemId}` };
      const afterText = summarizeRecordValue(value?.value, 320);
      const beforeText = change.caller === 'user' && before && after ? summarizeRecordValue(before.value, 180) : '';
      const details = beforeText && beforeText !== summarizeRecordValue(after?.value, 180)
        ? `${afterText} (before user edit: ${beforeText})`
        : afterText;
      return [{ object, line: `${line(note?.name) || noteId}: ${after ? before ? 'updated' : 'added' : 'removed'} ${line(collection) || 'item'}${details ? `: ${details}` : ''}`.slice(0, 1000), at, ...caller }];
    }
    if (change.table === 'executions' && after && isCandidateAcceptedHandoff(change.key, after)) {
      const full = (await this.core.getExecution(change.key))?.value;
      if (full?.callerKind === 'schedule' && full.scheduleId) return [];
      const execSessionId = string(full?.sessionId ?? after.sessionId);
      const message = row(full?.sessionMessage ?? after.sessionMessage);
      if (!execSessionId || !isAdmittedBackgroundHandoff(execSessionId, message)) return [];
      const targetSession = (await this.core.getSession(execSessionId))?.value;
      if (!targetSession || targetSession.archived || targetSession.scope === 'workspace' || targetSession.purpose
        || targetSession.setupConnection || targetSession.skillConnectionId) return [];
      if (await activeHomeDesktop(this.core, execSessionId)) return [];
      const sourceSessionId = string(message?.sourceSessionId);
      const sourceSession = sourceSessionId ? (await this.core.getSession(sourceSessionId))?.value : undefined;
      const connection = sourceSession?.skillConnectionId
        ? (await this.core.readRecord<{ name?: string }>('connections', sourceSession.skillConnectionId))?.value
        : undefined;
      const originLabel = line(connection?.name || sourceSession?.title, 60);
      const targetLabel = line(targetSession.title, 80);
      const header = originLabel && targetLabel && originLabel !== targetLabel
        ? `${originLabel} → ${targetLabel}`
        : targetLabel || originLabel;
      const rawPrompt = string(row(full?.input)?.content);
      const plainPrompt = rawPrompt ? rawPrompt.replace(/\[([^\]]+)\]\([^)]+\)/gu, '$1') : undefined;
      const detail = line(plainPrompt || full?.summary || after.summary, 420);
      const description = header && detail && header !== detail ? `${header}: ${detail}` : header || detail || 'Work';
      const noteId = string(full?.noteId ?? after.noteId);
      return [{ object: { executionId: change.key, ...(noteId ? { noteId } : {}) }, line: `${description}: accepted`.slice(0, 1000), at }];
    }
    if (change.table === 'executions' && after && terminal.has(String(after.status))) {
      if (NON_ATTENTION_EXECUTION_PREFIXES.some(p => change.key.startsWith(p)) || after.scheduleId === 'workbench:daydream') return [];
      const full = (await this.core.getExecution(change.key))?.value;
      if ((full?.kind === 'action' || change.key.startsWith('command:')) && String(after.status) === 'completed') return [];
      const issue = scheduleIssue(full);
      // Child outcomes belong to the schedule's durable receipt. Native input
      // requests keep their independent notification/interaction source.
      if (full?.kind !== 'schedule' && full?.callerKind === 'schedule' && full.scheduleId) return [];
      if (full?.kind === 'schedule' && after.status === 'completed' && (row(full.result)?.outcome === 'skipped' || !issue && full.changed !== true)) return [];
      const execSessionId = string(full?.sessionId ?? after.sessionId);
      if (execSessionId && full?.sessionMessage?.sourceSessionId === execSessionId) return [];
      let isHomeSession = false;
      if (execSessionId) {
        const execSession = (await this.core.getSession(execSessionId))?.value;
        // Setup has its own conversation and note status, including failures.
        if (execSession?.setupConnection) return [];
        if (execSession?.skillConnectionId && String(after.status) === 'completed' && full?.callerKind !== 'user' && !full?.humanInput) return [];
        isHomeSession = Boolean(await activeHomeDesktop(this.core, execSessionId));
        // Home's non-failed turn is already displayed in Home and recorded as an echo by the turn source.
        if (String(after.status) !== 'failed' && isHomeSession) return [];
      }
      if (full?.sessionMessage?.homeReplyExpected) return [];
      const directUserAction=full?.kind==='action' && (full.callerKind==='user' || full.callerKind==='iframe');
      const noteId = string(full?.noteId ?? after.noteId);
      if (noteId && !directUserAction) {
        const targetNote = (await this.core.getNote(noteId))?.value;
        if (targetNote?.archived || targetNote?.followingPaused) return [];
      }
      const resultText = row(full?.result)?.text;
      const plainResult = typeof resultText === 'string' ? resultText.replace(/\[([^\]]+)\]\([^)]+\)/gu,'$1') : undefined;
      const result = plainResult && plainResult.length > 480
        ? plainResult.slice(0, 220) + ' … ' + plainResult.slice(-240) : plainResult ?? full?.result;
      const rawTitle=full?.summary || after.summary;
      const trimmedTitle = typeof rawTitle === 'string' ? rawTitle.trimStart() : '';
      const title = typeof rawTitle === 'string' && !(trimmedTitle.startsWith('[') || trimmedTitle.startsWith('{')) ? line(rawTitle, 80) : '';
      const detail=line(full?.error || after.error || result, 480);
      const description=title && detail && title!==detail ? `${title}: ${detail}` : title || detail || 'Work';
      const scheduleId = string(full?.scheduleId ?? after.scheduleId);
      const statusText = String(after.status);
      const directUserTurn = full?.humanInput === true && (isHomeSession || statusText !== 'failed')
        || isHomeSession && full?.callerKind === 'user';
      const eventLine = statusText === 'failed'
        ? `${title || scheduleId || 'Work'}: failed${detail ? `: ${detail}` : ''}`
        : `${description}: ${statusText}`;
      return [{ object: { executionId: change.key, ...(noteId ? { noteId } : {}), ...(scheduleId ? { scheduleId } : {}),
        ...(issue ? { space: `schedule-issue:${issue.identity}` } : {}) }, line: eventLine.slice(0, 1000), at,
        ...(issue ? { issue } : {}), ...((directUserAction || directUserTurn)?{caller:'user' as const}:caller) }];
    }
    return [];
  }

  private async claimedByExplicitConnection(value: Row): Promise<boolean> {
    if (value.caller === 'user' || value.origin === 'user') return false;
    const noteId = string(value.noteId), name = string(value.name);
    if (!noteId || !name || typeof this.core.listRecords !== 'function') return false;
    const note = (await this.core.getNote(noteId))?.value;
    if (note?.desktopId) {
      const desktop = (await this.core.readRecord<{ archived?: boolean; installing?: boolean }>('desktops', note.desktopId))?.value;
      if (desktop?.archived || desktop?.installing) return false;
    }
    const relations = await this.core.listRecords<SkillConnectionRecord>('connections', {
      where: rel => rel?.schemaVersion === 2 && !rel.archived && rel.enabled && !rel.defaultFollowUp,
    });
    for (const { value: rel } of relations) {
      const foundSub: SkillConnectionSubscription | undefined = rel.subscriptions.find((s: SkillConnectionSubscription) => s.noteId === noteId && s.events.includes(name));
      if (!foundSub) continue;
      if (foundSub.filters?.some((f: SkillConnectionEventFilter) => f.event === name && ('equals' in f ? atPointer(value.payload, f.pointer) !== f.equals : atPointer(value.payload, f.pointer) === f.notEquals))) continue;
      if (foundSub.boundEvents?.includes(name)) {
        const objectId = string(value.objectId);
        if (!objectId) continue;
        let bound = false;
        for await (const binding of this.core.scanRecords<SkillConnectionBinding>('records', { prefix: 'skill-binding:', filters: [{ field: 'connectionId', value: rel.id }] })) {
          if ((binding.value.source.noteId === noteId && binding.value.source.objectId === objectId)
            || (binding.value.target.noteId === noteId && binding.value.target.objectId === objectId)) {
            bound = true;
            break;
          }
        }
        if (!bound) continue;
      }
      return true;
    }
    return false;
  }

  private async publication(key: string): Promise<void> {
    const value = (await this.core.readRecord<Row>('records', key))?.value;
    if (!value || value.attentionRecorded === true) return;
    const entries = Array.isArray(value.attention) ? (value.attention as AttentionEvent[]).map(event=>value.caller==='user'?{...event,caller:'user' as const}:event) : await this.publicationEvents(value);
    const dropForDaytime = Boolean(value.sessionSource) || await this.claimedByExplicitConnection(value);
    for (let index=typeof value.attentionNextIndex==='number' ? value.attentionNextIndex : 0; index<entries.length; index++) {
      await this.log.append(
        entries[index]!,
        JSON.stringify(['publication',key,index]),
        dropForDaytime || entries[index]!.caller === 'user' ? { outcome: 'drop' } : undefined,
      );
    }
    await this.core.updateRecord<Row>('records',key,current => {
      if (!current) throw Error(`Published source disappeared: ${key}`);
      const {attention:_attention,attentionNextIndex:_next,...record} = current;
      return {...record,attentionRecorded:true};
    });
  }

  private async publicationEvents(value: Row): Promise<AttentionEvent[]> {
    const noteId=string(value.noteId), name=string(value.name);
    if (!noteId || !name || typeof value.occurredAt!=='number') return [];
    const payload=row(value.payload), threadId=string(payload?.threadId), messages=payload?.messages;
    const caller=value.caller==='user' ? {caller:'user' as const} : {};
    if (threadId && Array.isArray(messages) && messages.length && messages.every(message=>{
      const item=row(message);return !!item && !!string(item.sender) && typeof item.text==='string';
    })) {
      const desktopId=(await this.core.getNote(noteId))?.value.desktopId;
      return messages.map(message=>{
        const item=row(message)!;
        const handling=string(item.handling ?? item.connectionHandling);
        return {object:{connectionId:noteId,threadId,...(desktopId?{desktopId}:{})},
          line:`${line(threadId)}: ${line(item.sender)}: ${line(item.text)}${handling ? `; ${line(threadId)}: connection: ${line(handling, 160)}` : ''}`.slice(0,1000),at:value.occurredAt as number,...caller};
      });
    }
    if (threadId && (name === 'thread.handled' || name === 'messages.handled')) {
      const note=(await this.core.getNote(noteId))?.value;
      const desktopId=note?.desktopId;
      const noteLabel=line(note?.name, 40);
      const threadLabel=line(payload?.title ?? threadId, 80);
      const header=noteLabel && threadLabel && noteLabel !== threadLabel ? `${noteLabel} · ${threadLabel}` : threadLabel || noteLabel || line(threadId, 80);
      const reason=line(payload?.reason ?? payload?.summary ?? payload?.action ?? payload?.status ?? payload, 420);
      const reply=line(payload?.replySuggestion, 360);
      const href=line(payload?.href, 160);
      const details=[reason, ...(reply && !reason.includes(reply) ? [`推荐回复：${reply}`] : [])].filter(Boolean).join(' · ');
      return [{object:{connectionId:noteId,threadId,...(desktopId?{desktopId}:{})},
        line:`${header}: connection: ${details}${href && !details.includes(href) ? ` (${href})` : ''}`.slice(0,1000),at:value.occurredAt as number,...caller}];
    }
    const itemId=string(value.objectId);
    const object={noteId,...(itemId?{itemId}:{})};
    const details=line(value.payload);
    return [{object,line:`${name}${details ? `: ${details}` : ''}`.slice(0,1000),at:value.occurredAt,...caller}];
  }

  private async turn(sessionId: string, endSeq: number): Promise<void> {
    const session = (await this.core.getSession(sessionId))?.value;
    const parentId = session?.parentSessionId ?? (session as { parentId?: string } | undefined)?.parentId;
    if (!session || session.scope === 'workspace' || Boolean(session.purpose) || Boolean(parentId)) return;
    const key = `home:attention:cursor:${sessionId}`;
    const cursorRow = await this.core.readRecord<{lastMessageId?:string;afterSeq?:number;offset?:number}>('records', key);
    const cursor = cursorRow?.value;
    const { source, hasHumanMessage, afterSeq: resolvedAfterSeq, throughSeq } = await this.native.memoryInput(sessionId, {
      captureAfter: cursor?.lastMessageId,
      captureAfterSeq: cursor?.afterSeq,
      captureOffset: cursor?.offset,
      captureThroughSeq: endSeq,
    });
    if (!source) {
      if (throughSeq !== cursor?.afterSeq) await this.core.writeRecord('records', key, { ...cursor, afterSeq: throughSeq }, { expectedRevision: cursorRow?.revision ?? null });
      return;
    }
    const noteId = session.noteId;
    const note = noteId ? (await this.core.getNote(noteId))?.value : undefined;
    const desktopId = session.desktopId ?? note?.desktopId;
    const recent = await this.native.recentMessages?.(sessionId, 6).catch(() => []) ?? [];
    const lastAssistant = recent.findLast(m => m.role === 'assistant');
    let preview = lastAssistant?.text ? line(plainSummary(lastAssistant.text), 180) : '';
    if (!preview) preview = line(session.lastReplyPreview, 180);
    const desktop = desktopId ? (await this.core.readRecord<{ homeSessionId?: string }>('desktops', desktopId))?.value : undefined;
    const lastExec = session.lastRequestId ? (await this.core.getExecutionMeta(session.lastRequestId))?.value : undefined;
    const isHomeSession = desktop?.homeSessionId === sessionId || Boolean(await activeHomeDesktop(this.core, sessionId));
    const isSelfAddressed = Boolean(lastExec && lastExec.sessionMessage?.sourceSessionId === sessionId);
    const isSyntheticReview = Boolean(session.lastRequestId && NON_ATTENTION_EXECUTION_PREFIXES.some(p => session.lastRequestId!.startsWith(p)));
    const isHomeEcho = isHomeSession && (session.lastTurnStatus !== 'failed' || isSelfAddressed || isSyntheticReview);
    const isDirectSetup = !!session.setupConnection;
    const isHomeDelegated = Boolean(lastExec?.sessionMessage?.homeReplyExpected) && session.lastTurnStatus !== 'failed';
    const isScheduled = lastExec?.callerKind === 'schedule' && Boolean(lastExec.scheduleId);
    const directUserTurn = !isHomeEcho && !isHomeDelegated && !isDirectSetup
      && (isHomeSession
        ? (lastExec?.callerKind === 'user' || lastExec?.humanInput === true)
        : ((lastExec?.humanInput === true || (!lastExec && session.lastReplyOrigin === 'user')) && session.lastTurnStatus !== 'failed'));
    const isSkillCoordinatorTurn = Boolean(session.skillConnectionId) && !directUserTurn && session.lastTurnStatus !== 'failed';
    const now = Date.now();
    const event: AttentionEvent = { object: { sessionId, firstMessageId: source.firstMessageId, lastMessageId: source.lastMessageId,
      count: source.count, ...(source.startOffset === undefined ? {} : { startOffset: source.startOffset }),
      ...(hasHumanMessage === undefined ? {} : { hasHumanMessage }),
      ...(noteId ? { noteId } : {}), ...(desktopId ? { desktopId } : {}) },
      line: `Conversation ${line(session.title) || sessionId}: ${source.count} new messages${preview ? `: ${preview}` : ''}`.slice(0, 1000),
      at: now, ...(directUserTurn ? { caller: 'user' as const } : {}) };
    const receipt = JSON.stringify(['turn',sessionId,source.firstMessageId,source.lastMessageId,source.startOffset ?? null]);
    const decision = directUserTurn || isHomeEcho || isHomeDelegated || isDirectSetup || isScheduled || isSkillCoordinatorTurn ? { outcome: 'drop' as const } : undefined;
    await this.log.append(event, receipt, decision, { sessionId, expectedRevision: cursorRow?.revision ?? null,
      afterSeq: resolvedAfterSeq ?? cursor?.afterSeq ?? -1, throughSeq, lastMessageId: source.lastMessageId,
      ...(hasHumanMessage === undefined ? {} : { hasHumanMessage }) });
  }
}
