import { HttpError } from './http/status-error';
import { executionSteps, executionStepId } from './execution/steps';
import { connectionSession, resetConnectionSession } from './skill-connection-session';
import { connectionNotebookKey, objectNotebookReceivedKey } from './home-notebook';
import { backgroundLanguageContext } from './request-language-context';
import type { CoreStore } from './core/store';
import type { SkillConnectionRecord, SkillConnectionRegistry } from './skill-connection-model';
import type { SkillConnectionInboxItem } from './skill-connection-inbox';
import type { SkillNodeEvent } from './skill-events';
import type { SkillConnectionSources } from './skill-connection-source';
import type { ExecutionRef, JsonValue, RecordSnapshot } from './core/types';
import { activeExecutionStatus } from './core/execution-retention';
import { errorCode } from './execution/receipts';
import { automaticInput, notificationInput, effectiveCauseChain, connectionInputContent, CONNECTION_BATCH_BYTES, CONNECTION_BATCH_EVENTS, CONNECTION_SCRIPT_MERGE_MS, CONNECTION_MERGE_MS, CONNECTION_MAX_MERGE_MS, type ConnectionInput } from './skill-connection-delivery';
type SkillTurnStatus = 'running' | 'waiting' | 'completed' | 'failed' | 'unknown';
export interface SkillScriptCall { method: 'describe' | 'query' | 'action' | 'decide' | 'bindingList' | 'bindingLink' | 'history' | 'state.read' | 'state.update'; input: JsonValue; result?: JsonValue; error?: string }
import { ExecutionAdmission } from './execution/serial-lanes';
import { createHash } from 'node:crypto';
import { ConnectionScriptError, type ConnectionScripts } from './skill-connection-script';
import { PROVIDER_HEALTH_PREFIX, type ProviderHealthState } from './provider-health';
import type { ScriptReview, ScriptSupervision } from './skill-connection-evolution';
import { provisionalConversationTitle } from './conversation-title';
import type { WorkOrigin } from './external-actions';
import { CloudControlError } from './cloud-control';
import type { CloudProducer } from './cloud-quiescence';

const safeWakeAt = (ts: number) => Math.max(0, Math.min(Math.trunc(ts), Number.MAX_SAFE_INTEGER - 1));
const foldWakeAt = (current: number | null, ts: number): number | null =>
  Number.isFinite(ts) && ts < Number.MAX_SAFE_INTEGER ? Math.min(current ?? Infinity, safeWakeAt(ts)) : current;

/** Script execution metadata. Native inputs use the native execution receipt. */
export interface SkillConnectionTurn {
  schemaVersion: 1;
  id: string;
  connectionId: string;
  inboxId: string;
  eventId: string;
  itemKey: string;
  itemLabel?: string;
  relationRevision: string;
  skillVersion: string;
  sessionId: string;
  requestId: string;
  handler?: 'agent' | 'script';
  script?: { path: string; calls: SkillScriptCall[]; handoff?: boolean };
  status: SkillTurnStatus;
  title?: string;
  summary?: string;
  error?: string;
  /** connection.ts handled the event, and the Agent was asked to review it because the rule or a member just changed. */
  supervised?: boolean;
  reviewFingerprint?: string;
  startedAt: number;
  finishedAt?: number;
}

export interface SkillConnectionHost {
  busy(sessionId: string): boolean | Promise<boolean>;
  /** Hold only when the exact native model route is known and open. */
  held?(sessionId: string): Promise<boolean>;
  needsModelRotation?(connectionId: string, sessionId: string): Promise<boolean | 'rebind'>;
  onIdle?(listener: (sessionId: string) => void): () => void;
  archive(sessionId: string): Promise<void>;
  restore?(sessionId: string): Promise<void>;
  recover?(connectionId: string, sessionId: string, recovered?: readonly import('./provider-health').RecoveredProviderIncident[]): Promise<boolean>;
  prepare(input: { connectionId: string; desktopId?: string; sessionId: string; cwd: string; title?: string; forDelivery?: boolean }): Promise<{ sessionId: string }>;
  receipt(sessionId: string, requestId: string): Promise<string | undefined>;
  /** The native execution receipt fences this exact request, including a lost admission response. */
  admit(sessionId: string, requestId: string, content: string, origin: 'user' | 'background', title?: string, workOrigin?: WorkOrigin): Promise<string>;
  /** Settles when an admitted or recovered turn no longer occupies its native session. */
  waitForTurn?(sessionId: string, requestId?: string): Promise<void>;
  turnActed?(sessionId: string, requestId: string): Promise<boolean | undefined>;
}

const CONNECTION_HUMAN_HOLD_MS = 15 * 60_000;

/** Deliver inputs durably. DSH alone owns queuing, questions, running and completion. */
export class SkillConnectionCoordinator {
  private readonly admissions = new ExecutionAdmission('Connection delivery is closed');
  private startup?: Promise<void>;
  private readonly unsubscribers: Array<() => void> = [];
  private readonly wakes = new Map<string, { recover: boolean; incidents: Map<string, import('./provider-health').RecoveredProviderIncident> }>();
  private readonly activeWakes = new Set<string>();
  private readonly deferredRecoveries = new Map<string, Map<string, import('./provider-health').RecoveredProviderIncident>>();
  private starting = false;
  private wakeScheduled = false;
  private readonly capacityWaiters = new Set<string>();
  private closed = false;
  private paused = false;
  private activeAdmissions = 0;
  private pendingSignals = 0;
  private warmup: Promise<void> = Promise.resolve();
  private endWarmup?: () => void;
  private preStartResolve?: () => void;
  private waitingForStart = false;
  private warmingUp = false;
  private activeDeliveries = 0;
  private readonly pendingDeliveries = new Map<string, { recover: boolean; incidents: Map<string, import('./provider-health').RecoveredProviderIncident> }>();
  private readonly deliveryReleases = new Set<() => void>();
  private readonly mergeTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly mergeDeadlines = new Map<string, number>();
  private readonly waitingOnMemberSessions = new Map<string, Set<string>>();
  readonly quiescence: CloudProducer = {
    pause: () => this.pause(),
    inspect: () => this.parkSnapshot(),
    resume: () => this.resume(),
  };
  constructor(
    private readonly core: CoreStore,
    private readonly relations: SkillConnectionRegistry,
    private readonly sources: SkillConnectionSources,
    private readonly host: SkillConnectionHost,
    private readonly onError: (error: unknown) => void = () => {},
    private readonly scripts?: Pick<ConnectionScripts, 'find' | 'run'>,
    private readonly supervision?: Pick<ScriptSupervision, 'supervise' | 'reconcile'>,
    private readonly triggers?: import('./agent-triggers').AgentTriggers,
    private readonly acceptsEvent?: (event: SkillNodeEvent, connectionId: string) => Promise<boolean>,
    private readonly activate?: (connectionId: string, revision: string, options?: { ready?: boolean }) => Promise<unknown>,
    private readonly startupWarmupMs = 5_000,
    private readonly mergeWindowMs = startupWarmupMs === 5_000 ? CONNECTION_MERGE_MS : 0,
  ) {}

  /** Hold provider events that arrive while the host is still restoring. */
  deferUntilStarted() {
    if (this.startup || this.preStartResolve) throw new Error('Connection startup has already begun');
    this.waitingForStart = true;
    this.warmup = new Promise(resolve => { this.preStartResolve = resolve; });
  }

  async start(): Promise<void> {
    this.admissions.assertOpen();
    if (!this.startup) {
      if (!this.preStartResolve) this.warmup = new Promise(resolve => { this.preStartResolve = resolve; });
      this.warmingUp = true;
      const timer = setTimeout(() => this.endWarmup?.(), this.startupWarmupMs);
      this.endWarmup = () => { clearTimeout(timer); this.endWarmup = undefined; this.warmingUp = false; this.preStartResolve?.(); this.preStartResolve = undefined; this.scheduleWakes(); };
    }
    this.waitingForStart = false;
    return this.startup ??= this.startInternal();
  }

