/**
 * Run-level operations shared by the RPC layer, the activity panel and the
 * desk agent: the timeline of one run, failure cards, retry and "ignore
 * similar". Everything here is a projection over execution rows and their
 * events; nothing new is stored except the ignore record.
 */
import { HttpError } from './http/status-error';
import type { Caller } from './application/contracts';
import type { ExecutionMeta } from './core/execution-store';
import { scheduleTargetIdentity } from './core/schedule-review';
import { OperationRejectedError, runText, type FailureGroup, type RunEvent, type RunRepairability } from '@dsh-workbench/runtime/internal';
import { failureHeadline, failureReason, runSubject } from './run-subject';
import { archiveFailures, archivedAt, isArchived, unarchiveFailures } from './failure-archive';

/** Explicit application ports; the composition root is never a dependency. */
export interface RunCapabilities {
  readonly core: import('./core/store').CoreStore;
  readonly recoverRun?: import('./application/sessions').SessionApplication['recover'];
  readonly native?: Pick<import('./harness').HarnessAdapter, 'requestResult'>;
  readonly scheduler?: Pick<import('./core/scheduler').ScheduleEngine, 'retryAmbiguous' | 'runNow'>;
}
export { failureReason, runSubject } from './run-subject';

export const FAILURE_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

export interface RunTimelineRun {
  id: string; kind: string; status: string; startedAt: number; finishedAt?: number;
  noteId?: string; noteName?: string; connectionId?: string; scheduleId?: string; sessionId?: string; externalId?: string;
  dryRun?: boolean; retryOf?: string; interruptedAtStage?: string; repairable?: RunRepairability; fingerprint?: string;
  /** The receiving action of a delivery, used for derived "decide" text. */
  action?: string;
  retryable: boolean;
  recoveryTurn?: number;
}
/** Compact event identity; the exact evidence remains in the paged events. */
export type RunEventSummary = Omit<RunEvent, 'evidence' | 'origin'>;

export function runEventSummary(event: RunEvent): RunEventSummary {
  const { runId, seq, stage, actor, text, at } = event;
  return { runId, seq, stage, actor, text, at };
}

export const RUN_TIMELINE_PAGE_LIMIT = 25;
export interface RunTimelineOptions { afterSeq?: number; limit?: number }

export interface RunTimeline {
  run: RunTimelineRun;
  events: RunEvent[];
  /** Present only on paged reads; status and the latest recorded outcome are independent of the page. */
  latest?: RunEventSummary;
  latestOutcome?: RunEventSummary;
  hasMore?: boolean;
  nextAfterSeq?: number;
}

export interface FailureCard extends FailureGroup {
  noteName?: string;
  /** Plain title of the failing thing: link endpoints, schedule name or note. */
  subject: string;
  /** What went wrong, as a sentence about the subject ("「Slack」的定时任务 autoTick 失败"). */
  headline: string;
  /** The reason without the status prefix the outcome sentence carries. */
  reason: string;
  /** The conversation the failing run belongs to, so it can be opened directly. */
  sessionId?: string;
  /** Fingerprints of failures folded into this card: the same event seen by another layer. */
  related?: string[];
  /** When the owner archived this problem; set while it is still the same incident. */
  archivedAt?: number;
  /** Only explicit archive or recovery evidence closes a failure. */
  closedBy?: 'archived' | 'recovered';
  /** Text of the model's `next` event, when one was written. */
  nextText?: string;
  retryable: boolean;
}

function retryable(meta: Pick<ExecutionMeta, 'status' | 'connectionId' | 'scheduleId' | 'kind' | 'dryRun'>): boolean {
  if (meta.dryRun) return false;
  if (meta.kind === 'agent') return false; // Native proof is checked for the opened run, never inferred from connection membership.
  if (!['failed', 'ambiguous', 'cancelled', 'needs-input'].includes(meta.status)) return false;
  return Boolean(meta.connectionId) || (meta.kind === 'schedule' && Boolean(meta.scheduleId));
}

