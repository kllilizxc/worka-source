export const NOTE_REORDER_EVENT = 'worka:note-reorder';
export type NoteReorderPhase = 'arm' | 'lift' | 'start' | 'move' | 'end' | 'cancel';
export type NoteReorderPoint = { pointerId: number; x: number; y: number };

/** Holding stationary and lifting picks up a card in both host and iframe views.
 * Any movement before release remains native scrolling; controls and selections win. */
export function installNoteReorderGesture(root: Document | HTMLElement, options: {
  enabled(): boolean;
  accepts?(target: Element): boolean;
  hostControl?(element: Element): boolean;
  emit(phase: NoteReorderPhase, point: NoteReorderPoint, target: Element): boolean | void;
}) {
  const documentValue = root.nodeType === 9 ? root as Document : root.ownerDocument!;
  const view = documentValue.defaultView!;
  const surface = root.nodeType === 9 ? documentValue.documentElement : root as HTMLElement;
  type Press = { point: NoteReorderPoint; target: Element; armed: boolean; timer: number; selectionStyle?: string; webkitSelectionStyle?: string };
  let press: Press | undefined, suppressClick = false;
  const point = (event: PointerEvent) => ({ pointerId: event.pointerId, x: event.clientX, y: event.clientY });
  const restoreSelection = (current: Press) => {
    if (!current.armed) return;
    if (current.selectionStyle) surface.style.setProperty('user-select', current.selectionStyle); else surface.style.removeProperty('user-select');
    if (current.webkitSelectionStyle) surface.style.setProperty('-webkit-user-select', current.webkitSelectionStyle); else surface.style.removeProperty('-webkit-user-select');
  };
  const abort = () => {
    const current = press;
    if (!current) return;
    press = undefined; view.clearTimeout(current.timer);
    if (!current.armed) return;
    restoreSelection(current);
    options.emit('cancel', current.point, current.target);
  };
  const down = (event: PointerEvent) => {
    suppressClick = false;
    if (press || !options.enabled() || !event.isPrimary || event.button !== 0 || event.defaultPrevented) return;
    const target = event.target as Element | null;
    if (!target?.matches || options.accepts && !options.accepts(target) || view.getSelection()?.toString()) return;
    const controls = 'a,button,input,textarea,select,label,summary,video,audio,[contenteditable]:not([contenteditable=false]),[role=button],[role=link],[role=checkbox],[role=switch],[role=tab],[role=menuitem],[role=slider],[draggable=true]';
    if (event.composedPath().some(node => {
      const element = node as HTMLElement;
      if (!element.matches || element === root || element === documentValue.body || element === documentValue.documentElement || options.hostControl?.(element)) return false;
      const keys = Object.keys(element);
      const reactRoot = keys.some(key => key.startsWith('__reactContainer$'));
      if (element.matches(controls) || element.onclick && !reactRoot || element.onpointerdown || element.ontouchstart || element.onkeydown || element.oncontextmenu) return true;
      // React delegates pointer handlers instead of setting onpointerdown. Read
      // the current host props just at press time, so a custom control need not
      // preventDefault (or acquire an extra marker) to keep its own gesture.
      const propsKey = keys.find(key => key.startsWith('__reactProps$'));
      const props = propsKey && (element as unknown as Record<string, Record<string, unknown>>)[propsKey];
      return props && ['onClick', 'onPointerDown', 'onPointerDownCapture', 'onTouchStart', 'onTouchStartCapture', 'onContextMenu', 'onKeyDown'].some(name => typeof props[name] === 'function');
    })) return;
    const current: Press = { point: point(event), target, armed: false, timer: 0 };
    press = current;
    current.timer = view.setTimeout(() => {
      if (press !== current || !options.enabled() || !target.isConnected || view.getSelection()?.toString()) { abort(); return; }
      if (options.emit('arm', current.point, target) === false) { abort(); return; }
      current.armed = true;
      current.selectionStyle = surface.style.getPropertyValue('user-select');
      current.webkitSelectionStyle = surface.style.getPropertyValue('-webkit-user-select');
      surface.style.setProperty('user-select', 'none'); surface.style.setProperty('-webkit-user-select', 'none');
    }, 450);
  };
  const move = (event: PointerEvent) => {
    if (!press || press.point.pointerId !== event.pointerId) return;
    if (!options.enabled() || Math.hypot(event.clientX - press.point.x, event.clientY - press.point.y) > 8) abort();
  };
  const up = (event: PointerEvent) => {
    if (press?.point.pointerId !== event.pointerId) return;
    const current = press;
    press = undefined; view.clearTimeout(current.timer);
    if (!current.armed) return;
    restoreSelection(current);
    if (!options.enabled() || Math.hypot(event.clientX - current.point.x, event.clientY - current.point.y) > 8) {
      options.emit('cancel', current.point, current.target);
      return;
    }
    suppressClick = true;
    event.preventDefault(); event.stopPropagation();
    options.emit('lift', point(event), current.target);
  };
  const cancelPointer = (event: PointerEvent) => { if (press?.point.pointerId === event.pointerId) abort(); };
  const secondPointer = (event: PointerEvent) => { if (press && press.point.pointerId !== event.pointerId) abort(); };
  const cancel = () => abort();
  const blockArmedMenu = (event: Event) => { if (press?.armed) { event.preventDefault(); event.stopPropagation(); } };
  const click = (event: Event) => { if (suppressClick) { suppressClick = false; event.preventDefault(); event.stopPropagation(); } };
  root.addEventListener('pointerdown', down as EventListener);
  root.addEventListener('click', click, true);
  root.addEventListener('contextmenu', blockArmedMenu, true);
  view.addEventListener('pointerdown', secondPointer, true);
  view.addEventListener('pointermove', move, true);
  view.addEventListener('pointerup', up, true);
  view.addEventListener('pointercancel', cancelPointer, true);
  view.addEventListener('blur', cancel);
  view.addEventListener('resize', cancel);
  return { cancel, dispose() {
    cancel();
    root.removeEventListener('pointerdown', down as EventListener);
    root.removeEventListener('click', click, true);
    root.removeEventListener('contextmenu', blockArmedMenu, true);
    view.removeEventListener('pointerdown', secondPointer, true);
    view.removeEventListener('pointermove', move, true);
    view.removeEventListener('pointerup', up, true);
    view.removeEventListener('pointercancel', cancelPointer, true);
    view.removeEventListener('blur', cancel);
    view.removeEventListener('resize', cancel);
  } };
}
