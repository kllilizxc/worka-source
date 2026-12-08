import type { ComponentActivitySnapshot, ComponentFailure, ComponentTaskActivity } from '@dsh-workbench/runtime/internal';
import type { CoreStore } from '../core/store';
import type { SessionRef } from '../core/types';
import type { ExecutionMeta } from '../core/execution-store';
import type { ExecutionObservation } from '../execution/status';
import { runView } from '../view-projections';

export function componentActivityFeed(core: Pick<CoreStore, 'getExecutionMeta' | 'getSession' | 'listNotificationProjected' | 'listSessions' | 'queryExecutionMeta' | 'subscribe'>, sessionView?: (session: SessionRef) => {status?: string; parentId?: string}, onDispose?: (dispose:()=>void)=>void, observation?: ExecutionObservation) {
  const cached = new Map<string, ExecutionMeta | undefined>();
  const versions = new Map<string, number>();
  if (onDispose) onDispose(core.subscribe('executions', event=>{
    for (const change of event.changes) {
      for (const row of [change.previous,change.current]) {
        const run = row?.value as ExecutionMeta | undefined;
        if (!run || !['agent','subagent'].includes(run.kind)) continue;
        const sessionId = run.sessionId;
        if (!sessionId) continue;
        cached.delete(sessionId);
        versions.set(sessionId,(versions.get(sessionId) ?? 0)+1);
      }
    }
  }));
  const fromExecution = async (id: string): Promise<ComponentFailure | undefined> => {
    const row = await core.getExecutionMeta(id);
    if (!row?.value.sessionId) return undefined;
    const run = row.value;
    const session = await core.getSession(run.sessionId!);
    return {id: `execution:${id}`, executionId: id, sessionId: run.sessionId!, noteId: run.noteId,
      title: session?.value.title ?? run.sessionId!, status: run.status,
      at: run.finishedAt ?? run.startedAt, error: run.error?.slice(0, 16000)};
  };
  return {
    async snapshot(): Promise<ComponentActivitySnapshot> {
      // The desk agent's own session is plumbing, not a task the user started.
      const sessions = await core.listSessions();
      const titles = new Map(sessions.map(s => [s.key, s.value.title]));
      const notifications = (await core.listNotificationProjected(n => ({
        id: n.key, title: n.title ?? '', body: n.bodyPreview ?? n.summary ?? '', at: n.createdAt,
        resolved: n.resolved, unread: n.unread, sourceNoteId: n.sourceNoteId,
        sourceExecutionId: n.sourceExecutionId, sourceScheduleId: n.sourceScheduleId,
      }))).map(row => row.value);
      const failures: ComponentFailure[] = [];
      const latest = new Map<string, ExecutionMeta>();
      let cursor: string | undefined;
      do {
        const page = await core.queryExecutionMeta({status:'failed', limit:100, cursor});
        for (const row of page.rows) {
          if (!row.value.sessionId || !["agent","subagent"].includes(row.value.kind)) continue;
          const run = row.value;
          failures.push({id:`execution:${row.key}`,executionId:row.key,sessionId:run.sessionId!,noteId:run.noteId,
            title:titles.get(run.sessionId!) ?? run.sessionId!,status:run.status,
            at:run.finishedAt ?? run.startedAt,error:run.error?.slice(0,240)});
        }
        cursor = page.nextCursor;
      } while (cursor);
      // Native failures can exist without a Worka execution record.
      const covered = new Set(failures.map(f=>f.sessionId));
      for (const {key,value:s} of sessions) {
        if (s.status === 'failed' && !covered.has(key)) failures.push({id:`session:${key}`,sessionId:key,
          noteId:s.noteId,title:s.title ?? key,status:'failed',at:s.updatedAt});
      }
      // Populate a cold cache from paged execution metadata, rather than two
      // worker round trips for every historical session (most have no run).
      const missing = new Map(sessions.filter(row => !onDispose || !cached.has(row.key))
        .map(row => [row.key, versions.get(row.key)]));
      for (const {key} of sessions) {
        const value = cached.get(key);
        if (value && !missing.has(key)) latest.set(key, value);
      }
      if (missing.size) {
        const ranks = new Map<string, {updatedAt:number;key:string}>();
        for (const kind of ['agent', 'subagent'] as const) {
          let cursor: string | undefined;
          do {
            const page = await core.queryExecutionMeta({kind, limit:100, cursor});
            for (const row of page.rows) {
              const id = row.value.sessionId;
              if (!id || !missing.has(id)) continue;
              const previous = latest.get(id);
              const rank = ranks.get(id);
              if (!previous || row.value.startedAt > previous.startedAt ||
                  row.value.startedAt === previous.startedAt && (!rank || row.updatedAt > rank.updatedAt ||
                    row.updatedAt === rank.updatedAt && row.key.localeCompare(rank.key) > 0)) {
                latest.set(id, row.value);
                ranks.set(id, {updatedAt:row.updatedAt,key:row.key});
              }
            }
            cursor = page.nextCursor;
          } while (cursor);
        }
        for (const [id, version] of missing)
          if (onDispose && versions.get(id) === version) cached.set(id, latest.get(id));
      }
      const sessionIds = new Set(sessions.map(s=>s.key));
      for (const key of cached.keys()) if (!sessionIds.has(key)) {cached.delete(key);versions.delete(key);}
      const tasks: ComponentTaskActivity[] = sessions.map(({value:s}) => {
        const latestRun = latest.get(s.id), live = sessionView?.(s);
        const native = latestRun?.kind === 'agent' && !!latestRun.sessionId;
        const activity = native ? observation?.requestActivity(latestRun!.sessionId!, latestRun!.id, latestRun!.nativeRecoveryAfterSeq) : undefined;
        const runStatus = latestRun && runView(latestRun, {observation: observation && {
          requestActivity: () => activity, needsInput: id => observation.needsInput(id),
        }}).status;
        const busy = live?.status === 'running' || live?.status === 'needs-input';
        // Conversation activity can belong to a newer request than the retained
        // result. Keep that activity, without attaching the old run's identity.
        const ownsActivity = ['running', 'needs-input', 'stopping'].includes(runStatus ?? '') && (!native || activity === 'running');
        const run = busy && !ownsActivity ? undefined : latestRun;
        const parentSessionId = live?.parentId ?? s.parentSessionId ?? (typeof s.parentId === 'string' ? s.parentId : undefined);
        const status = run ? runStatus! : live?.status ?? s.status ?? 'unknown';
        const at = run?.finishedAt ?? run?.startedAt ?? s.lastReplyAt ?? s.updatedAt;
        return {sessionId:s.id,title:s.title ?? '对话',status,at,
          revision: `${run?.id ?? s.id}:${status}:${run ? (run.finishedAt ?? run.startedAt) : (s.lastReplyAt ?? at)}`,
          executionId:run?.id,parentSessionId,parentExecutionId:run?.parentExecutionId,
          noteId:run?.noteId ?? s.noteId,desktopId:s.desktopId,seenReplyAt:s.seenReplyAt,lastReplyAt:s.lastReplyAt,
          summary:run?.summary?.slice(0,1000),error:run?.error?.slice(0,1000),
          scope:parentSessionId || run?.parentExecutionId || run?.kind === 'subagent' ? 'subtask' : run ? 'execution' : 'reply'};
      });
      // Next-step commands have one acceptance surface: the native composer.
      return {notifications,failures,tasks};
    },
    async readFailure(id: string): Promise<ComponentFailure | undefined> {
      if (id.startsWith('execution:')) return fromExecution(id.slice(10));
      if (!id.startsWith('session:')) return undefined;
      const key = id.slice(8), row = await core.getSession(key);
      return row ? {id,sessionId:key,noteId:row.value.noteId,title:row.value.title ?? key,
        status:row.value.status ?? 'unknown',at:row.value.updatedAt} : undefined;
    },
  };
}
