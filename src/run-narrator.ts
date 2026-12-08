import { failureCopy, formatFailureCopy } from './model-failure-message';
import { activeExecutionStatus } from './core/execution-retention';
import type { NotificationSender } from './author-notifications';
import { automaticNotification, nativeInputExecution } from './notification-owner';
import {isObject} from './service-helpers';
import { isSessionInputNotificationKey } from './notification-semantics';
/**
 * The only writer of run narration and of run-derived notifications.
 *
 * Trigger and outcome events ride with the execution row write (see
 * core/run-event-rules.ts) so they commit in one transaction; this class
 * supplies the sentences. The intermediate stages are appended here.
 * Notifications are a cache derived from outcome events: the narrator
 * subscribes to `run_events` and writes them, whichever code path finished
 * the run.
 */
import { randomUUID } from 'node:crypto';
import type { CoreStore } from './core/store';
import type { ExecutionRef, RecordChange, RecordSnapshot, RecordWriteOptions, ScheduleRecord } from './core/types';
import type { ExecutionMeta } from './core/execution-store';
import type { RunNarration } from './core/run-event-rules';
import { classifyFailure, failureFingerprint } from './failure-classification';
import { isArchived } from './failure-archive';
import { runSubject } from './run-subject';
import { runText, type RunActor, type RunEvent, type RunEventDraft, type RunEvidence, type RunEventOrigin, type RunRepairability } from '@dsh-workbench/runtime/internal';
import { readWorkaLocale } from './worka-locale';
import { isExecutionFailureResolved } from './notification-reconciliation';
import { isEnglish } from './generation-locale';
import { notifyScheduleReview, scheduleReviewKey } from './core/schedule-review';
import { activeHomeSession } from './home-settings';

export interface NarrationOptions { actor?: RunActor; evidence?: RunEvidence; origin?: RunEventOrigin }
export interface InternalScope { noteId?: string; connectionId?: string; scheduleId?: string; sessionId?: string }


export class RunNarrator {
  private unsubscribe?: () => void;
  private pending = new Set<Promise<unknown>>();
  /** Fingerprints reported recently; spares a failure-group query on every repeated scan error. */
  private recentInternal = new Map<string, number>();
  constructor(private readonly core: CoreStore, private readonly options: {
    clock?: () => number;
    onError?: (error: unknown) => void;
    requestActivity?: (sessionId:string,requestId:string,afterSeq?:number) => string | undefined;
  } = {}) {}

  private now() { return (this.options.clock ?? Date.now)(); }

  /** Begin deriving notifications from outcome events. */
  start(): void {
    if (this.unsubscribe) return;
    const stopRuns = this.core.subscribe('run_events', event => {
      for (const change of event.changes) {
        const events = (change.current?.value ?? []) as readonly RunEvent[];
        for (const item of events) if (item.stage === 'outcome') this.track(this.deriveNotification(item));
      }
    });
    const stopSchedules = this.core.subscribe('schedules', async event => {
      for (const change of event.changes as readonly RecordChange<ScheduleRecord>[]) {
        const previous = change.previous?.value.dispatch;
        const schedule = change.current?.value;
        const current = schedule?.dispatch;
        if (previous?.status === 'ambiguous' && (schedule?.paused || current?.status !== 'ambiguous' || current.executionId !== previous.executionId)) {
          const key = scheduleReviewKey(previous.executionId);
          if (await this.core.getNotification(key)) await this.core.clearNotification(key, { occurrenceId: previous.executionId });
        }
        if (change.current) await notifyScheduleReview(this.core, change.current);
      }
    });
    this.unsubscribe = () => { stopRuns(); stopSchedules(); };
  }

  async close(): Promise<void> {
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    while (this.pending.size) await Promise.allSettled([...this.pending]);
  }

  private track(task: Promise<unknown>) {
    const guarded = task.catch(error => this.options.onError?.(error));
    this.pending.add(guarded);
    void guarded.finally(() => this.pending.delete(guarded));
  }