export async function runTimeline(app: Pick<RunCapabilities, 'core' | 'native'>, runId: string, options?: RunTimelineOptions): Promise<RunTimeline> {
  if (options?.afterSeq !== undefined && (!Number.isSafeInteger(options.afterSeq) || options.afterSeq < 0)) throw new HttpError(400, 'afterSeq 需要非负整数');
  if (options?.limit !== undefined && (!Number.isSafeInteger(options.limit) || options.limit <= 0)) throw new HttpError(400, 'limit 需要正整数');
  const row = await app.core.getExecutionMeta(runId);
  if (!row) throw new HttpError(404, '找不到这次运行');
  const meta = row.value;
  // The UI's existing unpaged resource keeps its array contract. Agent/RPC
  // pages reuse the store's sequence cursor without trimming event evidence.
  const events = [...await app.core.listRunEvents(runId, options && { afterSeq: options.afterSeq, limit: Math.min(options.limit ?? RUN_TIMELINE_PAGE_LIMIT, 500) })];
  const [latest, latestOutcome] = options ? await Promise.all([
    app.core.latestRunEvents([runId]).then(events => events[0]),
    app.core.latestRunEvents([runId], 'outcome').then(events => events[0]),
  ]) : [];
  const lastSeq = events.at(-1)?.seq ?? options?.afterSeq ?? -1;
  const hasMore = Boolean(latest && latest.seq > lastSeq);
  const note = meta.noteId ? await app.core.getNote(meta.noteId) : undefined;
  let action: string | undefined;
  if (meta.connectionId) action = (await app.core.readRecord<{ to?: { action?: string } }>('connections', meta.connectionId))?.value.to?.action;
  const outcome = options ? latestOutcome : events.findLast(event => event.stage === 'outcome');
  const repairable = outcome?.evidence?.error?.repairable ?? meta.repairable;
  const recovery = meta.kind === 'agent' && meta.status === 'failed' && meta.sessionId && app.native
    ? (await app.native.requestResult(meta.sessionId, meta.id, meta.nativeRecoveryAfterSeq)).recovery : undefined;
  return {
    run: {
      id: meta.id, kind: meta.kind, status: meta.status, startedAt: meta.startedAt, ...(meta.finishedAt ? { finishedAt: meta.finishedAt } : {}),
      ...(meta.noteId ? { noteId: meta.noteId } : {}), ...(note ? { noteName: note.value.name } : {}),
      ...(meta.connectionId ? { connectionId: meta.connectionId } : {}), ...(meta.scheduleId ? { scheduleId: meta.scheduleId } : {}),
      ...(meta.sessionId ? { sessionId: meta.sessionId } : {}), ...(meta.externalId ? { externalId: meta.externalId } : {}),
      ...(meta.dryRun ? { dryRun: true } : {}), ...(meta.retryOf ? { retryOf: meta.retryOf } : {}),
      ...(meta.interruptedAtStage ? { interruptedAtStage: meta.interruptedAtStage } : {}),
      ...(repairable ? { repairable } : {}), ...(meta.fingerprint ? { fingerprint: meta.fingerprint } : {}),
      ...(action ? { action } : {}),
      retryable: Boolean(recovery) || retryable(meta),
      ...(recovery ? { recoveryTurn: recovery.turn } : {}),
    },
    events,
    ...(options ? {
      ...(latest ? { latest: runEventSummary(latest) } : {}),
      ...(latestOutcome ? { latestOutcome: runEventSummary(latestOutcome) } : {}),
      hasMore,
      ...(hasMore && lastSeq >= 0 ? { nextAfterSeq: lastSeq } : {}),
    } : {}),
  };
}

async function desktopNoteIds(app: Pick<RunCapabilities, 'core'>, desktopId?: string): Promise<string[] | undefined> {
  if (!desktopId) return undefined;
  return (await app.core.listNotes({ desktopId, includeArchived: true })).map(row => row.key);
}

/**
 * Failures of a desktop, one card per fingerprint. By default only the open
 * ones: not recovered and not archived by the owner. `archived` returns the
 * other side, what left 待处理 in the last 30 days and why; `includeResolved`
 * (the agent's view) returns both.
 */
