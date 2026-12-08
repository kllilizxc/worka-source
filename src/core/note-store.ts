import { defaultNotePalette, randomNotePalette } from '@dsh-workbench/runtime/internal';
import type { NoteIndex } from './note-index';
import { applyPatch } from './record-patch';
import type { CoreStore } from './store';
import { CoreRecordNotFoundError } from './store-errors';
import { nextDueAt } from './timezone';
import type { JsonValue, NoteInput, NoteRecord, NoteSearchOptions, RecordSnapshot, RecordWriteOptions, ScheduleRecord } from './types';

type NoteRecords = Pick<CoreStore, 'commitRecords' | 'listRecords' | 'listSchedules' | 'readRecord' | 'ready' | 'updateRecord' | 'writeRecord'>;
/** Note identity, state ownership and following policy; persistence belongs to the record store. */
export class NoteStore {
  constructor(private readonly store: NoteRecords, private readonly noteIndex: NoteIndex, private readonly now: () => number, private readonly idFactory: () => string) {}
  async createNote(
    input: NoteInput,
    initialState?: JsonValue,
  ): Promise<RecordSnapshot<NoteRecord>> {
    const id = input.id ?? this.idFactory()
    const stateRef = input.stateRef ?? `${id}:state`
    const now = this.now()
    const used = !input.paletteId && input.desktopId
      ? (await this.listNotes({ desktopId: input.desktopId }))
          .filter(row => !row.value.canvasHidden && row.key !== id)
          .sort((a, b) => b.value.updatedAt - a.value.updatedAt)
          .slice(0, 16)
          .map(row => row.value.paletteId ?? defaultNotePalette(row.value.id))
      : undefined
    const note: NoteRecord = {
      ...(input.skills ? { skills: [...input.skills] } : {}),
      ...(input.cwd ? { cwd: input.cwd } : {}),
      id,
      name: input.name,
      paletteId: input.paletteId ?? randomNotePalette(used),
      ...(input.color ? { color: input.color } : {}),
      ...(input.desktopId ? { desktopId: input.desktopId } : {}),
      ...(input.purpose === undefined ? {} : { purpose: input.purpose }),
      ...(input.presentationLocale === undefined ? {} : { presentationLocale: input.presentationLocale }),
      stateRef,
      ...(input.conversationRole === undefined ? {} : { conversationRole: input.conversationRole }),
      ...(input.mainSessionId === undefined ? {} : { mainSessionId: input.mainSessionId }),
      ...(input.sourceSessionId === undefined ? {} : { sourceSessionId: input.sourceSessionId }),
      ...(input.sourceToolCallId === undefined ? {} : { sourceToolCallId: input.sourceToolCallId }),
      ...(input.codePath === undefined ? {} : { codePath: input.codePath }),
      ...(input.codeVersion === undefined ? {} : { codeVersion: input.codeVersion }),
      ...(input.viewEntry === undefined ? {} : { viewEntry: input.viewEntry }),
      ...(input.workspaceId === undefined ? {} : { workspaceId: input.workspaceId }),
      ...(input.canvasHidden === undefined ? {} : { canvasHidden: input.canvasHidden }),
      archived: input.archived ?? false,
      followingPaused: input.followingPaused ?? false,
      createdAt: input.createdAt ?? now,
      updatedAt: input.updatedAt ?? now,
    }
    // A new state and its owner are one recoverable publication. Shared state
    // is checked under the same barrier, but is never rewritten or adopted.
    if (initialState === undefined && input.stateRef !== undefined) {
      const existingState = await this.store.readRecord('states', stateRef)
      if (!existingState) throw new CoreRecordNotFoundError('states', stateRef)
      await this.store.commitRecords([{ table: 'notes', key: id, value: note, expectedRevision: null }], {
        checks: [{ table: 'states', key: stateRef, expectedRevision: existingState.revision }],
      })
    } else {
      await this.store.commitRecords([
        { table: 'states', key: stateRef, value: initialState === undefined ? {} : initialState, expectedRevision: null, ...(initialState === undefined ? {provisionalFor: id} : {}) },
        { table: 'notes', key: id, value: note, expectedRevision: null },
      ])
    }
    return (await this.store.readRecord<NoteRecord>('notes', id))!
  }

