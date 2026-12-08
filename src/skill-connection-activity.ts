import { createHash } from 'node:crypto';
import { activeExecutionStatus } from './core/execution-retention';
import { dependencyKey } from './core/query-dependencies';
import { summarySentence } from './core/run-event-rules';
import type { CoreStore } from './core/store';
import type { SkillConnectionOperation } from './skill-connection-calls';
import type { SkillConnectionTurn } from './skill-connection-coordinator';
import { connectionSession } from './skill-connection-session';
import type { ExecutionMeta } from './core/execution-store';
import type { SkillConnectionInboxItem } from './skill-connection-inbox';
import type { NotificationMetadata } from './core/types';
import { CoreRecordNotFoundError, RevisionConflictError } from './core/store-errors';
import { HttpError } from './http/status-error';
import { executionStatus, type ExecutionObservation } from './execution/status';

export interface SkillConnectionFailure {
  executionId?: string;
  executionKey?: string;
  pendingFailureKey?: string;
}

export interface SkillConnectionActivityItem {
  id: string;
  kind: 'turn' | 'native';
  title: string;
  status: SkillConnectionTurn['status'] | 'ongoing' | 'needs-input' | 'queued';
  itemKey?: string;
  eventId?: string;
  sessionId?: string;
  requestId?: string;
  script?: SkillConnectionTurn['script'];
  skillVersion?: string;
  startedAt: number;
  finishedAt?: number;
  summary?: string;
  error?: string;
}

/** Read projection only. New scripts have one authoritative SDK step execution receipt. */
export async function scriptExecutionTurns(core: CoreStore, connectionId: string, options: { since?: number; finishedSince?: number; itemKey?: string; turnId?: string; limit?: number } = {}) {
  const rows: Array<{ value: SkillConnectionTurn }> = [];
  let cursor: string | undefined;
  do {
    const page = await core.queryExecutionMeta({ connectionId, kind: 'other', limit: 100, ...(cursor ? { cursor } : {}) });
    for (const row of page.rows) {
      if (options.since !== undefined && row.value.startedAt <= options.since) return { rows };
      // Start order cannot exclude an older turn that only just finished.
      if (options.finishedSince !== undefined && (!['completed', 'failed', 'cancelled'].includes(row.value.status)
        || (row.value.finishedAt ?? row.value.startedAt) <= options.finishedSince)) continue;
      const execution = await core.getExecution(row.key);
      const saved = execution?.value.result as { started?: boolean; value?: SkillConnectionTurn } | undefined;
      const turn = saved?.started ? execution?.value.input as unknown as SkillConnectionTurn : saved?.value;
      if (!turn || turn.handler !== 'script' || turn.connectionId !== connectionId) continue;
      if (options.itemKey && turn.itemKey !== options.itemKey || options.turnId && turn.id !== options.turnId) continue;
      rows.push({ value: saved?.started ? { ...turn, status: 'unknown' }
        : { ...turn, ...(turn.finishedAt === undefined && row.value.finishedAt !== undefined ? { finishedAt: row.value.finishedAt } : {}) } });
      if (options.limit && rows.length >= options.limit) return { rows };
    }
    cursor = page.nextCursor;
  } while (cursor);
  return { rows };
}

const newest = (a: { startedAt: number; id: string }, b: { startedAt: number; id: string }) => b.startedAt - a.startedAt || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);
const validLimit = (limit: number) => {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new Error('limit 需要 1 到 100 的整数');
};
const label = (turn: Pick<SkillConnectionTurn, 'itemLabel'>) => {
  const value = turn.itemLabel?.trim() || '事项';
  return value.length > 28 ? `${value.slice(0, 27)}…` : value;
};

/** Only an unread notice is a failed *alert*; the execution retains its failed status. */
export function connectionFailureUnseen(
  latest: Pick<ExecutionMeta, 'id' | 'status' | 'finishedAt'> | undefined,
  notice?: Pick<NotificationMetadata, 'sourceExecutionId' | 'readAt' | 'archivedAt' | 'clearedAt' | 'resolvedAt'>,
): boolean {
  if (!latest || (latest.status !== 'failed' && latest.status !== 'cancelled')) return false;
  // Missing/older notices must not silently hide a real, new failure.
  if (!notice || notice.sourceExecutionId !== latest.id) return true;
  // Native recovery reuses the execution ID. Only an acknowledgement made
  // after this outcome can consume the new failure.
  const acknowledgedAt = Math.max(notice.readAt ?? 0, notice.archivedAt ?? 0, notice.clearedAt ?? 0, notice.resolvedAt ?? 0);
  return !acknowledgedAt || latest.finishedAt !== undefined && acknowledgedAt < latest.finishedAt;
}