export async function failureCards(app: Pick<RunCapabilities, 'core'>, desktopId?: string, options: { includeIgnored?: boolean; includeResolved?: boolean; archived?: boolean } = {}): Promise<FailureCard[]> {
  const noteIds = await desktopNoteIds(app, desktopId);
  const closedToo = options.archived || options.includeResolved;
  const groups = await app.core.failureGroups({ since: Date.now() - FAILURE_WINDOW_MS, ...(noteIds ? { noteIds } : {}), limit: 200, ...(closedToo ? { includeResolved: true } : {}) });
  const now = Date.now();
  const cards: FailureCard[] = [];
  for (const group of groups) {
    const latest = (await app.core.getExecutionMeta(group.latestRunId))?.value;
    const note = group.noteId ? await app.core.getNote(group.noteId) : undefined;
    if (desktopId && note?.value.archived) continue;
    // Session-owned runs without a note must not leak onto every desktop.
    if (desktopId && latest?.sessionId) {
      const session = (await app.core.getSession(latest.sessionId))?.value;
      if (session?.desktopId && session.desktopId !== desktopId) continue;
      if (session?.noteId && !noteIds?.includes(session.noteId)) continue;
    }
    const at = group.resolved ? undefined : await archivedAt(app.core, group.fingerprint, now);
    const archived = at !== undefined && !await app.core.failureRecovered(group.latestRunId, at);
    const closedBy = group.recovered ? 'recovered' as const : group.resolved || archived ? 'archived' as const : undefined;
    const events = await app.core.listRunEvents(group.latestRunId);
    const next = [...events].reverse().find(event => event.stage === 'next');
    const subject = latest ? await runSubject(app.core, latest) : { label: note?.value.name ?? '运行', what: '运行' };
    cards.push({
      ...group,
      ...(archived ? { archivedAt: at } : {}),
      ...(closedBy ? { closedBy } : {}),
      ...(note ? { noteName: note.value.name } : {}),
      subject: subject.label,
      headline: failureHeadline(subject.what, group.status),
      reason: failureReason(group.text),
      ...(latest?.sessionId && !INTERNAL_SESSIONS.test(latest.sessionId) ? { sessionId: latest.sessionId } : {}),
      ...(next ? { nextText: next.text } : {}),
      retryable: !!latest && retryable(latest) && (group.repairable === 'retryable' || group.status === 'ambiguous' || group.repairable === 'diagnose'),
    });
  }
  // Stable fingerprints already deduplicate reports. Similar text is not a causal link.
  const live = cards.filter(card => !card.closedBy);
  const done = cards.filter(card => card.closedBy);
  if (options.archived) return done;
  const open = live.filter(card => !card.closedBy);
  const byTime = (list: FailureCard[]) => list.sort((a, b) => b.lastAt - a.lastAt);
  if (options.includeResolved) return byTime([...live, ...done]);
  if (options.includeIgnored) return byTime([...open, ...done.filter(card => card.archivedAt !== undefined)]);
  return open;
}

/**
 * Retry a failed run with the same input. Deliveries are staged again with
 * the same payload; scheduled runs are run now. A conversation accepts only
 * explicit recovery of a durably proven pre-model failure, under its original identity.
 */
