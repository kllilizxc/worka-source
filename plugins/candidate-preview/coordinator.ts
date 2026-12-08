import {readPreview, mutatePreview, previewCandidates} from './documents';
import {randomUUID, createHash} from 'node:crypto';
import type {PreviewCheck} from '@dsh-workbench/runtime/internal';
import type {PreviewManager} from '../../src/preview';
import {PreviewEngine, projectModule, serviceKey, type CandidateSource, type EngineProgress, type ResolvedPlan} from '../../src/preview/engine';
import {PreviewFailure, asFailure, redact} from '../../src/preview/failure';
import {validateCandidateIdentity, type CandidateInput, type CandidateSpec, type Data, type SurfaceFailure, type SurfaceStatus, type SurfaceStep} from '../../templates/candidate-preview/model';

export type WorkflowContext = import('../../src/domain-ports/preview-workflow').PreviewWorkflowContext;

const HEALTH_INTERVAL = 30_000;
const IDLE_TIMEOUT = 30 * 60_000;
/** Candidates building at once; the rest queue so a “start everything” does not exhaust the machine. */
const MAX_STARTING = 3;
const ALL = '*';
const PREEMPTED = new Error('当前预览优先启动');

type PassReason = {userRequested?: boolean; resetFailures?: boolean; force?: boolean; verify?: string[] | true; planOnly?: boolean; reason?: string};
interface Pass {userRequested?: boolean; starting?: boolean; id: string; controller: AbortController; promise: Promise<void>}

function sourceFingerprint(candidate: CandidateSpec) {
  const {adapter, repos, options, cwd, revision, argv, url, readinessPath} = candidate;
  return createHash('sha256').update(JSON.stringify({adapter, repos, options, cwd, revision, argv, url, readinessPath})).digest('hex').slice(0, 16);
}

export function candidateMatchesFeature(candidate: CandidateSpec, featureId: string) {return Boolean(featureId && candidate.featureId === featureId);}

/**
 * Converges every candidate on its desired state. Commands only change the
 * desired state and schedule a pass; passes are serialized per candidate,
 * re-run on service exits, a periodic health sweep, commands and host
 * start. Status is written here and nowhere else.
 */
export class PreviewCoordinator {
  private readonly contexts = new Map<string, WorkflowContext>();
  private readonly passes = new Map<string, Pass>();
  private readonly queued = new Map<string, PassReason>();
  private readonly runningPlans = new Map<string, {fingerprint: string; source: CandidateSource; plan: ResolvedPlan}>();
  private readonly lastActiveAt = new Map<string, number>();
  private readonly idleNotes = new Set<string>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private timerDeadlines = new Map<string, number>();
  private health?: ReturnType<typeof setInterval>;
  private readonly unwatch?: () => void;
  private closing = false;
  private paused = false;
  private sweeping?: Promise<void>;
  private closePromise?: Promise<void>;
  private starting = 0;
  private readonly waiting: Array<{signal: AbortSignal; ready: () => void}> = [];

  constructor(readonly engine: PreviewEngine, manager?: Pick<PreviewManager, 'watch'>, private readonly now: () => number = Date.now, private readonly idleTimeoutMs = IDLE_TIMEOUT) {
    this.unwatch = manager?.watch(record => {
      if (!record.key.startsWith('svc:') || !['failed', 'stopped'].includes(record.status)) return;
      const [noteId, key] = record.key.slice(4).split('/').map(decodeURIComponent);
      if (noteId && key && !this.passes.has(`${noteId}/${key}`)) this.schedule(noteId, key, {reason: 'service-exit'}, 1_000);
    });
    this.armHealth();
  }

  private armHealth() {
    if (this.closing || this.paused || this.health) return;
    this.health = setInterval(() => void this.sweep(), HEALTH_INTERVAL);
    (this.health as {unref?: () => void}).unref?.();
  }

  pause(): void {
    this.paused = true;
    if (this.health) {
      clearInterval(this.health);
      this.health = undefined;
    }
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
  }

  isIdle(): boolean {
    return this.passes.size === 0
      && this.queued.size === 0
      && !this.sweeping
      && this.waiting.length === 0
      && this.runningPlans.size === 0
      && this.timers.size === 0;
  }

  async parkSnapshot(): Promise<{idle: boolean; nextWakeAt: number | null}> {
    if (this.isIdle()) return {idle: true, nextWakeAt: null};
    let nextWakeAt: number | null = null;
    for (const id of this.queued.keys()) {
      const due = this.timerDeadlines?.get(id) ?? (this.now?.() ?? Date.now());
      if (!Number.isFinite(due)) continue;
      const clamped = Math.max(0, Math.min(Math.trunc(due), Number.MAX_SAFE_INTEGER - 1));
      nextWakeAt = nextWakeAt === null ? clamped : Math.min(nextWakeAt, clamped);
    }
    return {idle: false, nextWakeAt};
  }