/** An archived, read notification is the receipt for a pre-Session delivery error.
 * No separate failure-read table or changed execution status is necessary. */
const deliveryReadKey = (connectionId: string) => `connection-delivery-read:${connectionId}`;
const executionReadKey = (connectionId: string) => `connection-execution-read:${connectionId}`;
const executionFailureKey = (execution: ExecutionMeta | undefined) => execution && (execution.status === 'failed' || execution.status === 'cancelled')
  ? createHash('sha256').update(JSON.stringify([execution.id, execution.recoveredFromTurn, execution.finishedAt])).digest('hex') : undefined;

/** Current summaries are bounded projections; detail reads retain the original turns. */
export class SkillConnectionActivity {
  constructor(private readonly core: CoreStore, private readonly native?: { isRunning(id: string): boolean; needsInput(id: string): boolean; requestActivity?: ExecutionObservation['requestActivity'] }) {}

  private nativeItem(run: ExecutionMeta): SkillConnectionActivityItem {
    const observed = executionStatus(run, this.native?.requestActivity ? {
      requestActivity: (sessionId,requestId,afterSeq) => this.native!.requestActivity!(sessionId,requestId,afterSeq), needsInput: id => this.native!.needsInput(id),
    } : undefined);
    const status = observed === 'needs-input' ? 'waiting' : observed === 'cancel-requested' ? 'running'
      : observed === 'cancelled' ? 'failed' : observed;
    return { id: run.id, kind: 'native', title: summarySentence(run.summary)?.split('\n')[0]?.slice(0, 160) || '连线对话', status,
      sessionId: run.sessionId, requestId: run.id, startedAt: run.startedAt, finishedAt: run.finishedAt, error: run.error };
  }