export async function retryRun(app: RunCapabilities, runId: string, caller: Caller, failedTurn?: number): Promise<{ runId: string }> {
  const meta = (await app.core.getExecutionMeta(runId))?.value;
  if (!meta) throw new HttpError(404, '找不到这次运行');
  if (meta.kind === 'agent') {
    if (!app.recoverRun || failedTurn === undefined) throw new HttpError(409, '请先读取原执行，核对可恢复的失败回合');
    return app.recoverRun(runId, failedTurn, caller);
  }
  if (meta.connectionId && !meta.id.startsWith('internal:')) {
    throw new HttpError(409, '连线运行不能直接重派；请在连线事件中核对原回执后继续');
  }
  if (meta.kind === 'schedule' && meta.scheduleId) {
    if (!app.scheduler) throw new HttpError(503, '计划引擎尚未就绪');
    let schedule = await app.core.getSchedule(meta.scheduleId);
    const dispatch = schedule?.value.dispatch;
    if (!retryable(meta) || !schedule || dispatch?.executionId !== runId
      || meta.scheduleTargetIdentity !== scheduleTargetIdentity(schedule.value.target)
      || (meta.status === 'ambiguous' && dispatch.status !== 'ambiguous')) {
      throw new OperationRejectedError('这次运行已不再等待重试，请先核对计划的最新运行。');
    }
    if (dispatch.status === 'ambiguous') {
      schedule = await app.scheduler.retryAmbiguous(meta.scheduleId, { expectedRevision: schedule.revision });
    }
    // A timer can claim the released occurrence before the manual dispatch arrives.
    const row = await app.scheduler.runNow(meta.scheduleId, { expectedRevision: schedule.revision });
    const next = row.value.dispatch?.executionId;
    if (!next || next === runId) throw new HttpError(409, '计划正在运行，稍后再试');
    return { runId: next };
  }
  throw new HttpError(400, '这类运行不能直接重试；打开来源便笺重新触发，或让 Agent 看看');
}

function fingerprintsOf(input: Record<string, unknown>): string[] {
  const list = Array.isArray(input.fingerprints) ? input.fingerprints : [input.fingerprint];
  const fingerprints = [...new Set(list.filter((item): item is string => typeof item === 'string'))];
  if (!fingerprints.length || fingerprints.length > 200 || fingerprints.some(item => !/^[0-9a-f]{16,128}$/i.test(item))) throw new HttpError(400, 'fingerprint 无效');
  return fingerprints;
}

/** Archive failures: they leave 待处理 and stay quiet until the work recovers and fails again. */
export async function archiveFailure(app: Pick<RunCapabilities, 'core'>, input: Record<string, unknown>): Promise<{ archived: number }> {
  return { archived: await archiveFailures(app.core, fingerprintsOf(input)) };
}

/** Put archived failures back into 待处理. */
export async function unarchiveFailure(app: Pick<RunCapabilities, 'core'>, input: Record<string, unknown>): Promise<{ restored: number }> {
  return { restored: await unarchiveFailures(app.core, fingerprintsOf(input)) };
}

/** Errors that mean the previous host process went away mid-run, not a business fault. */
const HOST_SHUTDOWN_ERROR = /RPC peer is closed|session-controller is closing/i;

/**
 * Archive failure groups whose latest run was cut off by the previous host's
 * shutdown and whose work has verifiably succeeded since. Runs at startup, so
 * restarts stop producing 待处理 noise. A fault that keeps failing after the
 * reboot has no success evidence and stays open — archiving it would silence a
 * real problem. Conversations (agent kind) are never auto-archived; their
 * turns may hold work only a person can judge.
 */
export async function archiveShutdownInterruptedFailures(app: Pick<RunCapabilities, 'core'>, options: { bootedAt: number }): Promise<{ archived: string[] }> {
  const now = Date.now();
  const groups = await app.core.failureGroups({ since: now - FAILURE_WINDOW_MS, limit: 500 });
  const fingerprints: string[] = [];
  for (const group of groups) {
    if (group.lastAt >= options.bootedAt) continue;
    const latest = (await app.core.getExecutionMeta(group.latestRunId))?.value;
    if (!latest || latest.kind === 'agent') continue;
    if (!HOST_SHUTDOWN_ERROR.test(latest.error ?? '')) continue;
    if (await isArchived(app.core, group.fingerprint, group.latestRunId, now)) continue;
    if (!await succeededSince(app.core, latest, group.lastAt)) continue;
    fingerprints.push(group.fingerprint);
  }
  if (fingerprints.length) await archiveFailures(app.core, fingerprints, now);
  return { archived: fingerprints };
}

