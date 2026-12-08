import type { CoreStore } from './core/store';
import { RevisionConflictError } from './core/store-errors';
import type { DesktopRecord, NoteRecord, SessionRef } from './core/types';
import { HomeAttentionLog, MEMORY_SESSION_PREFIX, type PendingMemoryRange, type PendingMemorySession } from './home-attention-log';

export const STORAGE_GC_RECEIPT_KEY = 'storage:gc:last';
export const SKILL_RECORD_KEEP_MS = 14 * 24 * 60 * 60_000;
export const RETIRED_SKILL_TURN_KEEP_MS = 7 * 24 * 60 * 60_000;
export const ZOMBIE_SESSION_KEEP_MS = 7 * 24 * 60 * 60_000;
export const EPHEMERAL_SESSION_KEEP_MS = 24 * 60 * 60_000;
export const DEFAULT_GC_INTERVAL_MS = 6 * 60 * 60_000;

export interface StorageGcCounts {
  skillTurns: number;
  skillInbox: number;
  skillEvents: number;
  skillOperations: number;
  zombieSessions: number;
}

export interface StorageGcReceipt {
  at: number;
  durationMs: number;
  pruned: StorageGcCounts;
}

export interface StorageHealthSummary {
  recordsByNamespace: Record<string, number>;
  sessions: {
    total: number;
    withMessages: number;
    idleEmpty: number;
    connectionSessions: number;
    recommendationSessions: number;
  };
  notebooks: {
    home: number;
    connection: number;
    note: number;
  };
  lastGc?: StorageGcReceipt;
}

type GcStore = Pick<
  CoreStore,
  'scanRecords' | 'queryRecords' | 'deleteRecord' | 'listRecords' | 'readRecord' | 'writeRecord' | 'updateRecord' | 'commitRecords'
>;

const finiteTime = (value: unknown): number | undefined => {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value;
  if (typeof value === 'string' && value) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed) && parsed >= 0) return parsed;
  }
  return undefined;
};

const asObject = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

async function safeDelete(core: Pick<CoreStore, 'deleteRecord'>, table: 'records' | 'sessions' | 'states', key: string, revision: string): Promise<boolean> {
  try {
    await core.deleteRecord(table, key, { expectedRevision: revision });
    return true;
  } catch (error) {
    if (error instanceof RevisionConflictError) return false;
    throw error;
  }
}

export async function protectedSessionIds(core: Pick<CoreStore, 'listRecords' | 'scanRecords'>): Promise<Set<string>> {
  const keep = new Set<string>();
  const [desktops, notes] = await Promise.all([
    core.listRecords<DesktopRecord>('desktops'),
    core.listRecords<NoteRecord>('notes'),
  ]);
  for (const row of desktops) {
    if (typeof row.value?.homeSessionId === 'string' && row.value.homeSessionId) {
      keep.add(row.value.homeSessionId);
    }
  }
  for (const row of notes) {
    const v = row.value as Record<string, unknown> | undefined;
    if (typeof v?.mainSessionId === 'string' && v.mainSessionId) keep.add(v.mainSessionId);
    if (typeof v?.sessionId === 'string' && v.sessionId) keep.add(v.sessionId);
  }
  for await (const row of core.scanRecords<{ sessionId?: string }>('records', { prefix: 'skill-session:' })) {
    if (typeof row.value?.sessionId === 'string' && row.value.sessionId) {
      keep.add(row.value.sessionId);
    }
  }
  return keep;
}

