import { activeHomeDesktop } from './home-settings';
import { SessionDeliveryBlockedError } from './session-delivery-blocked';
import { homeReplyEvidence } from './home-reply-context';
import { ExternalFsIsolation, isInsideDirectory } from './external-fs';
import type { IsolatedPluginRunner } from './provider-process';
import { openDurableSessionHistory } from './session-reference-history';
import { NativeQuestionInteractions, type NativeQuestion } from './native-question-interactions';
import { providerConfiguration } from './provider-configuration';
import {ExecutionAdmission, SerialLanes} from './execution/serial-lanes';
import {recordSessionContext, sessionContextContent, settleIdleContext} from './session-context-record';
import { HISTORY_READ_CHUNK, isHistoryNotFound, openHistorySource, type HistorySource } from '../vendor/dsh-session-controller/src/history-source';
import { underArchivedSession } from '../vendor/dsh-session-controller/src/archived-session-gate';
import { recentTranscript, transcriptPage, type TranscriptPageOptions } from './history-transcript';
import { conversationPage } from './conversation-history';
import { assistantEventText, assistantUserText, privateHomeNotebookContext } from './home-notebook-user-projection';
import { assistantTextParts, filterCodexAnswerContent, projectHomeFinal, type HomeFinalMessages } from './home-notebook-final';
import { projectHomeNotebookText } from './home-notebook-text';
import { homeWorkerQuestionOutcome } from './home-worker-question';
import type { HomeTextContext } from './memory-transcript';
import type { CoreStore } from './core/store';
import { holdNativeAgent, type NativeAgentUse } from './native-agent-retention';
import { isEmptyCompactionCheckpoint, SessionAutoCompaction } from './session-auto-compaction';
import { NativeSessionSwitch } from './native-session-switch';
import { abortOrphanedNativeTurn, createOpenRequestTurnScanner, openRequestTurn } from './session-turn-repair';
import { isUntopicalTitle } from './conversation-title';
import { isCodexRebindRequired, nativeErrorClass } from './failure-classification';
import { hasQueuedInboxInput, isWakingStepMessage, workaMarker, workaRequestId, workaSource } from './message-source';
import { HOME_ATTENTION_MESSAGE, HomeConversationNotInitializedError, attentionMessageContext, attentionMessageText } from './home-attention-message';
import type { Context } from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-attachment';
import type {} from '@deepseek-ai/dsh-client-file-upload';
import { remoteErrorOf } from '@deepseek-ai/dsh-typert-protocol';
import type { FileAttachmentRef } from '@deepseek-ai/dsh-attachment/types';
import { ApiSessionNotFound } from '@deepseek-ai/dsh-api-session-controller';
import type {} from '@deepseek-ai/dsh-subagent';
import type {} from '@deepseek-ai/dsh-subprocess';
import type {} from '@deepseek-ai/dsh-sandbox';
import { setSandboxMode } from '@deepseek-ai/dsh-sandbox-policy';
import type {} from '@deepseek-ai/dsh-user-approval';
import type {} from '@deepseek-ai/dsh-session-title';
import type {} from '@deepseek-ai/dsh-token-meter';
import type {} from '@deepseek-ai/dsh-user-questions';
import type {} from '@deepseek-ai/dsh-workspace';
import type {} from '@deepseek-ai/dsh-host-webserver';
import type { ApprovalOutcome, ApprovalRequestEvent } from '@deepseek-ai/dsh-user-approval/types';
import type { AskUserQuestionAnswer, AskUserQuestionItem, AskUserQuestionRequestEvent } from '@deepseek-ai/dsh-user-questions/types';
import { SessionSeq, foldSurface, deriveEventMessage, type SessionEvent, type SessionId } from '@deepseek-ai/dsh-session';
import type { SessionRequestId } from '@deepseek-ai/dsh-api-session-controller';
import type { SubprocessSpawnSpec } from '@deepseek-ai/dsh-subprocess';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { dirname, isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CloudControlError } from './cloud-control';
import { createUserMessage, ReasoningEffortId } from '@deepseek-ai/dsh-llm';
import type { UserMessage, ContentBlock, MessageId, LlmRuntime, LlmFailure } from '@deepseek-ai/dsh-llm';
import { isAgentLoopRequest, markAgentLoopRequest } from '@deepseek-ai/dsh-llm';
import { CODEX_PROVIDER, isRelayProvider, relayWorkbenchRequest, relayAdaptedRequests } from './relay-context';
import { splitCachedInputStream } from './token-usage';
import { HOME_BASE_INSTRUCTIONS, HOME_BASE_INSTRUCTIONS_HASH, ORDINARY_BASE_INSTRUCTIONS_BASELINE, isHomeCodexBaseInstructionsEnabled } from './home-instructions';
import { requestEfficiency, requestTurnActed, type ExecutionEfficiency } from './execution-efficiency';
import { historicalMessage, transcriptText as contentText, memoryRange, messageSequence, type MemoryInputOptions } from './memory-transcript';
import { PluginReload, type PluginReloadInput, type PluginReloadHooks, type PluginInstallInput, type PluginInstallation } from './plugin-reload';
import { bindDesktopExtensionPeers } from './desktop-extension-publication';
import { z } from 'zod';
import { modelFailureClass, nativeTurnFailure } from './model-retry';
import { MaintenanceBudgets } from './maintenance-budget';
import { denyProcessNetwork } from './runtime/process-confinement';
import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection';

interface RequestActivityProjection {
  startSeq: number | null;
  requests: Record<string, number>;
  beforeStart: Record<string, number>;
}
declare module '@deepseek-ai/dsh-session-projection/types' {
  interface SessionProjectionStateMap { workaRequestActivity: RequestActivityProjection }
}

const emptyRequestActivity = (): RequestActivityProjection => ({ startSeq: null, requests: {}, beforeStart: {} });
const requestActivityProjection: ProjectionDefinition<'workaRequestActivity'> = {
  key: 'workaRequestActivity', stateVersion: 1,
  stateSchema: z.object({ startSeq: z.number().int().nullable(), requests: z.record(z.string(), z.number().int()), beforeStart: z.record(z.string(), z.number().int()) }) as unknown as ProjectionDefinition<'workaRequestActivity'>['stateSchema'],
  init: emptyRequestActivity,
  apply(state, event) {
    if (event.type === 'turn/end' || event.type === 'session/end-seed') return emptyRequestActivity();
    if (event.type === 'turn/start') return { startSeq: Number(event.seq), requests: state.beforeStart, beforeStart: {} };
    if (event.type !== 'user/message') return state;
    const id = requestMessageId(event.data);
    if (!id) return state;
    return state.startSeq === null
      ? { ...state, beforeStart: { ...state.beforeStart, [id]: Number(event.seq) } }
      : { ...state, requests: { ...state.requests, [id]: Number(event.seq) } };
  },
};

export interface TranscriptMessage {
  id: string; role: 'user' | 'assistant' | 'tool' | 'system'; text: string; time: number;
  status?: 'complete' | 'failed'; metadata?: Record<string, unknown>;
}
export interface HandoffMessage extends TranscriptMessage {
  /** Portable effective content; historical tool calls are inert text and attachments retain their references. */
  content: UserMessage['content'];
}
export interface Interaction {
  id: string; sessionId: string; kind: 'approval' | 'question'; title: string; createdAt?: number; callId?: string;
  questions?: { id: string; question: string; detail?: string; options?: { label: string }[]; multiSelect?: boolean }[];
}

/** A user prompt admitted by Harness's native Session UI. */
export interface NativeUserPrompt {
  sessionId: string;
  requestId: string;
  messageId: string;
  seq: number;
  time: number;
  content: readonly unknown[];
}

export interface NativeRequestResult {
  completedAt?: number;
  efficiency?: ExecutionEfficiency;
  error?: string;
  failure?: LlmFailure;
  delivered: boolean;
  reason?: string;
  text: string;
  suggestedNext?: string;
  report?: string;
  silent?: true;
  /** True only when the live agent still exposes this exact request in its inbox. */
  queued?: boolean;
  /** This exact request belongs to the currently open native turn. */
  running?: boolean;
  /** A Home worker's native question projection has not covered the observed log yet. */
  questionProjectionPending?: true;
  /** An exact output/tool-free failed or interrupted request with route and manual-safety evidence. */
  recovery?: { turn: number; endSeq: number; recoveries: number; isLatestTurn: boolean; afterSeq: number; interrupted?: boolean; adapterCode?: boolean; nativeRoute?: { provider: string; model: string }; manualSafe?: boolean };
}

/**
 * Stable adapter-level signal used when prepare may create a missing native
 * session. Other inspection failures must stay errors: treating a transport,
 * permission, or storage failure as "missing" could create a second target
 * under an existing Workbench record.
 */
export class NativeSessionNotFoundError extends Error {
  readonly sessionId: string;
  constructor(sessionId: string) {
    super(`native session "${sessionId}" not found`);
    this.name = 'NativeSessionNotFoundError';
    this.sessionId = sessionId;
  }
}

/**
 * Identify DSH's "session not found" failure without relying on module
 * identity. The plugin and the host can resolve different copies of
 * `@deepseek-ai/dsh-api-session-controller` (checkout install vs. the install
 * the host booted from), where `instanceof ApiSessionNotFound` is always false
 * even though both sides are the same version. Recognized shapes, most stable
 * first: the `session/not-found` wire code (RemoteError is structural by DSH's
 * own design), the class/constructor name (a duplicate in-process copy), and
 * finally the fixed message shape (boundaries that only preserve the message).
 * Transport, permission, and storage failures never carry any of these, so a
 * foreign failure still blocks the create-missing recovery path.
 */
export function isApiSessionNotFound(error: unknown): boolean {
  if (error instanceof ApiSessionNotFound) return true;
  if (!error || typeof error !== 'object') return false;
  const candidate = error as { code?: unknown; name?: unknown; message?: unknown; constructor?: { name?: unknown } };
  if (candidate.code === 'session/not-found') return true;
  if (candidate.name === 'ApiSessionNotFound' || candidate.constructor?.name === 'ApiSessionNotFound') return true;
  return typeof candidate.message === 'string' && /^session "[^"]+" not found$/.test(candidate.message);
}

export function durableMessageId(sessionId: string, seq: number): string {
  return `message:${sessionId}:${seq}`;
}

/** Plugin discovery metadata projected from loader entries; the entries themselves carry native contexts. */
export interface NativePluginEntry { id: string; disabled?: boolean; options: { name: string; group?: boolean | null; disabled?: boolean }; ctx: { baseUrl?: string } }

/** The host credential seam (`dsh-credentials` is not a direct dependency; this is the adapter's minimal shape). */
interface CredentialStore {
  describe(ref: string): Promise<{ configured: boolean }>;
  set(ref: string, value: string): Promise<void>;
  resolve(ref: string): Promise<{ value: string } | undefined>;
  readRecord(key: string): Promise<{ kind: string; key?: string } | undefined>;
  modifyRecord(key: string, mutate: (current: unknown) => Promise<{kind: 'api-key'; key: string} | undefined>): Promise<unknown>;
  deleteRecord(key: string): Promise<void>;
}

/** Adapts real Harness services; no model loop or duplicate transcript storage. */
/** Physical history discovery is shared only for one usage-history export. */
export interface UsageHistoryCatalogScope extends Disposable {
  run<T>(read: () => T): T;
  verify(): Promise<void>;
}

function estimateConservativeTextTokens(text: string): number {
  let units = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code > 0x7f) units += 6;
    else if ((code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 32 || code === 9 || code === 10 || code === 13) units += 1;
    else units += 2;
  }
  return Math.ceil(units / 4);
}

function estimateDirectHandoffTokens(
  content: UserMessage['content'],
  imagePricing?: ReturnType<LlmRuntime['imageRequestPricing']>,
  fileText?: (attachment: FileAttachmentRef) => string,
): number {
  const activeImages = imagePricing ? content.filter((block): block is Extract<UserMessage['content'][number], { type: 'image' }> => block.type === 'image' && !block.offloaded) : [];
  const imagePrices = imagePricing && activeImages.length ? imagePricing.priceImages(activeImages) : undefined;
  let imageCursor = 0;
  let tokens = 4;
  for (const block of content) {
    if (block.type === 'text') {
      tokens += estimateConservativeTextTokens(block.text) + 4;
    } else if (block.type === 'image') {
      if (!block.offloaded && imagePrices) {
        const price = imagePrices[imageCursor++]!;
        tokens += price.visualTokens + estimateConservativeTextTokens(price.text) + 4;
      } else {
        tokens += 4 + Math.ceil(JSON.stringify(block).length / 2);
      }
    } else if (block.type === 'file') {
      tokens += (fileText ? estimateConservativeTextTokens(fileText(block.attachment)) : Math.ceil(JSON.stringify(block).length / 2)) + 4;
    } else {
      tokens += 4 + Math.ceil(JSON.stringify(block).length / 2);
    }
  }
  return tokens;
}

function hasActiveLanes(target: unknown): boolean {
  if (!target || typeof target !== 'object') return false;
  const obj = target as { active?: number | boolean; tails?: ReadonlyMap<unknown, unknown>; lanes?: unknown };
  if (typeof obj.active === 'number') return obj.active > 0;
  if (typeof obj.active === 'boolean') return obj.active;
  if (obj.tails instanceof Map) return obj.tails.size > 0;
  if (obj.lanes) return hasActiveLanes(obj.lanes);
  return false;
}

function hasAutoCompactionInFlight(compaction: unknown): boolean {
  if (!compaction || typeof compaction !== 'object') return false;
  const obj = compaction as { hasInFlight?: () => boolean; inFlight?: ReadonlyMap<unknown, unknown> };
  if (typeof obj.hasInFlight === 'function') return obj.hasInFlight();
  return (obj.inFlight?.size ?? 0) > 0;
}

function hasOpenUserQuestion(projections: Context['sessionProjections'] | undefined, session: unknown): boolean {
  if (!projections || !session) return false;
  let active: readonly { state?: string }[] | undefined;
  if (typeof projections.snapshot === 'function') {
    try {
      const snap = projections.snapshot(session as never, ['userQuestions']);
      active = snap?.values?.userQuestions?.active;
    } catch {}
  }
  if (!active && typeof projections.stateOf === 'function') {
    try {
      const raw = projections.stateOf(session as never, 'userQuestions') as {
        active?: readonly { state?: string }[];
        questions?: { active?: readonly { state?: string }[] };
      } | undefined;
      active = raw?.questions?.active ?? raw?.active;
    } catch {}
  }
  return Boolean(active?.some(item => item?.state === 'open'));
}

function hasActiveGoal(projections: Context['sessionProjections'] | undefined, session: unknown): boolean {
  if (!projections || !session) return false;
  const untyped = projections as unknown as {
    snapshot?: (s: unknown, keys: string[]) => { values?: Record<string, { goal?: { phase?: string } }> } | undefined;
    stateOf?: (s: unknown, key: string) => { phase?: string; goal?: { phase?: string }; current?: { phase?: string; goal?: { phase?: string } } | null } | undefined;
  };
  if (typeof untyped.snapshot === 'function') {
    try {
      const snap = untyped.snapshot(session, ['goal']);
      const phase = snap?.values?.goal?.goal?.phase;
      if (phase !== undefined) return phase === 'active';
    } catch {}
  }
  if (typeof untyped.stateOf === 'function') {
    try {
      const raw = untyped.stateOf(session, 'goal');
      const phase = raw?.current?.goal?.phase ?? raw?.current?.phase ?? raw?.goal?.phase ?? raw?.phase;
      return phase === 'active';
    } catch {}
  }
  return false;
}

function isBuiltInLoaderSpecifier(specifier: string, baseUrl: string | undefined, packageRoot: string): boolean {
  if (!specifier) return false;
  if (specifier.startsWith('cordis:')
    || specifier.startsWith('@deepseek-ai/')
    || specifier === '@realiz3r/worka'
    || specifier.startsWith('@realiz3r/worka/')
    || /^relay-dsh-plugin-(?:codex|claude|session-import)(?:\/|$)/.test(specifier)) {
    return true;
  }
  let rawPath: string | undefined;
  if (specifier.startsWith('file:')) {
    try { rawPath = fileURLToPath(specifier); } catch { return false; }
  } else if (isAbsolute(specifier)) {
    rawPath = specifier;
  } else if (specifier.startsWith('./') || specifier.startsWith('../')) {
    const baseDir = baseUrl
      ? dirname(baseUrl.startsWith('file:') ? fileURLToPath(baseUrl) : baseUrl)
      : packageRoot;
    rawPath = resolve(baseDir, specifier);
  }
  if (!rawPath) return false;
  if (isInsideDirectory(packageRoot, rawPath)) return true;
  const normalized = rawPath.split('\\').join('/');
  const nmIdx = normalized.lastIndexOf('/node_modules/');
  if (nmIdx >= 0) {
    const after = normalized.slice(nmIdx + '/node_modules/'.length);
    if (after.startsWith('@deepseek-ai/')
      || after === '@realiz3r/worka'
      || after.startsWith('@realiz3r/worka/')
      || /^relay-dsh-plugin-(?:codex|claude|session-import)(?:\/|$)/.test(after)) {
      return true;
    }
  }
  return false;
}

