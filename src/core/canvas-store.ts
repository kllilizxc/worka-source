import type { CoreStore } from './store';
import { DEFAULT_NOTE_POSITION } from '../widget-layout';
import { CoreRecordNotFoundError } from './store-errors';
import type {
  CanvasBounds,
  CanvasGroupInput,
  CanvasGroupRecord,
  CanvasLayout,
  CanvasLayoutRecord,
  CanvasSnapshot,
  RecordSnapshot,
  RecordWriteOptions,
} from './types';
type CanvasRecords = Pick<CoreStore, 'deleteRecord' | 'listNotes' | 'listRecords' | 'readRecord' | 'updateRecord' | 'writeRecord'>;
/** Canvas geometry updates merge inside the owning record's write queue. */
export class CanvasStore {
  constructor(private readonly store: CanvasRecords, private readonly now: () => number, private readonly idFactory: () => string) {}
  async getCanvas(desktopId?: string, noteIds?: readonly string[]): Promise<CanvasSnapshot> {
    const ids = noteIds ?? (desktopId ? (await this.store.listNotes({ desktopId, includeArchived: true })).map(n => n.key) : undefined)
    const [groups, layouts] = await Promise.all([
      this.store.listRecords<CanvasGroupRecord>('canvas_groups', { ...(desktopId ? { index: { field: 'desktopId', value: desktopId } } : {}), where: group => !desktopId || group.desktopId === desktopId }),
      this.store.listRecords<CanvasLayoutRecord>('canvas_layouts', { keys: ids }),
    ])
    return { groups, layouts }
  }

  async createGroup(
    input: CanvasGroupInput,
  ): Promise<RecordSnapshot<CanvasGroupRecord>> {
    const id = input.id ?? this.idFactory()
    const now = this.now()
    const bounds = validateBounds(input.bounds)
    return this.store.writeRecord<CanvasGroupRecord>('canvas_groups', id, {
      id,
      name: input.name,
      ...(input.desktopId ? { desktopId: input.desktopId } : {}),
      bounds,
      createdAt: now,
      updatedAt: now,
    }, { expectedRevision: null })
  }

  async updateGroup(
    groupId: string,
    patch: { name?: string; bounds?: Partial<CanvasBounds> },
    options: RecordWriteOptions = {},
  ): Promise<RecordSnapshot<CanvasGroupRecord>> {
    return this.store.updateRecord<CanvasGroupRecord>('canvas_groups', groupId, (current) => {
      if (!current) throw new CoreRecordNotFoundError('canvas_groups', groupId)
      return { ...current, ...patch, bounds: validateBounds({ ...current.bounds, ...patch.bounds }), updatedAt: this.now() }
    }, options)
  }

  async deleteGroup(groupId: string, options: RecordWriteOptions = {}): Promise<boolean> {
    return this.store.deleteRecord('canvas_groups', groupId, options)
  }

  async getLayout(noteId: string): Promise<RecordSnapshot<CanvasLayoutRecord> | undefined> {
    return this.store.readRecord<CanvasLayoutRecord>('canvas_layouts', noteId)
  }

  async setLayout(
    noteId: string,
    layout: CanvasLayout,
    options: RecordWriteOptions = {},
  ): Promise<RecordSnapshot<CanvasLayoutRecord>> {
    const value: CanvasLayoutRecord = {
      ...validateLayout(layout),
      noteId,
      updatedAt: this.now(),
    }
    return this.store.writeRecord('canvas_layouts', noteId, value, options)
  }

  async updateLayout(noteId: string, patch: Partial<Omit<CanvasLayout, 'groupId'>> & { groupId?: string | null }, options: RecordWriteOptions = {}) {
    return this.store.updateRecord<CanvasLayoutRecord>('canvas_layouts', noteId, current => {
      const { groupId, ...fields } = patch;
      const next = { ...(current ?? DEFAULT_NOTE_POSITION), ...fields, noteId, updatedAt: this.now() };
      const layout: CanvasLayoutRecord = { ...next, ...(groupId === undefined ? {} : { groupId: groupId ?? undefined }) };
      if (groupId === null) delete (layout as { groupId?: string }).groupId;
      return { ...validateLayout(layout), noteId, updatedAt: layout.updatedAt };
    }, options);
  }

  async setPinned(
    noteId: string,
    pinned: boolean,
    options: RecordWriteOptions = {},
  ): Promise<RecordSnapshot<CanvasLayoutRecord>> {
    return this.store.updateRecord<CanvasLayoutRecord>('canvas_layouts', noteId, (current) => ({
      ...(current ?? { noteId, x: 0, y: 0 }),
      noteId,
      pinned,
      updatedAt: this.now(),
    }), options)
  }

}

function validateBounds(bounds: CanvasBounds): CanvasBounds {
  if (!isFiniteNumber(bounds.x) || !isFiniteNumber(bounds.y) ||
    !isFiniteNumber(bounds.width) || !isFiniteNumber(bounds.height) ||
    bounds.width < 0 || bounds.height < 0) {
    throw new TypeError('Canvas group bounds must contain finite non-negative width and height')
  }
  return { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height }
}

function validateLayout(layout: CanvasLayout): CanvasLayout {
  if (!isFiniteNumber(layout.x) || !isFiniteNumber(layout.y)) {
    throw new TypeError('Canvas layout x and y must be finite numbers')
  }
  for (const [name, value] of [
    ['width', layout.width],
    ['height', layout.height],
    ['zIndex', layout.zIndex],
  ] as const) {
    if (value !== undefined && !isFiniteNumber(value)) {
      throw new TypeError(`Canvas layout ${name} must be finite when provided`)
    }
  }
  return { ...layout }
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}
