import type { CanvasDesktopHost } from './host';
import { chatLayoutRect, glassShapes, parseColor } from './host';
import type { ChatWashFrame, ChatWashMaterial, Rgba } from './protocol';

type SavedProperty = { node: HTMLElement; name: string; value: string; priority: string };
type TintOwner = { id: string; tints: SavedProperty[]; materialStyles?: SavedProperty[]; haloClone?: HTMLElement };
const tintOwners = new WeakMap<HTMLElement, TintOwner>();

/** Hold the old tint in the live chat while the worker carries the wash. The
 * final tint is exchanged with its captured picture, keeping content live. */
export function presentCanvasComposerTint(host: CanvasDesktopHost, id: string, icon: HTMLElement, tint: HTMLElement, duration: number,
  from: { color: string; opacity: number }, onComplete: () => void) {
  const panel = tint.closest<HTMLElement>('.native-conversation-popover'), view = tint.ownerDocument.defaultView;
  if (!panel || !view || !duration || host.disposed) return;
  const geometry = () => {
    if (!panel.isConnected || !icon.isConnected || !tint.isConnected || panel.hidden || panel.inert || panel.getAttribute('aria-hidden') === 'true') return;
    const rect = glassShapes(panel)[0], mark = chatLayoutRect(icon);
    if (!rect || !mark.width) return;
    // The wave spreads over the whole material, as the native tint's does.
    const area = panel.querySelector<HTMLElement>('.native-conversation-composer-material');
    const wave = area && chatLayoutRect(area);
    const waveRect = wave?.width && wave.height ? { x: wave.x, y: wave.y, width: wave.width, height: wave.height } : rect;
    const center = { x: Math.max(waveRect.x, Math.min(waveRect.x + waveRect.width, mark.x + mark.width / 2)), y: Math.max(waveRect.y, Math.min(waveRect.y + waveRect.height, mark.y + mark.height / 2)) };
    return { rect, center, radius: rect.radius, waveRect };
  };
  let previous = geometry();
  if (!previous) return;
  const old = parseColor(from.color), before: Rgba = [old[0], old[1], old[2], old[3] * Math.max(0, Math.min(1, from.opacity))];
  const after = parseColor(view.getComputedStyle(tint).backgroundColor);
  // Each face carries its own copy of the tint; they change together.
  const tints = Array.from(panel.querySelectorAll<HTMLElement>('.native-conversation-composer-tint:not([data-tint-wave])'));
  if (!tints.includes(tint)) tints.unshift(tint);
  const existing = tintOwners.get(tint);
  const owner: TintOwner = existing ? { ...existing, id } : { id, tints: tints.flatMap(node => ['opacity', 'background-color'].map(name =>
    ({ node, name, value: node.style.getPropertyValue(name), priority: node.style.getPropertyPriority(name) }))) };
  tintOwners.set(tint, owner);
  const setTints = (name: string, value: string) => { for (const node of tints) node.style.setProperty(name, value, 'important'); };
  // A replacement may move to peek or switch glass modes. Restore the former
  // capture hole before resolving the new material and deciding its policy.
  for (const saved of owner.materialStyles ?? []) {
    if (saved.node.style.getPropertyPriority(saved.name) !== 'important') continue;
    if (saved.value) saved.node.style.setProperty(saved.name, saved.value, saved.priority); else saved.node.style.removeProperty(saved.name);
  }
  owner.haloClone?.remove(); owner.haloClone = undefined;
  owner.materialStyles = undefined;
  const dome = panel.querySelector<HTMLElement>('.native-conversation-dome');
  const peek = panel.querySelector<HTMLElement>('.native-conversation-peek-glass');
  const halo = panel.querySelector<HTMLElement>('.native-conversation-halo');
  const faces = Array.from(panel.querySelectorAll<HTMLElement>('.native-conversation-composer-face')), glass = faces[0];
  const plates = Array.from(panel.querySelectorAll<HTMLElement>('.native-conversation-composer-plate'));
  const domeStyle = dome && view.getComputedStyle(dome), peekStyle = peek && view.getComputedStyle(peek);
  const peekBox = peek && chatLayoutRect(peek);
  const compact = panel.dataset.presentation === 'preview' || panel.dataset.presentation === 'peek';
  const expanded = panel.dataset.presentation === 'expanded' && Number(domeStyle?.opacity || 0) >= .999;
  // The worker can reconstruct a flat reading plane, but gradients and filters
  // must stay in the captured material, even while a reveal starts at zero opacity.
  const plainDome = (style: CSSStyleDeclaration) => ![style.backgroundImage, style.getPropertyValue('backdrop-filter'),
    style.getPropertyValue('-webkit-backdrop-filter')].some(value => value && value !== 'none');
  const startsPlain = Boolean(domeStyle && plainDome(domeStyle));
  const canSeparate = dome && glass && startsPlain && (compact || expanded)
    && (!peek || Boolean(peekBox?.width && peekBox.height));
  const baseColor = domeStyle && parseColor(domeStyle.backgroundColor), glassColor = glass && parseColor(view.getComputedStyle(glass).backgroundColor);
  const peekColor = peekStyle && parseColor(peekStyle.backgroundColor);
  // During a drag/release, dome and peek may both be partially visible. Keep
  // their opacity in the same order as the DOM rather than assuming an endpoint.
  const readMaterial = (): ChatWashMaterial | undefined => {
    if (!canSeparate || !dome || !baseColor || !glassColor) return;
    const domeOpacity = Math.max(0, Math.min(1, Number(view.getComputedStyle(dome).opacity || 0)));
    const peekOpacity = peek ? Math.max(0, Math.min(1, Number(view.getComputedStyle(peek).opacity || 0))) : 0;
    return { base: [baseColor[0], baseColor[1], baseColor[2], baseColor[3] * domeOpacity], glass: glassColor, backdrop: domeOpacity < .999,
      peek: peekBox && peekColor ? { rect: { x: peekBox.x, y: peekBox.y, width: peekBox.width, height: peekBox.height }, color: peekColor, opacity: peekOpacity } : undefined };
  };
  let material = readMaterial();
  const styles: SavedProperty[] = owner.materialStyles ?? [];
  const maskedGeometry = new Map<HTMLElement, { x: number; y: number; width: number; height: number }>();
  const set = (node: HTMLElement, name: string, value: string) => {
    if (!styles.some(saved => saved.node === node && saved.name === name))
      styles.push({ node, name, value: node.style.getPropertyValue(name), priority: node.style.getPropertyPriority(name) });
    node.style.setProperty(name, value, 'important');
  };
  if (material && dome && glass) {
    owner.materialStyles = styles;
    if (halo) {
      const clone = halo.cloneNode(true) as HTMLElement;
      clone.setAttribute('aria-hidden', 'true');
      clone.style.setProperty('opacity', String(Number(view.getComputedStyle(halo).opacity) * (1 - material.glass[3])), 'important');
      halo.after(clone); owner.haloClone = clone;
    }
    const hole = () => {
      const { rect } = previous!;
      const mask = (node: HTMLElement, original = 'linear-gradient(#000,#000)') => {
        const box = chatLayoutRect(node), sx = box.width / (node.offsetWidth || box.width), sy = box.height / (node.offsetHeight || box.height);
        maskedGeometry.set(node, { x: box.x, y: box.y, width: box.width, height: box.height });
        set(node, 'mask-image', `${original},linear-gradient(#000,#000)`);
        set(node, 'mask-size', `100% 100%, ${rect.width / sx}px ${rect.height / sy}px`);
        set(node, 'mask-position', `0 0, ${(rect.x - box.x) / sx}px ${(rect.y - box.y) / sy}px`);
        set(node, 'mask-repeat', 'no-repeat');
        // `exclude` is XOR, which would turn a translucent radial mask into
        // its inverse inside the hole. Subtract removes that region instead.
        set(node, 'mask-composite', 'subtract');
      };
      mask(dome);
      if (material?.peek && peek) mask(peek, peekStyle!.maskImage);
      if (halo && owner.haloClone) {
        mask(halo);
        const box = chatLayoutRect(halo), sx = box.width / (halo.offsetWidth || box.width), sy = box.height / (halo.offsetHeight || box.height);
        const left = Math.max(0, (rect.x - box.x) / sx), top = Math.max(0, (rect.y - box.y) / sy);
        const right = Math.max(0, (box.right - rect.x - rect.width) / sx), bottom = Math.max(0, (box.bottom - rect.y - rect.height) / sy);
        owner.haloClone.style.setProperty('clip-path', `inset(${top}px ${right}px ${bottom}px ${left}px)`, 'important');
      }
    };
    hole();
    for (const face of faces) set(face, 'background-color', 'transparent');
    for (const plate of plates) { set(plate, 'backdrop-filter', 'none'); set(plate, '-webkit-backdrop-filter', 'none'); }
    setTints('opacity', '0');
  } else {
    setTints('background-color', from.color);
    setTints('opacity', String(Math.max(0, Math.min(1, from.opacity))));
  }
  let stopped = false, finishing = false, frame = 0, unstage: (() => void) | undefined, action: ChatWashFrame;
  let watchdog: ReturnType<typeof setTimeout> | undefined;
  const restore = () => {
    if (tintOwners.get(tint) !== owner) return;
    tintOwners.delete(tint);
    for (const saved of [...owner.tints, ...owner.materialStyles ?? []]) {
      if (saved.node.style.getPropertyPriority(saved.name) !== 'important') continue;
      if (saved.value) saved.node.style.setProperty(saved.name, saved.value, saved.priority); else saved.node.style.removeProperty(saved.name);
    }
    owner.haloClone?.remove(); owner.haloClone = undefined;
  };
  const refresh = () => {
    frame = 0;
    if (stopped || finishing) return;
    const next = geometry();
    if (!next) { finish(true); return; }
    // Changing the reading material in either direction invalidates this wash's
    // capture policy. Restore its live material before posting a fresh picture.
    if (dome && plainDome(view.getComputedStyle(dome)) !== startsPlain) { finish(true); return; }
    // Masks use local coordinates. A translated or resized backdrop can move
    // its hole even when the composer itself has not moved; hand back to the
    // live picture instead of drawing stale geometry during that motion.
    for (const [node, before] of maskedGeometry) {
      const box = chatLayoutRect(node);
      if (['x', 'y', 'width', 'height'].some(key => Math.abs(box[key as keyof typeof before] - before[key as keyof typeof before]) > .5)) { finish(true); return; }
    }
    if (JSON.stringify(next) !== JSON.stringify(previous)) {
      previous = next;
      // Resizing during the wash restores the live DOM rather than leaving a
      // stale hole or a misaligned borrowed halo on screen.
      if (material) { finish(true); return; }
      host.post({ kind: 'chat-wash-geometry', id, ...next });
    }
    const currentMaterial = readMaterial();
    if (material && currentMaterial && JSON.stringify(material) !== JSON.stringify(currentMaterial)) {
      material = currentMaterial;
      if (action?.kind === 'start') action.material = material;
      host.post({ kind: 'chat-wash-geometry', id, ...next, material });
    }
    if (material && halo && owner.haloClone) {
      const style = view.getComputedStyle(halo), clone = owner.haloClone;
      const opacity = String(Number(style.opacity) * (1 - material.glass[3]));
      if (clone.style.opacity !== opacity) clone.style.setProperty('opacity', opacity, 'important');
      if (clone.style.transform !== style.transform) clone.style.setProperty('transform', style.transform, 'important');
    }
    if ([dome, peek, halo].some(node => node?.getAnimations?.().some(animation => animation.playState === 'running'))) schedule();
  };
  const schedule = () => { if (!frame && !stopped && !finishing) frame = view.requestAnimationFrame(refresh); };
  view.addEventListener('resize', schedule);
  panel.addEventListener('pointermove', schedule);
  const observer = new view.MutationObserver(schedule);
  observer.observe(panel, { attributes: true, attributeFilter: ['style', 'hidden', 'inert', 'aria-hidden', 'data-sheet-height', 'data-presentation', 'data-dragging', 'data-mascot-expanded-blur'] });
  for (const node of [dome, peek, halo]) if (node) observer.observe(node, { attributes: true, attributeFilter: ['style', 'class'] });
  panel.addEventListener('worka-reveal-motion', schedule);
  const resize = new view.ResizeObserver(schedule);
  for (const face of faces) resize.observe(face);
  for (const node of maskedGeometry.keys()) resize.observe(node);
  const unlisten = host.onMessage(message => {
    if (message.kind === 'chat-wash-end' && message.id === id) finish();
    else if (message.kind === 'chat-wash-cleared' && message.id === id) cleanup();
    else if (message.kind === 'chat-wash-discarded' && message.id === id) queue(action, false);
    else if (message.kind === 'chat-wash-error' && message.id === id) fail();
  });
  const undispose = host.onDispose(() => { restore(); cleanup(); });
  function cleanup() {
    if (stopped) return;
    stopped = true; clearTimeout(watchdog); unstage?.(); unlisten(); undispose();
    view!.cancelAnimationFrame(frame); observer.disconnect(); resize.disconnect();
    view!.removeEventListener('resize', schedule); panel!.removeEventListener('pointermove', schedule);
    panel!.removeEventListener('worka-reveal-motion', schedule);
    onComplete();
  }
  function finish(immediate = false) {
    if (stopped || finishing) return;
    // A landed tag still presented by the worker returns to the live chat in this wash's capture.
    if (!immediate && host.deferWashFinish?.(() => finish())) return;
    finishing = true; clearTimeout(watchdog); unstage?.();
    restore();
    // Keep the worker's final colour until the replacement picture, with the
    // native tint restored, has been captured and posted in the same message.
    queue({ kind: 'finish', id, ...(immediate ? { immediate: true } : {}) });
    watchdog = setTimeout(fail, 2000);
  }
  function fail() { restore(); host.post({ kind: 'chat-wash-cancel', id }); cleanup(); }
  function queue(next: ChatWashFrame, replace = true) {
    if (stopped) return;
    unstage?.(); action = next;
    unstage = host.stageChatWash(next, () => {}, fail, { replace });
  }
  queue({ kind: 'start', id, ...previous, from: before, to: after, duration, material, ...(host.landingFlight ? { awaitFlight: host.landingFlight } : {}) });
  if (material && [dome, peek, halo].some(node => node?.getAnimations?.().some(animation => animation.playState === 'running'))) schedule();
  // A staged picture may be abandoned before its owner activates. Never leave
  // the native tint transparent if the worker can no longer acknowledge it.
  watchdog = setTimeout(finish, 2000);
  return finish;
}
