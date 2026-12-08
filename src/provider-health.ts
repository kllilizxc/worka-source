import { createHash, randomUUID } from 'node:crypto';
import { MAX_TIMER_DELAY_MS } from '@deepseek-ai/dsh-timeout';
import type { CoreStore } from './core/store';
import { isRelayProvider } from './relay-context';

export const PROVIDER_HEALTH_PREFIX = 'provider-health:';
const WINDOW_MS = 5 * 60_000;
const PROBE_INTERVAL_MS = 60_000;

export interface ProviderHealthState {
  provider: string;
  model: string;
  reasoningEffort?: string;
  failures: number[];
  failureEpoch: number;
  openedAt?: number;
  outageId?: string;
  lastRecoveredOutageId?: string;
  failedTurnIds?: string[];
  pendingFailedTurns?: Array<{ id: string; at: number }>;
  nextProbeAt?: number;
  probeDelayMs?: number;
  probeToken?: string;
  probeFailureEpoch?: number;
  probeSafe?: boolean;
}

const key = (provider: string) => PROVIDER_HEALTH_PREFIX + createHash('sha256').update(provider).digest('hex');
const failedTurnKey = (sessionId: string, turn: number) => createHash('sha256').update(JSON.stringify([sessionId, turn])).digest('hex');
export interface RecoveredProviderIncident { provider: string; outageId: string }
type Store = Pick<CoreStore, 'readRecord' | 'updateRecord' | 'scanRecords'>;

/** Durable per-provider evidence and an atomic probe lease. */
export class ProviderHealth {
  constructor(private readonly core: Store, private readonly now: () => number = Date.now) {}

  async get(provider: string): Promise<ProviderHealthState | undefined> {
    return (await this.core.readRecord<ProviderHealthState>('records', key(provider)))?.value;
  }

  /** A fan-out job must wait if any known provider is unavailable. */
  async anyOpen(): Promise<boolean> {
    for await (const row of this.core.scanRecords<ProviderHealthState>('records', { prefix: PROVIDER_HEALTH_PREFIX })) {
      if (row.value.openedAt !== undefined) return true;
    }
    return false;
  }

  async failedTurn(provider: string, sessionId: string, turn: number): Promise<RecoveredProviderIncident | undefined> {
    const state = await this.get(provider);
    const outageId = state?.openedAt === undefined ? state?.lastRecoveredOutageId : state.outageId;
    return outageId && state?.probeSafe && state.failedTurnIds?.includes(failedTurnKey(sessionId, turn)) ? { provider, outageId } : undefined;
  }

  async failure(provider: string, model: string, reasoningEffort?: string, probeSafe = false, failedTurn?: { sessionId: string; turn: number }): Promise<ProviderHealthState> {
    if (!provider || !model) throw new Error('Provider health requires an exact model route');
    const at = this.now();
    return (await this.core.updateRecord<ProviderHealthState>('records', key(provider), current => {
      const failures = [...(current?.failures ?? []).filter(time => time >= at - WINDOW_MS && time <= at), at];
      const { reasoningEffort: _previousEffort, ...previous } = current ?? {};
      const safe = !isRelayProvider(provider) && probeSafe;
      const opening = current?.openedAt === undefined && failures.length >= 3;
      const currentSafe = current?.openedAt !== undefined || failures.length > 1 ? current?.probeSafe === true && safe : safe;
      const id = failedTurn && safe ? failedTurnKey(failedTurn.sessionId, failedTurn.turn) : undefined;
      let pending = (current?.pendingFailedTurns ?? []).filter(item => item.at >= at - WINDOW_MS && item.at <= at);
      if (current?.openedAt === undefined && id) pending = [...pending.filter(item => item.id !== id), {id,at}];
      const existingTurns = opening ? pending.map(item => item.id) : current?.failedTurnIds ?? [];
      const failedTurnIds = current?.openedAt !== undefined && id ? [...new Set([...existingTurns, id])] : existingTurns;
      return { ...previous, provider, model, ...(reasoningEffort ? { reasoningEffort } : {}), failures: failures.slice(-3), probeSafe: currentSafe, failedTurnIds, pendingFailedTurns: opening || current?.openedAt !== undefined ? [] : pending, failureEpoch: (current?.failureEpoch ?? 0) + 1, ...(opening ? { openedAt: at, outageId: randomUUID() } : {}) };
    })).value;
  }

