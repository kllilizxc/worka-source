/**
 * Content-free timings for native Assistant attempts.
 *
 * DSH's agent/assistant-stream committed end carries the exact durable
 * Session seq. This is the only safe way to join live timing to a later
 * offline export; no model-route or timestamp proximity guessing is used.
 */
import type { Context } from '@deepseek-ai/cordis';
import type { CoreStore } from './core/store';
import { isTokenDelta, type StreamChunk } from '@deepseek-ai/dsh-llm';
import { workaMarker } from './message-source';

export const MODEL_TIMING_PREFIX = 'usage-model-timing:';
export const MODEL_TIMING_KEEP_MS = 30 * 86_400_000;

const safe = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

export function modelTimingKey(sessionId: string, seq: number): string {
  return MODEL_TIMING_PREFIX + encodeURIComponent(sessionId) + ':' + seq;
}

export interface ModelTimingRecord {
  sessionId: string;
  seq: number;
  turn: number;
  step: number;
  startedAt: number;
  latencyMs: number;
  firstTokenMs?: number;
  /** Native adapter-stream milestones, not internal provider handshakes. */
  firstEventMs?: number;
  firstEventType?: StreamChunk['type'];
  firstTextMs?: number;
  /** Exact inputs admitted to this native turn before the attempt started. */
  requestIds?: string[];
  /** Number of preceding committed attempts in the same observed native step. */
  retries: number;
}

export type ModelAttemptFrame =
  | { type: 'start'; attemptId: string; revision: number; turn: number; step: number }
  | { type: 'chunk'; attemptId: string; revision: number; time: number; chunk: StreamChunk }
  | { type: 'end'; attemptId: string; revision: number;
      outcome: { kind: 'abandoned' } | { kind: 'committed'; seq: number;
        eventType: 'assistant/message' | 'assistant/attempt' } };

interface Active {
  sessionId: string;
  startedAt: number;
  startClock: number;
  turn: number;
  step: number;
  firstTokenMs?: number;
  firstEventMs?: number;
  firstEventType?: StreamChunk['type'];
  firstTextMs?: number;
  requestIds: string[];
  retries: number;
  lastRevision: number;
}

/** Testable tracker: no request content, credentials, names, or errors retained. */
export class ModelAttemptTimingTracker {
  private active = new Map<string, Active>();
  private ownerKeys = new WeakMap<object, number>();
  private nextOwnerKey = 0;
  private steps = new Map<string, {turn: number; step: number; committed: number}>();
  private writes = new Set<Promise<unknown>>();

  constructor(
    private readonly core: Pick<CoreStore, 'writeRecord'>,
    private readonly now = () => Date.now(),
    private readonly monotonic = () => performance.now(),
    private readonly warn: (error: unknown) => void = () => {},
  ) {}

