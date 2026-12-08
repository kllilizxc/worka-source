/** Host lifecycle receipts are local and content-free, not inferred from chat history. */
import { randomUUID } from 'node:crypto';
import type { CoreStore } from './core/store';
import type { UsageEvent, UsageHistoryContext } from './usage-history-contract';

export const HOST_HISTORY_PREFIX = 'usage-host:';
export const HOST_HISTORY_KEEP_MS = 30 * 86_400_000;
export const USAGE_HOST_HEARTBEAT_MS = 5 * 60_000;
const platforms = new Set(['darwin', 'win32', 'linux']);
const reasons = new Set(['quit', 'restart', 'update', 'crash', 'signal', 'unknown']);

export interface UsageHostRecord {
  id: string;
  startedAt: number;
  lastAliveAt?: number;
  stoppedAt?: number;
  reason?: 'quit' | 'restart' | 'update' | 'crash' | 'signal' | 'unknown';
  inferredStop?: boolean;
  versionMajor?: number;
  versionMinor?: number;
  versionPatch?: number;
  platform: 'darwin' | 'win32' | 'linux' | 'other';
  desktop: boolean;
  buildId?: string;
}
const safeAt = (n: unknown): n is number => Number.isSafeInteger(n) && typeof n === 'number' && n >= 0;

export function usageVersion(version: unknown): Pick<UsageHostRecord, 'versionMajor' | 'versionMinor' | 'versionPatch'> {
  if (typeof version !== 'string') return {};
  const match = /^(\d+)\.(\d+)\.(\d+)(?:$|[-+])/.exec(version);
  if (!match) return {};
  const values = match.slice(1,4).map(Number);
  return values.every(safeAt) ? {versionMajor:values[0], versionMinor:values[1], versionPatch:values[2]} : {};
}

function hasVersion(v: Pick<UsageHostRecord, 'versionMajor' | 'versionMinor' | 'versionPatch'>): boolean {
  return safeAt(v.versionMajor) && safeAt(v.versionMinor) && safeAt(v.versionPatch);
}

function sameVersion(
  a: Pick<UsageHostRecord, 'versionMajor' | 'versionMinor' | 'versionPatch'>,
  b: Pick<UsageHostRecord, 'versionMajor' | 'versionMinor' | 'versionPatch'>,
): boolean {
  return a.versionMajor === b.versionMajor && a.versionMinor === b.versionMinor && a.versionPatch === b.versionPatch;
}

/** An unclosed start implies abnormal termination; its stop time uses the last heartbeat when available. */
export async function recordUsageHostStart(
  core: Pick<CoreStore, 'scanRecords' | 'writeRecord' | 'deleteRecord'>,
  options: { at: number; version?: string; buildId?: string; platform?: string; desktop?: boolean; updateStartup?: boolean },
): Promise<string> {
  const at = options.at;
  if (!safeAt(at)) throw new Error('Invalid host start time');
  const nextVer = usageVersion(options.version);
  const retained: { key: string; revision: string; value: UsageHostRecord }[] = [];
  for await (const row of core.scanRecords<UsageHostRecord>('records', { prefix: HOST_HISTORY_PREFIX })) {
    const previous = row.value;
    if (!safeAt(previous.startedAt) || previous.startedAt > at) continue;
    if (at - previous.startedAt > HOST_HISTORY_KEEP_MS) {
      await core.deleteRecord('records', row.key, { expectedRevision: row.revision });
      continue;
    }
    retained.push(row);
  }
  retained.sort((a, b) => a.value.startedAt - b.value.startedAt);
  const latest = retained.at(-1);
  for (const row of retained) {
    const previous = row.value;
    const isLatest = row === latest;
    const isUpdateRestart = isLatest && (options.updateStartup === true
      || (hasVersion(previous) && hasVersion(nextVer) && !sameVersion(previous, nextVer)));
    if (previous.stoppedAt === undefined) {
      const stoppedAt = safeAt(previous.lastAliveAt) && previous.lastAliveAt >= previous.startedAt && previous.lastAliveAt <= at
        ? previous.lastAliveAt : at;
      await core.writeRecord('records', row.key, {
        ...previous,
        stoppedAt,
        reason: isLatest && options.updateStartup === true ? 'update' : 'crash',
        inferredStop: true,
      }, { expectedRevision: row.revision });
    } else if (isUpdateRestart && (previous.reason === 'signal' || previous.reason === 'unknown') && !previous.inferredStop) {
      await core.writeRecord('records', row.key, { ...previous, reason: 'update' }, { expectedRevision: row.revision });
    }
  }
  const id = HOST_HISTORY_PREFIX + randomUUID();
  const record: UsageHostRecord = {
    id, startedAt: at, ...nextVer, platform: platforms.has(options.platform ?? '') ? options.platform as UsageHostRecord['platform'] : 'other',
    desktop: options.desktop === true, ...(typeof options.buildId === 'string' && options.buildId ? {buildId: options.buildId} : {}),
  };
  await core.writeRecord('records', id, record, { expectedRevision: null });
  return id;
}

