/** Native model-attempt facts from settled assistant records, never request/header configuration snapshots. */
import type { SessionEvent } from '@deepseek-ai/dsh-session';
import { lastAssistantStreamChunk, type AssistantStreamRecord } from '@deepseek-ai/dsh-llm';
import type { UsageEvent, UsageHistoryContext } from './usage-history-contract';
import type { ModelTimingRecord } from './usage-history-model-timing';
import { isRelayProvider } from './relay-context';

import { nativeErrorClass } from './failure-classification';

const safeCount = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;

type Attempt = Extract<SessionEvent, { type: 'assistant/message' | 'assistant/attempt' }>;
export function projectNativeRequest(event: Attempt, sessionId: string, ctx: UsageHistoryContext, timing?: ModelTimingRecord, deferRouteGap = false): UsageEvent[] {
  const { turn, step, stream } = event.data;
  const isMessage = event.type === 'assistant/message';
  const message = isMessage ? event.data.message : undefined;
  // Relay tool-only envelopes are transport activity, not actual model
  // requests, even when the adapter attached a compact activity stream.
  const content = message?.content;
  const syntheticRelay = isMessage && Array.isArray(content) && content.length > 0
    && content.every(part => part.type === 'tool-call'
      && (part.name === 'relay_codex_activity' || part.name === 'relay_claude_activity'));
  if (syntheticRelay || isMessage && (!Array.isArray(stream) || stream.length === 0) && !event.data.usage) return [];
  if (!safeCount(turn) || !safeCount(step)) { ctx.gap('model-attempt-coordinate-unavailable'); return []; }

  const ref = ctx.alias('request', JSON.stringify([sessionId, event.seq]));
  const refs: Record<string, string> = { request: ref };
  const provider = message?.source?.provider, model = message?.source?.model;
  const origin = typeof provider === 'string' && provider ? (isRelayProvider(provider) ? 'relay' : 'native') : undefined;
  const relay = origin === 'relay';
  if (typeof provider === 'string' && provider && typeof model === 'string' && model) {
    refs.model = ctx.alias('model', JSON.stringify([provider, model]));
    refs.provider = ctx.alias('provider', provider);
  } else if (!deferRouteGap) ctx.gap('model-attempt-route-unavailable');

  // DSH stores deltas as packed text/reasoning/tool-call runs, but usage and
  // finish are always single raw records. Use DSH's record-level reader,
  // never pretend a packed stream is an array of raw chunk envelopes.
  const compact: readonly AssistantStreamRecord[] = Array.isArray(stream) ? stream : [];
  const first = compact[0];
  const startTime = first
    ? first.type === 'chunk' ? first.time : first.time0
    : event.time;
  const reason = lastAssistantStreamChunk(compact, 'finish')?.reason;
  const outcome = event.type === 'assistant/message'
    ? event.data.interrupted === true || reason?.kind === 'aborted' ? 'aborted'
      : reason?.kind === 'error' ? 'failed' : 'completed'
    : reason?.kind === 'aborted' ? 'aborted' : 'failed';

  // The top-level usage is authoritative for a committed assistant message.
  const streamedUsage = lastAssistantStreamChunk(compact, 'usage')?.usage;
  const usage = isMessage ? event.data.usage ?? streamedUsage : streamedUsage;
  const facts: NonNullable<UsageEvent['facts']> = { turn, step, outcome, ...(origin ? { origin } : {}) };
  const provenTiming = timing && timing.sessionId === sessionId && timing.seq === event.seq
    && timing.turn === turn && timing.step === step && safeCount(timing.startedAt)
    && safeCount(timing.latencyMs) && safeCount(timing.retries)
    && (timing.firstTokenMs === undefined || safeCount(timing.firstTokenMs))
    && (timing.firstEventMs === undefined || safeCount(timing.firstEventMs) && timing.firstEventMs <= timing.latencyMs)
    && (timing.firstTextMs === undefined || safeCount(timing.firstTextMs) && timing.firstTextMs <= timing.latencyMs)
    && timing.startedAt <= event.time && timing.startedAt + timing.latencyMs >= timing.startedAt
    ? timing : undefined;
  if (timing && !provenTiming) ctx.gap('model-attempt-timing-mismatch');
  if (provenTiming) {
    facts.retries = provenTiming.retries;
    // These are host adapter-stream observations for both backends. A Relay
    // stream can cover many model/tool calls; never label it wire model latency.
    facts.streamLatencyMs = provenTiming.latencyMs;
    if (provenTiming.firstEventMs !== undefined) facts.streamFirstEventMs = provenTiming.firstEventMs;
    if (provenTiming.firstTextMs !== undefined) facts.streamFirstTextMs = provenTiming.firstTextMs;
    if (provenTiming.firstEventType && ['block-start', 'text-delta', 'reasoning-delta', 'tool-call-delta', 'block-end', 'usage', 'finish'].includes(provenTiming.firstEventType))
      facts.streamFirstEventType = provenTiming.firstEventType;
    facts.timingScope = 'native-assistant-stream';
    if (Array.isArray(provenTiming.requestIds)) {
      for (const [index, requestId] of [...new Set(provenTiming.requestIds.filter(id => typeof id === 'string' && id.length > 0))].entries())
        refs[`inputRequest${index}`] = ctx.alias('request', requestId);
    }
    if (!relay) {
      facts.latencyMs = provenTiming.latencyMs;
      if (provenTiming.firstTokenMs !== undefined) facts.firstTokenMs = provenTiming.firstTokenMs;
    }
  }
  if (safeCount(usage?.inputTokens)) facts.inputTokens = usage.inputTokens;
  if (safeCount(usage?.outputTokens)) facts.outputTokens = usage.outputTokens;
  if (safeCount(usage?.cacheReadTokens)) facts.cachedTokens = usage.cacheReadTokens;
  if (relay && outcome === 'completed' && !safeCount(usage?.inputTokens) && !safeCount(usage?.outputTokens)) ctx.gap('relay-usage-unavailable');
  if (outcome === 'failed') {
    const failure = reason?.kind === 'error' ? reason.failure : undefined;
    facts.errorClass = nativeErrorClass(failure?.code, failure?.status, failure?.message);
  }
  // First stream chunk is already provider activity, NOT the request dispatch:
  // neither full request latency nor time-to-first-token can be inferred from it.
  const observedStart = provenTiming?.startedAt ?? startTime;
  const at = safeCount(observedStart) && observedStart <= event.time && (ctx.from === null || observedStart >= ctx.from)
    ? observedStart : event.time;
  return [
    { at, ...(at !== event.time ? {recordedAt: event.time} : {}), kind: 'request.model', refs, facts: { turn, step, ...(origin ? { origin } : {}) } },
    { at: event.time, kind: 'request.finished', refs, facts },
  ];
}