  /** Old in-flight successes cannot close an outage that began after they started. */
  async success(provider: string, startedAt: number): Promise<void> {
    if (!await this.get(provider)) return;
    await this.core.updateRecord<ProviderHealthState>('records', key(provider), current => {
      if (!current) throw new Error('Provider health has no observed route');
      if (startedAt <= (current.failures.at(-1) ?? 0) || current.openedAt !== undefined && startedAt <= current.openedAt) return current;
      const { openedAt: _open, outageId: _outage, probeToken: _token, probeFailureEpoch: _epoch,
        nextProbeAt: _next, probeDelayMs: _delay, ...rest } = current;
      return { ...rest, failures: [], pendingFailedTurns: [], ...(current.outageId ? { lastRecoveredOutageId: current.outageId } : {}) };
    });
  }

  /** A terminal failure breaks a closed streak; it does not prove an open provider recovered. */
  async terminal(provider: string): Promise<void> {
    if (!await this.get(provider)) return;
    await this.core.updateRecord<ProviderHealthState>('records', key(provider), current => {
      if (!current) throw new Error('Provider health has no observed route');
      return current.openedAt === undefined ? { ...current, failures: [], pendingFailedTurns: [] } : { ...current, failureEpoch: current.failureEpoch + 1 };
    });
  }

  async claimProbe(provider: string): Promise<{ token: string; model: string; reasoningEffort?: string } | undefined> {
    if (!await this.get(provider)) return;
    const at = this.now(), token = randomUUID();
    let claimed: { token: string; model: string; reasoningEffort?: string } | undefined;
    await this.core.updateRecord<ProviderHealthState>('records', key(provider), current => {
      if (!current) throw new Error('Provider health has no observed route');
      if (current.openedAt === undefined || !current.probeSafe || at < (current.nextProbeAt ?? at)) return current;
      claimed = { token, model: current.model, ...(current.reasoningEffort ? { reasoningEffort: current.reasoningEffort } : {}) };
      return { ...current, nextProbeAt: at + (current.probeDelayMs ?? PROBE_INTERVAL_MS), probeToken: token, probeFailureEpoch: current.failureEpoch };
    });
    return claimed;
  }

  async finishProbe(provider: string, token: string, recovered: boolean): Promise<boolean> {
    if (!await this.get(provider)) return false;
    const at = this.now();
    let changed = false;
    await this.core.updateRecord<ProviderHealthState>('records', key(provider), current => {
      if (!current) throw new Error('Provider health has no observed route');
      if (current.openedAt === undefined || current.probeToken !== token) return current;
      changed = true;
      const { probeToken: _token, probeFailureEpoch, ...rest } = current;
      if (!recovered) {
        const probeDelayMs = 2 * (current.probeDelayMs ?? PROBE_INTERVAL_MS);
        return { ...rest, probeDelayMs, nextProbeAt: at + probeDelayMs };
      }
      if (probeFailureEpoch !== current.failureEpoch) return rest;
      const { openedAt: _open, outageId: _outage, nextProbeAt: _next, probeDelayMs: _delay, ...closed } = rest;
      return { ...closed, failures: [], ...(current.outageId ? { lastRecoveredOutageId: current.outageId } : {}) };
    });
    return changed;
  }
}

/** Missing native route evidence never substitutes the current default model. */
export async function providerRouteHeld(health: Pick<ProviderHealth, 'get'>, route?: { provider: string }): Promise<boolean> {
  return !!route?.provider && (await health.get(route.provider))?.openedAt !== undefined;
}

const safeWakeAt = (ts: number): number => Math.max(0, Math.min(Math.trunc(ts), Number.MAX_SAFE_INTEGER - 1));

/** Runs one tool-free probe under the durable lease and reschedules only while open. */
export class ProviderHealthProbes {
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly active = new Map<string, Promise<void>>();
  private readonly unsettled = new Set<string>();
  private readonly shutdown = new AbortController();
  private unsubscribe?: () => void;
  private closed = false;
  private paused = false;
  constructor(private readonly core: CoreStore, private readonly health: ProviderHealth,
    private readonly probe: (provider: string, model: string, signal: AbortSignal, reasoningEffort?: string) => Promise<void>,
    private readonly onError: (error: unknown) => void, private readonly now: () => number = Date.now) {}