export async function reconcileSeededMemorySessions(
  core: Pick<CoreStore, 'scanRecords' | 'updateRecord' | 'deleteRecord'>,
  getInheritedEventCount: (sessionId: string, signal?: AbortSignal) => Promise<number | undefined>,
  signal?: AbortSignal,
): Promise<number> {
  const rows: Array<{ key: string; sessionId: string; revision: string; value: PendingMemorySession }> = [];
  for await (const row of core.scanRecords<PendingMemorySession>('records', { prefix: MEMORY_SESSION_PREFIX })) {
    signal?.throwIfAborted();
    if (!row.value?.sessionId || !Array.isArray(row.value.ranges) || !row.value.ranges.length) continue;
    if (row.value.ranges.some(r => r.afterSeq < 0 || r.firstMessageId?.endsWith(':8') || r.firstMessageId?.endsWith(':9') || r.firstMessageId?.endsWith(':11') || r.firstMessageId?.endsWith(':18'))) {
      rows.push({ key: row.key, sessionId: row.value.sessionId, revision: row.revision, value: row.value });
    }
  }
  let updated = 0;
  for (const item of rows) {
    signal?.throwIfAborted();
    const inherited = await getInheritedEventCount(item.sessionId, signal).catch(() => undefined);
    if (!inherited || inherited <= 0) continue;
    const floor = inherited - 1;
    const trimRanges = (ranges: readonly PendingMemoryRange[]): PendingMemoryRange[] => {
      const out: PendingMemoryRange[] = [];
      for (const r of ranges) {
        if (r.throughSeq <= floor) continue;
        if (r.afterSeq < floor) {
          out.push({ afterSeq: floor, lastMessageId: r.lastMessageId, throughSeq: r.throughSeq });
        } else {
          out.push(r);
        }
      }
      return out;
    };
    const nextRanges = trimRanges(item.value.ranges);
    if (nextRanges.length === item.value.ranges.length && nextRanges.every((r, i) => r.afterSeq === item.value.ranges[i]!.afterSeq && r.firstMessageId === item.value.ranges[i]!.firstMessageId)) {
      continue;
    }
    try {
      if (nextRanges.length === 0) {
        await core.deleteRecord('records', item.key, { expectedRevision: item.revision });
      } else {
        await core.updateRecord<PendingMemorySession>('records', item.key, current => {
          if (!current) return current as never;
          const trimmed = trimRanges(current.ranges);
          return { ...current, ranges: trimmed };
        });
      }
      updated++;
    } catch (error) {
      if (!(error instanceof RevisionConflictError)) throw error;
    }
  }
  return updated;
}

/**
 * Bounded, cooperative online retention sweep.
 * Prunes retired `skill-turn:*` blobs, terminal aged `skill-inbox:*` / `skill-event:*` /
 * `skill-operation:*` rows, aged attention entries, and unreferenced zombie system sessions.
 */
