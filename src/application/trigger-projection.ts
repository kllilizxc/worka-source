import type { NoteExecutableContract } from '@dsh-workbench/runtime/internal';
import type { CoreStore } from '../core/store';
import type { NoteRecord, RecordSnapshot, ScheduleRecord, SessionRef } from '../core/types';
import type { TriggerSummary } from '../protocol';
import { readableExecutableContract } from '../note-capabilities';
import { MANAGED_JOB_ACTIVE_PREFIX, MANAGED_JOB_LIMIT, MANAGED_JOB_PREFIX, type ManagedJob } from '../runtime/managed-jobs';
import { triggerKey, triggerOutcomeKey, type NoteInvocation, type TriggerOutcomePointer, type TriggerRecord } from '../runtime/triggers';

const BATCH = 32;
const EMBEDDED_OBJECT_ID = /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/gi;
type ReadCore = Pick<CoreStore, 'queryRecords'>;

/** A bounded set of point reads; pagination also respects the storage byte ceiling. */
async function readKeys<T>(core: ReadCore, table: string, keys: readonly string[]): Promise<Map<string, RecordSnapshot<T>>> {
  const result = new Map<string, RecordSnapshot<T>>();
  const unique = [...new Set(keys)];
  for (let offset = 0; offset < unique.length; offset += BATCH) {
    const batch = unique.slice(offset, offset + BATCH);
    let cursor: string | undefined;
    for (let pageCount = 0; pageCount < batch.length; pageCount++) {
      const page = await core.queryRecords<T>(table, { keys: batch, limit: BATCH, cursor });
      for (const row of page.rows) result.set(row.key, row);
      cursor = page.nextCursor;
      if (!cursor) break;
    }
    if (cursor) throw new Error('Trigger projection exceeded its bounded key reads');
  }
  return result;
}

function cleanLabel(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  return trimmed.replace(/\s+/g, ' ').replace(EMBEDDED_OBJECT_ID, match => `${match.slice(0, 8)}…`).slice(0, 80);
}

function operationTitle(contract: NoteExecutableContract | undefined, name: string | undefined): string | undefined {
  if (!contract || !name) return undefined;
  const capability = contract.actions.find(item => item.name === name);
  const desc = capability?.description?.trim();
  if (!desc || desc === capability!.name || /^Existing note (?:action|mutation|query)\b/i.test(desc)) return undefined;
  return cleanLabel(desc.split(/[。！？；;\n]|，|\.\s+/u)[0]);
}

function scheduleTitle(schedule: ScheduleRecord | undefined): string | undefined {
  if (!schedule) return undefined;
  const raw = schedule.target.name?.trim();
  return raw && raw !== schedule.id ? cleanLabel(raw) : undefined;
}

