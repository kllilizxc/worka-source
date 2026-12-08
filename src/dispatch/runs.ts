import { callerDesktop, isWorkspaceCaller, requireSameDesktop } from '../note-control';
import { HttpError } from '../http/status-error';
import { homeReplyRequestId, type HomeReply } from '../home-worker-reply';
import { RUN_DETAIL_CHUNK_LIMIT } from '../protocol';
import { activeExecutionStatus, clean, optionalText, text } from '../service-helpers';
import { RUN_DETAIL_LIMIT, RUN_LIST_LIMIT } from '../view-projections';
import type { DispatchHandlers } from './types';
import { archiveFailure, failureCards, retryRun, runTimeline, RUN_TIMELINE_PAGE_LIMIT, unarchiveFailure } from '../run-operations';

const RUN_NOTE_LIMIT = 20;

function boundedLimit(value: unknown, name: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) throw new HttpError(400, `${name} 需要正整数`);
  return value;
}

function boundedOffset(value: unknown, name: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new HttpError(400, `${name} 需要非负整数`);
  return value;
}

export const runHandlers = {
  'run.timeline': ({ service, input, caller }) => runTimeline(service, text(input.runId, 'runId'),
    caller.kind === 'agent' || input.afterSeq !== undefined || input.limit !== undefined
      ? { afterSeq: input.afterSeq, limit: input.limit ?? RUN_TIMELINE_PAGE_LIMIT } : undefined),
  'inference.run': ({ service, input, caller }) => service.infer(clean({ prompt: text(input.prompt, 'prompt'), requestId: optionalText(input.requestId), noteId: optionalText(input.noteId) }) as { prompt: string }, caller),
  'run.failures': async ({ service, input, caller }) => failureCards(service, caller.kind === 'agent' || caller.kind === 'action' && caller.noteId ? await callerDesktop(service.core, caller) : optionalText(input.desktopId), { includeIgnored: input.includeIgnored === true, includeResolved: input.includeResolved === true }),
  'run.retry': async ({ service, input, caller }) => {
    return retryRun(service, text(input.runId, 'runId'), caller, input.failedTurn);
  },
  'run.archiveFailure': ({ service, input }) => archiveFailure(service, input),
  'run.unarchiveFailure': ({ service, input }) => unarchiveFailure(service, input),
  'run.reconcile': async ({ service, input }) => {
    const runId = text(input.runId, 'runId');
    await service.reconcile(runId);
    const row = await service.core.getExecutionMeta(runId);
    if (!row) throw new HttpError(404, '找不到执行');
    return service.runView(row.value);
  },
  'run.list': async ({ service, input, caller }) => {
    const noteId = optionalText(input.noteId);
    const requestedLimit = input.limit === undefined ? undefined : boundedLimit(input.limit, 'limit');
    if (!noteId && requestedLimit === undefined) throw new HttpError(400, 'run.list 需要 noteId 或 limit');
    const limit = Math.min(requestedLimit ?? RUN_NOTE_LIMIT, RUN_LIST_LIMIT);
    const scoped = (caller.kind === 'agent' || caller.kind === 'action' && !!caller.noteId) && !await isWorkspaceCaller(service.core, caller);
    const desktop = scoped ? await callerDesktop(service.core, caller) : undefined;
    if (scoped && !desktop) throw new HttpError(403, '对象不属于当前桌面');
    const page = await service.core.queryExecutionMeta({ noteId, activeOnly: input.activeOnly === true, limit, cursor: optionalText(input.cursor) });
    const rows = desktop ? (await Promise.all(page.rows.map(async row => {
      const session = row.value.sessionId ? (await service.core.getSession(row.value.sessionId))?.value : undefined;
      const note = row.value.noteId ? (await service.core.getNote(row.value.noteId))?.value : undefined;
      const connection = row.value.connectionId ? await service.skillConnections.get(row.value.connectionId).catch(() => undefined) : undefined;
      const sessionDesktop = session ? await callerDesktop(service.core, {kind:'agent',sessionId:session.id}) : undefined;
      const owners = [note?.desktopId, sessionDesktop, connection?.desktopId].filter((value): value is string => !!value);
      return owners.length && owners.every(value => value === desktop) ? row : undefined;
    }))).filter((row): row is NonNullable<typeof row> => !!row) : page.rows;
    return { items: rows.map(row => service.runView(row.value)), nextCursor: page.nextCursor };
  },
  'run.get': async ({ service, input }) => {
    const row = await service.core.getExecutionMeta(text(input.runId, 'runId'));
    if (!row) throw new HttpError(404, '找不到执行');
    const run = service.runView(row.value);
    if (!row.value.sessionMessage?.homeReplyExpected || !['completed', 'failed', 'stopped'].includes(run.status)) return run;
    const replyId = homeReplyRequestId(row.key);
    const reply = (await service.core.readRecord<HomeReply>('records', replyId))?.value;
    if (!reply) return run;
    if (!reply.delivered) return { ...run, homeReplyPending: true };
    const delivery = await service.core.getExecutionMeta(replyId);
    return delivery && activeExecutionStatus(delivery.value.status) ? { ...run, homeReplyPending: true } : run;
  },
  'run.detail': async ({ service, input }) => {
    const runId = text(input.runId, 'runId');
    const meta = await service.core.getExecutionMeta(runId);
    if (!meta) throw new HttpError(404, '找不到执行');
    const offset = input.offset === undefined ? 0 : boundedOffset(input.offset, 'offset');
    const requestedLimit = input.limit === undefined ? RUN_DETAIL_LIMIT : boundedLimit(input.limit, 'limit');
    const limit = Math.min(requestedLimit, RUN_DETAIL_CHUNK_LIMIT);
    const chunk = await service.core.readExecutionDetail(runId, { offset, limit });
    return clean({ runId, offset, limit, detail: chunk.expired ? undefined : chunk.text, nextOffset: chunk.nextOffset, done: chunk.done, expired: chunk.expired });
  },
  'run.stop': async ({ service, input, caller }) => {
    for (const preview of await service.previews?.list() ?? []) if (preview.value.executionId === input.runId) {
      if (preview.value.noteId) await requireSameDesktop(service.core, caller, (await service.core.getNote(preview.value.noteId))?.value.desktopId);
      await service.previews?.stop(preview.value.key);
      return { accepted: true };
    }
    const row = await service.core.getExecutionMeta(text(input.runId, 'runId'));
    if (caller.kind === 'agent' && (row?.value.sessionId && row.value.sessionId === caller.sessionId || row?.value.scheduleId === 'workbench:daydream' || row?.key.startsWith('inference:'))) {
      throw new HttpError(403, '不能停止当前自身或宿主内部运行');
    }
    if (row?.value.kind === 'schedule' && typeof row.value.scheduleId === 'string') {
      try {
        if (await service.scheduler?.cancelExecution(row.key)) return { accepted: true };
      } catch (error) {
        const latest = await service.core.getExecutionMeta(row.key);
        if (latest && !activeExecutionStatus(latest.value.status)) return { accepted: true, message: '执行已结束' };
        throw error;
      }
      const latest = await service.core.getExecutionMeta(row.key);
      if (latest && !activeExecutionStatus(latest.value.status)) return { accepted: true, message: '执行已结束' };
      throw new HttpError(409, '该计划执行已不在运行');
    }
    if (!row?.value.sessionId && !row?.key.startsWith('inference:')) throw new HttpError(409, '该执行没有可停止的会话'); return service.stopRun(row.key);
  },
} satisfies DispatchHandlers;
