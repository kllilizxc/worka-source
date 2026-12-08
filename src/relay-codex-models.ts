import type { Context } from '@deepseek-ai/cordis';
import { ReasoningEffortId, type LlmAdapter } from '@deepseek-ai/dsh-llm';
import type { SessionId } from '@deepseek-ai/dsh-session';
import { CODEX_PROVIDER } from './relay-context';
import { isEmptyCompactionCheckpoint } from './session-auto-compaction';

const codexEfforts = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
const DEFAULT_CODEX_CONTEXT_WINDOW = 200_000;

interface CodexInternalAdapter extends LlmAdapter {
  links?: Map<string, string>;
  rebindStates?: Map<string, unknown>;
  agents?: Map<string, { session?: { header?: { isSeeded?: boolean } } }>;
  dshSessionForThread?: (threadId: string) => string | null | undefined;
  persistLink?: (sessionId: string) => void;
}

/**
 * Extract the owning Codex threadId from an unseeded session's prior messages,
 * stopping at any compaction checkpoint that started a new thread generation.
 */
export function unseededCodexThreadId(messages: readonly unknown[] | undefined): string | undefined {
  if (!Array.isArray(messages)) return undefined;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index] as {
      role?: unknown;
      source?: {
        kind?: unknown;
        provider?: unknown;
        replayState?: { threadId?: unknown; response?: { threadId?: unknown } };
      };
    } | undefined;
    if (message?.role === 'user' && message.source?.kind === 'compact-checkpoint' && !isEmptyCompactionCheckpoint(message)) return undefined;
    if (message?.role !== 'assistant' || message.source?.kind !== 'model' || message.source.provider !== CODEX_PROVIDER) continue;
    const replay = message.source.replayState?.response ?? message.source.replayState;
    const raw = replay && typeof replay === 'object' ? replay.threadId : undefined;
    const threadId = typeof raw === 'string' && raw.trim() ? raw.trim() : undefined;
    if (threadId) return threadId;
  }
  return undefined;
}

function restoreUnseededCodexLink(ctx: Context, adapter: CodexInternalAdapter, options: unknown): void {
  if (!options || typeof options !== 'object') return;
  const req = options as { sessionId?: unknown; messages?: readonly unknown[] };
  const sessionId = typeof req.sessionId === 'string' ? req.sessionId.trim() : '';
  if (!sessionId || !(adapter.links instanceof Map) || adapter.links.get(sessionId)) return;
  const agent = adapter.agents?.get(sessionId)
    ?? (ctx.agents?.get?.(sessionId as SessionId) as { session?: { header?: { isSeeded?: boolean } } } | undefined);
  if (agent?.session?.header?.isSeeded !== false) return;
  const threadId = unseededCodexThreadId(req.messages);
  if (!threadId) return;
  const existingOwner = adapter.dshSessionForThread?.(threadId);
  if (existingOwner && existingOwner !== sessionId) return;
  adapter.links.set(sessionId, threadId);
  adapter.rebindStates?.delete(sessionId);
  try { adapter.persistLink?.(sessionId); } catch { /* best-effort sidecar persistence */ }
}

/** Relay returns identity-only metadata for unlisted models. Allow explicit Codex
 * efforts in that case without advertising new models or inventing a default,
 * and self-heal missing sidecar links for unseeded root sessions from DSH's journal. */
export function allowUnlistedCodexModels(ctx: Context): () => void {
  const runtime = ctx.llm as unknown as { adapters: ReadonlyMap<string, { adapter: LlmAdapter }> };
  let active: CodexInternalAdapter | undefined;
  let restore: (() => void) | undefined;
  const bind = () => {
    const adapter = runtime.adapters?.get(CODEX_PROVIDER)?.adapter as CodexInternalAdapter | undefined;
    if (adapter === active) return;
    restore?.();
    active = adapter;
    if (!adapter) return;
    const original = adapter.resolveModel;
    const resolveModel: LlmAdapter['resolveModel'] = async function (provider, model, signal) {
      const resolved = await original.call(adapter, provider, model, signal);
      if (provider !== CODEX_PROVIDER) return resolved;
      const withContext = resolved.context?.contextWindow ? resolved : {
        ...resolved,
        context: { ...resolved.context, contextWindow: DEFAULT_CODEX_CONTEXT_WINDOW },
      };
      if (withContext.reasoning) return withContext;
      return { ...withContext, reasoning: { efforts: codexEfforts.map(name => ({ id: ReasoningEffortId(name), name })) } };
    };
    const originalStream = adapter.stream;
    const stream: LlmAdapter['stream'] = typeof originalStream === 'function'
      ? function (options) {
          restoreUnseededCodexLink(ctx, adapter, options);
          return originalStream.call(adapter, options);
        }
      : originalStream;
    adapter.resolveModel = resolveModel;
    if (typeof originalStream === 'function') adapter.stream = stream;
    restore = () => {
      if (adapter.resolveModel === resolveModel) adapter.resolveModel = original;
      if (typeof originalStream === 'function' && adapter.stream === stream) adapter.stream = originalStream;
    };
  };
  const unsubscribe = ctx.on('llm/adapters-updated', bind, { global: true });
  bind();
  return () => { unsubscribe(); restore?.(); };
}
