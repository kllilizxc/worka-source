import type { ResourceValue } from './types';
export type ResourcePatch =
  | { kind: 'replace'; value: ResourceValue }
  | { kind: 'object'; set: Record<string, ResourcePatch>; remove: string[] }
  | { kind: 'list'; set: Record<string, ResourcePatch>; remove: string[]; order?: string[] };
function object(value: ResourceValue): value is Record<string, ResourceValue> { return value !== null && typeof value === 'object' && !Array.isArray(value); }
function list(value: ResourceValue): value is (Record<string, ResourceValue> & { id: string })[] {
  return Array.isArray(value) && value.every(item => object(item) && typeof item.id === 'string') && new Set(value.map(item => (item as { id: string }).id)).size === value.length;
}
/** Lists retain stable entity IDs; object patches avoid resending unchanged large fields. */
export function difference(before: ResourceValue, after: ResourceValue): ResourcePatch | undefined {
  if (Object.is(before, after)) return;
  if (object(before) && object(after)) {
    const set: Record<string, ResourcePatch> = Object.create(null);
    const remove = Object.keys(before).filter(key => !Object.hasOwn(after, key));
    for (const key of Object.keys(after)) {
      const patch = Object.hasOwn(before, key) ? difference(before[key], after[key]) : { kind: 'replace' as const, value: after[key] };
      if (patch) set[key] = patch;
    }
    return remove.length || Object.keys(set).length ? { kind: 'object', set, remove } : undefined;
  }
  if (list(before) && list(after)) {
    const old = new Map(before.map(item => [item.id, item]));
    const set: Record<string, ResourcePatch> = Object.create(null), ids = after.map(item => item.id);
    for (const item of after) { const prior = old.get(item.id), patch = prior ? difference(prior, item) : { kind: 'replace' as const, value: item }; if (patch) set[item.id] = patch; old.delete(item.id); }
    const remove = Array.from(old.keys());
    const reordered = before.length !== after.length || before.some((item, index) => item.id !== after[index]?.id);
    return remove.length || Object.keys(set).length || reordered ? { kind: 'list', set, remove, ...(reordered ? { order: ids } : {}) } : undefined;
  }
  if (Array.isArray(before) && Array.isArray(after) && before.length === after.length && before.every((item, index) => !difference(item, after[index]))) return;
  return { kind: 'replace', value: after };
}
export function applyDifference(before: ResourceValue, patch: ResourcePatch): ResourceValue {
  if (patch.kind === 'replace') return patch.value;
  if (patch.kind === 'object') {
    if (!object(before)) throw new Error('Resource patch base is not an object');
    const result = Object.assign(Object.create(null), before) as Record<string, ResourceValue>;
    for (const key of patch.remove) delete result[key];
    for (const [key, value] of Object.entries(patch.set)) result[key] = applyDifference(result[key] ?? null, value);
    return result;
  }
  if (!list(before)) throw new Error('Resource patch base is not an identified list');
  const rows = new Map(before.map(item => [item.id, item as ResourceValue]));
  for (const id of patch.remove) rows.delete(id);
  for (const [id, change] of Object.entries(patch.set)) rows.set(id, applyDifference(rows.get(id) ?? null, change));
  return (patch.order ?? before.map(item => item.id)).map(id => { const value = rows.get(id); if (!value) throw new Error('Resource patch references a missing item'); return value; });
}
