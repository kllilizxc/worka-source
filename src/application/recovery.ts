import type { CoreStore } from '../core/store';
import { CoreRecordNotFoundError } from '../core/store';
import type { CodeEngine } from './contracts';
import type { SessionApplication } from './sessions';
import type { DesktopTemplates } from '../desktop-template';
import type { RunNarrator } from '../run-narrator';
import { recoverNoteCreations } from '../note-creation-operation';
import { initializeNoteConfig } from '../note-config';
import { RUN_LIST_LIMIT } from '../view-projections';
import { HOME_WORKER_PENDING_PREFIX, homeReplyRequestId, homeWorkerAmbiguousOutcome, releaseUnadmittedHomeWorkerReply, type HomeReply } from '../home-worker-reply';

export interface RecoveryCapabilities {
  readonly core: CoreStore;
  readonly dataRoot: string;
  readonly engine: () => CodeEngine | undefined;
  readonly desktopTemplates: Pick<DesktopTemplates, 'recover' | 'sources'>;
  readonly marketPublisher?: Pick<import('../market/publisher').MarketPublisher, 'recover'>;
  readonly market?: Pick<import('../market/service').NoteMarket, 'recover'>;
  readonly narrator: Pick<RunNarrator, 'start'>;
  readonly sessions: Pick<SessionApplication, 'reconcile' | 'repairTerminalTurn' | 'sessionIds'> & Partial<Pick<SessionApplication, 'resumeInterrupted' | 'deliverWorkerOutcome' | 'deliverAmbiguousWorkerOutcome' | 'recoverWorkerOutcome' | 'resumeHomeReply' | 'reconcileHomeReplySession'>>;
  readonly onRepairError?: (error: unknown) => void;
}
/** Recovery orders durable owners; it never retries a potentially delivered operation. */
export class WorkbenchRecovery {
  constructor(private readonly host: RecoveryCapabilities) {}
  async initialize() {
    await recoverNoteCreations({ core: this.host.core, dataRoot: this.host.dataRoot, engine: this.host.engine(), desktopSources: this.host.desktopTemplates.sources });
    this.host.narrator.start();
    for (const row of await this.host.core.listNotes({ includeArchived: true })) await initializeNoteConfig(this.host.core, row.key);
    await this.host.desktopTemplates.recover();
    await this.host.market?.recover();
    await this.host.marketPublisher?.recover();
    for (const row of await this.host.core.listSessions()) this.host.sessions.sessionIds.add(row.key);
    let cursor: string | undefined;
    do {
      const page = await this.host.core.queryExecutionMeta({ kind: 'agent', limit: RUN_LIST_LIMIT, cursor });
      for (const row of page.rows) {
        let current = row.value;
        if (['started', 'accepted', 'running', 'cancel-requested', 'ambiguous', 'unknown'].includes(current.status) || current.error === 'interrupted' || current.replyProjectionPending) {
          // Reconcile before appending an abort. Otherwise that maintenance
          // event could be mistaken for an earlier native receipt and rewrite
          // an already-persisted ambiguous outcome as cancelled.
          try { current = (await this.host.sessions.reconcile(row.key)).value; }
          catch (error) {
            if (error instanceof CoreRecordNotFoundError || error instanceof Error && error.message === '找不到执行') continue;
            this.host.onRepairError?.(new Error(`Execution ${row.key} recovery was skipped: ${String(error)}`, {cause:error}));
            continue;
          }
        }
        // Earlier releases could persist a terminal repairable outcome before
        // closing its native turn. Only the exclusively bound request is safe.
        try { await this.host.sessions.repairTerminalTurn(current); }
        catch (error) { this.host.onRepairError?.(error); }
      }
      cursor = page.nextCursor;
    } while (cursor);
    // Collapse old history after recovery has had a chance to inspect every
    // active agent execution. The store makes this a no-op when no bound was
    // configured (for example in lightweight embedders and unit tests).
    await this.host.core.pruneExecutions();
  }

