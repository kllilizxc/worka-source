import { createHash } from 'node:crypto';
import type { DispatchServices } from './dispatch/types';
import type { ExecutionMeta } from './core/execution-store';
import { activeHomeDesktop } from './home-settings';
import { isListedSession } from './session-list-visibility';
import { workaMarker } from './message-source';

/** Only native turn coordinates and the input's RPC identity; never message contents. */
export interface InterruptedTurnEvent {
  seq: number;
  type: 'turn/start' | 'turn/end' | 'user/message';
  turn?: number;
  reason?: string;
  disposed?: boolean;
  sourceKind?: string;
  rpcId?: string;
}
export interface HostInterruptedConversation {
  sessionId: string;
  runId: string;
  turn: number;
  endSeq: number;
  title?: string;
}

/** The latest native turn must be host-interrupted and have no later user input. */
export function latestHostInterruptedTurn(events: readonly InterruptedTurnEvent[], requestId: string) {
  const end = events.findLast(row => row.type === 'turn/end');
  const start = events.findLast(row => row.type === 'turn/start');
  if (!start || !end || start.seq >= end.seq || start.turn !== end.turn || !Number.isSafeInteger(end.turn)
    || !(end.reason === 'interrupted' || end.reason === 'aborted' && end.disposed)) return;
  if (events.some(row => row.seq > end.seq && (row.type === 'turn/start' || row.type === 'turn/end'
    || row.type === 'user/message' && (row.sourceKind === 'user' || row.sourceKind === 'user-question-reply' || row.sourceKind === 'workbench')))) return;
  if (!events.some(row => row.type === 'user/message' && row.seq > start.seq && row.seq < end.seq
    && (row.sourceKind === 'user' || row.sourceKind === 'workbench') && row.rpcId === requestId)) return;
  return { turn: end.turn!, endSeq: end.seq };
}

/** Both windows and repeated clicks must use the same run identity per interrupted turn. */
export function continuationIdentity(item: Pick<HostInterruptedConversation, 'sessionId' | 'turn' | 'endSeq'>) {
  const digest = createHash('sha256').update(JSON.stringify([item.sessionId, item.turn, item.endSeq])).digest('hex');
  return { requestId: 'host-continue:' + digest };
}

const HISTORY_PAGE = 128;
const MAX_TURN_EVENTS = 8192;
const MAX_RUN_AGE_MS = 7 * 86_400_000;
const MAX_RUN_ROWS = 5000;

/** Open only the native tail, never a full forward history stream. */
async function inspectedTurn(native: DispatchServices['native'], sessionId: string, requestId: string, hostInterrupted = false) {
  using source = await native.openUsageHistory(sessionId, new AbortController().signal);
  const first = source.inheritedEventCount;
  const logicalEnd = source.cursor + 1;
  let end = Math.min(logicalEnd, source.physicalEventCount ?? logicalEnd);
  const relevant: InterruptedTurnEvent[] = [];
  let inspected = 0;
  let foundStart = false;
  const collectPage = (page: readonly { seq: number; type: string; data: any }[]) => {
    // Native page chunks are chronological. Inspect newest first and keep only
    // the last turn's structural evidence, even if it had hundreds of tool calls.
    for (let index = page.length - 1; index >= 0; index--) {
      const event = page[index]!;
      if (event.type === 'turn/start') {
        relevant.unshift({ seq: event.seq, type: 'turn/start', turn: event.data.turn });
        foundStart = true;
        break;
      }
      if (event.type === 'turn/end') {
        const reason = event.data.reason;
        relevant.unshift({ seq: event.seq, type: 'turn/end', turn: event.data.turn,
          reason: reason?.kind, disposed: reason?.kind === 'aborted' && (reason.reason?.kind === 'disposed' || hostInterrupted) });
      } else if (event.type === 'user/message') {
        const msgSource = event.data.source;
        const marker = workaMarker(msgSource);
        const bgId = marker?.startsWith('workbench/') ? marker.slice('workbench/'.length) : undefined;
        relevant.unshift({ seq: event.seq, type: 'user/message', sourceKind: bgId ? 'workbench' : msgSource?.kind,
          rpcId: msgSource?.kind === 'user' && 'rpcId' in msgSource && typeof msgSource.rpcId === 'string' ? msgSource.rpcId : bgId });
      }
    }
  };
  // Under observe-only history activation, cold logs terminated mid-turn expose
  // their synthetic interrupted turn/end after physicalEventCount via read().
  if (logicalEnd > end && typeof source.read === 'function') {
    const recoveryTail = await source.read(end, Math.min(MAX_TURN_EVENTS, logicalEnd - end));
    inspected += recoveryTail.length;
    collectPage(recoveryTail);
  }
  while (end > first && inspected < MAX_TURN_EVENTS && !foundStart) {
    const page = await source.readRecordedBackward(Math.max(first, end - HISTORY_PAGE), end);
    const next = end - page.length;
    if (!page.length || next < first) return;
    inspected += page.length;
    collectPage(page);
    // The persistence reader uses offset boundaries, not the events' seq values.
    // Sequence gaps or migrated records must not skip or repeat a native page.
    end = next;
  }
  if (!foundStart) return;
  const turn = latestHostInterruptedTurn(relevant, requestId);
  if (!turn) return;
  const startSeq = relevant.findLast(row => row.type === 'turn/start')?.seq ?? -1;
  const turnRequestIds = [...new Set(relevant
    .filter(row => row.type === 'user/message' && row.seq > startSeq && row.seq < turn.endSeq
      && (row.sourceKind === 'user' || row.sourceKind === 'workbench') && typeof row.rpcId === 'string' && row.rpcId)
    .map(row => row.rpcId!))];
  return { ...turn, turnRequestIds };
}

