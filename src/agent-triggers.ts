import { authorizeEffect, externalRpcProposal, refuseEffectInTrial } from './external-actions';
import { RpcError } from './runtime/rpc';
import { createHash } from 'node:crypto';
import type { CoreStore } from './core/store';
import type { AgentTrigger, ScheduleRecord, TriggerDeclaration, TriggerLimits } from './core/types';

export type { AgentTrigger, TriggerDeclaration, TriggerLimits } from './core/types';
export type TriggerSettings = Pick<TriggerDeclaration, 'minIntervalMs' | 'maxRunsPerDay' | 'minSources'>;
const day = (at: number) => new Date(at).toISOString().slice(0, 10);
const valid = (number: number) => Number.isSafeInteger(number) && number >= 0;
const dailyMaximum = (host: number | null, declared?: number | null): number | null => {
  const maximum = Math.min(host ?? Infinity, declared ?? Infinity);
  return Number.isFinite(maximum) ? maximum : null;
};
export function triggerBudget(trigger: AgentTrigger, at: number): AgentTrigger['usage'] | undefined {
  const interval = Math.max(trigger.limits.minIntervalMs, trigger.declaration.minIntervalMs ?? 0);
  const maximum = dailyMaximum(trigger.limits.maxRunsPerDay, trigger.declaration.maxRunsPerDay);
  const usage = trigger.usage;
  const count = usage?.day === day(at) ? usage.count : 0;
  if (maximum !== null && count >= maximum || usage && at - usage.lastAt < interval) return;
  return { day: day(at), count: count + 1, lastAt: at };
}

