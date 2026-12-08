import { setTimeout as sleep } from 'node:timers/promises';
import type { Context } from '@deepseek-ai/cordis';
import type { LlmFailure } from '@deepseek-ai/dsh-llm';
import type { TurnEndReason } from '@deepseek-ai/dsh-session/types';
import { isRelayProvider } from './relay-context';
import type { ProviderHealth } from './provider-health';

type FailureClass = 'retryable' | 'terminal' | 'other';
const retryable = new Set(['TIMEOUT', 'ETIMEDOUT', 'TRANSPORT', 'ECONNRESET', 'ECONNREFUSED', 'STREAM_CLOSED', 'SERVER', 'RATE_LIMIT', 'MALFORMED_RESPONSE', 'EMPTY_RESPONSE']);
const terminal = new Set(['AUTH', 'UNAUTHORIZED', 'INVALID_API_KEY', 'MISSING_CREDENTIAL', 'INVALID_CREDENTIAL', 'INVALID_REQUEST', 'BAD_REQUEST', 'NO_ADAPTER', 'UNKNOWN_MODEL', 'UNSUPPORTED_OPTION', 'UNSUPPORTED_REASONING_EFFORT', 'INVALID_PREPARED_CALL', 'QUOTA', 'ACCOUNT_QUOTA']);

/** Route on HTTP status when present; use code only when no status exists. */
export function modelFailureClass(failure: Pick<LlmFailure, 'code' | 'status'>): FailureClass {
  const status = failure.status ?? Number(/^HTTP_(\d{3})$/.exec(failure.code)?.[1]);
  if (status === 408 || status === 429 || (status >= 500 && status <= 599)) return 'retryable';
  if (status >= 400 && status <= 499) return 'terminal';
  if (terminal.has(failure.code)) return 'terminal';
  if (retryable.has(failure.code)) return 'retryable';
  return 'other';
}

type Policy = { now: () => number; random: () => number; wait: (ms: number, signal: AbortSignal) => Promise<void>; maxElapsedMs: number; baseDelayMs: number };
const MAX_ELAPSED = 60_000, MAX_ATTEMPTS = 3;

export function nativeTurnFailure(reason: TurnEndReason): LlmFailure | undefined {
  return reason.kind === 'error' ? reason.error : undefined;
}

export function isNonOutputErrorAttemptStream(stream: unknown): boolean {
  if (!Array.isArray(stream) || !stream.length) return false;
  const emptyTextIndices = new Set<number>();
  for (let i = 0; i < stream.length - 1; i++) {
    const entry = stream[i];
    if (entry?.type === 'text-chunks' && Number.isInteger(entry.index) && Array.isArray(entry.texts) && entry.texts.every((t: unknown) => t === '')) {
      emptyTextIndices.add(entry.index);
    } else if (entry?.type === 'chunk') {
      const chunk = entry.chunk;
      if (chunk?.type === 'text-delta' && Number.isInteger(chunk.index) && chunk.text === '') emptyTextIndices.add(chunk.index);
      else if (chunk?.type === 'block-end' && Number.isInteger(chunk.index) && chunk.block?.type === 'text' && chunk.block.text === '') emptyTextIndices.add(chunk.index);
    }
  }
  return stream.every((entry, index) => {
    if (index === stream.length - 1) {
      return entry?.type === 'chunk' && entry.chunk?.type === 'finish' && entry.chunk.reason?.kind === 'error';
    }
    if (entry?.type === 'reasoning-chunks' || entry?.type === 'tool-call-chunks') return true;
    if (entry?.type === 'text-chunks') return Array.isArray(entry.texts) && entry.texts.every((t: unknown) => t === '');
    if (entry?.type !== 'chunk') return false;
    const chunk = entry.chunk;
    if (chunk?.type === 'usage' || chunk?.type === 'reasoning-delta' || chunk?.type === 'tool-call-delta') return true;
    if (chunk?.type === 'text-delta') return chunk.text === '';
    if (chunk?.type === 'block-start') {
      if (chunk.blockType === 'reasoning' || chunk.blockType === 'tool-call') return true;
      return chunk.blockType === 'text' && Number.isInteger(chunk.index) && emptyTextIndices.has(chunk.index);
    }
    if (chunk?.type === 'block-end') {
      if (chunk.block?.type === 'reasoning' || chunk.block?.type === 'tool-call') return true;
      return chunk.block?.type === 'text' && chunk.block.text === '';
    }
    return false;
  });
}