  /** Drop dedup entries past their window (and the oldest beyond a bound) so the map cannot grow without limit. */
  private pruneInternal() {
    const now = this.now();
    for (const [key, at] of this.recentInternal) if (now - at >= 10 * 60_000) this.recentInternal.delete(key);
    while (this.recentInternal.size > 500) this.recentInternal.delete(this.recentInternal.keys().next().value!);
  }

  /* ----------------------------- write options ---------------------------- */

  /** Narration to pass with saveExecution: the trigger lands in the admission transaction. */
  triggerWith(text: string, options: NarrationOptions = {}, write: RecordWriteOptions = {}): RecordWriteOptions {
    return { ...write, narration: { ...(write.narration ?? {}), trigger: draft('trigger', text, options) } };
  }

  /** Narration to pass with updateExecution when it moves the run into a terminal status. */
  outcomeWith(text: string, options: NarrationOptions = {}, write: RecordWriteOptions = {}): RecordWriteOptions {
    return { ...write, narration: { ...(write.narration ?? {}), outcome: draft('outcome', text, options) } };
  }

  /** Save a new run with its trigger sentence. */
  async begin(execution: ExecutionRef, text: string, options: NarrationOptions = {}, write: RecordWriteOptions = {}): Promise<RecordSnapshot<ExecutionRef>> {
    return this.core.saveExecution(execution, this.triggerWith(text, options, write));
  }

  /* ------------------------------ stage events ---------------------------- */

  async append(runId: string, stage: RunEventDraft['stage'], text: string, options: NarrationOptions = {}): Promise<void> {
    await this.core.appendRunEvents([{ runId, ...draft(stage, text, options) }]);
  }
  read(runId: string, text: string, evidence?: RunEvidence) { return this.append(runId, 'read', text, { evidence }); }
  decide(runId: string, text: string, actor: RunActor = 'model') { return this.append(runId, 'decide', text, { actor }); }
  act(runId: string, text: string, evidence?: RunEvidence, actor: RunActor = 'engine') { return this.append(runId, 'act', text, { evidence, actor }); }
  next(runId: string, text: string, actor: RunActor = 'model') { return this.append(runId, 'next', text, { actor }); }

  /**
   * Finish a run: move it to `status` and write the outcome sentence in the
   * same transaction. If the run is already in that status the sentence is
   * appended as a correction.
   */
  async outcome(runId: string, status: ExecutionRef['status'], text: string, evidence?: RunEvidence, patch: Partial<ExecutionRef> = {}, write: RecordWriteOptions = {}): Promise<void> {
    await this.core.updateExecution(runId, { status, ...(status === 'queued' || status === 'started' || status === 'running' || status === 'accepted' ? {} : { finishedAt: patch.finishedAt ?? this.now() }), ...patch },
      this.outcomeWith(text, { evidence }, write));
  }

  /**
   * Replace a catch that only logged: the error becomes the run's outcome and
   * the run is marked failed with a group fingerprint.
   */
  async failure(runId: string, error: unknown, extra: { stage?: string; repairable?: RunRepairability; status?: ExecutionRef['status']; text?: string } = {}, write: RecordWriteOptions = {}): Promise<{ repairable: RunRepairability; fingerprint: string }> {
    const meta = (await this.core.getExecutionMeta(runId))?.value;
    const classified = classifyFailure(error, extra.repairable);
    const fingerprint = failureFingerprint({ connectionId: meta?.connectionId, noteId: meta?.noteId, kind: meta?.kind ?? 'other', stage: extra.stage, error: classified.message });
    const status = extra.status ?? 'failed';
    const locale = await readWorkaLocale(this.core).catch(() => 'zh-CN');
    const sentence = extra.text ?? (isEnglish(locale) ? `Failed: ${classified.message}` : `失败：${classified.message}`);
    const evidence: RunEvidence = { error: { name: classified.name, message: runText(classified.message), code: classified.code, status: classified.status, ...(extra.stage ? { stage: extra.stage } : {}), fingerprint, repairable: classified.repairable } };
    await this.core.updateExecution(runId, { status, error: classified.message, finishedAt: this.now(), fingerprint, repairable: classified.repairable, ...(extra.stage ? { failureStage: extra.stage } : {}) } as Partial<ExecutionRef>,
      this.outcomeWith(sentence, { evidence }, write));
    return { repairable: classified.repairable, fingerprint };
  }

