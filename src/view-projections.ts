import { WEEKDAY_CODES } from './core/timezone';
import { notificationKind, plainSummary } from './notification-semantics';
import { briefReply } from './reply-fold';
import { DEFAULT_NOTE_POSITION, fixedExpandedHeight, DEFAULT_EXPANDED_WIDTH, DEFAULT_COMPACT_WIDTH, DEFAULT_COMPACT_HEIGHT } from "./widget-layout";
import type { CanvasLayoutRecord } from './core/types';
import type { Interaction } from './harness';
import type { RunSummary, RunStatus, ScheduleSummary, NotificationSummary, NotificationTarget, SessionInteraction } from './protocol';
/**
 * Server-side implementations of the `src/protocol.ts` summary contracts:
 * projections from durable core records to the note/run/schedule/notification
 * shapes the browser and model tools consume.
 */
import type { CoreStore } from './core/store';
import type { ExecutionMeta } from './core/execution-store';
export type { ExecutionMeta } from './core/execution-store';
import type { ExecutionRef, NoteRecord, RecordSnapshot, ScheduleRecord, JsonValue } from './core/types';
import type { PreviewManager } from './preview';
import { boundedJson } from './bounded-json';
import { clean, iso, isObject } from './service-helpers';
import { hasStoredModelContract, readableExecutableContract } from './note-capabilities';
import { executionStatus, type ExecutionObservation } from './execution/status';

/** Every run response is a preview; full details are read through bounded chunks. */
export const RUN_DETAIL_LIMIT = 200;
export const RUN_LIST_LIMIT = 100;
const RUN_SOURCE_LIMIT = 160;
const RUN_ERROR_LIMIT = 320;

/** The only state fields needed to paint a desktop card. */
interface NoteStateProjection {
  readonly summary?: string
  readonly text?: string
  readonly previewKey?: string
}

function projectNoteState(value: Readonly<JsonValue>): NoteStateProjection {
  if (typeof value === 'string') return { text: value }
  if (!isObject(value)) return {}
  const preview = isObject(value.preview) && typeof value.preview.key === 'string'
    ? value.preview.key
    : undefined
  return {
    ...(typeof value.summary === 'string' ? { summary: value.summary } : {}),
    ...(preview === undefined ? {} : { previewKey: preview }),
  }
}

function noteBody(value: JsonValue | undefined): string | undefined {
  if (typeof value === 'string') return value
  return isObject(value) && typeof value.body === 'string' ? value.body : undefined
}

/**
 * A workspace snapshot builds every note view. The latest run per note is
 * computed once by the caller instead of scanning all executions per note.
 *
 * The default is deliberately a desktop projection: state is inspected for
 * the handful of card fields, but the full JSON value stays behind
 * `note.get`/`note.read` and the iframe store bridge. Callers that edit or
 * render a detail view opt into the complete state explicitly. Model notes
 * expose business data through their queries, never this legacy state record.
 */