export function isSyntheticHomeReviewRequest(requestId: string): boolean {
  return requestId.startsWith('home-attention-review:') || requestId.startsWith('home-briefing-review:') || requestId.startsWith('home-idle-ideas:');
}

export function isResumableInterruptedCaller(
  run: Pick<ExecutionMeta, 'id' | 'callerKind' | 'noteId' | 'sessionMessage' | 'connectionId'>,
  session?: Pick<import('./core/types').SessionRef, 'noteId'>,
): boolean {
  if (isSyntheticHomeReviewRequest(run.id)) return false;
  if (run.callerKind === 'user' || run.callerKind === 'schedule' || run.id.startsWith('host-continue:')) return true;
  if (run.connectionId && run.id.startsWith('connection-event:')) return true;
  const isNoteSession = Boolean(run.noteId || session?.noteId);
  if (run.callerKind === 'action') return isNoteSession;
  if (run.callerKind === 'agent') return isNoteSession || Boolean(run.sessionMessage);
  return false;
}

export async function currentInterruptedTurnDetails(service: Pick<DispatchServices, 'core' | 'native'>,
  sessionId: string, runId: string): Promise<{ item: HostInterruptedConversation; turnRequestIds: readonly string[] } | undefined> {
  const run = (await service.core.getExecutionMeta(runId))?.value;
  const session = (await service.core.getSession(sessionId))?.value;
  const isHomeDelegation = Boolean(run?.sessionMessage?.homeReplyExpected);
  const isNoteSession = Boolean(run?.noteId || session?.noteId);
  if (!run || run.kind !== 'agent' || run.sessionId !== sessionId
    || !isResumableInterruptedCaller(run, session)
    || run.connectionId || run.dryRun || !run.hostInterrupted || !['failed', 'ambiguous'].includes(run.status)) return;
  if (!session || (!isListedSession(session) && !isNoteSession && !isHomeDelegation)
    || session.continuedToSessionId || session.continuationPending
    || session.scope === 'workspace' || session.purpose
    || session.skillConnectionId || session.parentSessionId || session.parentId
    || (session.delegationId && !isNoteSession)) return;
  if (typeof service.core.listRecords === 'function' && await activeHomeDesktop(service.core, sessionId)) return;
  if (service.native.isRunning(sessionId) || service.native.hasQueuedInput(sessionId)) return;
  const last = await inspectedTurn(service.native, sessionId, runId, Boolean(run.hostInterrupted && run.status !== 'cancelled'));
  if (!last) return;
  return {
    item: { sessionId, runId, turn: last.turn, endSeq: last.endSeq, ...(session.title ? { title: session.title } : {}) },
    turnRequestIds: last.turnRequestIds,
  };
}

export async function currentInterruptedTurn(service: Pick<DispatchServices, 'core' | 'native'>,
  sessionId: string, runId: string): Promise<HostInterruptedConversation | undefined> {
  return (await currentInterruptedTurnDetails(service, sessionId, runId))?.item;
}

/** Read only recent failed/ambiguous receipts; inspect the native tail of candidates. */
export async function listHostInterruptedConversations(
  service: Pick<DispatchServices, 'core' | 'native'>, now = Date.now(),
) {
  const cutoff = now - MAX_RUN_AGE_MS;
  const latest = new Map<string, ExecutionMeta>();
  for (const status of ['ambiguous', 'failed'] as const) {
    let cursor: string | undefined, inspected = 0;
    do {
      const page = await service.core.queryExecutionMeta({kind:'agent',status,limit:100,...(cursor ? {cursor} : {})});
      inspected += page.rows.length;
      for (const row of page.rows) {
        const run = row.value;
        if (run.startedAt < cutoff) continue;
        if (!run.sessionId || isSyntheticHomeReviewRequest(run.id) || run.connectionId || !run.hostInterrupted) continue;
        if (run.callerKind !== 'user' && run.callerKind !== 'action' && run.callerKind !== 'agent') continue;
        const previous = latest.get(run.sessionId);
        if (!previous || run.startedAt > previous.startedAt) latest.set(run.sessionId, run);
      }
      // queryExecutionMeta is newest-first by startedAt. A date boundary and a
      // hard page budget bound long-lived installations without full scans.
      if (!page.rows.length || page.rows[page.rows.length - 1]!.value.startedAt < cutoff) break;
      cursor = page.nextCursor;
    } while (cursor && inspected < MAX_RUN_ROWS);
  }
  const items: HostInterruptedConversation[] = [];
  for (const run of [...latest.values()].sort((a,b) => b.startedAt - a.startedAt)) {
    const session = (await service.core.getSession(run.sessionId!))?.value;
    if (!session || !isListedSession(session) || !isResumableInterruptedCaller(run, session)) continue;
    const item = await currentInterruptedTurn(service, run.sessionId!, run.id);
    if (!item) continue;
    const identity = continuationIdentity(item);
    const latestSession = (await service.core.getSession(item.sessionId))?.value;
    if (latestSession?.dismissedHostInterruption === identity.requestId
      || (await service.core.getExecutionMeta(identity.requestId))?.value) continue;
    items.push(item);
  }
  return items;
}

export const HOST_CONTINUATION_PROMPT =
  '宿主重启打断了上一个回合。请先检查会话进度与外部状态，特别是已发送的消息、提交、PR 和其他副作用；确认哪些工作已经完成，避免重复操作，然后继续未完成的任务。';