  private async startInternal() {
    this.admissions.assertOpen();
    this.starting = true;
    const wake = (id: string, recover = false) => this.wake(id, recover);
    this.unsubscribers.push(this.core.subscribe('records', event => {
      const ids = new Set<string>();
      const recovered: import('./provider-health').RecoveredProviderIncident[] = [];
      let recoveredProvider = false;
      for (const change of event.changes) {
        if (!change.current) continue;
        if (change.key.startsWith('skill-inbox:') && !change.previous) {
          const item = change.current.value as SkillConnectionInboxItem;
          ids.add(item.connectionId);
        }
        if (change.key.startsWith(PROVIDER_HEALTH_PREFIX)
          && (change.previous?.value as ProviderHealthState | undefined)?.openedAt !== undefined
          && (change.current.value as ProviderHealthState).openedAt === undefined) {
          recoveredProvider = true;
          const previous = change.previous!.value as ProviderHealthState;
          if (previous.outageId && previous.probeSafe) recovered.push({provider:previous.provider,outageId:previous.outageId});
        }
      }
      for (const id of ids) wake(id, true);
      if (recoveredProvider) this.trackSignal(this.relations.summaries().then(rows => { for (const row of rows) this.wake(row.id, true, recovered); }));
    }));
    this.unsubscribers.push(this.core.subscribe('connections', event => {
      for (const change of event.changes) if (change.current) wake(change.key);
    }));
    this.unsubscribers.push(this.core.subscribe('states', event => {
      for (const change of event.changes) {
        if (change.key.startsWith('connection-session-model:')) {
          wake(change.key.slice('connection-session-model:'.length), true);
        } else if (change.key === 'model-preference:connection') {
          this.trackSignal(this.relations.summaries().then(rows => { for (const row of rows) this.wake(row.id, true); }));
        }
      }
    }));
    this.unsubscribers.push(this.core.subscribe('executions', event => {
      for (const change of event.changes) {
        const before = change.previous?.value as ExecutionRef | undefined;
        const after = change.current?.value as ExecutionRef | undefined;
        if (!before || !activeExecutionStatus(before.status) || after && activeExecutionStatus(after.status)) continue;
        if (after?.connectionId) {
          if (after.kind === 'agent' && after.status === 'completed') {
            void this.enqueueAdmission(after.connectionId, async () => {
              if (after.sessionId && after.replyOrigin !== 'user' && !after.humanInput) {
                await this.finishAutomaticTurn(after.connectionId!, after.sessionId, after.id);
              }
              await this.reconcileReview(after.connectionId!, after.id);
            }).catch(this.onError);
          }
          if (after.kind === 'agent' && after.status === 'failed') {
            this.trackSignal(this.recoveredIncidents().then(incidents => {
              if (incidents.length) this.wake(after.connectionId!, true, incidents);
              else if (after.id.startsWith('connection-event:')) this.scheduleMergeWake(after.connectionId!, 30_000);
            }));
          }
          else wake(after.connectionId, after.kind === 'agent' && after.status === 'completed');
        }
        for (const id of this.capacityWaiters) wake(id);
        this.capacityWaiters.clear();
      }
    }));
    if (this.host.onIdle) this.unsubscribers.push(this.host.onIdle(sessionId => {
      const waitingConns = this.waitingOnMemberSessions.get(sessionId);
      if (waitingConns) {
        this.waitingOnMemberSessions.delete(sessionId);
        for (const cid of waitingConns) {
          if (this.mergeWindowMs > 0) {
            if (!this.mergeTimers.has(cid) && !this.mergeDeadlines.has(cid)) this.scheduleMergeWake(cid, this.mergeWindowMs);
          } else {
            this.wake(cid);
          }
        }
      }
      this.trackSignal(this.core.getSession(sessionId).then(row => {
        const id = row?.value.skillConnectionId;
        if (!id) return;
        this.core.dependencies?.source(`connection-session:${id}`);
        const incidents = [...(this.deferredRecoveries.get(id)?.values() ?? [])];
        this.deferredRecoveries.delete(id);
        this.wake(id, incidents.length > 0, incidents);
      }));
    }));
    try {
      const recovered = await this.recoveredIncidents();
      for (const relation of await this.relations.summaries()) {
        await this.reconcileReview(relation.id);
        this.wake(relation.id, true, recovered);
      }
    } finally {
      this.starting = false;
      this.scheduleWakes();
    }
  }

  private enqueueAdmission<T>(connectionId: string, operation: () => Promise<T>): Promise<T> {
    try { this.admissions.assertOpen(); } catch (error) { return Promise.reject(error); }
    this.activeAdmissions++;
    return this.admissions.enqueue(connectionId, operation).finally(() => {
      this.activeAdmissions--;
    });
  }

  private trackSignal(work: Promise<unknown>): void {
    this.pendingSignals++;
    void work.catch(this.onError).finally(() => { this.pendingSignals--; });
  }

  pause(): void {
    this.paused = true;
    for (const timer of this.mergeTimers.values()) clearTimeout(timer);
    this.mergeTimers.clear();
  }

  resume(): void {
    if (!this.paused) return;
    this.paused = false;
    if (this.closed) return;
    const now = Date.now();
    for (const [connectionId, deadline] of [...this.mergeDeadlines]) {
      if (deadline <= now) {
        this.mergeDeadlines.delete(connectionId);
        this.wake(connectionId);
      } else if (!this.mergeTimers.has(connectionId)) {
        this.armMergeTimer(connectionId, deadline - now);
      }
    }
    this.scheduleWakes();
  }

