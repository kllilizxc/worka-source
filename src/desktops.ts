import { HttpError } from './http/status-error';
import { normalizeMascotShape } from './shared/mascot/appearance';
import { DEFAULT_DESKTOP_APPEARANCE, normalizeDesktopAppearance, type DesktopAppearance } from './shared/desktop-appearance';
import { DEFAULT_NOTE_POSITION } from './widget-layout';
import { ownCapabilities } from './application/capabilities';
import { randomUUID } from "node:crypto";
import type { Caller } from "./application/contracts";
import type { CoreStore } from "./core/store";
import type { CanvasLayoutRecord, DesktopRecord } from "./core/types";
import { nextDueAt } from "./core/timezone";
import { mobileNoteOrder, mobileNoteReadingOrder, moveMobileNote } from './mobile-note-order';

export interface DesktopCapabilities {
  readonly core: Pick<CoreStore, 'commitRecords' | 'readRecord' | 'listRecords' | 'writeRecord' | 'updateRecord' | 'getNote' | 'getSession' | 'listNotes' | 'listSessions' | 'listSchedules' | 'updateSchedule' | 'updateNote'>;
  changeNoteLifecycle(id: string, action: 'pause' | 'resume'): Promise<void> | undefined;
}
export async function soleActiveDesktop(core: Pick<CoreStore, 'listRecords'>): Promise<string | undefined> {
  const active = (await core.listRecords<DesktopRecord>('desktops')).filter(row => !row.value.installing && !row.value.archived);
  if (active.length > 1) throw new HttpError(400, "请指定 desktopId");
  return active[0]?.value.id;
}

