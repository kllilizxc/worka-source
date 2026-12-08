/** Missing persisted positions use the same projection on desktop and phone. */
export const DEFAULT_NOTE_POSITION = { x: 120, y: 130 } as const;

/** Fixed content sizes; expanded views are additionally bounded by the viewport. */
export const DEFAULT_COMPACT_WIDTH = 300;
export const DEFAULT_COMPACT_HEIGHT = 210;
export const DEFAULT_EXPANDED_WIDTH = 1040;
export const DEFAULT_EXPANDED_HEIGHT = 900;
export const NOTE_HEADER_HEIGHT = 26;
export const DEFAULT_VIEW = { width: 1280, height: 800 } as const;

/** Old saved layouts may still contain expandedHeight: "auto". */
export function fixedExpandedHeight(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : DEFAULT_EXPANDED_HEIGHT;
}

export type Rect = { x: number; y: number; width?: number; height?: number };
export type SlotLayout = Rect & { noteId?: string; groupId?: string };
export type SlotGroup = { id: string; bounds: { x: number; y: number; width: number; height: number } };
const SLOT_GAP = 24;

/**
 * First free slot for a new note: rings of cells around `near`, starting at its
 * right and going clockwise (right → below → left → above). Other groups'
 * bounds count as occupied; the slot joins `near`'s group. Without `near`,
 * search a grid outwards from the centre of the current view.
 */
export function findFreeSlot(layouts: readonly SlotLayout[], groups: readonly SlotGroup[], near?: string, size: { width: number; height: number } = { width: DEFAULT_COMPACT_WIDTH, height: DEFAULT_COMPACT_HEIGHT }, view: Rect = { x: 0, y: 0, ...DEFAULT_VIEW }): { x: number; y: number; groupId?: string } {
  const box = (r: Rect) => ({ x: r.x, y: r.y, width: r.width ?? DEFAULT_COMPACT_WIDTH, height: (r.height ?? DEFAULT_COMPACT_HEIGHT) + NOTE_HEADER_HEIGHT });
  const anchor = layouts.find(layout => near !== undefined && layout.noteId === near);
  const groupId = anchor?.groupId;
  const taken = [...layouts.map(box), ...groups.filter(group => group.id !== groupId).map(group => group.bounds)];
  const a = anchor && box(anchor);
  const center = a ? { x: a.x + a.width + SLOT_GAP, y: a.y }
    : { x: view.x + ((view.width ?? DEFAULT_VIEW.width) - size.width) / 2, y: view.y + ((view.height ?? DEFAULT_VIEW.height) - size.height) / 2 };
  const stepX = Math.max(a?.width ?? 0, size.width) + SLOT_GAP;
  const stepY = Math.max(a?.height ?? 0, size.height + NOTE_HEADER_HEIGHT) + SLOT_GAP;
  const free = (x: number, y: number) => taken.every(r => x + size.width + SLOT_GAP / 2 <= r.x || r.x + r.width + SLOT_GAP / 2 <= x
    || y + size.height + NOTE_HEADER_HEIGHT + SLOT_GAP / 2 <= r.y || r.y + r.height + SLOT_GAP / 2 <= y);
  const result = (x: number, y: number) => ({ x, y, ...(groupId ? { groupId } : {}) });
  if (free(center.x, center.y)) return result(center.x, center.y);
  for (let ring = 1; ring <= 64; ring++) {
    // Clockwise with y pointing down, starting to the right of the centre.
    const cells: [number, number][] = [];
    for (let j = 0; j <= ring; j++) cells.push([ring, j]);
    for (let i = ring - 1; i >= -ring; i--) cells.push([i, ring]);
    for (let j = ring - 1; j >= -ring; j--) cells.push([-ring, j]);
    for (let i = -ring + 1; i <= ring; i++) cells.push([i, -ring]);
    for (let j = -ring + 1; j < 0; j++) cells.push([ring, j]);
    for (const [i, j] of cells) {
      const x = center.x + i * stepX, y = center.y + j * stepY;
      if (free(x, y)) return result(x, y);
    }
  }
  return result(Math.max(...taken.map(r => r.x + r.width)) + SLOT_GAP, center.y);
}