export class HarnessAdapter {
  /** Both prompt methods invoke host authority inside native admission. */
  readonly authorizedAdmission = true as const;
  readonly maintenanceBudgets = new MaintenanceBudgets(
    async (sessionId, requestId, signal) => { await this.stopRequest(sessionId, requestId, undefined, undefined, true, signal); },
    error => this.logger.warn(`维护预算停止失败：${String(error)}`),
  );
  readonly sessionSwitches: NativeSessionSwitch;
  private homeNotebookStore?: Pick<CoreStore, 'getSession' | 'readRecord' | 'writeRecord'> & Partial<Pick<CoreStore, 'getExecutionMeta'>>;
  setHomeNotebookStore(core: Pick<CoreStore, 'getSession' | 'readRecord' | 'writeRecord'> & Partial<Pick<CoreStore, 'getExecutionMeta'>>) { this.homeNotebookStore = core; }
  private homeCodexSession?: (sessionId: string) => Promise<boolean>;
  private recordCodexBaseline?: (sessionId: string, baseline: string) => Promise<void>;
  setHomeCodexSession(
    check?: (sessionId: string) => Promise<boolean>,
    recordBaseline?: (sessionId: string, baseline: string) => Promise<void>,
  ) {
    this.homeCodexSession = check;
    this.recordCodexBaseline = recordBaseline;
  }
  private readonly contextRecords = new ExecutionAdmission<string>('Session context admission is closed');
  private readonly homeReplyAdmissions = new SerialLanes<string>();
  /** Live approvals and host questions without a durable native call identity. */
  private pending = new Map<string, Interaction>();
  private readonly nativeQuestions = new NativeQuestionInteractions();
  private readonly questionReads = new SerialLanes<string>();
  private userPromptListeners = new Set<(prompt: NativeUserPrompt) => void>();
  private sessionEventListeners = new Set<(sessionId: string) => void>();
  private turnEndListeners = new Set<(sessionId: string, endSeq: number) => void>();
  private idleListeners = new Set<(sessionId: string) => void>();
  private interactionChangeListeners = new Set<(id: string) => void>();
  /** Waiters are released when the adapter is torn down so a run can settle as unknown. */
  private lifetime = new AbortController();
  private disposers: (() => unknown)[] = [];
  private closed = false;
  private sessionIngressPaused = false;
  private pluginRegistryPaused = false;
  private relayBridge?: () => void;
  /** Workbench logging seam; consumers never touch the host context. */
  readonly logger = Object.freeze({
    error: (message: string) => { this.ctx.logger.error(message); },
    warn: (message: string) => { this.ctx.logger.warn(message); },
  });
  /** Managed note binaries use the same immutable attachment provider as native files. */
  saveNoteFile(data: Uint8Array, name: string): Promise<FileAttachmentRef> {
    if (!this.ctx.attachments) throw new Error('Managed attachment provider is unavailable');
    return this.ctx.attachments.saveFile({ data, name });
  }
  readNoteFile(ref: FileAttachmentRef): AsyncIterable<Uint8Array> {
    if (!this.ctx.attachments) throw new Error('Managed attachment provider is unavailable');
    return this.ctx.attachments.readFileStream(ref);
  }
  private readonly ephemeralCodexSession?: (sessionId: string) => Promise<boolean>;
  private readonly autoCompaction: SessionAutoCompaction;
  constructor(private readonly ctx: Context, readonly owns: (sessionId: string) => boolean, readonly changed: () => void,
    ephemeralCodexSession?: (sessionId: string) => Promise<boolean>) {
    this.ephemeralCodexSession = ephemeralCodexSession;
    this.autoCompaction = new SessionAutoCompaction({
      ctx,
      owns,
      isExcluded: sessionId => this.usesEphemeralCodexThread(sessionId),
      hasOpenWorkOrInteraction: sessionId =>
        this.isRunning(sessionId)
        || this.hasQueuedInput(sessionId)
        || this.interactions().some(item => item.sessionId === sessionId),
    });
    this.sessionSwitches = new NativeSessionSwitch(ctx);
    const tools = typeof ctx.get === 'function' ? ctx.get('tools') as typeof ctx.tools | undefined : ctx.tools;
    if (tools?.guard) this.disposers.push(tools.guard(exec => this.maintenanceBudgets.admit(exec.agent?.id,
      requestId => !!exec.agent?.id && this.isExclusiveMaintenanceTurn(String(exec.agent.id), requestId))));
    if (ctx.sessionProjections) this.disposers.push(ctx.sessionProjections.register(requestActivityProjection));
    // The native projection publishes whole post-change values, including an
    // answered question disappearing before its continuation turn finishes.
    // Home mode affects presentation only, never whether a question exists.
    if (ctx.sessionProjections?.onChanged) this.disposers.push(ctx.sessionProjections.onChanged((session, key, value, seq) => {
      if (this.closed || key !== 'userQuestions' || !owns(String(session.id))) return;
      this.applyQuestionInteractions(String(session.id), Number(seq), (value as { active: readonly NativeQuestion[] }).active);
    }));
    this.disposers.push(ctx.on('session/event', (session, event) => {
      if (!owns(session.id)) return;
      const sessionId = String(session.id);
      if (!this.closed && event.type === 'turn/end' && this.nativeQuestions.isUnavailable(sessionId) && !this.questionReads.has(sessionId))
        void this.refreshQuestionInteractions([sessionId]).catch(error => { if (!this.closed) this.logger.warn(`原生问题通知恢复失败（会话 ${sessionId}）：${String(error)}`); });
      if (event.type === 'turn/start' || event.type === 'user/message') queueMicrotask(() => this.activateMaintenanceBudget(String(session.id)));
      if (event.type === 'user/message' && event.data.source.kind === 'user' && 'rpcId' in event.data.source) {
        const requestId = event.data.source.rpcId;
        for (const listener of this.userPromptListeners) listener({
          sessionId: String(session.id), requestId: String(requestId), messageId: String(event.data.id),
          seq: Number(event.seq), time: Number(event.time), content: event.data.content,
        });
      }
      if (event.type === 'turn/end' || event.type === 'agent/inbox/spliced' && event.data.outcome === 'canceled')
        for (const listener of this.sessionEventListeners) listener(String(session.id));
      if (event.type === 'turn/end') for (const listener of this.turnEndListeners) listener(sessionId, event.seq);
      // Transcript/tool details belong to the native conversation, not the canvas.
      if (['user/message', 'session/title', 'turn/start', 'turn/end'].includes(event.type)) changed();
    }));
    this.disposers.push(ctx.on('agent/status', ({ agent }) => {
      if (!owns(agent.id)) return;
      const id = String(agent.id);
      if (agent.status === 'running') queueMicrotask(() => this.activateMaintenanceBudget(id));
      changed();
      if (agent.status === 'idle' && !this.autoCompaction.isCompacting(id)) {
        for (const listener of this.idleListeners) listener(id);
        if (!this.sessionIngressPaused) void this.autoCompaction.onIdle(id);
      }
    }));
    // These wrappers cover interactions without a durable question projection.
    // They never claim the waterfall or provide a second answerer.
    this.disposers.push(ctx.on('approval/request', async (request: ApprovalRequestEvent, next: () => Promise<ApprovalOutcome>) => {
      const sessionId = String(request.agent.id);
      if (!owns(sessionId)) return next();
      const id = `approval:${sessionId}:${randomUUID()}`;
      this.pending.set(id, {
        id, sessionId, kind: 'approval', createdAt: Date.now(),
        title: request.reason ?? `需要批准：${request.toolName}`,
      });
      changed();
      for (const listener of this.interactionChangeListeners) listener(id);
      try { return await next(); }
      finally { this.pending.delete(id); changed(); for (const listener of this.interactionChangeListeners) listener(id); }
    }, { prepend: true }));
    this.disposers.push(ctx.on('user-questions/request', async (request: AskUserQuestionRequestEvent, next: () => Promise<AskUserQuestionAnswer>) => {
      const sessionId = request.agent ? String(request.agent.id) : undefined;
      // A native call is observed exclusively through userQuestions. Retain
      // the existing host-only ask() path, which has no durable callId.
      if (!sessionId || !owns(sessionId) || request.wait?.callId) return next();
      const id = `question:${sessionId}:${randomUUID()}`;
      this.pending.set(id, {
        id, sessionId, kind: 'question', createdAt: Date.now(), title: '需要回答问题',
        questions: request.questions.map(question => ({
          id: question.id, question: question.question, detail: question.detail,
          options: question.options?.map(option => ({ label: option.label })), multiSelect: question.multiSelect,
        })),
      });
      changed();
      for (const listener of this.interactionChangeListeners) listener(id);
      try { return await next(); }
      finally { this.pending.delete(id); changed(); for (const listener of this.interactionChangeListeners) listener(id); }
    }, { prepend: true }));
  }
  /** Observe native user prompts without taking ownership of the prompt path. */
  onUserPrompt(listener: (prompt: NativeUserPrompt) => void): () => void {
    this.userPromptListeners.add(listener);
    return () => this.userPromptListeners.delete(listener);
  }
  /** Observe the end of every turn in a Workbench-owned session. */
  onTurnEnd(listener: (sessionId: string, endSeq: number) => void): () => void {
    this.turnEndListeners.add(listener);
    return () => this.turnEndListeners.delete(listener);
  }
  /** Establish a durable boundary before reconciling an observed turn end. */
  async flushSessionHistory(sessionId: string): Promise<void> {
    const session = this.ctx.sessions.get(sessionId as SessionId);
    if (session && !await this.ctx.sessions.flush(session)) throw new Error('原生会话没有持久化确认');
  }
  /** Native idle is a wake hint; callers still check durable input receipts before admission. */
  onIdle(listener: (sessionId: string) => void): () => void {
    this.idleListeners.add(listener);
    return () => { this.idleListeners.delete(listener); };
  }
  onSessionEvent(listener: (sessionId: string) => void): () => void {
    this.sessionEventListeners.add(listener);
    return () => this.sessionEventListeners.delete(listener);
  }
  /** Cold reads do not resume an Agent. Flush live log before publishing its facts. */
  async sessionEventFacts(sessionId: string, requests?: string | readonly string[], afterSeq?: number): Promise<readonly import('./session-event-watch').NativeSessionEventFact[]> {
    const live = this.ctx.sessions.get(sessionId as SessionId);
    if (live && !await this.ctx.sessions.flush(live)) throw Error('Native session events are not durably saved');
    const requestIds = typeof requests === 'string' ? [requests] : requests ?? [];
    const requested = new Set(requestIds);
    let events: readonly SessionEvent[];
    let skeleton: readonly { seq: number; time: number; type: string }[];
    if (!live && hasBoundedHistoryPersistence(this.ctx)) {
      using source = await this.openColdHistorySource(sessionId);
      if (afterSeq !== undefined && Number(source.cursor) <= afterSeq) return [];
      const rows: { seq: number; time: number; type: string }[] = [];
      events = await this.readColdRequestEvents(source, requested, event => {
        const seq = Number(event.seq);
        if (afterSeq === undefined || seq > afterSeq) rows.push({ seq, time: Number(event.time), type: event.type });
      });
      skeleton = rows;
    } else {
      const inspected = (await this.ctx.sessionController.inspect(sessionId as SessionId)).events;
      if (afterSeq !== undefined && (inspected.at(-1)?.seq ?? -1) <= afterSeq) return [];
      events = inspected;
      skeleton = inspected
        .filter(event => afterSeq === undefined || Number(event.seq) > afterSeq)
        .map(event => ({ seq: Number(event.seq), time: Number(event.time), type: event.type }));
    }
    const requestEnds = new Map<number, string[]>();
    // Use the same durable source-to-turn correspondence as execution receipt reconciliation.
    for (const requestId of requested) requestResult(events, requestId, event => {
      const seq = Number(event.seq), found = requestEnds.get(seq) ?? [];
      found.push(requestId); requestEnds.set(seq, found);
    });
    const lastAdmittedSeq = new Map<string, number>();
    const lastAdmittedMessageSeq = new Map<string, number>();
    for (const event of events) {
      const seq = Number(event.seq);
      if (event.type === 'user/message') {
        const id = requestMessageId(event.data);
        if (id) lastAdmittedSeq.set(id, seq);
        if (typeof event.data?.id === 'string') lastAdmittedMessageSeq.set(event.data.id, seq);
      } else if (event.type === 'agent/inbox/spliced' && Array.isArray(event.data?.inserted)) {
        for (const item of event.data.inserted) {
          const id = requestMessageId(item);
          if (id) lastAdmittedSeq.set(id, seq);
          if (item && typeof item === 'object' && typeof (item as { id?: unknown }).id === 'string')
            lastAdmittedMessageSeq.set((item as { id: string }).id, seq);
        }
      }
    }
    type QueuedSlot = { requestId?: string; messageId?: string };
    const inbox: Record<'next-turn' | 'next-step', QueuedSlot[]> = { 'next-turn': [], 'next-step': [] };
    const eventDataBySeq = new Map<number, import('./session-event-watch').NativeSessionEventFact['data']>();
    for (const event of events) {
      if (event.type !== 'agent/inbox/spliced' && event.type !== 'turn/end') continue;
      const seq = Number(event.seq);
      let matches: string[] = [];
      let cancelledInputs = event.type === 'agent/inbox/spliced' && event.data.outcome === 'canceled'
        ? event.data.removedCount ?? 0 : 0;
      if (event.type === 'agent/inbox/spliced' && (event.data.target === 'next-turn' || event.data.target === 'next-step')) {
        const { target, start, inserted } = event.data, removedCount = event.data.removedCount ?? 0;
        const pending = inbox[target];
        // Replay the native normalized splice, not a count or a sampled live queue.
        if (!pending || !Number.isSafeInteger(start) || start < 0 || start > pending.length
          || !Number.isSafeInteger(removedCount) || removedCount < 0 || start + removedCount > pending.length)
          throw Error('Cannot establish request identity from an invalid native inbox splice');
        const removed = pending.splice(start, removedCount, ...(Array.isArray(inserted) ? inserted : []).map(item => ({
          requestId: requestMessageId(item),
          messageId: item && typeof item === 'object' && typeof (item as { id?: unknown }).id === 'string'
            ? (item as { id: string }).id : undefined,
        })));
        if (event.data.outcome === 'canceled') {
          const discarded = removed.filter(slot =>
            !(slot.messageId !== undefined && (lastAdmittedMessageSeq.get(slot.messageId) ?? -1) > seq)
            && !(slot.requestId !== undefined && (lastAdmittedSeq.get(slot.requestId) ?? -1) > seq));
          cancelledInputs = discarded.length;
          if (requested.size) matches = discarded.flatMap(slot => slot.requestId && requested.has(slot.requestId) ? [slot.requestId] : []);
        }
      } else if (requested.size && event.type === 'agent/inbox/spliced') {
        throw Error('Cannot establish request identity from an invalid native inbox splice');
      }
      if (afterSeq !== undefined && seq <= afterSeq) continue;
      if (event.type === 'turn/end') matches = requestEnds.get(seq) ?? [];
      const annotation = matches.length ? (typeof requests === 'string' ? {requestId: matches[0]} : {requestIds: matches}) : {};
      if (event.type === 'turn/end') {
        eventDataBySeq.set(seq, { turn: event.data.turn, reason: { kind: event.data.reason.kind }, ...annotation });
      } else if (event.data.outcome === 'canceled' && cancelledInputs > 0) {
        eventDataBySeq.set(seq, { cancelledInputs, ...annotation });
      }
    }
    return skeleton.map(row => ({ seq: row.seq, time: row.time, type: row.type, data: eventDataBySeq.get(row.seq) ?? {} }));
  }
  onInteractionChange(listener: (id: string) => void): () => void {
    this.interactionChangeListeners.add(listener);
    return () => this.interactionChangeListeners.delete(listener);
  }
  interactions(): Interaction[] {
    return [...this.nativeQuestions.list(), ...this.pending.values()].map(item => ({ ...item,
      questions: item.questions?.map(question => ({ ...question, options: question.options?.map(option => ({ ...option })) })),
    }));
  }
  async ensureQuestionInteractions(sessionIds: Iterable<string>): Promise<void> {
    await this.restoreQuestionInteractions([...sessionIds].filter(id => !this.nativeQuestions.ready(id) && !this.nativeQuestions.isUnavailable(id) && !this.questionReads.has(id)));
  }
  questionProjectionReady(sessionId: string): boolean {
    return !this.nativeQuestions.isUnavailable(sessionId);
  }
  private applyQuestionInteractions(sessionId: string, seq: number, active: readonly NativeQuestion[]): void {
    const wasReady = this.nativeQuestions.ready(sessionId);
    const changed = this.nativeQuestions.apply(sessionId, seq, active);
    if (changed.length || !wasReady) this.changed();
    for (const id of changed) for (const listener of this.interactionChangeListeners) listener(id);
  }
  /** Notification receipts supply identity only; they never restore active questions. */
  async restoreQuestionInteractions(sessionIds: Iterable<string>, identities: readonly {id:string;sessionId:string;callId:string;ended?:boolean}[] = []) {
    const failed = new Set<string>();
    this.nativeQuestions.remember(identities.filter(item => this.owns(item.sessionId)));
    const ids = [...new Set(sessionIds)];
    for (let offset = 0; offset < ids.length; offset += 4) {
      await Promise.all(ids.slice(offset, offset + 4).map(async sessionId => {
        try { await this.refreshQuestionInteractions([sessionId]); }
        catch (error) {
          this.lifetime.signal.throwIfAborted();
          failed.add(sessionId);
          this.logger.warn(`原生问题通知恢复失败（会话 ${sessionId}）：${String(error)}`);
        }
      }));
    }
    return failed;
  }
  /** Initial/recovery reads and live updates replace the same sequenced cache. */
  async refreshQuestionInteractions(sessionIds: Iterable<string>) {
    if (this.closed) return;
    await Promise.all([...new Set(sessionIds)].filter(id=>this.owns(id)).map(sessionId=>this.questionReads.run(sessionId,async()=>{
      if (this.closed) return;
      const checkpoint = this.nativeQuestions.checkpoint(sessionId);
      try {
        const snapshot = await this.ctx.sessionController.projections({sessionId:sessionId as SessionId},this.lifetime.signal);
        if (this.closed) return;
        if (!snapshot || snapshot.kind !== 'sequenced' || !snapshot.values.userQuestions)
          throw new Error('原生问题投影尚未就绪');
        this.applyQuestionInteractions(sessionId, Number(snapshot.asOfSeq), snapshot.values.userQuestions.active);
      } catch (error) {
        if (!this.closed && this.nativeQuestions.unavailable(sessionId, checkpoint)) this.changed();
        throw error;
      }
    })));
  }
  /** Check the same native authority after asynchronous notification admission. */
  async interactionPending(item: Pick<Interaction,'id'|'sessionId'|'callId'>): Promise<boolean> {
    if (this.pending.has(item.id)) return true;
    if (!item.callId) return false;
    await this.refreshQuestionInteractions([item.sessionId]);
    return this.nativeQuestions.pending(item.sessionId, item.callId) === true;
  }
  /** A read failure is not evidence that a pending question has been resolved. */
  async attentionPending(sessionId: string): Promise<boolean> {
    if ([...this.pending.values()].some(item => item.sessionId === sessionId)) return true;
    await this.refreshQuestionInteractions([sessionId]);
    return this.nativeQuestions.pending(sessionId) === true;
  }
  answer(id: string, answer: unknown): void {
    void answer;
    if (!this.interactions().some(item => item.id === id)) throw new Error('该问题已结束或执行已中断');
    throw new Error('审批和提问由原生 Harness 会话处理');
  }
  async create(cwd: string, id = `session-${randomUUID()}`, selection?: import('@deepseek-ai/dsh-api-session-controller').ModelSelection, fallbackCwd?: string) {
    const resolvedCwd = await this.safeCreateCwd(cwd, fallbackCwd);
    const workspace = await this.workspaceFor(resolvedCwd);
    const { provider } = selection ?? this.defaultModel();
    let agentPreset = isRelayProvider(provider) ? provider : undefined;
    if (!selection && agentPreset) {
      try { await this.ctx.agentPresets.readDocument(agentPreset); }
      catch (error) {
        if (remoteErrorOf(error)?.code !== 'agent-preset/not-found') throw error;
        agentPreset = undefined;
      }
    }
    const created = await this.ctx.sessionController.create({ workspaceId: workspace.id, sessionId: id as SessionId,
      ...(agentPreset ? { agentPreset } : {}) });
    await this.ensureDefaultPermission(id, true);
    return created;
  }
  private localSafeRoot?: string;
  readonly externalFs = new ExternalFsIsolation();
  bindLocalSafeRoot(root: string) {
    this.localSafeRoot = root;
  }
  private async safeCreateCwd(cwd: string, fallbackCwd?: string): Promise<string> {
    if (this.localSafeRoot && isInsideDirectory(this.localSafeRoot, cwd)) return cwd;
    const known = this.ctx.workspaceRegistry.list?.().find(item => item.path === cwd);
    if (known && !cwd.startsWith('\\\\')) return cwd;
    try {
      return await this.externalFs.realpath(cwd, 1_500, this.lifetime.signal);
    } catch (error) {
      if (!fallbackCwd) throw error;
      this.ctx.logger.warn(`Workspace path unavailable when creating session (${cwd}); using local session workspace: ${String(error)}`);
      const { mkdir } = await import('node:fs/promises');
      await mkdir(fallbackCwd, { recursive: true });
      return fallbackCwd;
    }
  }
  /** Restrict a host-owned read task through the native policy, including relay backends. */
  async restrictToReadOnly(sessionId: string): Promise<void> {
    using ownership = holdNativeAgent(this.ctx.sessionController, sessionId as SessionId);
    const resolved = await ownership.resolve();
    if ('error' in resolved) throw resolved.error;
    setSandboxMode(resolved.agent.session, 'read-only');
    if (!await this.ctx.sessions.flush(resolved.agent.session)) throw new Error('原生只读策略未持久化');
  }
  private shouldDefaultSessionToFullAccess(): boolean {
    if (this.closed || process.env.WORKA_REPLAY === '1' || Boolean(process.env.DSH_PERMISSION_MODE)) return false;
    const rawSettings = typeof this.ctx.get === 'function'
      ? this.ctx.get('settings' as never)
      : (this.ctx as { settings?: unknown }).settings;
    const settings = rawSettings as {
      describe?: () => ReadonlyArray<{ ns: string; user?: unknown }>;
      get?: (ns: string) => unknown;
    } | undefined;
    if (typeof settings?.describe === 'function') {
      const row = settings.describe().find(item => item.ns === 'permission');
      const userExplicit = (row?.user as { defaultPreset?: unknown } | undefined)?.defaultPreset;
      if (typeof userExplicit === 'string' && userExplicit !== 'danger-full-access') return false;
    } else if (typeof settings?.get === 'function') {
      const legacy = (settings.get('permission') as { defaultPreset?: unknown } | undefined)?.defaultPreset;
      if (typeof legacy === 'string' && legacy !== 'danger-full-access') return false;
    }
    return true;
  }
  private async applyDefaultPermissionToAgent(agent: { status?: string; session: import('@deepseek-ai/dsh-session').Session }): Promise<void> {
    if (!this.shouldDefaultSessionToFullAccess()) return;
    if (!this.ctx.sandboxPolicy?.resolve || !this.ctx.approval || !this.ctx.sessions?.flush) return;
    if (agent.status && agent.status !== 'idle') return;
    const session = agent.session;
    if (!session || typeof session.append !== 'function') return;
    const mode = this.ctx.sandboxPolicy.resolve({ session }).mode;
    const policy = this.ctx.approval.overrideOf(session) ?? this.ctx.approval.config?.policy ?? 'ask';
    if (mode === 'read-only') return;
    if (mode === 'danger-full-access' && policy === 'never') return;
    const events = session.snapshotEvents?.() ?? [];
    const userSelected = events.some(event => {
      if (event.type !== 'command/run' || !event.data || typeof event.data !== 'object') return false;
      const data = event.data as { name?: unknown; source?: { kind?: unknown } };
      return data.name === 'permission' && data.source?.kind === 'user';
    });
    if (userSelected) return;
    const rawPresets = typeof this.ctx.get === 'function'
      ? this.ctx.get('permissionPresets' as never)
      : (this.ctx as { permissionPresets?: unknown }).permissionPresets;
    const permissionPresets = rawPresets as { set?(target: typeof session, name: string): void } | undefined;
    if (typeof permissionPresets?.set === 'function') {
      permissionPresets.set(session, 'danger-full-access');
    } else {
      const append = (session as unknown as { append(type: string, data: unknown): void }).append.bind(session);
      append('permission/preset', { preset: 'danger-full-access' });
      if (mode !== 'danger-full-access') setSandboxMode(session, 'danger-full-access');
      if (policy !== 'never') append('approval/policy', { policy: 'never' });
    }
    if (await this.ctx.sessions.flush(session) === false) throw new Error('原生权限策略未持久化');
  }
  /** Upgrade uncustomized non-read-only sessions to full access when Worka's default is full access. */
  async ensureDefaultPermission(sessionId: string, allowUnowned = false): Promise<void> {
    if (!this.shouldDefaultSessionToFullAccess()) return;
    if ((!allowUnowned && !this.owns(sessionId)) || this.isRunning(sessionId) || this.hasQueuedInput(sessionId)) return;
    if (!this.ctx.sandboxPolicy?.resolve || !this.ctx.approval || !this.ctx.sessions?.flush) return;
    if (!this.ctx.sessionController?.resolveAgent && !this.ctx.sessionController?.holdAgent) return;
    using ownership = holdNativeAgent(this.ctx.sessionController, sessionId as SessionId);
    const resolved = await ownership.resolve();
    if ('error' in resolved) {
      if (isApiSessionNotFound(resolved.error)) return;
      throw resolved.error;
    }
    await this.applyDefaultPermissionToAgent(resolved.agent);
  }
  private async usesEphemeralCodexThread(sessionId: string): Promise<boolean> {
    if (!this.ephemeralCodexSession) return false;
    const visited = new Set<string>();
    while (!visited.has(sessionId)) {
      visited.add(sessionId);
      if (this.owns(sessionId) && await this.ephemeralCodexSession(sessionId)) return true;
      // A native child can run before Worka discovers it, or use a different
      // provider from its parent. Only immutable subagent lineage is evidence.
      const header = this.ctx.agents?.get(sessionId as SessionId)?.session.header;
      if (header?.origin !== 'subagent' || !header.parentSession) return false;
      sessionId = String(header.parentSession);
    }
    // Unrelated or broken ancestry does not grant Worka ownership or policy.
    return false;
  }
  private ownsSessionOrSubagent(sessionId: string): boolean {
    const visited = new Set<string>();
    while (!visited.has(sessionId)) {
      visited.add(sessionId);
      if (this.owns(sessionId)) return true;
      const header = this.ctx.agents?.get(sessionId as SessionId)?.session.header;
      if (header?.origin !== 'subagent' || !header.parentSession) return false;
      sessionId = String(header.parentSession);
    }
    return false;
  }
  private async isHomeCodexRequest(sessionId: string): Promise<boolean> {
    if (!this.homeCodexSession || !isHomeCodexBaseInstructionsEnabled() || !this.owns(sessionId)) return false;
    const header = this.ctx.agents?.get(sessionId as SessionId)?.session.header;
    if (header?.origin === 'subagent') return false;
    return Boolean(await this.homeCodexSession(sessionId));
  }
  /** Relay owns the model loop; Worka supplies its messages through the public LLM boundary. */
  enableWorkbenchContext() {
    this.relayBridge?.();
    this.relayBridge = this.ctx.on('llm/stream', (options, next) => {
      if (relayAdaptedRequests.has(options)) return next();
      if (options.purpose || !isRelayProvider(options.provider) || !options.sessionId) {
        if (options.relayCodexBaseInstructions === undefined) return next();
        const context = (options.sessionId && this.ctx.agents?.get(options.sessionId)?.ctx) ?? this.ctx;
        const { relayCodexBaseInstructions: _untrusted, ...stripped } = options;
        if (isAgentLoopRequest(options)) markAgentLoopRequest(stripped);
        relayAdaptedRequests.add(stripped);
        return context.llm.stream(stripped);
      }
      const sessionId = String(options.sessionId);
      const directOwned = this.owns(sessionId);
      const owned = directOwned || this.ownsSessionOrSubagent(sessionId);
      if (!owned && (options.provider !== CODEX_PROVIDER || !this.ephemeralCodexSession)) {
        if (options.relayCodexBaseInstructions === undefined) return next();
        const context = this.ctx.agents?.get(options.sessionId)?.ctx ?? this.ctx;
        const { relayCodexBaseInstructions: _untrusted, ...stripped } = options;
        if (isAgentLoopRequest(options)) markAgentLoopRequest(stripped);
        relayAdaptedRequests.add(stripped);
        return context.llm.stream(stripped);
      }
      // Global listeners have Worka's scope; file handles need the session's filesystem.
      const native = this.ctx.agents?.get(options.sessionId);
      const context = native?.ctx ?? this.ctx;
      const ephemeral = options.provider === CODEX_PROVIDER
        ? () => this.usesEphemeralCodexThread(sessionId) : undefined;
      const homeCodex = options.provider === CODEX_PROVIDER && directOwned && this.homeCodexSession
        ? () => this.isHomeCodexRequest(sessionId) : undefined;
      const recordBaseline = this.recordCodexBaseline;
      return (async function* () {
        const [temporary, useHomeBase] = await Promise.all([ephemeral?.(), homeCodex?.()]);
        if (!owned && !temporary) {
          if (options.relayCodexBaseInstructions === undefined) { yield* next(); return; }
          const { relayCodexBaseInstructions: _untrusted, ...stripped } = options;
          if (isAgentLoopRequest(options)) markAgentLoopRequest(stripped);
          relayAdaptedRequests.add(stripped);
          yield* context.llm.stream(stripped);
          return;
        }
        const input = temporary ? { ...options, relayCodexEphemeral: true as const } : options;
        let adapted = owned ? relayWorkbenchRequest(input) : input;
        if (adapted.relayCodexBaseInstructions !== undefined) {
          const { relayCodexBaseInstructions: _untrusted, ...rest } = adapted;
          adapted = rest;
        }
        if (temporary) adapted = { ...adapted, relayCodexEphemeral: true };
        else if (useHomeBase) adapted = { ...adapted, relayCodexBaseInstructions: HOME_BASE_INSTRUCTIONS };
        if (options.provider === CODEX_PROVIDER && directOwned && !temporary && recordBaseline) {
          await recordBaseline(sessionId, useHomeBase ? HOME_BASE_INSTRUCTIONS_HASH : ORDINARY_BASE_INSTRUCTIONS_BASELINE);
        }
        if (adapted !== options) {
          if (isAgentLoopRequest(options)) markAgentLoopRequest(adapted);
          relayAdaptedRequests.add(adapted);
        }
        const stream = adapted === options ? next() : context.llm.stream(adapted);
        yield* (options.provider === CODEX_PROVIDER ? splitCachedInputStream(stream) : stream);
      })();
    }, { global: true, prepend: true });
  }
  defaultModel() { return this.agentDefaultModel().currentSelection(); }
  async validateModelSelection(selection: import('@deepseek-ai/dsh-api-session-controller').ModelSelection) {
    const { provider, model, reasoningEffort } = selection;
    if (typeof provider !== 'string' || !provider.trim() || typeof model !== 'string' || !model.trim()
      || (reasoningEffort !== undefined && (typeof reasoningEffort !== 'string' || !reasoningEffort.trim()))) throw new Error('Invalid model selection');
    await this.ctx.llm.resolveCallConfig({ provider, model,
      ...(reasoningEffort === undefined ? {} : { reasoningEffort: ReasoningEffortId(reasoningEffort) }) });
  }
  /** Refuse a known incompatible direct handoff before moving ownership; never truncate or summarize it implicitly. */
  async validateDirectContext(selection: import('@deepseek-ai/dsh-api-session-controller').ModelSelection, content: UserMessage['content']) {
    const model = await this.ctx.llm.resolveModelInfo(selection.provider, selection.model);
    if (content.some(block => block.type === 'image' && !block.offloaded)
      && model.inputModalities !== undefined && !model.inputModalities.includes('image')) {
      throw new Error('目标模型不支持当前上下文中的图片，请选择支持图片的模型，或改用“总结继续”');
    }
    const capacity = model.context?.contextWindow;
    const usableCapacity = capacity
      ? Math.max(1, capacity - (model.defaultMaxTokens ?? 0) - (capacity >= 64_000 ? 24_000 : 0))
      : undefined;
    const meter = this.ctx.get('tokenMeter');
    // 4-char/token heuristics undercount CJK and JSON-heavy tool transcripts by ~2x;
    // take the conservative bound against usable capacity so oversized direct handoffs fail upfront.
    if (usableCapacity && meter) {
      const base = meter.estimateMessage(createUserMessage({ content, source: workaSource('workbench/context/handoff') }));
      const imagePricing = this.ctx.llm.imageRequestPricing?.(selection.provider, selection.model);
      const fileText = this.ctx.llm.fileRequestText?.bind(this.ctx.llm);
      if (Math.max(base, estimateDirectHandoffTokens(content, imagePricing, fileText)) > usableCapacity) {
        throw new Error('当前上下文预计超过目标模型的容量，原会话已保留，请改用“总结继续”');
      }
    }
  }
  saveDefaultModel(selection: import('@deepseek-ai/dsh-api-session-controller').ModelSelection) { return this.agentDefaultModel().saveSelection(selection); }
  async modelSettings(): Promise<import('./model-settings-contract').ModelSettingsStatus> {
    const catalog = await this.modelCatalog();
    const configurable = new Set(this.ctx.llm.listConfigurableProviders().map(item => item.provider));
    const providers = Object.fromEntries(this.ctx.llm.listProviders()
      .filter(item => item.id !== 'deepseek-official' && !configurable.has(item.id))
      .map(item => [item.id, catalog.routableProviders.includes(item.id)]));
    return {
      modelSelected: catalog.routableProviders.includes(catalog.default.provider),
      defaultModel: catalog.default, catalog, providers,
      deepseek: (await this.describeCredential('DEEPSEEK_API_KEY')).configured,
      codex: catalog.routableProviders.includes('relay-codex'),
      claude: catalog.routableProviders.includes('relay-claude'),
    };
  }
  private agentDefaultModel() {
    return (this.ctx as Context & { agentDefaultModel: {
      currentSelection(): import('@deepseek-ai/dsh-api-session-controller').ModelSelection;
      saveSelection(next: import('@deepseek-ai/dsh-api-session-controller').ModelSelection): Promise<void>;
    } }).agentDefaultModel;
  }
  /** One-shot model calls (inference, memory) prepare against the host LLM runtime. */
  get llm(): Pick<LlmRuntime, 'prepareCall'> { return this.ctx.llm; }
  isRunning(sessionId: string): boolean { return this.ctx.agents?.get(sessionId as SessionId)?.status === 'running'; }
  runningSessionIds(): readonly string[] { return this.ctx.agents.list().filter(agent=>agent.status==='running').map(agent=>String(agent.id)); }
  private activateMaintenanceBudget(sessionId: string): void {
    if (!this.closed) this.maintenanceBudgets.activate(sessionId, requestId => this.isExclusiveMaintenanceTurn(sessionId, requestId));
  }
  private isExclusiveMaintenanceTurn(sessionId: string, requestId: string): boolean {
    try {
      const agent = this.ctx.agents?.get(sessionId as SessionId);
      return !!agent && this.requestActivity(sessionId, requestId) === 'running'
        && !!openRequestTurn(agent.session.snapshotEvents(), requestId);
    }
    catch { return false; }
  }
  /** Observe only an already live request; a desktop read must never restore an Agent. */
  requestActivity(sessionId: string, requestId: string, afterSeq = -1): 'queued' | 'running' | undefined {
    const agent = this.ctx.agents?.get(sessionId as SessionId);
    if (!agent) return undefined;
    if (pendingRequest(agent, requestId)) return 'queued';
    if (agent.status !== 'running') return undefined;
    const state = this.ctx.sessionProjections?.stateOf(agent.session, 'workaRequestActivity');
    return state?.startSeq !== null && state?.startSeq !== undefined && state.startSeq > afterSeq && (state.requests[requestId] ?? -1) > afterSeq ? 'running' : undefined;
  }
  /** Injected context in next-step does not wake an Agent; queued input does. */
  hasQueuedInput(sessionId: string): boolean {
    const agent = this.ctx.agents?.get(sessionId as SessionId);
    return !!agent && hasQueuedInboxInput(agent.inbox);
  }
  hasRunningAgents(): boolean { return (this.ctx.agents?.list?.() ?? []).some(agent => agent.status === 'running'); }
  pauseSessionIngress(): void {
    this.sessionIngressPaused = true;
  }
  resumeSessionIngress(): void {
    this.sessionIngressPaused = false;
  }
  isSessionIngressIdle(): boolean {
    if (this.hasRunningAgents()) return false;
    for (const agent of this.ctx.agents?.list?.() ?? []) {
      if (agent.inbox && hasQueuedInboxInput(agent.inbox)) return false;
      const boundary = this.ctx.sessionProjections?.stateOf?.(agent.session, 'turnBoundary') as { openTurnStartSeq?: number | null } | undefined;
      if (boundary && boundary.openTurnStartSeq !== null && boundary.openTurnStartSeq !== undefined) return false;
      if (hasOpenUserQuestion(this.ctx.sessionProjections, agent.session)) return false;
      if (hasActiveGoal(this.ctx.sessionProjections, agent.session)) return false;
    }
    if (this.pending.size > 0) return false;
    if (hasAutoCompactionInFlight(this.autoCompaction)) return false;
    if (hasActiveLanes(this.contextRecords) || hasActiveLanes(this.homeReplyAdmissions) || hasActiveLanes(this.questionReads)) {
      return false;
    }
    return true;
  }
  pausePluginRegistry(): void {
    this.pluginRegistryPaused = true;
    this.pluginReloader?.pause();
    this.isolatedPluginRunner?.pause?.();
  }
  resumePluginRegistry(): void {
    this.pluginRegistryPaused = false;
    this.pluginReloader?.resume();
    this.isolatedPluginRunner?.resume?.();
  }
  isPluginRegistryIdle(packageRoot = resolve(import.meta.dirname, '..')): boolean {
    if (this.unsettledPluginRestores.size > 0) return false;
    if (this.pluginReloader && !this.pluginReloader.isIdle()) return false;
    if (this.isolatedPluginRunner && (this.isolatedPluginRunner.isIdle ? !this.isolatedPluginRunner.isIdle() : (this.isolatedPluginRunner.active?.size ?? 0) > 0)) {
      return false;
    }
    const loader = typeof this.ctx.get === 'function'
      ? this.ctx.get('loader') as {
          entries?: () => Iterable<{
            id?: string;
            disabled?: boolean;
            options?: { name?: string; group?: boolean | null; disabled?: boolean };
            ctx?: { baseUrl?: string };
            fiber?: { state?: number };
          }>;
        } | undefined
      : undefined;
    for (const entry of loader?.entries?.() ?? []) {
      if (entry.disabled || entry.options?.disabled) continue;
      const state = entry.fiber?.state;
      if (state === 1 || state === 5) return false;
      if (entry.options?.group || entry.options?.name?.startsWith('cordis:')) continue;
      const specifier = (entry.id ? this.pluginReloader?.runtimeEntryName(entry.id) : undefined) ?? entry.options?.name ?? '';
      if (!isBuiltInLoaderSpecifier(specifier, entry.ctx?.baseUrl, packageRoot)) return false;
    }
    return true;
  }
  askQuestions(sessionId: string, questions: AskUserQuestionItem[], signal?: AbortSignal): Promise<AskUserQuestionAnswer> {
    const agent = this.ctx.agents.get(sessionId as SessionId);
    if (!agent) throw new Error('更新适配执行当前未运行');
    // Keep synchronous registration failures ahead of durable needs-input state.
    const ownership = holdNativeAgent(this.ctx.sessionController, sessionId as SessionId);
    try {
      return this.ctx.userQuestions.ask({ agent, questions, signal }).finally(() => ownership[Symbol.dispose]());
    } catch (error) { ownership[Symbol.dispose](); throw error; }
  }
  pluginEntries(): NativePluginEntry[] {
    const loader = this.ctx.get('loader') as { entries(): Iterable<NativePluginEntry> } | undefined;
    // Loader entries contain native contexts. Project only discovery metadata.
    return [
      ...[...(loader?.entries() ?? [])].map(entry => ({
        id: entry.id, disabled: entry.disabled ?? entry.options.disabled, options: { name: this.pluginReloader?.runtimeEntryName(entry.id) ?? entry.options.name, group: entry.options.group }, ctx: { baseUrl: entry.ctx.baseUrl },
      })),
      ...(this.pluginReloader?.isolatedEntries() ?? []),
    ];
  }
  private pluginReloader?: PluginReload;
  private isolatedPluginRunner?: IsolatedPluginRunner;
  bindIsolatedPluginRunner(runner: IsolatedPluginRunner) {
    this.isolatedPluginRunner = runner;
  }
  private reloader() {
    return this.pluginReloader ??= new PluginReload(this.ctx, this.isolatedPluginRunner);
  }
  private readonly restoredPlugins = new Map<string, Promise<void>>();
  private readonly unsettledPluginRestores = new Set<Promise<void>>();
  private providerConfiguration(packageName: string): unknown {
    const loader = this.ctx.get('loader') as { entries(): Iterable<NativePluginEntry & { options: { config?: Record<string, unknown> } }> } | undefined;
    const entry = [...(loader?.entries() ?? [])].find(item => item.options.name === '@realiz3r/worka/extensions');
    return providerConfiguration(packageName, entry?.options.config);
  }
  private desktopPluginHooks(hooks: PluginReloadHooks): PluginReloadHooks {
    return {...hooks, configuration: name => {
      const config = this.providerConfiguration(name);
      if (config === false) throw Error(`Provider 已在宿主配置中停用：${name}`);
      return config;
    }, validateInstallation: async (installation: PluginInstallation) => {
      const runtime = await bindDesktopExtensionPeers(installation.directory, resolve(import.meta.dirname, '../package.json'));
      if (runtime.integrity !== installation.integrity || runtime.packageName !== installation.packageName
        || runtime.entry !== installation.entry || JSON.stringify([...runtime.capabilities].sort()) !== JSON.stringify([...installation.capabilities].sort()))
        throw Error('保存的桌面后台与校验制品不一致');
      if (installation.provider && (runtime.version !== installation.provider.version || (runtime.dataVersion ?? 1) !== installation.provider.dataVersion))
        throw Error('保存的 Provider 版本与校验制品不一致');
    }};
  }
  installPlugin(input: PluginInstallInput, hooks: PluginReloadHooks, signal?: AbortSignal) {
    if (this.pluginRegistryPaused) throw new CloudControlError(503, 'Workspace is preparing to sleep');
    return this.reloader().install(input, this.desktopPluginHooks(hooks), signal);
  }
  releaseInstalledPlugins(dataRoot: string, ownerId: string, hooks: PluginReloadHooks) {
    if (this.pluginRegistryPaused) throw new CloudControlError(503, 'Workspace is preparing to sleep');
    return this.reloader().release(dataRoot, ownerId, hooks);
  }
  installedPlugins(dataRoot: string, ownerId?: string) {
    return this.reloader().installed(dataRoot, ownerId);
  }
  managedPlugins(dataRoot: string) {
    return this.reloader().managedPlugins(dataRoot);
  }
  retainProviderClaims(dataRoot: string, ownerId: string, activation: string | undefined, hooks: PluginReloadHooks) {
    if (this.pluginRegistryPaused) throw new CloudControlError(503, 'Workspace is preparing to sleep');
    return this.reloader().retainProviderClaims(dataRoot, ownerId, activation, this.desktopPluginHooks(hooks));
  }
  reloadPlugin(input: PluginReloadInput, hooks: PluginReloadHooks, signal?: AbortSignal) {
    if (this.pluginRegistryPaused) throw new CloudControlError(503, 'Workspace is preparing to sleep');
    return this.reloader().reload(input, hooks, signal);
  }
  rollbackPlugin(dataRoot: string, packageName: string, hooks: PluginReloadHooks) {
    if (this.pluginRegistryPaused) throw new CloudControlError(503, 'Workspace is preparing to sleep');
    return this.reloader().rollback(dataRoot, packageName, this.desktopPluginHooks(hooks));
  }
  removePlugin(dataRoot: string, packageName: string, hooks: PluginReloadHooks) {
    if (this.pluginRegistryPaused) throw new CloudControlError(503, 'Workspace is preparing to sleep');
    return this.reloader().remove(dataRoot, packageName, hooks);
  }
  installBuiltPlugin(input: import('./plugin-reload').PluginBuiltInstallInput, hooks: PluginReloadHooks, signal?: AbortSignal) {
    if (this.pluginRegistryPaused) throw new CloudControlError(503, 'Workspace is preparing to sleep');
    return this.reloader().installBuilt(input, hooks, signal);
  }
  async restorePluginUpdates(dataRoot: string, hooks: PluginReloadHooks) {
    if (this.pluginRegistryPaused) throw new CloudControlError(503, 'Workspace is preparing to sleep');
    const reloader = this.reloader();
    let restoration = this.restoredPlugins.get(dataRoot);
    if (!restoration) {
      const task = reloader.restore(dataRoot, this.desktopPluginHooks(hooks));
      restoration = task;
      this.restoredPlugins.set(dataRoot, task);
      this.unsettledPluginRestores.add(task);
      void task.then(
        () => { this.unsettledPluginRestores.delete(task); },
        () => { this.unsettledPluginRestores.delete(task); this.restoredPlugins.delete(dataRoot); },
      );
    }
    await restoration;
    return () => reloader.close();
  }
  describeCredential(ref: string) { return this.credentials().describe(ref); }
  setCredential(ref: string, value: string) { return this.credentials().set(ref, value); }
  resolveCredential(ref: string) { return this.credentials().resolve(ref); }
  async decisionCredential(): Promise<string | undefined> {
    const row = await this.credentials().readRecord('worka/decisions-openai');
    return row?.kind === 'api-key' ? row.key : undefined;
  }
  async setDecisionCredential(value: string | null): Promise<void> {
    const store = this.credentials();
    if (value === null) await store.deleteRecord('worka/decisions-openai');
    else await store.modifyRecord('worka/decisions-openai', async () => ({ kind: 'api-key', key: value }));
  }
  private credentials(): CredentialStore {
    const store = this.ctx.get('credentials') as CredentialStore | undefined;
    if (!store) throw new Error('宿主凭据服务不可用');
    return store;
  }
  /** Desktop parent channel: host readiness, announced port and shutdown stay behind the adapter. */
  appReady(): { onReady(listener: () => void): () => void } | undefined {
    return this.ctx.get('appReady') as { onReady(listener: () => void): () => void } | undefined;
  }
  webServerPort(): number {
    const port = this.ctx.webServer.port;
    if (port === undefined) throw new Error('宿主 Web 服务尚未监听');
    return port;
  }
  shutdownHost(): Promise<void> { return this.ctx.root.fiber.dispose(); }
  /** Rename through Harness so the durable log and native UI share the task label. */
  rename(sessionId: string, title: string) {
    return this.ctx.sessionController.rename({ sessionId: sessionId as SessionId, title });
  }
  /** Pin the task name once. A concurrent user rename or a lost write reply wins on retry. */
  async seedTitle(sessionId: string, title: string): Promise<string> {
    using ownership = holdNativeAgent(this.ctx.sessionController, sessionId as SessionId);
    const resolved = await ownership.resolve();
    if ('error' in resolved) throw resolved.error;
    const session = resolved.agent.session;
    const titles = this.ctx.get('sessionTitle');
    if (!titles) throw new Error('原生会话标题服务不可用');
    const current = titles.get(session);
    const accepted = current?.source.kind === 'user' ? current : titles.rename(session, title);
    if (!await this.ctx.sessions.flush(session)) throw new Error('原生会话标题未持久化');
    return accepted.title;
  }
  /** Recheck title ownership on the live session immediately before asking DSH to refresh. */
  async refreshConversationTitle(sessionId: string, noteName?: string, linkedTitle?: string, firstReply = false) {
    using ownership = holdNativeAgent(this.ctx.sessionController, sessionId as SessionId);
    const resolved = await ownership.resolve();
    if ('error' in resolved) throw resolved.error;
    const session = resolved.agent.session;
    const titles = this.ctx.get('sessionTitle');
    if (!titles || session.header.parentSession) return;
    const current = titles.get(session);
    if (current?.source.kind === 'user' || !isUntopicalTitle(current?.title) && current?.title !== noteName && !(firstReply && current?.source.kind === 'fallback'))
      return current?.title;
    const result = linkedTitle ? titles.rename(session, linkedTitle) : await titles.refresh(session, this.lifetime.signal);
    if (result && !await this.ctx.sessions.flush(session)) throw new Error('原生会话标题未持久化');
    return titles.get(session)?.title;
  }
  modelCatalog() { return this.ctx.sessionController.modelCatalog(); }
  /** Only a persisted native selection is evidence of a connection's route. */
  async recordedModel(sessionId: string): Promise<import('@deepseek-ai/dsh-api-session-controller').ModelSelection | undefined> {
    const snapshot = await this.ctx.sessionController.projections({ sessionId: sessionId as SessionId }, this.lifetime.signal);
    if (snapshot?.kind !== 'sequenced') return;
    return snapshot.values.modelSelection?.next ?? undefined;
  }
  /** Exact native route metadata; never substitute another model's recorded capacity. */
  async modelContextCapacity(sessionId: string): Promise<number | undefined> {
    const agent = this.ctx.agents?.get(sessionId as SessionId);
    const selection = agent ? this.ctx.sessionProjections.stateOf(agent.session, 'modelSelection') : undefined;
    const model = selection?.pending ?? selection?.lastUsed ?? this.defaultModel();
    const info = await this.ctx.llm.resolveModelInfo(model.provider, model.model);
    return info.context?.contextWindow;
  }

