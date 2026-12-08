import type { Context } from '@deepseek-ai/cordis';
import type { SessionEvent, SessionId } from '@deepseek-ai/dsh-session';
import { holdNativeAgent } from './native-agent-retention';
import { isRelayProvider } from './relay-providers';

export const EMPTY_COMPACTION_PLACEHOLDER = 'This is an automatically generated checkpoint condensing an earlier span of the conversation to free up context.';

/** Summary-less placeholder checkpoints must not reset compaction pressure or trigger Relay thread re-seeding. */
export function isEmptyCompactionCheckpoint(message: unknown): boolean {
  if (!message || typeof message !== 'object') return false;
  const candidate = message as { role?: unknown; source?: { kind?: unknown }; content?: readonly unknown[] };
  if (candidate.source?.kind !== 'compact-checkpoint') return false;
  if (candidate.role !== undefined && candidate.role !== 'user') return false;
  const text = Array.isArray(candidate.content)
    ? candidate.content
        .filter((block): block is { type: 'text'; text: string } =>
          Boolean(block && typeof block === 'object' && (block as { type?: unknown }).type === 'text' && typeof (block as { text?: unknown }).text === 'string'))
        .map(block => block.text.trim())
        .filter(Boolean)
        .join('\n')
    : '';
  return !text || text === EMPTY_COMPACTION_PLACEHOLDER;
}

/** Compact immediately after a turn settles while the provider prefix cache is still warm. */
export const AUTO_COMPACT_HOT_TOKENS = 120_000;
/** Compact before the next turn when prompt cache TTL has expired anyway. */
export const AUTO_COMPACT_COLD_TOKENS = 50_000;
export const AUTO_COMPACT_COLD_IDLE_MS = 30 * 60_000;
export const AUTO_COMPACT_FAILURE_COOLDOWN_MS = 10 * 60_000;
export const AUTO_COMPACT_TIMEOUT_MS = 90_000;

export type AutoCompactPhase = 'post-turn' | 'pre-turn';

export interface CompactionPressure {
  readonly compactable: boolean;
  readonly effectiveTokens: number;
  readonly lastActivityAt?: number;
}

type EventLike = Pick<SessionEvent, 'type' | 'seq' | 'time'> & { readonly data?: any };

function estimateConservativeTokens(events: readonly EventLike[], surfaceSeqs: readonly number[], afterSeq: number): number {
  const bySeq = new Map<number, EventLike>();
  for (const ev of events) bySeq.set(Number(ev.seq), ev);
  let chars = 0;
  for (const seq of surfaceSeqs) {
    if (seq <= afterSeq) continue;
    const ev = bySeq.get(seq);
    if (!ev) continue;
    const raw = JSON.stringify(ev.data ?? '');
    let cjk = 0;
    for (let i = 0; i < raw.length; i++) {
      const code = raw.charCodeAt(i);
      if (code >= 0x2e80 && code <= 0x9fff) cjk++;
    }
    // CJK characters average ~1–1.5 tokens/char; ASCII/JSON averages ~3.5 chars/token.
    chars += cjk * 3.5 + (raw.length - cjk);
  }
  return Math.ceil(chars / 3.5);
}