  async parkSnapshot(): Promise<{ idle: boolean; nextWakeAt: number | null }> {
    if (
      this.waitingForStart
      || this.warmingUp
      || this.starting
      || this.wakeScheduled
      || this.activeWakes.size > 0
      || this.activeDeliveries > 0
      || this.pendingDeliveries.size > 0
      || this.deliveryReleases.size > 0
      || this.activeAdmissions > 0
      || this.pendingSignals > 0
      || this.wakes.size > 0
      || this.capacityWaiters.size > 0
    ) {
      return { idle: false, nextWakeAt: this.wakes.size > 0 ? safeWakeAt(Date.now()) : null };
    }
    let nextWakeAt: number | null = null;
    const byConnection = new Map<string, RecordSnapshot<SkillConnectionInboxItem>[]>();
    for await (const row of this.core.scanRecords<SkillConnectionInboxItem>('records', {
      prefix: 'skill-inbox:',
      filters: [{ field: 'status', op: 'in', value: ['pending', 'running'] }],
    })) {
      const list = byConnection.get(row.value.connectionId) ?? [];
      list.push(row);
      byConnection.set(row.value.connectionId, list);
    }
    for (const [connectionId, rawRows] of byConnection) {
      const relationRow = await this.core.readRecord<SkillConnectionRecord>('connections', connectionId);
      if (!relationRow || relationRow.value.schemaVersion !== 2 || relationRow.value.archived) continue;
      const relation = relationRow.value;
      if (relation.desktopId) {
        const desktop = (await this.core.readRecord<import('./core/types').DesktopRecord>('desktops', relation.desktopId))?.value;
        if (desktop?.archived || desktop?.installing) continue;
      }
      rawRows.sort((a, b) => (a.value.receivedAt - b.value.receivedAt) || a.key.localeCompare(b.key));
      const runnableRows = rawRows.filter(row => relation.enabled || row.value.name === 'user.message');
      if (!runnableRows.length) continue;
      const defaultSessionId = await connectionSession(this.core, connectionId);
      if (this.host.held && await this.host.held(defaultSessionId)) continue;
      if (runnableRows.some(row => row.value.status === 'running')) {
        if (this.paused) this.wake(connectionId, true);
        return { idle: false, nextWakeAt: safeWakeAt(Date.now()) };
      }
      const frozenRow = runnableRows.find(row => Boolean(row.value.requestId));
      if (frozenRow) {
        const item = frozenRow.value;
        const reqId = item.requestId!;
        const leaderId = reqId.startsWith('connection-event:') ? reqId.slice('connection-event:'.length) : item.id;
        const leader = leaderId === item.id
          ? item
          : (await this.core.readRecord<SkillConnectionInboxItem>('records', `skill-inbox:${leaderId}`))?.value ?? item;
        const sessionId = leader.sessionId ?? item.sessionId ?? defaultSessionId;
        if (sessionId !== defaultSessionId && this.host.held && await this.host.held(sessionId)) continue;
        if (automaticInput(leader) && await this.host.busy(sessionId)) {
          return { idle: false, nextWakeAt: null };
        }
        const schedule = (await this.core.getSchedule(`connection-agent:${connectionId}`))?.value;
        if (automaticInput(leader) && schedule?.trigger?.pending) {
          if (!schedule.paused) nextWakeAt = foldWakeAt(nextWakeAt, schedule.dueAt);
          continue;
        }
        if (leader.error === undefined && item.error === undefined) {
          if (this.paused) this.wake(connectionId, true);
          return { idle: false, nextWakeAt: safeWakeAt(Date.now()) };
        }
        continue;
      }
      const unfrozen = runnableRows.filter(row => row.value.error === undefined).slice(0, CONNECTION_BATCH_EVENTS);
      if (!unfrozen.length) continue;
      const head = unfrozen[0]!.value;
      if (automaticInput(head) && await this.host.busy(defaultSessionId)) {
        return { idle: false, nextWakeAt: null };
      }
      const now = Date.now();
      const mergeDeadline = this.mergeDeadlines.get(connectionId);
      const entries: Array<{ row: RecordSnapshot<SkillConnectionInboxItem>; event?: SkillNodeEvent; dueAt?: number; quiet?: { dueAt: number; maxDueAt: number } }> = [];
      for (const row of unfrozen) {
        const event = (await this.core.readRecord<SkillNodeEvent>('records', `skill-event:${row.value.eventId}`))?.value;
        entries.push({ row, event });
      }
      const completedHandoffSessions = new Map<string, number>();
      for (const entry of entries) {
        if (entry.event?.sessionSource?.connectionId === connectionId) {
          const sid = entry.event.sessionSource.sessionId;
          completedHandoffSessions.set(sid, Math.max(completedHandoffSessions.get(sid) ?? 0, entry.row.value.receivedAt));
        }
      }
      const connWin = (await this.core.readRecord<{ deliveredAt: number; noopStreak?: number }>('records', this.connectionWindowKey(connectionId)))?.value;
      const streak = connWin?.noopStreak ?? 0;
      const hasScript = Boolean(this.scripts && await this.scripts.find(connectionId).catch(() => undefined));
      const baseMergeMs = this.mergeWindowMs <= 0 ? 0 : hasScript ? Math.min(this.mergeWindowMs, CONNECTION_SCRIPT_MERGE_MS) : this.mergeWindowMs;
      const maxMergeMs = hasScript ? 4 * baseMergeMs : CONNECTION_MAX_MERGE_MS;
      const effectiveWindow = baseMergeMs <= 0 ? 0 : Math.min(maxMergeMs, baseMergeMs * (2 ** streak));
      const applyWindow = effectiveWindow > 0;
      const lastConnWake = applyWindow ? connWin?.deliveredAt : undefined;
      const connCooldownDue = lastConnWake !== undefined ? lastConnWake + effectiveWindow : 0;
      const windowByObject = new Map<string, { cooldownDue: number; dueAt: number }>();
      const quietByEvent = new Map<string, { dueAt: number; maxDueAt: number }>();
      let earliestDue = Infinity;
      for (const entry of entries) {
        const { row, event } = entry;
        const item = row.value;
        if (!event) { earliestDue = 0; break; }
        if (this.acceptsEvent && !await this.acceptsEvent(event, connectionId)) { earliestDue = 0; break; }
        if (!notificationInput({ row, event })) { earliestDue = 0; break; }
        const handoffWait = await this.handoffDeadline(connectionId, item, event, false);
        if (handoffWait !== undefined && now < handoffWait) {
          earliestDue = Math.min(earliestDue, Math.max(handoffWait, mergeDeadline ?? 0));
          continue;
        }
        const handoffSession = item.handoff?.sessionId ?? event.handoff?.sessionId;
        const joinedHandoff = Boolean(handoffSession && completedHandoffSessions.has(handoffSession));
        const objectId = item.objectId ?? event.objectId;
        if (event.sessionSource || joinedHandoff) {
          const anchorAt = Math.max(item.receivedAt, handoffSession ? (completedHandoffSessions.get(handoffSession) ?? 0) : 0);
          entry.dueAt = Math.max(connCooldownDue, applyWindow ? anchorAt + effectiveWindow : 0);
        } else if (objectId && event.settleMs && event.caller !== 'user' && !handoffSession) {
          const key = JSON.stringify([item.noteId, objectId, event.name]);
          const dueAt = item.receivedAt + event.settleMs;
          let quiet = quietByEvent.get(key);
          if (!quiet || item.receivedAt >= quiet.dueAt) {
            quiet = { dueAt, maxDueAt: item.receivedAt + 3 * event.settleMs };
            quietByEvent.set(key, quiet);
          } else {
            quiet.dueAt = Math.min(quiet.maxDueAt, Math.max(quiet.dueAt, dueAt));
          }
          entry.quiet = quiet;
        } else if (objectId) {
          const objKey = this.objectWindowKey(connectionId, item.noteId, objectId);
          let win = windowByObject.get(objKey);
          if (win === undefined) {
            const last = (await this.core.readRecord<{ deliveredAt: number }>('records', objKey))?.value.deliveredAt;
            const perObjFloor = hasScript ? CONNECTION_SCRIPT_MERGE_MS : CONNECTION_MERGE_MS;
            const cooldownDue = Math.max(connCooldownDue, last !== undefined ? last + Math.max(perObjFloor, effectiveWindow) : 0);
            const initialDue = applyWindow ? item.receivedAt + effectiveWindow : 0;
            win = { cooldownDue, dueAt: Math.max(cooldownDue, initialDue) };
            windowByObject.set(objKey, win);
          }
          entry.dueAt = win.dueAt;
        } else {
          entry.dueAt = connCooldownDue;
        }
      }
      if (earliestDue > 0) {
        for (const entry of entries) {
          if (entry.quiet) entry.dueAt = entry.quiet.dueAt;
          if (entry.dueAt !== undefined) {
            earliestDue = Math.min(earliestDue, Math.max(entry.dueAt, mergeDeadline ?? 0));
          }
        }
      }
      if (earliestDue <= now) {
        if (this.paused) this.wake(connectionId, true);
        return { idle: false, nextWakeAt: safeWakeAt(now) };
      }
      nextWakeAt = foldWakeAt(nextWakeAt, earliestDue);
    }
    return { idle: true, nextWakeAt };
  }

  beginClose() {
    if (this.closed) return;
    this.closed = true;
    for (const stop of this.unsubscribers.splice(0)) stop();
    this.admissions.close();
    this.endWarmup?.();
    this.preStartResolve?.(); this.preStartResolve = undefined;
    this.wakes.clear();
    this.pendingDeliveries.clear();
    for (const timer of this.mergeTimers.values()) clearTimeout(timer);
    this.mergeTimers.clear();
    this.mergeDeadlines.clear();
    for (const release of [...this.deliveryReleases]) release();
  }

