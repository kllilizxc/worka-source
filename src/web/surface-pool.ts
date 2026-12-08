/**
 * Mounted note surfaces and their background holds.
 *
 * A note has one rendered frontend, with compact/expanded presentations.
 * Detail surfaces below track open/hidden controller ownership; the shared host
 * keeps the same iframe when returning to a current-desktop compact card.
 * Hidden retained notes and wide-screen compact admission still have budgets.
 *
 * Every rendered note view sits in one of four lifecycle states, whichever
 * mode it is:
 *
 * - active:   admitted visible/near/cached compact frame or open detail;
 *             iframe mounted, bridge live, subscriptions flowing.
 * - held:     a background hold keeps the iframe alive past parking/closing;
 *             the hold is a request, budgets still cap how many exist.
 * - parked:   expired or budget-evicted compact view; the iframe
 *             is removed and its bridge and subscriptions are closed.
 * - released: unmounted entirely; its holds are dropped with it.
 *
 * Browser views retain admitted compact content until desktop/note removal.
 * Physical initialization and managed embeds have independent page-wide limits.
 */
export type NoteSurface = Readonly<{
  noteId: string;
  showState: boolean;
  open: boolean;
  lastShownAt: number;
}>;

export type SurfaceHold = Readonly<{ reason?: string; since: number }>;
/** Holds keyed by surface key (`noteId:mode`), then by the holder's own key. */
export type SurfaceHolds = ReadonlyMap<string, ReadonlyMap<string, SurfaceHold>>;

/** Infinity disables the corresponding capacity or idle eviction. */
export type CompactAwakeBudget = Readonly<{ maxAwake: number; idleMs: number }>;
export type CompactAwakePolicy = CompactAwakeBudget & Readonly<{ nearMarginPx: number }>;

// Load on approach, then retain for this desktop. Scrolling and time must not
// discard local inputs, reading position or embedded pages. Removal/reset still release.
const COMPACT_POLICY: CompactAwakePolicy = { maxAwake: Infinity, idleMs: Infinity, nearMarginPx: 360 };
const TOUCH_COMPACT_POLICY: CompactAwakePolicy = { ...COMPACT_POLICY, nearMarginPx: 0 };
export function getCompactAwakePolicy(width: number, coarsePointer = false): CompactAwakePolicy {
  // A small/touch viewport admits what is actually on screen. Keep already
  // visited documents; do not speculate by initializing the next screen too.
  return width <= 768 || coarsePointer ? TOUCH_COMPACT_POLICY : COMPACT_POLICY;
}

export type CompactFrame = Readonly<{
  near: boolean;
  visible: boolean;
  order: number;
  offSince: number;
  awake: boolean;
  // Evicted preloads wait for a new viewport entry.
  eligible: boolean;
}>;
export type CompactPool = Readonly<{
  sequence: number;
  frames: ReadonlyMap<string, CompactFrame>;
}>;
export type CompactEvent =
  | { type: "near" | "visible"; noteId: string; value: boolean }
  | { type: "activate"; noteId: string }
  | { type: "remove"; noteId: string }
  | { type: "reconcile" }
  | { type: "reset" };

export function createCompactPool(): CompactPool {
  return { sequence: 0, frames: new Map() };
}

/** Pure viewport/hold/expiry transition. Only admitted frames can survive offscreen. */
export function updateCompactPool(
  pool: CompactPool,
  event: CompactEvent,
  held: ReadonlySet<string>,
  now: number,
  max: number,
  idleMs: number,
): CompactPool {
  return updateCompactPoolBatch(pool, [event], held, now, max, idleMs);
}

export function updateCompactPoolBatch(pool: CompactPool, events: readonly CompactEvent[], held: ReadonlySet<string>, now: number, max: number, idleMs: number): CompactPool {
  const frames = new Map(pool.frames);
  let sequence = pool.sequence;
  for (const event of events) {
    if (event.type === "reset") { frames.clear(); sequence = 0; continue; }
    if (event.type === "remove") frames.delete(event.noteId);
    else if (event.type === "activate") {
      const previous = frames.get(event.noteId);
      // Interaction refreshes priority, never invents viewport eligibility.
      if (previous) frames.set(event.noteId, { ...previous, order: ++sequence, eligible: true });
    }
    else if (event.type !== "reconcile") {
      const previous = frames.get(event.noteId) ?? {
        near: false, visible: false, order: 0, offSince: now, awake: false, eligible: false,
      };
      if (previous[event.type] !== event.value || !frames.has(event.noteId)) {
        frames.set(event.noteId, {
          ...previous,
          [event.type]: event.value,
          order: event.value ? ++sequence : previous.order,
          eligible: event.value || previous.eligible,
          offSince: event.type === "near" && !event.value ? now : previous.offSince,
        });
      }
    }
  }
  const entries = [...frames.entries()];
  const ordinary = entries.filter(([id]) => !held.has(id));
  const visible = entries.filter(([, frame]) => frame.visible);
  const backgroundHeld = [...held].filter(id => {
    const frame = frames.get(id);
    return frame && !frame.visible;
  });
  const rank = (frame: CompactFrame) => frame.near ? 1 : 0;
  const candidates = ordinary
    .filter(([, frame]) => !frame.visible && frame.eligible &&
      (frame.near || (frame.awake && now - frame.offSince < idleMs)))
    .sort((a, b) => rank(b[1]) - rank(a[1]) || b[1].order - a[1].order);
  const allowed = new Set([
    // What the user is looking at stays live, even when zooming out or resizing
    // reveals more cards than the ordinary cache budget can hold.
    ...visible.sort((a, b) => b[1].order - a[1].order).map(([id]) => id),
    ...backgroundHeld,
    ...candidates.map(([id]) => id),
  ].slice(0, Math.max(visible.length, max)));
  for (const [id, frame] of frames) {
    const awake = allowed.has(id);
    const eligible = awake;
    if (frame.awake !== awake || frame.eligible !== eligible) frames.set(id, { ...frame, awake, eligible });
  }
  if (sequence === pool.sequence && frames.size === pool.frames.size &&
    [...frames].every(([id, frame]) => pool.frames.get(id) === frame)) return pool;
  return { sequence, frames };
}

