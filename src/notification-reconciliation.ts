/**
 * Startup reconciliation for action notifications. A notification's clearer is
 * its producer, and producers die: hosts restart, notes are archived, whole
 * subsystems retire. A notice whose authority says the matter is over must not
 * wait forever for a clearer that never comes. Each family declares what
 * proves staleness; unknown families and live incidents stay untouched, and a
 * new occurrence always wins over a stale sweep.
 */
import { isEndedNotification } from './core/notification-index';
import type { CoreStore } from './core/store';
import type { NotificationMetadata } from './core/types';
import type { FailureGroup } from '@dsh-workbench/runtime/internal';
import { archivedAt } from './failure-archive';
import {
  RECENT_INFO_NOTIFICATION_WINDOW_MS,
  notificationKind,
  type NotificationKind,
} from './notification-semantics';
import { FAILURE_WINDOW_MS } from './run-operations';
import { FAILURE_GROUP_PAGE_LIMIT } from './core/run-event-rules';
import { isObject } from './service-helpers';

export type ReconciliationCore = Pick<CoreStore,
  | 'listNotificationProjected' | 'clearNotification'
  | 'readRecord' | 'getNote' | 'getSchedule' | 'failureGroups' | 'failureRecovered'>
  & Partial<Pick<CoreStore, 'getExecutionMeta' | 'queryExecutionMeta' | 'getSession' | 'archiveNotification'>>;

export async function isExecutionFailureResolved(
  core: Pick<CoreStore, 'getSchedule' | 'failureRecovered'> & Partial<Pick<CoreStore, 'getExecutionMeta' | 'queryExecutionMeta'>>,
  sourceExecutionId: string,
  exec?: import('./core/execution-store').ExecutionMeta,
): Promise<boolean> {
  const target = exec ?? (core.getExecutionMeta ? (await core.getExecutionMeta(sourceExecutionId))?.value : undefined);
  if (!target) return true;
  if (target.status === 'completed') return true;
  const failedAt = target.finishedAt ?? target.startedAt;
  if (target.scheduleId) {
    const dispatch = (await core.getSchedule(target.scheduleId))?.value.dispatch;
    if (dispatch?.status === 'completed' && (dispatch.finishedAt ?? dispatch.startedAt) > failedAt) return true;
  }
  if (core.queryExecutionMeta && (target.sessionId || target.noteId)) {
    const page = await core.queryExecutionMeta({
      ...(target.sessionId ? { sessionId: target.sessionId } : { noteId: target.noteId }),
      status: 'completed',
      limit: 20,
    });
    if (page.rows.some(row => row.value.retryOf === sourceExecutionId && (row.value.finishedAt ?? row.value.startedAt) >= failedAt)) {
      return true;
    }
  }
  return core.failureRecovered(sourceExecutionId, failedAt);
}

export interface NotificationReconciliation {
  readonly cleared: readonly { key: string; reason: string }[];
  readonly archived?: readonly { key: string; reason: string }[];
  readonly kept: number;
}

function activeCandidates(core: ReconciliationCore, kind: NotificationKind) {
  return core.listNotificationProjected(value =>
    !isEndedNotification(value) && notificationKind(value.kind) === kind ? value : undefined);
}

/**
 * Clear un-ended action notifications whose own evidence chain says the matter
 * is closed. Runs at startup before notification delivery resumes; idempotent,
 * so a crash simply retries on the next boot.
 */