export async function noteView(
  core: Pick<CoreStore, 'getLayout' | 'readRecord' | 'readProjected' | 'readStateDisplay' | 'queryExecutionMeta'>,
  previews: PreviewManager | undefined,
  row: RecordSnapshot<NoteRecord>,
  latestRun?: RecordSnapshot<ExecutionMeta> | null,
  options: { readonly metadataOnly?: boolean; readonly skipDisplayState?: boolean; readonly activeRun?: RecordSnapshot<ExecutionMeta> | null; readonly includeState?: boolean; readonly layout?: RecordSnapshot<CanvasLayoutRecord> | null; readonly projectRun?: (run: ExecutionMeta) => RunSummary; readonly requestActivity?: (run: ExecutionMeta) => 'queued' | 'running' | undefined } = {},
) {
  const note = row.value;
  const contract = readableExecutableContract(note);
  const hasModel = hasStoredModelContract(note);
  const includeState = options.includeState === true && !hasModel;
  const [layout, state] = await Promise.all([
    options.metadataOnly ? null : options.layout === undefined ? core.getLayout(note.id) : options.layout,
    includeState
      ? core.readRecord<JsonValue>('states', note.stateRef)
      : hasModel || options.skipDisplayState ? undefined : core.readStateDisplay(note.stateRef, options.metadataOnly ? ['summary'] : ['summary', 'preview']),
  ]);
  const latest = options.metadataOnly ? undefined : latestRun === undefined
    ? (await core.queryExecutionMeta({ noteId: note.id, limit: 1 })).rows[0]
    : latestRun ?? undefined;
  const active = options.metadataOnly ? undefined : options.activeRun === undefined ? (await activeExecutionsByNote(core, [note.id], options.requestActivity)).get(note.id) : options.activeRun ?? undefined;
  const projectRun = options.projectRun ?? (run => runView(run, { detailLimit: RUN_DETAIL_LIMIT }));
  const activeRun = active && projectRun(active.value);
  const latestRunView = latest && !latest.value.resolvedAt ? projectRun(latest.value) : undefined;
  const activityRun = activeRun ?? latestRunView;
  const value = includeState ? state?.value as JsonValue | undefined : undefined;
  const summary = includeState
    ? projectNoteState(value ?? null)
    : state?.value as NoteStateProjection | undefined;
  const previewKey = summary?.previewKey;
  const runtimePreview = !options.metadataOnly && previewKey ? (await previews?.get(previewKey))?.value ?? { key: previewKey, status: 'unknown' } : undefined;
  const viewUnavailable = Boolean(note.viewEntry && note.capabilityContract && !contract);
  const hasView = Boolean(note.viewEntry) && !viewUnavailable;
  return clean({
    id: note.id, paletteId: note.paletteId, color: note.color, desktopId: note.desktopId, title: note.name, icon: note.icon ?? undefined, purpose: note.purpose, presentationLocale: note.presentationLocale, conversationRole: note.conversationRole ?? 'note', storeRef: note.stateRef, skills: note.skills, workspaceId: note.workspaceId, cwd: note.cwd,
    ...(includeState ? { state: value ?? {}, body: noteBody(value) } : {}),
    stateRevision: options.metadataOnly && !includeState ? undefined : state?.revision,
    summary: summary?.summary ?? note.purpose,
    zIndex: layout?.value.zIndex, x: layout?.value.x ?? DEFAULT_NOTE_POSITION.x, y: layout?.value.y ?? DEFAULT_NOTE_POSITION.y, width: layout?.value.width ?? DEFAULT_COMPACT_WIDTH, height: layout?.value.height ?? DEFAULT_COMPACT_HEIGHT, pinned: layout?.value.pinned ?? false, expandedWidth: layout?.value.expandedWidth ?? DEFAULT_EXPANDED_WIDTH, expandedHeight: fixedExpandedHeight(layout?.value.expandedHeight),
    archived: note.archived, canvasHidden:note.canvasHidden, lifecycle: note.codeVersion ? 'ready' as const : 'building' as const, candidateVersion: note.candidateVersion, candidatePreview: note.candidatePreview && note.candidateVersion ? `/workbench/notes/${encodeURIComponent(note.id)}/view/__checks__/${encodeURIComponent(note.candidateVersion)}/live/compact.png` : undefined, activity: activeRun ? noteActivity(activeRun.status) : note.followingPaused ? 'paused' as const : activityRun ? noteActivity(activityRun.status) : 'idle' as const,
    createdAt: iso(note.createdAt), updatedAt: iso(options.metadataOnly ? note.updatedAt : Math.max(note.updatedAt, state?.updatedAt ?? 0)), revision: row.revision,
    sessionId: note.mainSessionId, hasCode: Boolean(note.codeVersion), codeVersion: note.codeVersion, codePath: note.codePath,
    ...(options.includeState && note.officialTemplate ? { officialTemplate: note.officialTemplate } : {}),
    kind: hasView ? 'view' as const : 'content' as const, viewUrl: hasView ? `/workbench/notes/${note.id}/view/` : undefined, viewUnavailable: viewUnavailable || undefined, runtimePreview,
    activeRunId: active?.key, activeRun,
    actions: contract?.actions.map(({ name }) => ({ name })), latestRun: latestRunView,
    followUp: { enabled: !note.followingPaused }, source: { sessionId: note.sourceSessionId, toolCallId: note.sourceToolCallId, path: note.codePath },
  });
}

export async function latestExecutionsByNote(core: Pick<CoreStore, 'queryExecutionMeta'>, noteIds: readonly string[]): Promise<Map<string, RecordSnapshot<ExecutionMeta>>> {
  const unique = [...new Set(noteIds)];
  const latest = new Map<string, RecordSnapshot<ExecutionMeta>>();
  // Bound request/response sizes while amortizing worker messages per desktop.
  for (let offset = 0; offset < unique.length; offset += 100) {
    const batch = unique.slice(offset, offset + 100);
    const page = await core.queryExecutionMeta({ noteIds: batch, latestPerNote: true, limit: batch.length });
    for (const row of page.rows) if (row.value.noteId) latest.set(row.value.noteId, row);
  }
  return latest;
}