  /** Run after providers and note runtimes are ready; connection inputs use their own bounded drain. */
  async resumeInterruptedUsers() {
    if (!this.host.sessions.resumeInterrupted) return;
    const cutoff = Date.now() - 7 * 86_400_000;
    for (const status of ['ambiguous', 'failed'] as const) {
      let cursor: string | undefined;
      do {
        const page = await this.host.core.queryExecutionMeta({ kind: 'agent', status, limit: RUN_LIST_LIMIT, cursor });
        for (const row of page.rows) {
          if (row.value.startedAt < cutoff) break;
          if (row.value.connectionId && row.key.startsWith('connection-event:') || !row.value.hostInterrupted || row.value.shutdownResumeUsed) continue;
          try { await this.host.sessions.resumeInterrupted(row.key); }
          catch (error) { this.host.onRepairError?.(error); }
        }
        if (!page.rows.length || page.rows[page.rows.length - 1]!.value.startedAt < cutoff) break;
        cursor = page.nextCursor;
      } while (cursor);
    }
  }

  /** Revisit committed worker outcomes after providers and the native host are ready. */
  async resumeHomeReplies() {
    if (!this.host.sessions.deliverWorkerOutcome) return;
    const reconciledSessions = new Set<string>();
    // Only unresolved handoffs are indexed here. Delivered tombstones remain
    // addressable by request identity for late replies but are never scanned.
    for await (const pending of this.host.core.scanRecords<{workerRequestId:string;replyRequestId?:string}>('records', {prefix: HOME_WORKER_PENDING_PREFIX})) {
      const id = pending.value.workerRequestId;
      const replyRequestId = pending.value.replyRequestId;
      const reply = (await this.host.core.readRecord<HomeReply>('records', homeReplyRequestId(id, replyRequestId)))?.value;
      if (!reply || reply.delivered || reply.workerRequestId !== id) continue;
      let run = (await this.host.core.getExecutionMeta(id))?.value;
      if (run?.activeContinuationId && run.status === 'ambiguous') {
        run = (await this.host.sessions.reconcile(id)).value;
      }
      const identity = run
        ? (run.sessionMessage?.homeReplyExpected ? run : {...run, sessionMessage:{sourceSessionId:reply.homeSessionId,homeReplyExpected:true as const}})
        : {id,sessionId:reply.workerSessionId,sessionMessage:{sourceSessionId:reply.homeSessionId,homeReplyExpected:true as const}};
      try {
        // Terminal projection and delivery have one owner, including saved reply content.
        if (run && ['completed', 'failed', 'cancelled'].includes(run.status)) {
          await this.host.sessions.reconcile(id);
          if (reply.replyRequestId === undefined) continue;
        }
        // A worker can reply explicitly before its own turn has finished.
        if (reply.content !== undefined && this.host.sessions.resumeHomeReply) {
          await this.host.sessions.resumeHomeReply(identity, reply.content, reply.replyRequestId);
        } else if (!run && reply.replyRequestId === undefined) {
          await releaseUnadmittedHomeWorkerReply(this.host.core, id);
        } else if (run?.status === 'needs-input') {
          // The native answer may have completed while Worka was stopped.
          if (run.sessionId && this.host.sessions.reconcileHomeReplySession) {
            if (reconciledSessions.has(run.sessionId)) continue;
            reconciledSessions.add(run.sessionId);
            await this.host.sessions.reconcileHomeReplySession(run.sessionId);
          } else await this.host.sessions.reconcile(id);
        } else if (run?.status === 'ambiguous') {
          if (this.host.sessions.deliverAmbiguousWorkerOutcome) await this.host.sessions.deliverAmbiguousWorkerOutcome(identity);
          else if (this.host.sessions.resumeHomeReply) await this.host.sessions.resumeHomeReply(identity, homeWorkerAmbiguousOutcome(run));
        }
      } catch (error) { this.host.onRepairError?.(error); }
    }
  }
}
