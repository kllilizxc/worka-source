import type { UpdateEntry, UpdateItem, UpdateView } from './types';

export function sameUpdateTarget(left: UpdateItem, right?: UpdateItem): boolean {
  return !!left.target && left.target === right?.target && left.source?.repository === right?.source?.repository
    && (left.source?.trackTags ? left.source.ref : undefined) === (right?.source?.trackTags ? right.source.ref : undefined);
}

/** Derive visible update rows from live items and the active/latest round without resurrecting completed updates. */
export function updateRows(view?: UpdateView): UpdateEntry[] {
  const checkedById = new Map((view?.items ?? []).map(item => [item.id, item]));
  const rows = new Map<string, UpdateEntry>();
  for (const item of view?.items ?? []) {
    if (item.status === 'available' || (item.kind !== 'plugin' && item.status === 'diverged')) {
      rows.set(item.id, item);
    }
  }
  for (const item of view?.round?.items ?? []) {
    if (['current', 'unknown', 'no-source', 'checking'].includes(item.status)) continue;
    if (view?.round?.phase === 'finished') {
      const checked = checkedById.get(item.id);
      if (!checked || ['current', 'unknown', 'no-source'].includes(checked.status)) {
        rows.delete(item.id);
        continue;
      }
      if (!sameUpdateTarget(item, checked)) continue;
    }
    if (item.status === 'completed') rows.delete(item.id);
    else rows.set(item.id, item);
  }
  return [...rows.values()];
}

/** Each note or mascot owns its frozen target and recovery state. Backends have an explicit native management flow. */
export function queuedEntry(item: UpdateItem): UpdateEntry {
  if (item.kind === 'plugin') throw new Error('后台更新需要在原生对话中独立构建并手动重载');
  if (item.source?.trackTags && item.versionRelation === 'behind') return { ...item, status: 'queued' };
  return { ...item, status: item.versionRelation === 'ahead' || item.current === item.target ? 'completed' : 'queued' };
}