/** Measure active post-checkpoint surface size and last activity timestamp without reviving shadowed history. */
export function inspectCompactionPressure(
  events: readonly EventLike[],
  surfaceSeqs: readonly number[],
  meterTokens = 0,
): CompactionPressure {
  if (surfaceSeqs.length < 2) {
    return { compactable: false, effectiveTokens: 0 };
  }
  const bySeq = new Map<number, EventLike>();
  for (const ev of events) bySeq.set(Number(ev.seq), ev);

  let latestCheckpointSeq = -1;
  for (let i = surfaceSeqs.length - 1; i >= 0; i--) {
    const seq = surfaceSeqs[i]!;
    const ev = bySeq.get(seq);
    if (ev?.type === 'user/message' && ev.data?.source?.kind === 'compact-checkpoint' && !isEmptyCompactionCheckpoint(ev.data)) {
      latestCheckpointSeq = seq;
      break;
    }
  }

  let meaningfulAfterCheckpoint = 0;
  for (const seq of surfaceSeqs) {
    if (seq <= latestCheckpointSeq) continue;
    const ev = bySeq.get(seq);
    if (!ev || ev.type === 'system/message') continue;
    if (ev.type === 'user/message' && (ev.data?.source?.kind === 'runtime-context' || isEmptyCompactionCheckpoint(ev.data))) continue;
    meaningfulAfterCheckpoint++;
  }
  // Require at least two conversational/tool surface nodes beyond any prior checkpoint so we never loop on a fresh checkpoint.
  if (meaningfulAfterCheckpoint < 2) {
    return { compactable: false, effectiveTokens: 0 };
  }

  let lastUsageTokens = 0;
  let lastActivityAt: number | undefined;
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i]!;
    if (Number(ev.seq) <= latestCheckpointSeq) break;
    if (lastActivityAt === undefined && Number.isFinite(ev.time)) {
      const isRuntimeCtx = ev.type === 'user/message' && (ev.data?.source?.kind === 'runtime-context' || isEmptyCompactionCheckpoint(ev.data));
      if (!isRuntimeCtx && (ev.type === 'assistant/message' || ev.type === 'turn/end' || ev.type === 'user/message')) {
        lastActivityAt = Number(ev.time);
      }
    }
    if (
      lastUsageTokens === 0
      && ev.type === 'assistant/message'
      && ev.data?.usage
      && !isRelayProvider(ev.data?.message?.source?.provider)
    ) {
      const u = ev.data.usage;
      const inTok = Number(u.inputTokens ?? 0);
      const cacheR = Number(u.cacheReadTokens ?? 0);
      const cacheW = Number(u.cacheWriteTokens ?? 0);
      if (inTok > 0 || cacheR > 0 || cacheW > 0) {
        lastUsageTokens = inTok + cacheR + cacheW;
      }
    }
    if (lastActivityAt !== undefined && lastUsageTokens > 0) break;
  }

  const fallbackTokens = lastUsageTokens > 0 ? 0 : estimateConservativeTokens(events, surfaceSeqs, latestCheckpointSeq);
  const effectiveTokens = Math.max(meterTokens, lastUsageTokens, fallbackTokens);
  return {
    compactable: true,
    effectiveTokens,
    ...(lastActivityAt !== undefined ? { lastActivityAt } : {}),
  };
}

export function shouldAutoCompact(
  pressure: CompactionPressure,
  phase: AutoCompactPhase,
  now: number,
): boolean {
  if (!pressure.compactable) return false;
  if (pressure.effectiveTokens >= AUTO_COMPACT_HOT_TOKENS) return true;
  if (
    phase === 'pre-turn'
    && pressure.effectiveTokens >= AUTO_COMPACT_COLD_TOKENS
    && pressure.lastActivityAt !== undefined
    && now - pressure.lastActivityAt >= AUTO_COMPACT_COLD_IDLE_MS
  ) {
    return true;
  }
  return false;
}

export interface SessionAutoCompactionDeps {
  readonly ctx: Context;
  owns(sessionId: string): boolean;
  isExcluded(sessionId: string): Promise<boolean> | boolean;
  hasOpenWorkOrInteraction(sessionId: string): boolean;
  readonly now?: () => number;
}

type CompactionServiceLike = {
  compactNow(agent: unknown, signal: AbortSignal, sourceCommandId?: string): Promise<unknown>;
};
type CommandsServiceLike = {
  find?(agent: unknown, name: string): unknown;
  execute(
    agent: unknown,
    line: string,
    submittedAttachments: readonly never[],
    signal: AbortSignal,
  ): Promise<{ readonly result: { readonly kind: 'success' | 'error'; readonly text?: string; readonly sourceEventSeq?: number } } | undefined>;
};
type TokenMeterLike = {
  measure(session: unknown): { totalTokens: number };
};

function resolveService<T>(container: unknown, key: string): T | undefined {
  if (!container || typeof container !== 'object') return undefined;
  if (typeof (container as { get?: unknown }).get === 'function') {
    try {
      const fromGet = (container as { get: (name: string) => unknown }).get(key);
      if (fromGet !== undefined) return fromGet as T;
    } catch {
      // Fall through to guarded property lookup for lightweight non-Cordis test doubles.
    }
  }
  try {
    return (container as Record<string, unknown>)[key] as T | undefined;
  } catch {
    return undefined;
  }
}

function asCompaction(value: unknown): CompactionServiceLike | undefined {
  return value && typeof (value as CompactionServiceLike).compactNow === 'function'
    ? (value as CompactionServiceLike)
    : undefined;
}

function asCommands(value: unknown): CommandsServiceLike | undefined {
  return value && typeof (value as CommandsServiceLike).execute === 'function'
    ? (value as CommandsServiceLike)
    : undefined;
}