  async list(connectionId: string, limit = 30) {
    validLimit(limit);
    this.core.dependencies?.read(dependencyKey('source', `connection-session:${connectionId}`));
    const [sessionId, executions, scriptExecutions, pending] = await Promise.all([
      connectionSession(this.core, connectionId),
      this.core.queryExecutionMeta({ connectionId, kind: 'agent', limit: Math.max(limit, 5) }),
      this.core.queryExecutionMeta({ connectionId, kind: 'other', limit: 5 }),
      // The status is independent of the caller's page size (the canvas requests one execution).
      this.core.queryRecords<SkillConnectionInboxItem>('records', { prefix: 'skill-inbox:', filters: [{ field: 'connectionId', value: connectionId }, { field: 'status', value: 'pending' }], orderBy: { field: 'receivedAt', direction: 'asc' }, limit: 100 }),
    ]);
    const activeScripts = scriptExecutions.rows.filter(row => row.value.kind === 'other' && activeExecutionStatus(row.value.status));
    const runningInbox = activeScripts.length
      ? (await this.core.queryRecords<SkillConnectionInboxItem>('records', { prefix: 'skill-inbox:', filters: [{ field: 'connectionId', value: connectionId }, { field: 'status', value: 'running' }], orderBy: { field: 'receivedAt', direction: 'asc' }, limit: 20 }))
          .rows.filter(row => row.value.connectionId === connectionId && row.value.status === 'running')
      : [];
    const scriptRunning = runningInbox.length > 0;
    const blocked = pending.rows.filter(row => Boolean(row.value.error));
    // An inbox revision changes when a retry fails again, even if the error text is unchanged.
    const pendingFailureKey = blocked.length
      ? createHash('sha256').update(JSON.stringify(blocked.map(row => [row.key, row.revision, row.value.error]))).digest('hex') : undefined;
    const items = executions.rows.slice(0, limit).map(row => this.nativeItem(row.value));
    const latest = executions.rows[0]?.value;
    const latestForSession = executions.rows.find(row => row.value.kind === 'agent' && row.value.sessionId === sessionId)?.value;
    const activeRun = executions.rows.find(row => row.value.kind === 'agent' && activeExecutionStatus(row.value.status))?.value;
    const activeTurn = latestForSession && activeExecutionStatus(latestForSession.status) ? latestForSession : activeRun;
    // A completed execution receipt settles before DSH clears agent.status; never report that completed turn as running.
    const nativeRunning = (Boolean(this.native?.isRunning(sessionId)) && (latestForSession ? activeExecutionStatus(latestForSession.status) : true))
      || Boolean(activeRun?.sessionId && this.native?.isRunning(activeRun.sessionId));
    const executionKey = executionFailureKey(latest);
    const [notice, receipt, executionReceipt] = await Promise.all([
      executionKey && latest
        ? this.core.getNotification(`run:${latest.fingerprint ?? latest.id}`) : undefined,
      pendingFailureKey ? this.core.getNotification(deliveryReadKey(connectionId)) : undefined,
      executionKey ? this.core.getNotification(executionReadKey(connectionId)) : undefined,
    ]);
    const pendingFailureRead = !!pendingFailureKey && receipt?.value.occurrenceId === pendingFailureKey && !!receipt?.value.readAt;
    const executionRead = executionReceipt?.value.sourceExecutionId === latest?.id
      && executionReceipt?.value.occurrenceId === executionKey && !!executionReceipt?.value.readAt;
    const executionUnseen = !!executionKey && !executionRead && connectionFailureUnseen(latest, notice?.value);
    const failure: SkillConnectionFailure = {
      ...(executionUnseen ? { executionId: latest!.id, executionKey } : {}),
      ...(pendingFailureKey && !pendingFailureRead ? { pendingFailureKey } : {}),
    };
    const needsInput = Boolean(this.native?.needsInput(sessionId)) || Boolean(activeRun?.sessionId && this.native?.needsInput(activeRun.sessionId));
    const status = needsInput ? 'needs-input' as const
      : (nativeRunning || scriptRunning) ? 'running' as const
      : failure.executionId || failure.pendingFailureKey ? 'failed' as const : 'idle' as const;
    let activeSourceNodeIds: string[] | undefined;
    let activeTargetNodeIds: string[] | undefined;
    let activeFlow: boolean | undefined;
    if (status === 'running') {
      const sourceIds = new Set<string>();
      for (const row of runningInbox) {
        if (row.value.noteId && !row.value.noteId.startsWith('connection:')) sourceIds.add(row.value.noteId);
      }
      const activeStarts = [
        ...(nativeRunning && activeTurn ? [activeTurn.startedAt] : []),
        ...(scriptRunning ? activeScripts.map(row => row.value.startedAt) : []),
      ];
      const minActiveStart = activeStarts.length ? Math.min(...activeStarts) : 0;
      const startedOps = (await this.core.queryRecords<SkillConnectionOperation>('records', {
        prefix: 'skill-operation:',
        filters: [{ field: 'connectionId', value: connectionId }, { field: 'status', value: 'started' }],
        orderBy: { field: 'startedAt', direction: 'desc' },
        limit: 10,
      })).rows.filter(row => row.value.connectionId === connectionId && row.value.status === 'started' && row.value.startedAt >= minActiveStart);
      const targetIds = new Set(startedOps.map(row => row.value.noteId).filter((id): id is string => typeof id === 'string' && id.length > 0));
      let supervisionOnly = false;
      if (nativeRunning && activeTurn) {
        if (activeTurn.id.startsWith('connection-event:')) {
          const leaderId = activeTurn.id.slice('connection-event:'.length);
          const leader = await this.core.readRecord<SkillConnectionInboxItem>('records', `skill-inbox:${leaderId}`);
          if (leader?.value.connectionId === connectionId) {
            const batchIds = leader.value.delivery?.inboxIds?.length ? leader.value.delivery.inboxIds : [leader.value.id];
            const batchRows = await Promise.all(batchIds.slice(0, 50).map(id => id === leaderId ? leader : this.core.readRecord<SkillConnectionInboxItem>('records', `skill-inbox:${id}`)));
            const batch = batchRows.map(row => row?.value).filter((item): item is SkillConnectionInboxItem => Boolean(item && item.connectionId === connectionId));
            for (const item of batch) {
              if (item.noteId && !item.noteId.startsWith('connection:')) sourceIds.add(item.noteId);
            }
            supervisionOnly = !scriptRunning && targetIds.size === 0 && batch.length > 0 && batch.every(item => Boolean(item.scriptReviewFingerprint));
          }
        } else if (activeTurn.sessionMessage?.sourceSessionId) {
          const sourceSession = await this.core.getSession(activeTurn.sessionMessage.sourceSessionId);
          if (sourceSession?.value.noteId) sourceIds.add(sourceSession.value.noteId);
        }
      }
      const manualChatOnly = !scriptRunning && Boolean(activeTurn && (activeTurn.humanInput || activeTurn.replyOrigin === 'user'))
        && sourceIds.size === 0 && targetIds.size === 0;
      activeFlow = !(manualChatOnly || supervisionOnly);
      if (sourceIds.size) activeSourceNodeIds = [...sourceIds];
      if (targetIds.size) activeTargetNodeIds = [...targetIds];
    }
    return { items, sessionId, latestTitle: items[0]?.title,
      pending: pending.rows.filter(row => row.value.status === 'pending').map(row => row.value), status,
      ...(activeFlow !== undefined ? { activeFlow } : {}),
      ...(activeSourceNodeIds ? { activeSourceNodeIds } : {}),
      ...(activeTargetNodeIds ? { activeTargetNodeIds } : {}),
      ...(failure.executionId || failure.pendingFailureKey ? { failure } : {}),
      ...(pendingFailureKey ? { pendingFailureKey, pendingFailureRead } : {}) };
  }

