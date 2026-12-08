
import { notePictureLane, removeNotePictures } from './note-picture-store';
import { RUN_LIST_LIMIT } from './view-projections';
import { revokeNoteFiles } from './note-files';
import { SerialLanes } from './execution/serial-lanes';
import { lstat, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { SessionRef } from './core/types';
import { removeUnpinnedNoteBuilds } from '../scripts/app-backup.mjs';

/** Explicit application ports; the composition root is never a dependency. */
export interface NoteLifecycleCapabilities {
  readonly dataRoot: string;
  readonly core: import('./core/store').CoreStore;
  readonly desktopTemplates?: Pick<import('./desktop-template').DesktopTemplates, 'sources'>;
  readonly engine?: import('./application/contracts').CodeEngine | undefined;
  readonly previews?: import('./preview').PreviewManager | undefined;
  readonly scheduler?: import('./core/scheduler').ScheduleEngine | undefined;
  readonly skillConnections: import('./skill-connection-model').SkillConnectionRegistry;
  readonly providerDependencies?: Pick<import('./provider-dependencies').ProviderDependencies, 'release'>;
  readonly stopRun: import('./application/sessions').SessionApplication['stopRun'];
}

// The same note can be reached through narrowed host capabilities that wrap
// CoreStore, so order by note identity rather than wrapper identity.
const lifecycleLanes = new SerialLanes();

/** Serialize compensation with placement and deletion of this draft. */
export function withNoteLifecycle<T>(noteId: string, work: () => Promise<T>) {
  return lifecycleLanes.run(noteId, work);
}

/** Quiesce the owner before removing anything that its background work uses. */
export async function archiveNote(service: NoteLifecycleCapabilities, noteId: string, options: { deleting?: boolean } = {}) {
  await service.core.archiveNote(noteId);
  let cursor: string | undefined;
  do {
    const page = await service.core.queryExecutionMeta({ noteId, activeOnly: true, limit: RUN_LIST_LIMIT, cursor });
    for (const run of page.rows) {
      if (run.value.kind === 'schedule' && await service.scheduler?.cancelExecution(run.key)) continue;
      if (run.value.sessionId) await service.stopRun(run.key);
    }
    cursor = page.nextCursor;
  } while (cursor);
  for (const preview of await service.previews?.list() ?? []) {
    if (preview.value.noteId === noteId) await service.previews?.stop(preview.value.key);
  }
  await service.engine?.stop(noteId, { preserveView: !options.deleting });
}

export function deleteNote(service: NoteLifecycleCapabilities, noteId: string, options: { buildingOnly?: boolean; dataRoot?: string } = {}) {
  return lifecycleLanes.run(noteId, () => notePictureLane(service.dataRoot, noteId, async () => {
    const note = await service.core.getNote(noteId);
    if (!note) {
      // Deletion may have committed before provider teardown failed or the host stopped.
      await removeNotePictures(service.dataRoot, noteId);
      await service.providerDependencies?.release(noteId);
      return;
    }
    if (options.buildingOnly && note.value.codeVersion) throw new Error('只有制作中的便笺可以丢弃；已启用的便笺请归档');
    await archiveNote(service, noteId, { deleting: true });
    // Keep immutable upload tombstones so recreating an ID cannot revive prior refs.
    await revokeNoteFiles(service.core, noteId);
    for (const schedule of await service.core.listSchedules()) {
      if (schedule.value.target.noteId === noteId) await service.core.deleteSchedule(schedule.key);
    }
    // A relation owns its history and receipts. Removing a member stops future
    // coordination, while the relation remains available for inspection.
    for (const relation of await service.skillConnections.list()) {
      if (relation.nodeIds.includes(noteId) && !relation.archived) {
        // Desktop intake reconciles its live sources independently. Removing one
        // member must not permanently pause follow-up for every other source.
        if (relation.defaultFollowUp) continue;
        await service.skillConnections.archive(relation.id, relation.revision);
      }
    }
    for (const notification of await service.core.listNotifications()) {
      if (notification.value.sourceNoteId === noteId) await service.core.archiveNotification(notification.key);
    }
    for (const session of await service.core.listRecords<SessionRef>('sessions', { where: value => value.noteId === noteId })) {
      await service.core.updateRecord<SessionRef>('sessions', session.key, current => {
        const { noteId: _owner, delegationId: _task, delegationStateRef: _state, connectionContext: _connection, ...history } = current!;
        return { ...history, ...(history.desktopId || !note.value.desktopId ? {} : { desktopId: note.value.desktopId }) };
      }, { expectedRevision: session.revision });
    }
    await service.core.deleteRecord('canvas_layouts', noteId);
    // The note's private database goes with it; nothing else can read it.
    for await (const row of service.core.scanRecords('note_db', { prefix: `${noteId}/`, filters: [{ field: 'owner', value: noteId }] })) await service.core.deleteRecord('note_db', row.key);
    // Keep the owner until cleanup succeeds, so failed deletion can be retried.
    if (note.value.desktopId) await service.desktopTemplates?.sources.deleteManagedNoteSource(note.value.desktopId, noteId);
    // Only generated per-note directories belong to this deletion. Bound source
    // projects and arbitrary author directories remain the user's files.
    const project = note.value.desktopId ? await service.desktopTemplates?.sources.get(note.value.desktopId) : null;
    if (!/^[^/\\\0]+$/.test(noteId) || noteId === '.' || noteId === '..') throw new Error('无效的便笺目录');
    const directories = ['builds'];
    if (!project && note.value.codePath && resolve(note.value.codePath) === resolve(service.dataRoot, 'notes', noteId)) directories.push('notes');
    for (const kind of directories) {
      if (kind === 'builds') { await removeUnpinnedNoteBuilds(service.dataRoot, noteId); continue; }
      const parent = resolve(service.dataRoot, kind);
      const info = await lstat(parent).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return undefined;
        throw error;
      });
      if (!info) continue;
      if (!info.isDirectory() || info.isSymbolicLink()) throw new Error(`便笺目录不是受管理的文件夹：${kind}`);
      await rm(resolve(parent, noteId), { recursive: true, force: true });
    }
    await removeNotePictures(service.dataRoot, noteId);
    await service.core.deleteRecord('notes', noteId);
    // Archive/pause retain dependencies. Permanent deletion releases only this note's claims;
    // startup recovery repeats this after a crash between the note commit and provider cleanup.
    await service.providerDependencies?.release(noteId);
  }));
}