  /**
   * An internal error without a run of its own (for example a watch config
   * check): create a run so it appears on the timeline. Repeats of the same
   * fingerprint that are still unresolved do not create another run.
   */
  /** `detail` is shown with the failure but is not part of its identity: measurements that change between occurrences go there. */
  async internalFailure(scope: InternalScope, text: string, error: unknown, detail?: string): Promise<string | undefined> {
    const identified = classifyFailure(error);
    const fingerprint = failureFingerprint({ connectionId: scope.connectionId, noteId: scope.noteId, kind: 'other', stage: 'internal', error: `${text}\n${identified.message}` });
    const classified = detail ? { ...identified, message: `${identified.message}\n${detail}` } : identified;
    this.pruneInternal();
    const remembered = this.recentInternal.get(fingerprint);
    if (remembered && this.now() - remembered < 10 * 60_000) return undefined;
    const open = await this.core.failureGroups({ since: 0, limit: 500 });
    if (open.some(group => group.fingerprint === fingerprint)) { this.recentInternal.set(fingerprint, this.now()); return undefined; }
    this.recentInternal.set(fingerprint, this.now());
    const id = `internal:${randomUUID()}`;
    const now = this.now();
    await this.core.saveExecution({ id, kind: 'other', status: 'queued', startedAt: now, summary: text,
      ...(scope.noteId ? { noteId: scope.noteId } : {}), ...(scope.connectionId ? { connectionId: scope.connectionId } : {}), ...(scope.scheduleId ? { scheduleId: scope.scheduleId } : {}), ...(scope.sessionId ? { sessionId: scope.sessionId } : {}),
      retainReceipt: false } as ExecutionRef, this.triggerWith(text, { actor: 'host' }, { expectedRevision: null }));
    await this.core.updateExecution(id, { status: 'failed', error: classified.message, finishedAt: now, fingerprint, repairable: classified.repairable, failureStage: 'internal' } as Partial<ExecutionRef>,
      this.outcomeWith(`${text}：${classified.message}`, { evidence: { error: { name: classified.name, message: runText(classified.message), code: classified.code, status: classified.status, stage: 'internal', fingerprint, repairable: classified.repairable } } }));
    return id;
  }

  /**
   * The problem behind an internal failure is gone (for example the note now
   * builds): close its card and notice.
   */
  async resolveInternal(scope: InternalScope & { textPrefix?: string }, text: string): Promise<number> {
    let closed = 0;
    for (const group of await this.core.failureGroups({ since: 0, limit: 500 })) {
      if (!group.latestRunId.startsWith('internal:')) continue;
      if (scope.textPrefix && !group.text.startsWith(scope.textPrefix)) continue;
      if (scope.noteId && group.noteId !== scope.noteId) continue;
      if (scope.connectionId && group.connectionId !== scope.connectionId) continue;
      await this.core.updateExecution(group.latestRunId, { resolvedAt: this.now() } as Partial<ExecutionRef>).catch(error => this.options.onError?.(error));
      await this.act(group.latestRunId, text, undefined, 'host').catch(error => this.options.onError?.(error));
      const notice = await this.core.getNotification(`run:${group.fingerprint}`);
      if (notice && !notice.value.clearedAt) await this.core.clearNotification(notice.key, { occurrenceId: notice.value.occurrenceId }).catch(error => this.options.onError?.(error));
      closed += 1;
    }
    return closed;
  }