export async function sweepStorageRetention(
  core: GcStore,
  options: {
    now?: number;
    batchLimit?: number;
    skillRecordKeepMs?: number;
    retiredSkillTurnKeepMs?: number;
    zombieSessionKeepMs?: number;
    ephemeralSessionKeepMs?: number;
    isSessionBusy?: (sessionId: string) => boolean;
    getInheritedEventCount?: (sessionId: string, signal?: AbortSignal) => Promise<number | undefined>;
    signal?: AbortSignal;
  } = {},
): Promise<StorageGcReceipt> {
  const startedAt = Date.now();
  const now = options.now ?? startedAt;
  const batchLimit = Math.max(1, options.batchLimit ?? 1_500);
  const keepMs = options.skillRecordKeepMs ?? SKILL_RECORD_KEEP_MS;
  const retiredTurnKeepMs = options.retiredSkillTurnKeepMs ?? RETIRED_SKILL_TURN_KEEP_MS;
  const zombieKeepMs = options.zombieSessionKeepMs ?? ZOMBIE_SESSION_KEEP_MS;
  const ephemeralKeepMs = options.ephemeralSessionKeepMs ?? EPHEMERAL_SESSION_KEEP_MS;
  const pruned: StorageGcCounts = {
    skillTurns: 0,
    skillInbox: 0,
    skillEvents: 0,
    skillOperations: 0,
    zombieSessions: 0,
  };

  let remaining = batchLimit;
  const yieldIfNeeded = async (step: number) => {
    options.signal?.throwIfAborted();
    if (step > 0 && step % 16 === 0) {
      await new Promise<void>(resolve => setTimeout(resolve, 5));
      options.signal?.throwIfAborted();
    }
  };

  const pruneRecordPrefix = async (
    prefix: string,
    shouldDelete: (value: Record<string, unknown> | undefined, updatedAt: number) => boolean,
  ): Promise<number> => {
    if (remaining <= 0) return 0;
    const candidates: Array<{ key: string; revision: string }> = [];
    for await (const row of core.scanRecords<unknown>('records', { prefix })) {
      options.signal?.throwIfAborted();
      const val = asObject(row.value);
      if (shouldDelete(val, row.updatedAt)) {
        candidates.push({ key: row.key, revision: row.revision });
        if (candidates.length >= remaining) break;
      }
    }
    let deleted = 0;
    for (let i = 0; i < candidates.length; i++) {
      await yieldIfNeeded(i);
      const item = candidates[i]!;
      if (await safeDelete(core, 'records', item.key, item.revision)) {
        deleted++;
        remaining--;
      }
    }
    return deleted;
  };

  // 1. Retired pre-ABI4 `skill-turn:*` records (replaced by executions.sqlite).
  pruned.skillTurns = await pruneRecordPrefix('skill-turn:', (val, updatedAt) => {
    const status = typeof val?.status === 'string' ? val.status : undefined;
    if (status === 'running' || status === 'waiting') return false;
    const at = finiteTime(val?.finishedAt) ?? finiteTime(val?.startedAt) ?? updatedAt;
    return now - at >= retiredTurnKeepMs;
  });

  // 2. Terminal `skill-inbox:*` records older than keepMs.
  pruned.skillInbox = await pruneRecordPrefix('skill-inbox:', (val, updatedAt) => {
    const status = typeof val?.status === 'string' ? val.status : '';
    if (status !== 'completed' && status !== 'delivered' && status !== 'failed') return false;
    const at = finiteTime(val?.deliveredAt) ?? updatedAt;
    return now - at >= keepMs;
  });

  // 3. Fully routed & attention-recorded `skill-event:*` records older than keepMs.
  pruned.skillEvents = await pruneRecordPrefix('skill-event:', (val, updatedAt) => {
    if (val?.routingComplete !== true || val?.attentionRecorded !== true) return false;
    const at = finiteTime(val?.occurredAt) ?? updatedAt;
    return now - at >= keepMs;
  });

  // 4. Settled `skill-operation:*` & aged `decisions:call:*` receipts older than keepMs.
  pruned.skillOperations = await pruneRecordPrefix('skill-operation:', (val, updatedAt) => {
    const status = typeof val?.status === 'string' ? val.status : undefined;
    if (status === 'running' || status === 'pending' || status === 'started') return false;
    const at = finiteTime(val?.finishedAt) ?? finiteTime(val?.createdAt) ?? updatedAt;
    return now - at >= keepMs;
  });
  await pruneRecordPrefix('decisions:call:', (val, updatedAt) => {
    const at = finiteTime(val?.at) ?? updatedAt;
    return now - at >= keepMs;
  });

  // 4b. Retired pre-simplification memory/ambient records & orphaned scheduled-action manual fences.
  for (const retiredPrefix of ['memory:daydream-checkpoint', 'memory:daydream-reviewed', 'home:ambient-ledger:', 'capture-cursor:', 'desk-agent-reviewed:', 'daydream-snapshot:'] as const) {
    await pruneRecordPrefix(retiredPrefix, () => true);
  }
  if (remaining > 0) {
    const orphanFences: Array<{ key: string; revision: string }> = [];
    for await (const row of core.scanRecords<{ owner?: { kind?: string; id?: string } }>('records', { prefix: '__worka:scheduled-action-manual:' })) {
      options.signal?.throwIfAborted();
      const owner = row.value?.owner;
      if (owner?.kind === 'schedule' && typeof owner.id === 'string') {
        const exists = await core.readRecord('schedules', owner.id);
        if (!exists) orphanFences.push({ key: row.key, revision: row.revision });
      } else if (owner?.kind === 'note' && typeof owner.id === 'string') {
        const exists = await core.readRecord('notes', owner.id);
        if (!exists) orphanFences.push({ key: row.key, revision: row.revision });
      }
      if (orphanFences.length >= remaining) break;
    }
    for (let i = 0; i < orphanFences.length; i++) {
      await yieldIfNeeded(i);
      if (await safeDelete(core, 'records', orphanFences[i]!.key, orphanFences[i]!.revision)) remaining--;
    }
  }
  if (options.getInheritedEventCount) {
    await reconcileSeededMemorySessions(core, options.getInheritedEventCount, options.signal);
  }
  if (remaining > 0) {
    const staleMemSessions: Array<{ key: string; revision: string }> = [];
    for await (const row of core.scanRecords<PendingMemorySession>('records', { prefix: MEMORY_SESSION_PREFIX })) {
      options.signal?.throwIfAborted();
      const sid = row.value?.sessionId;
      if (!sid) {
        staleMemSessions.push({ key: row.key, revision: row.revision });
      } else {
        const sess = (await core.readRecord<SessionRef>('sessions', sid))?.value;
        const parentId = sess?.parentSessionId ?? (sess as { parentId?: string } | undefined)?.parentId;
        if (Boolean(parentId)) staleMemSessions.push({ key: row.key, revision: row.revision });
      }
      if (staleMemSessions.length >= remaining) break;
    }
    for (let i = 0; i < staleMemSessions.length; i++) {
      await yieldIfNeeded(i);
      if (await safeDelete(core, 'records', staleMemSessions[i]!.key, staleMemSessions[i]!.revision)) remaining--;
    }
  }

  // 5. Attention log & run receipts (bounded by the shared sweep budget).
  let attentionPruned = 0;
  if (remaining > 0) {
    options.signal?.throwIfAborted();
    attentionPruned = await new HomeAttentionLog(core).prune(now, { limit: remaining, signal: options.signal });
    remaining = Math.max(0, remaining - attentionPruned);
  }

  // 6. Unreferenced zombie system sessions (empty idle shells, retired recommendation shells, archived auto skill sessions).
  if (remaining > 0) {
    const keepIds = await protectedSessionIds(core);
    const sessionCandidates: Array<{ key: string; revision: string }> = [];
    for await (const row of core.scanRecords<SessionRef>('sessions')) {
      options.signal?.throwIfAborted();
      const s = row.value;
      if (!s || typeof s.id !== 'string') continue;
      if (keepIds.has(s.id) || keepIds.has(row.key)) continue;
      if ((s as { lastTurnStatus?: string }).lastTurnStatus === 'needs-input') continue;
      if (options.isSessionBusy?.(s.id)) continue;
      const updatedAt = finiteTime(s.updatedAt) ?? row.updatedAt;
      const age = now - updatedAt;
      const isSkillShell = row.key.startsWith('session-skill-') || Boolean(s.skillConnectionId);
      const isInheritedSubagent = Boolean(s.parentSessionId || (s as { parentId?: string }).parentId || (s as { bindingSource?: string }).bindingSource === 'inherited');
      const isRecommendation = s.purpose === 'recommendation';
      const isLegacyHomeReview = (s as { purpose?: string }).purpose === 'home-review';
      const isArchivedEphemeralSkill = isSkillShell && Boolean(s.archived) && s.ephemeralAuto === true;
      const eligible =
        (s.hasMessages !== true && age >= (isSkillShell || isInheritedSubagent || isRecommendation || isLegacyHomeReview ? ephemeralKeepMs : zombieKeepMs))
        || (isRecommendation && age >= zombieKeepMs)
        || (isLegacyHomeReview && age >= ephemeralKeepMs)
        || (isArchivedEphemeralSkill && age >= ephemeralKeepMs);
      if (eligible) {
        sessionCandidates.push({ key: row.key, revision: row.revision });
        if (sessionCandidates.length >= remaining) break;
      }
    }
    for (let i = 0; i < sessionCandidates.length; i++) {
      await yieldIfNeeded(i);
      const item = sessionCandidates[i]!;
      if (await safeDelete(core, 'sessions', item.key, item.revision)) {
        pruned.zombieSessions++;
        remaining--;
      }
    }

    if (remaining > 0) {
      const homeSessionIds = new Set<string>();
      for (const row of await core.listRecords<DesktopRecord>('desktops')) {
        if (typeof row.value?.homeSessionId === 'string' && row.value.homeSessionId) {
          homeSessionIds.add(row.value.homeSessionId);
        }
      }
      const liveSessionIds = new Set<string>(keepIds);
      for await (const row of core.scanRecords<SessionRef>('sessions')) {
        const s = row.value;
        if (s && typeof s.id === 'string' && !s.archived) liveSessionIds.add(s.id);
      }
      const stateCandidates: Array<{ key: string; revision: string }> = [];
      for (const prefix of ['object-notebook-received:', 'desktop-home-notebook-received:'] as const) {
        for await (const row of core.scanRecords<unknown>('states', { prefix })) {
          options.signal?.throwIfAborted();
          const rest = row.key.slice(prefix.length);
          const sessionId = prefix === 'desktop-home-notebook-received:' ? rest : rest.split(':', 1)[0] ?? '';
          const valid = prefix === 'desktop-home-notebook-received:'
            ? Boolean(sessionId && homeSessionIds.has(sessionId))
            : Boolean(sessionId && liveSessionIds.has(sessionId));
          if (!valid) {
            stateCandidates.push({ key: row.key, revision: row.revision });
            if (stateCandidates.length >= remaining) break;
          }
        }
        if (stateCandidates.length >= remaining) break;
      }
      for (let i = 0; i < stateCandidates.length; i++) {
        await yieldIfNeeded(i);
        const item = stateCandidates[i]!;
        if (await safeDelete(core, 'states', item.key, item.revision)) {
          remaining--;
        }
      }
    }
  }

  const receipt: StorageGcReceipt = {
    at: now,
    durationMs: Math.max(0, Date.now() - startedAt),
    pruned,
  };
  await core.writeRecord('records', STORAGE_GC_RECEIPT_KEY, receipt);
  return receipt;
}

