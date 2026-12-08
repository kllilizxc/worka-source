import { automaticNotification } from '../notification-owner';
import { createHash } from 'node:crypto';
import type { CoreStore } from '../core/store';
import type { RecordCommitWrite } from '../core/types';
import { SerialLanes } from './serial-lanes';
import { readableExecutableContract } from '../note-capabilities';
import { readWorkaLocale } from '../worka-locale';
import { isEnglish } from '../generation-locale';

const lanes = new WeakMap<CoreStore, SerialLanes>();
export function actionLanes(core: CoreStore): SerialLanes {
  let current = lanes.get(core);
  if (!current) lanes.set(core, current = new SerialLanes());
  return current;
}
export const actionLaneKey = (noteId: string, action: string) => JSON.stringify([noteId, action]);
const keyFor = (noteId: string, action: string) => '__worka:scheduled-action-manual:'
  + createHash('sha256').update(actionLaneKey(noteId, action)).digest('hex');
const noticeKey = (noteId: string, action: string) => `action-repair:${keyFor(noteId, action).slice('__worka:scheduled-action-manual:'.length)}`;
type Owner = { kind: 'schedule' | 'trigger'; id: string };
interface Fence { owner: Owner; phase: 'active' | 'manual' }
async function ownerStatus(core: CoreStore, owner: Owner): Promise<string | undefined> {
  return owner.kind === 'schedule' ? (await core.getExecutionMeta(owner.id))?.value.status
    : (await core.readRecord<{status:string}>('records', `__worka:invocation:${owner.id}`))?.value.status;
}
/** Join an explicit recovery to its owner's transaction, without releasing a newer occurrence. */
export async function stageAutomaticActionRelease(core: CoreStore, noteId: string, action: string, owner: Owner): Promise<RecordCommitWrite[]> {
  const row = await core.readRecord<Fence>('records', keyFor(noteId, action));
  return row?.value.owner.kind === owner.kind && row.value.owner.id === owner.id
    ? [{ table: 'records', key: row.key, delete: true, expectedRevision: row.revision }] : [];
}
/** Explicit acknowledgement releases only the occurrence the user inspected. */
export async function resolveActionRepair(core: CoreStore, notificationId: string, occurrenceId: string | undefined): Promise<void> {
  const notice = await core.getNotification(notificationId);
  if (!notice || !occurrenceId || notice.value.occurrenceId !== occurrenceId) throw new Error('Repair entry changed; reopen it before confirming');
  const suffix = notificationId.slice('action-repair:'.length);
  if (!/^[0-9a-f]{64}$/.test(suffix)) throw new Error('Invalid repair entry');
  const key = `__worka:scheduled-action-manual:${suffix}`, row = await core.readRecord<Fence>('records', key);
  if (row && row.value.phase === 'manual' && row.value.owner.id === occurrenceId) {
    await core.deleteRecord('records', key, { expectedRevision: row.revision });
  }
  await core.resolveNotification(notificationId, { occurrenceId });
}
/** Avoid staging a fresh periodic occurrence while fenced; repair an interrupted marker conservatively. */
export async function automaticActionBlocked(core: CoreStore, noteId: string, action: string): Promise<boolean> {
  // The owner may be between marker persistence and its durable start record.
  const lanes = actionLanes(core), lane = actionLaneKey(noteId, action);
  if (lanes.has(lane)) return true;
  const row = await core.readRecord<Fence>('records', keyFor(noteId, action));
  if (!row) return false;
  const status = await ownerStatus(core, row.value.owner);
  if (status === 'completed' || status === 'cancelled' || row.value.owner.kind === 'trigger' && status === 'queued') return false;
  if ((row.value.phase !== 'manual' || row.value.owner.kind === 'schedule') && (!status || !['accepted', 'started', 'running', 'waiting'].includes(status)))
    await lanes.tryRun(lane, () => finishAutomaticAction(core, noteId, action, row.value.owner, true));
  return true;
}
/** Check eligibility and defer replacing the fence. Both steps run under the shared action lane. */
export async function prepareAutomaticActionClaim(core: CoreStore, noteId: string, action: string, owner: Owner, manual = false): Promise<(() => Promise<void>) | undefined> {
  const key = keyFor(noteId, action), previous = await core.readRecord<Fence>('records', key);
  if (previous) {
    const status = await ownerStatus(core, previous.value.owner);
    // A trigger still queued never crossed its durable execution claim.
    const finished = status === 'completed' || status === 'cancelled' || previous.value.owner.kind === 'trigger' && status === 'queued';
    const running = status !== undefined && ['accepted', 'started', 'running', 'waiting'].includes(status);
    // A fresh timer ID is not evidence that an earlier external effect failed.
    // Only the original receipt or explicit recovery releases this action.
    if (!finished && (!manual || running)) {
      // A schedule can lose its review entry after this fence became manual.
      if (!running && (previous.value.phase !== 'manual' || previous.value.owner.kind === 'schedule'))
        await finishAutomaticAction(core, noteId, action, previous.value.owner, true);
      return undefined;
    }
  }
  return async () => {
    if (previous) {
      const notice = await core.getNotification(noticeKey(noteId, action));
      if (notice && !notice.value.resolved) await core.resolveNotification(notice.key);
    }
    await core.writeRecord('records', key, { owner, phase: 'active' } satisfies Fence,
      { expectedRevision: previous?.revision ?? null });
  };
}
/** Called under the shared action lane, before the external action starts. */
export async function claimAutomaticAction(core: CoreStore, noteId: string, action: string, owner: Owner, manual = false): Promise<boolean> {
  const claim = await prepareAutomaticActionClaim(core, noteId, action, owner, manual);
  if (!claim) return false;
  await claim();
  return true;
}
/** The owner outcome is already durable. A failed update leaves the active marker in place. */
export async function finishAutomaticAction(core: CoreStore, noteId: string, action: string, owner: Owner, manual: boolean) {
  if (!manual) {
    const release = await stageAutomaticActionRelease(core, noteId, action, owner);
    if (release.length) await core.commitRecords(release);
    const notice = await core.getNotification(noticeKey(noteId, action));
    if (notice && !notice.value.resolved && notice.value.occurrenceId === owner.id)
      await core.resolveNotification(notice.key, { occurrenceId: owner.id });
    return;
  }
  const key = keyFor(noteId, action), row = await core.readRecord<Fence>('records', key);
  if (!row || row.value.owner.kind !== owner.kind || row.value.owner.id !== owner.id) return;
  if (row.value.phase !== 'manual') await core.writeRecord('records', key, { owner, phase: 'manual' } satisfies Fence,
    { expectedRevision: row.revision });
  const notificationKey = noticeKey(noteId, action);
  // Schedule review can release only the fence for the plan's current note and action.
  if (owner.kind === 'schedule') {
    const execution = (await core.getExecutionMeta(owner.id))?.value;
    if (execution?.status === 'completed' || execution?.status === 'cancelled') return;
    const schedule = execution?.scheduleId ? (await core.getSchedule(execution.scheduleId))?.value : undefined;
    if (schedule?.dispatch?.executionId === owner.id && schedule.target.noteId === noteId && schedule.target.action === action) return;
    if ((await core.getNotification(notificationKey))?.value.occurrenceId === owner.id) return;
  }
  const english = isEnglish(await readWorkaLocale(core));
  const note = (await core.getNote(noteId).catch(() => undefined))?.value;
  const noteTitle = note?.name?.trim() || noteId;
  const actionMeta = note ? readableExecutableContract(note)?.actions.find(item => item.name === action) : undefined;
  const actionLabel = actionMeta?.description?.split(/[。.\n]/u)[0]?.trim() || action;
  const notice = await automaticNotification(core, { key: notificationKey, kind: 'action', occurrenceId: owner.id,
    title: english ? `Note "${noteTitle}" has an automatic action to review` : `便笺「${noteTitle}」的自动动作需核对`,
    body: english ? `Automatic repeats for "${actionLabel}" are paused. Open the note and check the previous result before resuming.`
      : `自动动作「${actionLabel}」已暂停重复运行。请打开便笺核对上次操作的结果后再恢复。`,
    sourceNoteId: noteId, target: {type:'note',id:noteId}, resolved: false }, {noteId,needsAttention:true});
  if (notice) await core.upsertNotification(notice);
}