/** A later completed, real run of the same note or connection is proof the incident ended. */
async function succeededSince(core: Pick<RunCapabilities['core'], 'queryExecutionMeta'>, meta: ExecutionMeta, since: number): Promise<boolean> {
  const scope = meta.noteId ? { noteId: meta.noteId } : meta.connectionId ? { connectionId: meta.connectionId } : undefined;
  if (!scope) return false;
  const page = await core.queryExecutionMeta({ ...scope, status: 'completed', limit: 20 });
  return page.rows.some(row => !row.value.dryRun && (row.value.finishedAt ?? row.value.startedAt) > since);
}

/** Housekeeping conversations nobody reads as a chat. */
const INTERNAL_SESSIONS = /^companion-/;

export interface RecentDone {
  runId: string;
  at: number;
  kind: 'conversation' | 'link' | 'schedule' | 'memory';
  /** The thing that ran; rows repeat it, so it is the title. */
  label: string;
  what: string;
  /** How it ended, the outcome sentence. */
  text: string;
  noteId?: string;
  sessionId?: string;
  /** Consecutive runs of the same thing folded into this row. */
  count: number;
}

/**
 * Recent ended executions worth a line: conversation turns, deliveries and scheduled
 * runs that changed something. An ended turn is not proof of business completion.
 * Actions are left out because the schedule,
 * delivery or conversation that started them is already listed, and actions
 * the owner clicked need no report. Repeats of the same thing fold into one row.
 */
export async function recentDone(app: Pick<RunCapabilities, 'core'>, desktopId: string | undefined, limit = 30): Promise<RecentDone[]> {
  const noteIds = await desktopNoteIds(app, desktopId);
  const events = await app.core.recentRunEvents({ since: Date.now() - FAILURE_WINDOW_MS, stages: ['outcome'], ...(noteIds ? { noteIds } : {}), limit: 400, notable: true });
  const rows: RecentDone[] = [];
  const seen = new Set<string>();
  for (const event of events) {
    if (event.run.status !== 'completed' || seen.has(event.runId)) continue;
    seen.add(event.runId);
    const kind = event.run.kind === 'agent' ? 'conversation' : event.run.connectionId ? 'link' : event.run.kind === 'schedule' ? 'schedule' : undefined;
    if (!kind) continue;
    const meta = (await app.core.getExecutionMeta(event.runId))?.value;
    if (!meta) continue;
    const subject = await runSubject(app.core, meta);
    const previous = rows.at(-1);
    if (previous && previous.kind === kind && previous.label === subject.label && previous.what === subject.what) { previous.count += 1; continue; }
    if (rows.length >= limit) break;
    rows.push({
      runId: event.runId, at: event.at, kind, label: subject.label, what: subject.what, text: runText(event.text),
      ...(meta.noteId ? { noteId: meta.noteId } : {}), ...(meta.sessionId && kind === 'conversation' ? { sessionId: meta.sessionId } : {}), count: 1,
    });
  }
  // Memory upkeep is invisible otherwise; a changed core entry is worth a line on every desk.
  for (const event of await app.core.recentRunEvents({ since: Date.now() - FAILURE_WINDOW_MS, stages: ['act'], limit: 60 })) {
    if (event.evidence?.file?.path !== 'core.md' || seen.has(event.runId)) continue;
    seen.add(event.runId);
    rows.push({ runId: event.runId, at: event.at, kind: 'memory', label: '记忆', what: '记忆整理', text: runText(event.text), count: 1 });
  }
  return rows.sort((a, b) => b.at - a.at).slice(0, limit);
}

/** The latest run events of a desktop, newest first, for context and the desk agent. */
export async function recentEvents(app: Pick<RunCapabilities, 'core'>, desktopId: string | undefined, options: { limit?: number; stages?: RunEvent['stage'][]; since?: number; notable?: boolean } = {}) {
  const noteIds = await desktopNoteIds(app, desktopId);
  return app.core.recentRunEvents({ since: options.since ?? 0, ...(noteIds ? { noteIds } : {}), ...(options.stages ? { stages: options.stages } : {}), limit: options.limit ?? 20, ...(options.notable ? { notable: true } : {}) });
}