export async function recordUsageHostHeartbeat(
  core: Pick<CoreStore, 'readRecord' | 'writeRecord'>,
  id: string,
  at = Date.now(),
): Promise<void> {
  if (!id.startsWith(HOST_HISTORY_PREFIX) || !safeAt(at)) return;
  const row = await core.readRecord<UsageHostRecord>('records', id);
  if (!row || row.value.stoppedAt !== undefined) return;
  const nextAlive = Math.max(at, row.value.startedAt, row.value.lastAliveAt ?? 0);
  if (row.value.lastAliveAt === nextAlive) return;
  await core.writeRecord('records', id, { ...row.value, lastAliveAt: nextAlive }, { expectedRevision: row.revision });
}

export function startUsageHostHeartbeat(
  core: Pick<CoreStore, 'readRecord' | 'writeRecord'>,
  id: string,
  intervalMs = USAGE_HOST_HEARTBEAT_MS,
  now: () => number = Date.now,
): () => Promise<void> {
  let closed = false;
  let active: Promise<void> | undefined;
  const timer = setInterval(() => {
    if (closed || active) return;
    active = recordUsageHostHeartbeat(core, id, now()).catch(() => {}).finally(() => { active = undefined; });
  }, intervalMs);
  timer.unref?.();
  return async () => {
    closed = true;
    clearInterval(timer);
    await active;
  };
}

export async function recordUsageHostStop(core: Pick<CoreStore, 'readRecord' | 'writeRecord'>, id: string,
  reason: UsageHostRecord['reason'] = 'unknown', at = Date.now()): Promise<void> {
  if (!id.startsWith(HOST_HISTORY_PREFIX) || !safeAt(at)) return;
  const row = await core.readRecord<UsageHostRecord>('records', id);
  if (!row || row.value.stoppedAt !== undefined) return;
  const stoppedAt = Math.max(at, row.value.startedAt, row.value.lastAliveAt ?? 0);
  await core.writeRecord('records', id, { ...row.value, lastAliveAt: stoppedAt, stoppedAt,
    reason: reason && reasons.has(reason) ? reason : 'unknown' }, { expectedRevision: row.revision });
}

export async function* hostHistory(core: Pick<CoreStore, 'scanRecords'>, ctx: UsageHistoryContext): AsyncGenerator<UsageEvent> {
  let hasValidRecord = false;
  for await (const {value} of core.scanRecords<UsageHostRecord>('records', {prefix: HOST_HISTORY_PREFIX})) {
    ctx.signal.throwIfAborted();
    if (!safeAt(value.startedAt) || !value.id?.startsWith(HOST_HISTORY_PREFIX)) {ctx.gap('invalid-host-record');continue;}
    hasValidRecord = true;
    ctx.earliestRetainedHostAt?.(value.startedAt);
    const refs = {host: ctx.alias('host',value.id),
      ...(typeof value.buildId === 'string' && value.buildId ? {build:ctx.alias('build',value.buildId)} : {})};
    const facts: NonNullable<UsageEvent['facts']> = {platform: platforms.has(value.platform) ? value.platform : 'other',
      desktop: value.desktop === true};
    if (safeAt(value.versionMajor)) facts.versionMajor = value.versionMajor;
    if (safeAt(value.versionMinor)) facts.versionMinor = value.versionMinor;
    if (safeAt(value.versionPatch)) facts.versionPatch = value.versionPatch;
    if (value.startedAt < ctx.cutoff && (ctx.from === null || value.startedAt >= ctx.from)) {
      yield {at:value.startedAt,kind:'host.started',refs,facts};
    }
    if (safeAt(value.stoppedAt) && value.stoppedAt >= value.startedAt
      && value.stoppedAt < ctx.cutoff && (ctx.from === null || value.stoppedAt >= ctx.from)) {
      yield {at:value.stoppedAt,kind:'host.stopped',refs,
        facts:{reason:value.inferredStop === true && value.reason !== 'update' ? 'crash' : value.reason && reasons.has(value.reason) ? value.reason : 'unknown',
          ...(value.inferredStop ? {inferred:true} : {})}};
    }
  }
  if (!hasValidRecord) ctx.gap('host-history-unavailable');
}