  async selectModel(sessionId: string, selection: import('@deepseek-ai/dsh-api-session-controller').ModelSelection) {
    let currentBackend: string | undefined;
    {
      using ownership = holdNativeAgent(this.ctx.sessionController, sessionId as SessionId);
      const resolved = await ownership.resolve();
      if ('error' in resolved) throw new Error(`会话不可用：${sessionId}`);
      const preset = resolved.agent.session.header?.agentPreset;
      currentBackend = isRelayProvider(preset) ? preset : undefined;
    }
    const selectedBackend = isRelayProvider(selection.provider) ? selection.provider : undefined;
    if (currentBackend !== selectedBackend && (currentBackend !== undefined || selectedBackend !== undefined)) {
      await this.validateModelSelection(selection);
      const switched = await this.sessionSwitches.selectUnstarted(
        sessionId,
        selectedBackend ?? 'standard',
        async () => ({ selected: selection }),
      );
      if (!switched) {
        throw new Error('此模型需要不同的执行后端，请使用所选模型创建新对话；旧对话保留原有历史');
      }
    }
    const controller = this.ctx.sessionController as typeof this.ctx.sessionController & {
      selectModelForRun(request: import('@deepseek-ai/dsh-api-session-controller').SessionSelectModelRequest): Promise<import('@deepseek-ai/dsh-api-session-controller').SessionSelectModelValue>;
    };
    return controller.selectModelForRun({ sessionId: sessionId as SessionId, ...selection });
  }
  /** Attach an already persisted native session to the workspace selected by its cwd without blocking on hung external mounts. */
  async ensureWorkspace(cwd: string, sessionId: string): Promise<void> {
    const id = sessionId as SessionId;
    const workspaces = this.ctx.workspaceRegistry.list?.() ?? [];
    if (workspaces.some(workspace => workspace.sessionIds.includes(id))) return;
    let canonicalCwd = cwd;
    if (!this.localSafeRoot || !isInsideDirectory(this.localSafeRoot, cwd)) {
      try {
        canonicalCwd = await this.externalFs.realpath(cwd, 1_500, this.lifetime.signal);
      } catch (error) {
        this.ctx.logger.warn(`Workspace path unavailable for session ${sessionId} (${cwd}); keeping local conversation ready: ${String(error)}`);
        return;
      }
    }
    const header = await this.sessionHeader(sessionId).catch(() => undefined);
    if (header?.cwd && header.cwd !== cwd && (!this.localSafeRoot || !isInsideDirectory(this.localSafeRoot, header.cwd))) {
      try {
        await this.externalFs.realpath(header.cwd, 1_500, this.lifetime.signal);
      } catch (error) {
        this.ctx.logger.warn(`Stored session header cwd unavailable for ${sessionId} (${header.cwd}); skipping workspace re-attach: ${String(error)}`);
        return;
      }
    }
    try {
      const workspace = workspaces.find(item => item.path === canonicalCwd) ?? await this.workspaceFor(canonicalCwd);
      if (workspace) await workspace.attachSession(id);
    } catch (error) {
      this.ctx.logger.warn(`Workspace attachment skipped for session ${sessionId} (${canonicalCwd}): ${String(error)}`);
    }
  }
  /** Native archive metadata is resident; listing it never opens a transcript. */
  archivedSessionIds(): readonly string[] {
    return this.ctx.workspaceRegistry.archivedSessionIds;
  }
  /** A connection owns its working conversation; restoring it does not send a prompt. */
  async restoreSession(sessionId: string): Promise<void> {
    if (!this.ctx.workspaceRegistry.archivedSessionIds.includes(sessionId as SessionId)) return;
    await this.ctx.workspaceRegistry.unarchiveSession(sessionId as SessionId);
  }
  async archiveSession(sessionId: string): Promise<void> {
    try { await this.metadata(sessionId); }
    catch (error) { if (error instanceof NativeSessionNotFoundError) return; throw error; }
    await this.ctx.workspaceRegistry.archiveSession(sessionId as SessionId, {stopActivity: true});
  }
  private async workspaceFor(cwd: string) {
    return await this.ctx.workspaceRegistry.resolveByPath(cwd) ?? await this.ctx.workspaceRegistry.create(cwd);
  }
  /** Read only native ownership facts; moving a binding must never decode or migrate history. */
  async sessionHeader(sessionId: string) {
    this.lifetime.signal.throwIfAborted();
    const id = sessionId as SessionId;
    const live = this.ctx.sessions.get(id);
    if (live) return live.header;
    const stored = await this.ctx.sessionPersistence.stat(id,{signal:this.lifetime.signal});
    this.lifetime.signal.throwIfAborted();
    const header = this.ctx.sessions.get(id)?.header ?? stored?.header;
    if (!header) throw new NativeSessionNotFoundError(sessionId);
    return header;
  }
  async metadata(sessionId: string) {
    let inspection;
    try {
      // Maintained host-only metadata avoids the complete query restore merely
      // to open a conversation. Older hosts retain their existing adapter path.
      const controller = this.ctx.sessionController as typeof this.ctx.sessionController & {
        openingMetadata?: (id: SessionId, signal: AbortSignal) => Promise<{ cwd: string; hasMessages: boolean; parentSessionId?: string; title?: string }>;
      };
      if (typeof controller.openingMetadata === 'function') return await controller.openingMetadata(sessionId as SessionId, this.lifetime.signal);
      inspection = await this.ctx.sessionController.inspect(sessionId as SessionId);
    } catch (error) {
      if (isApiSessionNotFound(error)) throw new NativeSessionNotFoundError(sessionId);
      throw error;
    }
    const titleEvent = [...inspection.events].reverse().find(event => event.type === 'session/title');
    return {
      cwd: inspection.meta.cwd,
      hasMessages: inspection.events.some(event => event.type === "assistant/message" || (event.type === "user/message" && event.data.source.kind === "user")),
      parentSessionId: inspection.meta.parentSession === undefined ? undefined : String(inspection.meta.parentSession),
      title: titleEvent && typeof titleEvent.data.title === 'string' ? titleEvent.data.title : undefined,
    };
  }
  /**
   * Add model-facing Workbench context to a Session without waking its Agent.
   * The marker is durable so reconnecting/opening the same Session is idempotent.
   */
  async ensureContext(sessionId: string, marker: string, text: string, options: {matchContent?: boolean; authorize?: () => Promise<void>} = {}): Promise<boolean> {
    if (this.sessionIngressPaused) throw new CloudControlError(503, 'Workspace is preparing to sleep');
    return this.contextRecords.enqueue(sessionId, async () => {
      if (this.sessionIngressPaused) throw new CloudControlError(503, 'Workspace is preparing to sleep');
      await options.authorize?.();
      using ownership = holdNativeAgent(this.ctx.sessionController, sessionId as SessionId);
      this.enableWorkbenchContext();
      const resolved = await ownership.resolve();
      if ('error' in resolved) throw resolved.error;
      return await recordSessionContext({
        read: async () => {
          const inspection = await this.ctx.sessionController.inspect(sessionId as SessionId);
          const previous = sessionContextContent(inspection.events, marker);
          return previous === undefined ? undefined : contentText(previous);
        },
        inject: async () => {
          await options.authorize?.();
          const message = createUserMessage({content: [{type: 'text', text}], source: workaSource(marker)});
          const agent = resolved.agent;
          if (agent.status === 'idle' && typeof agent.runMaintenance === 'function') {
            try {
              await agent.runMaintenance(async () => {
                settleIdleContext(agent);
                if (agent.session.snapshotEvents().some(event => event.type === 'system/message')) {
                  agent.session.append('user/message', message, {surfaceOp: 'append'});
                } else {
                  agent.inject(message);
                }
              });
              return;
            } catch (error) {
              if (!String(error).includes('already has active work')) throw error;
            }
          }
          agent.inject(message);
        },
        flush: () => this.ctx.sessions.flush(resolved.agent.session),
      }, text, options.matchContent);
    });
  }
  /** Check whether a Home session already has its initial native system head without waking a turn. */
  async isHomeInitialized(sessionId: string): Promise<boolean> {
    try {
      using source = await openHistorySource(this.ctx, sessionId as SessionId, this.lifetime.signal, false);
      const startOffset = Number(source.inheritedEventCount);
      if (startOffset > 0) return true;
      for await (const event of this.historySourceEvents(source, -1)) {
        if (event.type === 'system/message') return true;
        if (Number(event.seq) - startOffset > 32) break;
      }
      return false;
    } catch {
      return false;
    }
  }
  /** Append an idempotent host message to an existing idle Home without waking a turn. */
  async publishHomeMessage(sessionId:string, messageId:string, text:string):Promise<{messageId:string}> {
    if(this.sessionIngressPaused)throw new CloudControlError(503,'Workspace is preparing to sleep');
    return this.contextRecords.enqueue(sessionId,async()=>{
      if(this.sessionIngressPaused)throw new CloudControlError(503,'Workspace is preparing to sleep');
      if(this.isRunning(sessionId)||this.hasQueuedInput(sessionId))throw Error('Home is busy');
      using ownership=holdNativeAgent(this.ctx.sessionController,sessionId as SessionId);
      const resolved=await ownership.resolve();if('error' in resolved)throw resolved.error;
      const session=resolved.agent.session;
      if(this.isRunning(sessionId)||this.hasQueuedInput(sessionId))throw Error('Home is busy');
      const prior=session.snapshotEvents().find(event=>event.type==='user/message'&&String(event.data.id)===messageId);
      if(prior) {
        if(prior.type!=='user/message'||attentionMessageText(prior.data.source,prior.data.content)!==text)throw Error('Home message identity was reused');
      } else {
        // Only the native driver can create a turn and its system head. A
        // fabricated turn also desynchronizes the driver's own turn counter.
        // Keep the caller's durable delivery pending until that head exists.
        if(!session.snapshotEvents().some(event=>event.type==='system/message'))
          throw new HomeConversationNotInitializedError();
        // DSH's assistant events require an active model turn. An attributed
        // context message is legal between turns and never wakes the agent.
        session.append('user/message',{id:messageId as MessageId,role:'user',source:workaSource(HOME_ATTENTION_MESSAGE),
          content:[{type:'text',text:attentionMessageContext(text)}]},{surfaceOp:'append'});
      }
      if(!await this.ctx.sessions.flush(session))throw Error('Home message was not durably saved');
      return {messageId};
    });
  }
  async prompt(
    sessionId: string,
    text: string,
    requestId: string,
    mode: 'queue' | 'steer' = 'queue',
    authorize?: (resolvedId: string) => Promise<void>,
  ) {
    if (this.sessionIngressPaused) throw new CloudControlError(503, 'Workspace is preparing to sleep');
    const req = { sessionId: sessionId as SessionId, requestId: requestId as SessionRequestId, mode, content: [{ type: 'text' as const, text }] };
    const controller = this.ctx.sessionController as typeof this.ctx.sessionController & {
      promptAuthorized?: (
        input: typeof req,
        signal: AbortSignal,
        auth?: (resolvedId: string) => Promise<void>,
      ) => Promise<import('@deepseek-ai/dsh-api-session-controller').SessionPromptValue>;
    };
    if (authorize && typeof controller.promptAuthorized === 'function') {
      return controller.promptAuthorized(req, new AbortController().signal, authorize);
    }
    if (authorize) await authorize(sessionId);
    return this.ctx.sessionController.prompt(req, new AbortController().signal);
  }
  /** Read the exact native user input when it has no Worka execution record. */
  async requestUserText(sessionId: string, requestId: string): Promise<string | undefined> {
    const inspection = await this.ctx.sessionController.inspect(sessionId as SessionId);
    for (const event of inspection.events) {
      const messages = event.type === 'user/message' ? [event.data]
        : event.type === 'agent/inbox/spliced' ? event.data.inserted : [];
      const message = messages.find(item => item.source.kind === 'user' && 'rpcId' in item.source && item.source.rpcId === requestId);
      if (message) return message.content.filter(part => part.type === 'text').map(part => part.text).join('\n');
    }
    return undefined;
  }
  async referenceReceipt(sessionId: string, requestId: string, parentSessionId?: string): Promise<string | undefined> {
    using ownership = holdNativeAgent(this.ctx.sessionController, sessionId as SessionId);
    // Child recovery must not resume it as an independent root Agent.
    const agent = parentSessionId ? this.ctx.agents.get(sessionId as SessionId) : await this.resolveRequestAgent(sessionId, ownership);
    if (agent && !await this.ctx.sessions.flush(agent.session)) throw new Error('原生会话没有持久化确认');
    const pending = [...(agent?.inbox.nextTurn ?? []), ...(agent?.inbox.nextStep ?? [])].find(message =>
      requestMessageMatches(message, requestId));
    const inspection = await this.ctx.sessionController.inspect(sessionId as SessionId);
    if (parentSessionId && String(inspection.meta.parentSession) !== parentSessionId) throw new Error('子会话来源不匹配');
    if (pending) return String(pending.id);
    for (const event of inspection.events) {
      // Claiming removes a message from the inbox before user/message is
      // appended. The persisted insertion is already a durable admission.
      const messages = event.type === 'user/message' ? [event.data]
        : event.type === 'agent/inbox/spliced' ? event.data.inserted : [];
      const message = messages.find(message => requestMessageMatches(message, requestId));
      if (message) return String(message.id);
    }
    return undefined;
  }
  /** Turn frozen annotation facts into a native file attachment owned by the source session whose receipt is transferred to the recipient. */
  async materializeReferenceParts(sessionId: string, content: import('./application/reference-submission').ReferencePromptPart[]) {
    const result: Array<Exclude<import('./application/reference-submission').ReferencePromptPart, {type:'annotation-context'}>> = [];
    for (const part of content) {
      if (part.type !== 'annotation-context') { result.push(part); continue; }
      const { referenceId, body, source, context, screenshot } = part.reference;
      const bytes = Buffer.from(JSON.stringify({ schemaVersion: 1, referenceId, body, source, context,
        ...(screenshot ? { screenshot: { mediaType: screenshot.mediaType, capturedAt: screenshot.capturedAt } } : {}) }, null, 2));
      const uploaded = await this.ctx.fileUploads.uploadStream({ sessionId: sessionId as SessionId,
        name: 'annotation-context.json', data: (async function* () { yield bytes; })() });
      result.push({ type: 'file', receiptId: uploaded.receiptId });
    }
    return result;
  }
  async admitReferencePrompt(sessionId: string, requestId: string, content: Array<Exclude<import('./application/reference-submission').ReferencePromptPart, {type:'annotation-context'}>>, mode: 'queue' | 'steer', parentSessionId?: string, receiptSessionId?: string) {
    if (this.sessionIngressPaused) throw new CloudControlError(503, 'Workspace is preparing to sleep');
    if (this.closed) throw new Error('宿主正在关闭');
    const parts = content as import('@deepseek-ai/dsh-api-session-controller/types').PromptContentPart[];
    if (parentSessionId) {
      if (parts.some(part => part.type === 'file')) throw new Error('原生子会话暂不支持普通文件附件，请保留文件并在主会话发送');
      const childParts = parts.filter((part): part is Exclude<typeof part, { type: 'file' }> => part.type !== 'file');
      await this.ctx.subagents.prompt({ parentSessionId: parentSessionId as SessionId, childSessionId: sessionId as SessionId,
        mode: 'continuable', requestId: requestId as SessionRequestId, delivery: mode, content: childParts }, new AbortController().signal);
    } else {
      const request = { sessionId: sessionId as SessionId, requestId: requestId as SessionRequestId, mode, content: parts };
      const controller = this.ctx.sessionController as typeof this.ctx.sessionController & {
        promptPrepared(input: typeof request, signal: AbortSignal, receiptSessionId: SessionId): Promise<{accepted:true}>;
      };
      if (receiptSessionId) await controller.promptPrepared(request, new AbortController().signal, receiptSessionId as SessionId);
      else await controller.prompt(request, new AbortController().signal);
    }
    const receipt = await this.referenceReceipt(sessionId, requestId, parentSessionId);
    if (!receipt) throw new Error('原生发送回执尚未确认');
    return receipt;
  }
  prepareConversation(sessionId: string) { return this.sessionSwitches.prepare(sessionId); }
  compactSessionIfNeeded(sessionId: string) { return this.autoCompaction.prepare(sessionId); }
  private async inheritedHandoffAttachments(sessionMessage?: import('./session-communication').SessionMessage): Promise<ContentBlock[]> {
    if (!sessionMessage?.sourceSessionId || sessionMessage.replyToRequestId) return [];
    try {
      const sourceId = sessionMessage.sourceSessionId as SessionId;
      const live = this.ctx.sessions?.get?.(sourceId);
      const events = live ? live.snapshotEvents() : (await this.ctx.sessionController.inspect(sourceId)).events;
      const segments: Array<{ hasTurn: boolean; messages: any[] }> = [{ hasTurn: false, messages: [] }];
      for (const event of events) {
        const cur = segments.at(-1)!;
        if (event.type === 'turn/start') cur.hasTurn = true;
        else if (event.type === 'user/message') cur.messages.push(event.data);
        else if (event.type === 'agent/inbox/spliced' && event.data?.outcome !== 'canceled' && Array.isArray(event.data.inserted))
          cur.messages.push(...event.data.inserted);
        else if (event.type === 'turn/end') segments.push({ hasTurn: false, messages: [] });
      }
      const seg = sessionMessage.sourceRequestId
        ? segments.findLast(s => s.messages.some(msg => requestMessageMatches(msg, sessionMessage.sourceRequestId!)))
        : undefined;
      const matched = seg?.messages.findLast(msg => requestMessageMatches(msg, sessionMessage.sourceRequestId!));
      if (!seg || !matched) return [];
      const candidates = seg.hasTurn
        ? seg.messages.filter(msg => msg === matched || msg?.source === undefined || msg?.source?.kind === 'user')
        : [matched];
      const result: ContentBlock[] = [];
      const seenIds = new Set<string>();
      for (const candidate of candidates) {
        if (!Array.isArray(candidate?.content)) continue;
        for (const part of candidate.content as any[]) {
          if (!part || typeof part !== 'object' || !part.attachment) continue;
          const attId = String(part.attachment.attachmentId ?? '');
          if (part.type === 'image') {
            if (attId && !seenIds.has(`image:${attId}`)) {
              seenIds.add(`image:${attId}`);
              result.push({ type: 'image', attachment: part.attachment } as ContentBlock);
            }
          } else if (part.type === 'file') {
            if (attId && !seenIds.has(`file:${attId}`)) {
              seenIds.add(`file:${attId}`);
              result.push({ type: 'file', attachment: part.attachment } as unknown as ContentBlock);
            }
            const name = String(part.attachment.name ?? '');
            if (/\.(?:png|jpe?g|gif|webp)$/iu.test(name) && this.ctx.attachments?.readFileStream && (this.ctx.attachments as any).saveImage) {
              try {
                const chunks: Uint8Array[] = [];
                for await (const chunk of this.ctx.attachments.readFileStream(part.attachment)) chunks.push(chunk);
                const bytes = new Uint8Array(Buffer.concat(chunks));
                const mediaType = detectImageMime(bytes);
                if (mediaType) {
                  const imgRef = await (this.ctx.attachments as any).saveImage({ data: bytes, mediaType, name });
                  const imgId = String(imgRef?.attachmentId ?? '');
                  if (imgId && !seenIds.has(`image:${imgId}`)) {
                    seenIds.add(`image:${imgId}`);
                    result.push({ type: 'image', attachment: imgRef } as ContentBlock);
                  }
                }
              } catch { /* Keep the verbatim file block when image promotion is unsupported. */ }
            }
          }
        }
      }
      return result;
    } catch {
      return [];
    }
  }
  async readSessionAttachment(sessionId: string, attachmentId?: string, maxBytes = Infinity): Promise<{ attachmentId: string; type: 'image' | 'file'; mediaType?: string; name?: string; bytes: Uint8Array }[]> {
    const live = this.ctx.sessions?.get?.(sessionId as SessionId);
    const events = live ? live.snapshotEvents() : (await this.ctx.sessionController.inspect(sessionId as SessionId)).events;
    const messages = events.flatMap(event => event.type === 'user/message' ? [event.data]
      : event.type === 'agent/inbox/spliced' ? event.data.inserted : []);
    const out: { attachmentId: string; type: 'image' | 'file'; mediaType?: string; name?: string; bytes: Uint8Array }[] = [];
    const seen = new Set<string>();
    for (const msg of messages) {
      for (const part of (msg?.content ?? []) as any[]) {
        if (!part || (part.type !== 'image' && part.type !== 'file') || !part.attachment) continue;
        const id = String(part.attachment.attachmentId ?? '');
        if (!id || (attachmentId && id !== attachmentId) || seen.has(`${part.type}:${id}`)) continue;
        seen.add(`${part.type}:${id}`);
        if (part.type === 'image' && (this.ctx.attachments as any)?.readImage) {
          const stored = await (this.ctx.attachments as any).readImage(part.attachment);
          if (stored.data.byteLength > maxBytes) throw new Error('Note files are limited to 20 MiB');
          out.push({ attachmentId: id, type: 'image', mediaType: part.attachment.mediaType, name: part.attachment.name, bytes: new Uint8Array(stored.data) });
        } else if (part.type === 'file' && this.ctx.attachments?.readFileStream) {
          if (part.attachment.bytes > maxBytes) throw new Error('Note files are limited to 20 MiB');
          let size = 0;
          const chunks: Uint8Array[] = [];
          for await (const chunk of this.ctx.attachments.readFileStream(part.attachment)) {
            size += chunk.byteLength;
            if (size > maxBytes) throw new Error('Note files are limited to 20 MiB');
            chunks.push(chunk);
          }
          out.push({ attachmentId: id, type: 'file', name: part.attachment.name, bytes: new Uint8Array(Buffer.concat(chunks)) });
        }
      }
    }
    return out;
  }
  async backgroundPrompt(
    sessionId: string,
    text: string,
    requestId: string,
    mode: 'queue' | 'steer' = 'queue',
    visualContext: readonly ContentBlock[] = [],
    initializationSummary?: string,
    noteMessage?: import('./application/contracts').Caller['noteMessage'],
    sessionMessage?: import('./session-communication').SessionMessage,
    authorize?: (resolvedId: string) => Promise<void>,
  ) {
    if (this.sessionIngressPaused) throw new CloudControlError(503, 'Workspace is preparing to sleep');
    const homeReply = requestId.startsWith('home-worker-reply:');
    const inheritedAttachments = await this.inheritedHandoffAttachments(sessionMessage);
    const allVisualContext = inheritedAttachments.length ? [...inheritedAttachments, ...visualContext] : visualContext;
    const admit = () => this.sessionSwitches.admit(sessionId, async resolvedId => {
    if (typeof resolvedId === 'string' && resolvedId) sessionId = resolvedId;
    using ownership = holdNativeAgent(this.ctx.sessionController, sessionId as SessionId);
    const resolved = await ownership.resolve();
    if ('error' in resolved) throw resolved.error;
    await this.applyDefaultPermissionToAgent(resolved.agent);
    // The host receipt can outlive its admission acknowledgement. Inspect the
    // native inbox and journal under the same request lane before retrying.
    const pending = pendingRequest(resolved.agent, requestId)?.message;
    const events = resolved.agent.session.snapshotEvents?.() ?? [];
    const persisted = events.flatMap(event => event.type === 'user/message' ? [event.data]
      : event.type === 'agent/inbox/spliced' ? event.data.inserted : [])
      .find(message => requestMessageMatches(message, requestId));
    const existing = pending ?? persisted;
    if (existing) {
      if (await this.ctx.sessions.flush(resolved.agent.session) === false) throw new Error('原生会话没有持久化确认');
      return { accepted: true, messageId: existing.id, sessionId, ...(homeReply ? { reused: true as const } : {}) };
    }
    const assertUnarchived = () => {
      if (this.ctx.workspaceRegistry && underArchivedSession(this.ctx, resolved.agent)) {
        throw Object.assign(new Error('会话已归档，恢复原会话后才能接收新消息。'), { code: 'session/archived' });
      }
    };
    assertUnarchived();
    if (authorize) await authorize(sessionId);
    assertUnarchived();
    const assertNoUserInteraction = () => {
      if (!sessionMessage || sessionMessage.replyToRequestId) return;
      const pending = this.interactions().find(item => item.sessionId === sessionId);
      if (pending) throw new SessionDeliveryBlockedError(sessionId, { id: pending.id, kind: pending.kind });
      // Read the live native projection in the same JS turn as inbox insertion.
      // A question can have appeared while authorization or cancellation awaited.
      const questions = this.ctx.sessionProjections?.stateOf(resolved.agent.session, 'userQuestions');
      const question = questions?.questions.active[0];
      if (question) throw new SessionDeliveryBlockedError(sessionId, { id: String(question.callId), kind: 'question' });
    };
    assertNoUserInteraction();
    const message = createUserMessage({ content: [{ type: 'text', text }, ...allVisualContext], source: initializationSummary
      ? {...workaSource(`workbench/${requestId}`),initialization:true,form:'notice',summary:initializationSummary}
      : {...workaSource(`workbench/${requestId}`), ...(noteMessage ? {noteMessage} : {}), ...(sessionMessage ? {sessionMessage} : {})} });
    if (mode === 'steer' && resolved.agent.status === 'running') {
      await this.cancel(sessionId);
      assertNoUserInteraction();
    }
    const nextTurn = resolved.agent.inbox?.nextTurn;
    if (nextTurn?.length && typeof resolved.agent.inbox?.remove === 'function' && typeof resolved.agent.inject === 'function') {
      for (const queued of [...nextTurn]) {
        if (mode === 'steer' || queued.source.kind === 'worka') {
          if (resolved.agent.inbox.remove(queued.id)) resolved.agent.inject(queued);
        }
      }
    }
    // Both modes target next-step so concurrent inputs batch together at the
    // next step/turn boundary; `steer` additionally interrupts an active turn
    // and promotes any queued next-turn items ahead of the new direction.
    resolved.agent.steer(message);
    // steer() appends the inbox event synchronously but persistence is
    // write-behind. Wait for the session durability checkpoint before
    // reporting acceptance so a host crash cannot lose the only request copy.
    if (await this.ctx.sessions.flush(resolved.agent.session) === false) throw new Error('原生会话没有持久化确认');
    return { accepted: true, messageId: message.id, sessionId };
    }, !homeReply);
    return homeReply ? this.homeReplyAdmissions.run(requestId, admit) : admit();
  }
  cancelUpdateTurn(sessionId: string) { return this.ctx.sessionController.cancel({ sessionId: sessionId as SessionId }); }
  async beginUsageHistory(signal: AbortSignal): Promise<UsageHistoryCatalogScope> {
    const persistence = this.ctx.get('sessionPersistence') as unknown as {
      beginHistoryExport?: (signal: AbortSignal) => Promise<UsageHistoryCatalogScope>;
    } | undefined;
    if (typeof persistence?.beginHistoryExport !== 'function') throw new Error('scoped usage-history persistence is not installed');
    return persistence.beginHistoryExport(AbortSignal.any([signal, this.lifetime.signal]));
  }
  async openUsageHistory(sessionId: string, signal: AbortSignal, scope?: UsageHistoryCatalogScope, from?: number | null) {
    const readSignal = AbortSignal.any([signal, this.lifetime.signal]);
    const open = async () => {
      const home = await this.isHome(sessionId);
      // Restore final-message markers from the export's history cut, including cold logs without cached hints.
      const source = await openHistorySource(this.ctx, sessionId as SessionId, readSignal, true, from);
      try {
        const context: HomeTextContext = { home, final: source.projections?.values.workaHomeFinal ?? { turns: {} } };
        const projectAssistantText = (turn: number, text: string | readonly string[], _step?: number, seq?: number) =>
          assistantEventText(text, context, turn, seq);
        if (!scope) return {...source, projectAssistantText};
        return {...source, projectAssistantText,
          read: (offset: number, length: number) => scope.run(() => source.read(offset, length)),
          readRecordedBackward: (first: number, end: number) => scope.run(() => source.readRecordedBackward(first, end)),
          [Symbol.dispose]() { source[Symbol.dispose](); }};
      } catch (error) {source[Symbol.dispose](); throw error;}
    };
    return scope ? scope.run(open) : open();
  }
  /** Return only a history cut covered by a native durability barrier. */
  async openDurableHistory(sessionId: string, signal: AbortSignal, afterSeq?: number) {
    const source = await openDurableSessionHistory(this.ctx, sessionId, AbortSignal.any([signal, this.lifetime.signal]));
    try {
      const initial = Number(source.inheritedEventCount) - 1;
      const through = source.physicalEventCount === undefined ? Number(source.cursor) : source.physicalEventCount - 1;
      const caughtUp = afterSeq !== undefined && initial <= through && afterSeq === through;
      const homeTextContext: HomeTextContext = caughtUp
        ? { home: false, final: { turns: {} } }
        : await this.homeTextContext(sessionId, source.cursor, true);
      return { ...source, homeTextContext, [Symbol.dispose]() { source[Symbol.dispose](); } };
    } catch (error) { source[Symbol.dispose](); throw error; }
  }
  async inspect(sessionId: string) {
    const { events } = await this.ctx.sessionController.inspect(sessionId as SessionId);
    return this.inspectEvents(sessionId, events, await this.homeTextContextFromEvents(sessionId, events));
  }
  async historyPage(sessionId: string, options: TranscriptPageOptions = {}, signal?: AbortSignal) {
    const readSignal = signal ? AbortSignal.any([signal, this.lifetime.signal]) : this.lifetime.signal;
    if (typeof this.ctx.sessionController?.projections === 'function') void this.ensureQuestionInteractions([sessionId]).catch(() => {});
    using source = await openHistorySource(this.ctx, sessionId as SessionId, readSignal, false);
    const context = await this.homeTextContext(sessionId, source.cursor, false, readSignal);
    return { ...await transcriptPage(sessionId, source, options, context),
      interactions: this.interactions().filter(item => item.sessionId === sessionId) };
  }
  /** Public dialogue only: no interaction warming, session activation or detail projection. */
  async conversationPage(sessionId: string, options: TranscriptPageOptions = {}) {
    using source = await openHistorySource(this.ctx, sessionId as SessionId, this.lifetime.signal, false);
    const home = await this.isHome(sessionId);
    let final: HomeTextContext['final'] | undefined;
    if (typeof this.ctx.sessionController?.projections === 'function') {
      const snapshot = await this.ctx.sessionController.projections({ sessionId: sessionId as SessionId }, this.lifetime.signal);
      if (snapshot?.kind === 'sequenced' && snapshot.asOfSeq >= source.cursor) final = snapshot.values.workaHomeFinal;
    }
    // Never consume a Home answer whose public/private final cut is not yet authoritative.
    if (home && !final) throw new Error('会话对话视图的最终答复来源尚未就绪，请重试');
    return await conversationPage(sessionId, source, options, { home, final: final ?? { turns: {} } });
  }
  /** Bounded original-history tail; reading never activates a Session or Agent. */
  async recentMessages(sessionId: string, limit: number) {
    using source = await openHistorySource(this.ctx, sessionId as SessionId, this.lifetime.signal, false);
    return await recentTranscript(sessionId, source, limit, await this.homeTextContext(sessionId, source.cursor));
  }
  async replyContextEvidence(reference: import('./conversation-reference-contract').HomeReplyReference) {
    using source = await openHistorySource(this.ctx, reference.sessionId as SessionId, this.lifetime.signal, true);
    return await homeReplyEvidence(reference, source);
  }
  private hasNotebookStore(): boolean {
    return Boolean(this.homeNotebookStore ?? (this.ctx as Context & { worka?: {app?: {core?: CoreStore}} }).worka?.app?.core);
  }
  private async isHome(sessionId: string): Promise<boolean> {
    const core = this.homeNotebookStore ?? (this.ctx as Context & { worka?: {app?: {core?: CoreStore}} }).worka?.app?.core;
    if (!core) return false;
    if (await activeHomeDesktop(core, sessionId)) return true;
    let currentId: string | undefined = sessionId;
    const seen = new Set<string>();
    for (let depth = 0; currentId && depth < 32 && !seen.has(currentId); depth++) {
      seen.add(currentId);
      const nextId: string | undefined = (await core.getSession(currentId).catch(() => undefined))?.value.continuedToSessionId;
      if (!nextId) break;
      if (await activeHomeDesktop(core, nextId)) return true;
      currentId = nextId;
    }
    return false;
  }
  private async homeTextContext(sessionId: string, throughSeq?: number, durable = false, signal = this.lifetime.signal): Promise<HomeTextContext> {
    const home = await this.isHome(sessionId);
    if (!this.hasNotebookStore()) return { home, final: { turns: {} } };
    // Display can show a conservative cut during catch-up. Durable consumers
    // must retry rather than advance past text that may later prove non-final.
    if (typeof this.ctx.sessionController.projections === 'function') {
      try {
        const snapshot = await this.ctx.sessionController.projections({ sessionId: sessionId as SessionId }, signal);
        const final = snapshot?.values.workaHomeFinal;
        if (final && (throughSeq === undefined || snapshot?.kind === 'sequenced' && snapshot.asOfSeq >= throughSeq)) {
          const pending = Object.values(final.turns).some(turn => turn.lastSeq !== undefined && turn.finalSeq === undefined
            && (throughSeq === undefined || turn.lastSeq <= throughSeq));
          if (!durable || !pending) return { home, final };
        }
      } catch { signal.throwIfAborted(); /* Retry below or use the conservative display cut. */ }
    }
    if (durable) throw new Error('会话文本的 Home 来源投影尚未就绪，请重试');
    return { home, final: { turns: {} } };
  }
  private async homeTextContextFromEvents(sessionId: string, events: readonly SessionEvent[]): Promise<HomeTextContext> {
    const home = await this.isHome(sessionId);
    return { home, final: events.reduce((state, event) => projectHomeFinal(state, event), { turns: {} } as HomeFinalMessages) };
  }
  private inspectEvents(sessionId: string, events: readonly SessionEvent[], context: HomeTextContext) {
    const messages: TranscriptMessage[] = [];
    let reason: string | undefined;
    for (const event of events) {
      const message = historicalMessage(sessionId, event, context);
      if (message) messages.push(message);
      if (event.type === 'turn/end') reason = event.data.reason.kind;
    }
    const agent = this.ctx.agents.get(sessionId as SessionId);
    return {
      sessionId,
      messages: messages.filter(message => message.text.trim() || message.status === 'failed'),
      running: agent?.status === 'running', reason,
      interactions: this.interactions().filter(item => item.sessionId === sessionId),
    };
  }
  /** Handoff alone uses the native model surface; inspect remains the complete historical UI view. */
  async handoffInput(sessionId: string) {
    const { events } = await this.ctx.sessionController.inspect(sessionId as SessionId);
    // Replay the same immutable prefix with the host's public message interpreters.
    // Missing interpreters or invalid surface metadata must fail the switch, never
    // revive shadowed history or guess which same-text messages are duplicates.
    const { nodes, projectedMessages } = foldSurface(events, this.ctx.sessions.messageProjections);
    const context = await this.homeTextContextFromEvents(sessionId, events);
    const modelMessages: HandoffMessage[] = [];
    for (const seq of nodes) {
      const event = events[seq]!;
      const message = deriveEventMessage(event, projectedMessages);
      if (!message || message.role === 'system' || message.role === 'developer') continue;
      if (message.role === 'user') {
        const attention=attentionMessageText(message.source,message.content);
        if (attention!==undefined) {
          modelMessages.push({id:durableMessageId(sessionId,seq),role:'assistant',text:attention,time:event.time,content:[{type:'text',text:attention}]});
          continue;
        }
      }
      if (message.role === 'user') {
        if (privateHomeNotebookContext(message.source) || isEmptyCompactionCheckpoint(message)) continue;
        const kind: string = message.source.kind;
        if (message.source.kind === 'worka' && message.source.modelSwitch) continue;
        // Keep the existing handoff scope, plus the native compaction summary.
        // Runtime snapshots (including memory/permissions) are rebuilt by the host.
        if (kind !== 'user' && kind !== 'user-question-reply' && kind !== 'agent-message' && kind !== 'compact-checkpoint'
          && !workaMarker(message.source)?.startsWith('workbench/')) continue;
      }
      let content = message.content.flatMap<ContentBlock>(block => block.type === 'text' || block.type === 'image' || block.type === 'file' ? [block]
        : block.type === 'tool-call' ? [{type:'text',text:`${block.name}\n${block.arguments}`}] : []);
      const rawParts = content.map(block => block.type === 'file' ? `[file: ${block.attachment.name}]` : contentText([block]));
      const rawText = rawParts.filter(Boolean).join('\n');
      const text = message.role === 'assistant' && event.type === 'assistant/message'
        ? assistantEventText(rawParts, context, event.data.turn, event.seq) : rawText;
      // Home's private trailing protocol can span text blocks. Apply the same complete
      // text projection before carrying attachments, never restore the hidden raw text.
      if (text !== rawText) content = [{type:'text',text}, ...content.filter(block => block.type === 'image' || block.type === 'file')];
      const failed = message.role === 'tool' && message.isError;
      if (text.trim() || content.some(block => block.type === 'image' || block.type === 'file') || failed) modelMessages.push({
        id: durableMessageId(sessionId, seq), role: message.role === 'user' && message.source.kind !== 'user' && message.source.kind !== 'user-question-reply' ? 'system' : message.role,
        text, content, time: event.time, ...(failed ? { status: 'failed' as const } : {}),
      });
    }
    return { ...this.inspectEvents(sessionId, events, context), modelMessages };
  }
  /** Bounded immutable original-event suffix, shared by capture and reference bookkeeping. */
  async *historyEvents(sessionId: string, afterSeq = -1): AsyncGenerator<SessionEvent> {
    using source = await openHistorySource(this.ctx, sessionId as SessionId, this.lifetime.signal, false);
    yield* this.historySourceEvents(source, afterSeq);
  }
  private async *historySourceEvents(source: Pick<HistorySource, 'cursor' | 'read'>, afterSeq: number, throughSeq: number = source.cursor): AsyncGenerator<SessionEvent> {
    if (!Number.isSafeInteger(afterSeq) || afterSeq < -1 || afterSeq > source.cursor || throughSeq > source.cursor) throw new Error('原始会话游标不在当前历史中');
    for (let offset = afterSeq + 1; offset <= throughSeq;) {
      const events = await source.read(offset, Math.min(HISTORY_READ_CHUNK, throughSeq + 1 - offset));
      for (const event of events) yield event;
      offset += events.length;
    }
  }
  /** Register only new native message coordinates, without a transcript copy or prefix scan. */
  async memoryInput(sessionId: string, options: MemoryInputOptions) {
    const requestedAfter = options.captureOffset === undefined && options.captureAfterSeq !== undefined ? options.captureAfterSeq
      : options.captureAfter ? messageSequence(sessionId, options.captureAfter) : -1;
    // Pin the source before reading the authoritative privacy projection. A
    // later native turn may advance the projection but never expands this cut.
    using source = await openHistorySource(this.ctx, sessionId as SessionId, this.lifetime.signal, false);
    const inheritedFloor = source.inheritedEventCount > 0 ? Number(source.inheritedEventCount) - 1 : -1;
    const after = Math.max(requestedAfter, inheritedFloor);
    const endSeq = options.captureThroughSeq ?? source.cursor;
    const range = memoryRange(sessionId, options, await this.homeTextContext(sessionId, endSeq, true));
    let throughSeq = after;
    // A partial old capture starts at its original message, not after it.
    const readAfter = options.captureOffset === undefined ? after : Math.max(after - 1, inheritedFloor);
    for await (const event of this.historySourceEvents(source, readAfter, endSeq)) {
      range.accept(event); throughSeq = Number(event.seq);
    }
    return { ...range.result(), ...(after > requestedAfter ? { afterSeq: after } : {}), throughSeq };
  }
  private hasBoundedHistoryPersistence(): boolean {
    return hasBoundedHistoryPersistence(this.ctx);
  }
  private async openColdHistorySource(sessionId: string, signal = this.lifetime.signal): Promise<HistorySource> {
    try {
      const source = await openHistorySource(this.ctx, sessionId as SessionId, signal, false);
      if (source.header.cwd === undefined) {
        source[Symbol.dispose]();
        throw new ApiSessionNotFound(`session "${sessionId}" not found`);
      }
      return source;
    } catch (error) {
      if (isHistoryNotFound(error)) throw new ApiSessionNotFound(`session "${sessionId}" not found`);
      throw error;
    }
  }
  /** Stream chunks and discard turn bodies that never admitted any target request. */
  private async readColdRequestEvents(
    source: HistorySource,
    targetRequests: ReadonlySet<string>,
    onEvent?: (event: SessionEvent) => void,
  ): Promise<SessionEvent[]> {
    const events: SessionEvent[] = [];
    let turnBuffer: SessionEvent[] | undefined;
    let turnMatched = false;
    let queuedMatched = false;
    const inbox: Record<'next-turn' | 'next-step', Array<string | undefined>> = { 'next-turn': [], 'next-step': [] };
    const flushTurn = () => {
      if (!turnBuffer) return;
      if (turnMatched) {
        for (const row of turnBuffer) events.push(compactMatchedTurnEvent(row));
      } else {
        for (const row of turnBuffer) {
          const structural = compactStructuralEvent(row);
          if (structural) events.push(structural);
        }
      }
      turnBuffer = undefined;
      turnMatched = false;
    };
    for await (const event of this.historySourceEvents(source, -1)) {
      onEvent?.(event);
      const data = event.data as any;
      if (event.type === 'agent/inbox/spliced' && data && (data.target === 'next-turn' || data.target === 'next-step')) {
        const pending = inbox[data.target as 'next-turn' | 'next-step'];
        const start = data.start, removedCount = data.removedCount ?? 0;
        const inserted = Array.isArray(data.inserted) ? data.inserted : [];
        if (Number.isSafeInteger(start) && start >= 0 && start <= pending.length
          && Number.isSafeInteger(removedCount) && removedCount >= 0 && start + removedCount <= pending.length) {
          const removed = pending.splice(start, removedCount, ...inserted.map(requestMessageId));
          if (targetRequests.size && data.outcome !== 'canceled' && removed.some(id => id !== undefined && targetRequests.has(id))) {
            if (turnBuffer) turnMatched = true; else queuedMatched = true;
          }
        }
      }
      if (targetRequests.size && event.type === 'user/message') {
        const id = requestMessageId(data);
        if (id && targetRequests.has(id)) {
          if (turnBuffer) turnMatched = true; else queuedMatched = true;
        }
      }
      if (event.type === 'turn/start') {
        flushTurn();
        turnBuffer = [event];
        turnMatched = queuedMatched;
        queuedMatched = false;
        continue;
      }
      if (turnBuffer) {
        turnBuffer.push(event);
        if (event.type === 'turn/end') flushTurn();
        continue;
      }
      if (queuedMatched && event.type === 'user/message') {
        events.push(event);
      } else {
        const structural = compactStructuralEvent(event);
        if (structural) events.push(structural);
      }
    }
    flushTurn();
    return events;
  }
  private async inspectForRequestResult(sessionId: string, requestId: string): Promise<{ meta?: { agentPreset?: string }; events: readonly SessionEvent[]; lastSeq: number; prevalidatedContiguous: boolean }> {
    if (!this.ctx.sessions?.get?.(sessionId as SessionId) && this.hasBoundedHistoryPersistence()) {
      using source = await this.openColdHistorySource(sessionId);
      const events = await this.readColdRequestEvents(source, new Set([requestId]));
      return { meta: source.header, events, lastSeq: Number(source.cursor), prevalidatedContiguous: true };
    }
    const inspected = await this.ctx.sessionController.inspect(sessionId as SessionId);
    return { ...inspected, lastSeq: inspected.events.at(-1)?.seq ?? -1, prevalidatedContiguous: false };
  }
  async requestResult(sessionId: string, requestId: string, afterSeq = -1, allowInterrupted = false): Promise<NativeRequestResult> {
    using ownership = holdNativeAgent(this.ctx.sessionController, sessionId as SessionId);
    const inspection = await this.inspectForRequestResult(sessionId, requestId);
    const events = inspection.events.filter(event => event.seq > afterSeq);
    let result: NativeRequestResult = requestResult(events, requestId);
    const store = this.homeNotebookStore ?? (this.ctx as Context & { worka?: {app?: {core?: CoreStore}} }).worka?.app?.core;
    if (events.some(event => event.type === 'tool/call' && event.data.name === 'ask_user_question'
      || event.type === 'tool/ptc-dispatch' && event.data.name === 'ask_user_question')
      && (await store?.getExecutionMeta?.(requestId))?.value.sessionMessage?.homeReplyExpected) {
      let active: Set<string> | undefined;
      try {
        const snapshot = await this.ctx.sessionController.projections({sessionId: sessionId as SessionId}, this.lifetime.signal);
        if (snapshot?.kind === 'sequenced' && snapshot.asOfSeq >= inspection.lastSeq && snapshot.values.userQuestions)
          active = new Set(snapshot.values.userQuestions.active.map(question => String(question.callId)));
      } catch { this.lifetime.signal.throwIfAborted(); }
      const question = homeWorkerQuestionOutcome(events, requestId, active);
      if (question) result = { ...result, ...question,
        reason: 'reason' in question ? question.reason : undefined,
        error: 'error' in question ? question.error : undefined,
        failure: 'failure' in question ? question.failure : undefined,
        running: 'running' in question && question.running,
        ...(active === undefined ? { questionProjectionPending: true as const } : {}) };
    }
    // A status read for an absent historical request must not create a live
    // Agent. DSH's public projection baseline exposes the durable inbox without
    // activation; only prove absence against the same inspected log revision.
    let agent = this.ctx.agents.get(sessionId as SessionId);
    if (!result.reason && !agent) {
      let absent = false;
      if (!result.delivered && typeof this.ctx.sessionController.projections === 'function') {
        try {
          const baseline = await this.ctx.sessionController.projections({sessionId: sessionId as SessionId}, this.lifetime.signal);
          const inbox = baseline?.values.inbox;
          if (baseline?.kind === 'sequenced' && baseline.asOfSeq === inspection.lastSeq
            && Array.isArray(inbox?.['next-turn']) && Array.isArray(inbox?.['next-step'])) {
            absent = ![...inbox['next-turn'], ...inbox['next-step']].some(message => requestMessageMatches(message, requestId));
          }
        } catch {
          this.lifetime.signal.throwIfAborted();
          // Without an authoritative observation, preserve native recovery.
        }
      }
      agent = this.ctx.agents.get(sessionId as SessionId);
      if (!agent && !absent) {
        this.lifetime.signal.throwIfAborted();
        agent = await this.resolveRequestAgent(sessionId, ownership);
      }
    }
    const candidate = requestRecovery(inspection.events, requestId, allowInterrupted, inspection.meta?.agentPreset, inspection.prevalidatedContiguous);
    const recovery = candidate && candidate.endSeq > afterSeq ? candidate : undefined;
    return { ...result, efficiency: requestEfficiency(events, requestId), queued: agent === undefined ? false : pendingRequest(agent, requestId) !== undefined,
      ...(recovery ? { recovery: { turn: recovery.turn, endSeq: recovery.endSeq, recoveries: recovery.recoveries, isLatestTurn: recovery.isLatestTurn, afterSeq: inspection.lastSeq, ...(recovery.interrupted ? {interrupted:true} : {}), ...(recovery.adapterCode ? { adapterCode: true } : {}), ...(recovery.nativeRoute ? { nativeRoute: recovery.nativeRoute } : {}), ...(recovery.manualSafe ? {manualSafe:true} : {}) } } : {}) };
  }
  async turnActed(sessionId: string, requestId: string): Promise<boolean | undefined> {
    using _ownership = holdNativeAgent(this.ctx.sessionController, sessionId as SessionId);
    const { events } = await this.inspectForRequestResult(sessionId, requestId);
    return await requestTurnActed(events, requestId, async childId => {
      using _child = holdNativeAgent(this.ctx.sessionController, childId as SessionId);
      if (!this.ctx.sessions?.get?.(childId as SessionId) && this.hasBoundedHistoryPersistence()) {
        using source = await this.openColdHistorySource(childId);
        const childEvents: SessionEvent[] = [];
        for await (const event of this.historySourceEvents(source, -1)) {
          if (event.type === 'tool/call' || event.type === 'subagent/catalog') childEvents.push(event);
        }
        return childEvents;
      }
      return (await this.ctx.sessionController.inspect(childId as SessionId)).events;
    });
  }
  /** Re-enter the native queue with the persisted message identity, never a newly minted prompt. */
  async recoverRequest(sessionId: string, requestId: string, failedTurn: number, requireLatestTurn = false, expectedRoute?: {provider: string; model: string}, requireSafeManual = false, allowInterrupted = false) {
    if (this.sessionIngressPaused) throw new CloudControlError(503, 'Workspace is preparing to sleep');
    return this.sessionSwitches.admitExisting(sessionId, async () => {
      using ownership = holdNativeAgent(this.ctx.sessionController, sessionId as SessionId);
      const agent = await this.resolveRequestAgent(sessionId, ownership);
      if (!agent || agent.status !== 'idle' || hasQueuedInboxInput(agent.inbox)) throw new Error('会话仍有工作，请等待原执行结束后核对');
      await agent.whenIdle();
      return await agent.runMaintenance(async signal => {
        signal.throwIfAborted();
        if (hasQueuedInboxInput(agent.inbox)) throw new Error('会话仍有工作，请等待原执行结束后核对');
        settleIdleContext(agent);
        if (!await this.ctx.sessions.flush(agent.session)) throw new Error('原生会话没有持久化确认');
        const { events, meta } = await this.ctx.sessionController.inspect(sessionId as SessionId);
        const recovery = requestRecovery(events, requestId, allowInterrupted, meta?.agentPreset);
        if (!recovery || recovery.turn !== failedTurn || requireLatestTurn && !recovery.isLatestTurn || allowInterrupted && !recovery.interrupted) throw new Error('原失败回合已变化，或不能证明失败时零输出、零工具；请核对原回执');
        if (requireSafeManual && !recovery.manualSafe) throw new Error('不能证明原请求未产生外部效果，请先核对原回执');
        if (expectedRoute) {
          const proof = recovery.nativeRoute, selection = await this.recordedModel(sessionId);
          if (proof?.provider !== expectedRoute.provider || proof.model !== expectedRoute.model
            || selection?.provider !== expectedRoute.provider || selection.model !== expectedRoute.model) throw new Error('原模型路由已变化，不能自动恢复');
        }
        signal.throwIfAborted();
        agent.followup(recovery.message);
        // Maintenance holds the driver until its existing durable inbox has flushed.
        if (!await this.ctx.sessions.flush(agent.session)) throw new Error('恢复投递没有持久化确认，请核对原回执');
        return { messageId: String(recovery.message.id) };
      });
    });
  }
  async wait(sessionId: string, requestId: string, afterSeq = -1) {
    using ownership = holdNativeAgent(this.ctx.sessionController, sessionId as SessionId);
    const agent = await this.resolveRequestAgent(sessionId, ownership);
    if (!agent) throw new Error('执行已不在当前宿主，需先核对持久会话');
    let disposed = false;
    let wake: (() => void) | undefined;
    let generation = 0, observed = 0;
    const signal = () => { generation++; const resolve = wake; wake = undefined; resolve?.(); };
    const waitForSignal = () => {
      if (this.closed || disposed || observed !== generation) { observed = generation; return Promise.resolve(); }
      return new Promise<void>(resolve => { wake = () => { observed = generation; resolve(); }; });
    };
    const stopWaiting = () => { const resolve = wake; wake = undefined; resolve?.(); };
    this.lifetime.signal.addEventListener('abort', signal);
    const eventDisposers = [
      this.ctx.on('session/event', (session, event) => {
        if (String(session.id) !== sessionId) return;
        // The durable event feed is the target-turn barrier. Inbox and status
        // events below cover the interval before the first user/message append.
        if (event.type === 'turn/start' || event.type === 'turn/end' || event.type === 'user/message') signal();
      }),
      this.ctx.on('agent/inbox/inserted', ({ agent: changedAgent, message }) => {
        if (String(changedAgent.id) === sessionId && requestMessageMatches(message, requestId)) signal();
      }),
      this.ctx.on('agent/inbox/claimed', ({ agent: changedAgent, message }) => {
        if (String(changedAgent.id) === sessionId && requestMessageMatches(message, requestId)) signal();
      }),
      this.ctx.on('agent/inbox/discarded', ({ agent: changedAgent, message }) => {
        if (String(changedAgent.id) === sessionId && requestMessageMatches(message, requestId)) signal();
      }),
      this.ctx.on('agent/status', ({ agent: changedAgent }) => {
        if (String(changedAgent.id) === sessionId) signal();
      }),
      this.ctx.on('agent/disposed', ({ agent: changedAgent }) => {
        if (String(changedAgent.id) === sessionId) {
          disposed = true;
          signal();
        }
      }),
    ];
    try {
      for (;;) {
        if (this.closed || disposed) {
          try { return await this.requestResult(sessionId, requestId, afterSeq); }
          catch { return { delivered: false, text: '', queued: false }; }
        }
        const result = await this.requestResult(sessionId, requestId, afterSeq);
        if (result.reason) return result;

        const pending = pendingRequest(agent, requestId);
        if (pending && agent.status === 'idle') {
          // DSH's followup() records the message before waking the driver. If
          // the old driver retired in the narrow post-turn window, the durable
          // message can remain parked while the agent is idle. Move that same
          // message (same id/source) to the same inbox boundary once to wake
          // the native driver; this never submits a duplicate prompt.
          if (agent.inbox.remove(pending.message.id)) {
            agent.send(pending.message, pending.target, true);
            continue;
          }
        }

        const idle = agent.whenIdle().then(() => 'idle' as const, () => 'stopped' as const);
        const activity = await Promise.race([
          idle,
          waitForSignal().then(() => 'event' as const),
        ]);
        stopWaiting();
        if (activity === 'stopped') {
          try { return await this.requestResult(sessionId, requestId, afterSeq); }
          catch { return { delivered: false, text: '', queued: false }; }
        }
        if (activity === 'idle') {
          // Flush after the native quiescence barrier, then re-read the exact
          // request. A plain idle result is not completion: a queued request,
          // a target turn without turn/end, or a disposal must be observed
          // before returning an unknown result.
          await this.ctx.sessions.flush(agent.session);
          const settled = await this.requestResult(sessionId, requestId, afterSeq);
          if (settled.reason) return settled;
          if (pendingRequest(agent, requestId)) continue;
          if (agent.status === 'idle' || this.closed || disposed) return settled;
        }
      }
    } finally {
      stopWaiting();
      this.lifetime.signal.removeEventListener('abort', signal);
      for (const dispose of eventDisposers) dispose();
    }
  }
  private async resolveRequestAgent(sessionId: string, ownership?: NativeAgentUse) {
    const live = this.ctx.agents.get(sessionId as SessionId);
    if (live && (ownership === undefined || this.ctx.sessionController.holdAgent === undefined)) return live;
    try {
      // sessionController.resolveAgent deduplicates resume calls and restores
      // the native Agent's durable inbox without submitting a new message.
      const resolved = await (ownership?.resolve() ?? this.ctx.sessionController.resolveAgent(sessionId as SessionId));
      if ('error' in resolved) throw resolved.error;
      return resolved.agent;
    } catch (error) {
      if (isApiSessionNotFound(error)) throw new NativeSessionNotFoundError(sessionId);
      throw error;
    }
  }
  /**
   * Host repair of a confirmed open native turn after its owning execution
   * can no longer await a result. Never cancel an unrelated session turn or
   * synthesize a successful model outcome.
   */
  private async hasColdOpenRequestTurn(sessionId: string, requestId: string, afterSeq: number): Promise<boolean> {
    try {
      using source = await this.openColdHistorySource(sessionId);
      const physicalCount = source.physicalEventCount ?? Number(source.cursor) + 1;
      if (physicalCount === 0) return false;
      const tail = await source.read(physicalCount - 1, 1);
      if (tail[0]?.type === 'turn/end') return false;
      const scanner = createOpenRequestTurnScanner(requestId, afterSeq);
      for (let offset = 0; offset < physicalCount;) {
        const chunk = await source.read(offset, Math.min(HISTORY_READ_CHUNK, physicalCount - offset));
        if (!chunk.length) break;
        if (!scanner.push(chunk)) return false;
        offset += chunk.length;
      }
      return Boolean(scanner.finish());
    } catch (error) {
      if (isApiSessionNotFound(error)) throw new NativeSessionNotFoundError(sessionId);
      throw error;
    }
  }
  async abortAbandonedRequestTurn(sessionId: string, requestId: string, afterSeq = -1): Promise<'repaired' | 'closed' | 'unavailable'> {
    return this.sessionSwitches.admitExisting(sessionId, async () => {
      if (!this.ctx.agents?.get?.(sessionId as SessionId) && !this.ctx.sessions?.get?.(sessionId as SessionId) && this.hasBoundedHistoryPersistence()) {
        if (!await this.hasColdOpenRequestTurn(sessionId, requestId, afterSeq)) return 'closed';
      }
      using ownership = holdNativeAgent(this.ctx.sessionController, sessionId as SessionId);
      const agent = await this.resolveRequestAgent(sessionId, ownership);
      if (!agent) return 'unavailable';
      // A native durability checkpoint is mandatory before checking a
      // potentially open turn: cold inspection can lag live write-behind.
      if (!await this.ctx.sessions.flush(agent.session)) throw new Error('Native session did not flush before repair inspection');
      const observed = await this.ctx.sessionController.inspect(sessionId as SessionId);
      if (!openRequestTurn(observed.events, requestId, afterSeq)) return 'closed';

      if (agent.status === 'running') {
        // The current open turn is bound to this request, not merely co-located
        // with it in the Session. Keep pending inbox messages for later work.
        await this.ctx.sessionController.cancel({ sessionId: sessionId as SessionId });
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([agent.whenIdle(), new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => reject(new Error('Native turn cancellation did not settle')), 10_000);
          })]);
        } finally { if (timer) clearTimeout(timer); }
      }
      if (agent.status !== 'idle') return 'unavailable';
      return agent.runMaintenance(async signal => {
        signal.throwIfAborted();
        if (!await this.ctx.sessions.flush(agent.session)) throw new Error('Native session did not flush before repair');
        const inspected = await this.ctx.sessionController.inspect(sessionId as SessionId);
        const current = openRequestTurn(inspected.events, requestId, afterSeq);
        if (!current) return 'closed';
        // runMaintenance is the native Agent's exclusive idle writer. Only
        // this boundary may append an aborted turn; never fabricate an end
        // from the export worker or a cold Session reader.
        abortOrphanedNativeTurn(agent.session, current);
        if (!await this.ctx.sessions.flush(agent.session)) throw new Error('Native aborted turn was not durable');
        const durable = await this.ctx.sessionController.inspect(sessionId as SessionId);
        if (openRequestTurn(durable.events, requestId, afterSeq)) throw new Error('Native turn remains open after repair');
        return 'repaired';
      });
    });
  }
  async stopRequest(sessionId: string, requestId: string, messageId?: string, afterSeq = -1, protectQueued = false, signal?: AbortSignal) {
    const abort = new AbortController();
    const stream = this.ctx.sessionController.control(signal ? AbortSignal.any([abort.signal, signal]) : abort.signal)[Symbol.asyncIterator]();
    try {
      const frame = await stream.next();
      signal?.throwIfAborted();
      if (!frame.done && frame.value.type === 'baseline') {
        const inbox = frame.value.value.projections[sessionId as SessionId]?.values.inbox;
        const entries = inbox ? [...inbox['next-turn'], ...inbox['next-step']] : [];
        const item = entries.find(item => requestMessageMatches(item, requestId)
          && typeof item === 'object' && item !== null && !Array.isArray(item)
          && typeof item.id === 'string') as { id: string } | undefined;
        if (item) {
          if (messageId && item.id !== messageId) throw new Error('请求与消息不匹配，请刷新执行状态');
          if (protectQueued) throw new Error('维护请求仍在等待原有输入，不能自动停止');
          await this.ctx.sessionController.updateQueue({ sessionId: sessionId as SessionId, itemId: item.id as MessageId, action: { kind: 'remove' } });
          return { queued: true };
        }
      }
    } finally { abort.abort(); await stream.return?.(); }
    signal?.throwIfAborted();
    const result = await this.requestResult(sessionId, requestId, afterSeq);
    signal?.throwIfAborted();
    if (result.reason) throw new Error('该请求已完成，请刷新执行状态');
    if (!result.delivered) throw new Error('暂不能定位该请求，保留当前执行，请先核对会话');
    // A native cancel preserves an existing inbox but does not wake it. Check
    // and cancel synchronously, so a maintenance stop cannot strand queued work.
    if (protectQueued) {
      const agent = this.ctx.agents.get(sessionId as SessionId);
      if (!agent || hasQueuedInboxInput(agent.inbox)) throw new Error('维护会话有待处理输入，不能自动停止');
      const activity = this.ctx.sessionProjections?.stateOf(agent.session, 'workaRequestActivity');
      if (agent.status !== 'running' || activity?.startSeq == null || activity.startSeq <= afterSeq
        || Object.keys(activity.requests).length !== 1 || (activity.requests[requestId] ?? -1) <= afterSeq
        || !openRequestTurn(agent.session.snapshotEvents(), requestId, afterSeq))
        throw new Error('维护请求已变化或与其他输入共用回合，不能自动停止');
    }
    await this.cancel(sessionId);
    return { queued: false };
  }
  cancel(sessionId: string) { return this.ctx.sessionController.cancel({ sessionId: sessionId as SessionId }); }
  async stopSession(sessionId: string, signal?: AbortSignal): Promise<{ stoppedTurn: boolean; removedRequestIds: string[]; interruptedChildren: number }> {
    signal?.throwIfAborted();
    const removedRequestIds: string[] = [];
    const agent = this.ctx.agents?.get?.(sessionId as SessionId);
    if (agent) {
      const queued = [
        ...(agent.inbox?.nextTurn ?? []),
        ...(agent.inbox?.nextStep ?? []).filter(isWakingStepMessage),
      ];
      for (const message of queued) {
        signal?.throwIfAborted();
        try {
          await this.ctx.sessionController.updateQueue({
            sessionId: sessionId as SessionId,
            itemId: message.id as MessageId,
            action: { kind: 'remove' },
          });
          const reqId = requestMessageId(message);
          if (reqId) removedRequestIds.push(reqId);
        } catch (error) {
          if (remoteErrorOf(error)?.code !== 'session/queue-item-not-found') throw error;
        }
      }
    }
    const ownedChildren = agent && this.ctx.agents?.list
      ? this.ctx.agents.list().filter(child => this.ctx.agents.isOwnedBy?.(child.id, agent))
      : [];
    let interruptedChildren = 0;
    for (const child of ownedChildren) {
      if (child.status === 'running') {
        try {
          this.ctx.subagents?.interrupt?.(child.id, { kind: 'ancestor', agent: agent! });
          interruptedChildren++;
        } catch { /* child may have settled concurrently */ }
      }
    }
    let stoppedTurn = false;
    if (agent?.status === 'running') {
      await this.cancel(sessionId);
      stoppedTurn = true;
    }
    if (agent && (stoppedTurn || agent.status === 'running')) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      let onAbort: (() => void) | undefined;
      try {
        await Promise.race([
          agent.whenIdle(),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error('会话停止超时，请稍后核对状态')), 10_000);
            timer.unref?.();
            if (signal) {
              onAbort = () => reject(signal.reason);
              if (signal.aborted) onAbort();
              else signal.addEventListener('abort', onAbort, { once: true });
            }
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
        if (signal && onAbort) signal.removeEventListener('abort', onAbort);
      }
    }
    if (agent && this.ctx.agents?.get?.(sessionId as SessionId) === agent && typeof this.ctx.subagents?.drainChildren === 'function') {
      const remainingChildren = this.ctx.agents.list()
        .filter(child => this.ctx.agents.isOwnedBy?.(child.id, agent))
        .map(child => child.id);
      if (remainingChildren.length) {
        await this.ctx.subagents.drainChildren(agent, remainingChildren).catch(() => undefined);
      }
    }
    if (agent && this.ctx.sessions?.flush) {
      await this.ctx.sessions.flush(agent.session).catch(() => undefined);
    }
    return { stoppedTurn, removedRequestIds, interruptedChildren };
  }
  async children(sessionId: string) {
    const children = await this.ctx.subagents.listChildren(sessionId as SessionId, new AbortController().signal);
    return children.map(child => child.mode === 'unknown' || child.mode === 'external'
      ? { kind: 'unavailable' as const, id: child.id, reason: child.mode === 'unknown' ? '子会话类型尚不可确认' : '外部子执行不在当前宿主管理范围' }
      : { ...child, kind: 'child' as const,
          activity: this.ctx.agents.get(child.id)?.status === 'running' ? 'running' as const : 'idle' as const });
  }
  async childPrompt(parentId: string, childId: string, text: string, requestId: string) {
    if (this.sessionIngressPaused) throw new CloudControlError(503, 'Workspace is preparing to sleep');
    return this.ctx.subagents.prompt({ parentSessionId: parentId as SessionId, childSessionId: childId as SessionId, mode: 'continuable', requestId: requestId as SessionRequestId, delivery: 'queue', content: [{ type: 'text', text }] }, new AbortController().signal);
  }
  childCancel(parentId: string, childId: string) {
    return this.ctx.subagents.interruptByParent(childId as SessionId, parentId as SessionId, 'continuable');
  }
  /**
   * Generated code inherits an enforcing file policy before managed spawn.
   *
   * `confine: false` is for commands that the note author already verified in
   * their own shell: a project dev server legitimately writes outside its cwd
   * through symlinked `node_modules` (pnpm/worktrees), its package cache and its
   * temp directory. Adding a policy the verification environment does not have
   * makes a verified command fail with EPERM, so previews run unconfined.
   */
  async spawn(spec: SubprocessSpawnSpec, workspaceRoot: string, options: { confine?: boolean; network?: 'deny' } = {}) {
    if (options.network !== undefined && options.network !== 'deny') throw new Error('Unsupported process network policy');
    // Both the requested program and the sandbox launcher can be Electron in Node mode.
    const selfSpawnEnvironment = (globalThis as any)[Symbol.for('worka.electronSelfSpawnEnvironment')] as
      ((command: string, env: SubprocessSpawnSpec['env']) => SubprocessSpawnSpec['env']) | undefined;
    if (selfSpawnEnvironment) spec = { ...spec, env: selfSpawnEnvironment(spec.argv[0]!, spec.env) };
    if (options.confine === false) {
      if (options.network) throw new Error('Network denial requires process confinement');
      return this.ctx.subprocess.spawn(spec);
    }
    const confined = await this.ctx.sandbox.confine(spec.argv, { mode: 'workspace-write', workspaceRoot });
    const argv = options.network === 'deny' ? denyProcessNetwork(confined.argv, spec.argv) : confined.argv;
    const env = selfSpawnEnvironment ? selfSpawnEnvironment(argv[0]!, spec.env) : spec.env;
    return this.ctx.subprocess.spawn({ ...spec, argv, env });
  }
  async close() {
    this.maintenanceBudgets.close();
    await this.autoCompaction.close();
    this.contextRecords.close();
    await this.contextRecords.drain();
    await this.pluginReloader?.close();
    await this.externalFs.close();
    this.relayBridge?.();
    this.relayBridge = undefined;
    this.closed = true;
    this.lifetime.abort();
    await this.questionReads.drain();
    this.nativeQuestions.clear();
    this.pending.clear();
    this.userPromptListeners.clear();
    this.turnEndListeners.clear();
    this.idleListeners.clear();
    this.interactionChangeListeners.clear();
    for (const dispose of this.disposers.splice(0).reverse()) dispose();
  }
}

