import { cloneElement, isValidElement, createContext, useCallback, useContext, useLayoutEffect, useMemo, useRef, type RefAttributes, type ReactNode } from 'react';

type Mark = (key: object, state?: 'settled' | 'pending') => void;
const CompactUsage = createContext<Mark | undefined>(undefined);

/** A bare React commit can still contain a skeleton. Only known query output provides evidence. */
export function CompactUsageScope({ children, enabled, changed }: { children: ReactNode; enabled: boolean; changed(present: boolean): void }) {
  const marks = useMemo(() => new Map<object, 'settled' | 'pending'>(), []);
  const last = useRef(false), queued = useRef(false);
  const mark = useCallback<Mark>((key, state) => {
    if (marks.get(key) === state) return;
    if (state) marks.set(key, state); else marks.delete(key);
    if (queued.current) return;
    queued.current = true;
    // Coalesce child layout effects from the same commit, including effects replayed in strict mode.
    queueMicrotask(() => {
      queued.current = false;
      const states = [...marks.values()];
      const present = states.includes('settled') && !states.includes('pending');
      if (last.current !== present) { last.current = present; changed(present); }
    });
  }, [marks, changed]);
  return <CompactUsage.Provider value={enabled ? mark : undefined}>{children}</CompactUsage.Provider>;
}

const blocked = '[aria-busy=true],[role=alert],[hidden],[aria-hidden=true]';
const appearanceAttributes = ['style', 'class', 'hidden', 'aria-busy', 'aria-hidden', 'role'];

/** Layout can settle without a React commit. Limit each search to one frame's slice
 * and reuse the first qualifying text while its position and visibility still qualify. */
function observeCompactText(root: HTMLElement, report: (shown: boolean) => void) {
  const doc = root.ownerDocument;
  const view = doc.defaultView!;
  const range = doc.createRange();
  let witness: Node | undefined;
  let walker: TreeWalker | undefined;
  let timer: number | undefined;
  let rescan = false, stopped = false;
  const visible = (node: Node) => {
    const parent = node.parentElement;
    if (!node.textContent?.trim() || !parent || parent.closest(blocked)) return false;
    if (parent.checkVisibility && !parent.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false;
    range.selectNodeContents(node);
    return typeof range.getClientRects === 'function' && Array.from(range.getClientRects()).some(box =>
      box.width > 0 && box.height > 0 && box.right > 0 && box.bottom > 0 && box.left < view.innerWidth && box.top < view.innerHeight);
  };
  const measure = () => {
    timer = undefined;
    if (doc.hidden || !root.isConnected) { report(false); return; }
    if (witness && root.contains(witness) && visible(witness)) { report(true); return; }
    witness = undefined;
    walker ??= doc.createTreeWalker(root, 4 /* SHOW_TEXT */);
    const deadline = performance.now() + 2;
    do {
      const node = walker.nextNode();
      if (!node) {
        walker = undefined; report(false);
        if (rescan) { rescan = false; schedule(); }
        return;
      }
      if (visible(node)) { witness = node; walker = undefined; rescan = false; report(true); return; }
    } while (performance.now() < deadline);
    report(false);
    timer = view.setTimeout(measure, 16);
  };
  const schedule = () => {
    if (stopped) return;
    if (walker) rescan = true;
    // Canvas source iframes can be parked offscreen, where rAF is suspended.
    if (timer === undefined) timer = view.setTimeout(measure, 0);
  };
  const changes = new MutationObserver(schedule);
  changes.observe(root, { childList:true, subtree:true, characterData:true, attributes:true, attributeFilter:appearanceAttributes });
  for (let el = root.parentElement; el; el = el.parentElement) changes.observe(el, {attributes:true, attributeFilter:appearanceAttributes});
  const resize = typeof ResizeObserver === 'function' ? new ResizeObserver(schedule) : undefined;
  resize?.observe(root);
  const intersect = typeof IntersectionObserver === 'function' ? new IntersectionObserver(schedule) : undefined;
  intersect?.observe(root);
  // Fonts and images elsewhere in the note can shift this result without resizing it.
  const events = ['scroll', 'load', 'transitionend', 'animationend', 'animationiteration', 'visibilitychange'];
  for (const type of events) doc.addEventListener(type, schedule, true);
  view.addEventListener('resize', schedule);
  doc.fonts?.addEventListener?.('loadingdone', schedule);
  schedule();
  return () => {
    stopped = true;
    changes.disconnect(); resize?.disconnect(); intersect?.disconnect(); view.clearTimeout(timer);
    for (const type of events) doc.removeEventListener(type, schedule, true);
    view.removeEventListener('resize', schedule); doc.fonts?.removeEventListener?.('loadingdone', schedule);
    report(false);
  };
}

/** Observe a settled query's existing DOM element. Custom renderers and elements
 * with note-owned refs have unknown coverage. A stable ref survives an ordinary rerender. */
export function CompactQueryEvidence({ children, pending }: { children: ReactNode; pending: boolean }) {
  const mark = useContext(CompactUsage);
  const identity = useRef({});
  useLayoutEffect(() => {
    if (!mark || !pending) return;
    mark(identity, 'pending');
    return () => mark(identity);
  }, [mark, pending]);
  const bind = useCallback((root: HTMLElement | null) => {
    if (mark && !pending && root) return observeCompactText(root, shown => mark(identity, shown ? 'settled' : undefined));
  }, [mark, pending]);
  return mark && isValidElement<RefAttributes<HTMLElement>>(children) && typeof children.type === 'string' && !children.props.ref
    ? cloneElement(children, { ref: bind }) : children;
}