  async close() {
    this.beginClose();
    // Startup owns subscription installation as well as queued preparation.
    await this.startup?.catch(() => {});
    await this.admissions.drain();
  }

  private async deliverLimited<T>(connectionId: string, recover: boolean, incidents: readonly import('./provider-health').RecoveredProviderIncident[], operation: (hold: (work: Promise<void>) => void) => Promise<T>): Promise<T | undefined> {
    await this.warmup;
    if (this.closed) throw new Error('Connection delivery is closed');
    if (this.activeDeliveries >= 2) {
      const pending = this.pendingDeliveries.get(connectionId) ?? { recover: false, incidents: new Map() };
      pending.recover ||= recover;
      for (const item of incidents) pending.incidents.set(JSON.stringify([item.provider,item.outageId]), item);
      this.pendingDeliveries.set(connectionId, pending);
      return;
    }
    this.activeDeliveries++;
    let held: Promise<void> | undefined;
    let released = false;
    const release = () => {
      if (released) return;
      released = true; this.deliveryReleases.delete(release);
      this.activeDeliveries--;
      const next = this.pendingDeliveries.entries().next().value;
      if (next && !this.closed) { this.pendingDeliveries.delete(next[0]); this.wake(next[0], next[1].recover, [...next[1].incidents.values()]); }
    };
    this.deliveryReleases.add(release);
    try {
      if (this.closed) throw new Error('Connection delivery is closed');
      return await operation(work => {
        const tracked = work.catch(error => { this.onError(error); });
        held = held ? Promise.all([held, tracked]).then(() => {}) : tracked;
      });
    } finally {
      if (held && !this.closed) void held.then(release, error => { this.onError(error); release(); });
      else release();
    }
  }

  private async recoveredIncidents(): Promise<import('./provider-health').RecoveredProviderIncident[]> {
    const result: import('./provider-health').RecoveredProviderIncident[] = [];
    for await (const row of this.core.scanRecords<ProviderHealthState>('records', { prefix: PROVIDER_HEALTH_PREFIX })) {
      if (row.value.openedAt === undefined && row.value.probeSafe && row.value.lastRecoveredOutageId)
        result.push({provider:row.value.provider,outageId:row.value.lastRecoveredOutageId});
    }
    return result;
  }

  /** Review bookkeeping is advisory; it cannot block ordinary delivery. */
  private async reconcileReview(connectionId: string, requestId?: string) {
    try { await this.supervision?.reconcile(connectionId, requestId); }
    catch (error) { this.onError(error); }
  }

  private wake(connectionId: string, recover = false, incidents: readonly import('./provider-health').RecoveredProviderIncident[] = []) {
    if (this.closed) return;
    const pending = this.wakes.get(connectionId) ?? { recover: false, incidents: new Map() };
    pending.recover ||= recover;
    for (const item of incidents) pending.incidents.set(JSON.stringify([item.provider,item.outageId]), item);
    this.wakes.set(connectionId, pending);
    if (!this.activeWakes.has(connectionId)) this.scheduleWakes();
  }

  private scheduleWakes() {
    if (this.closed || this.paused || this.waitingForStart || this.warmingUp || this.starting || this.wakeScheduled || !this.wakes.size) return;
    this.wakeScheduled = true;
    queueMicrotask(() => {
      this.wakeScheduled = false;
      if (this.closed || this.paused || this.starting) return;
      for (const [id, pending] of this.wakes) {
        if (this.activeWakes.has(id)) continue;
        this.wakes.delete(id);
        this.activeWakes.add(id);
        // Signals arriving while this pass is queued or running share one follow-up.
        void this.process(id, pending.recover, [...pending.incidents.values()], true).finally(() => {
          this.activeWakes.delete(id);
          if (this.wakes.has(id)) this.scheduleWakes();
        }).catch(this.onError);
      }
    });
  }

  private clearMergeWake(connectionId: string) {
    const existing = this.mergeTimers.get(connectionId);
    if (existing) clearTimeout(existing);
    this.mergeTimers.delete(connectionId);
    this.mergeDeadlines.delete(connectionId);
  }

  private armMergeTimer(connectionId: string, delayMs: number) {
    const clamped = Math.max(0, Math.min(delayMs, 2_147_000_000));
    const timer = setTimeout(() => {
      this.mergeTimers.delete(connectionId);
      this.mergeDeadlines.delete(connectionId);
      if (!this.closed) this.wake(connectionId, true);
    }, clamped);
    timer.unref?.();
    this.mergeTimers.set(connectionId, timer);
  }

  private scheduleMergeWake(connectionId: string, delayMs: number) {
    if (this.closed) return;
    const clamped = Math.max(0, Math.min(delayMs, 2_147_000_000));
    const existing = this.mergeTimers.get(connectionId);
    if (existing) clearTimeout(existing);
    this.mergeTimers.delete(connectionId);
    this.mergeDeadlines.set(connectionId, Date.now() + clamped);
    if (this.paused) return;
    this.armMergeTimer(connectionId, clamped);
  }

  private objectWindowKey(connectionId: string, noteId: string, objectId: string) {
    return `skill-object-window:${createHash('sha256').update(JSON.stringify([connectionId, noteId, objectId])).digest('hex')}`;
  }

  private connectionWindowKey(connectionId: string) {
    return `skill-connection-window:${connectionId}`;
  }

  private async maybeRotateIdleSession(connectionId: string, rotateOnBackendChange = false): Promise<void> {
    if (this.closed || !rotateOnBackendChange) return;
    const currentId = await connectionSession(this.core, connectionId);
    const currentSession = (await this.core.getSession(currentId))?.value;
    if (!currentSession) return;
    const rotation = await this.host.needsModelRotation?.(connectionId, currentId);
    if (!rotation) return;
    if (this.closed || await this.host.busy(currentId)) return;
    if (rotation !== 'rebind') {
      if ((currentSession as { lastTurnStatus?: string } | undefined)?.lastTurnStatus === 'needs-input') return;
      if (currentSession.lastReplyOrigin === 'user' && typeof currentSession.lastReplyAt === 'number'
        && Date.now() - currentSession.lastReplyAt < CONNECTION_HUMAN_HOLD_MS) return;
    }
    const { sessionId: nextSessionId, previousSessionId } = await resetConnectionSession(this.core, connectionId);
    await this.core.updateSession(previousSessionId, {
      archived: true,
      ephemeralAuto: true,
      continuedToSessionId: nextSessionId,
      canvasPosition: null,
    }).catch(() => {});
    if (currentSession.continuedFromSessionId) {
      const prev = (await this.core.getSession(currentSession.continuedFromSessionId))?.value;
      if (prev?.continuedToSessionId === previousSessionId) {
        await this.core.updateSession(currentSession.continuedFromSessionId, { continuedToSessionId: nextSessionId }).catch(() => {});
      }
    }
    await this.core.deleteRecord('states', objectNotebookReceivedKey(previousSessionId, connectionNotebookKey(connectionId))).catch(() => {});
  }

  private async finishAutomaticTurn(connectionId: string, sessionId: string, requestId: string) {
    const acted = await this.host.turnActed?.(sessionId, requestId);
    if (acted === undefined) return;
    const key = this.connectionWindowKey(connectionId);
    await this.core.updateRecord<{ deliveredAt?: number; noopStreak?: number }>('records', key, current => ({
      deliveredAt: current?.deliveredAt ?? Date.now(),
      noopStreak: acted ? 0 : (current?.noopStreak ?? 0) + 1,
    })).catch(() => {});
  }