/** Time spent with the page hidden is not idleness: the user left, the notes did not. */
export function creditCompactIdle(pool: CompactPool, ms: number): CompactPool {
  if (!(ms > 0) || !pool.frames.size) return pool;
  const frames = new Map<string, CompactFrame>();
  for (const [id, frame] of pool.frames) frames.set(id, frame.visible || frame.near ? frame : { ...frame, offSince: frame.offSince + ms });
  return { sequence: pool.sequence, frames };
}

/** The host needs only one timer, for the nearest unheld offscreen deadline. */
export function nextCompactExpiry(pool: CompactPool, held: ReadonlySet<string>, idleMs: number): number | undefined {
  if (idleMs === Infinity) return undefined;
  let next: number | undefined;
  for (const [id, frame] of pool.frames) {
    if (!frame.awake || frame.near || frame.visible || held.has(id)) continue;
    const deadline = frame.offSince + idleMs;
    next = next === undefined ? deadline : Math.min(next, deadline);
  }
  return next;
}

export function surfaceKey(noteId: string, mode: "compact" | "expanded"): string {
  return `${noteId}:${mode}`;
}

function held(surface: NoteSurface, holds: SurfaceHolds): boolean {
  return (holds.get(surfaceKey(surface.noteId, "expanded"))?.size ?? 0) > 0;
}

/** True while this surface holds a background reason, so it must not be parked or unmounted. */
export function surfaceHeld(noteId: string, mode: "compact" | "expanded", holds: SurfaceHolds): boolean {
  return (holds.get(surfaceKey(noteId, mode))?.size ?? 0) > 0;
}

/** Keep admitted held surfaces until explicitly released. The page ledger caps
 * physical residency before creation; silently evicting unknown state is unsafe. */
export function planSurfaces<T extends NoteSurface>(surfaces: readonly T[], holds: SurfaceHolds): T[] {
  const open = surfaces.filter((surface) => surface.open);
  const hidden = surfaces
    .filter((surface) => !surface.open && held(surface, holds))
    .sort((left, right) => right.lastShownAt - left.lastShownAt);
  return [...open, ...hidden];
}

/** Opens one surface and hides the rest, then applies the background budget. */
export function planOpen<T extends NoteSurface>(
  surfaces: readonly T[],
  noteId: string,
  showState: boolean,
  holds: SurfaceHolds,
  at = Date.now(),
): T[] {
  const existing = surfaces.find((surface) => surface.noteId === noteId);
  const target = {
    ...(existing ?? { noteId, showState, open: false, lastShownAt: at }),
    noteId,
    showState,
    open: true,
    lastShownAt: at,
  } as T;
  const rest = surfaces.filter((surface) => surface.noteId !== noteId).map((surface) => ({ ...surface, open: false }) as T);
  return planSurfaces([target, ...rest], holds);
}

/** Drops a surface and every hold it owns. */
export function planRelease<T extends NoteSurface>(surfaces: readonly T[], noteId: string): T[] {
  return surfaces.filter((surface) => surface.noteId !== noteId);
}

/** What a note or the interface can show as "kept in the background". */
export function backgroundList(
  surfaces: readonly NoteSurface[],
  holds: SurfaceHolds,
): Array<{ noteId: string; key: string; reason?: string; since: number }> {
  const rows: Array<{ noteId: string; key: string; reason?: string; since: number }> = [];
  for (const surface of surfaces) {
    if (surface.open) continue;
    for (const [key, hold] of holds.get(surfaceKey(surface.noteId, "expanded")) ?? []) {
      rows.push({ noteId: surface.noteId, key, ...(hold.reason ? { reason: hold.reason } : {}), since: hold.since });
    }
  }
  return rows;
}