/** Privacy-safe bounded storage health counts for `worka-usage-history` summary diagnostics. */
export async function collectStorageHealth(
  core: Pick<CoreStore, 'scanRecords' | 'statRecords' | 'readRecord'>,
  signal?: AbortSignal,
): Promise<StorageHealthSummary> {
  const count = async (table: string, prefix: string): Promise<number> => {
    signal?.throwIfAborted();
    return (await core.statRecords(table, { prefix, indexedOnly: true })).rows;
  };
  const namespaces: Record<string, number> = {};
  const trackedPrefixes = [
    'skill-turn:',
    'skill-inbox:',
    'skill-event:',
    'skill-operation:',
    'home:attention:event:',
    'home:attention:run:',
    'decisions:call:',
  ] as const;
  for (const prefix of trackedPrefixes) {
    namespaces[prefix.slice(0, -1)] = await count('records', prefix);
  }

  let total = 0, withMessages = 0, idleEmpty = 0, connectionSessions = 0, recommendationSessions = 0;
  for await (const row of core.scanRecords<SessionRef>('sessions')) {
    signal?.throwIfAborted();
    total++;
    const s = row.value;
    if (s?.hasMessages) withMessages++;
    else idleEmpty++;
    if (row.key.startsWith('session-skill-') || s?.skillConnectionId) connectionSessions++;
    if (s?.purpose === 'recommendation') recommendationSessions++;
  }

  const homeNotebooks = await count('states', 'desktop-home-notebook:');
  const connectionNotebooks = await count('states', 'connection-notebook:');
  const noteNotebooks = await count('states', 'note-notebook:');

  signal?.throwIfAborted();
  const lastGc = (await core.readRecord<StorageGcReceipt>('records', STORAGE_GC_RECEIPT_KEY))?.value;
  return {
    recordsByNamespace: namespaces,
    sessions: { total, withMessages, idleEmpty, connectionSessions, recommendationSessions },
    notebooks: { home: homeNotebooks, connection: connectionNotebooks, note: noteNotebooks },
    ...(lastGc ? { lastGc } : {}),
  };
}