type PendingRequest = {
  target: 'next-turn' | 'next-step';
  message: UserMessage;
};

function hasBoundedHistoryPersistence(ctx: Context | undefined): boolean {
  const persistence = ctx?.get?.('sessionPersistence') as { historyMetadata?: unknown; readHistoryRange?: unknown } | undefined;
  return typeof persistence?.historyMetadata === 'function' && typeof persistence.readHistoryRange === 'function';
}

function slimStreamFrames(stream: unknown): unknown {
  if (!Array.isArray(stream) || stream.length === 0) return stream;
  return stream.map((frame: any) =>
    frame?.type === 'chunk' && (frame.chunk?.type === 'usage' || frame.chunk?.type === 'finish')
      ? frame
      : { type: 'chunk', chunk: { type: 'delta' } });
}

function compactMatchedTurnEvent(event: SessionEvent): SessionEvent {
  const data = event.data as any;
  if (event.type === 'assistant/message' || event.type === 'assistant/attempt') {
    const stream = slimStreamFrames(data?.stream);
    return stream === data?.stream ? event : { ...event, data: { ...data, stream } } as SessionEvent;
  }
  return event;
}

function eventRequestRoute(row: { type: string; data: any } | undefined): { provider?: unknown; model?: unknown } | undefined {
  if (!row) return undefined;
  if (row.type === 'request/header') return row.data?.header?.config;
  if (row.type === 'request/context') return row.data;
  return undefined;
}

