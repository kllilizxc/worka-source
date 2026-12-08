export type CanvasRect = {
  left: number;
  top: number;
  width: number;
  height: number;
};

export type CanvasNoteBox = {
  x: number;
  y: number;
  width: number;
  height: number;
};

export type CanvasLayoutChangeReason = "camera" | "drag" | "resize" | "layout";

export const CANVAS_LAYOUT_CHANGE_EVENT = "dsh-workbench-canvas-layout";

export type CanvasGeometrySnapshot = {
  worldRect: CanvasRect;
  cameraScale: number;
  boxes: Map<string, CanvasNoteBox>;
};

type CanvasLayoutChange = {
  cameraScale?: number;
  reason?: CanvasLayoutChangeReason;
};

type CanvasGeometryListener = (snapshot: CanvasGeometrySnapshot) => void;

type GeometryState = {
  world: HTMLElement;
  cameraScale: number;
  dirty: boolean;
  boxesDirty: boolean;
  frame: number | null;
  snapshot?: CanvasGeometrySnapshot;
  listeners: Set<CanvasGeometryListener>;
  owners: number;
  started: boolean;
  resizeObserver?: ResizeObserver;
  mutationObserver?: MutationObserver;
  observedNotes: Set<HTMLElement>;
  onLayoutChange?: (event: Event) => void;
  onViewportResize?: () => void;
  onVisibilityChange?: () => void;
  onViewportScroll?: (event?: Event) => void;
};

const states = new WeakMap<HTMLElement, GeometryState>();
let activeWorld: HTMLElement | undefined;

function normalizedScale(scale: number) {
  return Math.max(Number.isFinite(scale) ? scale : 1, 0.01);
}

function requestFrame(callback: FrameRequestCallback): number {
  return window.requestAnimationFrame(callback);
}

function cancelFrame(frame: number) {
  window.cancelAnimationFrame(frame);
}

function ensureState(world: HTMLElement): GeometryState {
  const current = states.get(world);
  if (current) return current;
  const state: GeometryState = {
    world,
    cameraScale: 1,
    dirty: true,
    boxesDirty: true,
    frame: null,
    listeners: new Set(),
    owners: 0,
    started: false,
    observedNotes: new Set(),
  };
  states.set(world, state);
  return state;
}

function isNoteElement(value: Node): value is HTMLElement {
  if (value.nodeType !== 1) return false;
  const element = value as HTMLElement;
  return element.matches?.("[data-note-id]") === true || Boolean(element.querySelector?.("[data-note-id]"));
}

function schedule(state: GeometryState) {
  if (!state.dirty || state.frame !== null || !state.listeners.size) return;
  state.frame = requestFrame(() => {
    state.frame = null;
    if (state.dirty && state.listeners.size) measure(state);
  });
}

function invalidate(state: GeometryState, cameraScale?: number, cameraOnly = false) {
  if (cameraScale !== undefined) state.cameraScale = normalizedScale(cameraScale);
  state.dirty = true;
  if (!cameraOnly) state.boxesDirty = true;
  schedule(state);
}

function syncObservedNotes(state: GeometryState, notes: readonly HTMLElement[]) {
  const observer = state.resizeObserver;
  if (!observer) return;
  const current = new Set(notes);
  for (const note of current) {
    if (state.observedNotes.has(note)) continue;
    observer.observe(note);
  }
  for (const note of state.observedNotes) {
    if (current.has(note)) continue;
    observer.unobserve(note);
  }
  state.observedNotes = current;
}

function measure(state: GeometryState): CanvasGeometrySnapshot {
  if (state.frame !== null) {
    cancelFrame(state.frame);
    state.frame = null;
  }
  const world = state.world;
  const worldRect = world.getBoundingClientRect();
  const noteElements: HTMLElement[] = [];
  // Camera transforms move the world as a whole; world-space note boxes stay valid.
  const reuseBoxes = !state.boxesDirty && state.snapshot;
  const boxes = reuseBoxes ? reuseBoxes.boxes : new Map<string, CanvasNoteBox>();
  const scale = normalizedScale(state.cameraScale);
  if (!reuseBoxes) for (const element of world.querySelectorAll<HTMLElement>("[data-note-id]")) {
    const id = element.dataset.noteId;
    if (!id) continue;
    noteElements.push(element);
    const rect = element.getBoundingClientRect();
    if (!rect.width || !rect.height) continue;
    boxes.set(id, {
      x: (rect.left - worldRect.left) / scale,
      y: (rect.top - worldRect.top) / scale,
      width: rect.width / scale,
      height: rect.height / scale,
    });
  }
  if (!reuseBoxes) syncObservedNotes(state, noteElements);
  const snapshot: CanvasGeometrySnapshot = {
    worldRect: {
      left: worldRect.left,
      top: worldRect.top,
      width: worldRect.width,
      height: worldRect.height,
    },
    cameraScale: scale,
    boxes,
  };
  state.snapshot = snapshot;
  state.dirty = false;
  state.boxesDirty = false;
  for (const listener of state.listeners) listener(snapshot);
  return snapshot;
}

