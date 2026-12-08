import { randomUUID } from "node:crypto";
import type { CoreStore } from "../core/store";
import { SerialLanes } from "../execution/serial-lanes";
import type { LayoutItem, LayoutPlan } from "@dsh-workbench/runtime/internal";
import {
  DEFAULT_COMPACT_HEIGHT,
  DEFAULT_COMPACT_WIDTH,
} from "../widget-layout";

/** Layout changes use the existing optimistic record writes; this is a recoverable operation, not a transaction. */
export class WorkbenchLayout {
  private readonly lane = new SerialLanes();
  private closed = false;
  constructor(readonly core: CoreStore) {}
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    if (this.closed) return Promise.reject(new Error("桌面整理正在关闭"));
    return this.lane.run("layout", fn);
  }
  async close() {
    this.closed = true;
    await this.lane.drain();
  }
  async latest(desktopId: string, applied = false): Promise<LayoutPlan | null> {
    const record = await this.core.readRecord<LayoutPlan>(
      "records",
      `companion:${applied ? "layout-undo" : "layout"}:${desktopId}`,
    );
    // Callers advance the plan's status in place; stored values are frozen.
    return record ? structuredClone(record.value) : null;
  }
  private async save(plan: LayoutPlan) {
    await this.core.updateRecord(
      "records",
      `companion:layout:${plan.desktopId}`,
      () => structuredClone(plan),
    );
    if (plan.status !== "preview")
      await this.core.updateRecord(
        "records",
        `companion:layout-undo:${plan.desktopId}`,
        () => structuredClone(plan),
      );
  }
  preview(desktopId: string, topics?: { name: string; noteIds: string[] }[]) {
    return this.serial(async () => {
      const previous = await this.latest(desktopId);
      if (previous && ["applying", "reverting"].includes(previous.status))
        throw new Error("上次整理尚有待恢复项目，请先撤销恢复");
      const desktop = await this.core.readRecord("desktops", desktopId);
      if (!desktop || (desktop.value as any).archived)
        throw new Error("桌面不可整理");
      const notes = (await this.core.listNotes({ desktopId })).filter(
        (n) => !n.value.archived,
      );
      const canvas = await this.core.getCanvas(desktopId);
      const layouts = new Map(canvas.layouts.map((l) => [l.key, l]));
      const items: LayoutItem[] = [];
      const membership = new Map<string, string>();
      for (const note of notes) {
        const layout = layouts.get(note.key)?.value;
        if (!layout) continue;
        if (
          layout.groupId &&
          canvas.groups.some((g) => g.key === layout.groupId)
        ) {
          membership.set(note.key, layout.groupId);
          continue;
        }
        // Hand-drawn ranges use spatial membership until an explicit group is assigned.
        const containing = canvas.groups
          .filter((g) => {
            const b = g.value.bounds;
            return (
              layout.x >= b.x &&
              layout.y >= b.y &&
              layout.x <= b.x + b.width &&
              layout.y <= b.y + b.height
            );
          })
          .sort(
            (a, b) =>
              a.value.bounds.width * a.value.bounds.height -
              b.value.bounds.width * b.value.bounds.height,
          );
        if (containing[0]) membership.set(note.key, containing[0].key);
      }
      const groups = canvas.groups.map((g) => ({
        id: g.key,
        name: g.value.name,
        before: g.value,
        revision: g.revision,
        ids: notes
          .filter((n) => membership.get(n.key) === g.key)
          .map((n) => n.key),
      }));
      const assigned = new Set<string>();
      if (topics) {
        for (const topic of topics) {
          for (const id of topic.noteIds) {
            if (
              assigned.has(id) ||
              !notes.some((n) => n.key === id) ||
              layouts.get(id)?.value.pinned
            )
              throw new Error("主题分组包含重复、固定或不属于当前桌面的便笺");
            assigned.add(id);
          }
          groups.push({
            id: `group-${randomUUID()}`,
            name: topic.name,
            before: undefined as any,
            revision: null as any,
            ids: topic.noteIds,
          });
        }
        for (const group of groups.filter((g) => g.before))
          group.ids = group.ids.filter((id) => !assigned.has(id));
      }
      const grouped = new Set(groups.flatMap((g) => g.ids));
      const loose = notes.filter((n) => !grouped.has(n.key)).map((n) => n.key);
      // Place blocks below fixed cards/groups; never collide with an explicitly pinned area.
      let blockY = 100;
      for (const row of layouts.values())
        if (row.value.pinned)
          blockY = Math.max(
            blockY,
            row.value.y + (row.value.height ?? DEFAULT_COMPACT_HEIGHT) + 40,
          );
      for (const group of groups)
        if (
          group.before &&
          (!group.ids.length ||
            group.ids.some((id) => layouts.get(id)?.value.pinned))
        )
          blockY = Math.max(
            blockY,
            group.before.bounds.y + group.before.bounds.height + 40,
          );
      for (const group of [
        ...groups,
        {
          id: "",
          name: "未分组",
          before: undefined,
          revision: null,
          ids: loose,
        },
      ]) {
        if (
          !group.ids.length ||
          group.ids.some((id) => layouts.get(id)?.value.pinned)
        )
          continue;
        const ids = [...group.ids].sort(
          (a, b) =>
            (layouts.get(a)?.value.y ?? 0) - (layouts.get(b)?.value.y ?? 0) ||
            (layouts.get(a)?.value.x ?? 0) - (layouts.get(b)?.value.x ?? 0),
        );
        const width = Math.max(
          DEFAULT_COMPACT_WIDTH,
          ...ids.map(
            (id) => layouts.get(id)?.value.width ?? DEFAULT_COMPACT_WIDTH,
          ),
        );
        const height = Math.max(
          DEFAULT_COMPACT_HEIGHT,
          ...ids.map(
            (id) => layouts.get(id)?.value.height ?? DEFAULT_COMPACT_HEIGHT,
          ),
        );
        const columns = Math.min(3, ids.length),
          rows = Math.ceil(ids.length / columns);
        ids.forEach((id, index) => {
          const row = layouts.get(id);
          if (row?.value.pinned) return;
          const after: Record<string, any> = {
            ...(row?.value ?? {}),
            noteId: id,
            x: 120 + (index % columns) * (width + 24),
            y: blockY + 48 + Math.floor(index / columns) * (height + 24),
            updatedAt: Date.now(),
          };
          if (group.id) after.groupId = group.id;
          else delete after.groupId;
          items.push({
            table: "canvas_layouts",
            id,
            name: notes.find((n) => n.key === id)!.value.name,
            before: row?.value ?? null,
            after,
            revision: row?.revision ?? null,
          });
        });
        if (group.id)
          items.push({
            table: "canvas_groups",
            id: group.id,
            name: group.name,
            before: group.before ?? null,
            revision: group.revision,
            after: {
              ...(group.before ?? {
                id: group.id,
                name: group.name,
                desktopId,
                createdAt: Date.now(),
              }),
              bounds: {
                x: 100,
                y: blockY,
                width: columns * (width + 24) + 16,
                height: rows * (height + 24) + 48,
              },
              updatedAt: Date.now(),
            },
          });
        blockY += rows * (height + 24) + 96;
      }
      const plan: LayoutPlan = {
        id: randomUUID(),
        desktopId,
        at: Date.now(),
        status: "preview",
        items,
      };
      await this.save(plan);
      return plan;
    });
  }
  apply(desktopId: string, id: string) {
    return this.serial(async () => {
      const plan = await this.require(desktopId, id);
      if (plan.status === "applied") return plan;
      if (plan.status !== "preview") throw new Error("请重新预览布局");
      for (const item of plan.items) {
        const current = await this.core.readRecord(item.table, item.id);
        if ((current?.revision ?? null) !== item.revision)
          throw new Error("布局已变化，请重新预览");
        if (
          item.table === "canvas_layouts" &&
          (await this.core.getNote(item.id))?.value.desktopId !== desktopId
        )
          throw new Error("便笺已移动，请重新预览");
      }
      plan.status = "applying";
      await this.save(plan);
      try {
        for (const item of [...plan.items].sort((a, b) =>
          a.table === b.table ? 0 : a.table === "canvas_groups" ? -1 : 1,
        )) {
          const row = await this.core.writeRecord(
            item.table,
            item.id,
            item.after,
            { expectedRevision: item.revision },
          );
          item.writtenRevision = row.revision;
          await this.save(plan);
        }
        plan.status = "applied";
        await this.save(plan);
        return plan;
      } catch (e) {
        plan.error = e instanceof Error ? e.message : String(e);
        await this.restore(plan);
        return plan;
      }
    });
  }
  undo(desktopId: string, id: string) {
    return this.serial(async () =>
      this.restore(await this.require(desktopId, id)),
    );
  }
  private async require(desktopId: string, id: string) {
    let plan = await this.latest(desktopId);
    if (plan?.id !== id) plan = await this.latest(desktopId, true);
    if (!plan || plan.id !== id) throw new Error("整理预览已过期");
    return plan;
  }
  private async restore(plan: LayoutPlan): Promise<LayoutPlan> {
    if (plan.status === "preview") throw new Error("尚未应用整理");
    if (plan.status === "reverted") return plan;
    const recovering =
      plan.status === "applying" ||
      plan.status === "reverting" ||
      plan.status === "conflict";
    plan.status = "reverting";
    await this.save(plan);
    const conflicts: string[] = [];
    for (const item of [...plan.items].sort((a, b) =>
      a.table === b.table ? 0 : a.table === "canvas_layouts" ? -1 : 1,
    )) {
      if (item.restored) continue;
      try {
        const current = await this.core.readRecord(item.table, item.id);
        // Recover a crash between a durable item write and the operation checkpoint.
        if (
          item.writtenRevision === undefined &&
          recovering &&
          current &&
          JSON.stringify(current.value) === JSON.stringify(item.after)
        )
          item.writtenRevision = current.revision;
        if (item.writtenRevision === undefined) continue;
        if (!current || current.revision !== item.writtenRevision) {
          if (
            JSON.stringify(current?.value ?? null) ===
            JSON.stringify(item.before)
          ) {
            item.restored = true;
            await this.save(plan);
            continue;
          }
          conflicts.push(item.name);
          continue;
        }
        if (
          item.table === "canvas_layouts" &&
          (await this.core.getNote(item.id))?.value.desktopId !== plan.desktopId
        ) {
          conflicts.push(item.name);
          continue;
        }
        if (!item.before && item.table === "canvas_groups") {
          const canvas = await this.core.getCanvas(plan.desktopId);
          if (canvas.layouts.some((l) => l.value.groupId === item.id)) {
            conflicts.push(item.name);
            continue;
          }
        }
        if (item.before)
          await this.core.writeRecord(item.table, item.id, item.before, {
            expectedRevision: current.revision,
          });
        else
          await this.core.deleteRecord(item.table, item.id, {
            expectedRevision: current.revision,
          });
        item.restored = true;
        await this.save(plan);
      } catch {
        conflicts.push(item.name);
      }
    }
    plan.status = conflicts.length ? "conflict" : "reverted";
    if (conflicts.length)
      plan.error = `以下项目已有新变化，未覆盖：${conflicts.join("、")}`;
    await this.save(plan);
    return plan;
  }
}