export class SessionAutoCompaction {
  private readonly inFlight = new Map<string, Promise<boolean>>();
  private readonly failedAt = new Map<string, number>();
  private readonly abort = new AbortController();
  private closed = false;

  constructor(private readonly deps: SessionAutoCompactionDeps) {}

  isCompacting(sessionId: string): boolean {
    return this.inFlight.has(sessionId);
  }

  async close(): Promise<void> {
    this.closed = true;
    this.abort.abort(new Error('Auto compaction shutting down'));
    await Promise.allSettled(this.inFlight.values());
  }

  /** Post-turn check on an already-resident idle agent while its provider prefix cache is still warm. */
  onIdle(sessionId: string): Promise<boolean> {
    if (this.closed || process.env.WORKA_DIAGNOSTICS_ONLY === '1' || !this.deps.owns(sessionId)) return Promise.resolve(false);
    const existing = this.inFlight.get(sessionId);
    if (existing) return existing;
    const agent = this.deps.ctx.agents?.get?.(sessionId as SessionId);
    if (!agent || agent.status !== 'idle' || this.deps.hasOpenWorkOrInteraction(sessionId)) {
      return Promise.resolve(false);
    }
    return this.evaluateAndCompact(sessionId, 'post-turn').catch(() => false);
  }

  /** Pre-turn check before admitting a new prompt (catches cold >50k/30m sessions and uncompacted >120k histories). */
  async prepare(sessionId: string): Promise<boolean> {
    if (this.closed || process.env.WORKA_DIAGNOSTICS_ONLY === '1' || !this.deps.owns(sessionId)) return false;
    const existing = this.inFlight.get(sessionId);
    if (existing) return existing;
    if (this.deps.hasOpenWorkOrInteraction(sessionId)) return false;
    return this.evaluateAndCompact(sessionId, 'pre-turn').catch(() => false);
  }

  private async evaluateAndCompact(sessionId: string, phase: AutoCompactPhase): Promise<boolean> {
    const clock = this.deps.now ?? Date.now;
    const now = clock();
    const lastFail = this.failedAt.get(sessionId);
    if (lastFail !== undefined && now - lastFail < AUTO_COMPACT_FAILURE_COOLDOWN_MS) return false;

    const direct = asCompaction(resolveService(this.deps.ctx, 'compaction'));
    const commands = asCommands(resolveService(this.deps.ctx, 'commands'));
    const residentAgent = this.deps.ctx.agents?.get?.(sessionId as SessionId);
    const agentDirect = residentAgent ? asCompaction(resolveService((residentAgent as { ctx?: unknown }).ctx, 'compaction')) : undefined;
    if (!direct && !agentDirect && !commands) return false;
    if (residentAgent && !direct && !agentDirect && typeof commands?.find === 'function' && !commands.find(residentAgent, 'compact')) {
      return false;
    }

    if (await this.deps.isExcluded(sessionId)) return false;
    if (this.closed || this.deps.hasOpenWorkOrInteraction(sessionId)) return false;

    const pressure = await this.readPressure(sessionId);
    if (!pressure || !shouldAutoCompact(pressure, phase, clock())) return false;

    const existing = this.inFlight.get(sessionId);
    if (existing) return existing;

    const task = this.runCompactNow(sessionId, direct, commands, phase).finally(() => {
      if (this.inFlight.get(sessionId) === task) this.inFlight.delete(sessionId);
    });
    this.inFlight.set(sessionId, task);
    return task;
  }

  private async readPressure(sessionId: string): Promise<CompactionPressure | undefined> {
    const meter = (typeof this.deps.ctx.get === 'function'
      ? this.deps.ctx.get('tokenMeter')
      : (this.deps.ctx as unknown as { tokenMeter?: unknown }).tokenMeter) as TokenMeterLike | undefined;

    const liveSession = this.deps.ctx.sessions?.get?.(sessionId as SessionId)
      ?? this.deps.ctx.agents?.get?.(sessionId as SessionId)?.session;
    if (liveSession) {
      let meterTokens = 0;
      try { meterTokens = meter?.measure(liveSession)?.totalTokens ?? 0; } catch {}
      return inspectCompactionPressure(
        liveSession.snapshotEvents() as readonly EventLike[],
        liveSession.surface.nodes,
        meterTokens,
      );
    }

    // Cold session on disk: inspect via sessionQuery without waking an Agent unless thresholds require compaction.
    if (typeof this.deps.ctx.sessionQuery?.observeSession === 'function') {
      try {
        using obs = await this.deps.ctx.sessionQuery.observeSession(sessionId as SessionId);
        const surfaceSeqs = (obs as unknown as { surface?: { nodes?: readonly number[] } }).surface?.nodes
          ?? this.deriveSurfaceSeqs(obs.events as readonly EventLike[]);
        return inspectCompactionPressure(obs.events as readonly EventLike[], surfaceSeqs, 0);
      } catch {
        return undefined;
      }
    }
    return undefined;
  }