/** Only observed requests and unresolved waits occupy a note's activity slot. */
export async function activeExecutionsByNote(core: Pick<CoreStore, 'queryExecutionMeta'>, noteIds: readonly string[], requestActivity?: (run: ExecutionMeta) => 'queued' | 'running' | undefined): Promise<Map<string, RecordSnapshot<ExecutionMeta>>> {
  const active = new Map<string, RecordSnapshot<ExecutionMeta>>();
  const ranks = new Map<string, number>();
  const choose = (row: RecordSnapshot<ExecutionMeta>, rank: number) => {
    const noteId = row.value.noteId;
    if (!noteId) return;
    const current = active.get(noteId), previousRank = ranks.get(noteId) ?? -1;
    if (rank > previousRank || rank === previousRank && (!current || row.value.startedAt > current.value.startedAt)) {
      active.set(noteId, row); ranks.set(noteId, rank);
    }
  };
  const unique = [...new Set(noteIds)];
  for (let offset = 0; offset < unique.length; offset += 100) {
    const ids = unique.slice(offset, offset + 100);
    const waits = new Map<string, RecordSnapshot<ExecutionMeta>>();
    const progress = new Map<string, number>();
    const sessionKey = (run: ExecutionMeta) => JSON.stringify([run.noteId, run.sessionId]);
    // Scan only unsettled metadata. A single pass replaces latest-row fallbacks
    // and repeated per-note searches for activity hidden by newer receipts.
    for (const filter of [{activeOnly: true}, {status: 'needs-input' as const}]) {
      let cursor: string | undefined;
      do {
        const page = await core.queryExecutionMeta({noteIds: ids, ...filter, limit: 100, ...(cursor ? {cursor} : {})});
        for (const row of page.rows) {
          const run = row.value, activity = requestActivity?.(run);
          const native = run.kind === 'agent' && !!run.sessionId;
          const status = executionStatus(run, {requestActivity: () => activity, needsInput: () => false});
          if (native && activity === 'running') progress.set(sessionKey(run), Math.max(progress.get(sessionKey(run)) ?? -Infinity, run.startedAt));
          if (status === 'needs-input') {
            const key = native ? sessionKey(run) : run.id, previous = waits.get(key);
            if (!previous || run.startedAt > previous.value.startedAt) waits.set(key, row);
          } else if (status === 'running' || status === 'queued' || status === 'cancel-requested') {
            choose(row, run.kind === 'agent' ? activity === 'running' || status === 'running' ? 2 : 1 : 0);
          }
        }
        cursor = page.nextCursor;
      } while (cursor);
    }
    for (const row of waits.values()) {
      const run = row.value;
      if (run.kind === 'agent' && run.sessionId) {
        if ((progress.get(sessionKey(run)) ?? -Infinity) > run.startedAt) continue;
        // A completed continuation retires only its own conversation's wait.
        const completed = (await core.queryExecutionMeta({noteId: run.noteId, sessionId: run.sessionId, kind: 'agent', status: 'completed', limit: 1})).rows[0];
        if (completed && completed.value.startedAt > run.startedAt) continue;
      }
      choose(row, 3);
    }
  }
  return active;
}

/** A bounded detail projection extends the store's authoritative metadata shape. */
interface RunProjection extends ExecutionMeta {
  readonly updatedAt?: number;
  readonly source?: string;
  readonly detail?: string;
  readonly detailAvailable?: boolean;
}

function truncateDetail(value: string, limit: number): string {
  if (value.length <= limit) return value;
  const cut = value.slice(0, limit);
  const last = cut.charCodeAt(cut.length - 1);
  return (last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut) + '…';
}

