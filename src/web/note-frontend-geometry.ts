import { dispatchCanvasLayoutChange, readCanvasGeometry, subscribeCanvasGeometry, type CanvasGeometrySnapshot } from './canvas-geometry';
import { syncNoteExpandFrontend } from './note-expand-motion';
import type { FrontendEntry, FrontendStore } from './note-frontend-store';

type Host = { shell: HTMLDivElement; content: HTMLDivElement; observed: Set<HTMLElement>; world?: HTMLElement };
type World = { ids: Set<string>; snapshot?: CanvasGeometrySnapshot; dispose: () => void };
type Measurement = { id: string; host: Host; visible: boolean; order: string; mode: string; shell?: { left: string; top: string; width: string; height: string; transform: string }; content?: { left: string; top: string; width: string; height: string } };

function setStyle(element: HTMLElement, key: 'left' | 'top' | 'width' | 'height' | 'transform' | 'pointerEvents' | 'order', value: string) {
  if (element.style[key] !== value) element.style[key] = value;
}

/** One geometry owner per frontend layer. React publishes intent; layout never
 * runs in individual hosts. All reads precede shell writes, including camera
 * updates, and scrolling inside an unrelated panel does no note work. */
export function createFrontendGeometry(store: FrontendStore) {
  const hosts = new Map<string, Host>();
  const worlds = new Map<HTMLElement, World>();
  const observed = new Map<HTMLElement, Set<string>>();
  const dirty = new Set<string>();
  let layer: HTMLElement | null = null;
  let observer: ResizeObserver | undefined;
  let bodyObserver: MutationObserver | undefined;
  let unsubscribeStore: (() => void) | undefined;
  let frame: number | undefined;
  let commitQueued = false;
  let flushing = false;
  let syncing = false;

  function invalidateAll() { for (const id of hosts.keys()) dirty.add(id); schedule(); }
  function schedule() {
    if (!layer || frame !== undefined || !dirty.size) return;
    frame = requestAnimationFrame(() => { frame = undefined; flush(); });
  }
  function committed(id: string) {
    dirty.add(id);
    if (!layer || commitQueued) return;
    // Coalesce the entire React commit, including portal children and slot
    // registration, without deferring the new presentation past the next paint.
    commitQueued = true;
    queueMicrotask(() => { commitQueued = false; flush(); });
  }
  function unobserve(id: string, host: Host) {
    for (const element of host.observed) {
      const ids = observed.get(element);
      ids?.delete(id);
      if (!ids?.size) { observer?.unobserve(element); observed.delete(element); }
    }
    host.observed.clear();
    if (host.world) {
      const world = worlds.get(host.world);
      world?.ids.delete(id);
      if (world && !world.ids.size) { world.dispose(); worlds.delete(host.world); }
      host.world = undefined;
    }
  }
  function syncTargets(id: string, host: Host, entry: FrontendEntry) {
    // Only the active slot owns the live viewport. The hidden compact target
    // is a child of the shell we size, so observing it while expanded turns a
    // shell write into a new geometry request. Reattach it on compact return.
    const open = entry.slots.expanded?.props.active === true;
    const elements = new Set([entry.compact?.element, ...(open
      ? [entry.slots.expanded?.element]
      : [entry.target, entry.slots.compact?.element])].filter((element): element is HTMLDivElement => Boolean(element)));
    const worldElement = entry.compact?.element.closest<HTMLElement>('.world') ?? undefined;
    if (host.world === worldElement && elements.size === host.observed.size && [...elements].every(element => host.observed.has(element))) return;
    unobserve(id, host);
    host.observed = elements;
    for (const element of elements) {
      let ids = observed.get(element);
      if (!ids) { ids = new Set(); observed.set(element, ids); observer?.observe(element); }
      ids.add(id);
    }
    host.world = worldElement;
    if (!worldElement) return;
    let world = worlds.get(worldElement);
    if (!world) {
      world = { ids: new Set([id]), dispose: () => {} }; worlds.set(worldElement, world);
      const current = world;
      current.dispose = subscribeCanvasGeometry(worldElement, snapshot => {
        current.snapshot = snapshot;
        for (const noteId of current.ids) dirty.add(noteId);
        if (!syncing && !flushing) flush();
      });
    } else world.ids.add(id);
  }
  function measure(id: string, host: Host, entry: FrontendEntry, layerRect: DOMRect, coordinateScale: number): Measurement {
    const expanded = entry.slots.expanded;
    const open = expanded?.props.active === true;
    const slot = open ? expanded : entry.slots.compact ?? expanded;
    const anchor = entry.compact?.element;
    const card = entry.target?.firstElementChild as HTMLElement | null;
    const box = open ? slot?.element : anchor;
    const snapshot = window.innerWidth <= 768 || !host.world ? undefined : readCanvasGeometry(host.world) ?? worlds.get(host.world)?.snapshot;
    const canvasBox = snapshot?.boxes.get(id);
    const rect = !open && canvasBox && snapshot ? {
      left: snapshot.worldRect.left + canvasBox.x * snapshot.cameraScale,
      top: snapshot.worldRect.top + canvasBox.y * snapshot.cameraScale,
      width: canvasBox.width * snapshot.cameraScale, height: canvasBox.height * snapshot.cameraScale,
    } : box?.getBoundingClientRect();
    const visible = Boolean(rect?.width && rect?.height && (open ? slot?.element.getClientRects().length : anchor && card));
    const result: Measurement = { id, host, visible, order: String(entry.compact?.order ?? 0), mode: open ? 'expanded' : 'compact' };
    if (!rect || !box) return result;
    // Layout dimensions stay independent of visual ancestor scale. The shell
    // carries that scale instead of making the iframe reflow at a painted size.
    const width = box.offsetWidth || rect.width;
    const height = box.offsetHeight || rect.height;
    const scale = rect.width / (width || 1) / coordinateScale;
    const x = (rect.left - layerRect.left) / coordinateScale;
    const y = (rect.top - layerRect.top) / coordinateScale;
    const mobileUnscaled = window.innerWidth <= 768 && Math.abs(scale - 1) < .001;
    result.shell = mobileUnscaled
      ? { left: `${x}px`, top: `${y}px`, width: `${width}px`, height: `${height}px`, transform: 'none' }
      : { left: '0px', top: '0px', width: `${width}px`, height: `${height}px`, transform: `translate(${x}px, ${y}px) scale(${scale})` };
    if (slot) result.content = {
      left: `${open ? 0 : slot.element.offsetLeft + (card?.offsetLeft ?? 0)}px`,
      top: `${open ? 0 : slot.element.offsetTop + (card?.offsetTop ?? 0)}px`,
      width: `${open ? width : slot.element.offsetWidth}px`,
      height: `${open ? height : slot.element.offsetHeight}px`,
    };
    return result;
  }
  function flush() {
    if (!layer || flushing || !dirty.size) return;
    if (frame !== undefined) { cancelAnimationFrame(frame); frame = undefined; }
    flushing = true;
    try {
      // Compact chrome has its own canonical layout, even while hidden under
      // an expanded shell. Stage all changed widths before reading descendants,
      // so returning to compact cannot publish an expanded-width viewport first.
      const widths: Array<{ target: HTMLElement; width: string }> = [];
      const heights: Array<{ anchor: HTMLElement; height: string }> = [];
      syncing = true;
      for (const id of dirty) {
        const host = hosts.get(id), entry = store.entries.get(id);
        if (!host || !entry) continue;
        syncTargets(id, host, entry);
        const width = entry.compact?.element.offsetWidth, target = entry.target;
        if (target && width && target.style.width !== `${width}px`) widths.push({ target, width: `${width}px` });
      }
      for (const { target, width } of widths) target.style.width = width;
      // A changed compact width can also change its height and move feed siblings.
      for (const id of dirty) {
        const entry = store.entries.get(id);
        if (!entry) continue;
        const anchor = entry.compact?.element, card = entry.target?.firstElementChild as HTMLElement | null;
        const height = card?.offsetHeight;
        if (anchor && height && anchor.style.height !== `${height}px`) heights.push({ anchor, height: `${height}px` });
      }
      syncing = false;
      for (const { anchor, height } of heights) anchor.style.height = height;
      // A phone-feed height change may shift siblings that didn't resize.
      if (heights.length && window.innerWidth <= 768) for (const id of hosts.keys()) dirty.add(id);
      else if (heights.length) for (const [element, world] of worlds) dispatchCanvasLayoutChange(element, world.snapshot?.cameraScale ?? 1, 'layout');
      const layerRect = layer.getBoundingClientRect();
      const clientWidth = layer.clientWidth;
      const coordinateScale = clientWidth && layerRect.width ? layerRect.width / clientWidth : 1;
      // Pull uninitialized canvas snapshots before the note-read phase: their
      // synchronous delivery may add more dirty notes to the same batch.
      if (window.innerWidth > 768) for (const [element, world] of worlds) if (!world.snapshot) world.snapshot = readCanvasGeometry(element);
      const measurements: Measurement[] = [];
      for (const id of dirty) {
        const host = hosts.get(id), entry = store.entries.get(id);
        if (host && entry) measurements.push(measure(id, host, entry, layerRect, coordinateScale));
      }
      dirty.clear();
      for (const value of measurements) {
        const { shell, content } = value.host;
        if (shell.hidden === value.visible) shell.hidden = !value.visible;
        setStyle(shell, 'pointerEvents', value.visible ? 'auto' : 'none');
        setStyle(shell, 'order', value.order);
        // The iframe can commit the requested mode before this geometry batch.
        // Retain matching acknowledgements in either order.
        if (shell.dataset.measuredMode !== value.mode) {
          if (shell.dataset.contentReady !== value.mode) delete shell.dataset.contentReady;
          if (shell.dataset.presentationReady !== value.mode) delete shell.dataset.presentationReady;
          shell.dataset.measuredMode = value.mode;
        }
        if (shell.dataset.mode !== value.mode) shell.dataset.mode = value.mode;
        if (value.shell) for (const key of ['left', 'top', 'width', 'height', 'transform'] as const) setStyle(shell, key, value.shell[key]);
        if (value.content) for (const key of ['left', 'top', 'width', 'height'] as const) setStyle(content, key, value.content[key]);
        // Host-rendered setup is already painted with the geometry commit; it has no iframe acknowledgement.
        if (content.querySelector(`[data-note-host-presentation="${value.mode}"]`)) shell.dataset.presentationReady = shell.dataset.contentReady = value.mode;
        // Retained closing content stays expanded until its exit callback.
        // Motion owns opacity/inertness, even after a resize or camera batch.
        if (value.mode === 'expanded') syncNoteExpandFrontend(value.id, shell);
      }
    } finally { syncing = false; flushing = false; }
  }
  function scroll(event: Event) {
    const target = event.target;
    if (target === window || target === document || target instanceof Element && layer && target.contains(layer)) { invalidateAll(); return; }
    if (!(target instanceof Element)) return;
    for (const [id, host] of hosts) {
      if ([...host.observed].some(element => target.contains(element))) dirty.add(id);
    }
    schedule();
  }
  function onVisibility() { if (!document.hidden) invalidateAll(); }
  function detach() {
    if (frame !== undefined) { cancelAnimationFrame(frame); frame = undefined; }
    unsubscribeStore?.(); unsubscribeStore = undefined;
    observer?.disconnect(); observer = undefined;
    bodyObserver?.disconnect(); bodyObserver = undefined;
    for (const world of worlds.values()) world.dispose();
    worlds.clear(); observed.clear();
    for (const host of hosts.values()) { host.observed.clear(); host.world = undefined; }
    window.removeEventListener('resize', invalidateAll);
    window.removeEventListener('pageshow', invalidateAll);
    window.visualViewport?.removeEventListener('resize', invalidateAll);
    document.removeEventListener('visibilitychange', onVisibility);
    window.removeEventListener('scroll', scroll, true);
  }
  return {
    attach(element: HTMLElement | null) {
      if (element === layer) return;
      detach(); layer = element;
      if (!layer) return;
      observer = new ResizeObserver(records => {
        for (const record of records) {
          if (record.target === layer) { invalidateAll(); return; }
          for (const id of observed.get(record.target as HTMLElement) ?? []) dirty.add(id);
        }
        schedule();
      });
      observer.observe(layer);
      const isCommentBar = (nodes: NodeList) => Array.from(nodes).some(node => node instanceof Element && node.matches('.comment-review-bar, .comment-capture-layer, .comment-banner, .comment-capture-hint'));
      bodyObserver = new MutationObserver(records => {
        if (records.some(record => isCommentBar(record.addedNodes) || isCommentBar(record.removedNodes))) invalidateAll();
      });
      bodyObserver.observe(layer.ownerDocument.body, { childList: true });
      unsubscribeStore = store.subscribeGeometry(committed);
      window.addEventListener('resize', invalidateAll);
      window.addEventListener('pageshow', invalidateAll);
      window.visualViewport?.addEventListener('resize', invalidateAll);
      document.addEventListener('visibilitychange', onVisibility);
      window.addEventListener('scroll', scroll, true);
      for (const id of hosts.keys()) committed(id);
    },
    register(id: string, shell: HTMLDivElement, content: HTMLDivElement) {
      const previous = hosts.get(id);
      if (previous) unobserve(id, previous);
      const host: Host = { shell, content, observed: new Set() };
      hosts.set(id, host); committed(id);
      return () => {
        if (hosts.get(id) !== host) return;
        unobserve(id, host); hosts.delete(id); dirty.delete(id);
        if (!dirty.size && frame !== undefined) { cancelAnimationFrame(frame); frame = undefined; }
      };
    },
    committed,
  };
}
export type FrontendGeometry = ReturnType<typeof createFrontendGeometry>;