  private async handoffDeadline(connectionId: string, item: SkillConnectionInboxItem, event: SkillNodeEvent, registerWaiter = true): Promise<number | undefined> {
    const handoff = item.handoff ?? event.handoff;
    if (!handoff?.sessionId) return undefined;
    const baseAt = item.receivedAt || event.occurredAt;
    if (Date.now() < baseAt + 6 * CONNECTION_MERGE_MS && await this.host.busy(handoff.sessionId)) {
      if (registerWaiter) {
        const set = this.waitingOnMemberSessions.get(handoff.sessionId) ?? new Set<string>();
        set.add(connectionId);
        this.waitingOnMemberSessions.set(handoff.sessionId, set);
      }
      return Date.now() + CONNECTION_MERGE_MS;
    }
    const deadline = baseAt + CONNECTION_MERGE_MS;
    if (Date.now() >= deadline) return undefined;
    const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
    for (const key of [
      ...(handoff.requestId ? [`session-watch:${digest([connectionId, handoff.sessionId, handoff.requestId])}`] : []),
      `session-watch:${digest([connectionId, handoff.sessionId])}`,
    ]) {
      const watch = await this.core.readRecord<{ terminalEventId?: string }>('records', key);
      if (watch && !watch.value.terminalEventId) return deadline;
    }
    return undefined;
  }

  private async prepare(connectionId: string, sessionId?: string, forDelivery = false) {
    const relation = await this.relations.get(connectionId);
    if (relation.archived) throw new HttpError(409, '连线已移除，原会话和历史仍可查看', 'connection-archived');
    return this.host.prepare({ connectionId, title: relation.name, desktopId: relation.desktopId,
      sessionId: sessionId ?? await connectionSession(this.core, connectionId), cwd: await this.sources.ensureSessionWorkspace(connectionId),
      ...(forDelivery ? { forDelivery: true } : {}) });
  }

  open(connectionId: string) {
    if (this.paused) return Promise.reject(new CloudControlError(503, 'Workspace is preparing to sleep'));
    return this.enqueueAdmission(connectionId, async () => {
      const prepared = await this.prepare(connectionId);
      this.wake(connectionId);
      return prepared;
    });
  }

  resetSession(connectionId: string) {
    if (this.paused) return Promise.reject(new CloudControlError(503, 'Workspace is preparing to sleep'));
    return this.enqueueAdmission(connectionId, async () => {
      await this.relations.get(connectionId);
      if (await this.host.busy(await connectionSession(this.core, connectionId))) throw new Error('会话仍在运行，请先结束或取消');
      const result = await resetConnectionSession(this.core, connectionId);
      await this.core.deleteRecord('states', objectNotebookReceivedKey(result.previousSessionId, connectionNotebookKey(connectionId))).catch(() => {});
      return result;
    });
  }

  setEnabled(connectionId: string, revision: string, enabled: boolean) {
    if (this.paused) return Promise.reject(new CloudControlError(503, 'Workspace is preparing to sleep'));
    return this.enqueueAdmission(connectionId, async () => {
      if (enabled && this.activate) {
        await this.activate(connectionId, revision, { ready: false });
        return this.relations.get(connectionId);
      }
      return this.relations.update(connectionId, revision, { enabled });
    });
  }

  archive(connectionId: string, revision: string) {
    if (this.paused) return Promise.reject(new CloudControlError(503, 'Workspace is preparing to sleep'));
    return this.enqueueAdmission(connectionId, async () => {
      const relation = await this.relations.archive(connectionId, revision);
      await this.host.archive(await connectionSession(this.core, connectionId));
      return relation;
    });
  }

  restore(connectionId: string, revision: string, enabled = false) {
    if (this.paused) return Promise.reject(new CloudControlError(503, 'Workspace is preparing to sleep'));
    return this.enqueueAdmission(connectionId, async () => {
      const relation = await this.relations.restore(connectionId, revision, enabled);
      await this.host.restore?.(await connectionSession(this.core, connectionId));
      return relation;
    });
  }