export function runView(run: ExecutionRef | RunProjection, options: { detailLimit?: number; observation?: ExecutionObservation } = {}): RunSummary {
  const status = executionStatus(run, options.observation);
  const shown: RunStatus = run.hostInterrupted && ['unknown', 'cancelled', 'failed'].includes(status) ? 'interrupted'
    : status === 'cancel-requested' ? 'stopping' : status === 'cancelled' ? 'stopped' : status;
  const source = 'source' in run && typeof run.source === 'string'
    ? truncateDetail(run.source, RUN_SOURCE_LIMIT)
    : 'input' in run && isObject(run.input) && typeof run.input.source === 'string' ? truncateDetail(run.input.source, RUN_SOURCE_LIMIT) : run.kind === 'schedule' ? 'schedule' : undefined;
  const detail = run.status === 'ambiguous'
    ? run.hostInterrupted ? '宿主中断了本轮执行，已保留现有记录' : '没有可确认的运行结果，请查看记录'
    : (() => {
      const providedDetail = 'detail' in run && typeof (run as { detail?: unknown }).detail === 'string'
        ? (run as { detail: string }).detail
        : undefined;
      const providedSummary = 'summary' in run && typeof (run as { summary?: unknown }).summary === 'string'
        ? (run as { summary: string }).summary
        : undefined;
      const rawDetail: string | undefined = providedDetail ?? providedSummary ?? ('result' in run && run.result !== undefined
        ? options.detailLimit === undefined ? JSON.stringify(run.result) ?? undefined : boundedJson(run.result, options.detailLimit)
        : undefined);
      return rawDetail === undefined ? undefined : options.detailLimit === undefined ? rawDetail : truncateDetail(rawDetail, options.detailLimit);
    })();
  const detailTruncated = 'detailTruncated' in run
    ? run.detailTruncated === true
    : options.detailLimit !== undefined && detail !== undefined && detail.endsWith('…');
  // Metadata reads deliberately omit the payload.  The presence of
  // resultBytes therefore means that a bounded detail may still be fetched;
  // it does not mean that the payload has expired.  Only the store's explicit
  // expiry/drop markers may report it as unavailable.
  const detailExpired = ('detailExpired' in run && run.detailExpired === true)
    || ('payloadDropped' in run && run.payloadDropped === true);
  const detailAvailable = !detailExpired && (('result' in run && run.result !== undefined)
    || ('resultBytes' in run && typeof run.resultBytes === 'number' && run.resultBytes > 0));
  return clean({ efficiency: run.efficiency, modelSelection: 'modelSelection' in run ? run.modelSelection as import('./core/types').ScheduleModel | undefined : undefined, id: run.id, source: source === 'user' || source === 'action' || source === 'schedule' || source === 'agent' ? source : undefined, label: run.id.startsWith('inference:') ? 'AI 分析' : run.kind === 'agent' ? 'Agent 工作' : run.kind, status: shown, noteId: run.noteId, sessionId: run.sessionId, startedAt: iso(run.startedAt), finishedAt: iso(run.finishedAt), updatedAt: iso(typeof run.updatedAt === 'number' ? run.updatedAt : run.finishedAt ?? run.startedAt), error: run.error === undefined ? undefined : truncateDetail(run.error, RUN_ERROR_LIMIT), detail, detailTruncated: detailTruncated || undefined, detailExpired: detailExpired ? true : undefined, detailAvailable: detailAvailable ? true : undefined, stoppable: ['running', 'queued', 'needs-input'].includes(status) });
}

/** Event and continuation wakeups share storage with plans, but are owned by their objects. */
export function isInternalSchedule(record: Pick<ScheduleRecord, 'trigger'>): boolean {
  return Boolean(record.trigger && record.trigger.declaration.kind !== 'schedule');
}

export function scheduleView(record: ScheduleRecord, options?: { notePaused?: boolean }): ScheduleSummary {
  const when = record.when;
  const notePaused = options?.notePaused === true;
  const onceDone = record.when.every === 'once' && record.consumedAt !== undefined && record.dispatch?.retryAt === undefined;
  const paused = !onceDone && (record.paused || notePaused);
  const pausedReason = !onceDone && !record.paused && notePaused ? 'note-paused' as const : undefined;
  const status = onceDone
    ? record.dispatch?.status === 'failed' ? 'failed' : record.dispatch?.status === 'ambiguous' ? 'unknown' : record.dispatch?.status === 'started' ? 'active' : 'completed'
    : paused ? 'paused'
    : record.dispatch?.status === 'failed' ? 'failed'
    : record.dispatch?.status === 'ambiguous' ? 'unknown'
    : 'active';
  return clean({ reminder: record.target.reminder, modelSelection: record.modelSelection, desktopId: record.target.desktopId, action: record.target.action, query: record.target.query, connectionId: record.target.connectionId, id: record.id, name: scheduleDisplayName(record), noteId: record.target.noteId, status, pausedReason, internal: isInternalSchedule(record) || undefined, rule: scheduleRuleText(when), timeZone: when.every === 'interval' ? 'UTC' : when.timeZone, nextRunAt: paused ? undefined : iso(record.dispatch?.retryAt ?? (onceDone ? undefined : record.dueAt)), lastRunAt: iso(record.lastDueAt), executionId: record.dispatch?.executionId, executionStatus: record.dispatch?.status, prompt: record.target.prompt, lastResult: record.dispatch?.error, draft: record.draft || undefined });
}