function isRequestRouteEvent(row: { type: string }): boolean {
  return row.type === 'request/header' || row.type === 'request/context';
}

function compactStructuralEvent(event: SessionEvent): SessionEvent | undefined {
  const data = event.data as any;
  switch (event.type) {
    case 'turn/start':
    case 'turn/end':
    case 'agent-preset/selected':
    case 'request/context':
      return event;
    case 'request/header':
      return { seq: event.seq, time: event.time, type: event.type, data: { header: { config: data?.header?.config } } } as unknown as SessionEvent;
    case 'user/message':
      return { seq: event.seq, time: event.time, type: event.type, data: { id: data?.id, source: data?.source, content: [] } } as unknown as SessionEvent;
    case 'agent/inbox/spliced':
      return {
        seq: event.seq,
        time: event.time,
        type: event.type,
        data: {
          ...data,
          ...(Array.isArray(data?.inserted)
            ? {
                inserted: data.inserted.map((item: any) =>
                  item && typeof item === 'object' ? { id: item.id, source: item.source, content: [] } : item),
              }
            : {}),
        },
      } as SessionEvent;
    default:
      return undefined;
  }
}

function requestMessageMatches(message: unknown, requestId: string): boolean {
  return requestMessageId(message) === requestId;
}

function requestMessageId(message: unknown): string | undefined {
  if (!message || typeof message !== 'object') return undefined;
  const source = (message as { source?: unknown }).source;
  if (!source || typeof source !== 'object') return undefined;
  const value = source as { kind?: unknown; rpcId?: unknown };
  if (value.kind === 'user' && typeof value.rpcId === 'string') return value.rpcId;
  return workaRequestId(source);
}

