import { createHmac, randomBytes } from 'node:crypto';
import type { CoreStore } from './core/store';
import type { HarnessAdapter } from './harness';
import { exportObservationKind, OBSERVATION_KEEP_MS, type Observation } from './observations';
import { conversationHistory } from './usage-history-conversations';
import { executionHistory } from './usage-history-executions';
import { frontendHistory } from './usage-history-frontend';
import { hostHistory } from './usage-history-host';
import { connectionDeliveryHistory } from './usage-history-connections';
import { attentionHistory } from './usage-history-attention';
import { collectStorageHealth, type StorageHealthSummary } from './storage-gc';
import { allowsUsageText, usageHistorySources, type UsageEvent, type UsageHistoryContext, type UsageHistoryOptions, type UsageSource, type UsageSourceSummary, type UsageExportProgress } from './usage-history-contract';

type SourceReader = (ctx: UsageHistoryContext) => AsyncIterable<UsageEvent>;
type SourceReaders = Omit<Record<UsageSource, SourceReader>, 'attention'> & { attention?: SourceReader };
const emptySource: SourceReader = async function* () {};
const week = 7 * 24 * 60 * 60 * 1000;

export async function* observationHistory(core: CoreStore, ctx: UsageHistoryContext): AsyncGenerator<UsageEvent> {
  const filters = [{ field: 'at', op: 'lt' as const, value: ctx.cutoff },
    ...(ctx.from === null ? [] : [{ field: 'at', op: 'gte' as const, value: ctx.from }])];
  for await (const { value } of core.scanRecords<Observation>('observations', { filters, indexedOnly: true, orderBy: { field: 'at', direction: 'asc' } })) {
    ctx.signal.throwIfAborted();
    const kind = exportObservationKind(value.kind);
    const refs: Record<string, string> = {};
    if (value.noteId) refs.note = ctx.alias('note', value.noteId);
    if (value.desktopId) refs.desktop = ctx.alias('desktop', value.desktopId);
    if (value.ref) {
      const type = kind.startsWith('schedule.') ? 'schedule' : kind.startsWith('connection.') ? 'connection'
        : kind.startsWith('desktop.') ? 'desktop' : 'object';
      refs[type] ??= ctx.alias(type, value.ref);
    }
    yield { at: value.at, kind, refs };
  }
}

export function usageHistory(core: CoreStore, native: Pick<HarnessAdapter, 'openUsageHistory'>, options: UsageHistoryOptions, signal: AbortSignal, onProgress?: (progress: UsageExportProgress) => void) {
  return encodeUsageHistory(options, signal, {
    observations: ctx => observationHistory(core, ctx),
    executions: ctx => executionHistory(core, ctx),
    conversations: ctx => conversationHistory(core, native, ctx),
    frontend: ctx => frontendHistory(core, ctx),
    host: async function* (ctx) { yield* hostHistory(core, ctx); yield* connectionDeliveryHistory(core, ctx); },
    attention: ctx => attentionHistory(core, ctx),
  }, Date.now(), onProgress, () => collectStorageHealth(core, signal));
}

/** Flush the first event promptly, then batch small events. No installation identifier is persisted. */
export async function* encodeUsageHistory(options: UsageHistoryOptions, signal: AbortSignal, readers: SourceReaders, cutoff = Date.now(), onProgress?: (progress: UsageExportProgress) => void, readStorageHealth?: () => Promise<StorageHealthSummary>) {
  const from = options.range === 'week' ? cutoff - week : null;
  const secret = randomBytes(32);
  const alias = (type: string, id: string) => type + '-' + createHmac('sha256', secret).update(type).update('\0').update(id).digest('hex').slice(0, 32);
  const summary: Partial<Record<UsageSource, UsageSourceSummary>> = {};
  signal.throwIfAborted();
  yield JSON.stringify({ type: 'header', format: 'worka-usage-history', version: 6, ...options, from, cutoff }) + '\n';
  for (const [index, source] of usageHistorySources.entries()) {
    signal.throwIfAborted();
    onProgress?.({ source, completedSources: index, sourceEvents: 0 });
    const stats: UsageSourceSummary = { count: 0, first: null, last: null, gaps: [],
      ...(source === 'conversations' ? { missingSessionHistories: 0 } : {}) };
    summary[source] = stats;
    const ctx: UsageHistoryContext = { from, cutoff, includeText: options.includeText, signal, alias,
      gap(reason) { if (!stats.gaps.includes(reason)) stats.gaps.push(reason); },
      oldestRetainedRun(at) { stats.oldestRetainedRun = at; },
      omittedIdleSession() { stats.omittedIdleSessions = (stats.omittedIdleSessions ?? 0) + 1; },
      missingSessionHistory() { stats.missingSessionHistories = (stats.missingSessionHistories ?? 0) + 1; },
      earliestRetainedHostAt(at) { stats.earliestRetainedHostAt = Math.min(stats.earliestRetainedHostAt ?? at, at); },
    };
    let chunk = '';
    const reader = readers[source] ?? emptySource;
    // Sources describe known collection gaps explicitly. A failed read invalidates the stream.
    for await (const event of reader(ctx)) {
      signal.throwIfAborted();
      if (!Number.isFinite(event.at) || event.at >= cutoff || (from !== null && event.at < from)) continue;
      const { at, recordedAt, kind, refs, facts } = event;
      chunk += JSON.stringify({ type: 'event', source, at, recordedAt, kind, refs, facts,
        ...(options.includeText && allowsUsageText(kind) && event.text !== undefined ? { text: event.text } : {}) }) + '\n';
      stats.count++;
      stats.first = stats.first === null ? at : Math.min(at, stats.first);
      stats.last = stats.last === null ? at : Math.max(at, stats.last);
      onProgress?.({ source, completedSources: index, sourceEvents: stats.count });
      if (stats.count === 1 || chunk.length >= 32 * 1024) { yield chunk; chunk = ''; }
    }
    if (chunk) yield chunk;
    onProgress?.({ source: null, completedSources: index + 1, sourceEvents: stats.count });
  }
  signal.throwIfAborted();
  const storageHealth = readStorageHealth ? await readStorageHealth().catch(() => undefined) : undefined;
  signal.throwIfAborted();
  yield JSON.stringify({ type: 'summary', sources: summary, observationRetentionMs: OBSERVATION_KEEP_MS, executionRetention: 'count-based', frontendDelivery: 'best-effort', ...(storageHealth ? { storageHealth } : {}) }) + '\n';
}