function scheduleRuleText(when: ScheduleRecord['when']): string {
  if (when.every === 'interval') return intervalRule(when.intervalMs);
  if (when.every === 'once') return when.at.replace('T', ' ');
  if (when.every === 'week') return `${WEEKDAY_CODES[when.weekday]} ${when.at}`;
  return when.at;
}

/** The largest unit that divides the interval evenly, so rule text never carries long decimals. */
function intervalRule(intervalMs: number): string {
  if (intervalMs % 3_600_000 === 0) return `every ${intervalMs / 3_600_000} hours`;
  if (intervalMs % 60_000 === 0) return `every ${intervalMs / 60_000} minutes`;
  return `every ${Math.max(1, Math.round(intervalMs / 1000))} seconds`;
}

/** Machine-generated names embed full object UUIDs; keep the prefix a person recognises. */
const EMBEDDED_OBJECT_ID = /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/gi;
function scheduleDisplayName(record: ScheduleRecord): string {
  const raw = String(record.target.name ?? record.id);
  // Follow-ups without an owner name use their ID; display their purpose instead.
  const followup = raw === record.id ? /^agent-followup:(.+)$/.exec(raw)?.[1] : undefined;
  const text = followup ? `自动续作 · ${followup}` : raw;
  return text.replace(EMBEDDED_OBJECT_ID, match => `${match.slice(0, 8)}…`);
}
export function notificationView(record: import('./core/types').NotificationRecord | import('./core/types').NotificationMetadata): NotificationSummary {
  const body = 'body' in record && typeof record.body === 'string' ? record.body : undefined;
  const preview = typeof record.bodyPreview === 'string' ? record.bodyPreview : '';
  const kind = notificationKind(record.kind);
  const target = notificationTarget(record.target);
  const source = record.sourceScheduleId ? 'schedule' : record.sourceNoteId ? 'note' : record.sourceConnectionId || target?.type === 'connection' ? 'connection' : record.sourceSessionId || target?.type === 'conversation' ? 'conversation' : 'system';
  return clean({ id: record.key, key: record.key, source, kind,
    homeMessage: record.homeMessage,
    occurrenceId: record.occurrenceId, occurredAt: iso(record.occurredAt),
    summary: briefReply(record.summary ?? plainSummary(body ?? preview)), title: record.title ?? '工作台更新', body, bodyLoaded: body !== undefined,
    noteId: record.sourceNoteId, scheduleId: record.sourceScheduleId, runId: record.sourceExecutionId, href: record.href, createdAt: iso(record.createdAt), readAt: iso(record.readAt),
    archivedAt: iso(record.archivedAt), clearedAt: iso(record.clearedAt),
    resolvedAt: iso(record.resolvedAt), target: !record.notificationSessionId && record.sourceScheduleId && record.sourceExecutionId ? { type: 'execution' as const, id: record.sourceExecutionId } : target, rawTarget: record.target });
}
function notificationTarget(value: JsonValue | undefined): NotificationTarget | undefined {
  if (!isObject(value) || typeof value.id !== 'string') return undefined;
  const type = value.type;
  if (type !== 'conversation' && type !== 'note' && type !== 'execution' && type !== 'file' && type !== 'connection' && type !== 'schedule') return undefined;
  return { type, id: value.id, ...(typeof value.path === 'string' ? { path: value.path } : {}) };
}

export function noteActivity(status: RunStatus): import('./protocol').NoteActivity {
  return status === 'queued' || status === 'stopping' ? 'running' : status === 'interrupted' ? 'unknown' : status === 'stopped' ? 'paused' : status;
}

/** Both snapshot and detail expose the same browser interaction contract. */
export function interactionView(item: Interaction): SessionInteraction {
  return {
    ...item,
    prompt: item.title,
    questions: item.questions?.map(question => ({
      ...question,
      options: question.options?.map(option => ({ label: option.label, value: option.label })),
    })),
  };
}