  resume(): void {
    if (!this.paused) return;
    this.paused = false;
    if (this.closing) return;
    this.armHealth();
    const now = this.now?.() ?? Date.now();
    for (const id of [...this.queued.keys()]) {
      if (this.passes.has(id) || this.timers.has(id)) continue;
      const slash = id.indexOf('/');
      if (slash < 0) continue;
      const noteId = id.slice(0, slash), key = id.slice(slash + 1);
      const delay = Math.max(0, (this.timerDeadlines?.get(id) ?? now) - now);
      const timer = setTimeout(() => {
        this.timers.delete(id);
        this.timerDeadlines?.delete(id);
        if (!this.paused && !this.closing) void this.drain(noteId, key);
      }, delay);
      (timer as {unref?: () => void}).unref?.();
      this.timers.set(id, timer);
    }
  }

  private touch(noteId: string, key: string) {
    this.idleNotes?.delete(noteId);
    this.lastActiveAt?.set(`${noteId}/${key}`, this.now());
  }

  // ---- state ---------------------------------------------------------------

  private read(ctx: WorkflowContext, key: string) {return ctx.documents.read(db => readPreview(db, key));}
  private mutate<T>(ctx: WorkflowContext, key: string, fn: (data: Data) => T, options?: {quiet?: boolean}): Promise<T> {return mutatePreview(ctx, key, fn, options);}

  private async setStatus(ctx: WorkflowContext, key: string, surfaces: readonly string[], pass: string, patch: Partial<SurfaceStatus> | ((prior: SurfaceStatus | undefined) => Partial<SurfaceStatus>)) {
    await this.mutate(ctx, key, data => {
      const candidate = data.candidates.find(c => c.key === key);
      if (!candidate) return;
      const at = this.now();
      for (const surface of surfaces) {
        const prior = candidate.status?.[surface];
        const next = typeof patch === 'function' ? patch(prior) : patch;
        if (!Object.keys(next).length) continue;
        const phaseChanged = next.phase && next.phase !== prior?.phase;
        candidate.status = {...candidate.status, [surface]: {...prior, ...next, pass, since: phaseChanged || !prior ? at : prior.since, updatedAt: at} as SurfaceStatus};
      }
    });
  }

  // ---- start slots ---------------------------------------------------------

  private preempt(signal: AbortSignal) {
    const active = [...this.passes.values()].filter(pass => pass.starting);
    // One cancellation releases the next slot; rapid clicks only change its recipient.
    if (active.some(pass => pass.controller.signal.reason === PREEMPTED)) return;
    active.find(pass => pass.controller.signal !== signal && !pass.controller.signal.aborted)?.controller.abort(PREEMPTED);
  }

