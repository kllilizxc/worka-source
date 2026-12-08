import { createHash } from 'node:crypto';
import type { CoreStore } from './core/store';
import type { ExecutionMeta } from './core/execution-store';
import type { ExecutionRef } from './core/types';
import { currentNotificationSession } from './notification-owner';
import { errorCode } from './execution/receipts';
import type { Caller } from './application/contracts';
import { SerialLanes } from './execution/serial-lanes';

/** The primary receipt belongs to the host final result; explicit messages have independent identities. */
export type HomeReply = { workerRequestId: string; replyRequestId?: string; workerSessionId: string; homeSessionId: string; content?: string; explicitContent?: string; sourceExecutionId?: string; deliveryId?: string; delivered?: true };
const EMPTY_WORKER_OUTCOME = '工作会话本轮已结束，但没有记录可见回复。';
export type UsageMessageSkipRecord = { at: number; sessionId: string; senderSessionId?: string; requestId?: string; replyToRequestId?: string; reason: 'folded' | 'deduplicated' | 'rejected'; text?: string };
type Core = Pick<CoreStore, 'readRecord' | 'writeRecord' | 'commitRecords' | 'getSession' | 'getExecutionReceipt' | 'getExecutionMeta'>;
const keyOf = (id: string, replyRequestId?: string) => 'home-worker-reply:' + createHash('sha256').update(replyRequestId === undefined ? id : JSON.stringify([id, replyRequestId])).digest('hex');
const pendingKeyOf = (id: string, replyRequestId?: string) => 'home-worker-pending:' + createHash('sha256').update(replyRequestId === undefined ? id : JSON.stringify([id, replyRequestId])).digest('hex');
export const homeReplyRequestId = (id: string, replyRequestId?: string) => keyOf(id, replyRequestId);
export const HOME_WORKER_PENDING_PREFIX = 'home-worker-pending:';
export const USAGE_MESSAGE_SKIP_PREFIX = 'usage-message-skip:';

/** Clean up a reservation when pre-delivery fails before any execution receipt exists. */
export async function releaseUnadmittedHomeWorkerReply(core: Pick<CoreStore, 'readRecord' | 'commitRecords' | 'getExecutionReceipt'>, requestId: string): Promise<void> {
  if (await core.getExecutionReceipt(requestId)) return;
  const key = keyOf(requestId), pendingKey = pendingKeyOf(requestId);
  const [reply, pending] = await Promise.all([
    core.readRecord<HomeReply>('records', key),
    core.readRecord('records', pendingKey),
  ]);
  if (reply?.value.delivered || reply?.value.content !== undefined || reply?.value.explicitContent !== undefined) return;
  const writes: Parameters<CoreStore['commitRecords']>[0] = [
    ...(reply ? [{ table: 'records' as const, key, delete: true as const, expectedRevision: reply.revision }] : []),
    ...(pending ? [{ table: 'records' as const, key: pendingKey, delete: true as const, expectedRevision: pending.revision }] : []),
  ];
  if (!writes.length) return;
  try { await core.commitRecords(writes); }
  catch (error) { if (errorCode(error) !== 'revision-conflict') throw error; }
}

function compactProgress(value: string, maxChars: number): string {
  const chars = [...value.replace(/\s+/g, ' ').trim()];
  return chars.length <= maxChars ? chars.join('') : chars.slice(0, maxChars - 1).join('') + '…';
}

function parseToolLabel(text: string): string | undefined {
  const nl = text.indexOf('\n');
  const name = (nl >= 0 ? text.slice(0, nl) : text).trim();
  const rawArgs = nl >= 0 ? text.slice(nl + 1).trim() : '';
  if (!name) return undefined;
  if (name === 'workbench' && rawArgs) {
    try {
      const parsed = JSON.parse(rawArgs) as { method?: unknown };
      if (typeof parsed?.method === 'string' && parsed.method) return `workbench:${parsed.method}`;
    } catch { /* fall through */ }
  }
  if ((name === 'relay_codex_activity' || name === 'relay_claude_activity') && rawArgs) {
    try {
      const parsed = JSON.parse(rawArgs) as { phase?: unknown; activity?: { type?: unknown; title?: unknown; summary?: unknown } };
      if (parsed?.phase && parsed.phase !== 'started') return undefined;
      if (typeof parsed?.activity?.summary === 'string') {
        const inner = JSON.parse(parsed.activity.summary) as { method?: unknown };
        if (typeof inner?.method === 'string' && inner.method) return `workbench:${inner.method}`;
      }
      if (typeof parsed?.activity?.title === 'string' && parsed.activity.title) return parsed.activity.title;
    } catch { return undefined; }
  }
  return name;
}

