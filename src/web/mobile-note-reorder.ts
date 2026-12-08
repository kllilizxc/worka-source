import { mobileNoteOrder, moveMobileNote } from '../mobile-note-order';
import { Spring } from './spring';
import { springTrajectory, trajectoryAt, type MotionTrajectory } from './surface-motion';
import { DESKTOP_RETURN_EVENT } from './escape-navigation';
import { installNoteReorderGesture, NOTE_REORDER_EVENT, type NoteReorderPhase, type NoteReorderPoint } from '../note-reorder-gesture';

type Move = { noteId: string; beforeId: string | null };

/** Optimistic moves keep their order even over a slow connection. Failed moves
 * are removed before replaying later intentions over the last saved order. */
export function createMobileOrderQueue(options: {
  save(move: Move): Promise<readonly string[]>;
  changed(): void;
  failed(cause: unknown): void;
}) {
  let ids: readonly string[] = [], saved: readonly string[] = [], incoming: readonly string[] | undefined, incomingVersion = 0;
  const pending: Move[] = [];
  let tail = Promise.resolve();
  const order = () => pending.reduce((result, move) => moveMobileNote(result, move.noteId, move.beforeId), mobileNoteOrder(ids, saved));
  return {
    order,
    sync(nextIds: readonly string[], nextSaved: readonly string[]) {
      ids = nextIds;
      if (!incoming || incoming.length !== nextSaved.length || incoming.some((id, index) => id !== nextSaved[index])) {
        saved = nextSaved; incoming = [...nextSaved]; incomingVersion++;
      }
      options.changed();
    },
    move(move: Move) {
      pending.push(move); options.changed();
      const task = tail.then(async () => {
        const version = incomingVersion;
        try {
          const result = await options.save(move);
          // A live desktop read received during this write is newer evidence
          // than its response; do not overwrite another device's later move.
          if (incomingVersion === version) saved = result;
        }
        catch (cause) { options.failed(cause); }
        finally { pending.splice(pending.indexOf(move), 1); options.changed(); }
      });
      tail = task;
      return task;
    },
  };
}

export function reorderScrollSpeed(y: number, top: number, bottom: number): number {
  const edge = Math.min(64, (bottom - top) / 4);
  if (y < top + edge) return -Math.min(450, Math.max(0, (top + edge - y) / edge) * 450);
  if (y > bottom - edge) return Math.min(450, Math.max(0, (y - bottom + edge) / edge) * 450);
  return 0;
}

/** The flow anchors move; their resident iframe shells never leave their DOM
 * parent. Holding and lifting picks up a card; dragging it commits the new slot. */