export class StorageRetentionDaemon {
  private timer?: ReturnType<typeof setTimeout>;
  private active?: Promise<void>;
  private readonly abort = new AbortController();
  private closed = false;
  private started = false;
  private paused = false;
  private pendingDelayMs?: number;

  constructor(
    private readonly core: GcStore,
    private readonly isSessionBusy?: (sessionId: string) => boolean,
    private readonly onError: (error: unknown) => void = () => {},
    private readonly intervalMs = DEFAULT_GC_INTERVAL_MS,
    private readonly initialDelayMs = 15_000,
    private readonly getInheritedEventCount?: (sessionId: string, signal?: AbortSignal) => Promise<number | undefined>,
  ) {}

  start(): void {
    if (this.closed || this.started) return;
    this.started = true;
    this.schedule(this.initialDelayMs);
  }

  pause(): void {
    this.paused = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
      this.pendingDelayMs ??= this.intervalMs;
    }
  }

  async parkSnapshot(): Promise<{ idle: boolean; nextWakeAt: number | null }> {
    return { idle: this.active === undefined, nextWakeAt: null };
  }

  resume(): void {
    if (!this.paused) return;
    this.paused = false;
    if (!this.closed && this.started && !this.active && !this.timer) {
      const delay = this.pendingDelayMs ?? this.intervalMs;
      this.pendingDelayMs = undefined;
      this.schedule(delay);
    }
  }

  private schedule(delayMs: number): void {
    if (this.closed) return;
    if (this.paused) {
      this.pendingDelayMs = delayMs;
      return;
    }
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.tick();
    }, delayMs);
    this.timer.unref?.();
  }

  async tick(): Promise<StorageGcReceipt | undefined> {
    if (this.closed || this.paused) return undefined;
    if (this.active) {
      await this.active;
      return undefined;
    }
    const daemonBatchLimit = 250;
    let receipt: StorageGcReceipt | undefined;
    const run = sweepStorageRetention(this.core, {
      batchLimit: daemonBatchLimit,
      isSessionBusy: this.isSessionBusy,
      getInheritedEventCount: this.getInheritedEventCount,
      signal: this.abort.signal,
    }).then(r => {
      receipt = r;
      const totalPruned = Object.values(r.pruned).reduce((a, b) => a + b, 0);
      // If a large backlog hit the batch cap, continue draining gently in 30s; otherwise wait intervalMs.
      this.schedule(totalPruned >= daemonBatchLimit || r.durationMs > 2_000 ? 30_000 : this.intervalMs);
    }).catch(error => {
      if (!this.abort.signal.aborted) {
        this.onError(error);
        this.schedule(this.intervalMs);
      }
    }).finally(() => {
      this.active = undefined;
    });
    this.active = run;
    await run;
    return receipt;
  }

  async close(): Promise<void> {
    this.closed = true;
    this.abort.abort();
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    await this.active;
  }
}