  process(connectionId: string, recover = false, incidents: readonly import('./provider-health').RecoveredProviderIncident[] = [], fromWake = false): Promise<{ error: string } | void> {
    if ((this.paused || this.waitingForStart || this.warmingUp) && !this.closed) { this.wake(connectionId, recover, incidents); return Promise.resolve(); }
    return this.enqueueAdmission(connectionId, () => this.deliverLimited(connectionId, recover, incidents, async hold => {
      if (this.paused && !this.closed) { this.wake(connectionId, recover, incidents); return; }
      const relation = await this.relations.get(connectionId);
      const desktop = relation.desktopId
        ? (await this.core.readRecord<import('./core/types').DesktopRecord>('desktops', relation.desktopId))?.value
        : undefined;
      if (relation.archived || desktop?.archived || desktop?.installing) return;
      if (await this.core.readRecord('records', `skill-script-review:${connectionId}`)) await this.reconcileReview(connectionId);
      if (this.host.held && await this.host.held(await connectionSession(this.core, connectionId))) return;
      if (recover && relation.enabled && this.host.recover) {
        const sessionId = await connectionSession(this.core, connectionId);
        try {
          if (await this.host.busy(sessionId)) {
            if (incidents.length) {
              const deferred = this.deferredRecoveries.get(connectionId) ?? new Map();
              for (const item of incidents) deferred.set(JSON.stringify([item.provider,item.outageId]), item);
              this.deferredRecoveries.set(connectionId, deferred);
              if (!await this.host.busy(sessionId)) {
                this.deferredRecoveries.delete(connectionId);
                this.wake(connectionId, true, [...deferred.values()]);
              }
              return;
            }
          } else if (await this.host.recover(connectionId, sessionId, incidents)) {
            if (this.host.waitForTurn) hold(this.host.waitForTurn(sessionId));
            return;
          }
        } catch (error) {
          // Historical recovery is best effort; ordinary delivery retains its own busy/receipt fences.
          if (this.host.waitForTurn) hold(this.host.waitForTurn(sessionId));
          this.onError(error);
        }
      }
      this.clearMergeWake(connectionId);
      const inputs: ConnectionInput[] = [];
      let nextMergeDue = Infinity;
      const scanStartedAt = Date.now();
      type QuietWindow = { dueAt: number; maxDueAt: number };
      type Candidate = { row: RecordSnapshot<SkillConnectionInboxItem>; event?: SkillNodeEvent; dueAt?: number; cooldownDue?: number; quiet?: QuietWindow };
      const candidates: Candidate[] = [];
      for await (const row of this.core.scanRecords<SkillConnectionInboxItem>('records', {
        prefix: 'skill-inbox:', filters: [{ field: 'connectionId', value: connectionId }, { field: 'status', op: 'in', value: ['pending', 'running'] }],
        orderBy: { field: 'receivedAt', direction: 'asc' }, limit: CONNECTION_BATCH_EVENTS,
      })) {
        const event = row.value.status === 'running' || row.value.requestId
          ? undefined
          : (await this.core.readRecord<SkillNodeEvent>('records', `skill-event:${row.value.eventId}`))?.value;
        candidates.push({ row, event });
      }
      const completedHandoffSessions = new Map<string, number>();
      for (const entry of candidates) {
        if (entry.row.value.status === 'pending' && entry.event?.sessionSource?.connectionId === connectionId) {
          const sid = entry.event.sessionSource.sessionId;
          completedHandoffSessions.set(sid, Math.max(completedHandoffSessions.get(sid) ?? 0, entry.row.value.receivedAt));
        }
      }
      // Evaluate handoff and per-(connection, object) merge windows before running scripts or admitting a turn.
      const ready: Candidate[] = [];
      const windowByObject = new Map<string, { cooldownDue: number; dueAt: number }>();
      const quietByEvent = new Map<string, QuietWindow>();
      const connWin = (await this.core.readRecord<{ deliveredAt: number; noopStreak?: number }>('records', this.connectionWindowKey(connectionId)))?.value;
      const streak = connWin?.noopStreak ?? 0;
      const hasScript = Boolean(this.scripts && await this.scripts.find(connectionId).catch(() => undefined));
      const baseMergeMs = this.mergeWindowMs <= 0 ? 0 : hasScript ? Math.min(this.mergeWindowMs, CONNECTION_SCRIPT_MERGE_MS) : this.mergeWindowMs;
      const maxMergeMs = hasScript ? 4 * baseMergeMs : CONNECTION_MAX_MERGE_MS;
      const effectiveWindow = baseMergeMs <= 0 ? 0 : Math.min(maxMergeMs, baseMergeMs * (2 ** streak));
      const applyWindow = effectiveWindow > 0 && (fromWake || streak > 0);
      const lastConnWake = applyWindow ? connWin?.deliveredAt : undefined;
      const connCooldownDue = lastConnWake !== undefined ? lastConnWake + effectiveWindow : 0;
      for (const entry of candidates) {
        const { row, event } = entry;
        const item = row.value;
        if (item.status === 'running' || item.requestId || !event) { ready.push(entry); continue; }
        if (this.acceptsEvent && !await this.acceptsEvent(event, connectionId)) {
          await this.core.writeRecord('records', row.key, { ...item, status: 'completed', usageDeliveryOutcome: 'dropped', error: 'Session event subscription or scope was revoked' }, { expectedRevision: row.revision });
          continue;
        }
        const candidateInput: ConnectionInput = { row, event };
        if (!notificationInput(candidateInput)) { ready.push(entry); continue; }
        const handoffWait = await this.handoffDeadline(connectionId, item, event);
        if (handoffWait !== undefined && Date.now() < handoffWait) {
          nextMergeDue = Math.min(nextMergeDue, handoffWait);
          continue;
        }
        const handoffSession = item.handoff?.sessionId ?? event.handoff?.sessionId;
        const joinedHandoff = Boolean(handoffSession && completedHandoffSessions.has(handoffSession));
        const objectId = item.objectId ?? event.objectId;
        if (event.sessionSource || joinedHandoff) {
          const anchorAt = Math.max(item.receivedAt, handoffSession ? (completedHandoffSessions.get(handoffSession) ?? 0) : 0);
          entry.cooldownDue = connCooldownDue;
          entry.dueAt = Math.max(connCooldownDue, applyWindow ? anchorAt + effectiveWindow : 0);
        } else if (objectId && event.settleMs && event.caller !== 'user' && !handoffSession) {
          const key = JSON.stringify([item.noteId, objectId, event.name]);
          const dueAt = item.receivedAt + event.settleMs;
          let quiet = quietByEvent.get(key);
          if (!quiet || item.receivedAt >= quiet.dueAt) {
            quiet = { dueAt, maxDueAt: item.receivedAt + 3 * event.settleMs };
            quietByEvent.set(key, quiet);
          } else {
            quiet.dueAt = Math.min(quiet.maxDueAt, Math.max(quiet.dueAt, dueAt));
          }
          entry.quiet = quiet;
        } else if (objectId) {
          const objKey = this.objectWindowKey(connectionId, item.noteId, objectId);
          let win = windowByObject.get(objKey);
          if (win === undefined) {
            const last = (await this.core.readRecord<{ deliveredAt: number }>('records', objKey))?.value.deliveredAt;
            const perObjFloor = hasScript ? CONNECTION_SCRIPT_MERGE_MS : CONNECTION_MERGE_MS;
            const cooldownDue = Math.max(connCooldownDue, last !== undefined ? last + Math.max(perObjFloor, effectiveWindow) : 0);
            const initialDue = applyWindow ? item.receivedAt + effectiveWindow : 0;
            win = { cooldownDue, dueAt: Math.max(cooldownDue, initialDue) };
            windowByObject.set(objKey, win);
          }
          entry.cooldownDue = win.cooldownDue;
          entry.dueAt = win.dueAt;
        } else {
          entry.cooldownDue = connCooldownDue;
          entry.dueAt = connCooldownDue;
        }
        ready.push(entry);
      }
      const now = Date.now();
      for (const entry of ready) {
        if (!entry.quiet) continue;
        // An unrelated ready event must never pull an unsettled object into its delivery.
        entry.dueAt = entry.cooldownDue = entry.quiet.dueAt;
      }
      // A receipt written after scanning began must get another scan before a quiet window closes.
      const elapsed = (entry: Candidate, deadline = 0) => deadline <= (entry.quiet ? scanStartedAt : now);
      if (!ready.some(entry => elapsed(entry, entry.dueAt))) {
        for (const entry of ready) {
          if (entry.dueAt !== undefined && !elapsed(entry, entry.dueAt)) {
            nextMergeDue = Math.min(nextMergeDue, entry.dueAt);
          }
        }
        if (Number.isFinite(nextMergeDue)) this.scheduleMergeWake(connectionId, nextMergeDue - Date.now());
        return;
      }
      // Once the connection wakes, include events whose quiet period or cooldown has elapsed.
      const runnable = ready.filter(entry => {
        if (entry.cooldownDue === undefined || elapsed(entry, entry.cooldownDue)) return true;
        nextMergeDue = Math.min(nextMergeDue, entry.cooldownDue);
        return false;
      });
      for (const { row } of runnable) {
        const currentRelation = await this.relations.get(connectionId);
        if (currentRelation.archived) break;
        if (!currentRelation.enabled && row.value.name !== 'user.message') continue;
        const item = row.value;
        if (item.status === 'running') {
          const saved = await this.core.getExecution(executionStepId(`connection-script:${item.id}`, 'dispatch'));
          const record = saved?.value.result as { value?: SkillConnectionTurn; started?: boolean } | undefined;
          if (record?.value && !record.started) {
            const turn = record.value;
            const { turnId: _turn, ...rest } = item;
            await this.core.writeRecord('records', row.key, turn.script?.handoff
              ? { ...rest, status: 'pending', scriptSourceTurnId: turn.id, ...(turn.reviewFingerprint ? { scriptReviewFingerprint: turn.reviewFingerprint } : {}) }
              : { ...item, status: 'completed', deliveredAt: turn.finishedAt ?? Date.now() }, { expectedRevision: row.revision });
          } else {
            // A script can have effects before its final checkpoint. Never replay uncertain work.
            await this.core.writeRecord('records', row.key, { ...item, status: 'unknown', error: '处理记录未能确认完成状态，请查看操作回执' }, { expectedRevision: row.revision });
          }
          continue;
        }
        try {
          // A frozen input is recovered before newer events can join it.
          if (item.requestId) {
            if (inputs.length) break;
            await this.deliver(row, hold, true);
            return;
          }
          const event = (await this.core.readRecord<SkillNodeEvent>('records', `skill-event:${item.eventId}`))?.value;
          if (!event) throw new Error('找不到已保存的事件');
          if (this.acceptsEvent && !await this.acceptsEvent(event, connectionId)) {
            await this.core.writeRecord('records', row.key, {...item, status: 'completed', usageDeliveryOutcome: 'dropped', error: 'Session event subscription or scope was revoked'}, {expectedRevision: row.revision});
            continue;
          }
          const input: ConnectionInput = { row, event };
          // Preserve request boundaries and causal provenance used by nodeAction.
          if (inputs.length && (!notificationInput(input)
            || (!(fromWake && this.mergeWindowMs > 0) && JSON.stringify(effectiveCauseChain(event, connectionId)) !== JSON.stringify(effectiveCauseChain(inputs[0]!.event, connectionId))))) break;
          if (automaticInput(item) && await this.host.busy(await connectionSession(this.core, connectionId))) return;
          let current: { value: SkillConnectionInboxItem; revision: string } = { value: item, revision: row.revision };
          let scriptNote: string | undefined;
          if (this.scripts && !event.sessionSource && event.origin !== 'user' && !item.scriptSourceTurnId && !item.sessionId) {
            const handled = await this.runScript(currentRelation, row.key, current, event);
            if (handled?.done) continue;
            if (handled) { current = handled.inbox; scriptNote = handled.note; }
          }
          input.row = { ...row, ...current };
          if (!scriptNote && item.scriptSourceTurnId) {
            const saved = await this.core.getExecution(executionStepId(`connection-script:${item.id}`, 'dispatch'));
            const turn = (saved?.value.result as { value?: SkillConnectionTurn } | undefined)?.value;
            scriptNote = turn ? this.scriptNote(currentRelation, turn) : 'connection.ts 已有处理记录，请核对 connection.history；不要重做成功或未知结果的写操作。';
          }
          input.scriptNote = scriptNote;
          const proposed = [...inputs, input];
          if (Buffer.byteLength(connectionInputContent(proposed), 'utf8') > CONNECTION_BATCH_BYTES) {
            if (!inputs.length) throw new Error('事件摘要超过连线输入大小限制，请核对原始事件');
            break;
          }
          inputs.push(input);
          if (!notificationInput(input) || inputs.length >= CONNECTION_BATCH_EVENTS) break;
        } catch (error) {
          const current = await this.core.readRecord<SkillConnectionInboxItem>('records', row.key);
          if (current?.value.status === 'pending') await this.core.writeRecord('records', row.key, { ...current.value, error: error instanceof Error ? error.message : String(error) }, { expectedRevision: current.revision });
          this.onError(error);
          // Preserve order; no polling or automatic retry loop on a failed native admission.
          return { error: error instanceof Error ? error.message : String(error) };
        }
      }
      if (Number.isFinite(nextMergeDue)) this.scheduleMergeWake(connectionId, nextMergeDue - Date.now());
      if (!inputs.length) return;
      try {
        if (automaticInput(inputs[0]!.row.value)) await this.maybeRotateIdleSession(connectionId, true);
        const { sessionId } = await this.prepare(connectionId, undefined, true);
        const latest = await this.relations.get(connectionId);
        if (latest.archived || !latest.enabled && automaticInput(inputs[0]!.row.value)) return;
        if (await this.host.held?.(sessionId)) return;
        if (automaticInput(inputs[0]!.row.value) && await this.host.busy(sessionId)) return;
        const first = inputs[0]!, requestId = `connection-event:${first.row.value.id}`;
        const content = first.event.origin === 'user' && typeof first.event.payload === 'string' ? first.event.payload : connectionInputContent(inputs) + backgroundLanguageContext(latest.languageContext);
        // One storage transaction fixes every member and the exact prompt before native admission.
        await this.core.commitRecords(inputs.map((input, index) => ({ table: 'records', key: input.row.key, expectedRevision: input.row.revision,
          value: { ...input.row.value, sessionId, requestId,
            ...(index === 0 ? { delivery: { inboxIds: inputs.map(input => input.row.value.id), content } } : {}) } })));
        await this.deliver((await this.core.readRecord<SkillConnectionInboxItem>('records', first.row.key))!, hold);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const current = await this.core.readRecord<SkillConnectionInboxItem>('records', inputs[0]!.row.key);
        if (current?.value.status === 'pending' && !current.value.requestId && current.value.error !== message) {
          await this.core.writeRecord('records', current.key, { ...current.value, error: message }, { expectedRevision: current.revision });
        }
        this.onError(error);
        return { error: message };
      }
    }));
  }