  async registerNote(
    note: NoteInput & { readonly id: string },
    options: RecordWriteOptions = { expectedRevision: null },
  ): Promise<RecordSnapshot<NoteRecord>> {
    const now = this.now()
    const stateRef = note.stateRef ?? `${note.id}:state`
    const value: NoteRecord = {
      id: note.id,
      name: note.name,
      paletteId: note.paletteId ?? defaultNotePalette(note.id),
      ...(note.color ? { color: note.color } : {}),
      ...(note.desktopId ? { desktopId: note.desktopId } : {}),
      ...(note.purpose === undefined ? {} : { purpose: note.purpose }),
      ...(note.presentationLocale === undefined ? {} : { presentationLocale: note.presentationLocale }),
      stateRef,
      ...(note.conversationRole === undefined ? {} : { conversationRole: note.conversationRole }),
      ...(note.mainSessionId === undefined ? {} : { mainSessionId: note.mainSessionId }),
      ...(note.sourceSessionId === undefined ? {} : { sourceSessionId: note.sourceSessionId }),
      ...(note.sourceToolCallId === undefined ? {} : { sourceToolCallId: note.sourceToolCallId }),
      ...(note.codePath === undefined ? {} : { codePath: note.codePath }),
      ...(note.codeVersion === undefined ? {} : { codeVersion: note.codeVersion }),
      ...(note.viewEntry === undefined ? {} : { viewEntry: note.viewEntry }),
      ...(note.skills === undefined ? {} : { skills: [...note.skills] }),
      ...(note.cwd === undefined ? {} : { cwd: note.cwd }),
      ...(note.workspaceId === undefined ? {} : { workspaceId: note.workspaceId }),
      archived: note.archived ?? false,
      followingPaused: note.followingPaused ?? false,
      createdAt: note.createdAt ?? now,
      updatedAt: note.updatedAt ?? now,
    }
    return this.store.writeRecord('notes', note.id, value, options)
  }

  async getNote(noteId: string): Promise<RecordSnapshot<NoteRecord> | undefined> {
    return this.store.readRecord<NoteRecord>('notes', noteId)
  }

  async listNotes(options: NoteSearchOptions = {}): Promise<readonly RecordSnapshot<NoteRecord>[]> {
    await this.store.ready
    const query = options.query?.trim().toLocaleLowerCase()
    return this.store.listRecords<NoteRecord>('notes', {
      ...(options.desktopId ? { keys: this.noteIndex.forDesktop(options.desktopId), index: { field: "desktopId", value: options.desktopId } } : {}),
      where: note => {
        if (!options.includeArchived && note.archived) return false
        if (options.workspaceId !== undefined && note.workspaceId !== options.workspaceId) return false
        return !query || [note.name, note.purpose ?? '', note.id].join('\n').toLocaleLowerCase().includes(query)
      },
    })
  }

  async notesForState(ref: string): Promise<readonly RecordSnapshot<NoteRecord>[]> {
    await this.store.ready
    return this.store.listRecords<NoteRecord>('notes', { keys: this.noteIndex.forState(ref), index: { field: "stateRef", value: ref } })
  }

  async findNotes(query: string, options: Omit<NoteSearchOptions, 'query'> = {}) {
    return this.listNotes({ ...options, query })
  }

  async updateNote(
    noteId: string,
    patch: Partial<NoteRecord>,
    options: RecordWriteOptions = {},
  ): Promise<RecordSnapshot<NoteRecord>> {
    const { id: _id, createdAt: _createdAt, ...safePatch } = patch
    return this.store.updateRecord<NoteRecord>(
      'notes',
      noteId,
      (current) => {
        if (!current) throw new CoreRecordNotFoundError('notes', noteId)
        return applyPatch(current, safePatch, { updatedAt: this.now(),
          ...(safePatch.followingPaused === undefined ? {} : {followingRevision:(current.followingRevision ?? 0) + 1}) })
      },
      options,
    )
  }