  private async slot(signal: AbortSignal, onWait: () => Promise<void>, foreground = false): Promise<() => void> {
    signal.throwIfAborted();
    if (this.starting >= MAX_STARTING) await onWait();
    // Status persistence yields: a slot may have opened, or stop may have
    // cancelled this pass, before the waiter can be registered.
    signal.throwIfAborted();
    if (this.starting >= MAX_STARTING) {
      await new Promise<void>((resolve, reject) => {
        const waiter = {signal, ready: () => {signal.removeEventListener('abort', abort); resolve();}};
        const abort = () => {const i = this.waiting.indexOf(waiter); if (i >= 0) this.waiting.splice(i, 1); reject(signal.reason);};
        signal.addEventListener('abort', abort, {once: true});
        if (foreground) {this.waiting.unshift(waiter); this.preempt(signal);} else this.waiting.push(waiter);
      });
    } else this.starting++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = this.waiting.shift();
      if (next) next.ready(); else this.starting--;
    };
  }

  // ---- scheduling ----------------------------------------------------------

  private schedule(noteId: string, key: string, reason: PassReason = {}, delay = 0) {
    if (this.closing) return;
    this.idleNotes?.delete(noteId);
    const id = `${noteId}/${key}`;
    const active = this.passes.get(id);
    if (reason.userRequested && reason.reason === 'start' && !reason.force && active && !active.controller.signal.aborted) {
      active.userRequested = true;
      const index = this.waiting.findIndex(waiter => waiter.signal === active.controller.signal);
      if (index >= 0) {this.waiting.unshift(this.waiting.splice(index, 1)[0]!); this.preempt(active.controller.signal);}
      // Selecting an already-starting candidate changes priority, not work.
      return;
    }
    const merged = this.queued.get(id);
    const verify = reason.verify === true || merged?.verify === true ? true
      : reason.verify || merged?.verify ? [...(Array.isArray(merged?.verify) ? merged.verify : []), ...(Array.isArray(reason.verify) ? reason.verify : [])] : undefined;
    this.queued.set(id, {userRequested: reason.userRequested || merged?.userRequested, resetFailures: reason.resetFailures || merged?.resetFailures, force: reason.force || merged?.force, planOnly: (merged ? merged.planOnly : true) && reason.planOnly, verify, reason: reason.reason ?? merged?.reason});
    const existing = this.timers.get(id);
    if (existing) clearTimeout(existing);
    this.timers.delete(id);
    (this.timerDeadlines ??= new Map()).set(id, (this.now?.() ?? Date.now()) + delay);
    if (this.paused) return;
    const timer = setTimeout(() => {this.timers.delete(id); this.timerDeadlines?.delete(id); if (!this.paused && !this.closing) void this.drain(noteId, key);}, delay);
    (timer as {unref?: () => void}).unref?.();
    this.timers.set(id, timer);
  }

  private async drain(noteId: string, key: string): Promise<void> {
    const id = `${noteId}/${key}`;
    if (this.closing || this.passes.has(id)) return;
    const reason = this.queued.get(id);
    const ctx = this.contexts.get(noteId);
    if (!reason || !ctx) {
      this.queued.delete(id);
      this.timerDeadlines?.delete(id);
      return;
    }
    this.queued.delete(id);
    this.timerDeadlines?.delete(id);
    const pass: Pass = {userRequested: reason.userRequested, id: randomUUID(), controller: new AbortController(), promise: Promise.resolve()};
    this.passes.set(id, pass);
    pass.promise = this.reconcile(ctx, key, pass, reason).catch(error => console.error('[preview] reconcile failed', error)).finally(() => {
      if (this.passes.get(id) === pass) this.passes.delete(id);
      if (this.queued.has(id) && !this.paused && !this.closing) void this.drain(noteId, key);
    });
    await pass.promise;
  }

  /** Waits until the candidate has no pass running or queued. */
  private async settle(noteId: string, key: string) {
    const id = `${noteId}/${key}`;
    while (this.passes.has(id) || this.queued.has(id)) {
      const timer = this.timers.get(id);
      if (timer) {clearTimeout(timer); this.timers.delete(id); this.timerDeadlines?.delete(id);}
      if (!this.passes.has(id)) await this.drain(noteId, key);
      else await this.passes.get(id)!.promise;
    }
  }

  private sweep(): Promise<void> {
    if (this.closing || this.paused) return Promise.resolve();
    if (!this.sweeping) this.sweeping = this.scanHealth().finally(() => {this.sweeping = undefined;});
    return this.sweeping;
  }

  private async scanHealth() {
    for (const [noteId, ctx] of this.contexts) {
      if (this.closing) return;
      const prefix = `${noteId}/`;
      const hasInMemoryWork = [...this.passes.keys(), ...this.queued.keys(), ...this.runningPlans.keys()].some(id => id.startsWith(prefix));
      if (this.idleNotes.has(noteId) && !hasInMemoryWork) continue;
      try {
      if (this.closing) return;
      let hasActiveCandidate = false;
      for await (const candidate of previewCandidates(ctx)) {
        const id = `${noteId}/${candidate.key}`;
        const desired = candidate.desired ?? {};
        const wantsRunning = Object.values(desired).includes('running');
        const statuses = Object.values(candidate.status ?? {});
        const anyLivePhase = statuses.some(s => !['stopped', 'failed'].includes(s.phase));
        if (wantsRunning || anyLivePhase) hasActiveCandidate = true;
        if (this.passes.has(id) || this.queued.has(id)) continue;
        if (wantsRunning) {
          const last = this.lastActiveAt.get(id);
          if (last === undefined) {
            this.lastActiveAt.set(id, this.now());
          } else if (this.idleTimeoutMs > 0 && this.now() - last >= this.idleTimeoutMs) {
            const transitional = statuses.some(s => ['queued', 'preparing', 'starting', 'verifying', 'stopping'].includes(s.phase));
            if (!transitional) {
              await this.desire(ctx, candidate.key, undefined, 'stopped', {reason: 'idle'});
              continue;
            }
          }
        } else {
          this.lastActiveAt.delete(id);
        }
        const needsInspection = Object.entries(candidate.status ?? {}).some(([name, s]) =>
          s.phase === 'ready' && (desired[name] ?? desired[ALL]) === 'running');
        if (!needsInspection) continue;
        // Inspect the launched service closure, without executing project setup again.
        this.schedule(noteId, candidate.key, {reason: 'health'});
      }
      if (!hasActiveCandidate && !hasInMemoryWork) this.idleNotes.add(noteId);
      else this.idleNotes.delete(noteId);
      } catch (error) {console.error('[preview] health observation failed', error);}
    }
  }

  // ---- commands ------------------------------------------------------------

  /** Hand one note to the shared desk without leaving a native reconciler
   * watching the shared service's UI projection. */
  async detach(noteId:string) {
    if(!this.contexts.has(noteId))return;
    this.contexts.delete(noteId);
    this.idleNotes.delete(noteId);
    for(const id of this.lastActiveAt.keys())if(id.startsWith(noteId+'/'))this.lastActiveAt.delete(id);
    for(const [id,timer] of this.timers)if(id.startsWith(noteId+'/')){clearTimeout(timer);this.timers.delete(id);this.timerDeadlines.delete(id);this.queued.delete(id);}
    for(const id of [...this.queued.keys()])if(id.startsWith(noteId+'/')){this.queued.delete(id);this.timerDeadlines.delete(id);}
    const passes=[...this.passes].filter(([id])=>id.startsWith(noteId+'/'));
    for(const [,pass] of passes)pass.controller.abort(Error('预览交接到共享服务'));
    await Promise.allSettled(passes.map(([,pass])=>pass.promise));
    if(this.sweeping)await this.sweeping;
    for(const [id,entry] of this.runningPlans)if(id.startsWith(noteId+'/')){await this.engine.stop(noteId,entry.source.key,entry.plan,[],true);this.runningPlans.delete(id);}
  }

  async command(name: string, input: any, ctx: WorkflowContext): Promise<any> {
    if (this.closing) throw Error('预览宿主正在关闭');
    this.contexts.set(ctx.note.id, ctx);
    const key = typeof input?.key === 'string' ? input.key.trim() : '';
    switch (name) {
      case 'receive': return this.receive(input, ctx);
      case 'lan': throw Error('局域网分享需要配置独立预览台 previewDesk 共享服务');
      case 'rename': return this.rename(ctx, input);
      case 'start': return this.desire(ctx, key, input.surface, 'running', {userRequested: ctx.caller.kind === 'user', force: input.restart === true, reason: 'start'});
      case 'stop': return this.desire(ctx, key, input.surface, 'stopped', {reason: 'stop'});
      case 'verify': case 'check': return this.requireCandidate(ctx, key).then(() => {this.touch(ctx.note.id, key); this.schedule(ctx.note.id, key, {userRequested: ctx.caller.kind === 'user', resetFailures: true, verify: input.surface ? [input.surface] : true, reason: name}); return {accepted: true};});
      case 'describe': return this.requireCandidate(ctx, key).then(() => {this.schedule(ctx.note.id, key, {planOnly: true}); return {accepted: true};});
      case 'refresh': return this.refresh(ctx);
      case 'archive': return this.archive(key, ctx);
      case 'archiveByFeature': return this.archiveByFeature(input, ctx);
      case 'restore': return this.restore(key, ctx);
      case 'forget': return this.forget(key, ctx);
      case 'attach': return this.attach(key, input.attached !== false, ctx);
      default: throw Error('未知预览命令');
    }
  }

  private async requireCandidate(ctx: WorkflowContext, key: string) {
    const candidate = (await this.read(ctx, key)).candidates.find(c => c.key === key);
    if (!candidate) throw Error('找不到预览候选');
    return candidate;
  }

  private async receive(input: CandidateInput & {operation?: string; originNoteId?: string; delegationId?: string}, ctx: WorkflowContext) {
    if (input?.operation) {
      const candidate = await this.requireCandidate(ctx, input.key);
      if (candidate.originNoteId !== input.originNoteId || candidate.delegationId !== input.delegationId) throw Error('预览控制来源与候选不匹配');
      if (input.operation === 'stop') return this.desire(ctx, input.key, undefined, 'stopped', {reason: 'stop'});
      if (input.operation === 'restart') return this.desire(ctx, input.key, undefined, 'running', {userRequested: ctx.caller.kind === 'user', force: true, reason: 'restart'});
      throw Error('未知预览控制操作');
    }
    validateCandidateIdentity(input);
    const text = (value: unknown) => typeof value === 'string' && value.trim() ? value.trim() : undefined;
    const incoming: CandidateSpec = {
      key: input.key.trim(), receivedAt: this.now(),
      ...Object.fromEntries(Object.entries({title: text(input.title), originNoteId: text(input.originNoteId), delegationId: text(input.delegationId), featureId: text(input.featureId), adapter: text(input.adapter), cwd: text(input.cwd), revision: text(input.revision), url: text(input.url), readinessPath: text(input.readinessPath)}).filter(([, v]) => v)),
      ...(input.repos && typeof input.repos === 'object' ? {repos: input.repos} : {}),
      ...(input.options && typeof input.options === 'object' ? {options: input.options} : {}),
      ...(Array.isArray(input.argv) && input.argv.length ? {argv: input.argv.filter((a): a is string => typeof a === 'string' && Boolean(a.trim()))} : {}),
      ...(input.embed === true ? {embed: true} : {}),
    };
    if (!incoming.adapter) throw Error('候选需要 v3 preview.config.mjs；使用框架服务预设声明命令、隔离和验收 hook');
    if (!incoming.repos) throw Error('候选需要明确的 repos 仓库角色和完整提交');
    const project = projectModule(incoming.adapter, incoming.cwd);
    if (!project.endsWith('.config.mjs') || (await this.engine.projectInfo(project)).version !== 3) throw Error('候选需要 v3 preview.config.mjs，声明 isolation 和 verify hook');
    const result = await this.mutate(ctx, incoming.key, data => {
      const previous = data.candidates.find(c => c.key === incoming.key) ?? data.archivedCandidates?.find(c => c.key === incoming.key);
      if (previous?.delegationId && previous.delegationId !== incoming.delegationId || previous?.originNoteId && previous.originNoteId !== incoming.originNoteId) throw Error('候选 key 已属于不同来源委托');
      if (previous && !previous.delegationId && incoming.delegationId) throw Error('候选 key 已被独立登记的候选占用');
      const merged: CandidateSpec = {
        ...incoming,
        title: incoming.title ?? previous?.title,
        featureId: incoming.featureId ?? previous?.featureId,
        desired: previous?.desired,
        surfaces: previous?.surfaces,
        status: previous?.status,
      };
      const changed = !previous || sourceFingerprint(previous) !== sourceFingerprint(merged);
      if (input.start) merged.desired = {[ALL]: 'running'};
      data.candidates = [merged, ...data.candidates.filter(c => c.key !== merged.key)];
      data.archivedCandidates = (data.archivedCandidates ?? []).filter(c => c.key !== merged.key);
      return {changed, wants: Object.values(merged.desired ?? {}).includes('running')};
    });
    if (result.wants) this.touch(ctx.note.id, incoming.key);
    this.schedule(ctx.note.id, incoming.key, result.wants ? {userRequested: ctx.caller.kind === 'user' && input.start === true, force: result.changed || input.start === true, resetFailures: result.changed || input.start === true, reason: 'receive'} : {planOnly: true, resetFailures: result.changed});
    return {candidate: {key: incoming.key}, accepted: true, startRequested: input.start === true, started: false};
  }

  private async desire(ctx: WorkflowContext, key: string, surface: string | undefined, state: 'running' | 'stopped', reason: PassReason) {
    await this.mutate(ctx, key, data => {
      const candidate = data.candidates.find(c => c.key === key);
      if (!candidate) throw Error('找不到预览候选');
      candidate.desired = {[ALL]: state};
    }, {quiet: reason.reason === 'idle'});
    if (state === 'running') this.touch(ctx.note.id, key);
    else this.lastActiveAt?.delete(`${ctx.note.id}/${key}`);
    // A stop preempts a start that is still in flight.
    if (state === 'stopped') this.passes.get(`${ctx.note.id}/${key}`)?.controller.abort(Error('用户停止'));
    this.schedule(ctx.note.id, key, {...reason, resetFailures: true});
    return {accepted: true, key, desired: state};
  }

  private async rename(ctx: WorkflowContext, input: {key?:string; originNoteId?:string; delegationId?:string; title:string}) {
    let renamed = 0;
    const apply = async (key: string) => this.mutate(ctx, key, data => {
      let count = 0;
      for (const candidate of [...data.candidates, ...data.archivedCandidates ?? []])
        if ((input.key ? candidate.key === input.key : candidate.originNoteId === input.originNoteId && candidate.delegationId === input.delegationId) && candidate.title !== input.title) {candidate.title = input.title; count++;}
      return count;
    });
    if (input.key) renamed = await apply(input.key);
    else for (const archived of [false, true]) for await (const candidate of previewCandidates(ctx, archived))
      if (candidate.originNoteId === input.originNoteId && candidate.delegationId === input.delegationId) renamed += await apply(candidate.key);
    return {renamed};
  }

  private async refresh(ctx: WorkflowContext) {
    this.idleNotes.delete(ctx.note.id);
    let count = 0;
    for await (const candidate of previewCandidates(ctx)) {
      count++;
      const wants = Object.values(candidate.desired ?? {}).includes('running');
      if (wants && !this.lastActiveAt.has(`${ctx.note.id}/${candidate.key}`)) this.lastActiveAt.set(`${ctx.note.id}/${candidate.key}`, this.now());
      if (wants || Object.values(candidate.status ?? {}).some(s => !['stopped', 'failed'].includes(s.phase))) this.schedule(ctx.note.id, candidate.key, {reason: 'refresh'});
    }
    return {count};
  }

  private async archive(key: string, ctx: WorkflowContext) {
    const current = await this.read(ctx, key);
    const candidate = current.candidates.find(c => c.key === key);
    if (!candidate) return current.archivedCandidates?.some(c => c.key === key)
      ? {archived: true, key}
      : {archived: false, reason: '候选不存在'};
    await this.desire(ctx, key, undefined, 'stopped', {reason: 'archive'});
    await this.settle(ctx.note.id, key);
    const stopped = await this.requireCandidate(ctx, key);
    if (Object.values(stopped.status ?? {}).some(s => s.phase !== 'stopped')) return {archived: false, reason: '停止未完成，保留候选及清理证据'};
    await this.mutate(ctx, key, data => {
      const current = data.candidates.find(c => c.key === key);
      if (!current) return;
      data.candidates = data.candidates.filter(c => c.key !== key);
      data.archivedCandidates = [{...current, desired: {[ALL]: 'stopped'}}, ...(data.archivedCandidates ?? []).filter(c => c.key !== key)];
      data.attached = data.attached.filter(item => item !== key && !item.startsWith(key + ':'));
    });
    return {archived: true, key};
  }

  private async archiveByFeature(input: {featureId?: string}, ctx: WorkflowContext) {
    const featureId = input?.featureId?.trim();
    if (!featureId) throw Error('归档预览需要明确的 featureId');
    const matched: string[] = [], skipped: string[] = [];
    for await (const candidate of previewCandidates(ctx)) {
      if (candidateMatchesFeature(candidate, featureId)) {
        const result = await this.archive(candidate.key, ctx);
        if (!result.archived) throw Error(`候选 ${candidate.key} 归档失败：${result.reason ?? '归档未完成'}`);
        matched.push(candidate.key);
      }
      else skipped.push(candidate.key);
    }
    return {accepted: true, matched, skipped};
  }

  private async restore(key: string, ctx: WorkflowContext) {
    this.idleNotes.delete(ctx.note.id);
    return this.mutate(ctx, key, data => {
      const archived = data.archivedCandidates?.find(c => c.key === key);
      if (!archived) return {restored: false, reason: '归档列表中没有该候选'};
      data.archivedCandidates = data.archivedCandidates!.filter(c => c.key !== key);
      if (!data.candidates.some(c => c.key === key)) data.candidates = [archived, ...data.candidates];
      return {restored: true, key};
    });
  }

  private async forget(key: string, ctx: WorkflowContext) {
    this.lastActiveAt.delete(`${ctx.note.id}/${key}`);
    const data = await this.read(ctx, key);
    if (data.candidates.some(c => c.key === key)) return {removed: false, reason: '候选仍在活跃列表：先归档，再在已归档区彻底删除'};
    const archived = data.archivedCandidates?.find(c => c.key === key);
    if (!archived) return {removed: false, reason: '归档列表中没有该候选'};
    await this.engine.stop(ctx.note.id, key, undefined, []);
    const source = await PreviewEngine.sourceOf(archived).catch(() => undefined);
    await this.engine.removeWorkspaces(ctx.note.id, key, source?.repos ?? archived.repos ?? {}).catch(() => undefined);
    await this.mutate(ctx, key, current => {current.archivedCandidates = (current.archivedCandidates ?? []).filter(c => c.key !== key); current.attached = current.attached.filter(item => item !== key);});
    return {removed: true};
  }

  private async attach(key: string, on: boolean, ctx: WorkflowContext) {
    if (on) this.touch(ctx.note.id, key);
    await this.mutate(ctx, key, data => {const keys = new Set(data.attached); if (on) keys.add(key); else keys.delete(key); data.attached = [...keys];});
    return {key, attached: on};
  }

  // ---- reconcile -----------------------------------------------------------

  private async reconcile(ctx: WorkflowContext, key: string, pass: Pass, reason: PassReason) {
    const noteId = ctx.note.id;
    const candidate = (await this.read(ctx, key)).candidates.find(c => c.key === key);
    if (!candidate) {await this.engine.stop(noteId, key, undefined, []); return;}
    const desired = candidate.desired ?? {};
    const wantsAny = Object.values(desired).includes('running');
    const signal = pass.controller.signal;
    // Only an explicit command/source change resets failures. Automatic passes
    // own healthy and interrupted entries, never another repair grant.
    const owns = (name: string) => reason.resetFailures || candidate.status?.[name]?.phase !== 'failed';
    const owned = (names: string[]) => names.filter(owns);
    const entries = Object.keys(candidate.status ?? {});
    if (!reason.resetFailures && !reason.planOnly && entries.length && !owned(entries).length) return;
    if (!wantsAny && !reason.planOnly && reason.verify === undefined) {
      this.runningPlans.delete(`${noteId}/${key}`);
      this.lastActiveAt.delete(`${noteId}/${key}`);
      const names = owned(Object.keys(candidate.status ?? {}));
      const live = names.filter(name => candidate.status![name].phase !== 'stopped');
      if (live.length) await this.setStatus(ctx, key, live, pass.id, {phase: 'stopping', message: '正在停止'});
      try {
        await this.engine.stop(noteId, key, undefined, []);
      } catch (error) {
        await this.fail(ctx, candidate, names.length ? names : [''], pass, asFailure(error, 'stop'), {});
        return;
      }
      if (names.length) await this.setStatus(ctx, key, names, pass.id, {phase: 'stopped', message: undefined, steps: undefined, failure: undefined, verified: undefined});
      return;
    }
    let plan: ResolvedPlan | undefined;
    let source: CandidateSource | undefined;
    const initial = Object.keys(candidate.status ?? {}).length ? Object.keys(candidate.status!) : (candidate.surfaces?.map(s => s.name) ?? ['']);
    const running = (names: string[]) => names.filter(name => (desired[name] ?? desired[ALL]) === 'running');
    const inspected = (names: string[]) => owned(running(names));
    if (!reason.resetFailures && !reason.planOnly && !inspected(initial).length) return;
    const steps: SurfaceStep[] = [];
    const progress = (targets: string[]): EngineProgress => async event => {
      const existing = steps.find(s => s.id === event.step);
      if (existing) {existing.state = event.state; existing.detail = event.detail;}
      else steps.push({id: event.step, label: event.label, state: event.state, detail: event.detail});
      await this.setStatus(ctx, key, targets, pass.id, {steps: steps.map(s => ({...s})), message: event.state === 'running' ? event.label : undefined});
    };
    const fingerprint = sourceFingerprint(candidate);
    let release = () => {};
    try {
      const pending = inspected(initial);
      // A ready surface keeps its status until this pass actually has work for it.
      if (pending.length && !reason.planOnly) await this.setStatus(ctx, key, pending, pass.id, prior => prior?.phase === 'ready' && !reason.force ? {}
        : {phase: 'queued', message: '等待启动', failure: undefined});
      const launched = this.runningPlans.get(`${noteId}/${key}`);
      if ((reason.reason === 'health' || reason.reason === 'service-exit') && !reason.force && launched?.fingerprint === fingerprint) {
        plan = launched.plan;
        source = launched.source;
      } else {
        source = await PreviewEngine.sourceOf(candidate);
        plan = await this.engine.plan(noteId, source, {materialize: wantsAny || reason.verify !== undefined, signal});
        this.runningPlans.set(`${noteId}/${key}`, {fingerprint, source, plan});
      }
      const surfaces = plan.surfaces.map(s => ({name: s.name, ...(s.title ? {title: s.title} : {}), url: plan!.materialized ? s.url : ''}));
      const known = new Set(surfaces.map(s => s.name));
      await this.mutate(ctx, key, data => {
        const c = data.candidates.find(item => item.key === key);
        if (!c) return;
        c.surfaces = surfaces;
        // Drop obsolete placeholders without discarding an independent grant
        // just because an automatic plan omits its dynamic surface.
        if (c.status) c.status = Object.fromEntries(Object.entries(c.status).filter(([name]) => known.has(name) || !owns(name)));
        if (c.desired) c.desired = Object.fromEntries(Object.entries(c.desired).filter(([name]) => name === ALL || known.has(name) || !owns(name)));
      });
      if (reason.planOnly && !wantsAny) return;
      const targets = running(plan.surfaces.map(s => s.name));
      const others = owned(plan.surfaces.map(s => s.name).filter(name => !targets.includes(name)));
      await this.engine.stop(noteId, key, plan, targets);
      if (others.length) await this.setStatus(ctx, key, others, pass.id, prior => prior?.phase === 'stopped' ? {} : {phase: 'stopped', message: undefined, steps: undefined, failure: undefined, verified: undefined});
      if (!targets.length) return;
      const records = await this.engine.records(noteId, key);
      const statusNow = (await this.read(ctx, key)).candidates.find(c => c.key === key)?.status ?? {};
      // A failed surface stays terminal; only an explicit
      // or owner-driven pass (force) starts it again, so failures never loop.
      const work = owned(targets).filter(name => {
        const current = statusNow[name];
        if (reason.force) return true;
        if (current?.phase === 'failed') return false;
        return current?.phase !== 'ready' || !this.engine.healthy(plan!, [name], records);
      });
      const verifyOnly = reason.verify === true ? targets : (reason.verify ?? []).filter(name => targets.includes(name));
      const urlOf = (name: string) => plan!.surfaces.find(s => s.name === name)!.url;
      const idle = owned(targets.filter(name => !work.includes(name) && statusNow[name]?.message));
      if (idle.length) await this.setStatus(ctx, key, idle, pass.id, {message: undefined});
      for (const name of targets.filter(name => !work.includes(name) && statusNow[name]?.phase === 'ready' && statusNow[name]?.url !== urlOf(name))) {
        await this.setStatus(ctx, key, [name], pass.id, {url: urlOf(name)});
      }
      if (work.length && (reason.reason === 'health' || reason.reason === 'service-exit') && !reason.force) {
        throw new PreviewFailure('预览服务已停止或运行状态发生变化：' + work.join('、'), {owner: 'framework', step: 'runtime'});
      }
      if (work.length) {
        steps.length = 0;
        const releaseSlot = await this.slot(signal, () => this.setStatus(ctx, key, work, pass.id, {phase: 'queued', message: '排队中：其他预览正在启动', url: undefined}), pass.userRequested === true);
        pass.starting = true;
        release = () => {pass.starting = false; releaseSlot();};
        await this.setStatus(ctx, key, work, pass.id, {phase: 'preparing', message: '检查启动条件', url: undefined, verified: undefined, logDir: `${plan.context.runtimeDir}/logs`});
        const checks = await this.engine.check(plan, signal);
        const failed = checks.filter(c => !c.ok);
        if (failed.length) {
          const owner = failed.some(c => c.owner === 'user') ? 'user' : 'project';
          throw new PreviewFailure('启动条件未满足：' + failed.map(c => `${c.name}${c.detail ? `（${c.detail}${c.fix ? `；处理：${c.fix}` : ''}）` : ''}`).join('；'), {owner, step: 'check'});
        }
        await this.engine.prepare(plan, progress(work), signal);
        signal.throwIfAborted();
        await this.setStatus(ctx, key, work, pass.id, {phase: 'starting', message: '启动服务'});
        await this.engine.start(plan, work, progress(work), signal);
        await this.mutate(ctx, key, data => {
          const current = data.candidates.find(c => c.key === key);
          if (current) current.surfaces = plan!.surfaces.map(s => ({name: s.name, ...(s.title ? {title: s.title} : {}), url: s.url}));
        });
        release();
        this.touch(noteId, key);
        for (const name of work) await this.setStatus(ctx, key, [name], pass.id, {phase: 'ready', url: urlOf(name), source: fingerprint, message: undefined, failure: undefined});
      }
      const toVerify = plan.verifies ? [...new Set([...work, ...verifyOnly])] : [];
      const rejected: {name: string; checks: PreviewCheck[]}[] = [];
      for (const name of toVerify) {
        signal.throwIfAborted();
        await this.setStatus(ctx, key, [name], pass.id, {phase: 'ready', message: '执行项目检查', url: urlOf(name)});
        const checks: PreviewCheck[] = await this.engine.verify(plan, name, signal).catch(error => {signal.throwIfAborted(); return [{name: 'verify', ok: false, detail: String(asFailure(error).message)}];});
        signal.throwIfAborted();
        if (checks.length > 0 && checks.every(c => c.ok)) {
          await this.setStatus(ctx, key, [name], pass.id, {phase: 'ready', verified: {ok: true, checks, at: this.now()}, failure: undefined, message: undefined, url: urlOf(name), source: fingerprint});
        } else rejected.push({name, checks});
      }
      // One failed pass is one failure for the owner, whatever number of surfaces it touched.
      if (rejected.length) {
        const failed = rejected.flatMap(r => r.checks.filter(c => !c.ok));
        const detail = [...new Set(failed.map(c => `${c.name}${c.detail ? `（${c.detail}）` : ''}`))].join('；');
        const failure = new PreviewFailure(`项目检查未通过（${rejected.map(r => r.name || '页面').join('、')}）：${detail}`, {owner: failed.some(c => c.owner === 'user') ? 'user' : 'project', step: 'verify'});
        for (const r of rejected) await this.setStatus(ctx, key, [r.name], pass.id, {verified: {ok: false, checks: r.checks, at: this.now()}, url: urlOf(r.name), source: fingerprint});
        await this.fail(ctx, candidate, rejected.map(r => r.name), pass, failure, {});
      }
    } catch (error) {
      release();
      if (signal.aborted) {
        if (signal.reason === PREEMPTED && !this.closing && !this.queued.has(`${noteId}/${key}`)) {
          this.schedule(noteId, key, {...reason, userRequested: false, reason: 'resume'});
        }
        return;
      }
      let failure = asFailure(error);
      const surfaces = inspected(plan ? plan.surfaces.map(s => s.name) : initial);
      // Keep failed containers and diagnostics until an explicit restart or stop.
      const affected = surfaces.length ? surfaces : owned(initial);
      if (affected.length) await this.fail(ctx, candidate, affected, pass, failure, {});
    }
  }

  private async fail(ctx: WorkflowContext, candidate: CandidateSpec, surfaces: string[], pass: Pass, error: PreviewFailure, extra: Partial<SurfaceStatus>) {
    const failure: SurfaceFailure = {
      message: redact(error.message), owner: error.owner, step: error.step,
      ...(error.log ? {log: redact(error.log).slice(-6000)} : {}), attempts: 1,
      at: this.now(),
    };
    await this.setStatus(ctx, candidate.key, surfaces, pass.id, {phase: 'failed', failure, message: undefined, ...extra});
  }

  close(options: {release?: boolean} = {}): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closing = true;
    if (this.health) { clearInterval(this.health); this.health = undefined; }
    this.unwatch?.();
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    this.timerDeadlines.clear();
    this.queued.clear();
    for (const pass of this.passes.values()) pass.controller.abort(Error('宿主关闭'));
    this.closePromise = (async () => {
      await Promise.allSettled([...(this.sweeping ? [this.sweeping] : []), ...[...this.passes.values()].map(p => p.promise)]);
      // Native processes are released; Docker containers survive host shutdown.
      // Tests of abrupt owner loss opt out because a crash cannot execute cleanup.
      if (options.release === false) return;
      const results = await Promise.allSettled([...this.contexts].map(async ([noteId, ctx]) => {
        const errors: unknown[] = [];
        for (const archived of [false, true]) for await (const c of previewCandidates(ctx, archived)) {
          try {
            await this.engine.stop(noteId, c.key, undefined, [], true);
            if ((await this.engine.records(noteId, c.key)).length) continue;
            await this.mutate(ctx, c.key, current => {
              const candidate = [...current.candidates, ...(current.archivedCandidates ?? [])].find(item => item.key === c.key);
              if (!candidate) return;
              for (const surface of candidate.surfaces ?? []) surface.url = '';
              for (const status of Object.values(candidate.status ?? {})) delete status.url;
            }, {quiet: true});
          } catch (error) {errors.push(error);}
        }
        if (errors.length) throw new AggregateError(errors, '预览资源未完全释放');
      }));
      const failed = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
      if (failed.length) throw new AggregateError(failed.map(r => r.reason), '预览关闭清理失败；保留清理回执');
    })();
    return this.closePromise;
  }
}

export {serviceKey};
