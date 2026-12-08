import { createHash } from 'node:crypto';
import { splitCachedInput } from './token-usage';

/** Default model for the Decisions API. */
export const DEFAULT_DECISIONS_MODEL = 'gpt-6-luna';
export const DEFAULT_DECISION_TIMEOUT_MS = 5_000;
const PROGRESSIVE_COOLDOWNS_MS = [60_000, 5 * 60_000, 15 * 60_000, 30 * 60_000] as const;

/** A typed, independently answerable question. The input contains the evidence. */
export interface DecisionItem<T extends string = string> {
  id: string;
  instructions: string;
  choices: readonly { value: T; description?: string }[];
}
export interface DecisionAnswer<T extends string = string, Fields = unknown> {
  id: string;
  choice: T;
  /** Call sites decide what a low confidence means. */
  confidence: number;
  fields?: Fields;
}
export interface DecisionUsage { inputTokens: number; outputTokens: number; totalTokens?: number; cacheReadTokens?: number; cacheWriteTokens?: number }
export type DecisionBackend = 'openai' | 'fallback';
/** A bookkeeping failure must never be mistaken for a model failure. */
export class DecisionAccountingError extends Error {
  constructor(readonly underlying: unknown) { super('Decision accounting failed'); }
}
export interface DecisionResult<T extends string = string, Fields = unknown> {
  answers: DecisionAnswer<T, Fields>[];
  backend: DecisionBackend;
  reason: string;
  usage?: DecisionUsage;
}
export interface DecisionState {
  cooldownUntil: Record<DecisionBackend, number>;
  consecutiveFailures?: Partial<Record<DecisionBackend, number>>;
  lastError?: string;
  lastBackend?: DecisionBackend;
  queues?: Partial<Record<DecisionBackend, Promise<void>>>;
}
export function createDecisionState(): DecisionState {
  return { cooldownUntil: { openai: 0, fallback: 0 }, consecutiveFailures: { openai: 0, fallback: 0 } };
}
export interface DecisionRequest<T extends string> {
  prefix: string;
  input: string;
  items: readonly DecisionItem<T>[];
}
export interface DecisionOptions<T extends string, Fields> {
  state: DecisionState;
  key?: string;
  /** Re-resolve after waiting for admission so clearing a key takes effect. */
  getKey?(): Promise<string | undefined>;
  model?: string;
  /** The quality-gated API route is enabled explicitly. */
  experimental: boolean;
  /** Settings connectivity probe: do not conceal the API error with fallback. */
  apiOnly?: boolean;
  fallback(request: DecisionRequest<T>): Promise<{ answers: DecisionAnswer<T, Fields>[]; usage?: DecisionUsage }>;
  fetch?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
  now?: () => number;
  cooldownMs?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  onCall?(record: { backend: DecisionBackend; reason: string; usage?: DecisionUsage; failure?: { code?: string; status?: number; message?: string } }): void | Promise<void>;
}

function validate<T extends string, Fields>(request: DecisionRequest<T>, answers: DecisionAnswer<T, Fields>[]): void {
  if (!Array.isArray(answers) || answers.length !== request.items.length) throw new Error('Incomplete decision answers');
  const byId = new Map(request.items.map(item => [item.id, item]));
  const seen = new Set<string>();
  for (const answer of answers) {
    const item = byId.get(answer.id);
    if (!item || seen.has(answer.id) || !item.choices.some(choice => choice.value === answer.choice)
      || !Number.isFinite(answer.confidence) || answer.confidence < 0 || answer.confidence > 1) throw new Error('Invalid decision answer');
    seen.add(answer.id);
  }
}
function safeError(error: unknown, key?: string): string {
  let value = error instanceof Error ? error.message : 'Decision backend failed';
  if (key) value = value.split(key).join('[redacted]');
  return value.replace(/\b(?:sk-[A-Za-z0-9_*.-]+|bearer\s+\S+)/gi, '[redacted]').slice(0, 1000);
}
async function acquire(state: DecisionState, backend: DecisionBackend): Promise<() => void> {
  const queues = state.queues ??= {};
  const previous = queues[backend] ?? Promise.resolve();
  let release!: () => void;
  queues[backend] = new Promise<void>(resolve => { release = resolve; });
  await previous;
  return release;
}
function nonnegative(value: unknown): value is number { return Number.isSafeInteger(value) && (value as number) >= 0; }