/** Extract bounded last-step progress from recent transcript rows of the current turn. */
export function summarizeWorkerTail(messages: readonly { role: string; text: string }[]): string | undefined {
  let latestAssistant: string | undefined;
  let latestTool: string | undefined;
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]!;
    if (msg.role === 'user' || msg.role === 'system') break;
    if (msg.role === 'assistant' && !latestAssistant && msg.text.trim()) {
      latestAssistant = compactProgress(msg.text, 160);
    } else if (msg.role === 'tool' && !latestTool) {
      latestTool = parseToolLabel(msg.text);
    }
    if (latestAssistant && latestTool) break;
  }
  const parts = [
    ...(latestTool ? [`最近工具：${latestTool}`] : []),
    ...(latestAssistant ? [`最近输出：${latestAssistant}`] : []),
  ];
  return parts.length ? parts.join('；') : undefined;
}

export function homeWorkerAmbiguousOutcome(run: Pick<ExecutionRef, 'error'> & { readonly result?: unknown }, tailSummary?: string): string {
  const resultText = run.result && typeof run.result === 'object' && 'text' in run.result && typeof (run.result as { text?: unknown }).text === 'string'
    ? compactProgress((run.result as { text: string }).text, 160)
    : '';
  const head = !run.error
    ? '工作会话结果尚未确认，请查看该会话后决定是否继续。'
    : run.error === 'interrupted'
      ? '工作会话在运行中中断，自动续跑未完成。'
      : run.error;
  const progress = tailSummary?.trim() || (resultText ? `最近输出：${resultText}` : '');
  return progress ? `${head}\n中断前进展：${progress}` : head;
}

export async function recordUsageMessageSkip(core: Pick<CoreStore, 'writeRecord'>, record: UsageMessageSkipRecord): Promise<void> {
  const key = USAGE_MESSAGE_SKIP_PREFIX + createHash('sha256').update(JSON.stringify([
    record.sessionId, record.senderSessionId ?? null, record.requestId ?? null, record.reason, record.at,
  ])).digest('hex');
  await core.writeRecord('records', key, record).catch(() => undefined);
}
const lanesByCore = new WeakMap<object, SerialLanes<string>>();
function lanes(core: Core) {
  let value = lanesByCore.get(core);
  if (!value) { value = new SerialLanes(); lanesByCore.set(core, value); }
  return value;
}

/** Reserve before admission, so execution retention cannot erase an undelivered outcome. */
export async function reserveHomeWorkerReply(core: Core, requestId: string, workerSessionId: string, homeSessionId: string, replyRequestId?: string, content?: string) {
  const key = keyOf(requestId, replyRequestId);
  const trimmed = content?.trim();
  const value: HomeReply = {workerRequestId:requestId, ...(replyRequestId === undefined ? {} : {replyRequestId}), workerSessionId, homeSessionId, sourceExecutionId:requestId,
    ...(trimmed ? {content:trimmed, deliveryId:key} : {})};
  try {
    const [row] = await core.commitRecords([
      {table:'records',key,value,expectedRevision:null},
      {table:'records',key:pendingKeyOf(requestId, replyRequestId),value:{workerRequestId:requestId, ...(replyRequestId === undefined ? {} : {replyRequestId})},expectedRevision:null},
    ]);
    return row as import('./core/types').RecordSnapshot<HomeReply>;
  }
  catch (error) {
    if (errorCode(error) !== 'revision-conflict') throw error;
    const row = await core.readRecord<HomeReply>('records', key);
    const [reserved, actual] = row ? await Promise.all([currentNotificationSession(core,row.value.workerSessionId),currentNotificationSession(core,workerSessionId)]) : [];
    if (!row || row.value.homeSessionId !== homeSessionId || !reserved || reserved.id !== actual?.id)
      throw new Error('Home handoff request identity does not match');
    return row;
  }
}

async function assertReplyIdentity(core: Core, reply: HomeReply, requestId: string, workerSessionId: string, homeSessionId: string) {
  const [reserved, actual] = await Promise.all([
    currentNotificationSession(core,reply.workerSessionId), currentNotificationSession(core,workerSessionId),
  ]);
  if (reply.workerRequestId !== requestId || reply.homeSessionId !== homeSessionId || !reserved || reserved.id !== actual?.id)
    throw new Error('Home reply identity does not match the original handoff');
}

