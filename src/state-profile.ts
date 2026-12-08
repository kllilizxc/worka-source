import type { CoreStore } from './core/store';
import { hasStoredModelContract } from './note-capabilities';

/**
 * Where a note's state goes and what its writes do to it, measured once when
 * asked (activation, a slow-write card). The Agent editing the note reads
 * these facts and decides what to change; nothing here enforces a limit.
 */
export interface StateProfile {
  bytes: number;
  /** Largest parts, including a field repeated across the items of a collection (`/delegations/*∕evidence`). */
  largest: { path: string; bytes: number; share: number }[];
  /** Size change made by the last write. */
  lastWriteGrowth?: number;
  /** Writes since `sinceMs` ago, and writes that changed nothing (skipped by the store). */
  writes: { count: number; sinceMs: number; unchanged: number };
  database: { rows: number; bytes: number };
}

/** A collection needs this many object items before its repeated fields are measured together. */
const COLLECTION_ITEMS = 5;
const LARGEST_KEPT = 5;
/** A state this large is copied and synced on every write; the hint then says where its bulk can live. */
const BOARD_BYTES = 256 * 1024;

export const jsonBytes = (value: unknown) => value === undefined ? 0 : Buffer.byteLength(JSON.stringify(value) ?? '');
const pointer = (key: string) => key.replace(/~/g, '~0').replace(/\//g, '~1');
const isObject = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

export function measureState(value: unknown): Pick<StateProfile, 'bytes' | 'largest'> {
  return measureParts(value, jsonBytes);
}

function measureParts(value: unknown, sizeOf: (value: unknown, depth: number) => number): Pick<StateProfile, 'bytes' | 'largest'> {
  const bytes = sizeOf(value, 0);
  if (!isObject(value) || !bytes) return { bytes, largest: [] };
  const parts: { path: string; bytes: number }[] = [];
  for (const [key, child] of Object.entries(value)) {
    const path = `/${pointer(key)}`;
    parts.push({ path, bytes: sizeOf(child, 1) });
    const items = Array.isArray(child) ? child : isObject(child) ? Object.values(child) : [];
    if (items.filter(isObject).length < COLLECTION_ITEMS) continue;
    const repeated = new Map<string, number>();
    for (const item of items) if (isObject(item)) for (const [field, part] of Object.entries(item)) repeated.set(field, (repeated.get(field) ?? 0) + sizeOf(part, 3));
    for (const [field, size] of repeated) parts.push({ path: `${path}/*/${pointer(field)}`, bytes: size });
  }
  const largest = parts.sort((a, b) => b.bytes - a.bytes).slice(0, LARGEST_KEPT).map(part => ({ ...part, share: Math.round(part.bytes / bytes * 100) / 100 }));
  return { bytes, largest };
}

/**
 * One profile's immutable JSON sizes. Compose only the root, collection and item
 * containers; deeper values still use the native serializer. This avoids whole
 * state/collection re-encoding and reuses shared previous-state subtrees without
 * keeping another long-lived state cache. Public measureState keeps its generic
 * unknown-input behavior, including custom toJSON methods.
 */
function stateSizes(known?: { value: unknown; bytes: number }): (value: unknown, depth: number) => number {
  const sizes = new Map<unknown, number>();
  if (known) sizes.set(known.value, known.bytes);
  const plainData = (value: object): boolean => {
    const prototype = Object.getPrototypeOf(value);
    return (prototype === Object.prototype || prototype === null || prototype === Array.prototype)
      && !('toJSON' in value)
      && Object.values(Object.getOwnPropertyDescriptors(value)).every(property => 'value' in property);
  };
  const sizeOf = (value: unknown, depth: number): number => {
    const cached = sizes.get(value);
    if (cached !== undefined) return cached;
    const object = value !== null && typeof value === 'object';
    // CoreStore supplies frozen JSON; keep native semantics for other inputs.
    const composable = object && Object.isFrozen(value) && plainData(value);
    let bytes: number;
    if (!composable || depth >= 3) bytes = jsonBytes(value);
    else {
      const entries = Object.entries(value);
      if (entries.some(([, child]) => child !== null && typeof child === 'object' && !plainData(child))) bytes = jsonBytes(value);
      else if (Array.isArray(value)) {
        bytes = 2 + Math.max(0, value.length - 1);
        for (let i = 0; i < value.length; i++) bytes += sizeOf(value[i], depth + 1) || 4; // holes/undefined become null
      } else {
        bytes = 2;
        let count = 0;
        for (const [key, child] of entries) {
          const childBytes = sizeOf(child, depth + 1);
          if (!childBytes) continue; // undefined/function/symbol fields are omitted
          bytes += jsonBytes(key) + 1 + childBytes + (count++ ? 1 : 0);
        }
      }
    }
    if (!object || composable) sizes.set(value, bytes);
    return bytes;
  };
  return sizeOf;
}

export async function noteStateProfile(core: CoreStore, noteId: string, known?: { value: unknown; bytes: number }): Promise<StateProfile | undefined> {
  const note = await core.getNote(noteId);
  if (note && hasStoredModelContract(note.value)) return undefined;
  const ref = note?.value.stateRef;
  if (!ref) return undefined;
  const activity = await core.stateActivity(ref);
  if (activity.value === undefined) return undefined;
  // A later write or stateRef change must never inherit the triggering revision's size.
  const sizeOf = stateSizes(known?.value === activity.value ? known : undefined);
  const measured = measureParts(activity.value, sizeOf);
  const now = Date.now();
  const window = Math.min(60 * 60_000, now - activity.since);
  const database = await core.statRecords('note_db', { prefix: `${noteId}/`, filters: [{ field: 'owner', value: noteId }] });
  return {
    ...measured,
    ...(activity.previousValue !== undefined ? { lastWriteGrowth: measured.bytes - sizeOf(activity.previousValue, 0) } : {}),
    writes: { count: activity.writes.filter(at => at >= now - window).length, sinceMs: window, unchanged: activity.unchanged },
    database,
  };
}

const size = (bytes: number) => Math.abs(bytes) >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.round(bytes / 1024)} KB`;

const mainParts = (profile: StateProfile) => profile.largest.filter(part => part.share >= 0.1).map(part => `${part.path} ${Math.round(part.share * 100)}%`);

/** One line for a place with little room (a failure card): where the bulk is and where such content belongs. */
export function summarizeProfile(profile: StateProfile): string {
  const parts = mainParts(profile);
  return `${parts.length ? `主要是 ${parts.slice(0, 3).join('、')}；` : ''}历史、全文、证据等按需读取的内容放 ctx.db。`;
}

/** The profile as the model reads it after a tool call. */
export function describeProfile(profile: StateProfile): string[] {
  const lines: string[] = [];
  const parts = mainParts(profile);
  const growth = profile.lastWriteGrowth ? `；最近一次写入${profile.lastWriteGrowth > 0 ? '增加' : '减少'} ${size(profile.lastWriteGrowth)}` : '';
  const minutes = Math.max(1, Math.round(profile.writes.sinceMs / 60_000));
  lines.push(`状态 ${size(profile.bytes)}${parts.length ? `，主要是 ${parts.join('、')}` : ''}${growth}；近 ${minutes} 分钟写入 ${profile.writes.count} 次；数据库 ${profile.database.rows} 条（${size(profile.database.bytes)}）。`);
  if (profile.bytes >= BOARD_BYTES) lines.push('每次写入、同步和连线比较都要处理整份状态。状态只放界面和联动需要的当前事实；历史、全文、证据等按需读取的内容放 ctx.db（作者指南「数据」）。');
  if (profile.writes.unchanged) lines.push(`有 ${profile.writes.unchanged} 次写入内容没有变化，已被跳过；定时或反复执行的逻辑可以先比较再写。`);
  return lines;
}