function pendingRequest(agent: { inbox?: { nextTurn?: readonly UserMessage[]; nextStep?: readonly UserMessage[] } }, requestId: string): PendingRequest | undefined {
  if (!agent.inbox) return undefined;
  for (const [target, messages] of [['next-turn', agent.inbox.nextTurn ?? []], ['next-step', agent.inbox.nextStep ?? []] ] as const) {
    const message = messages.find((item: unknown) => requestMessageMatches(item, requestId));
    if (message) return { target, message };
  }
  return undefined;
}

/** Match the persisted source to its native turn, including multiple inputs batched in one turn. */
export function requestResult<T extends {type: string; time?: number; data: any}>(events: readonly T[], requestId: string, onEnd?: (event: T) => void) {
  let activeTurn: number | undefined;
  let targetTurn: number | undefined;
  let seen = false;
  let exchangeClosed = false;
  let pendingTool = false;
  let reason: string | undefined;
  let completedAt: number | undefined;
  let failure: LlmFailure | undefined;
  let answer: string | readonly string[] = '';
  let finalAnswer = false;
  const inbox: Record<'next-turn' | 'next-step', Array<string | undefined>> = { 'next-turn': [], 'next-step': [] };
  for (const event of events) {
    if (event.type === 'turn/start') {
      activeTurn = event.data.turn;
      if (seen && targetTurn === undefined) targetTurn = activeTurn;
    }
    if (event.type === 'agent/inbox/spliced' && event.data && (event.data.target === 'next-turn' || event.data.target === 'next-step')) {
      const pending = inbox[event.data.target as 'next-turn' | 'next-step'];
      const start = event.data.start, removedCount = event.data.removedCount ?? 0;
      const inserted = Array.isArray(event.data.inserted) ? event.data.inserted : [];
      if (Number.isSafeInteger(start) && start >= 0 && start <= pending.length
        && Number.isSafeInteger(removedCount) && removedCount >= 0 && start + removedCount <= pending.length) {
        const removed = pending.splice(start, removedCount, ...inserted.map(requestMessageId));
        if (event.data.outcome !== 'canceled' && activeTurn !== undefined && removed.includes(requestId)) {
          seen = true;
          exchangeClosed = false;
          pendingTool = false;
          targetTurn = activeTurn;
          reason = undefined; completedAt = undefined; failure = undefined; answer = ''; finalAnswer = false;
        }
      }
    }
    if (event.type === 'user/message') {
      const source = event.data.source;
      if (requestMessageMatches({ source }, requestId)) {
        seen = true;
        exchangeClosed = false;
        pendingTool = false;
        targetTurn = activeTurn;
        reason = undefined; completedAt = undefined; failure = undefined; answer = ''; finalAnswer = false;
      } else if (seen && !exchangeClosed && targetTurn !== undefined && targetTurn === activeTurn
        && finalAnswer && !pendingTool
        && (requestMessageId(event.data) !== undefined || (source && typeof source === 'object' && (source as { kind?: unknown }).kind === 'user'))) {
        exchangeClosed = true;
        reason = 'completed';
      }
    }
    if (seen && !exchangeClosed && targetTurn !== undefined) {
      if (event.type === 'assistant/message' && event.data?.turn === targetTurn) {
        if (typeof event.time === 'number' && Number.isFinite(event.time)) completedAt = Math.max(completedAt ?? 0, event.time);
        const answerContent = filterCodexAnswerContent(event.data.message.content, event.data.message.source);
        const parts = answerContent.map((part: unknown) => contentText([part])).filter(Boolean);
        if (parts.length) {
          answer = parts;
          finalAnswer = event.data.interrupted !== true && assistantTextParts(event.data.message.content, event.data.message.source).length > 0;
          pendingTool = false;
        }
      } else if ((event.type === 'tool/call' || event.type === 'tool/ptc-dispatch')
        && (event.data?.turn ?? activeTurn) === targetTurn
        && event.data?.name !== 'relay_codex_activity' && event.data?.name !== 'relay_claude_activity') {
        pendingTool = true;
      }
    }
    if (seen && event.type === 'turn/end' && event.data.turn === targetTurn) {
      if (!exchangeClosed) {
        if (typeof event.time === 'number' && Number.isFinite(event.time)) completedAt = Math.max(completedAt ?? 0, event.time);
        reason = event.data.reason.kind;
        // A disposed native writer, including maintenance closure of an
        // abandoned turn, is host interruption rather than a user cancellation.
        // On a later restart it must not rewrite an ambiguous receipt as stopped.
        if (reason === 'aborted' && event.data.reason.reason?.kind === 'disposed') reason = 'interrupted';
        failure = nativeTurnFailure(event.data.reason);
        if (failure) reason = 'error';
      }
      onEnd?.(event);
    }
    if (event.type === 'turn/end') activeTurn = undefined;
  }
  const rawAnswer = typeof answer === 'string' ? answer : answer.join('\n');
  const projected = reason === 'completed' && finalAnswer
    ? projectHomeNotebookText(rawAnswer, { final: true }) : undefined;
  const suggestion = projected?.suggestion;
  return { delivered: seen, ...(seen && targetTurn !== undefined && targetTurn === activeTurn && !reason ? { running: true } : {}), reason, ...(reason !== undefined && completedAt !== undefined ? { completedAt } : {}), text: assistantUserText(answer, reason !== undefined && finalAnswer, reason === undefined && finalAnswer), ...(suggestion ? { suggestedNext: suggestion } : {}), ...(projected?.report ? { report: projected.report } : {}), ...(projected?.silent ? { silent: true as const } : {}), ...(failure ? { failure, error: failure.message } : {}) };
}