export async function reconcileStaleActionNotifications(core: ReconciliationCore, options: { now?: () => number } = {}): Promise<NotificationReconciliation> {
  const now = (options.now ?? Date.now)();
  // Capture the rows before reading failure evidence so it cannot be applied to a newer notice.
  const candidates = await activeCandidates(core, 'action');
  // A missing fingerprint proves expiry only if its group could fit in the result.
  const fingerprints = candidates.flatMap(row => row.value && row.key.startsWith('run:') ? [row.key.slice('run:'.length)] : []);
  const groups = new Map<string, FailureGroup>();
  for (let i = 0; i < fingerprints.length; i += FAILURE_GROUP_PAGE_LIMIT) {
    const batch = fingerprints.slice(i, i + FAILURE_GROUP_PAGE_LIMIT);
    const matches = await core.failureGroups({
      since: now - FAILURE_WINDOW_MS, fingerprints: batch, limit: batch.length, includeResolved: true,
    });
    for (const group of matches) groups.set(group.fingerprint, group);
  }
  const cleared: { key: string; reason: string }[] = [];
  let kept = 0;
  for (const row of candidates) {
    // Pending native interactions are reconciled by clearOrphanedInputNotifications.
    if (!row.value || row.key.startsWith('input:')) continue;
    const reason = await staleEvidence(core, row.value, groups, now);
    if (!reason) { kept += 1; continue; }
    try {
      await core.clearNotification(row.key, { expectedRevision: row.revision });
      cleared.push({ key: row.key, reason });
    } catch {
      // A new occurrence or a concurrent write wins; the next boot retries.
      kept += 1;
    }
  }
  return { cleared, kept };
}

/** Positive proof that the matter behind a notice is over; undefined means keep. */
async function staleEvidence(core: ReconciliationCore, notice: NotificationMetadata, groups: ReadonlyMap<string, FailureGroup>, now: number): Promise<string | undefined> {
  const family = await familyEvidence(core, notice, groups, now);
  if (family) return family;
  // The schedule behind a failure/review notice has since completed, moved on, paused or been removed.
  const target = notice.target;
  const scheduleId = notice.sourceScheduleId
    ?? (isObject(target) && target.type === 'schedule' && typeof target.id === 'string' ? target.id : undefined);
  if ((scheduleId || notice.key.startsWith('schedule-review:')) && notificationKind(notice.kind) === 'action') {
    const schedule = scheduleId ? (await core.getSchedule(scheduleId))?.value : undefined;
    const dispatch = schedule?.dispatch;
    if (notice.key.startsWith('schedule-review:')) {
      if (scheduleId && (!schedule || schedule.paused)) return 'schedule-review-ended';
      if (scheduleId && (dispatch?.status !== 'ambiguous' || (notice.occurrenceId && dispatch.executionId !== notice.occurrenceId))) {
        return 'schedule-review-ended';
      }
      const executionId = notice.occurrenceId ?? notice.sourceExecutionId;
      const exec = executionId ? (await core.getExecutionMeta?.(executionId))?.value : undefined;
      if (exec && exec.status !== 'ambiguous') return 'schedule-review-ended';
      if (!scheduleId && !exec) return 'schedule-review-ended';
    } else if (!schedule || schedule.paused || dispatch?.status === 'completed') {
      return 'schedule-completed';
    }
  }
  // The note the notice belongs to is gone or put away; no surface can act on it.
  if (notice.sourceNoteId) {
    const note = await core.getNote(notice.sourceNoteId);
    if (!note) return 'note-missing';
    if (note.value.archived) return 'note-archived';
  }
  return undefined;
}

async function familyEvidence(core: ReconciliationCore, notice: NotificationMetadata, groups: ReadonlyMap<string, FailureGroup>, now: number): Promise<string | undefined> {
  const key = notice.key;
  // run:<fingerprint> mirrors a failure group; the card is its richer identity.
  if (key.startsWith('run:')) {
    const fingerprint = key.slice('run:'.length);
    const group = groups.get(fingerprint);
    if (group?.resolved) return 'failure-resolved';
    const at = await archivedAt(core, fingerprint, now);
    if (at !== undefined) {
      const latestRunId = group?.latestRunId ?? notice.sourceExecutionId;
      if (!latestRunId || !(await core.failureRecovered(latestRunId, at))) return 'failure-archived';
    }
    // No failure with this fingerprint inside the card window: the incident has
    // aged out of every surface, so the echo notice is dead weight.
    if (!group) return 'failure-expired';
    return undefined;
  }
  if (key.startsWith('action-repair:')) {
    const suffix = key.slice('action-repair:'.length);
    if (!/^[0-9a-f]{64}$/.test(suffix)) return 'action-repair-ended';
    const fence = await core.readRecord<{ owner?: { kind?: string; id?: string }; phase?: string }>('records', `__worka:scheduled-action-manual:${suffix}`);
    if (!fence || fence.value.phase !== 'manual') return 'action-repair-ended';
    if (notice.occurrenceId && fence.value.owner?.id !== notice.occurrenceId) return 'action-repair-ended';
    const owner = fence.value.owner;
    if (owner?.kind === 'schedule' && owner.id) {
      const status = (await core.getExecutionMeta?.(owner.id))?.value.status;
      if (status === 'completed' || status === 'cancelled') return 'action-repair-ended';
    } else if (owner?.kind === 'trigger' && owner.id) {
      const status = (await core.readRecord<{ status?: string }>('records', `__worka:invocation:${owner.id}`))?.value.status;
      if (status === 'completed' || status === 'cancelled' || status === 'queued') return 'action-repair-ended';
    }
    return undefined;
  }
  if (key.startsWith('home-resume-blocked:') && notice.sourceSessionId && core.getSession) {
    const session = (await core.getSession(notice.sourceSessionId))?.value;
    if (!session) return 'resume-superseded';
    const at = notice.occurredAt ?? notice.createdAt ?? 0;
    if ((session.lastReplyAt ?? 0) > at) return 'resume-superseded';
  }
  return undefined;
}

