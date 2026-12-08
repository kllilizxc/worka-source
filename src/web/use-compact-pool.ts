import { CANVAS_LAYOUT_CHANGE_EVENT } from './canvas-geometry';
import { createCompactViewportQueue } from './compact-viewport-queue';
import { useCallback, useEffect, useRef, useState } from "react";
import { PAGE_RESUME_EVENT } from "./page-resume";
import { getCompactAwakePolicy, nextCompactExpiry, type CompactEvent } from "./surface-pool";
import { createCompactAdmissionStore } from "./compact-admission-store";

function readCompactPolicy() {
  return getCompactAwakePolicy(
    typeof window === 'undefined' ? 1280 : window.innerWidth,
    typeof window !== 'undefined' && (window.matchMedia?.('(pointer: coarse)').matches ?? false),
  );
}

/** Shared admission and one idle-expiry timer, without rendering App on visibility changes. */
export function useCompactPool(heldCompact: ReadonlySet<string>) {
  const [compactPolicy, setCompactPolicy] = useState(readCompactPolicy);
  const [store] = useState(() => createCompactAdmissionStore(compactPolicy));
  const heldCompactRef = useRef(heldCompact);
  heldCompactRef.current = heldCompact;
  const [viewport] = useState(() => createCompactViewportQueue(event => store.report(event, heldCompactRef.current, Date.now())));
  const reportCompact = useCallback((event: CompactEvent) => viewport.report(event), [viewport]);
  useEffect(() => {
    const moving = () => viewport.moving();
    window.addEventListener(CANVAS_LAYOUT_CHANGE_EVENT, moving, true);
    return () => { window.removeEventListener(CANVAS_LAYOUT_CHANGE_EVENT, moving, true); viewport.close(); };
  }, [viewport]);
  useEffect(() => {
    const pointer = window.matchMedia?.('(pointer: coarse)');
    const refresh = () => {
      const next = getCompactAwakePolicy(window.innerWidth, pointer?.matches ?? false);
      store.setBudget(next, heldCompactRef.current, Date.now());
      setCompactPolicy(previous => previous.maxAwake === next.maxAwake && previous.nearMarginPx === next.nearMarginPx && previous.idleMs === next.idleMs ? previous : next);
    };
    window.addEventListener('resize', refresh);
    pointer?.addEventListener('change', refresh);
    refresh();
    return () => {
      window.removeEventListener('resize', refresh);
      pointer?.removeEventListener('change', refresh);
    };
  }, [store]);
  useEffect(() => { reportCompact({ type: "reconcile" }); }, [heldCompact, reportCompact]);
  useEffect(() => {
    let timer: number | undefined;
    const schedule = () => {
      window.clearTimeout(timer);
      const deadline = nextCompactExpiry(store.getPool(), heldCompactRef.current, store.getBudget().idleMs);
      if (deadline !== undefined) {
        timer = window.setTimeout(() => reportCompact({ type: "reconcile" }), Math.max(0, deadline - Date.now()));
      }
    };
    const unsubscribe = store.subscribePool(schedule);
    schedule();
    return () => { unsubscribe(); window.clearTimeout(timer); };
  }, [store, heldCompact, reportCompact]);
  useEffect(() => {
    // Idle time only runs while the page is visible: leaving the app for a while
    // must not make every note you scrolled past reload on return.
    let hiddenAt: number | undefined = document.visibilityState === 'hidden' ? Date.now() : undefined;
    const visibility = () => { if (document.visibilityState === 'hidden') hiddenAt ??= Date.now(); };
    const resume = () => {
      const away = hiddenAt === undefined ? 0 : Date.now() - hiddenAt;
      hiddenAt = undefined;
      if (away > 0) store.credit(away, heldCompactRef.current, Date.now());
      else reportCompact({ type: "reconcile" });
    };
    document.addEventListener('visibilitychange', visibility);
    window.addEventListener(PAGE_RESUME_EVENT, resume);
    return () => { document.removeEventListener('visibilitychange', visibility); window.removeEventListener(PAGE_RESUME_EVENT, resume); };
  }, [reportCompact, store]);
  return { compactAwakeAllowed: store.allowed, subscribeCompact: store.subscribe, reportCompact, compactPolicy };
}