  private deriveSurfaceSeqs(events: readonly EventLike[]): number[] {
    const nodes: number[] = [];
    for (const ev of events) {
      const op = (ev as { surfaceOp?: unknown }).surfaceOp;
      if (op === 'append') {
        nodes.push(Number(ev.seq));
      } else if (op && typeof op === 'object' && (op as { op?: string }).op === 'replace') {
        const { startSeq, endSeq } = op as { startSeq: number; endSeq: number };
        const startIdx = nodes.indexOf(startSeq);
        const endIdx = nodes.indexOf(endSeq);
        if (startIdx >= 0 && endIdx >= startIdx) {
          nodes.splice(startIdx, endIdx - startIdx + 1, Number(ev.seq));
        }
      }
    }
    return nodes;
  }

  private async compactAgent(
    sessionId: string,
    agent: unknown,
    direct: CompactionServiceLike | undefined,
    commands: CommandsServiceLike | undefined,
    signal: AbortSignal,
    phase: AutoCompactPhase,
  ): Promise<boolean> {
    const clock = this.deps.now ?? Date.now;
    const compaction = asCompaction(resolveService((agent as { ctx?: unknown }).ctx, 'compaction')) ?? direct;
    if (compaction) {
      const result = await compaction.compactNow(agent, signal);
      this.failedAt.delete(sessionId);
      return result !== null;
    }
    if (!commands || (typeof commands.find === 'function' && !commands.find(agent, 'compact'))) {
      this.failedAt.set(sessionId, clock());
      return false;
    }
    const settled = await commands.execute(agent, '/compact', [], signal);
    if (!settled) {
      this.failedAt.set(sessionId, clock());
      return false;
    }
    if (settled.result.kind === 'error') {
      const text = settled.result.text ?? '';
      if (/active compaction|not idle|cancelled/iu.test(text)) return false;
      this.failedAt.set(sessionId, clock());
      this.deps.ctx.logger?.warn?.(`[auto-compact] skipped ${sessionId} (${phase}): ${text}`);
      return false;
    }
    this.failedAt.delete(sessionId);
    return settled.result.sourceEventSeq !== undefined;
  }

  private async runCompactNow(
    sessionId: string,
    direct: CompactionServiceLike | undefined,
    commands: CommandsServiceLike | undefined,
    phase: AutoCompactPhase,
  ): Promise<boolean> {
    const clock = this.deps.now ?? Date.now;
    const signal = AbortSignal.any([this.abort.signal, AbortSignal.timeout(AUTO_COMPACT_TIMEOUT_MS)]);
    try {
      if (phase === 'post-turn') {
        const agent = this.deps.ctx.agents?.get?.(sessionId as SessionId);
        if (!agent || agent.status !== 'idle' || this.deps.hasOpenWorkOrInteraction(sessionId)) return false;
        return await this.compactAgent(sessionId, agent, direct, commands, signal, phase);
      }
      if (!this.deps.ctx.sessionController) return false;
      using hold = holdNativeAgent(this.deps.ctx.sessionController, sessionId as SessionId);
      const resolved = await hold.resolve();
      if (!resolved || 'error' in resolved) return false;
      const agent = resolved.agent;
      if (!agent || agent.status !== 'idle' || this.deps.hasOpenWorkOrInteraction(sessionId)) return false;
      return await this.compactAgent(sessionId, agent, direct, commands, signal, phase);
    } catch (error) {
      const code = (error as { code?: unknown })?.code;
      if (code !== 'busy' && code !== 'cancelled' && !this.closed) {
        this.failedAt.set(sessionId, clock());
        this.deps.ctx.logger?.warn?.(`[auto-compact] skipped ${sessionId} (${phase}): ${error instanceof Error ? error.message : String(error)}`);
      }
      return false;
    }
  }
}
