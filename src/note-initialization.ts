import {createHash} from 'node:crypto';
import type { NoteInitialization, NotePrerequisite } from '@dsh-workbench/runtime/internal';
import type { CoreStore } from './core/store';
import type { SessionRef } from './core/types';
import type { Caller } from './application/contracts';
import { activeSession } from './session-continuation';
import { ordinaryInitializationSession } from './note-provider-connection';
import { initializationSummary } from './initialization-message';
import { placeHandoffBubble } from './session-bubble-placement';

/** Instance-local host state, separate from exported note state and configuration. */
export const noteInitializationRef = (noteId: string) => `__worka:initialization:${noteId}`;
/** Two imports with the same portable connection name still have separate desktops. */
export function connectionSetupRef(desktopId: string, connection: {provider: string; connectionId: string}): string {
  const identity = JSON.stringify([desktopId, connection.provider, connection.connectionId]);
  return '__worka:connection-setup:' + createHash('sha256').update(identity).digest('hex');
}
export interface NoteInitializationRecord {
  /** The note's ordinary conversation that the Agent uses to get it working. */
  sessionId?: string;
  /** The latest goal sent there, kept so that a lost delivery is recovered rather than sent twice. */
  requestId?: string;
  prompt?: string;
  summary?: string;
  startedAt?: number;
  sentAt?: number;
  /** The provider initialization command of the latest click. */
  preparationRequestId?: string;
  /** Shared goal for which the provider last reported configured. Joining a note is a separate fact. */
  configuredRequestId?: string;
  /** The click that last handed this note to the Agent. Each click hands off at most once. */
  handedOff?: string;
  /** One verification retry after this note's own repair conversation, including after restart. */
  repair?: { requestId: string; click: string; providers: string[]; sharedRef?: string; caller: Pick<Caller, 'kind'> };
  verifiedAt?: number;
  verification?: string;
  verifiedFingerprint?: string;
}

export interface InitializationFacts {
  missingConfig: readonly string[];
  missingCapabilities: readonly string[];
  prerequisites?: readonly NotePrerequisite[];
  initializationFingerprint?: string;
  hasRequiredSetup?: boolean;
}
export const missingPrerequisites = (facts: InitializationFacts) => facts.missingConfig.length > 0
  || facts.missingCapabilities.length > 0
  || !!facts.prerequisites?.some(item => !item.optional && item.status !== 'verified');

export interface InitializationReadPorts {
  core: Pick<CoreStore, 'readRecord' | 'getSession'>;
}

/**
 * Ready means a real read: the declared provider status says so, or (for notes
 * without providers) the Agent recorded one for these same inputs. Finishing a
 * turn is never evidence. Conversation activity does not change these facts.
 */
export async function readNoteInitialization(app: InitializationReadPorts, noteId: string, facts: InitializationFacts, desktopId?: string): Promise<NoteInitialization> {
  const record = (await app.core.readRecord<NoteInitializationRecord>('states', noteInitializationRef(noteId)))?.value;
  let owner = record;
  for (const item of facts.prerequisites ?? []) {
    if (!desktopId || item.connection?.configured!==false) continue;
    const shared = await app.core.readRecord<NoteInitializationRecord>('records', connectionSetupRef(desktopId, item.connection));
    if (shared?.value.sessionId) { owner = shared.value; break; }
  }
  const sessionId = owner?.sessionId ? await activeSession(app.core, owner.sessionId) : undefined;
  const missing = missingPrerequisites(facts);
  const required = facts.prerequisites?.filter(item => !item.optional) ?? [];

  const fingerprintChanged = !!record?.verifiedFingerprint && record.verifiedFingerprint !== facts.initializationFingerprint;
  let verified: NoteInitialization | undefined;
  // Optional-only notes also have a live verification once every declared read succeeds.
  const checks = required.length ? required : facts.prerequisites ?? [];
  if (!missing && checks.length && checks.every(item => item.status === 'verified')) {
    const times = checks.map(item => item.verifiedAt).filter((at): at is number => typeof at === 'number');
    verified = { blocked: false, state: 'verified',
      ...(times.length === checks.length ? { verifiedAt: Math.min(...times) } : {}), verification: '所需连接已完成真实读取核验。' };
  } else if (record?.verifiedAt && !fingerprintChanged && !missing) {
    verified = { blocked: false, state: 'verified', verifiedAt: record.verifiedAt, verification: record.verification };
  }
  if (verified) return { ...verified, ...(sessionId ? {sessionId} : {}) };
  // A failed observation cannot revoke a real verification of these same inputs.
  const retained = !!record?.verifiedAt && !!record.verifiedFingerprint && !fingerprintChanged
    && !facts.missingConfig.length && !facts.missingCapabilities.length
    && required.every(item => item.status === 'verified' || item.status === 'unverified' && item.observationUnavailable);
  if (retained) return { blocked: false, ...(sessionId ? { sessionId } : {}), state: 'unverified', message: '暂时无法确认连接状态，保留上次内容。' };

  const blocked = missing || (fingerprintChanged && facts.hasRequiredSetup !== false);
  const requiredSetup = !!facts.missingConfig.length || !!facts.missingCapabilities.length
    || required.some(item => item.status === 'required');
  const hint = required.find(item => item.status !== 'verified')?.message;
  return { blocked, state: requiredSetup ? 'required' : blocked ? 'unverified' : 'available',
    ...(sessionId ? { sessionId } : {}), ...(hint ? { message: hint } : {}) };
}