/** The same stable prefix always gets the same cache key; volatile input does not. */
export function decisionRequestBody<T extends string>(request: DecisionRequest<T>, model = DEFAULT_DECISIONS_MODEL) {
  return {
    model,
    input: [
      { role: 'developer', content: [{ type: 'input_text', text: request.prefix, prompt_cache_breakpoint: { mode: 'explicit' } }] },
      { role: 'user', content: request.input },
    ],
    prompt_cache_key: createHash('sha256').update(request.prefix).digest('hex'),
    prompt_cache_options: { mode: 'explicit', ttl: '30m' },
    questions: request.items.map(item => ({ type: 'choice', name: item.id, instructions: item.instructions, choices: item.choices })),
  };
}

/** One entry point for provider choice, failure cooldown, and typed validation. */
export async function decide<T extends string, Fields = unknown>(request: DecisionRequest<T>, options: DecisionOptions<T, Fields>): Promise<DecisionResult<T, Fields>> {
  if (!request.prefix.trim() || !request.input.trim() || request.items.length < 1 || request.items.length > 400
      || new Set(request.items.map(item => item.id)).size !== request.items.length
      || request.items.some(item => !item.id || !item.instructions || item.choices.length < 2 || item.choices.length > 255
        || new Set(item.choices.map(choice => choice.value)).size !== item.choices.length)) throw new Error('Invalid decision request');
  const clock = options.now ?? Date.now, cooldown = options.cooldownMs ?? 60_000;
  const state = options.state, key = options.key?.trim();
  const order: DecisionBackend[] = options.apiOnly ? (key ? ['openai'] : []) : key && options.experimental ? ['openai', 'fallback'] : ['fallback'];
  let reason = !key ? 'no API key' : !options.experimental ? 'experimental API disabled' : 'API configured';
  const errors: string[] = [];
  for (const backend of order) {
    const release = await acquire(state, backend);
    if (options.signal?.aborted) { release(); options.signal.throwIfAborted(); }
    if (clock() < state.cooldownUntil[backend]) { release(); reason = `${backend} cooling down`; errors.push(reason); continue; }
    let result: DecisionResult<T, Fields>;
    let attemptKey=key, attemptUsage:DecisionUsage|undefined;
    try {
      if (backend === 'openai' && options.getKey) {
        attemptKey=(await options.getKey())?.trim();
        if (!attemptKey) { release(); reason='API key cleared'; continue; }
      }
      let answers: DecisionAnswer<T, Fields>[], usage: DecisionUsage | undefined;
      if (backend === 'fallback') {
        ({ answers, usage } = await options.fallback(request));
        attemptUsage=usage;
      } else {
        const timeoutMs = options.timeoutMs ?? DEFAULT_DECISION_TIMEOUT_MS;
        const signal = options.signal ? AbortSignal.any([options.signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs);
        const response = await (options.fetch ?? fetch)('https://api.openai.com/v1/decisions', {
          method: 'POST', headers: { authorization: `Bearer ${attemptKey}`, 'content-type': 'application/json' },
          body: JSON.stringify(decisionRequestBody(request, options.model)), signal,
        });
        if (!response.ok) {
          let detail = '', code: string | undefined;
          try {
            const json = await response.json() as { error?: { message?: unknown; code?: unknown } };
            if (typeof json.error?.code === 'string') code = json.error.code;
            detail = [json.error?.code, json.error?.message].filter(v => typeof v === 'string').join(': ');
          } catch { /* HTTP status is still useful */ }
          throw Object.assign(new Error(`HTTP ${response.status}${detail ? `: ${detail}` : ''}`), { status: response.status, ...(code ? { code } : {}) });
        }
        const data = await response.json() as { answers?: { type?: unknown; name?: unknown; choice?: unknown; confidence?: unknown }[]; usage?: { input_tokens?: unknown; output_tokens?: unknown; total_tokens?: unknown; input_tokens_details?: { cached_tokens?: unknown; cache_write_tokens?: unknown } } };
        const u = data.usage, d = u?.input_tokens_details;
        if (!u || !nonnegative(u.input_tokens) || !nonnegative(u.output_tokens) || !nonnegative(d?.cached_tokens) || !nonnegative(d?.cache_write_tokens)
          || d.cached_tokens + d.cache_write_tokens > u.input_tokens) throw new Error('Invalid API usage');
        usage = splitCachedInput({
          inputTokens: u.input_tokens,
          outputTokens: u.output_tokens,
          ...(nonnegative(u.total_tokens) ? { totalTokens: u.total_tokens } : {}),
          cacheReadTokens: d.cached_tokens,
          cacheWriteTokens: d.cache_write_tokens,
        });
        attemptUsage = usage;
        answers = (data.answers ?? []).map(answer => {
          if (answer.type === 'choice' && typeof answer.name === 'string' && typeof answer.choice === 'string' && typeof answer.confidence === 'number')
            return { id: answer.name, choice: answer.choice as T, confidence: answer.confidence };
          throw new Error('Invalid or refused API answer');
        });
      }
      validate(request, answers);
      state.cooldownUntil[backend] = 0;
      (state.consecutiveFailures ??= {})[backend] = 0;
      state.lastBackend = backend;
      result = { answers, backend, reason, ...(usage ? { usage } : {}) };
    } catch (error) {
      if (options.signal?.aborted) { release(); throw error; }
      if (error instanceof DecisionAccountingError) { release(); throw error.underlying; }
      const message = safeError(error, attemptKey);
      const failure = `${backend}: ${message}`;
      const stale = backend === 'openai' && options.getKey && await options.getKey().catch(() => undefined) !== attemptKey;
      const permanentHttpBlock = /^HTTP (?:401|403|404)\b/.test(message);
      const streak = ((state.consecutiveFailures ??= {})[backend] ?? 0) + 1;
      const progressiveCooldown = PROGRESSIVE_COOLDOWNS_MS[Math.min(streak - 1, PROGRESSIVE_COOLDOWNS_MS.length - 1)]!;
      const effectiveCooldown = options.cooldownMs !== undefined
        ? cooldown
        : backend === 'openai'
          ? (permanentHttpBlock ? 30 * 60_000 : progressiveCooldown)
          : cooldown;
      if (!stale) {
        state.consecutiveFailures[backend] = streak;
        state.lastError = failure;
        state.cooldownUntil[backend] = clock() + effectiveCooldown;
      }
      release();
      errors.push(failure); reason = stale ? `${backend} failed (credential changed): ${message}` : `${backend} failed: ${message}`;
      const carried=(error as {usage?:DecisionUsage})?.usage;
      const failedUsage=attemptUsage ?? (carried && nonnegative(carried.inputTokens) && nonnegative(carried.outputTokens) ? carried : undefined);
      const rawError = error as { code?: unknown; status?: unknown; name?: unknown } | null;
      const failureCode = typeof rawError?.code === 'string'
        ? rawError.code
        : rawError?.name === 'TimeoutError'
          ? 'TIMEOUT'
          : error instanceof TypeError
            ? 'TRANSPORT'
            : undefined;
      const failureStatus = typeof rawError?.status === 'number' ? rawError.status : undefined;
      await options.onCall?.({
        backend,
        reason,
        ...(failedUsage ? { usage: failedUsage } : {}),
        failure: {
          ...(failureCode ? { code: failureCode } : {}),
          ...(failureStatus !== undefined ? { status: failureStatus } : {}),
          message,
        },
      });
      continue;
    }
    release();
    // Accounting failures must propagate, not trigger a duplicate provider call.
    await options.onCall?.({ backend: result.backend, reason: result.reason, ...(result.usage ? { usage: result.usage } : {}) });
    return result;
  }
  throw new Error(`All decision backends unavailable: ${errors.join('; ')}`);
}