  async getNoteState<T = unknown>(noteId: string): Promise<RecordSnapshot<T> | undefined> {
    const note = await this.getNote(noteId)
    if (!note) return undefined
    return this.store.readRecord<T>('states', note.value.stateRef)
  }

  async writeNoteState<T = unknown>(
    noteId: string,
    value: T,
    options: RecordWriteOptions = {},
  ): Promise<RecordSnapshot<T>> {
    const note = await this.getNote(noteId)
    if (!note) throw new CoreRecordNotFoundError('notes', noteId)
    return this.store.writeRecord('states', note.value.stateRef, value, options)
  }

  async updateNoteState<T = unknown>(
    noteId: string,
    updater: (
      value: T | undefined,
      current: RecordSnapshot<T> | undefined,
    ) => T | Promise<T>,
    options: RecordWriteOptions = {},
  ): Promise<RecordSnapshot<T>> {
    const note = await this.getNote(noteId)
    if (!note) throw new CoreRecordNotFoundError('notes', noteId)
    return this.store.updateRecord('states', note.value.stateRef, updater, options)
  }

  async patchNoteState<T extends Record<string, unknown>>(
    noteId: string,
    patch: Partial<T>,
    options: RecordWriteOptions = {},
  ): Promise<RecordSnapshot<T>> {
    const note = await this.getNote(noteId)
    if (!note) throw new CoreRecordNotFoundError('notes', noteId)
    return this.store.updateRecord<T>('states', note.value.stateRef, current => ({ ...current, ...patch }) as T, options)
  }

  async archiveNote(noteId: string): Promise<RecordSnapshot<NoteRecord>> {
    const note = await this.updateNote(noteId, { archived: true, followingPaused: true })
    await this.setOwnedSchedulesPaused(noteId, true)
    return note
  }

  async restoreNote(noteId: string): Promise<RecordSnapshot<NoteRecord>> {
    return this.updateNote(noteId, { archived: false, followingPaused: true })
  }

  async pauseFollowing(noteId: string, options: { expectedRevision?: string; metadata?: Partial<Pick<NoteRecord,'name'|'prompt'>> } = {}): Promise<RecordSnapshot<NoteRecord>> {
    const note = await this.updateNote(noteId, { ...options.metadata, followingPaused: true }, {expectedRevision:options.expectedRevision})
    await this.setOwnedSchedulesPaused(noteId, true)
    return note
  }

  private async setOwnedSchedulesPaused(noteId: string, paused: boolean, skipMissed = false): Promise<void> {
    const needsChange = (schedule: ScheduleRecord) => schedule.target.noteId === noteId &&
      (paused ? !schedule.paused : schedule.paused && schedule.pauseReason === 'owner')
    for (const { key, value } of await this.store.listSchedules()) {
      if (!needsChange(value)) continue
      try {
        // Recheck ownership and pause state in the record's write queue. A
        // dispatch claim or receipt can change the revision while we scan.
        await this.store.updateRecord<ScheduleRecord>('schedules', key, current => {
          if (!current) throw new CoreRecordNotFoundError('schedules', key)
          if (!needsChange(current)) return current
          const now = this.now()
          return applyPatch(current, {
            paused, pauseReason: paused ? 'owner' : undefined,
            ...(skipMissed && current.dueAt <= now ? { dueAt: nextDueAt(current.when, now) } : {}),
          }, { updatedAt: now })
        })
      } catch (error) {
        if (!(error instanceof CoreRecordNotFoundError)) throw error
      }
    }
  }

  async resumeFollowing(noteId: string, options: { skipMissed?: boolean; expectedRevision?: string; metadata?: Partial<Pick<NoteRecord,'name'|'prompt'>> } = {}): Promise<RecordSnapshot<NoteRecord>> {
    const note = await this.updateNote(noteId, { ...options.metadata, followingPaused: false }, { expectedRevision: options.expectedRevision })
    await this.setOwnedSchedulesPaused(noteId, false, options.skipMissed)
    return note
  }

}