export interface InitializationWritePorts {
  core: Pick<CoreStore, 'readRecord' | 'updateRecord' | 'getSession' | 'getExecutionReceipt' | 'listNotes' | 'getCanvas' | 'listSessions'>;
  desktops?: Pick<import('./desktops').Desktops, 'get'>;
  prepare: import('./application/sessions').SessionApplication['prepare'];
  send: import('./application/sessions').SessionApplication['send'];
}

/** Receipt recovery can use only reciprocal continuations of the recorded ordinary note conversation. */
async function initializationConversation(core: Pick<CoreStore, 'getSession'>, noteId: string | undefined, id: string, desktopId?: string) {
  const first = (await core.getSession(id))?.value;
  let current = first;
  const ids = new Set<string>();
  while (true) {
    if (!current || !ordinaryInitializationSession(current, noteId, desktopId))
      throw new Error('初始化需要这张便笺的普通对话');
    if (current.continuationPending) throw new Error('初始化会话正在接续，请等待交接完成后重试');
    if (ids.has(current.id)) throw new Error('初始化会话的接续关系异常');
    ids.add(current.id);
    if (!current.continuedToSessionId) return {sessionId: current.id, ids};
    const next = (await core.getSession(current.continuedToSessionId))?.value;
    if (!next || next.continuedFromSessionId !== current.id || next.desktopId !== first!.desktopId || next.scope !== first!.scope)
      throw new Error('初始化会话的接续身份不一致');
    current = next;
  }
}

export interface InitializationPacePorts {
  work: Map<string, Promise<unknown>>;
  needsInput?(sessionId: string): boolean;
}

const MAX_CONCURRENT_IMPORT_INITIALIZATIONS = 2;
const importInitializationGates = new WeakMap<object, { active: number; waiters: Array<() => void> }>();

function importInitializationGate(core: object) {
  let gate = importInitializationGates.get(core);
  if (!gate) {
    gate = { active: 0, waiters: [] };
    importInitializationGates.set(core, gate);
  }
  return gate;
}