/** Publish visibility only if the authoritative project can register this note.
 * Source adoption and manifest writes are owned by DesktopSourceProjects.
 */
export function makeNoteVisible(service: {
  core: Pick<import('./core/store').CoreStore, 'getNote' | 'updateNote'>;
  desktopTemplates?: NoteLifecycleCapabilities['desktopTemplates'];
  registerNoteSource?: (desktopId: string, noteId: string) => Promise<void>;
}, noteId: string, mode: 'place' | 'restore' | 'unhide', afterVisible?: (mode: 'place' | 'restore' | 'unhide', changed: boolean) => Promise<void>) {
  return lifecycleLanes.run(noteId, async () => {
    const before = await service.core.getNote(noteId);
    if (!before) throw new Error('找不到便笺');
    const changed = mode === 'place' || mode === 'unhide' ? !!before.value.canvasHidden : !!before.value.archived;
    const row = changed ? mode === 'place' || mode === 'unhide'
      ? await service.core.updateNote(noteId, { canvasHidden: false }, { expectedRevision: before.revision })
      : await service.core.updateNote(noteId, { archived: false, followingPaused: true }, { expectedRevision: before.revision })
      : before;
    try {
      if (row.value.desktopId) {
        if (service.registerNoteSource) await service.registerNoteSource(row.value.desktopId, noteId);
        else await service.desktopTemplates?.sources.registerNote(row.value.desktopId, noteId);
      }
    } catch (error) {
      if (changed) {
        try {
          await service.core.updateNote(noteId, mode === 'place' || mode === 'unhide' ? { canvasHidden: before.value.canvasHidden }
            : { archived: before.value.archived, followingPaused: before.value.followingPaused }, { expectedRevision: row.revision });
        } catch (recoveryError) {
          throw new AggregateError([error, recoveryError], '便笺可见性或源码已被其他操作修改，已保留最新记录，请重试');
        }
      }
      throw error;
    }
    // A previous runtime resume can fail after visibility was committed.
    // Retry it for an already-visible note without changing its pause policy.
    if (changed || mode === 'restore') await afterVisible?.(mode, changed);
    return changed;
  });
}