  /**
   * A native approval or question. Only a proven source receives an `act` event;
   * an unknown source still gets an action notice in its own conversation.
   */
  async interaction(item: {
    id: string;
    sessionId: string;
    title: string;
    kind: string;
    callId?: string;
    questions?: readonly { question: string; options?: readonly { label: string }[] }[];
  }, isPending?: () => boolean | Promise<boolean>): Promise<void> {
    const previous = await this.core.getNotification(`input:${item.id}`);
    const occurrence = previous?.value.occurrenceId === item.id ? previous.value : undefined;
    const execution = occurrence
      ? occurrence.sourceExecutionId ? await nativeInputExecution(this.core,item.sessionId,undefined,occurrence.sourceExecutionId) : undefined
      : await nativeInputExecution(this.core,item.sessionId,this.options.requestActivity);
    const detail = item.questions?.length
      ? item.questions.map(q => q.options?.length ? `${q.question}（选项：${q.options.map(o => o.label).join(' / ')}）` : q.question).join('；')
      : item.title;
    if (!occurrence&&execution&&activeExecutionStatus(execution.status)) await this.act(execution.id, item.kind === 'approval' ? `等待你的审批：${detail}` : `等待你的回答：${detail}`, { session: { id: item.sessionId } }, 'host').catch(error => this.options.onError?.(error));
    const copy = failureCopy(await readWorkaLocale(this.core).catch(() => 'zh-CN'));
    const notice = await automaticNotification(this.core, { key: `input:${item.id}`, kind: 'action', occurrenceId: item.id, summary: detail.slice(0, 240),
      title: item.kind === 'approval' ? copy.approval : copy.answer, body: detail.slice(0, 2000), sourceSessionId:item.sessionId, ...(item.callId ? {nativeQuestionCallId:item.callId} : {}), target: { type: 'conversation', id: item.sessionId }, ...(execution ? { sourceExecutionId: execution.id } : {}) }, {sessionId:item.sessionId,execution,needsAttention:true});
    if (notice && (!isPending || await isPending())) {
      await this.core.upsertNotification(notice);
      if (isPending && !await isPending()) await this.core.clearNotification(`input:${item.id}`, {occurrenceId:item.id});
    }
  }
  async commentQuestion(commentId: string, occurrenceId: string, body: string, blocked = false): Promise<void> {
    const copy = failureCopy(await readWorkaLocale(this.core).catch(() => 'zh-CN'));
    await this.core.upsertNotification({ key: `comment:${commentId}`, kind: 'action',
      occurrenceId, title: blocked ? copy.commentCheck : copy.commentReply, summary: body.slice(0, 160), body: body.slice(0, 2000),
      target: { type: 'comment', id: commentId } });
  }
  async clearCommentQuestion(commentId: string): Promise<void> {
    const current = await this.core.getNotification(`comment:${commentId}`);
    if (current) await this.core.clearNotification(current.key, { occurrenceId: current.value.occurrenceId });
  }

  /** A note author's own notification also appears on the timeline as a finished run. */
  async authorNotice(input: Parameters<CoreStore['upsertNotification']>[0], sender: Pick<NotificationSender,'sessionId'|'requestId'|'originRequestId'> = {}): Promise<RecordSnapshot<import('./core/types').NotificationRecord>> {
    if (isSessionInputNotificationKey(input.key)) throw new Error('输入请求由原会话管理');
    input = { ...input, kind: 'info', ...(sender.sessionId ? { sourceSessionId: sender.sessionId } : {}) };
    if (isObject(input.target) && input.target.type === 'conversation') input = {...input, unread:false};
    // Status updates (read/resolved) and repeats of one occurrence are not new runs.
    const current = await this.core.getNotification(input.key);
    if (input.resolved === true || input.unread === false || (current && input.occurrenceId && current.value.occurrenceId === input.occurrenceId)) {
      return this.core.upsertNotification(input);
    }
    const id = `notice:${randomUUID()}`;
    const now = this.now();
    const text = runText(input.summary ?? input.title ?? input.body);
    await this.core.saveExecution({ id, kind: 'other', status: 'completed', startedAt: now, finishedAt: now, summary: text, retainReceipt: false,
      ...(input.sourceNoteId ? { noteId: input.sourceNoteId } : {}), silent: true } as ExecutionRef,
      { expectedRevision: null, narration: { trigger: draft('trigger', `便笺发出提醒：${input.title ?? text}`, { actor: 'action' }), outcome: draft('outcome', text, { actor: 'action' }) } });
    // Session attention is host-owned; author messages remain in Activity only.
    return this.core.upsertNotification({ ...input, ...(input.sourceExecutionId ? {} : { sourceExecutionId: id }) });
  }