/** Only a failed stream with no delivered text output or tool activity may be replayed. */
export function retryableAttemptCount(events: readonly { type: string; data: any }[], turn: number, step: number): number {
  const rows = events.filter(event => event.data?.turn === turn && event.data?.step === step);
  const attempts = rows.filter(row => row.type === 'assistant/attempt');
  if (rows.some(row => row.type === 'assistant/message' || row.type.startsWith('tool/') || row.type.startsWith('relay-'))) return 0;
  return attempts.every(row => isNonOutputErrorAttemptStream(row.data.stream)) ? attempts.length : 0;
}

/** DSH and provider adapters own stream idle timeouts; this listener only decides step-level backoff retries. */
export function installModelRetry(ctx: Context, owns: (sessionId: string) => boolean, overrides: Partial<Policy> = {}, health?: ProviderHealth) {
  const streams = new Map<string, number>();
  const shutdown = new AbortController();
  const now = overrides.now ?? (() => Date.now()), random = overrides.random ?? Math.random;
  const maxElapsed = overrides.maxElapsedMs ?? MAX_ELAPSED, baseDelay = overrides.baseDelayMs ?? 1000;
  const wait = overrides.wait ?? ((ms: number, signal: AbortSignal) => sleep(ms, undefined, { signal }));
  const stream = ctx.on('agent/assistant-stream', ({ agent, frame }) => {
    if (!owns(agent.id)) return;
    const streamId = JSON.stringify([agent.id, frame.attemptId]);
    if (frame.type === 'start') {
      streams.set(streamId, now());
    } else if (frame.type === 'end') {
      const startedAt = streams.get(streamId); streams.delete(streamId);
      if (startedAt !== undefined && frame.outcome.kind === 'committed' && frame.outcome.eventType === 'assistant/message') {
        const seq = frame.outcome.seq;
        const committed = agent.session.snapshotEvents().find(event => event.seq === seq);
        if (committed?.type === 'assistant/message') {
          const provider = committed.data.message.source.provider;
          if (provider && health) void health.success(provider, startedAt).catch(error => ctx.logger.warn(`Provider health: ${String(error)}`));
        }
      }
    }
  });
  const dispose = ctx.on('agent/request-error', async ({ agent, turn, step, provider, failure, signal }, next) => {
    if (!owns(agent.id)) return next();
    const failedAt = now();
    const kind = modelFailureClass(failure);
    const selected = agent.session.snapshotEvents().findLast(event => event.type === 'agent-preset/selected');
    const preset = selected?.type === 'agent-preset/selected' ? selected.data.agentPreset : agent.session.header?.agentPreset;
    const standardNative = preset === 'standard' && !isRelayProvider(provider);
    if (health) {
      const route = agent.session.requestHeader()?.config;
      try {
        if (kind === 'retryable' && route?.provider === provider && route.model) {
          await health.failure(provider, route.model, route.reasoningEffort, standardNative, { sessionId: String(agent.id), turn });
        }
        else if (kind !== 'retryable') await health.terminal(provider);
      } catch (error) { ctx.logger.warn(`Provider health: ${String(error)}`); }
    }
    if (kind === 'terminal') return;
    if (kind !== 'retryable') return next();
    // Relay can perform external actions inside the provider stream. Its
    // activity feed cannot prove that no side effect or reply was delivered.
    // A nonstandard agent preset can also replace the native driver; only the
    // ordinary DSH composition has the tool-dispatch boundary used below.
    if (!standardNative) return;
    const failures = retryableAttemptCount(agent.session.snapshotEvents(), turn, step);
    if (!failures || failures >= MAX_ATTEMPTS) return;
    const retryUntil = failedAt + maxElapsed;
    const remaining = retryUntil - now();
    const backoff = baseDelay * 2 ** (failures - 1) * (0.8 + 0.4 * random());
    const after = Number.isFinite(failure.providerRetryAfterMs) && failure.providerRetryAfterMs! > 0 ? failure.providerRetryAfterMs! : 0;
    const delay = Math.max(backoff, after);
    if (delay >= remaining) return;
    try { await wait(delay, AbortSignal.any([signal, shutdown.signal])); }
    catch { return; }
    if (signal.aborted || shutdown.signal.aborted || now() >= retryUntil) return;
    return { kind: 'retry' };
  }, { prepend: true });
  return () => { shutdown.abort(); dispose(); stream(); streams.clear(); };
}