  /** Recover/send a fixed input using the existing native execution receipt, never a new request. */
  private async deliver(row: RecordSnapshot<SkillConnectionInboxItem>, hold: (work: Promise<void>) => void, reprepare = false) {
    const item = row.value, requestId = item.requestId!, connectionId = item.connectionId;
    if (!requestId.startsWith('connection-event:')) throw new Error('连线投递请求身份无效');
    const leaderId = requestId.slice('connection-event:'.length);
    const leader = leaderId === item.id ? row : (await this.core.readRecord<SkillConnectionInboxItem>('records', `skill-inbox:${leaderId}`))!;
    if (!leader.value.delivery) throw new Error('连线投递缺少固定批次');
    const rows = await Promise.all(leader.value.delivery.inboxIds.map(id => this.core.readRecord<SkillConnectionInboxItem>('records', `skill-inbox:${id}`)));
    if (rows.some(row => !row || row.value.connectionId !== connectionId || row.value.requestId !== requestId || row.value.sessionId !== item.sessionId)) throw new Error('连线投递批次身份不一致');
    const members = rows as RecordSnapshot<SkillConnectionInboxItem>[];
    const sessionId = item.sessionId!;
    try {
      const received = await this.host.receipt(sessionId, requestId);
      if (received) { if (this.host.waitForTurn) hold(this.host.waitForTurn(sessionId, requestId)); await this.delivered(members, received, true); return; }
      if (this.closed || await this.host.held?.(sessionId)) return;
      const relation = await this.relations.get(connectionId);
      if (relation.archived || !relation.enabled && automaticInput(item)) return;
      if (automaticInput(item) && await this.host.busy(sessionId)) return;
      const events = await Promise.all(members.map(row => this.core.readRecord<SkillNodeEvent>('records', `skill-event:${row.value.eventId}`)));
      if (events.some(event => !event)) throw new Error('找不到已保存的事件');
      const accepted = await Promise.all(events.map(event => this.acceptsEvent ? this.acceptsEvent(event!.value, connectionId) : true));
      if (accepted.some(value => !value)) {
        // Native admission always writes its execution receipt first. Only an absent receipt
        // allows a never-started batch to be rebuilt after an unwatch; uncertain work stays fixed.
        if (await this.core.getExecutionReceipt(requestId)) throw new Error('事件订阅已撤销，原投递结果仍待核对');
        await this.core.commitRecords(members.map((row, index) => {
          const { sessionId: _session, requestId: _request, delivery: _delivery, ...rest } = row.value;
          return { table: 'records', key: row.key, expectedRevision: row.revision, value: accepted[index] ? rest
            : { ...rest, status: 'completed', usageDeliveryOutcome: 'dropped', error: 'Session event subscription or scope was revoked' } };
        }));
        this.wake(connectionId);
        return;
      }
      if (automaticInput(item) && this.triggers) {
        const triggerId = `connection-agent:${connectionId}`;
        const label = `连线待处理事件 · ${relation.name}`;
        await this.triggers.configure(triggerId, { kind: 'event', event: 'member.changed' }, { minIntervalMs: 1000, maxRunsPerDay: 100 }, label);
        if (!await this.triggers.isClaimed(triggerId, requestId) && !await this.triggers.claim(triggerId, requestId)) {
          await this.triggers.defer(triggerId, { name: label, agentConnectionId: connectionId });
          return;
        }
      }
      const content = leader.value.delivery.content;
      const workOrigin: WorkOrigin | undefined = relation.defaultFollowUp ? 'default-follow-up' : undefined;
      const userOrigin = !workOrigin && events.every(event => event!.value.origin === 'user');
      const rawSubject = userOrigin
        ? provisionalConversationTitle(content)
        : members.map(row => row.value.objectLabel?.trim()).find(Boolean)
          ?? events.map(event => event!.value.objectLabel?.trim()).find(Boolean);
      const batchTitle = (rawSubject ? provisionalConversationTitle(rawSubject) ?? rawSubject.slice(0, 48) : undefined) ?? relation.name;
      if (reprepare) await this.prepare(connectionId, sessionId, true);
      if (this.closed) return;
      // Subscribe to capacity release before admission can yield: a slot can be freed
      // while the storage worker's capacity rejection is still on its way back.
      this.capacityWaiters.add(connectionId);
      const messageId = await this.host.admit(sessionId, requestId, content, userOrigin ? 'user' : 'background', batchTitle, workOrigin);
      if (this.host.waitForTurn) hold(this.host.waitForTurn(sessionId, requestId));
      this.capacityWaiters.delete(connectionId);
      await this.delivered(members, messageId);
    } catch (error) {
      // A failed acknowledgement can follow a durable native admission.
      // Keep the slot while that original request is still being observed.
      if (this.host.waitForTurn) hold(this.host.waitForTurn(sessionId, requestId));
      const code = errorCode(error);
      if (code === 'execution-capacity' || code === 'execution-receipt-capacity') this.capacityWaiters.add(connectionId);
      else this.capacityWaiters.delete(connectionId);
      const current = await this.core.readRecord<SkillConnectionInboxItem>('records', leader.key);
      if (current?.value.status === 'pending') await this.core.writeRecord('records', current.key, { ...current.value, error: error instanceof Error ? error.message : String(error) }, { expectedRevision: current.revision });
      throw error;
    }
  }

