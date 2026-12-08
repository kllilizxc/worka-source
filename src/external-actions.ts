import { createHash } from 'node:crypto';
import type { Caller } from './application/contracts';
import type { CoreStore } from './core/store';
import type { SkillConnectionRecord } from './skill-connection-model';
import type { SkillNodeEvent } from './skill-events';
import { RpcError } from './runtime/rpc';

type Store = Pick<CoreStore, 'getNote' | 'getExecutionMeta' | 'readRecord'> & Partial<Pick<CoreStore, 'getSession' | 'getExecution'>>;
const CONFIRM = '这是对外操作，需要你确认';
export type WorkOrigin = 'default-follow-up';

/** This is a reviewable instruction, never an executable approval token. */
export interface ExternalActionProposal {
  target: {noteId: string}; action: string; input?: unknown; label: string; request: string;
}
export function externalRpcProposal(noteId: string | undefined, method: string, input: unknown, label = method): ExternalActionProposal | undefined {
  if (!noteId) return;
  return {target:{noteId}, action:method, input, label:label.replace(/\s+/g, ' ').trim().slice(0, 100) || method,
    request:`请执行以下已确认的操作：${JSON.stringify({method,input})}`};
}
export class ExternalConfirmationRequired extends RpcError {
  constructor(proposal: ExternalActionProposal) { super(CONFIRM, 'external-confirmation-required', {proposal}); }
}
export function externalProposal(error: unknown): ExternalActionProposal | undefined {
  if (!(error instanceof RpcError) || error.code !== 'external-confirmation-required') return;
  const data = error.data as {proposal?: ExternalActionProposal} | undefined;
  return data?.proposal;
}

// An action may discover a provider effect after admission. Keep the native
// approval callback only while the originating tool invocation is in flight.
const approvals = new WeakMap<object, Map<string, Set<NonNullable<Caller['approveEffect']>>>>();
const approvalKey = (caller: Caller) => caller.sessionId && (caller.originRequestId ?? caller.requestId)
  ? JSON.stringify([caller.sessionId, caller.originRequestId ?? caller.requestId]) : undefined;
export function retainEffectApproval(core: Store, caller: Caller) {
  const key = approvalKey(caller), approve = caller.approveEffect ?? caller.approve;
  if (!key || !approve) return () => {};
  let map = approvals.get(core);
  if (!map) approvals.set(core, map = new Map());
  let callbacks = map.get(key);
  if (!callbacks) map.set(key, callbacks = new Set());
  callbacks.add(approve);
  return () => { callbacks!.delete(approve); if (!callbacks!.size) map!.delete(key); };
}

async function autoRunCovers(core: Store, connectionId: string | undefined, noteId: string) {
  if (!connectionId) return false;
  const relation = (await core.readRecord<SkillConnectionRecord>('connections', connectionId))?.value;
  const note = (await core.getNote(noteId))?.value;
  return !!relation && !relation.defaultFollowUp && relation.schemaVersion === 2 && relation.enabled && !relation.archived
    && relation.nodeIds.includes(noteId) && !!note?.desktopId && relation.desktopId === note.desktopId;
}

async function verifiedConnectionEvent(core: Store, caller: Caller) {
  if (!caller.skillCause?.eventId || !caller.skillCause.chain.length) return;
  const connectionId = caller.skillCause.chain.at(-1)!, eventId = caller.skillCause.eventId;
  const relation = (await core.readRecord<SkillConnectionRecord>('connections', connectionId))?.value;
  const event = (await core.readRecord<SkillNodeEvent>('records', `skill-event:${eventId}`))?.value;
  const inboxId = createHash('sha256').update(JSON.stringify([connectionId, eventId])).digest('hex');
  const inbox = (await core.readRecord<{connectionId:string;eventId:string}>('records', `skill-inbox:${inboxId}`))?.value;
  return event && inbox?.connectionId === connectionId && inbox.eventId === eventId ? { connectionId, relation, event } : undefined;
}

/** Direct local origin check for external effects; no multi-hop provenance chain. */
export async function userOrigin(core: Store, caller: Caller): Promise<boolean> {
  if (caller.userOrigin === true) return true;
  if (caller.kind === 'user' && caller.replyOrigin !== 'background') return true;
  if (caller.workOrigin === 'default-follow-up') return false;
  const requestId = caller.originRequestId ?? caller.requestId;
  if (caller.sessionId && requestId) {
    const meta = (await core.getExecutionMeta(requestId))?.value;
    if (meta && meta.sessionId === caller.sessionId && meta.workOrigin !== 'default-follow-up' && meta.replyOrigin === 'user') {
      const connectionId = meta.connectionId ?? (await core.getSession?.(caller.sessionId))?.value.skillConnectionId;
      if (!connectionId || !(await core.readRecord<SkillConnectionRecord>('connections', connectionId))?.value.defaultFollowUp) return true;
    }
  }
  const routed = await verifiedConnectionEvent(core, caller);
  return !!routed && !routed.relation?.defaultFollowUp && routed.event.origin === 'user';
}

export async function originalUserRequestStartedAt(core: Store, caller: Caller): Promise<number | undefined> {
  if (!await userOrigin(core, caller)) return;
  if (caller.kind === 'user' && caller.replyOrigin !== 'background') return Date.now();
  const requestId = caller.originRequestId ?? caller.requestId;
  const meta = caller.sessionId && requestId ? (await core.getExecutionMeta(requestId))?.value : undefined;
  return meta?.sessionId === caller.sessionId && typeof meta?.startedAt === 'number' && Number.isFinite(meta.startedAt) ? meta.startedAt : undefined;
}

/** Host entry points cannot execute irreversible effects in a trial or replay. */
export function refuseEffectInTrial(caller: Pick<Caller, 'dryRun' | 'replay'>, operation: string) {
  if (caller.dryRun || caller.replay) throw new Error(`试跑不会执行：${operation}`);
}

/** Policy decision for outbound external effects only; local workbench work is governed by role grants and desktop scope. */
export async function authorizeEffect(core: Store, noteId: string | undefined, caller: Caller, options?: { reason?: string; proposal?: ExternalActionProposal }): Promise<void> {
  if (caller.replay || caller.dryRun) return;
  if (await userOrigin(core, caller)) return;
  const requestId = caller.originRequestId ?? caller.requestId;
  if (noteId && caller.sessionId && requestId?.startsWith('connection-event:')) {
    const meta = (await core.getExecutionMeta(requestId))?.value;
    if (meta?.sessionId === caller.sessionId && meta.workOrigin !== 'default-follow-up' && await autoRunCovers(core, meta.connectionId, noteId)) return;
  }
  if (noteId) {
    const routed = await verifiedConnectionEvent(core, caller);
    if (routed && !routed.relation?.defaultFollowUp && await autoRunCovers(core, routed.connectionId, noteId)) return;
  }
  const key = approvalKey(caller);
  const approve = caller.approveEffect ?? caller.approve ?? (key ? approvals.get(core)?.get(key)?.values().next().value : undefined);
  const decision = approve ? await approve(options?.reason ? `${CONFIRM}\n${options.reason}` : CONFIRM, 'workbench.external-effect') : 'unavailable';
  if (decision === true) return;
  if (decision === false) throw new Error(CONFIRM);
  if (options?.proposal) throw new ExternalConfirmationRequired(options.proposal);
  throw new Error(CONFIRM);
}