async function deliverHomeWorkerReplyInLane<T>(core: Core, run: Pick<ExecutionMeta, 'id' | 'sessionId' | 'sessionMessage'>,
  content: string, send: (reply: HomeReply, requestId: string) => Promise<T>, replyRequestId?: string): Promise<{ result?: T; key: string; deduplicated?: true } | undefined> {
  const message = run.sessionMessage;
  if (!message?.homeReplyExpected || !run.sessionId || !content.trim()) return;
  let effectiveReplyId = replyRequestId;
  if (replyRequestId !== undefined) {
    const primary = await core.readRecord<HomeReply>('records', keyOf(run.id));
    if (primary?.value.delivered) {
      const meta = (await core.getExecutionMeta(run.id))?.value;
      if (!meta || meta.status === 'completed' || meta.status === 'failed') {
        return { key: keyOf(run.id), deduplicated: true };
      }
    }
    const existing = await core.readRecord<HomeReply>('records', keyOf(run.id, replyRequestId));
    if (existing?.value.delivered && existing.value.content !== undefined && existing.value.content.trim() !== content.trim()) {
      effectiveReplyId = `${replyRequestId}:${createHash('sha256').update(content.trim()).digest('hex').slice(0, 16)}`;
    }
  }
  const key = keyOf(run.id, effectiveReplyId);
  const pendingKey = pendingKeyOf(run.id, effectiveReplyId);
  for (;;) {
    let row = await core.readRecord<HomeReply>('records', key);
    if (!row) row = await reserveHomeWorkerReply(core,run.id,run.sessionId,message.sourceSessionId,effectiveReplyId);
    const reply = row.value;
    await assertReplyIdentity(core, reply, run.id, run.sessionId, message.sourceSessionId);
    if (reply.delivered) return;
    if (effectiveReplyId === undefined && reply.content === undefined && reply.explicitContent !== undefined
      && (content.trim() === reply.explicitContent || content === EMPTY_WORKER_OUTCOME)) {
      const pending = await core.readRecord('records', pendingKey);
      const {deliveryId: _deliveryId, sourceExecutionId: _sourceExecutionId, explicitContent: _explicitContent, ...delivered} = reply;
      try {
        await core.commitRecords([
          {table:'records',key,value:{...delivered,delivered:true},expectedRevision:row.revision},
          ...(pending ? [{table:'records',key:pending.key,delete:true as const,expectedRevision:pending.revision}] : []),
        ]);
        return { key, deduplicated: true };
      } catch (error) { if (errorCode(error) !== 'revision-conflict') throw error; continue; }
    }
    if (reply.content !== undefined) {
      const result = await send(reply, key);
      // Commit the tombstone and remove the pending index together: recovery
      // can retry after either side of a crash without scanning old replies.
      for (;;) {
        const current = await core.readRecord<HomeReply>('records', key);
        if (!current) throw new Error('Home reply receipt was removed');
        if (current.value.delivered) break;
        const pending = await core.readRecord('records', pendingKey);
        const primary = effectiveReplyId !== undefined ? await core.readRecord<HomeReply>('records', keyOf(run.id)) : undefined;
        const {deliveryId: _deliveryId, sourceExecutionId: _sourceExecutionId, explicitContent: _explicitContent, ...delivered} = current.value;
        try {
          await core.commitRecords([
            {table:'records',key,value:{...delivered,delivered:true},expectedRevision:current.revision},
            ...(pending ? [{table:'records',key:pending.key,delete:true as const,expectedRevision:pending.revision}] : []),
            ...(primary && !primary.value.delivered && primary.value.content === undefined
              ? [{table:'records' as const,key:primary.key,value:{...primary.value,explicitContent:reply.content.trim()},expectedRevision:primary.revision}]
              : []),
          ]);
          break;
        } catch (error) { if (errorCode(error) !== 'revision-conflict') throw error; }
      }
      return { result, key };
    }
    try {
      await core.writeRecord<HomeReply>('records', key, {...reply,content,deliveryId:key}, {expectedRevision:row.revision});
    } catch (error) { if (errorCode(error) !== 'revision-conflict') throw error; continue; }
    // The next iteration also clears the temporary delivery retention fence
    // once the native admission has returned its durable receipt.
  }
}