/** Read durable live pointers and the latest declaration outcomes, without scanning history. */
export async function projectNoteTriggers(core: ReadCore, notes: readonly NoteRecord[], cancellation: { available: boolean; running: boolean }): Promise<TriggerSummary[]> {
  const visible = new Map(notes.filter(note => !note.archived && !!note.codeVersion).map(note => [note.id, note]));
  const contracts = new Map([...visible.values()].map(note => [note.id, readableExecutableContract(note)]));
  const declarations = [...visible.values()].flatMap(note => (contracts.get(note.id)?.triggers ?? []).map(declaration => ({ note, declaration })));
  const records = await readKeys<TriggerRecord | TriggerOutcomePointer>(core, 'records',
    declarations.flatMap(({ note, declaration }) => [triggerKey(note.id, declaration.id), triggerOutcomeKey(note.id, declaration.id)]));
  const result: TriggerSummary[] = [];
  const invocationKeys = declarations.flatMap(({ note, declaration }) => {
    const pointer = records.get(triggerOutcomeKey(note.id, declaration.id))?.value as TriggerOutcomePointer | undefined;
    return pointer?.taskId ? [`__worka:invocation:${pointer.taskId}`] : [];
  });
  const invocations = await readKeys<NoteInvocation>(core, 'records', invocationKeys);
  for (const { note, declaration } of declarations) {
    const record = records.get(triggerKey(note.id, declaration.id))?.value as TriggerRecord | undefined;
    const pointer = records.get(triggerOutcomeKey(note.id, declaration.id))?.value as TriggerOutcomePointer | undefined;
    const outcome = pointer && invocations.get(`__worka:invocation:${pointer.taskId}`)?.value;
    const name = operationTitle(contracts.get(note.id), declaration.target.name);
    result.push({ id: declaration.id, ...(name ? { name } : {}), noteId: note.id, source: 'note-code', kind: declaration.on.type,
      ...(note.followingPaused || note.marketBlocked ? { paused: true } : {}),
      ...(declaration.on.type === 'interval' && record?.enabled && record.nextAt !== undefined && !record.activeTaskId && !note.followingPaused && !note.marketBlocked ? { nextFireAt: new Date(record.nextAt).toISOString() } : {}),
      ...(outcome ? { lastOutcome: outcome.status, ...(outcome.error ? { lastError: outcome.error.slice(0, 1024) } : {}) } : {}),
    });
  }

  // Admission limits the entire active index to 1024. Finished jobs leave the projection immediately.
  const ids = new Set<string>();
  let cursor: string | undefined;
  const pageLimit = 1000;
  for (let pages = 0; pages < Math.ceil(MANAGED_JOB_LIMIT / pageLimit); pages++) {
    const page = await core.queryRecords<{ id: string }>('records', { prefix: MANAGED_JOB_ACTIVE_PREFIX, limit: pageLimit, cursor });
    for (const row of page.rows) ids.add(row.value.id);
    cursor = page.nextCursor;
    if (!cursor) break;
  }
  if (cursor || ids.size > MANAGED_JOB_LIMIT) throw new Error('Managed job active index exceeds admission capacity');
  const jobs = await readKeys<ManagedJob>(core, 'records', [...ids].map(id => MANAGED_JOB_PREFIX + id));
  const liveJobs: ManagedJob[] = [];
  for (const { value: job } of jobs.values()) {
    const note = visible.get(job.noteId);
    if (!note || job.codeVersion && job.codeVersion !== note.codeVersion) continue;
    if (job.status === 'completed' || job.status === 'failed' || job.result?.status === 'cancelled') continue;
    if (job.status === 'unknown' && job.executionSlotReleased) continue;
    liveJobs.push(job);
  }
  const completionKeys = liveJobs.flatMap(job => job.status === 'completing' && job.completionId ? [`__worka:invocation:${job.completionId}`] : []);
  const completions = completionKeys.length ? await readKeys<NoteInvocation>(core, 'records', completionKeys) : new Map<string, RecordSnapshot<NoteInvocation>>();
  const activeJobs = liveJobs.filter(job => {
    if (job.status !== 'completing' || !job.completionId) return true;
    const status = completions.get(`__worka:invocation:${job.completionId}`)?.value.status;
    return status !== 'completed' && status !== 'failed' && status !== 'blocked';
  });
  const scheduleIds = activeJobs.flatMap(job => job.caller?.scheduleId ? [job.caller.scheduleId] : []);
  const sessionIds = activeJobs.flatMap(job => typeof job.input?.request?.sessionId === 'string' && job.input.request.sessionId ? [job.input.request.sessionId] : []);
  const [schedules, sessions] = await Promise.all([
    scheduleIds.length ? readKeys<ScheduleRecord>(core, 'schedules', scheduleIds) : Promise.resolve(new Map<string, RecordSnapshot<ScheduleRecord>>()),
    sessionIds.length ? readKeys<SessionRef>(core, 'sessions', sessionIds) : Promise.resolve(new Map<string, RecordSnapshot<SessionRef>>()),
  ]);
  for (const job of activeJobs) {
    const note = visible.get(job.noteId)!;
    const contract = contracts.get(job.noteId);
    const sessionName = job.input?.request?.sessionId ? cleanLabel(sessions.get(job.input.request.sessionId)?.value.title) : undefined;
    const distinctSessionName = sessionName && sessionName !== note.name?.trim() ? sessionName : undefined;
    const name = cleanLabel(job.input?.title)
      ?? (job.caller?.scheduleId ? scheduleTitle(schedules.get(job.caller.scheduleId)?.value) : undefined)
      ?? distinctSessionName
      ?? operationTitle(contract, job.sourceAction)
      ?? operationTitle(contract, job.input?.onComplete?.name);
    const canCancel = cancellation.available && !job.result && !job.cancelRequested && (job.status === 'queued' || job.status === 'running' && cancellation.running);
    const error = job.error ?? job.result?.error;
    const outcome = (job.status === 'settled' || job.status === 'completing') ? job.status : job.result?.status ?? job.status;
    result.push({ id: job.id, ...(name ? { name } : {}), noteId: job.noteId, source: 'managed-job', kind: job.input?.mode === 'infer' ? 'infer' : 'agent',
      lastOutcome: outcome, ...(error ? { lastError: error.slice(0, 1024) } : {}), ...(canCancel ? { canCancel: true } : {}) });
  }
  return result;
}