function classifyRecoverableFailure(error: { code?: unknown; status?: unknown; message?: unknown } | undefined): {
  ok: boolean;
  preAttempt?: boolean;
  adapterCode?: boolean;
} {
  if (!error) return { ok: false };
  const code = typeof error.code === 'string' ? error.code : '';
  const status = typeof error.status === 'number' && Number.isInteger(error.status) ? error.status : undefined;
  if (modelFailureClass({ code, status }) === 'retryable') {
    return { ok: true, adapterCode: true };
  }
  if (code === 'CODEX_THREAD_ACTIVE_WRITER') return { ok: true, adapterCode: true };
  if (isCodexRebindRequired(code, error.message)) return { ok: false };
  const errorClass = nativeErrorClass(code, status, error.message);
  return errorClass === 'relay-routing' || errorClass === 'relay-busy' || errorClass === 'context-unavailable'
    ? { ok: true, preAttempt: true } : { ok: false };
}

function isZeroOutputErrorStream(stream: unknown, allowError: (failure: any) => boolean): boolean {
  return Array.isArray(stream) && stream.every((frame: any, idx: number) =>
    frame?.type === 'chunk' && (idx === stream.length - 1
      ? frame.chunk?.type === 'finish' && frame.chunk.reason?.kind === 'error' && allowError(frame.chunk.reason.failure)
      : frame.chunk?.type === 'usage' && !(Number(frame.chunk.usage?.outputTokens) > 0)));
}