/** All wake policies live on the existing schedule rows; the existing scheduler is the only timer. */
export class AgentTriggers {
  constructor(private readonly core: CoreStore, private readonly now = Date.now) {}
  async configure(id: string, declaration: TriggerDeclaration, limits: TriggerLimits, name?: string) {
    if (!valid(limits.minIntervalMs) || limits.maxRunsPerDay !== null && !valid(limits.maxRunsPerDay)) throw new Error('Invalid host trigger budget');
    const current = await this.core.getSchedule(id);
    if (!current) {
      try {
        // The interval is display and wake cadence only; the budget gates real
        // runs. Sub-second values render as noise, so keep at least a second.
        await this.core.upsertSchedule(id, { when: { every: 'interval', intervalMs: Math.max(1_000, limits.minIntervalMs) }, target: { name: name ?? id }, paused: false }, { expectedRevision: null });
      } catch (error) {
        if ((error as { code?: string }).code !== 'revision-conflict') throw error;
      }
    }
    const updated = await this.core.updateRecord<ScheduleRecord>('schedules', id, current => {
      if (!current) throw new Error('Trigger disappeared');
      if (current.trigger && (current.trigger.declaration.kind !== declaration.kind || current.trigger.declaration.event !== declaration.event))
        throw new Error('Trigger configuration cannot change its wake source');
      // A row still named after its own id never got a real name; upgrade it.
      const target = name && current.target.name === id ? { ...current.target, name } : current.target;
      return { ...current, target, trigger: { ...current.trigger, declaration: current.trigger?.declaration ?? declaration, limits: current.trigger?.userAuthorized ? current.trigger.limits : limits } };
    });
    return updated.value.trigger!;
  }
  async authorize(id: string, expectedRevision: string, limits: TriggerLimits, caller: import('./application/contracts').Caller) {
    refuseEffectInTrial(caller, 'trigger.authorize');
    await authorizeEffect(this.core, caller.noteId, caller, {proposal:externalRpcProposal(caller.noteId,'trigger.authorize',{id,expectedRevision,limits},'确认自动运行预算')});
    if (!valid(limits.minIntervalMs) || limits.maxRunsPerDay !== null && !valid(limits.maxRunsPerDay)) throw new Error('Invalid host trigger budget');
    const updated = await this.core.updateRecord<ScheduleRecord>('schedules', id, current => {
      if (!current?.trigger) throw new Error('Unknown agent trigger');
      return { ...current, trigger: { ...current.trigger, limits, userAuthorized: true } };
    }, { expectedRevision });
    if (updated.value.trigger?.pending) return this.defer(id, updated.value.target);
    return updated;
  }
  /** Tune only timing and thresholds; admission still intersects the host's authorized limits. */
  async update(id: string, expectedRevision: string, settings: TriggerSettings) {
    for (const [key, value] of Object.entries(settings)) {
      if (!['minIntervalMs', 'maxRunsPerDay', 'minSources'].includes(key)) throw new Error('Trigger settings cannot change authority');
      if (!(key === 'maxRunsPerDay' && value === null) && (typeof value !== 'number' || !valid(value))) throw new Error(`Invalid ${key}`);
    }
    const updated = await this.core.updateRecord<ScheduleRecord>('schedules', id, current => {
      if (!current?.trigger) throw new Error('Unknown agent trigger');
      return { ...current, trigger: { ...current.trigger, declaration: { ...current.trigger.declaration, ...settings } } };
    }, { expectedRevision });
    if (updated.value.trigger?.pending) return this.defer(id, updated.value.target);
    return updated;
  }
  /** The existing scheduler performs this delayed wake; no per-domain timeout is created. */
  async defer(id: string, target: ScheduleRecord['target']) {
    const at = this.now();
    return this.core.updateRecord<ScheduleRecord>('schedules', id, current => {
      if (!current?.trigger) throw new Error('Unknown agent trigger');
      const { trigger } = current, usage = trigger.usage;
      const interval = Math.max(trigger.limits.minIntervalMs, trigger.declaration.minIntervalMs ?? 0);
      const maximum = dailyMaximum(trigger.limits.maxRunsPerDay, trigger.declaration.maxRunsPerDay);
      const tomorrow = Date.parse(day(at)) + 24 * 60 * 60_000;
      const dueAt = Math.max(at + 1, usage ? usage.lastAt + interval : at,
        maximum !== null && usage?.day === day(at) && usage.count >= maximum ? tomorrow : at);
      return { ...current, target, dueAt, trigger: { ...trigger, pending: true } };
    });
  }
  /** One admission for automatic note/object follow-ups, regardless of transport. */
  async admitFollowup(ownerId: string | undefined, requestId: string | undefined): Promise<void> {
    if (!ownerId || !requestId) throw new RpcError('自动续作缺少宿主预算或稳定身份', 'agent-budget-exhausted', { confirmedNotDispatched: true });
    if (await this.core.getExecutionReceipt(requestId)) return;
    const triggerId = `agent-followup:${ownerId}`;
    await this.configure(triggerId, { kind: 'follow-up' }, { minIntervalMs: 0, maxRunsPerDay: 32 }, await this.ownerName(ownerId));
    if (await this.claim(triggerId, requestId)) return;
    if (await this.isClaimed(triggerId, requestId)) throw new Error('自动续作已有预算预约但尚无执行回执，不能确认另一调用是否已派发；请核对原请求');
    throw new RpcError('自动续作预算已用完；请用户确认后继续', 'agent-budget-exhausted', { confirmedNotDispatched: true });
  }
  /** A follow-up row is listed among schedules; name it after its owner, not its trigger id. */
  private async ownerName(ownerId: string): Promise<string | undefined> {
    const prefix = 'connection:';
    try {
      if (ownerId.startsWith(prefix)) {
        const row = await this.core.readRecord<{ name?: unknown }>('connections', decodeURIComponent(ownerId.slice(prefix.length)));
        if (typeof row?.value?.name === 'string') return `自动续作 · ${row.value.name}`;
        return undefined;
      }
      const note = await this.core.getNote(ownerId);
      return note?.value.name ? `自动续作 · ${note.value.name}` : undefined;
    } catch {
      return undefined;
    }
  }
  async isClaimed(id: string, requestId: string): Promise<boolean> {
    const key = `trigger-claim:${createHash('sha256').update(JSON.stringify([id, requestId])).digest('hex')}`;
    return !!await this.core.readRecord('records', key);
  }
  /** Atomic admission plus an enduring request receipt. A lost result can never authorize a repeat. */
  async claim(id: string, requestId: string, sources = Number.MAX_SAFE_INTEGER): Promise<boolean> {
    if (!requestId) throw new Error('Trigger admission requires a durable request ID');
    const receiptKey = `trigger-claim:${createHash('sha256').update(JSON.stringify([id, requestId])).digest('hex')}`;
    for (;;) {
      if (await this.core.readRecord('records', receiptKey)) return false;
      const row = await this.core.getSchedule(id);
      if (!row?.value.trigger || row.value.paused) return false;
      if (sources < (row.value.trigger.declaration.minSources ?? 0)) return false;
      const at = this.now(), usage = triggerBudget(row.value.trigger, at);
      if (!usage) return false;
      try {
        await this.core.commitRecords([
          { table: 'schedules', key: id, expectedRevision: row.revision, value: { ...row.value, trigger: { ...row.value.trigger, usage } } },
          { table: 'records', key: receiptKey, expectedRevision: null, value: { triggerId: id, requestId, admittedAt: at } },
        ]);
        return true;
      } catch (error) {
        if ((error as { code?: string }).code !== 'revision-conflict') throw error;
      }
    }
  }
}