/**
 * Sweep informational notifications so expired/recovered run failures and already-read
 * items older than the recent window do not stay resident in active snapshots forever.
 */
export async function reconcileInfoNotifications(
  core: ReconciliationCore,
  options: { now?: number | (() => number); recentWindowMs?: number } = {},
): Promise<NotificationReconciliation> {
  const now = typeof options.now === 'number' ? options.now : (options.now ?? Date.now)();
  const windowMs = options.recentWindowMs ?? RECENT_INFO_NOTIFICATION_WINDOW_MS;
  const candidates = await activeCandidates(core, 'info');
  const cleared: { key: string; reason: string }[] = [];
  const archived: { key: string; reason: string }[] = [];
  let kept = 0;
  for (const { value: notice, key, revision } of candidates) {
    if (!notice) continue;
    let clearReason: string | undefined;
    let archiveReason: string | undefined;

    if (key.startsWith('run:') && notice.sourceExecutionId && core.getExecutionMeta) {
      const exec = (await core.getExecutionMeta(notice.sourceExecutionId))?.value;
      if (!exec) {
        clearReason = 'run-expired';
      } else if (exec.status === 'failed' || exec.status === 'ambiguous') {
        if (await isExecutionFailureResolved(core, notice.sourceExecutionId, exec)) {
          clearReason = 'run-recovered';
        }
      }
    }

    if (!clearReason) {
      const read = Boolean(notice.readAt || notice.unread === false);
      const occurredAt = notice.occurredAt ?? notice.createdAt ?? 0;
      if (read && occurredAt > 0 && now - occurredAt > windowMs) {
        if (key.startsWith('run:') || key.startsWith('session-reply:')) {
          clearReason = 'info-expired';
        } else if (core.archiveNotification) {
          archiveReason = 'info-aged';
        }
      }
    }

    try {
      if (clearReason) {
        await core.clearNotification(key, { expectedRevision: revision });
        cleared.push({ key, reason: clearReason });
      } else if (archiveReason && core.archiveNotification) {
        await core.archiveNotification(key, { expectedRevision: revision });
        archived.push({ key, reason: archiveReason });
      } else {
        kept += 1;
      }
    } catch {
      kept += 1;
    }
  }
  return { cleared, archived, kept };
}

/** Native pending callbacks do not survive restart. Inspect only identity/status before clearing an orphan. */
export async function clearOrphanedInputNotifications(
  core: Pick<CoreStore, 'listNotificationProjected' | 'clearNotification'>,
  interactions: () => readonly { readonly id: string }[],
  failedSessions: ReadonlySet<string> = new Set(),
): Promise<void> {
  const candidates = await core.listNotificationProjected(value => ({ occurrenceId: value.occurrenceId, ended: isEndedNotification(value), sessionId:value.sourceSessionId }));
  for (const row of candidates) {
    if (row.value.sessionId && failedSessions.has(row.value.sessionId)) continue;
    if (!row.value.ended && row.key.startsWith('input:') && !interactions().some(item => `input:${item.id}` === row.key)) {
      await core.clearNotification(row.key, { occurrenceId: row.value.occurrenceId });
    }
  }
}


const safeWakeAt = (ts: number): number => Math.max(0, Math.min(Math.trunc(ts), Number.MAX_SAFE_INTEGER - 1));