  /** Acknowledge exactly the occurrences captured before opening a conversation. */
  async readFailure(connectionId: string, failure: SkillConnectionFailure): Promise<{ accepted: boolean }> {
    let accepted = false;
    if (failure.executionId && failure.executionKey) {
      const key = executionReadKey(connectionId);
      const observed = (await this.core.getExecutionMeta(failure.executionId))?.value;
      const [receipt, notice] = await Promise.all([
        this.core.getNotification(key),
        observed?.connectionId === connectionId ? this.core.getNotification(`run:${observed.fingerprint ?? observed.id}`) : undefined,
      ]);
      // Capture the notice before validating the current attempt. Its revision
      // then protects a newer outcome even when native recovery reuses the ID.
      const latest = (await this.core.queryExecutionMeta({ connectionId, kind: 'agent', limit: 1 })).rows[0]?.value;
      if (latest?.id === failure.executionId && executionFailureKey(latest) === failure.executionKey) {
        try {
          await this.core.upsertNotification({
            key, occurrenceId: failure.executionKey, sourceExecutionId: latest.id,
            kind: 'info', title: '已查看连线错误', body: '',
            sourceConnectionId: connectionId, target: { type: 'connection', id: connectionId },
            unread: false, resolved: true,
          }, { expectedRevision: receipt?.revision ?? null });
          accepted = true;
        } catch (error) {
          if (!(error instanceof RevisionConflictError)) throw error;
        }
        if (accepted) {
          if (notice?.value.sourceExecutionId === latest.id && !notice.value.readAt) {
            try {
              await this.core.markNotificationRead(notice.key, { occurrenceId: notice.value.occurrenceId, expectedRevision: notice.revision });
            } catch (error) {
              // A newer notice keeps its own unread state. The captured failure
              // already has a durable receipt, including when Home owns its notice.
              if (!(error instanceof RevisionConflictError) && !(error instanceof CoreRecordNotFoundError)
                && !(error instanceof HttpError && error.status === 409)) throw error;
            }
          }
        }
      }
    }
    if (failure.pendingFailureKey) accepted = (await this.readPendingFailure(connectionId, failure.pendingFailureKey)).accepted || accepted;
    return { accepted };
  }

  /** Only a freshly viewed, still-current delivery failure can be acknowledged. */
  async readPendingFailure(connectionId: string, failureKey: string): Promise<{ accepted: boolean }> {
    const receipt = await this.core.getNotification(deliveryReadKey(connectionId));
    if ((await this.list(connectionId, 1)).pendingFailureKey !== failureKey) return { accepted: false };
    // Notification read/archive semantics already provide durable per-occurrence receipts.
    // Keep this internal receipt out of recent and popup notifications.
    try {
      await this.core.upsertNotification({
        key: deliveryReadKey(connectionId), occurrenceId: failureKey,
        kind: 'info', title: '已查看连线投递诊断', body: '',
        sourceConnectionId: connectionId, target: { type: 'connection', id: connectionId },
        unread: false, resolved: true,
      }, { expectedRevision: receipt?.revision ?? null });
    } catch (error) {
      if (error instanceof RevisionConflictError) return { accepted: false };
      throw error;
    }
    return { accepted: true };
  }

  async history(connectionId: string, itemKey?: string, limit = 100, turnId?: string) {
    validLimit(limit);
    const [scripts, native] = await Promise.all([
      scriptExecutionTurns(this.core, connectionId, { itemKey, turnId, limit }),
      itemKey || turnId ? Promise.resolve({ rows: [] }) : this.core.queryExecutionMeta({ connectionId, kind: 'agent', limit }),
    ]);
    const turnItems: SkillConnectionActivityItem[] = scripts.rows.map(({ value: turn }) => ({
      id: turn.id, kind: 'turn', title: turn.title ?? `${label(turn)}：本轮处理中`, status: turn.status,
      itemKey: turn.itemKey, eventId: turn.eventId, script: turn.script, skillVersion: turn.skillVersion,
      requestId: turn.requestId, startedAt: turn.startedAt,
      ...(turn.finishedAt ? { finishedAt: turn.finishedAt } : {}), ...(turn.summary ? { summary: turn.summary } : {}),
      ...(turn.error ? { error: turn.error } : {}),
    }));
    return [...native.rows.map(row => this.nativeItem(row.value)), ...turnItems].sort(newest).slice(0, limit);
  }
}
