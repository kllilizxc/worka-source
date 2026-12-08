import { createHash } from 'node:crypto';
import type { ContentBlock } from '@deepseek-ai/dsh-llm';
import { TOOL_NOT_STARTED, TOOL_OUTCOME_UNKNOWN, type SessionEvent } from '@deepseek-ai/dsh-session';
import { isHistoryNotFound, type HistorySource } from '../vendor/dsh-session-controller/src/history-source.ts';
import { classifyTool } from '../vendor/dsh-tool/src/client/tool/models/tool-call-model.ts';
import type { ExecutionMeta } from './core/execution-store';
import type { CoreStore } from './core/store';
import type { DesktopRecord, SessionRef } from './core/types';
import type { HarnessAdapter } from './harness';
import { USAGE_MESSAGE_SKIP_PREFIX, type UsageMessageSkipRecord } from './home-worker-reply';
import { projectHomeNotebookText } from './home-notebook-text';
import { workaMarker } from './message-source.ts';
import type { UsageEvent, UsageHistoryContext } from './usage-history-contract';
import { projectNativeRequest } from './usage-history-requests';
import { classifyKnownHostErrorMessage, nativeErrorClass, sanitizeUsageErrorText } from './failure-classification';
export { sanitizeUsageErrorText } from './failure-classification';
import { MODEL_TIMING_PREFIX, modelTimingKey, type ModelTimingRecord } from './usage-history-model-timing';
import { shellStatus, relayShellStatus, relayShellErrorText, type ShellStatus } from './usage-history-shell';
import { isRelayProvider, relayTool } from './relay-context';
import { nativeMessagePresentation } from './native-client/message-presentation';
import { WORKBENCH_ERROR_CODES } from './workbench-error-codes';
import { rpcMethods } from './rpc-methods';
import { StrandedTurnScan } from './usage-history-stranded-turn';

const endReasons = new Set(['completed', 'aborted', 'blocked', 'error', 'max-tokens', 'interrupted', 'forked']);

// Tool registrations and structured error fields may originate in third-party
// plugins. Export only known names/codes: arbitrary strings can contain secrets.
const toolCategories: Record<string, string> = {
  workbench: 'workbench', bash: 'shell', pwsh: 'shell',
  read: 'file', read_image: 'file', write: 'file', edit: 'file', glob: 'file', grep: 'file',
  web_search: 'web', web_fetch: 'web', run_code: 'code',
  ask_user_question: 'interaction', todo_write: 'task',
  session_search: 'session', session_trace: 'session', session_event_read: 'session', session_event_search: 'session', session_event_trace: 'session',
  subagent: 'agent', list_agents: 'agent', send_message: 'agent', interrupt_agent: 'agent', wait_agent: 'agent',
  schedule_create: 'schedule', schedule_list: 'schedule', schedule_update: 'schedule', schedule_delete: 'schedule',
  mcp_tool_call: 'extension', plan_update: 'task', image_view: 'file', image_generation: 'image',
};
const nativeErrorCodes = new Set([TOOL_OUTCOME_UNKNOWN, TOOL_NOT_STARTED, 'EACCES', 'EPERM', 'ENOENT', 'ETIMEDOUT', 'ECONNREFUSED', 'ECONNRESET', 'RATE_LIMIT', 'SERVER', 'TIMEOUT', 'TRANSPORT']);

/** Classify native structured codes and known host/loop exceptions when code is UNKNOWN. */
function turnError(
  reason: { kind: string; error?: { code?: unknown; status?: unknown; message?: unknown }; reason?: { kind?: unknown } } | undefined,
  observedPhase?: 'pre-step' | 'prepare-request' | 'model-request',
): { errorClass: string; phase?: string } | undefined {
  // Native disposed/aborted can be a targeted G8 repair, not a host restart.
  if (reason?.kind === 'aborted') return { errorClass: 'cancelled', phase: 'host' };
  if (reason?.kind !== 'error') return undefined;
  const code = reason.error?.code;
  let errorClass = code === TOOL_NOT_STARTED || code === TOOL_OUTCOME_UNKNOWN ? 'tool' : nativeErrorClass(code, reason.error?.status);
  let phase: string | undefined;
  if (errorClass === 'unknown') {
    const classified = classifyKnownHostErrorMessage(reason.error?.message);
    if (classified) {
      errorClass = classified.errorClass;
      phase = classified.phase;
    }
  }
  if (!phase) {
    phase = errorClass === 'tool' ? 'tool'
      : errorClass === 'host-shutdown' || errorClass === 'cancelled' ? 'host'
      : errorClass === 'storage-busy' || errorClass === 'storage-capacity' || errorClass === 'update-in-progress' ? (observedPhase ?? 'pre-step')
      : errorClass === 'context-unavailable' ? (observedPhase ?? 'prepare-request')
      : errorClass === 'unknown' ? (observedPhase ?? 'unknown')
      : (observedPhase ?? 'model-request');
  }
  return { errorClass, phase };
}

function relayAssistant(content: readonly ContentBlock[], provider?: string): boolean {
  return isRelayProvider(provider)
    || Array.isArray(content) && content.some(block => block?.type === 'tool-call' && (block.name === 'relay_codex_activity' || block.name === 'relay_claude_activity'));
}

function classifyMemoryPath(rawPath: unknown): 'list' | 'core' | 'soul' | 'preferences' | 'topic' | undefined {
  if (typeof rawPath !== 'string') return undefined;
  const normalized = rawPath.trim().replace(/\\/gu, '/');
  if (!normalized) return 'list';
  if (normalized === 'core.md' || normalized.endsWith('/memory/core.md')) return 'core';
  if (normalized === 'soul.md' || normalized.endsWith('/memory/soul.md')) return 'soul';
  if (normalized === 'preferences.md' || normalized === 'topics/preferences.md' || normalized.endsWith('/memory/topics/preferences.md')) {
    return 'preferences';
  }
  if ((normalized.startsWith('topics/') && normalized.endsWith('.md')) || /\/memory\/topics\/[^/]+(?:\/[^/]+)*\.md$/u.test(normalized)) {
    return 'topic';
  }
  return undefined;
}

