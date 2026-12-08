/** Pause only the SDK's decorative loading pulse while the presenter is
 * moving the note. Loading visibility and real document content stay live. */
export function pauseCanvasNoteLoading(shell: HTMLElement) {
  const view = shell.ownerDocument.defaultView!;
  const paused = new Set<Animation>();
  let frame: HTMLIFrameElement | null = null, doc: Document | null = null;
  const scan = () => {
    for (const animation of doc?.getAnimations() ?? []) {
      const target = (animation.effect as KeyframeEffect | null)?.target;
      if ((animation as CSSAnimation).animationName !== 'worka-widget-loading-breathe' || !doc?.defaultView || !(target instanceof doc.defaultView.Element)
        || !target.matches('.worka-widget-loading-lines') || animation.playState !== 'running') continue;
      animation.pause(); paused.add(animation);
    }
  };
  const bind = () => {
    const next = shell.querySelector<HTMLIFrameElement>('.note-frontend-live iframe'), nextDoc = next?.contentDocument ?? null;
    if (frame !== next || doc !== nextDoc) {
      frame?.removeEventListener('load', bind); doc?.removeEventListener('animationstart', scan, true);
      frame = next; doc = nextDoc;
      frame?.addEventListener('load', bind); doc?.addEventListener('animationstart', scan, true);
    }
    scan();
  };
  const observer = new view.MutationObserver(bind);
  observer.observe(shell, { childList: true, subtree: true });
  bind();
  return () => {
    observer.disconnect(); frame?.removeEventListener('load', bind); doc?.removeEventListener('animationstart', scan, true);
    for (const animation of paused) if (animation.playState === 'paused') animation.play();
    paused.clear();
  };
}