/** One lifecycle for live and durable native input notification projections. */
export class NativeInputNotifications {
  private readonly known = new Map<string, {phase:'present'|'clearing'}>();
  private readonly work = new Set<Promise<void>>();
  private closed = false;
  private restoring = false;
  private restorePromise?: Promise<void>;
  private paused = false;
  private dirty = false;
  constructor(private readonly core: Pick<CoreStore,'listNotificationProjected'|'getNotification'|'clearNotification'>,
    private readonly native: Pick<import('./harness').HarnessAdapter,'interactions'|'interactionPending'|'restoreQuestionInteractions'>,
    private readonly narrator: Pick<import('./run-narrator').RunNarrator,'interaction'>,
    private readonly onError: (error:unknown)=>void = ()=>{}) {}
  private track(operation:Promise<void>) {
    const task=operation.catch(this.onError);this.work.add(task);
    void task.then(()=>this.work.delete(task));
  }
  changed() {
    if(this.closed||this.restoring)return;
    if(this.paused){this.dirty=true;return;}
    const interactions=this.native.interactions(),pending=new Set(interactions.map(item=>item.id));
    for(const [id,previous] of this.known)if(!pending.has(id)&&previous.phase!=='clearing') {
      const attempt={phase:'clearing' as const};
      this.known.set(id,attempt);
      this.track((async()=>{
        try {
          const row=await this.core.getNotification(`input:${id}`);
          if(this.known.get(id)!==attempt)return;
          if(row&&!isEndedNotification(row.value))await this.core.clearNotification(row.key,{occurrenceId:id});
          if(this.known.get(id)===attempt)this.known.delete(id);
        } catch(error) {
          // A later native change may retry; an old failure cannot revoke a
          // replacement occurrence which reappeared while this write waited.
          if(this.known.get(id)===attempt)this.known.set(id,{phase:'present'});
          throw error;
        }
      })());
    }
    for(const item of interactions)if(this.known.get(item.id)?.phase!=='present') {
      const attempt={phase:'present' as const};
      this.known.set(item.id,attempt);
      this.track((async()=>{
        try {
          const row=await this.core.getNotification(`input:${item.id}`);
          if(row?.value.occurrenceId===item.id)return;
          await this.narrator.interaction(item,()=>this.native.interactionPending(item));
        } catch(error) {
          if(this.known.get(item.id)===attempt)this.known.delete(item.id);
          throw error;
        }
      })());
    }
  }
  async restore(sessionIds: Iterable<string>) {
    const run = (async () => {
      this.restoring=true;
      let failedSessions: ReadonlySet<string>;
      try {
        const rows=await this.core.listNotificationProjected(value=>({id:value.occurrenceId,sessionId:value.sourceSessionId,callId:value.nativeQuestionCallId,ended:isEndedNotification(value)}));
        const identities=rows.flatMap(row=>row.key.startsWith('input:')&&row.value.id&&row.value.sessionId&&row.value.callId
          ? [{id:row.value.id,sessionId:row.value.sessionId,callId:row.value.callId,ended:row.value.ended}] : []);
        failedSessions=await this.native.restoreQuestionInteractions(sessionIds,identities);
      } finally { this.restoring=false; }
      if(this.closed)return;
      this.changed();await this.drain();
      await clearOrphanedInputNotifications(this.core,()=>this.native.interactions(),failedSessions);
    })();
    this.restorePromise=run;
    try { await run; }
    finally { if(this.restorePromise===run)this.restorePromise=undefined; }
  }
  pause(): void {
    this.paused=true;
  }
  async parkSnapshot(): Promise<{idle:boolean;nextWakeAt:number|null}> {
    return {
      idle:!this.restoring&&!this.restorePromise&&this.work.size===0&&!this.dirty,
      nextWakeAt:this.dirty?safeWakeAt(Date.now()):null,
    };
  }
  resume(): void {
    if(!this.paused)return;
    this.paused=false;
    if(this.dirty){this.dirty=false;this.changed();}
  }
  async drain() {while(this.work.size)await Promise.all([...this.work]);}
  async close() {this.closed=true;await this.restorePromise?.catch(()=>{});await this.drain();}
}
