export const NOTE_SPLIT_WIDTH_PREFIX = 'worka:note-split-width:';

export type SplitWidthStorage = Pick<globalThis.Storage, 'getItem' | 'setItem' | 'removeItem'>;

export interface NoteSplitLayoutMetrics {
  viewportWidth: number;
  inlineStart?: number;
  inlineEnd?: number;
  gap?: number;
}

export interface NoteSplitBounds {
  min: number;
  max: number;
  defaultWidth: number;
}

const DESKTOP_BREAKPOINT = 1120;
const SPLIT_MIN_VIEWPORT = 769;
const DESKTOP_INLINE_INSET = 68;
const DESKTOP_GAP = 16;
const COMPACT_SPLIT_INSET = 10;
const COMPACT_SPLIT_GAP = 10;

const DESKTOP_MIN_CHAT_WIDTH = 320;
const COMPACT_MIN_CHAT_WIDTH = 280;
const DESKTOP_MIN_NOTE_WIDTH = 420;
const COMPACT_MIN_NOTE_WIDTH = 320;
const DESKTOP_MAX_CHAT_WIDTH = 760;
const COMPACT_MAX_CHAT_WIDTH = 560;
const MAX_CHAT_SHARE = 0.62;

function defaultStorage(): SplitWidthStorage | undefined {
  try { return globalThis.localStorage; } catch { return undefined; }
}

export function defaultNoteSplitWidth(viewportWidth: number): number {
  const vw = Number.isFinite(viewportWidth) ? viewportWidth : 1440;
  if (vw >= DESKTOP_BREAKPOINT) return Math.round(Math.min(440, Math.max(360, vw * 0.3)));
  return Math.round(Math.min(360, Math.max(292, vw * 0.36)));
}

export function resolveNoteSplitBounds(metrics: NoteSplitLayoutMetrics): NoteSplitBounds {
  const viewportWidth = Math.max(SPLIT_MIN_VIEWPORT, Math.round(Number.isFinite(metrics.viewportWidth) ? metrics.viewportWidth : 1440));
  const desktop = viewportWidth >= DESKTOP_BREAKPOINT;
  const fallbackInset = desktop ? DESKTOP_INLINE_INSET : COMPACT_SPLIT_INSET;
  const inlineStart = Number.isFinite(metrics.inlineStart) && metrics.inlineStart! >= 0 ? metrics.inlineStart! : fallbackInset;
  const inlineEnd = Number.isFinite(metrics.inlineEnd) && metrics.inlineEnd! >= 0 ? metrics.inlineEnd! : fallbackInset;
  const gap = Number.isFinite(metrics.gap) && metrics.gap! >= 0 ? metrics.gap! : (desktop ? DESKTOP_GAP : COMPACT_SPLIT_GAP);

  const min = desktop ? DESKTOP_MIN_CHAT_WIDTH : COMPACT_MIN_CHAT_WIDTH;
  const minNoteWidth = desktop ? DESKTOP_MIN_NOTE_WIDTH : COMPACT_MIN_NOTE_WIDTH;
  const hardMax = desktop ? DESKTOP_MAX_CHAT_WIDTH : COMPACT_MAX_CHAT_WIDTH;
  const available = Math.max(0, viewportWidth - inlineStart - inlineEnd - gap);
  const maxFromNote = Math.floor(available - minNoteWidth);
  const maxFromShare = Math.floor(available * MAX_CHAT_SHARE);
  const max = Math.max(min, Math.min(hardMax, maxFromNote, maxFromShare));
  const defaultWidth = clampNoteSplitWidth(defaultNoteSplitWidth(viewportWidth), { min, max });
  return { min, max, defaultWidth };
}

export function clampNoteSplitWidth(width: number, bounds: Pick<NoteSplitBounds, 'min' | 'max'>): number {
  const rounded = Math.round(width);
  if (!Number.isFinite(rounded)) return bounds.min;
  return Math.max(bounds.min, Math.min(bounds.max, rounded));
}

export function readNoteSplitWidth(noteId: string | undefined, store: SplitWidthStorage | undefined = defaultStorage()): number | undefined {
  if (!noteId) return undefined;
  let raw: string | null | undefined;
  try {
    raw = store?.getItem(NOTE_SPLIT_WIDTH_PREFIX + noteId);
  } catch {
    return undefined;
  }
  if (!raw) return undefined;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return undefined;
  return Math.round(parsed);
}

export function writeNoteSplitWidth(noteId: string | undefined, width: number, store: SplitWidthStorage | undefined = defaultStorage()): boolean {
  if (!noteId || !store || !Number.isFinite(width) || width <= 0) return false;
  try {
    store.setItem(NOTE_SPLIT_WIDTH_PREFIX + noteId, String(Math.round(width)));
    return true;
  } catch {
    return false;
  }
}

export function clearNoteSplitWidth(noteId: string | undefined, store: SplitWidthStorage | undefined = defaultStorage()): boolean {
  if (!noteId || !store) return false;
  try {
    store.removeItem(NOTE_SPLIT_WIDTH_PREFIX + noteId);
    return true;
  } catch {
    return false;
  }
}