  observe(sessionId: string, frame: ModelAttemptFrame, owner?: object, requestIds: readonly string[] = []): void {
    // DSH revision increases on every frame; attemptId stays fixed. Distinguish
    // replacement Agent lifetimes so stale end frames cannot settle a new one.
    let ownerKey = 0;
    if (owner) {
      let known = this.ownerKeys.get(owner);
      if (known === undefined) {
        known = ++this.nextOwnerKey;
        this.ownerKeys.set(owner, known);
      }
      ownerKey = known;
    }
    const key = JSON.stringify([sessionId, ownerKey, frame.attemptId]);
    if (frame.type === 'start') {
      if (!safe(frame.turn) || !safe(frame.step)) return;
      const previous = this.steps.get(sessionId);
      const committed = previous?.turn === frame.turn && previous.step === frame.step ? previous.committed : 0;
      this.steps.set(sessionId, { turn: frame.turn, step: frame.step, committed });
      this.active.set(key, {
        sessionId, startedAt: this.now(), startClock: this.monotonic(),
        turn: frame.turn, step: frame.step, retries: committed, lastRevision: frame.revision,
        requestIds: [...new Set(requestIds.filter(id => typeof id === 'string' && id.length > 0))],
      });
      return;
    }
    const active = this.active.get(key);
    if (!active || frame.revision <= active.lastRevision) return;
    // An observer attached after dispatch cannot claim timing. DSH revisions
    // strictly increase across start, chunk, end for one live Agent.
    active.lastRevision = frame.revision;
    if (frame.type === 'chunk') {
      const elapsed = Math.floor(this.monotonic() - active.startClock);
      if (!safe(elapsed)) return;
      if (active.firstEventMs === undefined) {
        active.firstEventMs = elapsed;
        active.firstEventType = frame.chunk.type;
      }
      if (active.firstTokenMs === undefined && isTokenDelta(frame.chunk)) {
        active.firstTokenMs = elapsed;
      }
      const text = frame.chunk.type === 'text-delta' ? frame.chunk.text
        : frame.chunk.type === 'block-end' && frame.chunk.block.type === 'text' ? frame.chunk.block.text : '';
      if (active.firstTextMs === undefined && text.length > 0) active.firstTextMs = elapsed;
      return;
    }
    this.active.delete(key);
    if (frame.outcome.kind !== 'committed' || !safe(frame.outcome.seq)) return;
    const step = this.steps.get(sessionId);
    if (step && step.turn === active.turn && step.step === active.step)
      step.committed = Math.max(step.committed, active.retries + 1);
    const elapsed = Math.floor(this.monotonic() - active.startClock);
    if (!safe(elapsed)) return;
    const record: ModelTimingRecord = {
      sessionId, seq: frame.outcome.seq, turn: active.turn, step: active.step,
      startedAt: active.startedAt, latencyMs: elapsed, retries: active.retries,
      ...(active.firstTokenMs === undefined ? {} : { firstTokenMs: active.firstTokenMs }),
      ...(active.firstEventMs === undefined ? {} : { firstEventMs: active.firstEventMs, firstEventType: active.firstEventType }),
      ...(active.firstTextMs === undefined ? {} : { firstTextMs: active.firstTextMs }),
      ...(active.requestIds.length ? { requestIds: active.requestIds } : {}),
    };
    const write = Promise.resolve().then(() =>
      this.core.writeRecord('records', modelTimingKey(sessionId, record.seq), record, { expectedRevision: null }))
      .catch(error => { this.warn(error); });
    this.writes.add(write);
    void write.finally(() => this.writes.delete(write));
  }

  async close(): Promise<void> {
    this.active.clear();
    this.steps.clear();
    await Promise.allSettled([...this.writes]);
  }
}

/** Join by the native turn boundary and admitted input identities, never text or
 * timestamps. Queued-but-unclaimed inputs and other turns cannot match. */
export function modelTurnRequestIds(events: readonly { type: string; data: unknown }[], turn: number): string[] {
  const ids: string[] = [];
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]!;
    if (event.type === 'turn/start' || event.type === 'turn/end') {
      if (event.type !== 'turn/start' || (event.data as { turn?: unknown })?.turn !== turn) return [];
      return [...new Set(ids.reverse())];
    }
    if (event.type !== 'user/message') continue;
    const source = (event.data as { source?: { kind?: string; rpcId?: unknown } })?.source;
    const marker = workaMarker(source);
    const id = source?.kind === 'user' && typeof source.rpcId === 'string' ? source.rpcId
      : marker?.startsWith('workbench/') && marker !== 'workbench/context'
        && !marker.startsWith('workbench/context/') && !marker.startsWith('workbench/task/')
        ? marker.slice('workbench/'.length) : undefined;
    if (id) ids.push(id);
  }
  return [];
}

export function installModelAttemptTiming(
  ctx: Context, core: Pick<CoreStore, 'writeRecord'>, owns: (sessionId: string) => boolean,
): () => Promise<void> {
  const tracker = new ModelAttemptTimingTracker(core, undefined, undefined,
    error => ctx.logger.warn('Usage model timing unavailable: ' + String(error)));
  const dispose = ctx.on('agent/assistant-stream', ({agent, frame}) => {
    const sessionId = String(agent.id);
    if (owns(sessionId)) tracker.observe(sessionId, frame, agent,
      frame.type === 'start' ? modelTurnRequestIds(agent.session.snapshotEvents(), frame.turn) : undefined);
  }, { global: true });
  return async () => { dispose(); await tracker.close(); };
}

/** Bounded local retention; cleanup is best-effort and must not gate startup. */
export async function pruneModelAttemptTimings(
  core: Pick<CoreStore, 'scanRecords' | 'deleteRecord'>, cutoff = Date.now() - MODEL_TIMING_KEEP_MS,
): Promise<void> {
  for await (const row of core.scanRecords<ModelTimingRecord>('records', { prefix: MODEL_TIMING_PREFIX })) {
    if (!safe(row.value?.startedAt) || row.value.startedAt < cutoff)
      await core.deleteRecord('records', row.key, { expectedRevision: row.revision });
  }
}