export class Desktops {
  private readonly app: DesktopCapabilities;
  constructor(host: DesktopCapabilities, private readonly createSource?: (id: string) => Promise<unknown>) {
    this.app = ownCapabilities(host, ['core', 'changeNoteLifecycle']);}
  async list() {
    return (await this.app.core.listRecords<DesktopRecord>("desktops"))
      .map((r) => r.value)
      .filter((d) => !d.installing);
  }
  async get(id: string) {
    const row = await this.app.core.readRecord<DesktopRecord>("desktops", id);
    if (!row) throw new HttpError(404, "找不到桌面");
    return row.value;
  }
  async create(name: string, installing = false) {
    const desktop: DesktopRecord = {
      id: randomUUID(),
      name: name.trim() || "新桌面",
      archived: false,
      appearance: { ...DEFAULT_DESKTOP_APPEARANCE },
      ...(installing ? { installing } : {}),
      camera: { x: 54, y: 76, scale: 1 },
      createdAt: Date.now(),
    };
    const created = await this.app.core.writeRecord("desktops", desktop.id, desktop, {
      expectedRevision: null,
    });
    try { if (!installing) await this.createSource?.(desktop.id); }
    catch (error) {
      await this.app.core.commitRecords([{ table: 'desktops', key: desktop.id, expectedRevision: created.revision, delete: true }]);
      throw error;
    }
    return desktop;
  }
  async update(
    id: string,
    patch: Partial<Pick<DesktopRecord, "name" | "camera" | "mascotAppearance">> & {
      appearance?: Partial<DesktopAppearance>;
      appearanceSeed?: Partial<DesktopAppearance>;
    },
  ) {
    if (patch.name !== undefined && !patch.name.trim())
      throw new HttpError(400, "桌面名称不能为空");
    if (
      patch.camera &&
      (![patch.camera.x, patch.camera.y, patch.camera.scale].every(
        Number.isFinite,
      ) ||
        patch.camera.scale <= 0)
    )
      throw new HttpError(400, "无效画布视角");
    return (await this.app.core.updateRecord<DesktopRecord>("desktops", id, current => {
      if (!current) throw new HttpError(404, "找不到桌面");
      const { appearance, appearanceSeed, mascotAppearance, ...rest } = patch;
      if (appearance || mascotAppearance && current.appearance) {
        const { mascotAppearance: _legacy, ...record } = current;
        return {
          ...record, ...rest,
          // Legacy browser defaults seed the first edit only. Merge explicit
          // changes against the latest desktop inside the record write.
          appearance: normalizeDesktopAppearance({
            ...(current.appearance ?? { ...appearanceSeed, ...current.mascotAppearance }),
            ...(appearance ?? normalizeMascotShape(mascotAppearance)),
          }),
        };
      }
      return { ...current, ...rest, ...(mascotAppearance ? { mascotAppearance: normalizeMascotShape(mascotAppearance) } : {}) };
    })).value;
  }
  async resolve(id?: string, caller?: Caller): Promise<string> {
    if (!id && caller?.noteId)
      id = (await this.app.core.getNote(caller.noteId))?.value.desktopId;
    if (!id && caller?.sessionId) {
      const session = (await this.app.core.getSession(caller.sessionId))?.value;
      id =
        session?.desktopId ??
        (session?.noteId
          ? (await this.app.core.getNote(session.noteId))?.value.desktopId
          : undefined);
    }
    if (!id) {
      id = await soleActiveDesktop(this.app.core);
      if (!id) throw new HttpError(400, "请指定 desktopId");
    }
    const desktop = await this.get(id);
    if (desktop.archived) throw new HttpError(409, "桌面已归档");
    return id;
  }
  async reorderNote(id: string, noteId: string, beforeId: string | null): Promise<DesktopRecord> {
    return (await this.app.core.updateRecord<DesktopRecord>('desktops', id, async current => {
      if (!current || current.archived) throw new HttpError(404, '桌面不可用');
      const notes = await this.app.core.listNotes({ desktopId: id, includeArchived: true });
      const visible = notes.filter(row => !row.value.archived && !row.value.canvasHidden).map(row => row.key);
      if (!visible.includes(noteId) || beforeId !== null && !visible.includes(beforeId)) throw new HttpError(409, '便笺已不在当前桌面，请重新排序');
      // Keep hidden notes in the saved order so restoring a note restores its place.
      const layouts = new Map((await this.app.core.listRecords<CanvasLayoutRecord>('canvas_layouts', { keys: notes.map(row => row.key) })).map(row => [row.key, row.value]));
      const readingOrder = mobileNoteReadingOrder(notes.map(row => ({ id: row.key, x: layouts.get(row.key)?.x ?? DEFAULT_NOTE_POSITION.x, y: layouts.get(row.key)?.y ?? DEFAULT_NOTE_POSITION.y })));
      const order = mobileNoteOrder(readingOrder, current.mobileNoteOrder);
      return { ...current, mobileNoteOrder: moveMobileNote(order, noteId, beforeId) };
    })).value;
  }
  async archive(id: string) {
    await this.setArchived(id, true);
    const notes = await this.app.core.listNotes({ desktopId: id, includeArchived: true });
    await this.changeNoteLifecycles(notes.map(note => note.key), "pause");
    return { accepted: true };
  }
  async restore(id: string) {
    const notes = await this.app.core.listNotes({
      desktopId: id,
      includeArchived: true,
    });
    const ids = new Set(notes.map((n) => n.key));
    const sessions = new Set(
      (await this.app.core.listSessions())
        .filter((s) => s.value.desktopId === id)
        .map((s) => s.key),
    );
    for (const schedule of await this.app.core.listSchedules()) {
      if (
        (schedule.value.target.desktopId === id || (schedule.value.target.noteId &&
          ids.has(schedule.value.target.noteId)) ||
          (schedule.value.target.sessionId &&
            sessions.has(schedule.value.target.sessionId))) &&
        schedule.value.dueAt <= Date.now()
      ) {
        await this.app.core.updateSchedule(schedule.key, {
          dueAt: nextDueAt(schedule.value.when, Date.now()),
        });
      }
    }
    await this.setArchived(id, false);
    await this.changeNoteLifecycles(notes.filter(note => !note.value.archived && !note.value.followingPaused).map(note => note.key), "resume");
    return { accepted: true };
  }
  private async changeNoteLifecycles(ids: string[], action: "pause" | "resume") {
    const failures: Error[] = [];
    for (const id of ids) {
      try { await this.app.changeNoteLifecycle(id, action); }
      catch (cause) { failures.push(new Error(`便笺 ${id} ${action} 失败`, { cause })); }
    }
    if (failures.length) throw new AggregateError(failures, "部分便笺未完成状态切换，请重试");
  }
  private async setArchived(id: string, archived: boolean) {
    return this.app.core.updateRecord<DesktopRecord>("desktops", id, current => {
      if (!current) throw new HttpError(404, "找不到桌面");
      return { ...current, archived };
    });
  }
}
