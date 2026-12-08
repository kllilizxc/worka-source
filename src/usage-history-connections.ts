/** Proven connection inbox dispositions. Never classify arbitrary error text. */
import type { CoreStore } from './core/store';
import type { SkillConnectionInboxItem } from './skill-connection-inbox';
import type { UsageEvent, UsageHistoryContext } from './usage-history-contract';

const validAt = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

/**
 * An inbox's terminal receipt records delivery to the subscribed consumer,
 * not completion of its downstream agent or user-visible business operation.
 * Unknown/pending outcomes are gaps rather than invented failures.
 */
export async function* connectionDeliveryHistory(
  core: Pick<CoreStore, 'scanRecords'>, ctx: UsageHistoryContext,
): AsyncGenerator<UsageEvent> {
  for await (const row of core.scanRecords<SkillConnectionInboxItem>('records', {prefix:'skill-inbox:'})) {
    ctx.signal.throwIfAborted();
    const item = row.value;
    if (!item || item.schemaVersion !== 1 || typeof item.connectionId !== 'string' || !item.connectionId
      || typeof item.id !== 'string' || !item.id || typeof item.eventId !== 'string') {
      ctx.gap('invalid-connection-delivery'); continue;
    }
    let outcome: 'delivered' | 'failed' | 'dropped' | undefined;
    let at: number | undefined;
    if (item.usageDeliveryOutcome === 'dropped' && item.status === 'completed') {
      outcome = 'dropped'; at = row.updatedAt;
    } else if ((item.status === 'delivered' || item.status === 'completed') && validAt(item.deliveredAt)) {
      outcome = 'delivered'; at = item.deliveredAt;
    } else if (item.status === 'failed') {
      outcome = 'failed'; at = row.updatedAt;
    } else {
      // Pending, unknown and still-running inputs do not constitute failed
      // deliveries, even if they carry a human-readable error message.
      if (item.status === 'unknown') ctx.gap('connection-delivery-outcome-unknown');
      continue;
    }
    if (!validAt(at)) { ctx.gap('connection-delivery-timestamp-unavailable'); continue; }
    if (at >= ctx.cutoff || ctx.from !== null && at < ctx.from) continue;
    yield {
      at, kind:'connection.delivery',
      refs: {
        connection: ctx.alias('connection', item.connectionId),
        delivery: ctx.alias('delivery', item.id),
        sourceEvent: ctx.alias('sourceEvent', item.eventId),
        ...(typeof item.requestId === 'string' && item.requestId ? {execution:ctx.alias('execution',item.requestId)} : {}),
        ...(typeof item.sessionId === 'string' && item.sessionId ? {session:ctx.alias('session',item.sessionId)} : {}),
      },
      facts: {phase:'inbound', outcome, ...(outcome === 'failed' ? {errorClass:'unknown'} : {})},
    };
  }
}