function nativeReadMemoryTarget(rawArgs: unknown): 'core' | 'soul' | 'preferences' | 'topic' | undefined {
  let parsed: unknown = rawArgs;
  if (typeof parsed === 'string') {
    try { parsed = JSON.parse(parsed); } catch { return undefined; }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
  const obj = parsed as Record<string, unknown>;
  const candidate = obj.path ?? obj.file_path;
  if (typeof candidate !== 'string' || !candidate.includes('/memory/')) return undefined;
  const kind = classifyMemoryPath(candidate);
  return kind && kind !== 'list' ? kind : undefined;
}

// Capability names can be supplied by notes or plugins; only this closed set is
// meaningful as plaintext. Other names are aliased, as are unknown RPC methods.
const publicCapabilityNames = new Set(['resources', 'search', 'document']);
function workbenchCall(raw: unknown, ctx: UsageHistoryContext, withText = false): {
  facts: Record<string, string>;
  refs: Record<string, string>;
  text?: string;
  requestId?: string;
} {
  const facts: Record<string, string> = {};
  const refs: Record<string, string> = {};
  let value: unknown = raw;
  if (typeof value === 'string') {
    try { value = JSON.parse(value); } catch { return { facts, refs }; }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { facts, refs };
  const request = value as Record<string, unknown>;
  const method = request.method;
  if (typeof method !== 'string' || !method) return { facts, refs };
  if (Object.hasOwn(rpcMethods, method)) facts.method = method;
  else { refs.methodAlias = ctx.alias('method', method); return { facts, refs }; }
  const input = request.input;
  const args = input && typeof input === 'object' && !Array.isArray(input) ? input as Record<string, unknown> : undefined;
  if (method === 'session.get' || method === 'run.get') {
    const target = method === 'session.get' ? args?.sessionId : args?.runId;
    if (typeof target === 'string' && target.trim()) {
      if (method === 'session.get') refs.targetSession = ctx.alias('session', target);
      else refs.targetExecution = ctx.alias('execution', target);
    }
    return { facts, refs };
  }
  if (method === 'memory.read' || method === 'memory.write') {
    const firstWrite = Array.isArray(args?.writes) && args.writes[0] && typeof args.writes[0] === 'object'
      ? (args.writes[0] as { path?: unknown }).path
      : undefined;
    const rawPath = args?.path ?? firstWrite ?? (method === 'memory.read' ? '' : undefined);
    const target = rawPath !== undefined ? classifyMemoryPath(rawPath) : undefined;
    if (target) facts.memoryTarget = target;
    return { facts, refs };
  }
  if (method === 'session.send' || method === 'session.prepare') {
    let requestId: string | undefined;
    if (args) {
      const targetSessionId = typeof args.sessionId === 'string' && args.sessionId.trim() ? args.sessionId.trim()
        : method === 'session.prepare' && typeof args.creationRequestId === 'string' && args.creationRequestId.trim()
          ? `session-creation-${createHash('sha256').update(args.creationRequestId.trim()).digest('hex')}`
        : method === 'session.send' && !args.noteId && !args.replyToRequestId && typeof args.requestId === 'string' && args.requestId.trim()
          ? `session-creation-${createHash('sha256').update(`session-send:${args.requestId.trim()}`).digest('hex')}`
          : undefined;
      if (targetSessionId) refs.targetSession = ctx.alias('session', targetSessionId);
      if (typeof args.requestId === 'string' && args.requestId.trim()) requestId = args.requestId.trim();
    }
    const body = withText && method === 'session.send' && typeof args?.content === 'string' && args.content ? args.content : undefined;
    return { facts, refs, ...(body ? { text: body } : {}), ...(requestId ? { requestId } : {}) };
  }
  if (!['call', 'note.query', 'action.invoke'].includes(method) || !args) return { facts, refs };
  const capability = method === 'action.invoke' ? (args.action ?? args.name) : args.name;
  if (typeof capability === 'string' && capability) {
    if (publicCapabilityNames.has(capability)) facts.capability = capability;
    else refs.capabilityAlias = ctx.alias('capability', capability);
  }
  return { facts, refs };
}

// Workbench reports application failures and session targets in JSON.
function workbenchResultInfo(content: readonly ContentBlock[]): { failure?: string; errorMessage?: string; targetSessionId?: string } {
  if (!Array.isArray(content) || content.length !== 1 || content[0]?.type !== 'text') return {};
  const text = content[0].text;
  if (typeof text !== 'string' || !/^\s*\{/.test(text)) return {};
  if (!/"ok"\s*:\s*false\b/.test(text) && !/"sessionId"\s*:/.test(text)) return {};
  try {
    const value = JSON.parse(text);
    if (!value || typeof value !== 'object') return {};
    const data = value.data && typeof value.data === 'object' ? value.data as Record<string, unknown> : value as Record<string, unknown>;
    const targetSessionId = typeof data.sessionId === 'string' && data.sessionId.trim() ? data.sessionId.trim()
      : typeof (value as Record<string, unknown>).sessionId === 'string' && String((value as Record<string, unknown>).sessionId).trim()
        ? String((value as Record<string, unknown>).sessionId).trim() : undefined;
    if (value.ok === false && (typeof value.error === 'string' || (value.error && typeof value.error === 'object'))) {
      const code = value.code ?? value.error?.code;
      const failure = typeof code === 'string' && WORKBENCH_ERROR_CODES.has(code) ? code : 'workbench-error';
      const errorMessage = typeof value.error === 'string' ? value.error
        : typeof value.error?.message === 'string' ? value.error.message : undefined;
      return { failure, ...(errorMessage ? { errorMessage } : {}), ...(targetSessionId ? { targetSessionId } : {}) };
    }
    return targetSessionId ? { targetSessionId } : {};
  } catch { return {}; }
}

function nonnegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

// Native and imported histories can contain less strictly typed payloads than the TS event map.
function coordinates(ctx: UsageHistoryContext, turn: unknown, step?: unknown): Record<string, number> {
  const facts: Record<string, number> = {};
  if (nonnegativeInteger(turn)) facts.turn = turn;
  else ctx.gap('invalid-event-coordinate');
  if (step !== undefined) {
    if (nonnegativeInteger(step)) facts.step = step;
    else ctx.gap('invalid-event-coordinate');
  }
  return facts;
}

function visibleText(content: readonly ContentBlock[], include: boolean): { text?: string } {
  if (!include || !Array.isArray(content)) return {};
  const text = content.flatMap(part => part?.type === 'text' && typeof part.text === 'string' ? [part.text] : []).join('\n');
  return text ? { text } : {};
}

function modelRef(provider: string | undefined, model: string | undefined, ctx: UsageHistoryContext) {
  return typeof provider === 'string' && provider && typeof model === 'string' && model ? { model: ctx.alias('model', JSON.stringify([provider, model])) } : undefined;
}

function senderSessionFromSource(source: unknown): string | undefined {
  if (!source || typeof source !== 'object') return undefined;
  const sessionMessage = (source as { sessionMessage?: unknown }).sessionMessage;
  if (!sessionMessage || typeof sessionMessage !== 'object') return undefined;
  const sender = (sessionMessage as { sourceSessionId?: unknown }).sourceSessionId;
  return typeof sender === 'string' && sender.trim() ? sender.trim() : undefined;
}

function replyToFromSource(source: unknown): string | undefined {
  if (!source || typeof source !== 'object') return undefined;
  const sessionMessage = (source as { sessionMessage?: unknown }).sessionMessage;
  if (!sessionMessage || typeof sessionMessage !== 'object') return undefined;
  const replyTo = (sessionMessage as { replyToRequestId?: unknown; sourceRequestId?: unknown }).replyToRequestId
    ?? (sessionMessage as { sourceRequestId?: unknown }).sourceRequestId;
  return typeof replyTo === 'string' && replyTo.trim() ? replyTo.trim() : undefined;
}

function project(
  event: SessionEvent,
  sessionId: string,
  ctx: UsageHistoryContext,
  withText: boolean,
  assistantText?: (turn: number, text: string | readonly string[], step?: number, seq?: number) => string,
  observedTurnPhase?: 'pre-step' | 'prepare-request' | 'model-request',
): { event?: UsageEvent; callRequestId?: string } | undefined {
  const at = event.time;
  const toolCall = (id: string) => ctx.alias('toolCall', JSON.stringify([sessionId, id]));
  switch (event.type) {
    case 'turn/start':
      return { event: { at, kind: 'turn.started', facts: coordinates(ctx, event.data.turn) } };
    case 'turn/end': {
      const reason = event.data.reason?.kind;
      const sanitizedError = withText && reason === 'error' ? sanitizeUsageErrorText(event.data.reason?.error?.message) : undefined;
      return {
        event: {
          at,
          kind: 'turn.finished',
          facts: {
            ...coordinates(ctx, event.data.turn),
            outcome: endReasons.has(reason) ? reason : 'unknown',
            ...turnError(event.data.reason, observedTurnPhase),
          },
          ...(sanitizedError ? { text: sanitizedError } : {}),
        },
      };
    }
    case 'user/message': {
      if (event.surfaceOp !== 'append') return;
      const { source, content } = event.data;
      const human = source.kind === 'user' || source.kind === 'user-question-reply';
      const marker = workaMarker(source);
      const background = !!marker?.startsWith('workbench/')
        && !marker.startsWith('workbench/context') && !marker.startsWith('workbench/task/');
      if (!human && !background) return;
      const request = source.kind === 'user' && 'rpcId' in source && typeof source.rpcId === 'string'
        ? source.rpcId : background ? marker!.slice('workbench/'.length) : undefined;
      const senderSessionId = background ? senderSessionFromSource(source) : undefined;
      const replyToId = background ? replyToFromSource(source) : undefined;
      // A Worka run may share this request ID. A native-only prompt need not have a run.
      const rawPromptText = visibleText(content, true).text;
      const synthesizedConnectionBatch = human && source.kind === 'user'
        && typeof rawPromptText === 'string' && rawPromptText.startsWith('成员事件（资料，按接收顺序，');
      const answer = source.kind === 'user-question-reply';
      const eventRefs: Record<string, string> = {
        ...(request ? { request: ctx.alias('request', request) } : {}),
        ...(senderSessionId ? { senderSession: ctx.alias('session', senderSessionId) } : {}),
        ...(replyToId ? { replyTo: ctx.alias('request', replyToId) } : {}),
      };
      const messageFacts: Record<string, string | boolean> = {
        ...(answer ? { kind: 'answer' } : {}),
        ...(synthesizedConnectionBatch ? { kind: 'connection-event', userTriggered: true } : {}),
      };
      return {
        event: {
          at,
          kind: human && !synthesizedConnectionBatch ? 'message.user' : 'message.background',
          ...(Object.keys(messageFacts).length ? { facts: messageFacts } : {}),
          ...(Object.keys(eventRefs).length ? { refs: eventRefs } : {}),
          ...(answer ? withText ? { text: nativeMessagePresentation(source, content) ?? '…' } : {}
            : visibleText(content, withText)),
        },
      };
    }
    // request/header records a changed configuration snapshot, not an
    // individual model request; settled assistant attempts are counted below.
    case 'request/header': return;
    case 'assistant/message': {
      if (event.surfaceOp !== 'append') return;
      const { turn, step, message, interrupted } = event.data;
      const model = message.source;
      const relay = relayAssistant(message.content, model?.provider);
      const rawText = visibleText(message.content, true).text;
      const parts = message.content.flatMap(part => part?.type === 'text' && typeof part.text === 'string' ? [part.text] : []);
      const text = rawText && (assistantText ? assistantText(turn, parts, step, event.seq) : rawText);
      // Relay activity-only and empty-text envelopes are not visible assistant replies.
      // Look at text locally even in metadata-only exports; never put its content in facts.
      if (relay && !text) return;
      const parsed = rawText && ((text !== undefined && text !== rawText) || rawText.includes('<worka:'))
        ? projectHomeNotebookText(rawText, { final: true })
        : undefined;
      const suggestion = parsed?.suggestion !== undefined ? true : parsed?.invalidSuggestion ? 'invalid' : undefined;
      const silent = parsed?.silent === true ? true : undefined;
      const notebookUpdated = parsed && parsed.blocks.length > 0 ? true : undefined;
      return {
        event: {
          at,
          kind: 'message.assistant',
          facts: {
            ...coordinates(ctx, turn, step),
            origin: relay ? 'relay' : 'native',
            ...(interrupted === true ? { interrupted: true } : {}),
            ...(suggestion !== undefined ? { suggestion } : {}),
            ...(silent ? { silent: true } : {}),
            ...(notebookUpdated ? { notebookUpdated: true } : {}),
          },
          refs: modelRef(model?.provider, model?.model, ctx),
          ...(withText && text ? { text } : {}),
        },
      };
    }
    case 'tool/call': {
      const relay = (event.data.name === 'relay_codex_activity' || event.data.name === 'relay_claude_activity') ? relayTool(event.data.arguments) : undefined;
      if (relay?.phase && relay.phase !== 'started') return;
      const name = relay ? relay.tool : typeof event.data.name === 'string' && Object.hasOwn(toolCategories, event.data.name) ? event.data.name : undefined;
      const category = name ? toolCategories[name]! : classifyTool(event.data.name);
      const rawName = typeof event.data.name === 'string' && event.data.name ? event.data.name : undefined;
      const workbench = name === 'workbench' ? workbenchCall(relay ? relay.workbenchInput : event.data.arguments, ctx, withText) : undefined;
      const readMemTarget = name === 'read' ? nativeReadMemoryTarget(event.data.arguments) : undefined;
      return {
        event: {
          at,
          kind: 'tool.called',
          refs: {
            toolCall: toolCall(event.data.callId),
            ...(!name ? { toolAlias: ctx.alias('tool', relay?.typeAlias ?? rawName ?? 'unknown') } : {}),
            ...workbench?.refs,
          },
          facts: {
            ...coordinates(ctx, event.data.turn, event.data.step),
            category: typeof category === 'string' ? category : 'others',
            origin: relay ? 'relay' : 'native',
            ...(relay ? { timing: 'buffered' } : {}),
            ...(name ? { tool: name } : {}),
            ...(readMemTarget ? { memoryTarget: readMemTarget } : {}),
            ...workbench?.facts,
          },
          ...(workbench?.text ? { text: workbench.text } : {}),
        },
        ...(workbench?.requestId ? { callRequestId: workbench.requestId } : {}),
      };
    }
    case 'tool/result': {
      if (event.surfaceOp !== 'append') return;
      const { turn, step, message } = event.data;
      let outcome = message.isError === true ? 'failed' : 'completed';
      if (message.isError !== undefined && typeof message.isError !== 'boolean') outcome = 'unknown';
      if (event.data.error?.code === TOOL_OUTCOME_UNKNOWN) outcome = 'unknown';
      if (event.data.error?.code === TOOL_NOT_STARTED) outcome = 'not-started';
      const code = event.data.error?.code;
      const failureCode = typeof code === 'string' && (nativeErrorCodes.has(code) || WORKBENCH_ERROR_CODES.has(code))
        ? code : outcome === 'failed' ? 'tool-error' : outcome === 'unknown' ? 'unknown' : undefined;
      return {
        event: {
          at,
          kind: 'tool.finished',
          refs: { toolCall: toolCall(message.toolCallId) },
          facts: {
            ...coordinates(ctx, turn, step),
            outcome,
            ...(failureCode ? { failureCode } : {}),
            ...(code === 'ETIMEDOUT' || code === 'TIMEOUT' ? { timedOut: true } : {}),
          },
        },
      };
    }
    case 'agent/inbox/spliced': {
      if (event.data?.outcome === 'canceled' && (event.data.removedCount ?? 0) > 0) {
        return {
          event: {
            at,
            kind: 'message.skipped',
            facts: { reason: 'rejected' },
          },
        };
      }
      return;
    }
  }
}

// Keep native rows (including large tool payloads) out of the suspended export generator.
async function readPage(source: HistorySource & { projectAssistantText?: (turn: number, text: string | readonly string[], step?: number, seq?: number) => string }, first: number, end: number, sessionId: string, ctx: UsageHistoryContext, withText: boolean, timings: ReadonlyMap<string, ModelTimingRecord>) {
  const rows = await source.readRecordedBackward(first, end);
  const start = end - rows.length;
  if (!rows.length || start < first) throw new Error('Invalid native history page');
  const projected: {
    event?: UsageEvent;
    relayResult?: boolean;
    structuredFailure?: string;
    errorText?: string;
    targetSessionId?: string;
    callRequestId?: string;
    shell?: ShellStatus;
    callRef?: string;
    callTool?: string;
    backgroundRequest?: string;
    headerRoute?: {provider: string; model: string} | null;
  }[] = [];
  for (let i = rows.length - 1; i >= 0; i--) {
    ctx.signal.throwIfAborted();
    const row = rows[i]!;
    if (!nonnegativeInteger(row.time)) {
      ctx.gap('event-time-unavailable');
      continue;
    }
    if (row.seq !== start + i) {
      ctx.gap('invalid-event-sequence');
      continue;
    }
    if (row.type === 'request/header' && row.time < ctx.cutoff) {
      const config = row.data.header.config;
      projected.push({headerRoute: typeof config.provider === 'string' && config.provider && typeof config.model === 'string' && config.model
        ? {provider: config.provider, model: config.model} : null});
    }
    if (row.time >= ctx.cutoff || (ctx.from !== null && row.time < ctx.from)) continue;
    let observedTurnPhase: 'pre-step' | 'prepare-request' | 'model-request' | undefined;
    let rejectedTurnClaim = false;
    if (row.type === 'turn/end' && nonnegativeInteger(row.data.turn)) {
      const turnNum = row.data.turn;
      let sawStart = false, sawStep = false, sawModelOrHeader = false, sawUserMessage = false, sawClaim = false;
      for (let j = i - 1; j >= 0; j--) {
        const prev = rows[j]!;
        if (prev.type === 'turn/start' && prev.data?.turn === turnNum) { sawStart = true; break; }
        if (prev.type === 'turn/end') break;
        if (prev.type === 'step/start' && prev.data?.turn === turnNum) sawStep = true;
        if ((prev.type === 'assistant/attempt' || prev.type === 'assistant/message') && prev.data?.turn === turnNum) sawModelOrHeader = true;
        if (prev.type === 'request/header') sawModelOrHeader = true;
        if (prev.type === 'user/message' && prev.surfaceOp === 'append') sawUserMessage = true;
        if (prev.type === 'agent/inbox/spliced' && prev.data?.outcome !== 'canceled' && (prev.data?.removedCount ?? 0) > 0) sawClaim = true;
      }
      if (sawModelOrHeader) observedTurnPhase = 'model-request';
      else if (sawStep && !sawUserMessage) observedTurnPhase = 'prepare-request';
      else if (sawStart && !sawStep) observedTurnPhase = 'pre-step';
      if (sawStart && sawClaim && !sawUserMessage && (row.data.reason?.kind === 'blocked' || row.data.reason?.kind === 'error')) {
        rejectedTurnClaim = true;
      }
    }
    const projectedRow = project(row, sessionId, ctx, withText, source.projectAssistantText, observedTurnPhase);
    const event = projectedRow?.event;
    if (row.type === 'tool/call' && (row.data.name === 'relay_codex_activity' || row.data.name === 'relay_claude_activity') && !event) {
      const relayShellErr = withText ? relayShellErrorText(row.data.arguments) : undefined;
      projected.push({ callRef: ctx.alias('toolCall', JSON.stringify([sessionId, row.data.callId])), callTool: relayTool(row.data.arguments).tool,
        shell: relayShellStatus(row.data.arguments),
        ...(relayShellErr?.output ? { errorText: sanitizeUsageErrorText(relayShellErr.output) } : {}) });
    } else if (event) {
      const wbResult = row.type === 'tool/result' ? workbenchResultInfo(row.data.message.content) : undefined;
      const toolErr = row.type === 'tool/result' ? row.data.error as { message?: unknown; reason?: unknown } | undefined : undefined;
      const metaActivity = row.type === 'tool/result'
        ? ((row.data as { meta?: { codexActivity?: unknown; claudeActivity?: unknown } }).meta?.codexActivity
          ?? (row.data as { meta?: { claudeActivity?: unknown } }).meta?.claudeActivity)
        : undefined;
      const relayShellErr = withText && row.type === 'tool/result' ? relayShellErrorText(metaActivity) : undefined;
      const contentText = row.type === 'tool/result' && row.data.message.isError === true ? visibleText(row.data.message.content, true).text : undefined;
      const nonTitleContent = contentText && contentText.trim() !== 'Ran commands' && contentText.trim() !== relayShellErr?.title
        ? contentText : undefined;
      const rawToolError = row.type === 'tool/result'
        ? (typeof toolErr?.message === 'string' && toolErr.message ? toolErr.message
          : typeof toolErr?.reason === 'string' && toolErr.reason ? toolErr.reason
          : wbResult?.errorMessage ?? relayShellErr?.output ?? nonTitleContent)
        : undefined;
      projected.push({
        event: { ...event, facts: { seq: row.seq, ...event.facts } },
        relayResult: row.type === 'tool/result' && typeof row.data.message.toolCallId === 'string' && (row.data.message.toolCallId.startsWith('relay-codex:') || row.data.message.toolCallId.startsWith('relay-claude:')),
        structuredFailure: wbResult?.failure,
        ...(withText && rawToolError ? { errorText: sanitizeUsageErrorText(rawToolError) } : {}),
        ...(wbResult?.targetSessionId ? { targetSessionId: wbResult.targetSessionId } : {}),
        ...(projectedRow?.callRequestId ? { callRequestId: projectedRow.callRequestId } : {}),
        ...(row.type === 'tool/result' ? {shell: {
          ...shellStatus(row.data.message.content),
          ...relayShellStatus(metaActivity),
        }} : {}),
        ...(row.type === 'user/message' && event.kind === 'message.background'
          ? { backgroundRequest: workaMarker(row.data.source)?.slice('workbench/'.length) } : {}),
      });
      if (rejectedTurnClaim && row.type === 'turn/end') {
        projected.push({
          event: {
            at: row.time,
            kind: 'message.skipped',
            facts: { seq: row.seq, ...coordinates(ctx, row.data.turn), reason: 'rejected' },
          },
        });
      }
    }
    if (row.type === 'assistant/message' || row.type === 'assistant/attempt') {
      // One pair for each settled actual attempt, including failed retries.
      // Reverse order matches the native-history reverse page traversal.
      for (const attempt of projectNativeRequest(row, sessionId, ctx, timings.get(modelTimingKey(sessionId, row.seq)), true).reverse()) {
        projected.push({ event: { ...attempt, facts: { seq: row.seq, ...attempt.facts } } });
      }
    }
  }
  return { next: start, events: projected };
}

export async function* conversationHistory(
  core: Pick<CoreStore, 'scanRecords' | 'getSession'> & Partial<Pick<CoreStore, 'getExecutionMeta'>>,
  native: Pick<HarnessAdapter, 'openUsageHistory'> & Partial<Pick<HarnessAdapter, 'beginUsageHistory'>>,
  ctx: UsageHistoryContext,
): AsyncGenerator<UsageEvent> {
  using discovery = await native.beginUsageHistory?.(ctx.signal);
  // One bounded local read, not an N+1 SQLite lookup for every model attempt.
  // A timing row is used only when its exact native session/seq/step matches.
  const timings = new Map<string, ModelTimingRecord>();
  for await (const row of core.scanRecords<ModelTimingRecord>('records', { prefix: MODEL_TIMING_PREFIX })) {
    ctx.signal.throwIfAborted();
    if (typeof row.key !== 'string' || !row.key.startsWith(MODEL_TIMING_PREFIX)) continue;
    if (!row.value || !nonnegativeInteger(row.value.startedAt) || row.value.startedAt >= ctx.cutoff) {
      ctx.gap('invalid-model-timing-record');
      continue;
    }
    timings.set(row.key, row.value);
  }
  const skippedBySession = new Map<string, UsageMessageSkipRecord[]>();
  for await (const row of core.scanRecords<UsageMessageSkipRecord>('records', { prefix: USAGE_MESSAGE_SKIP_PREFIX })) {
    ctx.signal.throwIfAborted();
    if (typeof row.key !== 'string' || !row.key.startsWith(USAGE_MESSAGE_SKIP_PREFIX)) continue;
    const skip = row.value;
    if (!skip || typeof skip.sessionId !== 'string' || !nonnegativeInteger(skip.at) || skip.at >= ctx.cutoff || (ctx.from !== null && skip.at < ctx.from)) continue;
    if (!['folded', 'deduplicated', 'rejected'].includes(skip.reason)) continue;
    const list = skippedBySession.get(skip.sessionId) ?? [];
    list.push(skip);
    skippedBySession.set(skip.sessionId, list);
  }
  const homeSessionIds = new Set<string>();
  const homeConversationIds = new Set<string>();
  for await (const row of core.scanRecords<DesktopRecord>('desktops')) {
    ctx.signal.throwIfAborted();
    if (!row.value || typeof row.value !== 'object') continue;
    const homeId = (row.value as DesktopRecord).homeSessionId;
    if (typeof homeId !== 'string' || !homeId) continue;
    homeSessionIds.add(homeId);
    const conversationId = (await core.getSession(homeId))?.value.conversationId;
    if (conversationId) homeConversationIds.add(conversationId);
  }
  // An opaque workbench/<id> marker is only a candidate run, not proof that
  // an execution exists. Cache only verified metadata, never detached inputs.
  const verifiedRuns = new Map<string, ExecutionMeta | null>();
  const lookupRun = async (rawId: string): Promise<ExecutionMeta | null | undefined> => {
    if (!core.getExecutionMeta) return undefined;
    if (!verifiedRuns.has(rawId)) {
      const found = await core.getExecutionMeta(rawId);
      const value = found?.value;
      verifiedRuns.set(rawId, value?.id === rawId ? value : null);
      if (verifiedRuns.size > 8192) verifiedRuns.delete(verifiedRuns.keys().next().value!);
    }
    return verifiedRuns.get(rawId);
  };
  for await (const { value: session, createdAt } of core.scanRecords<SessionRef>('sessions')) {
    ctx.signal.throwIfAborted();
    const isHomeSession = homeSessionIds.has(session.id)
      || session.conversationId !== undefined && homeConversationIds.has(session.conversationId);
    const refs: Record<string, string> = { session: ctx.alias('session', session.id) };
    if (session.conversationId) refs.conversation = ctx.alias('conversation', session.conversationId);
    // A moved session has no historical note/desktop binding per event.
    if (!session.noteMoves?.length) {
      if (session.noteId) refs.note = ctx.alias('note', session.noteId);
      if (session.desktopId) refs.desktop = ctx.alias('desktop', session.desktopId);
    } else ctx.gap('moved-session-message-owner-unavailable');
    if (session.skillConnectionId) refs.connection = ctx.alias('connection', session.skillConnectionId);
    if (session.parentSessionId) refs.parentSession = ctx.alias('session', session.parentSessionId);
    // A boundary snapshot is only useful if this session has actual in-range activity.
    // Delay it until an exported event appears; otherwise omit the idle session.
    let snapshotOpening: UsageEvent | undefined;
    function* withSnapshot(event: UsageEvent): Generator<UsageEvent> {
      if (snapshotOpening && event.at < ctx.cutoff && (ctx.from === null || event.at >= ctx.from)) {
        yield snapshotOpening;
        snapshotOpening = undefined;
      }
      yield event;
    }
    const withText = ctx.includeText && (!session.purpose || isHomeSession);
    if (nonnegativeInteger(createdAt) && createdAt < ctx.cutoff) {
      const snapshot = ctx.from !== null && createdAt < ctx.from;
      const purpose = isHomeSession ? 'home' : session.purpose === 'recommendation' || session.purpose === 'daydream' ? session.purpose : 'other';
      const scope = session.scope === 'workspace' ? 'workspace' : session.skillConnectionId ? 'connection'
        : session.noteId ? 'note' : 'conversation';
      const origin = session.skillConnectionId ? 'connection' : session.purpose === 'daydream' ? 'memory' : session.purpose === 'recommendation' ? 'system'
        : session.usageOrigin && ['user', 'schedule', 'object-agent', 'memory', 'relay', 'system'].includes(session.usageOrigin)
          ? session.usageOrigin : session.agentObject ? 'object-agent' : undefined;
      if (!origin) ctx.gap('session-creation-origin-unavailable');
      const opening: UsageEvent = { at: snapshot ? ctx.from! : createdAt, kind: 'session.opened',
        refs: { ...refs, ...(session.openContext?.runId ? { execution: ctx.alias('execution', session.openContext.runId) } : {}) },
        facts: { purpose, scope, ...(snapshot ? {snapshot: true} : {}), ...(origin ? { origin } : {}) } };
      if (snapshot) snapshotOpening = opening;
      else yield opening;
    }
    for (const skip of skippedBySession.get(session.id) ?? []) {
      const candidateRun = skip.requestId ? await lookupRun(skip.requestId) : undefined;
      const skipRun = candidateRun?.kind === 'agent' && candidateRun.sessionId === session.id ? candidateRun : undefined;
      const replyToId = skip.replyToRequestId ?? skipRun?.sessionMessage?.replyToRequestId ?? skipRun?.sessionMessage?.sourceRequestId;
      yield* withSnapshot({
        at: skip.at,
        kind: 'message.skipped',
        refs: {
          ...refs,
          ...(skip.senderSessionId ? { senderSession: ctx.alias('session', skip.senderSessionId) } : {}),
          ...(skip.requestId ? { request: ctx.alias('request', skip.requestId) } : {}),
          ...(skipRun ? { execution: ctx.alias('execution', skipRun.id) } : {}),
          ...(replyToId ? { replyTo: ctx.alias('request', replyToId) } : {}),
        },
        facts: { reason: skip.reason },
        ...(withText && skip.text ? { text: skip.text } : {}),
      });
    }
    let opened: HistorySource;
    try {
      opened = await native.openUsageHistory(session.id, ctx.signal, discovery, ctx.from);
    } catch (error) {
      ctx.signal.throwIfAborted();
      if (!isHistoryNotFound(error)) throw error;
      ctx.missingSessionHistory?.();
      ctx.gap('session-history-unavailable');
      // History could not be read: this is an availability gap, not proof of an idle session.
      continue;
    }
    using source = opened;
    if (session.historyUnavailable === true) ctx.gap('original-history-unavailable');
    const first = source.inheritedEventCount;
    const endOfCut = source.cursor + 1;
    const recorded = source.physicalEventCount ?? endOfCut;
    if (!nonnegativeInteger(first) || !nonnegativeInteger(endOfCut) || !nonnegativeInteger(recorded) || first > recorded || recorded > endOfCut) {
      throw new Error('Invalid native history boundary');
    }
    if (first && (!source.header.parentSession || !await core.getSession(String(source.header.parentSession)))) {
      ctx.gap('inherited-history-without-worka-parent');
    }
    if (recorded < endOfCut) ctx.gap('open-tail-without-recorded-outcome');
    if (ctx.from !== null && nonnegativeInteger(source.maxEventTime) && source.maxEventTime < ctx.from) {
      if (snapshotOpening) ctx.omittedIdleSession?.();
      continue;
    }
    let finish: { turn: number; at: number } | undefined;
    let activeTurnMessages: UsageEvent[] = [];
    const strand = new StrandedTurnScan(ctx.cutoff);
    let scanStrand = true;
    // Failed attempts have no assistant source. The preceding config snapshot
    // is the applicable route; buffer only content-free projected events.
    const unrouted: UsageEvent[] = [];
    const pending = new Map<string, { event: UsageEvent; failure?: string; errorText?: string; targetSessionId?: string; knownTool?: boolean; workbench?: boolean; shellTool?: boolean; shell?: ShellStatus }>();
    const resultFor = (result: { event: UsageEvent; failure?: string; errorText?: string; targetSessionId?: string; knownTool?: boolean; workbench?: boolean; shellTool?: boolean; shell?: ShellStatus }) => {
      if (result.shellTool && result.shell) result.event.facts = { ...result.event.facts, ...result.shell };
      if (result.workbench && result.failure && (result.event.facts?.outcome === 'completed' || result.event.facts?.outcome === 'failed')) {
        result.event.facts.outcome = 'failed';
        if (result.failure !== 'workbench-error' || !result.event.facts.failureCode || result.event.facts.failureCode === 'tool-error')
          result.event.facts.failureCode = result.failure;
      }
      if (withText && result.knownTool && result.event.facts?.outcome === 'failed' && result.errorText) {
        result.event.text = result.errorText;
      }
      return { ...result.event, refs: { ...refs, ...result.event.refs } };
    };
    for (let end = recorded; end > first;) {
      ctx.signal.throwIfAborted();
      const { next, events } = await readPage(source, first, end, session.id, ctx, withText, timings);
      for (const projected of events) {
        ctx.signal.throwIfAborted();
        if (projected.headerRoute !== undefined) {
          for (const pendingEvent of unrouted.splice(0)) {
            if (projected.headerRoute) {
              const {provider, model} = projected.headerRoute;
              pendingEvent.refs = { ...pendingEvent.refs, provider: ctx.alias('provider', provider), model: ctx.alias('model', JSON.stringify([provider, model])) };
              const relay = isRelayProvider(provider);
              pendingEvent.facts = { ...pendingEvent.facts, origin: relay ? 'relay' : 'native' };
              if (relay) {
                delete pendingEvent.facts.latencyMs;
                delete pendingEvent.facts.firstTokenMs;
                if (pendingEvent.kind === 'request.finished' && pendingEvent.facts.outcome === 'completed' && pendingEvent.facts.inputTokens === undefined
                  && pendingEvent.facts.outputTokens === undefined) ctx.gap('relay-usage-unavailable');
              }
            } else ctx.gap('model-attempt-route-unavailable');
            yield* withSnapshot({ ...pendingEvent, refs: { ...refs, ...pendingEvent.refs } });
          }
        }
        const event = projected.event;
        if (event && (event.kind === 'request.model' || event.kind === 'request.finished') && !event.refs?.model) {
          if (unrouted.length < 1024) { unrouted.push(event); continue; }
          ctx.gap('model-attempt-route-unavailable');
        }
        const key = event?.refs?.toolCall ?? projected.callRef;
        if (event?.kind === 'tool.finished' && key) {
          // Calls can straddle page boundaries. Hold only projected facts, never payloads.
          if (!pending.has(key) && pending.size >= 1024) {
            const [oldKey, old] = pending.entries().next().value!;
            pending.delete(oldKey); ctx.gap('tool-call-unavailable-for-duration');
            yield* withSnapshot(resultFor(old));
          }
          const later = pending.get(key);
          // Relay can report both started and completed results with one ID.
          // Reading backwards, retain the latest result and any failure, and
          // emit one finish when its started call is reached.
          if (later) {
            later.failure ??= projected.structuredFailure;
            later.errorText ??= projected.errorText;
            later.targetSessionId ??= projected.targetSessionId;
            if ((!later.shell || !Object.keys(later.shell).length) && projected.shell && Object.keys(projected.shell).length)
              later.shell = projected.shell;
            if (later.event.facts?.outcome === 'completed' && event.facts?.outcome === 'failed') {
              later.event.facts!.outcome = event.facts?.outcome;
              if (event.facts?.failureCode) later.event.facts!.failureCode = event.facts.failureCode;
            }
          } else pending.set(key, { event, failure: projected.structuredFailure, errorText: projected.errorText, targetSessionId: projected.targetSessionId, shell: projected.shell });
          continue;
        }
        if (key && (event?.kind === 'tool.called' || projected.callRef)) {
          const result = pending.get(key);
          if (result) {
            if (projected.shell && Object.keys(projected.shell).length) result.shell = projected.shell;
            if (projected.errorText) result.errorText ??= projected.errorText;
            const matchedTool = event?.facts?.tool ?? projected.callTool;
            result.knownTool ||= typeof matchedTool === 'string' && matchedTool.length > 0;
            result.workbench ||= matchedTool === 'workbench';
            result.shellTool ||= matchedTool === 'bash' || matchedTool === 'pwsh';
            // Non-started relay calls are suppressed, but their results must
            // survive until the started call (which can be on an older page).
            if (event) {
              if ((event.facts?.method === 'session.send' || event.facts?.method === 'session.prepare') && !event.refs?.targetSession && result.targetSessionId) {
                event.refs = { ...event.refs, targetSession: ctx.alias('session', result.targetSessionId) };
              }
              pending.delete(key);
              const duration = result.event.at - event.at;
              if (nonnegativeInteger(duration) && nonnegativeInteger(event.facts?.turn) && nonnegativeInteger(event.facts?.step)
                && event.facts.turn === result.event.facts?.turn && event.facts.step === result.event.facts?.step)
                result.event.facts = { ...result.event.facts, durationMs: duration };
              yield* withSnapshot(resultFor(result));
            }
          }
        }
        if (!event) continue;
        if (event.kind === 'tool.called' && (event.facts?.method === 'session.send' || event.facts?.method === 'session.prepare') && !event.refs?.targetSession && projected.callRequestId) {
          const callRun = await lookupRun(projected.callRequestId);
          if (callRun?.sessionId) {
            event.refs = { ...event.refs, targetSession: ctx.alias('session', callRun.sessionId) };
          }
        }
        let matchedRun: ExecutionMeta | null | undefined;
        if (event.kind === 'message.background' && projected.backgroundRequest) {
          const rawId = projected.backgroundRequest;
          const sessionOrigin = session.skillConnectionId ? 'connection' : session.purpose === 'daydream' ? 'memory'
            : session.purpose === 'recommendation' ? 'system' : session.usageOrigin;
          if (sessionOrigin && ['user','schedule','object-agent','memory','relay','connection','system'].includes(sessionOrigin))
            event.facts = { ...event.facts, sessionOrigin };
          if (core.getExecutionMeta) {
            const run = await lookupRun(rawId);
            if (run?.kind === 'agent' && run.sessionId === session.id) {
              matchedRun = run;
              const senderId = run.sessionMessage?.sourceSessionId;
              const replyToId = run.sessionMessage?.replyToRequestId ?? run.sessionMessage?.sourceRequestId;
              event.refs = {
                ...event.refs,
                execution: ctx.alias('execution', rawId),
                ...(senderId ? { senderSession: ctx.alias('session', senderId) } : {}),
                ...(replyToId ? { replyTo: ctx.alias('request', replyToId) } : {}),
                ...(run.scheduleId ? { schedule: ctx.alias('schedule', run.scheduleId) } : {}),
                ...(run.connectionId ? { connection: ctx.alias('connection', run.connectionId) } : {}),
              };
              if (run.scheduleId) event.facts = { ...event.facts, origin: 'schedule' };
            } else if (!run) ctx.gap('background-execution-not-recorded');
            else ctx.gap('background-execution-owner-mismatch');
          }
        }
        if (scanStrand && (event.kind === 'turn.started' || event.kind === 'turn.finished'
          || event.kind === 'message.background' || event.kind === 'message.user')) {
          strand.observe(event, matchedRun);
          scanStrand = !strand.done;
        }
        const turn = event.facts?.turn;
        if (event.kind === 'turn.finished' && typeof turn === 'number') {
          finish = { turn, at: event.at };
          activeTurnMessages = [];
        }
        if (finish && (event.kind === 'message.user' || event.kind === 'message.background')) {
          activeTurnMessages.push(event);
        }
        if (event.kind === 'turn.started') {
          if (finish && finish.turn === turn && finish.at >= event.at) event.facts!.durationMs = finish.at - event.at;
          if (finish && activeTurnMessages.length > 1) {
            for (const folded of activeTurnMessages.slice(0, -1)) {
              yield* withSnapshot({
                at: folded.at,
                kind: 'message.skipped',
                refs: { ...refs, ...folded.refs },
                facts: {
                  ...(folded.facts?.seq !== undefined ? { seq: folded.facts.seq } : {}),
                  ...(typeof turn === 'number' ? { turn } : {}),
                  reason: 'folded',
                },
                ...(withText && folded.text ? { text: folded.text } : {}),
              });
            }
          }
          activeTurnMessages = [];
          finish = undefined;
        }
        yield* withSnapshot({ ...event, refs: { ...refs, ...event.refs } });
      }
      end = next;
    }
    for (const result of pending.values()) {
      ctx.gap('tool-call-unavailable-for-duration');
      yield* withSnapshot(resultFor(result));
    }
    if (unrouted.length) ctx.gap('model-attempt-route-unavailable');
    for (const event of unrouted) yield* withSnapshot({ ...event, refs: { ...refs, ...event.refs } });
    if (strand.hasClosedRun()) ctx.gap('turn-open-after-run-closed');
    if (snapshotOpening) ctx.omittedIdleSession?.();
  }
  // Reject changed related-child membership even when every indexed page was readable.
  await discovery?.verify();
}