async function waitForTurnOrInput(work: Promise<unknown> | undefined, sessionId: string, needsInput?: (sessionId: string) => boolean) {
  if (!work) return;
  if (!needsInput) {
    await work.catch(() => {});
    return;
  }
  let timer: ReturnType<typeof setInterval> | undefined;
  try {
    await Promise.race([
      work.catch(() => {}),
      new Promise<void>(resolve => {
        if (needsInput(sessionId)) { resolve(); return; }
        timer = setInterval(() => {
          if (needsInput(sessionId)) {
            if (timer) { clearInterval(timer); timer = undefined; }
            resolve();
          }
        }, 300);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearInterval(timer);
  }
}

/**
 * Send `goal` to this note's ordinary conversation under `requestId`. The same
 * requestId recovers a delivery that may have been admitted but not recorded,
 * instead of sending it twice. `reuse` keeps an earlier request when one exists.
 */
export async function deliverInitialization(
  app: InitializationWritePorts,
  noteId: string | undefined,
  requestId: string,
  goal: string,
  caller: Caller,
  reuse = false,
  desktop?: { id: string; connection: { provider: string; connectionId: string } },
  name = '便笺',
  pace?: InitializationPacePorts,
): Promise<{ sessionId: string; requestId: string }> {
  if (desktop ? !!noteId : !noteId) throw new Error('初始化目标不匹配');
  const ref = desktop ? connectionSetupRef(desktop.id, desktop.connection) : noteInitializationRef(noteId!);
  // A note may adopt an existing stateRef. Keep the desktop goal and its session identity in host records.
  const table = desktop ? 'records' : 'states';
  const existing = (await app.core.readRecord<NoteInitializationRecord>(table, ref))?.value;
  const {sessionId} = await initializationConversation(app.core, noteId, existing?.sessionId ?? (await app.prepare(desktop
    ? {desktopId:desktop.id,newSession:true,creationRequestId:ref}
    : {noteId}, caller)).sessionId, desktop?.id);
  if (desktop) {
    const {provider, connectionId} = desktop.connection;
    await app.core.updateRecord<SessionRef>('sessions', sessionId, current => {
      if (!current || !ordinaryInitializationSession(current, undefined, desktop.id) || current.continuedToSessionId || current.continuationPending)
        throw new Error('共享设置需要当前桌面的普通对话');
      const binding = current.setupConnection;
      if (!binding) return {...current, setupConnection: {desktopId: desktop.id, provider, connectionId}};
      if (binding.desktopId !== desktop.id || binding.provider !== provider || binding.connectionId !== connectionId)
        throw new Error('共享设置对话已绑定其他连接');
      return current;
    });
    if (app.desktops) {
      await placeHandoffBubble(app.core as CoreStore, app.desktops, desktop.id, sessionId);
    }
  }
  const record = (await app.core.updateRecord<NoteInitializationRecord>(table, ref, value => {
    // Plain chat replies can leave the Agent idle while the user is still choosing a path.
    // Only a previously configured goal can be replaced when the connection goes missing.
    const keepGoal = desktop ? value?.configuredRequestId !== value?.requestId || !value?.sentAt : reuse;
    const kept = value?.requestId && (keepGoal || value.requestId === requestId);
    return kept ? { ...value, sessionId: value.sessionId ?? sessionId }
      : { ...value, sessionId: value?.sessionId ?? sessionId, requestId, prompt: goal, summary: initializationSummary(name), startedAt: Date.now(), sentAt: undefined };
  })).value;
  const target = { sessionId: record.sessionId!, requestId: record.requestId! };
  const dispatchOnce = async () => {
    const latest = (await app.core.readRecord<NoteInitializationRecord>(table, ref))?.value;
    if (latest?.sentAt) return { sessionId: target.sessionId, runId: target.requestId };
    const receipt = await app.core.getExecutionReceipt(target.requestId);
    const conversation = await initializationConversation(app.core, noteId, target.sessionId, desktop?.id);
    const deliverySessionId = receipt?.sessionId ?? conversation.sessionId;
    if (!conversation.ids.has(deliverySessionId)) throw new Error('初始化恢复回执不属于原便笺的普通对话');
    const deliverySession = (await app.core.getSession(deliverySessionId))?.value;
    const scopeTarget = desktop
      ? { desktopId: desktop.id }
      : deliverySession?.handoffDesktopId && !deliverySession.noteId
        ? { desktopId: deliverySession.handoffDesktopId }
        : { noteId };
    const delivered = await app.send({ ...target, sessionId: deliverySessionId, ...scopeTarget, content: record.prompt! }, {...caller,initializationSummary:record.summary!});
    await app.core.updateRecord<NoteInitializationRecord>(table, ref, value => ({ ...value, sentAt: value?.sentAt ?? Date.now() }));
    return delivered;
  };
  if (!record.sentAt) {
    if (pace && !pace.work.has(target.requestId)) {
      const gate = importInitializationGate(app.core);
      if (gate.active < MAX_CONCURRENT_IMPORT_INITIALIZATIONS) {
        gate.active++;
        try {
          const delivered = await dispatchOnce();
          const underlying = pace.work.get(delivered.runId);
          void waitForTurnOrInput(underlying, delivered.sessionId, pace.needsInput).finally(() => {
            gate.active--;
            gate.waiters.shift()?.();
          });
        } catch (error) {
          gate.active--;
          gate.waiters.shift()?.();
          throw error;
        }
      } else {
        let queued!: Promise<void>;
        queued = (async () => {
          await new Promise<void>(resolve => { gate.waiters.push(resolve); });
          gate.active++;
          try {
            const delivered = await dispatchOnce();
            const underlying = pace.work.get(delivered.runId);
            await waitForTurnOrInput(underlying, delivered.sessionId, pace.needsInput);
            await underlying;
          } finally {
            gate.active--;
            gate.waiters.shift()?.();
            if (pace.work.get(target.requestId) === queued) pace.work.delete(target.requestId);
          }
        })();
        void queued.catch(() => {});
        pace.work.set(target.requestId, queued);
      }
    } else if (!pace) {
      await dispatchOnce();
    }
  }
  // Keep the original receipt identity for retries, but reopen the current ordinary conversation.
  return { ...target, sessionId: (await initializationConversation(app.core, noteId, target.sessionId, desktop?.id)).sessionId };
}

/** An ordinary authorized Agent records actual verification, never an inferred turn outcome. */
export async function completeNoteInitialization(core: Pick<CoreStore, 'updateRecord'>, noteId: string, verification: string, facts: InitializationFacts): Promise<{ verifiedAt: number; verification: string }> {
  const summary = verification.trim();
  if (!summary || summary.length > 2000) throw new Error('请说明实际完成的读取或核心操作，限 2000 字');
  if (missingPrerequisites(facts)) throw new Error('必需条件仍未完成，不能标记为已验证');
  const record = (await core.updateRecord<NoteInitializationRecord>('states', noteInitializationRef(noteId), value => ({
    ...value, verifiedAt: Date.now(), verification: summary, verifiedFingerprint: facts.initializationFingerprint,
  }))).value;
  return { verifiedAt: record.verifiedAt!, verification: record.verification! };
}