/** Explicit replies are eligible only when they address the original Home from the worker's conversation. */
export async function homeReplyRun(core: Pick<CoreStore, 'getExecutionMeta' | 'getSession' | 'readRecord'>, requestId: string,
  workerId: string, targetId: string): Promise<Pick<ExecutionMeta, 'id' | 'sessionId' | 'sessionMessage'> | undefined> {
  const existing = (await core.getExecutionMeta(requestId))?.value;
  const saved = !existing ? (await core.readRecord<HomeReply>('records',keyOf(requestId)))?.value : undefined;
  const run = existing ?? (saved ? {id:requestId,sessionId:saved.workerSessionId,
    sessionMessage:{sourceSessionId:saved.homeSessionId,homeReplyExpected:true as const}} : undefined);
  if (!run?.sessionMessage?.homeReplyExpected || !run.sessionId) return;
  const [worker, actualWorker, target, home] = await Promise.all([
    currentNotificationSession(core, workerId), currentNotificationSession(core, run.sessionId),
    currentNotificationSession(core, targetId), currentNotificationSession(core, run.sessionMessage.sourceSessionId),
  ]);
  if (worker && actualWorker && target && home && worker.id === actualWorker.id && target.id === home.id) return run;
}

export function homeWorkerOutcome(run: Pick<ExecutionRef, 'status' | 'result' | 'error'>): string | undefined {
  if (!['completed', 'failed', 'cancelled'].includes(run.status)) return;
  const result = run.result && typeof run.result === 'object' && 'text' in run.result && typeof run.result.text === 'string' ? run.result.text.trim() : '';
  if (run.status === 'completed') return result || EMPTY_WORKER_OUTCOME;
  // Partial text belongs to the interrupted request, not the user's new
  // direction. Keep it in the worker history without forwarding it as an
  // outcome that Home might present as still wanted.
  if (run.status === 'cancelled') return '工作会话已停止。';
  const reason = run.error || '工作会话未能完成。';
  return result ? `${result}\n\n${reason}` : reason;
}

/** Host outcomes and independent worker messages reuse the same durable delivery mechanism. */
export async function sendHomeWorkerReply(core: Core, run: Pick<ExecutionMeta, 'id' | 'sessionId' | 'sessionMessage'>,
  content: string, send: (input: Record<string, unknown>, caller: Caller) => Promise<{accepted:true;sessionId:string;runId:string}>,
  replyRequestId?: string) {
  if (!run.sessionMessage?.homeReplyExpected || !run.sessionId) throw new Error('Home reply identity is unavailable');
  if (!content.trim()) throw new Error('Home reply content is empty');
  const resolveDestination = async (requestId: string, homeId: string) =>
    (await core.getExecutionReceipt(requestId))?.sessionId
    ?? (await currentNotificationSession(core, homeId))?.id
    ?? homeId;
  const delivered = await lanes(core).run(run.id, () => deliverHomeWorkerReplyInLane(core, run, content, async (reply, requestId) => {
    // A Home successor receives newly delivered replies; an existing receipt stays pinned.
    if (reply.content === undefined) throw new Error('Home reply content has not been chosen');
    const sessionId = await resolveDestination(requestId, reply.homeSessionId);
    const sent = await send({sessionId, requestId, content: reply.content}, {
      kind: 'agent', sessionId: reply.workerSessionId, requestId: reply.workerRequestId,
      sessionMessage: {sourceSessionId: reply.workerSessionId, sourceRequestId: reply.workerRequestId,
        replyToRequestId: reply.workerRequestId},
    });
    const receipt = (await core.getExecutionMeta(requestId))?.value;
    if (!receipt?.messageId) throw new Error('Home reply native admission is not yet durable');
    return sent;
  }, replyRequestId));
  if (delivered?.result) return delivered.result;
  const id = delivered?.key ?? homeReplyRequestId(run.id, replyRequestId);
  const destination = await resolveDestination(id, run.sessionMessage.sourceSessionId);
  if (delivered?.deduplicated || (!delivered && replyRequestId !== undefined)) {
    await recordUsageMessageSkip(core, {at: Date.now(), sessionId: destination, senderSessionId: run.sessionId, requestId: id, replyToRequestId: run.id, reason: 'deduplicated', text: content});
  }
  return {accepted:true as const, sessionId:destination, runId:id};
}