  private async delivered(rows: RecordSnapshot<SkillConnectionInboxItem>[], messageId: string, recover = false) {
    const pending = rows.filter(row => row.value.status !== 'delivered');
    if (!pending.length) return;
    const now = Date.now();
    const windowKeys = new Set<string>();
    for (const row of pending) {
      if (automaticInput(row.value)) {
        windowKeys.add(this.connectionWindowKey(row.value.connectionId));
        if (row.value.objectId) {
          windowKeys.add(this.objectWindowKey(row.value.connectionId, row.value.noteId, row.value.objectId));
        }
      }
    }
    const windowWrites = await Promise.all([...windowKeys].map(async key => {
      const existing = await this.core.readRecord<{ deliveredAt?: number; noopStreak?: number }>('records', key);
      return {
        table: 'records' as const,
        key,
        expectedRevision: existing?.revision ?? null,
        value: { ...existing?.value, deliveredAt: now },
      };
    }));
    await this.core.commitRecords([
      ...pending.map(row => ({ table: 'records' as const, key: row.key, expectedRevision: row.revision,
        value: { ...row.value, status: 'delivered' as const, messageId, deliveredAt: now, error: undefined } })),
      ...windowWrites,
    ]);
    // A native result may arrive before these delivery receipts become durable.
    await this.reconcileReview(pending[0]!.value.connectionId, pending[0]!.value.requestId!);
    // Receipt-only recovery after restart may never emit a new native idle event.
    this.wake(pending[0]!.value.connectionId, recover);
  }

  /**
   * Run the workspace's connection.ts for one member event. SDK step intent is
   * written first: if the host stops mid-run, the item becomes "unknown" and is
   * never replayed. A handoff continues to the Agent with what the script found.
   */
  private scriptNote(relation: { goal: string }, turn: SkillConnectionTurn): string {
    const goalSummary = turn.supervised && relation.goal
      ? `目标：${relation.goal.length > 600 ? `${relation.goal.slice(0, 600)}…` : relation.goal}。`
      : '';
    return `${turn.supervised ? '复核：脚本或成员发生变更，请检查这次脚本处理。' : '脚本交接。'}${goalSummary}`
      + `执行结果：${turn.error ?? turn.summary ?? turn.title ?? turn.status}。`
      + `先读取 connection.history({turnId:${JSON.stringify(turn.id)}}) 的实际调用和结果，以及 connection.event({eventId:${JSON.stringify(turn.eventId)}}) 的完整事件，逐项核对目标。`
      + '需要时修正 connection.ts，修改后的版本重新观察；成功或结果未知的写操作不得重放。';
  }

  private async runScript(relation: { id: string; revision: string; goal: string }, key: string, inbox: { value: SkillConnectionInboxItem; revision: string }, event: SkillNodeEvent)
    : Promise<undefined | { done: true } | { done: false; inbox: { value: SkillConnectionInboxItem; revision: string }; note: string }> {
    const path = await this.scripts!.find(relation.id);
    if (!path) return undefined;
    const item = inbox.value;
    const turnId = createHash('sha256').update(JSON.stringify([item.id, 'connection-script'])).digest('hex');
    const turn: SkillConnectionTurn = { schemaVersion: 1, id: turnId, connectionId: relation.id, inboxId: item.id, eventId: event.id,
      itemKey: event.objectId ?? event.key ?? event.id, ...(event.objectLabel ? { itemLabel: event.objectLabel } : {}), relationRevision: relation.revision,
      skillVersion: 'connection.ts', sessionId: '', requestId: `connection-script:${item.id}`, handler: 'script', script: { path, calls: [] }, status: 'running', startedAt: Date.now() };
    const receipt = executionSteps(this.core, `connection-script:${item.id}`, { connectionId: relation.id, input: turn as unknown as JsonValue });
    const claimed = await this.core.writeRecord('records', key, { ...item, status: 'running', turnId }, { expectedRevision: inbox.revision });
    try {
    const completed = await receipt.step.run('dispatch', async () => {
    let outcome: { status: SkillConnectionTurn['status']; handoff: boolean; summary?: string; title?: string; error?: string; calls: SkillScriptCall[]; review?: ScriptReview };
    let review: ScriptReview | undefined;
    try { review = await this.supervision?.supervise(relation.id, path); }
    catch (error) { this.onError(error); }
    try {
      const run = await this.scripts!.run({ connectionId: relation.id, connectionRevision: relation.revision, path, event });
      outcome = { status: 'completed', handoff: run.result.outcome === 'agent', calls: run.calls, ...(run.result.summary ? { summary: run.result.summary } : {}),
        ...('title' in run.result && run.result.title ? { title: run.result.title } : {}) };
      if (run.result.outcome === 'skipped') outcome.title = `已跳过：${run.result.summary}`.slice(0, 160);
      // Right after the rule or a member changed, success is not trusted yet: the Agent checks it.
      if (review && !outcome.handoff) { outcome.review = review; outcome.handoff = true; }
    } catch (error) {
      outcome = { status: 'failed', handoff: true, error: error instanceof Error ? error.message : String(error), calls: error instanceof ConnectionScriptError ? error.calls : [] };
    }
    return JSON.parse(JSON.stringify({ ...turn, status: outcome.status, script: { path, calls: outcome.calls, ...(outcome.handoff ? { handoff: true } : {}) },
      ...(outcome.review ? { supervised: true, reviewFingerprint: outcome.review.fingerprint } : {}),
      title: outcome.title ?? (outcome.review ? '已处理，交给 Agent 复核' : outcome.handoff ? '交给连线 Agent 处理' : outcome.summary?.split('\n')[0]?.slice(0, 160) ?? 'connection.ts 已处理'),
      ...(outcome.summary ? { summary: outcome.summary } : {}), ...(outcome.error ? { error: outcome.error } : {}), finishedAt: Date.now() })) as import('../sdk/runtime/src/types').JsonValue;
    });
    const result = completed as unknown as SkillConnectionTurn;
    const outcome = { handoff: result.script?.handoff, review: result.supervised, summary: result.summary, error: result.error };
    if (!outcome.handoff) {
      await this.core.writeRecord('records', key, { ...claimed.value, status: 'completed', deliveredAt: Date.now(), error: undefined }, { expectedRevision: claimed.revision });
      return { done: true };
    }
    // The script's turn is settled; the Agent turn is a separate, ordinary admission.
    const { turnId: _turnId, ...rest } = claimed.value;
    const next = await this.core.writeRecord<SkillConnectionInboxItem>('records', key, { ...rest, status: 'pending', scriptSourceTurnId: turnId,
      ...(result.reviewFingerprint ? { scriptReviewFingerprint: result.reviewFingerprint } : {}) }, { expectedRevision: claimed.revision });
    return { done: false, inbox: next, note: this.scriptNote(relation, result) };
    } finally { receipt.release(); }
  }

}