  /* --------------------------- notification cache ------------------------- */

  private async deriveNotification(event: RunEvent): Promise<void> {
    const meta = (await this.core.getExecutionMeta(event.runId))?.value;
    if (!meta || meta.dryRun) return;
    if (meta.status === 'completed') await this.clearResolved(meta);
    if (meta.silent && meta.status !== 'needs-input') return;
    // A turn with an owning schedule is reported through that schedule's run.
    // Unowned background agent failures otherwise have no notification path.
    if ((meta.kind === 'agent' || meta.kind === 'action') && meta.callerKind === 'schedule' && meta.scheduleId && meta.status !== 'needs-input') return;
    const failing = ['failed', 'ambiguous', 'needs-input'].includes(meta.status);
    // An archived problem that is still failing was put away by the owner, and a
    // failure whose work already succeeded again needs no alert: no new notice.
    if (failing && meta.fingerprint && await isArchived(this.core, meta.fingerprint, meta.id, this.now())) return;
    if (failing && await this.core.failureRecovered(meta.id, meta.finishedAt ?? meta.startedAt)) return;
    const schedule = meta.kind === 'schedule' && meta.scheduleId ? (await this.core.getSchedule(meta.scheduleId))?.value : undefined;
    const locale = await readWorkaLocale(this.core).catch(() => 'zh-CN');
    const subject = await runSubject(this.core, meta, locale).catch(error => { this.options.onError?.(error); return undefined; });
    const session = meta.sessionId ? (await this.core.getSession(meta.sessionId))?.value : undefined;
    const desktopId = session?.desktopId ?? (meta.noteId ? (await this.core.getNote(meta.noteId))?.value.desktopId : undefined) ?? schedule?.target.desktopId;
    // Background outcomes are logged for Home's attention filter. Publishing
    // the legacy informational notice as well would interrupt twice and
    // bypass its now/later decision. Input requests keep their existing path.
    if (meta.status !== 'needs-input' && (meta.kind === 'schedule' || meta.replyOrigin === 'background')
        && desktopId && await activeHomeSession(this.core,desktopId)) return;
    const plan = notificationPlan(meta, event, schedule ? { notify: schedule.notify ?? [], name: String(schedule.target.name ?? schedule.id) } : undefined, subject, locale);
    if (!plan) return;
    const notice = await automaticNotification(this.core, plan, {sessionId:meta.sessionId,noteId:meta.noteId,desktopId,execution:meta,needsAttention:failing});
    if (notice) await this.core.upsertNotification(notice);
  }

  /**
   * A later success of the same work resolves the failure (the rule the
   * failure cards use: link, schedule, retry, preview target, note action or
   * conversation); its notice clears with it.
   */
  private async clearResolved(meta: ExecutionMeta): Promise<void> {
    for (const row of await this.core.listNotifications()) {
      if (row.value.clearedAt) continue;
      let resolved = false;
      if (row.key.startsWith('run:') && row.value.sourceExecutionId) {
        const source = row.value.sourceExecutionId;
        const target = row.value.target as { type?: string; id?: string } | undefined;
        // Only notices this run could have answered: same retry chain, link, schedule, note or conversation.
        // A routed Home destination is not the original execution session.
        // Recovery still requires durable proof from failureRecovered below.
        const related = source === meta.retryOf || (!!meta.noteId && row.value.sourceNoteId === meta.noteId) || (!!meta.scheduleId && row.value.sourceScheduleId === meta.scheduleId)
          || (!!meta.connectionId && target?.type === 'connection' && target.id === meta.connectionId) || (!!meta.sessionId && (row.value.sourceSessionId === meta.sessionId || target?.type === 'conversation' && target.id === meta.sessionId));
        if (related) {
          resolved = await isExecutionFailureResolved(this.core, source);
        }
      }
      if (resolved) await this.core.clearNotification(row.key, { occurrenceId: row.value.occurrenceId }).catch(error => this.options.onError?.(error));
    }
  }
}