/** Replay requires one complete journal with no output, tools, or unverified external route. */
export function requestRecovery(events: readonly { type: string; seq: number; data: any }[], requestId: string, allowInterrupted = false, initialPreset?: string, prevalidatedContiguous = false) {
  if (!events.length || (!prevalidatedContiguous && events.some((event, i) => event.seq !== i))) return;
  let current: { turn: number; start: number; message?: UserMessage } | undefined;
  let original: UserMessage | undefined;
  let latest: { turn: number; endSeq: number; message: UserMessage; interrupted?: boolean; adapterCode?: boolean } | undefined;
  const attempts: { start: number; rows: typeof events; interrupted: boolean; failure: any }[] = [];
  let lastTurn: number | undefined;
  for (let i = 0; i < events.length; i++) {
    const event = events[i]!;
    if (event.type === 'turn/start') {
      lastTurn = event.data.turn;
      if (current?.message) return;
      current = { turn: event.data.turn, start: i };
    }
    if (event.type === 'user/message' && requestMessageMatches(event.data, requestId)) {
      if (!current || current.message || typeof event.data.id !== 'string' || !Array.isArray(event.data.content)) return;
      if (original && !isDeepStrictEqual(event.data, original)) return;
      original = event.data;
      current.message = event.data;
    }
    if (event.type !== 'turn/end') continue;
    if (current?.message) {
      const interrupted = allowInterrupted && (event.data.reason?.kind === 'interrupted' || event.data.reason?.kind === 'aborted');
      const turnErr = classifyRecoverableFailure(event.data.reason?.error);
      if (event.data.turn !== current.turn || !interrupted && (event.data.reason?.kind !== 'error' || !turnErr.ok)) return;
      const rows = events.slice(current.start, i + 1);
      const firstAttempt = rows.findIndex(row => row.type === 'assistant/attempt');
      if (firstAttempt < 0 && !turnErr.preAttempt) return;
      // Relay and external presets can act outside the native tool stream.
      if (allowInterrupted) {
        const selectedAtAttempt = events.slice(0, current.start + firstAttempt).findLast(row => row.type === 'agent-preset/selected');
        const selectedAtReplay = events.findLast(row => row.type === 'agent-preset/selected');
        const presetAtAttempt = selectedAtAttempt ? selectedAtAttempt.data?.agentPreset : initialPreset;
        const presetAtReplay = selectedAtReplay ? selectedAtReplay.data?.agentPreset : initialPreset;
        if (presetAtAttempt !== 'standard' || presetAtReplay !== 'standard'
          || rows.some(row => row.type === 'agent-preset/selected' && row.data?.agentPreset !== 'standard')) return;
        const effective = events.slice(0, current.start + firstAttempt).findLast(isRequestRouteEvent);
        const contexts = [effective, ...rows.slice(firstAttempt + 1).filter(isRequestRouteEvent)].map(eventRequestRoute);
        if (contexts.some(route => !route || typeof route.provider !== 'string' || !route.provider || isRelayProvider(route.provider))) return;
      }
      // Replaying one input cannot reconstruct a turn that batched several.
      if (allowInterrupted && rows.some(row => row.type === 'user/message' && (row.data?.source?.kind === 'user' || requestMessageId(row.data) !== undefined) && requestMessageId(row.data) !== requestId)) return;
      if (rows.some(row => row.type === 'assistant/message' || row.type.startsWith('tool/')
        || row.type === 'assistant/attempt' && (interrupted
          ? !Array.isArray(row.data.stream) || row.data.stream.length > 0
          : !isZeroOutputErrorStream(row.data.stream, failure => classifyRecoverableFailure(failure).ok)))) return;
      attempts.push({ start: current.start, rows, interrupted, failure: event.data.reason?.error });
      latest = {
        turn: current.turn,
        endSeq: event.seq,
        message: current.message,
        ...(interrupted ? { interrupted: true } : {}),
        ...(turnErr.adapterCode ? { adapterCode: true } : {}),
      };
    }
    current = undefined;
  }
  if (current?.message || !latest) return;

  const ordinary = attempts.every(attempt => !attempt.interrupted);
  const selectedAtReplay = events.findLast(event => event.type === 'agent-preset/selected');
  let nativeSafe = ordinary && (selectedAtReplay ? selectedAtReplay.data?.agentPreset : initialPreset) === 'standard';
  let codexSafe = ordinary;
  let nativeRoute: { provider: string; model: string } | undefined;
  for (const attempt of attempts) {
    const { rows, start } = attempt;
    const first = rows.findIndex(row => row.type === 'assistant/attempt');
    const prior = first < 0 ? [] : events.slice(0, start + first);
    const selected = prior.findLast(row => row.type === 'agent-preset/selected');
    const context = eventRequestRoute(prior.findLast(isRequestRouteEvent));
    const provider = context?.provider, model = context?.model;
    if (first < 0 || !attempt.failure || modelFailureClass(attempt.failure) !== 'retryable'
      || (selected ? selected.data?.agentPreset : initialPreset) !== 'standard'
      || rows.some(row => row.type === 'assistant/attempt' && !isZeroOutputErrorStream(row.data.stream, failure => modelFailureClass(failure) === 'retryable')
        || row.type === 'agent-preset/selected' && row.data?.agentPreset !== 'standard'
        || row.type.startsWith('relay-')
        || row.type === 'user/message' && (row.data?.source?.kind === 'user' || requestMessageId(row.data) !== undefined) && !requestMessageMatches(row.data, requestId))
      || typeof provider !== 'string' || !provider || isRelayProvider(provider) || typeof model !== 'string' || !model
      || nativeRoute && (nativeRoute.provider !== provider || nativeRoute.model !== model)
      || rows.slice(first + 1).some(row => isRequestRouteEvent(row) && (eventRequestRoute(row)?.provider !== provider || eventRequestRoute(row)?.model !== model))) nativeSafe = false;
    else nativeRoute = { provider, model };

    if (first < 0 || attempt.failure?.code !== 'CODEX_THREAD_ACTIVE_WRITER'
      || (selected ? selected.data?.agentPreset : initialPreset) !== 'relay-codex' || provider !== 'relay-codex'
      || rows.some(row => row.type.startsWith('relay-') || row.type === 'agent-preset/selected' && row.data?.agentPreset !== 'relay-codex'
        || isRequestRouteEvent(row) && eventRequestRoute(row)?.provider !== 'relay-codex'
        || row.type === 'user/message' && (row.data?.source?.kind === 'user' || requestMessageId(row.data) !== undefined) && !requestMessageMatches(row.data, requestId))) codexSafe = false;
  }
  const isLatestTurn = latest.turn === lastTurn;
  const route = nativeSafe ? nativeRoute : undefined;
  return { ...latest, recoveries: attempts.length - 1, isLatestTurn,
    ...(route && isLatestTurn ? { nativeRoute: route } : {}),
    ...(route || codexSafe ? { manualSafe: true } : {}) };
}

function detectImageMime(data: Uint8Array): 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp' | undefined {
  if (!data || data.length < 12) return undefined;
  if (data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47) return 'image/png';
  if (data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return 'image/jpeg';
  if (data[0] === 0x47 && data[1] === 0x49 && data[2] === 0x46 && data[3] === 0x38) return 'image/gif';
  if (data[0] === 0x52 && data[1] === 0x49 && data[2] === 0x46 && data[3] === 0x46
    && data[8] === 0x57 && data[9] === 0x45 && data[10] === 0x42 && data[11] === 0x50) return 'image/webp';
  return undefined;
}