export function installMobileNoteReorder(world: HTMLElement, options: {
  order(): readonly string[];
  move(noteId: string, beforeId: string | null): void;
  layout(ids: readonly string[]): void;
}) {
  const viewport = world.closest<HTMLElement>('.note-frontend-viewport') ?? world;
  const board = world.closest<HTMLElement>('.canvas-board') ?? world;
  type Item = { id: string; anchor: HTMLElement; shell: HTMLElement };
  type Gesture = { pointerId: number; item: Item; y: number; offset: number; height: number; active: true; original: string[]; order: string[] };
  type PickedPress = { pointerId: number; target: Element; startX: number; startY: number; onPicked: boolean; startedDrag: boolean };
  let gesture: Gesture | undefined;
  let armed: { item: Item; scrollTop: number } | undefined;
  let picked: Item | undefined;
  let pickedPress: PickedPress | undefined;
  let suppressClickUntil = 0;
  let lastScrollAt = -Infinity;
  let frame: number | undefined, lastTime = 0;
  let rendered: readonly string[] = [];
  const springs = new Map<HTMLElement, Spring>();
  const animations = new Map<HTMLElement, { animation: Animation; trajectory: MotionTrajectory }>();
  const stopShellAnimation = (shell: HTMLElement) => {
    const active = animations.get(shell);
    if (!active) return undefined;
    const sample = trajectoryAt(active.trajectory, Number(active.animation.currentTime ?? 0));
    active.animation.cancel();
    animations.delete(shell);
    return sample;
  };
  const mobile = () => window.innerWidth <= 768;
  const reduced = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const items = (): Item[] => options.order().flatMap(id => {
    const key = CSS.escape(id);
    const anchor = world.querySelector<HTMLElement>(`.note-card-anchor[data-note-id="${key}"]`) ?? world.querySelector<HTMLElement>(`.note-card[data-note-id="${key}"]`);
    const shell = viewport.querySelector<HTMLElement>(`.note-frontend-host[data-frontend-note-id="${key}"]`) ?? anchor;
    return anchor && shell ? [{ id, anchor, shell }] : [];
  });
  const clearArmed = () => {
    if (!armed) return;
    delete armed.item.shell.dataset.mobileArmed;
    armed = undefined;
  };
  const releasePickedCapture = () => {
    if (!pickedPress) return;
    const { target, pointerId } = pickedPress;
    pickedPress = undefined;
    if (target.hasPointerCapture?.(pointerId)) target.releasePointerCapture(pointerId);
  };
  const clearPicked = () => {
    releasePickedCapture();
    if (!picked) return;
    delete picked.shell.dataset.mobilePicked;
    delete viewport.dataset.mobileReorderMode;
    delete board.dataset.mobileReorderMode;
    picked = undefined;
  };
  const setPicked = (item: Item) => {
    clearArmed();
    if (picked && picked.id !== item.id) delete picked.shell.dataset.mobilePicked;
    picked = item;
    suppressClickUntil = performance.now() + 350;
    item.shell.dataset.mobilePicked = 'true';
    viewport.dataset.mobileReorderMode = 'true';
    board.dataset.mobileReorderMode = 'true';
    navigator.vibrate?.(12);
  };
  const schedule = () => { if (frame === undefined) { lastTime = performance.now(); frame = requestAnimationFrame(tick); } };
  function springToPlace(shell: HTMLElement, offset: number) {
    const prior = stopShellAnimation(shell);
    if (reduced() || Math.abs(offset) < .5) { springs.delete(shell); shell.style.removeProperty('translate'); return; }
    if (typeof shell.animate === 'function') {
      const duration = 300;
      const trajectory = springTrajectory({ x: offset, v: prior?.v ?? 0 }, 0, duration, { response: .26, damping: .9 });
      shell.style.removeProperty('translate');
      const animation = shell.animate(trajectory.samples.map((sample, index, all) => ({
        offset: index / (all.length - 1), translate: `0 ${sample.x}px`,
      })), { duration, easing: 'linear', fill: 'backwards' });
      const entry = { animation, trajectory };
      animations.set(shell, entry);
      void animation.finished.then(() => { if (animations.get(shell) === entry) animations.delete(shell); }, () => {});
      return;
    }
    const spring = springs.get(shell) ?? new Spring(offset, { response: .26, damping: .9 });
    spring.x = offset; spring.t = 0;
    springs.set(shell, spring); shell.style.translate = `0 ${offset}px`; schedule();
  }
  function apply(order: readonly string[], animate: boolean) {
    const all = items();
    const tops = new Map(all.map(item => [item.id, item.shell.getBoundingClientRect().top]));
    const ranks = new Map(order.map((id, index) => [id, index]));
    for (const item of all) item.anchor.style.setProperty('--mobile-note-order', String(ranks.get(item.id) ?? order.length));
    rendered = [...order];
    options.layout(order);
    for (const item of all) {
      const top = item.anchor.getBoundingClientRect().top;
      if (gesture?.active && gesture.item.id === item.id) {
        stopShellAnimation(item.shell);
        springs.delete(item.shell);
        item.shell.style.translate = `0 ${gesture.y - gesture.offset - top}px`;
      } else if (animate) springToPlace(item.shell, (tops.get(item.id) ?? top) - top);
    }
  }
  function move() {
    if (!gesture?.active) return;
    const current = gesture;
    const centre = current.y - current.offset + current.height / 2;
    const others = items().filter(item => item.id !== current.item.id);
    const byId = new Map(others.map(item => [item.id, item]));
    const before = current.order.filter(id => id !== current.item.id).find(id => {
      const rect = byId.get(id)?.anchor.getBoundingClientRect();
      return rect && centre < rect.top + rect.height / 2;
    }) ?? null;
    const next = moveMobileNote(current.order, current.item.id, before);
    if (next.some((id, index) => id !== current.order[index])) { current.order = next; apply(next, true); }
    current.item.shell.style.translate = `0 ${current.y - current.offset - current.item.anchor.getBoundingClientRect().top}px`;
  }
  function tick(time: number) {
    frame = undefined;
    const dt = Math.min(.032, Math.max(0, (time - lastTime) / 1000)); lastTime = time;
    if (gesture?.active) {
      const rect = viewport.getBoundingClientRect();
      const composer = document.querySelector<HTMLElement>('.native-conversation-popover:not([hidden]) .native-conversation-composer-material');
      const bottom = Math.min(rect.bottom, composer?.getBoundingClientRect().top ?? window.innerHeight);
      const speed = reorderScrollSpeed(gesture.y, Math.max(0, rect.top) + 48, bottom);
      if (speed) {
        const previousScroll = viewport.scrollTop;
        viewport.scrollTop += speed * dt;
        if (viewport.scrollTop !== previousScroll) { options.layout(gesture.order); move(); }
      }
    }
    for (const [shell, spring] of springs) {
      spring.step(dt);
      if (spring.settled(.5)) { springs.delete(shell); shell.style.removeProperty('translate'); }
      else shell.style.translate = `0 ${spring.x}px`;
    }
    if (gesture?.active || springs.size) frame = requestAnimationFrame(tick);
  }
  function finish(commit: boolean) {
    const current = gesture;
    clearArmed();
    clearPicked();
    if (!current) return;
    gesture = undefined;
    delete board.dataset.mobileReordering;
    delete current.item.shell.dataset.mobileDragging;
    const changed = current.order.some((id, index) => id !== current.original[index]);
    const order = commit && changed ? current.order : options.order();
    apply(order, true);
    if (commit && changed) {
      const index = order.indexOf(current.item.id);
      options.move(current.item.id, order[index + 1] ?? null);
    }
  }
  const recentlyScrolled = () => performance.now() - lastScrollAt < 180;
  const receive = (noteId: string, phase: NoteReorderPhase, point: NoteReorderPoint) => {
    if (phase === 'arm') {
      if (!mobile() || gesture || picked || recentlyScrolled()) return false;
      const item = items().find(value => value.id === noteId);
      if (!item || item.shell.dataset.mode === 'expanded') return false;
      clearArmed();
      armed = { item, scrollTop: viewport.scrollTop };
      item.shell.dataset.mobileArmed = 'true';
      return true;
    }
    if (phase === 'lift') {
      const wasArmed = armed?.item.id === noteId && armed.scrollTop === viewport.scrollTop;
      clearArmed();
      if (!mobile() || gesture || picked || !wasArmed || recentlyScrolled()) return false;
      const item = items().find(value => value.id === noteId);
      if (!item || item.shell.dataset.mode === 'expanded') return false;
      setPicked(item);
      return true;
    }
    if (phase === 'start') {
      if (!mobile() || gesture) return false;
      const item = items().find(value => value.id === noteId);
      if (!item || item.shell.dataset.mode === 'expanded') return false;
      const rect = item.anchor.getBoundingClientRect();
      gesture = { pointerId: point.pointerId, item, y: point.y, offset: point.y - rect.top, height: rect.height, active: true, original: [...options.order()], order: [...options.order()] };
      board.dataset.mobileReordering = 'true'; item.shell.dataset.mobileDragging = 'true';
      stopShellAnimation(item.shell); springs.delete(item.shell);
      return true;
    }
    if (phase === 'cancel' && armed?.item.id === noteId) {
      clearArmed();
      return true;
    }
    if (gesture?.item.id !== noteId || gesture.pointerId !== point.pointerId) return false;
    if (phase === 'move') { gesture.y = point.y; move(); schedule(); }
    else finish(phase === 'end');
    return true;
  };
  const noteAt = (target: Element) => target.closest<HTMLElement>('[data-frontend-note-id]')?.dataset.frontendNoteId
    ?? target.closest<HTMLElement>('.note-card[data-note-id]')?.dataset.noteId
    ?? target.closest<HTMLElement>('.note-card-anchor[data-note-id]')?.dataset.noteId;
  const press = installNoteReorderGesture(viewport, {
    enabled: () => mobile() && !picked && !gesture,
    accepts: target => Boolean(noteAt(target)),
    hostControl: element => element.matches('.canvas-board, .note-frontend-content, .note-card, .note-body, [data-note-host-presentation]'),
    emit: (phase, point, target) => receive(noteAt(target) ?? '', phase, point),
  });
  const fromFrame = (event: Event) => {
    const detail = (event as CustomEvent<NoteReorderPoint & { noteId: string; phase: NoteReorderPhase }>).detail;
    if (detail) receive(detail.noteId, detail.phase, detail);
  };
  const onScroll = () => {
    if (!gesture?.active) {
      lastScrollAt = performance.now();
      clearArmed();
    }
  };
  const pickedDown = (event: PointerEvent) => {
    if (!picked || gesture || !event.isPrimary || event.button !== 0) return;
    const target = event.target instanceof Element ? event.target : null;
    if (!target) return;
    const hitId = noteAt(target);
    const onPicked = hitId === picked.id || picked.shell.contains(target) || picked.anchor.contains(target);
    pickedPress = { pointerId: event.pointerId, target, startX: event.clientX, startY: event.clientY, onPicked, startedDrag: false };
    if (onPicked) {
      event.preventDefault();
      event.stopPropagation();
      try { target.setPointerCapture?.(event.pointerId); } catch {}
    }
  };
  const pickedMove = (event: PointerEvent) => {
    if (!pickedPress || pickedPress.pointerId !== event.pointerId) return;
    if (!picked || !mobile()) { finish(false); return; }
    const moved = Math.hypot(event.clientX - pickedPress.startX, event.clientY - pickedPress.startY);
    if (!pickedPress.onPicked) {
      if (moved > 8) clearPicked();
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    if (!pickedPress.startedDrag) {
      if (moved <= 4) return;
      if (!receive(picked.id, 'start', { pointerId: event.pointerId, x: pickedPress.startX, y: pickedPress.startY })) { clearPicked(); return; }
      pickedPress.startedDrag = true;
    }
    receive(picked.id, 'move', { pointerId: event.pointerId, x: event.clientX, y: event.clientY });
  };
  const pickedUp = (event: PointerEvent) => {
    if (!pickedPress || pickedPress.pointerId !== event.pointerId) return;
    const wasDrag = pickedPress.startedDrag;
    const itemId = picked?.id;
    releasePickedCapture();
    suppressClickUntil = performance.now() + 350;
    event.preventDefault();
    event.stopPropagation();
    if (wasDrag && itemId) receive(itemId, 'end', { pointerId: event.pointerId, x: event.clientX, y: event.clientY });
    else clearPicked();
  };
  const pickedCancel = (event: PointerEvent) => {
    if (pickedPress?.pointerId === event.pointerId) finish(false);
  };
  const blockDragScroll = (event: Event) => {
    if (pickedPress?.onPicked || gesture?.active) { event.preventDefault(); event.stopPropagation(); }
  };
  const swallowClick = (event: Event) => {
    if (performance.now() < suppressClickUntil) { suppressClickUntil = 0; event.preventDefault(); event.stopPropagation(); }
  };
  const cancel = () => { press.cancel(); finish(false); };
  const onBlur = () => {
    if (!document.hidden && document.hasFocus?.() && document.activeElement instanceof HTMLIFrameElement && viewport.contains(document.activeElement)) return;
    cancel();
  };
  const onVisibility = () => { if (document.hidden) cancel(); };
  const secondPointer = (event: PointerEvent) => {
    const activeId = gesture?.pointerId ?? pickedPress?.pointerId;
    if ((gesture || pickedPress) && activeId !== event.pointerId) cancel();
  };
  const key = (event: KeyboardEvent) => {
    if (event.key === 'Escape' && (gesture || picked || armed)) { event.preventDefault(); event.stopPropagation(); cancel(); return; }
    const card = event.target instanceof HTMLElement && event.target.matches('.note-card[data-mobile-reorder]') ? event.target : null;
    if (!mobile() || !card || !event.altKey || !['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return;
    const order = options.order(), id = card.dataset.noteId!, index = order.indexOf(id);
    if (index < 0) return;
    event.preventDefault(); event.stopPropagation();
    const destination = event.key === 'Home' ? 0 : event.key === 'End' ? order.length - 1 : Math.max(0, Math.min(order.length - 1, index + (event.key === 'ArrowUp' ? -1 : 1)));
    if (destination === index) return;
    const remaining = order.filter(value => value !== id);
    options.move(id, remaining[destination] ?? null);
  };
  const resize = () => {
    cancel();
    for (const [shell, entry] of animations) { entry.animation.cancel(); shell.style.removeProperty('translate'); }
    animations.clear();
    for (const shell of springs.keys()) shell.style.removeProperty('translate');
    springs.clear(); sync();
  };
  function sync() {
    const order = options.order();
    if (picked && !order.includes(picked.id)) clearPicked();
    if (gesture) {
      if (order.length === gesture.order.length && order.every(id => gesture!.order.includes(id))) return;
      finish(false);
    }
    apply(order, mobile() && rendered.length > 0 && order.some((id, index) => rendered[index] !== id));
  }
  viewport.addEventListener('scroll', onScroll, { passive: true });
  viewport.addEventListener('pointerdown', pickedDown, true);
  viewport.addEventListener('click', swallowClick, true);
  viewport.addEventListener('keydown', key, true);
  window.addEventListener(NOTE_REORDER_EVENT, fromFrame);
  window.addEventListener('pointerdown', secondPointer, true);
  window.addEventListener('pointermove', pickedMove, { capture: true, passive: false });
  window.addEventListener('pointerup', pickedUp, true);
  window.addEventListener('pointercancel', pickedCancel, true);
  window.addEventListener('lostpointercapture', pickedCancel, true);
  window.addEventListener('touchmove', blockDragScroll, { capture: true, passive: false });
  window.addEventListener('blur', onBlur);
  document.addEventListener('visibilitychange', onVisibility);
  window.addEventListener(DESKTOP_RETURN_EVENT, cancel);
  window.addEventListener('resize', resize);
  sync();
  return { sync, dispose() {
    press.dispose(); finish(false);
    if (frame !== undefined) cancelAnimationFrame(frame);
    for (const entry of animations.values()) entry.animation.cancel();
    animations.clear();
    for (const item of items()) { item.anchor.style.removeProperty('--mobile-note-order'); item.shell.style.removeProperty('translate'); }
    viewport.removeEventListener('scroll', onScroll);
    viewport.removeEventListener('pointerdown', pickedDown, true);
    viewport.removeEventListener('click', swallowClick, true);
    viewport.removeEventListener('keydown', key, true);
    window.removeEventListener(NOTE_REORDER_EVENT, fromFrame);
    window.removeEventListener('pointerdown', secondPointer, true);
    window.removeEventListener('pointermove', pickedMove, true);
    window.removeEventListener('pointerup', pickedUp, true);
    window.removeEventListener('pointercancel', pickedCancel, true);
    window.removeEventListener('lostpointercapture', pickedCancel, true);
    window.removeEventListener('touchmove', blockDragScroll, true);
    window.removeEventListener('blur', onBlur); document.removeEventListener('visibilitychange', onVisibility); window.removeEventListener(DESKTOP_RETURN_EVENT, cancel); window.removeEventListener('resize', resize);
  } };
}