function draft(stage: RunEventDraft['stage'], text: string, options: NarrationOptions = {}): RunEventDraft {
  return { stage, actor: options.actor ?? 'engine', text: runText(text), ...(options.evidence ? { evidence: options.evidence } : {}), ...(options.origin ? { origin: options.origin } : {}) };
}

/**
 * Outcome → notification rules. Failures share one notice per fingerprint,
 * so a burst of the same problem is one row; completed scheduled and
 * non-interactive agent turns become result notices.
 */
export function notificationPlan(meta: ExecutionMeta, event: RunEvent, schedule?: { notify: readonly string[]; name: string }, subject?: { label: string; what: string }, locale = 'zh-CN'): Parameters<CoreStore['upsertNotification']>[0] | undefined {
  if (meta.id.startsWith('internal:')) return undefined;
  const status = meta.status;
  const target = meta.sessionId ? { type: 'conversation', id: meta.sessionId } : meta.connectionId ? { type: 'connection', id: meta.connectionId } : { type: 'run', id: meta.id };
  const source = { sourceExecutionId: meta.id, ...(meta.sessionId ? { sourceSessionId: meta.sessionId } : {}), ...(meta.noteId ? { sourceNoteId: meta.noteId } : {}), ...(meta.connectionId ? { sourceConnectionId: meta.connectionId } : {}), ...(meta.scheduleId ? { sourceScheduleId: meta.scheduleId } : {}), target };
  const copy = failureCopy(locale);
  const label = subject ? formatFailureCopy(copy.subject, {label: subject.label, what: subject.what}) : runText(meta.summary ?? copy.run).slice(0, 80);
  const unownedBackgroundFailure = meta.kind === 'agent' && meta.callerKind === 'schedule' && !meta.scheduleId && (status === 'failed' || status === 'ambiguous');
  if (status === 'needs-input') return { key: `run:${meta.fingerprint ?? meta.id}`, kind: 'action', occurrenceId: event.runId,
    title: formatFailureCopy(copy.needsInput, {label}), summary: event.text, body: event.text, ...source };
  // A schedule reports only the events its owner subscribed to. Routine checks,
  // action/query failures and internal upkeep retain their run evidence without a notice.
  if (schedule) {
    if (status === 'ambiguous') return undefined; // The scheduler publishes a review from the durable dispatch.
    const wanted = status === 'completed' ? (meta.changed ? ['completed', 'changed'] : ['completed']) : [status];
    if (!wanted.some(kind => schedule.notify.includes(kind))) return undefined;
  } else if (meta.kind !== 'agent' || meta.callerKind === 'schedule' && !unownedBackgroundFailure ||
    meta.replyOrigin === 'background' && !unownedBackgroundFailure && !(meta.connectionId && (status === 'failed' || status === 'ambiguous'))) return undefined;
  if (status === 'failed' || status === 'ambiguous') return { key: `run:${meta.fingerprint ?? meta.id}`, kind: 'info', occurrenceId: event.runId,
    title: meta.connectionId && meta.kind === 'agent' && subject ? subject.label : formatFailureCopy(status === 'failed' ? copy.failure : copy.ambiguous, {label}), summary: event.text, body: event.text, ...source };
  if (status === 'completed' && meta.kind === 'schedule') return { key: `run:${meta.id}`, kind: 'info', occurrenceId: event.runId,
    title: formatFailureCopy(copy.completed, {label}), summary: event.text, body: event.text, ...source };
  return undefined;
}

export type { RunNarration };