function start(state: GeometryState) {
  if (state.started) return;
  state.started = true;
  state.onLayoutChange = (event) => {
    const detail = (event as CustomEvent<CanvasLayoutChange>).detail;
    invalidate(state, detail?.cameraScale, detail?.reason === "camera");
  };
  state.world.addEventListener(CANVAS_LAYOUT_CHANGE_EVENT, state.onLayoutChange);
  state.onViewportResize = () => invalidate(state);
  state.onVisibilityChange = () => { if (typeof document === "undefined" || !document.hidden) invalidate(state); };
  if (typeof window !== "undefined") {
    window.addEventListener("resize", state.onViewportResize);
    window.addEventListener("pageshow", state.onViewportResize);
    window.visualViewport?.addEventListener("resize", state.onViewportResize);
  }
  if (typeof document !== "undefined") document.addEventListener("visibilitychange", state.onVisibilityChange);
  // Mobile feed scrolling moves the world without changing its note boxes. Scroll events do not bubble, so this listens in
  // the capture phase and keeps only scrollers that carry the world (the feed, the document): a list scrolling in some
  // panel moves nothing here and must not make every note remeasure each frame.
  state.onViewportScroll = (event) => {
    const target = event?.target;
    if (typeof Node !== "undefined" && target instanceof Node && !target.contains(state.world)) return;
    invalidate(state, undefined, true);
  };
  if (typeof window !== "undefined") window.addEventListener("scroll", state.onViewportScroll, true);
  if (typeof ResizeObserver !== "undefined") {
    state.resizeObserver = new ResizeObserver(() => invalidate(state));
    state.resizeObserver.observe(state.world);
  }
  if (typeof MutationObserver !== "undefined") {
    state.mutationObserver = new MutationObserver((mutations) => {
      if (mutations.some((mutation) => [...mutation.addedNodes, ...mutation.removedNodes].some(isNoteElement))) {
        // A parked cache may never be read again. Release detached targets
        // here rather than retaining their DOM until the next measurement.
        for (const note of state.observedNotes) {
          if (!state.world.contains(note)) {
            state.resizeObserver?.unobserve(note);
            state.observedNotes.delete(note);
          }
        }
        invalidate(state);
      }
    });
    // Note cards are direct children of the world. Avoid subtree observation:
    // iframe and overlay updates must not invalidate canvas geometry.
    state.mutationObserver.observe(state.world, { childList: true });
  }
  schedule(state);
}

function dispose(state: GeometryState) {
  if (state.frame !== null) {
    cancelFrame(state.frame);
    state.frame = null;
  }
  if (state.onLayoutChange) state.world.removeEventListener(CANVAS_LAYOUT_CHANGE_EVENT, state.onLayoutChange);
  if (state.onViewportResize && typeof window !== "undefined") {
    window.removeEventListener("resize", state.onViewportResize);
    window.removeEventListener("pageshow", state.onViewportResize);
    window.visualViewport?.removeEventListener("resize", state.onViewportResize);
  }
  if (state.onVisibilityChange && typeof document !== "undefined") document.removeEventListener("visibilitychange", state.onVisibilityChange);
  if (state.onViewportScroll && typeof window !== "undefined") window.removeEventListener("scroll", state.onViewportScroll, true);
  state.resizeObserver?.disconnect();
  state.mutationObserver?.disconnect();
  state.observedNotes.clear();
  state.listeners.clear();
  state.started = false;
  states.delete(state.world);
  if (activeWorld === state.world) activeWorld = undefined;
}

/** Register the mounted canvas as the source shared by overlay and components. */
export function registerCanvasGeometryWorld(world: HTMLElement, cameraScale: number): () => void {
  const state = ensureState(world);
  state.owners += 1;
  state.cameraScale = normalizedScale(cameraScale);
  activeWorld = world;
  start(state);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    state.owners = Math.max(0, state.owners - 1);
    if (!state.owners && !state.listeners.size) dispose(state);
  };
}

/** Subscribe to one frame-coalesced geometry stream for a mounted canvas. */
export function subscribeCanvasGeometry(world: HTMLElement, listener: CanvasGeometryListener): () => void {
  const state = ensureState(world);
  state.listeners.add(listener);
  activeWorld = world;
  start(state);
  if (state.snapshot && !state.dirty) listener(state.snapshot);
  schedule(state);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    state.listeners.delete(listener);
    if (!state.listeners.size && state.frame !== null) {
      cancelFrame(state.frame);
      state.frame = null;
    }
    if (!state.owners && !state.listeners.size) dispose(state);
  };
}

/** Return the latest snapshot without forcing another DOM read after invalidation. */
export function readCanvasGeometry(world: HTMLElement | null | undefined = activeWorld, cameraScale?: number) {
  if (!world) return undefined;
  const state = states.get(world);
  if (!state) return undefined;
  if (cameraScale !== undefined && normalizedScale(cameraScale) !== state.cameraScale) invalidate(state, cameraScale, true);
  // Never hand out a dirty snapshot (e.g. mobile 100%-width boxes left over after
  // unfolding or returning from a narrow app-switcher snapshot across 768px).
  if (!state.snapshot || state.dirty) return measure(state);
  return state.snapshot;
}

/** Emit an explicit layout event after an imperative canvas update. */
export function dispatchCanvasLayoutChange(world: HTMLElement | null | undefined, cameraScale: number, reason: CanvasLayoutChangeReason) {
  if (!world) return;
  const detail: CanvasLayoutChange = { cameraScale: normalizedScale(cameraScale), reason };
  const event = new CustomEvent<CanvasLayoutChange>(CANVAS_LAYOUT_CHANGE_EVENT, { detail });
  world.dispatchEvent(event);
}
