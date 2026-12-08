import type { CoreStore } from './core/store';
import type { NotificationRecord } from './core/types';
import { DECISION_CALL_LOG_PREFIX, type DecisionCallLogRecord } from './decision-settings';
import { resolveAttentionDesktop, validAttentionEvent, type LoggedAttentionEvent } from './home-attention-log';
import { ATTENTION_RUN_PREFIX, HOME_BRIEFING_RECEIPT_PREFIX, type AttentionRun, type HomeBriefingReceipt } from './home-attention-observations';
import type { SuggestionRecord } from './suggestions';
import type { UsageEvent, UsageHistoryContext } from './usage-history-contract';

import { homeAuthoredNotificationOwner } from './notification-semantics';

const outcomes = new Set(['drop', 'report', 'later', 'now']);
const reactions = new Set(['dismissed', 'opened', 'ignored']);
const statuses = new Set(['new', 'decided', 'done']);
const suggestionStatuses = new Set(['open', 'accepted', 'dismissed', 'rejected']);

export async function* attentionHistory(core: CoreStore, ctx: UsageHistoryContext): AsyncGenerator<UsageEvent> {
  ctx.gap('processed-attention-events-pruned');
  ctx.gap('previous-reply-suggestions-replaced');
  const inRange = (at: unknown): at is number =>
    typeof at === 'number' && Number.isSafeInteger(at) && at >= 0 && at < ctx.cutoff && (ctx.from === null || at >= ctx.from);

  for await (const row of core.scanRecords<LoggedAttentionEvent>('records', { prefix: 'home:attention:event:' })) {
    ctx.signal.throwIfAborted();
    const entry = row.value;
    if (!entry || typeof entry.id !== 'string' || !statuses.has(entry.status) || !validAttentionEvent(entry.event)) continue;
    const object = entry.event.object;
    const refs: Record<string, string> = { attention: ctx.alias('attention', entry.id) };
    if ('sessionId' in object && object.sessionId) refs.session = ctx.alias('session', object.sessionId);
    if ('noteId' in object && object.noteId) refs.note = ctx.alias('note', object.noteId);
    if ('executionId' in object && object.executionId) refs.execution = ctx.alias('execution', object.executionId);
    if ('connectionId' in object && object.connectionId) refs.connection = ctx.alias('connection', object.connectionId);
    if ('scheduleId' in object && object.scheduleId) refs.schedule = ctx.alias('schedule', object.scheduleId);
    const desktopId = ('desktopId' in object && typeof object.desktopId === 'string' && object.desktopId)
      ? object.desktopId
      : await resolveAttentionDesktop(core, object);
    if (desktopId) refs.desktop = ctx.alias('desktop', desktopId);

    const objectKind = 'sessionId' in object ? 'session'
      : 'executionId' in object ? 'execution'
      : 'noteId' in object ? 'note'
      : 'connectionId' in object ? 'connection'
      : 'todo';
    const arrivedAt = typeof entry.openedAt === 'number' && Number.isSafeInteger(entry.openedAt)
      ? entry.openedAt
      : Math.trunc(entry.event.at);
    if (inRange(arrivedAt)) {
      yield {
        at: arrivedAt,
        kind: 'attention.event',
        refs,
        facts: {
          kind: objectKind,
          status: entry.status,
          ...(typeof entry.version === 'number' && Number.isSafeInteger(entry.version) ? { version: entry.version } : {}),
          ...(entry.event.caller === 'user' ? { caller: 'user' } : {}),
        },
      };
    }

    const decision = entry.decision;
    const rawDecidedAt = decision?.decidedAt ?? entry.decidedAt;
    const decidedAt = typeof rawDecidedAt === 'number' && Number.isSafeInteger(rawDecidedAt) ? rawDecidedAt : arrivedAt;
    if (decision && outcomes.has(decision.outcome)) {
      if (inRange(decidedAt)) {
        const text = ctx.includeText && decision.outcome !== 'drop' && typeof decision.text === 'string' && decision.text
          ? decision.text : undefined;
        yield {
          at: decidedAt,
          kind: 'attention.decision',
          refs,
          facts: {
            kind: objectKind,
            outcome: decision.outcome,
            ...(decidedAt >= arrivedAt ? { latencyMs: decidedAt - arrivedAt } : {}),
            ...(decision.todo ? { todo: true } : {}),
          },
          ...(text ? { text } : {}),
        };
      }
      if (decision.reaction && reactions.has(decision.reaction.kind) && inRange(decision.reaction.at)) {
        const reactionAt = decision.reaction.at;
        yield {
          at: reactionAt,
          kind: 'attention.reaction',
          refs,
          facts: {
            kind: decision.reaction.kind,
            outcome: decision.outcome,
            ...(reactionAt >= decidedAt ? { latencyMs: reactionAt - decidedAt } : {}),
          },
        };
      }
    }

    if (entry.status === 'done') {
      const fallbackDone = decision?.reaction?.at ?? decidedAt;
      const doneAt = typeof entry.doneAt === 'number' && Number.isSafeInteger(entry.doneAt) ? entry.doneAt : fallbackDone;
      if (inRange(doneAt)) {
        yield {
          at: doneAt,
          kind: 'attention.done',
          refs,
          facts: {
            kind: objectKind,
            ...(decision && outcomes.has(decision.outcome) ? { outcome: decision.outcome } : {}),
            ...(decision?.reportedText ? { reported: true } : {}),
            ...(doneAt >= arrivedAt ? { latencyMs: doneAt - arrivedAt } : {}),
          },
          ...(ctx.includeText && decision?.reportedText ? { text: decision.reportedText } : {}),
        };
      }
    }
  }

  for await (const row of core.scanRecords<NotificationRecord>('notifications')) {
    ctx.signal.throwIfAborted();
    const isLegacyAlert = row.key.startsWith('home-attention:');
    const homeOwner = !isLegacyAlert && row.key.startsWith('session-reply:') && row.value
      ? await homeAuthoredNotificationOwner(core, row.value)
      : undefined;
    if (!isLegacyAlert && !homeOwner) continue;
    const at = typeof row.value?.occurredAt === 'number' && Number.isSafeInteger(row.value.occurredAt)
      ? row.value.occurredAt
      : typeof row.value?.createdAt === 'number' && Number.isSafeInteger(row.value.createdAt) ? row.value.createdAt : row.createdAt;
    if (!inRange(at)) continue;
    const entryId = isLegacyAlert ? row.key.slice('home-attention:'.length) : undefined;
    const sessionId = homeOwner?.sessionId
      ?? (typeof row.value?.notificationSessionId === 'string' && row.value.notificationSessionId
        ? row.value.notificationSessionId
        : typeof row.value?.sourceSessionId === 'string' && row.value.sourceSessionId
          ? row.value.sourceSessionId : undefined);
    const desktopId = homeOwner?.desktopId ?? (sessionId ? (await core.getSession(sessionId))?.value.desktopId : undefined);
    const refs: Record<string, string> = {
      ...(entryId ? { attention: ctx.alias('attention', entryId) } : {}),
      ...(sessionId ? { session: ctx.alias('session', sessionId) } : {}),
      ...(desktopId ? { desktop: ctx.alias('desktop', desktopId) } : {}),
    };
    const text = ctx.includeText && typeof row.value?.body === 'string' && row.value.body ? row.value.body : undefined;
    yield {
      at,
      kind: 'attention.alert',
      ...(Object.keys(refs).length ? { refs } : {}),
      facts: { unread: Boolean(row.value?.unread), resolved: Boolean(row.value?.resolved) },
      ...(text ? { text } : {}),
    };
  }

  for await (const row of core.scanRecords<HomeBriefingReceipt>('records', { prefix: HOME_BRIEFING_RECEIPT_PREFIX })) {
    ctx.signal.throwIfAborted();
    const b = row.value;
    if (!b || !inRange(b.at) || typeof b.items !== 'number' || !Number.isSafeInteger(b.items) || b.items < 0) continue;
    const sessionId = typeof b.sessionId === 'string' && b.sessionId ? b.sessionId : undefined;
    const desktopId = typeof b.desktopId === 'string' && b.desktopId
      ? b.desktopId
      : sessionId ? (await core.getSession(sessionId))?.value.desktopId : undefined;
    const refs: Record<string, string> = {
      ...(sessionId ? { session: ctx.alias('session', sessionId) } : {}),
      ...(desktopId ? { desktop: ctx.alias('desktop', desktopId) } : {}),
    };
    yield {
      at: b.at,
      kind: 'attention.briefing',
      ...(Object.keys(refs).length ? { refs } : {}),
      facts: { items: b.items, ...(b.kind === 'daily' || b.kind === 'away' ? { kind: b.kind } : {}) },
    };
  }

  for await (const row of core.scanRecords<SuggestionRecord>('suggestions')) {
    ctx.signal.throwIfAborted();
    const s = row.value;
    if (!s || typeof s.id !== 'string' || typeof s.desktopId !== 'string' || !s.desktopId
      || typeof s.sessionId !== 'string' || !s.sessionId || typeof s.replyRequestId !== 'string' || !s.replyRequestId
      || typeof s.command !== 'string' || !suggestionStatuses.has(s.status)) continue;
    if (s.status === 'rejected' && (typeof s.rejectionReason !== 'string' || !['invalid', 'unavailable', 'scope'].includes(s.rejectionReason))) continue;
    const refs: Record<string, string> = {
      suggestion: ctx.alias('suggestion', s.id),
      desktop: ctx.alias('desktop', s.desktopId),
      session: ctx.alias('session', s.sessionId),
      request: ctx.alias('request', s.replyRequestId),
      ...(s.noteId ? { note: ctx.alias('note', s.noteId) } : {}),
    };
    const text = ctx.includeText && s.command ? s.command : undefined;
    if (inRange(row.createdAt)) {
      const rejected = s.status === 'rejected';
      yield {
        at: row.createdAt,
        kind: rejected ? 'attention.suggestion.rejected' : 'attention.suggestion.created',
        refs,
        facts: rejected
          ? { status: 'rejected', reason: s.rejectionReason! }
          : {
              status: s.status,
              ...(s.noteId ? { noteScope: true } : {}),
              ...(s.factFingerprint ? { factBacked: true } : {}),
            },
        ...(text ? { text } : {}),
      };
    }
    const accepted = s.status === 'accepted' || Boolean(s.submission);
    if ((accepted || s.status === 'dismissed') && inRange(row.updatedAt)) {
      const submissionRequest = accepted && typeof s.submission?.requestId === 'string' && s.submission.requestId
        ? ctx.alias('request', s.submission.requestId) : undefined;
      yield {
        at: row.updatedAt,
        kind: accepted ? 'attention.suggestion.accepted' : 'attention.suggestion.dismissed',
        refs: submissionRequest ? { ...refs, submissionRequest } : refs,
        facts: {
          ...(typeof row.createdAt === 'number' && Number.isSafeInteger(row.createdAt) && row.updatedAt >= row.createdAt
            ? { latencyMs: row.updatedAt - row.createdAt } : {}),
          ...(accepted && s.submission?.edited ? { edited: true } : {}),
          ...(s.noteId ? { noteScope: true } : {}),
          ...(s.factFingerprint ? { factBacked: true } : {}),
        },
        ...(text ? { text } : {}),
      };
    }
  }

  for await (const row of core.scanRecords<AttentionRun>('records', { prefix: ATTENTION_RUN_PREFIX })) {
    ctx.signal.throwIfAborted();
    const run = row.value;
    if (!run || typeof run.id !== 'string' || (run.kind !== 'filter' && run.kind !== 'night')
      || typeof run.startedAt !== 'number' || !Number.isSafeInteger(run.startedAt)) continue;
    const at = typeof run.finishedAt === 'number' && Number.isSafeInteger(run.finishedAt) ? run.finishedAt : run.startedAt;
    if (!inRange(at)) continue;
    yield {
      at,
      kind: 'attention.run',
      refs: { attentionRun: ctx.alias('attentionRun', run.id), ...(run.kind === 'night' ? { execution: ctx.alias('execution', run.id) } : {}) },
      facts: {
        kind: run.kind,
        status: typeof run.status === 'string' && ['completed', 'failed', 'cancelled'].includes(run.status) ? run.status : 'unknown',
        ...(run.backend === 'openai' || run.backend === 'fallback' || run.backend === 'deterministic' ? { backend: run.backend } : {}),
        ...(typeof run.modelCalls === 'number' && Number.isSafeInteger(run.modelCalls) && run.modelCalls >= 0 ? { modelCalls: run.modelCalls } : {}),
        ...(typeof run.finishedAt === 'number' && run.finishedAt >= run.startedAt ? { latencyMs: run.finishedAt - run.startedAt } : {}),
        ...(run.counts && Number.isSafeInteger(run.counts.candidates) ? {
          candidates: run.counts.candidates,
          dropped: run.counts.dropped,
          ...(run.counts.report !== undefined ? { report: run.counts.report } : {}),
          ...(run.counts.later !== undefined ? { later: run.counts.later } : {}),
          ...(run.counts.now !== undefined ? { now: run.counts.now } : {}),
        } : {}),
        ...(run.kind === 'night' && run.nightWork ? {
          ...(Number.isSafeInteger(run.nightWork.sourcesProcessed) && run.nightWork.sourcesProcessed >= 0 ? { sourcesProcessed: run.nightWork.sourcesProcessed } : {}),
          ...(Number.isSafeInteger(run.nightWork.memoryWrites) && run.nightWork.memoryWrites >= 0 ? { memoryWrites: run.nightWork.memoryWrites } : {}),
          ...(typeof run.nightWork.todosChanged === 'boolean' ? { todosChanged: run.nightWork.todosChanged } : {}),
        } : {}),
        ...(run.usage && Number.isSafeInteger(run.usage.inputTokens) ? { inputTokens: run.usage.inputTokens } : {}),
        ...(run.usage && Number.isSafeInteger(run.usage.outputTokens) ? { outputTokens: run.usage.outputTokens } : {}),
        ...(run.usage && Number.isSafeInteger(run.usage.cacheReadTokens) ? { cachedTokens: run.usage.cacheReadTokens } : {}),
      },
    };
  }

  for await (const row of core.scanRecords<DecisionCallLogRecord>('records', { prefix: DECISION_CALL_LOG_PREFIX })) {
    ctx.signal.throwIfAborted();
    const call = row.value;
    if (!call || typeof call.id !== 'string' || !inRange(call.at) || (call.backend !== 'openai' && call.backend !== 'fallback')) continue;
    yield {
      at: call.at,
      kind: 'decisions.call',
      refs: { decisionCall: ctx.alias('decisionCall', call.id) },
      facts: {
        backend: call.backend,
        ok: Boolean(call.ok),
        ...(call.ok === false && typeof call.errorClass === 'string' && call.errorClass ? { errorClass: call.errorClass } : {}),
        ...(typeof call.inputTokens === 'number' && Number.isSafeInteger(call.inputTokens) ? { inputTokens: call.inputTokens } : {}),
        ...(typeof call.outputTokens === 'number' && Number.isSafeInteger(call.outputTokens) ? { outputTokens: call.outputTokens } : {}),
        ...(typeof call.cachedTokens === 'number' && Number.isSafeInteger(call.cachedTokens) ? { cachedTokens: call.cachedTokens } : {}),
      },
    };
  }

}