  async start(): Promise<void> {
    if (this.unsubscribe || this.closed) return;
    this.unsubscribe = this.core.subscribe('records', event => {
      for (const change of event.changes) if (change.key.startsWith(PROVIDER_HEALTH_PREFIX) && change.current)
        this.schedule(change.current.value as ProviderHealthState);
    });
    for await (const row of this.core.scanRecords<ProviderHealthState>('records', { prefix: PROVIDER_HEALTH_PREFIX })) this.schedule(row.value);
  }

  pause(): void {
    this.paused = true;
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
  }

  async parkSnapshot(): Promise<{ idle: boolean; nextWakeAt: number | null }> {
    if (this.active.size > 0 || this.unsettled.size > 0) {
      return { idle: false, nextWakeAt: null };
    }
    const now = this.now();
    let nextWakeAt: number | null = null;
    for await (const row of this.core.scanRecords<ProviderHealthState>('records', { prefix: PROVIDER_HEALTH_PREFIX })) {
      const state = row.value;
      if (state.openedAt === undefined || !state.probeSafe || isRelayProvider(state.provider)) continue;
      const due = state.nextProbeAt ?? now;
      if (due <= now) {
        return { idle: false, nextWakeAt: safeWakeAt(now) };
      }
      const clamped = safeWakeAt(due);
      nextWakeAt = nextWakeAt === null ? clamped : Math.min(nextWakeAt, clamped);
    }
    if (this.active.size > 0 || this.unsettled.size > 0) {
      return { idle: false, nextWakeAt: null };
    }
    return { idle: true, nextWakeAt };
  }

  async resume(): Promise<void> {
    if (!this.paused) return;
    this.paused = false;
    if (this.closed) return;
    for await (const row of this.core.scanRecords<ProviderHealthState>('records', { prefix: PROVIDER_HEALTH_PREFIX })) {
      if (this.closed || this.paused) return;
      this.schedule(row.value);
    }
  }

  private schedule(state: ProviderHealthState): void {
    const existing = this.timers.get(state.provider);
    if (existing) { clearTimeout(existing); this.timers.delete(state.provider); }
    if (this.closed || this.paused || state.openedAt === undefined || !state.probeSafe || isRelayProvider(state.provider) || this.active.has(state.provider) || this.unsettled.has(state.provider)) return;
    const now = this.now();
    const delay = Math.max(0, (state.nextProbeAt ?? now) - now);
    const timer = setTimeout(() => { this.timers.delete(state.provider); this.launch(state.provider); }, Math.min(delay, MAX_TIMER_DELAY_MS));
    timer.unref?.(); this.timers.set(state.provider, timer);
  }

  private launch(provider: string): void {
    if (this.closed || this.paused || this.active.has(provider)) return;
    const work = this.run(provider).catch(this.onError).finally(async () => {
      this.active.delete(provider);
      if (!this.closed) {
        const state = await this.health.get(provider).catch(error => { this.onError(error); return undefined; });
        if (state) this.schedule(state);
      }
    });
    this.active.set(provider, work);
  }

  private async run(provider: string): Promise<void> {
    const lease = await this.health.claimProbe(provider);
    if (!lease || this.closed) return;
    const signal = AbortSignal.any([this.shutdown.signal, AbortSignal.timeout(20_000)]);
    this.unsettled.add(provider);
    const attempt = Promise.resolve().then(() => this.probe(provider, lease.model, signal, lease.reasoningEffort));
    // An adapter may ignore abort. Do not start another probe while that exact
    // call remains unsettled, and never accept its late result as recovery.
    void attempt.finally(async () => {
      this.unsettled.delete(provider);
      if (!this.closed && !this.active.has(provider)) {
        const state = await this.health.get(provider).catch(error => { this.onError(error); return undefined; });
        if (state) this.schedule(state);
      }
    }).catch(() => {});
    let onAbort!: () => void;
    const aborted = new Promise<boolean>(resolve => {
      onAbort = () => resolve(false);
      if (signal.aborted) onAbort(); else signal.addEventListener('abort', onAbort, { once: true });
    });
    const recovered = await Promise.race([attempt.then(() => true, error => { if (!this.closed) this.onError(error); return false; }), aborted]);
    signal.removeEventListener('abort', onAbort);
    if (!this.closed) await this.health.finishProbe(provider, lease.token, recovered);
  }

  async close(): Promise<void> {
    this.closed = true; this.unsubscribe?.(); this.unsubscribe = undefined; this.shutdown.abort();
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    await Promise.allSettled([...this.active.values()]);
  }
}
