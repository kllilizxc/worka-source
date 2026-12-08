import { UsageVisitContext } from '../../usage-visit';
import { IFRAME_BRIDGE_VERSION } from '@dsh-workbench/runtime/internal';
import { DetailPreviews } from './detail-previews';
import { clickCardRegion, createCardPictures } from './card-pictures';
import { PictureIdentityMotion } from './picture-identity-motion';
import { PictureDetailMotion } from './picture-detail-motion';
import { pauseCanvasNoteLoading } from './note-loading-motion';
import { useContext, useEffect, useMemo, useRef, type ReactNode } from 'react';
import type { CameraStore } from '../../camera-store';
import { useWorkbenchClient } from '../../connection-context';
import { noteSnapshotAddress, saveNoteSnapshot } from '../../note-snapshots';
import { useTheme } from '../../themes';
import { DesktopRendererContext, type DesktopRenderer, type DetailMotion, type DetailMotionOptions, type OverlaySurface } from '../context';
import { CanvasDesktopBoard, compactHotAreas } from './board';
import { CanvasIdentityMotion } from './chat-motion';
import { watchChatContent } from './chat-observer';
import { CanvasDesktopHost } from './host';
import { presentCanvasComposerTint } from './composer-wash';
import { CanvasHostContext } from './host-context';
import type { DetailPhase } from './protocol';
import { rectOf, type Rect } from './scene';
import { createCanvasNoteResidency, type CanvasNoteResidency } from './note-residency';
import '../../styles/desktop-canvas.css';


/** A note returning to its card re-reads its data and repaints a few times (a
 * stale notice, a reflow, its surface kind): the card keeps its picture from
 * before it opened until the view has been still this long, at most RETURN_HOLD_MS. */
const RETURN_QUIET_MS = 250, RETURN_HOLD_MS = 1500;
const returning = new WeakSet<HTMLElement>();

/** Holds `shell`'s card picture until its view goes quiet; `done` then captures it. Returns a cancel. */
function holdReturn(shell: HTMLElement, done: () => void) {
  returning.add(shell);
  const start = performance.now();
  let quiet = start, timer: ReturnType<typeof setTimeout>;
  const watch = new MutationObserver(() => { quiet = performance.now(); });
  const options = { subtree: true, childList: true, attributes: true, characterData: true };
  watch.observe(shell, options);
  const body = shell.querySelector<HTMLIFrameElement>('.note-frontend-live iframe')?.contentDocument?.body;
  if (body) watch.observe(body, options);
  const stop = () => { clearTimeout(timer); watch.disconnect(); returning.delete(shell); };
  const check = () => {
    const now = performance.now();
    if (now - quiet < RETURN_QUIET_MS && now - start < RETURN_HOLD_MS) { timer = setTimeout(check, RETURN_QUIET_MS - (now - quiet)); return; }
    stop(); done();
  };
  timer = setTimeout(check, RETURN_QUIET_MS);
  return stop;
}

/** Notes whose bundle never reports committed content count as ready this long after painting. */
const CONTENT_FALLBACK_MS = 800;
const painted = new WeakMap<HTMLElement, number>();
const liveCards = new WeakMap<HTMLElement, string>();
export function rememberLiveCard(shell: HTMLElement, theme = shell.ownerDocument.documentElement.dataset.workaTheme ?? '') { liveCards.set(shell, theme); }
const decodedSnapshots = new WeakMap<HTMLImageElement, string>();

export async function decodeSnapshotPicture(image: HTMLImageElement) {
  const source = image.src;
  await image.decode();
  if (image.src === source) decodedSnapshots.set(image, source);
}

/** A resident frontend's picture is its card while compact, after the frame
 * has painted in that mode, and its content while expanded, once the content
 * itself (not its loading placeholder) has committed. Until then the flying
 * card stays in view instead of a blank panel. */
export function frontendRole(shell: HTMLElement) {
  const ready = shell.dataset.presentationReady;
  if (shell.dataset.mode !== 'expanded') {
    if (returning.has(shell)) return undefined;
    // Offscreen HTML pictures may be culled to transparent, including live
    // iframes. Keep their last visible texture while the note is away.
    const box = (shell.querySelector('.note-frontend-compact > .note-card') ?? shell).getBoundingClientRect(), view = shell.ownerDocument.defaultView!;
    if (box.right <= 0 || box.bottom <= 0 || box.left >= view.innerWidth || box.top >= view.innerHeight) return undefined;
    const snapshot = shell.querySelector<HTMLImageElement>('.runtime-note-snapshot > img');
    if (snapshot) {
      // A warm shell already has its exact last picture in the worker. Keep
      // that texture through parking/reload; only cold shells need the PNG.
      if (liveCards.get(shell) === (shell.ownerDocument.documentElement.dataset.workaTheme ?? '')) return undefined;
      if (decodedSnapshots.get(snapshot) !== snapshot.src) return undefined;
      return 'card' as const;
    }
    const frame = shell.querySelector<HTMLIFrameElement>('.note-frontend-live iframe');
    return !frame || ready === 'compact' ? 'card' as const : undefined;
  }
  if (ready !== 'expanded') { painted.delete(shell); return undefined; }
  if (shell.dataset.contentReady === 'expanded') return 'expanded' as const;
  const since = painted.get(shell) ?? (painted.set(shell, performance.now()), performance.now());
  return performance.now() - since >= CONTENT_FALLBACK_MS ? 'expanded' as const : undefined;
}

/** A compact view that draws its own silhouette, live or from its snapshot. */
const BARE_COMPACT = '.runtime-note-frame[data-compact-surface="transparent"], .runtime-note-snapshot > img[data-bare]';

/** The compact view's iframe while it shows the note's own content, at rest. */
function liveCompactFrame(shell: HTMLElement) {
  if (shell.dataset.mode !== 'compact' || shell.dataset.presentationReady !== 'compact' || shell.matches(':hover')) return;
  const frame = shell.querySelector<HTMLIFrameElement>('.note-frontend-live iframe');
  return frame && frame.style.visibility !== 'hidden' ? frame : undefined;
}

/** Where the live view sits in its card, in the card's own pixels. */
function liveCompactContent(shell: HTMLElement): Rect | undefined {
  const frame = liveCompactFrame(shell);
  if (!frame?.offsetWidth || !frame.offsetHeight) return;
  const box = shell.getBoundingClientRect(), inner = frame.getBoundingClientRect(), scale = box.width / (shell.offsetWidth || 1) || 1;
  return { x: (inner.x - box.x) / scale, y: (inner.y - box.y) / scale, width: frame.offsetWidth, height: frame.offsetHeight };
}

/** Same-origin canvas views report local input without changing their bridge. */
function watchNoteActivity(noteId: string, shell: HTMLElement, residency: CanvasNoteResidency) {
  let frame: HTMLIFrameElement | null = null, inner: Document | null = null, composing = false;
  const activate = () => residency.activate(noteId);
  const input = () => residency.activate(noteId, true);
  const focus = () => { activate(); queueMicrotask(() => residency.reconcile()); };
  const down = () => { activate(); residency.interacting(true); };
  const up = () => residency.interacting(false);
  const compositionStart = () => { composing = true; input(); };
  const compositionEnd = () => { composing = false; input(); };
  const events: Array<[string, EventListener]> = [['input', input], ['keydown', input], ['focusin', focus], ['focusout', focus],
    ['pointerdown', down], ['pointerup', up], ['pointercancel', up], ['compositionstart', compositionStart], ['compositionend', compositionEnd], ['wheel', activate]];
  const bind = () => {
    const next = shell.querySelector<HTMLIFrameElement>('.note-frontend-live iframe'), doc = next?.contentDocument ?? null;
    if (frame === next && inner === doc) return;
    frame?.removeEventListener('load', bind);
    for (const [name, listener] of events) inner?.removeEventListener(name, listener, true);
    frame = next; inner = doc; composing = false;
    frame?.addEventListener('load', bind);
    for (const [name, listener] of events) inner?.addEventListener(name, listener, true);
  };
  const release = residency.guard(noteId, () => composing || shell.inert || shell.contains(shell.ownerDocument.activeElement) || Boolean(inner?.querySelector('dialog[open]')));
  const observer = new MutationObserver(bind); observer.observe(shell, { childList: true, subtree: true });
  shell.addEventListener('focusin', focus, true); shell.addEventListener('focusout', focus, true); shell.addEventListener('pointerdown', down, true);
  bind();
  return () => {
    release(); observer.disconnect(); frame?.removeEventListener('load', bind);
    for (const [name, listener] of events) inner?.removeEventListener(name, listener, true);
    shell.removeEventListener('focusin', focus, true); shell.removeEventListener('focusout', focus, true); shell.removeEventListener('pointerdown', down, true);
    residency.remove(noteId);
  };
}

/** The expanded note's pose belongs to the presenter. The real dialog is laid
 * out at its final size from the first frame and is inert while it moves. */
class CanvasDetailMotion implements DetailMotion {
  readonly pullDistance = 0;
  private wantOpen = false;
  private afterClose?: () => void;
  private readonly release: () => void;
  private readonly resize: ResizeObserver;
  private stopLoadingMotion?: () => void;
  /** The note's icon and name, drawn on the panel while its content loads. */
  private identity?: { element: HTMLElement; release: () => void; paper: HTMLElement; releasePaper: () => void };

  constructor(private readonly host: CanvasDesktopHost, private readonly renderer: CanvasRenderer, private readonly noteId: string,
    private readonly layer: HTMLElement, options: DetailMotionOptions) {
    this.resize = new ResizeObserver(() => this.measure());
    this.release = host.onMessage(message => {
      if (message.kind === 'dismiss' && message.noteId === noteId) options.dismiss();
      if (message.kind !== 'detail-phase' || message.noteId !== noteId) return;
      renderer.setPhase(noteId, message.phase);
      if (message.phase !== 'moving') { this.stopLoadingMotion?.(); this.stopLoadingMotion = undefined; }
      if (message.phase === 'closed') this.dropIdentity();
      if (message.phase === 'closed' && !this.wantOpen) { const done = this.afterClose; this.afterClose = undefined; done?.(); }
    });
  }

  private measure() {
    const dialog = this.layer.querySelector('dialog');
    if (!dialog?.open || !this.wantOpen) return;
    this.showIdentity();
    const slot = dialog.querySelector<HTMLElement>('.note-content-slot:not([hidden])')?.getBoundingClientRect();
    const content = Boolean(slot?.width && slot.height);
    this.host.post({ kind: 'detail-layout', noteId: this.noteId, target: rectOf(content ? slot! : dialog.getBoundingClientRect()), content });
  }

  /** A copy of the dialog's title, as the DOM motion carries it, in the canvas to be drawn. */
  private showIdentity() {
    const title = this.layer.querySelector<HTMLElement>('.widget-modal-title'), dialog = this.layer.querySelector<HTMLElement>('dialog');
    if (this.identity || !title) return;
    const element = title.cloneNode(true) as HTMLElement;
    element.className = 'note-expand-identity desktop-identity-surface';
    element.removeAttribute('id'); element.inert = true; element.setAttribute('aria-hidden', 'true');
    for (const name of ['--note-accent', '--note-accent-pale']) element.style.setProperty(name, dialog?.style.getPropertyValue(name) ?? '');
    this.host.canvas.appendChild(element);
    const release = this.host.register(element, { id: this.noteId, role: () => 'identity', rect: () => ({ x: 0, y: 0, width: element.offsetWidth, height: element.offsetHeight }) });
    const paper = element.cloneNode(true) as HTMLElement;
    paper.dataset.ink = 'paper'; this.host.canvas.appendChild(paper);
    const releasePaper = this.host.register(paper, { id: this.noteId, role: () => 'identity-paper', rect: () => ({ x: 0, y: 0, width: paper.offsetWidth, height: paper.offsetHeight }) });
    this.identity = { element, release, paper, releasePaper };
  }

  private dropIdentity() {
    if (!this.identity) return;
    this.identity.release(); this.identity.element.remove(); this.identity.releasePaper(); this.identity.paper.remove(); this.identity = undefined;
  }

  go(open: boolean, afterClose?: () => void, prepared?: () => void) {
    const view = this.layer.ownerDocument.defaultView!;
    const startedAt = view.performance.timeOrigin + Number(this.layer.ownerDocument.timeline?.currentTime ?? view.performance.now());
    this.wantOpen = open; this.afterClose = open ? undefined : afterClose;
    if (open) this.showIdentity();
    this.stopLoadingMotion?.(); this.stopLoadingMotion = undefined;
    const shell = this.renderer.shell(this.noteId);
    if (shell) this.stopLoadingMotion = pauseCanvasNoteLoading(shell);
    this.renderer.setPhase(this.noteId, 'moving');
    this.host.post({ kind: 'detail', noteId: this.noteId, open, startedAt });
    if (!open) return;
    // Content prepares at its final layout while the card is already flying.
    prepared?.();
    const dialog = this.layer.querySelector('dialog'), slot = dialog?.querySelector('.note-content-slot');
    if (dialog) this.resize.observe(dialog);
    if (slot) this.resize.observe(slot);
    this.measure();
  }

  beginPull() { return false; }
  movePull() {}
  cancelPull(_velocity?: number, settled?: () => void) { settled?.(); }
  resetPull() {}
  dispose() {
    this.stopLoadingMotion?.(); this.stopLoadingMotion = undefined;
    this.release(); this.resize.disconnect(); this.dropIdentity();
    if (this.wantOpen) this.host.post({ kind: 'detail', noteId: this.noteId, open: false });
  }
}

type CanvasRenderer = DesktopRenderer & { setPhase(noteId: string, phase: DetailPhase): void; shell(noteId: string): HTMLElement | undefined };

function createCanvasRenderer(host: CanvasDesktopHost): CanvasRenderer {
  const shells = new Map<string, HTMLElement>();
  const residency = createCanvasNoteResidency();
  const overlays = new Map<string, { element: HTMLElement; count: number; release: () => void; removal?: ReturnType<typeof setTimeout> }>();
  let washSequence = 0;
  const renderer: CanvasRenderer = {
    kind: 'canvas',
    Board: CanvasDesktopBoard,
    frontendLayer: host.canvas,
    compactResidency: residency,
    registerFrontend(noteId, shell) {
      shells.set(noteId, shell);
      const releaseActivity = watchNoteActivity(noteId, shell, residency);
      // The image may decode after the DOM paint that parked its iframe. Keep
      // the worker's live picture until then, and capture the decoded replacement.
      const decoding = new WeakMap<HTMLImageElement, string>();
      const preparePicture = (picture: HTMLImageElement) => {
        const source = picture.src;
        if (decoding.get(picture) === source) return;
        decoding.set(picture, source);
        void decodeSnapshotPicture(picture).then(() => host.invalidate(shell), () => { if (decoding.get(picture) === source) decoding.delete(picture); });
      };
      const pictureLoaded = (event: Event) => { if (event.target instanceof Element && event.target.matches('.runtime-note-snapshot > img')) preparePicture(event.target as HTMLImageElement); };
      shell.addEventListener('load', pictureLoaded, true);
      const picture = shell.querySelector<HTMLImageElement>('.runtime-note-snapshot > img');
      if (picture) preparePicture(picture);
      let fallback: ReturnType<typeof setTimeout> | undefined;
      let mode = shell.dataset.mode, settle: (() => void) | undefined;
      const observer = new MutationObserver(() => {
        residency.reconcile();
        if (shell.dataset.mode !== mode) {
          settle?.(); settle = undefined;
          if (mode === 'expanded') settle = holdReturn(shell, () => { settle = undefined; host.invalidate(shell); });
          mode = shell.dataset.mode;
        }
        host.invalidate(shell);
        clearTimeout(fallback);
        // An older bundle may never report its content; capture it after the fallback anyway.
        if (shell.dataset.mode === 'expanded' && shell.dataset.presentationReady === 'expanded' && shell.dataset.contentReady !== 'expanded')
          fallback = setTimeout(() => host.invalidate(shell), CONTENT_FALLBACK_MS + 20);
      });
      observer.observe(shell, { attributes: true, attributeFilter: ['data-mode', 'data-presentation-ready', 'data-content-ready', 'hidden', 'inert', 'style'] });
      const release = host.register(shell, { id: noteId, role: () => frontendRole(shell), content: () => liveCompactContent(shell), hovered: () => shell.matches(':hover'),
        rect: () => {
          if (shell.dataset.mode === 'expanded') return rectOf(shell.getBoundingClientRect());
          // The compact picture has a margin around the card for what reaches past it.
          const margin = parseFloat(getComputedStyle(shell).paddingLeft) || 0;
          return { x: -margin, y: -margin, width: shell.offsetWidth, height: shell.offsetHeight };
        } });
      return () => { shell.removeEventListener('load', pictureLoaded, true); releaseActivity(); observer.disconnect(); clearTimeout(fallback); settle?.(); release(); if (shells.get(noteId) === shell) shells.delete(noteId); };
    },
    overlaySurface(id, role): OverlaySurface {
      const key = `${role}:${id}`;
      let entry = overlays.get(key);
      if (!entry) {
        const element = host.canvas.ownerDocument.createElement('div');
        element.className = `desktop-overlay-surface desktop-${role}-surface`;
        element.dataset.id = id;
        host.canvas.appendChild(element);
        const view = host.canvas.ownerDocument.defaultView!;
        const release = host.register(element, { id, role: () => role, captureGroup: role === 'chat' ? 'conversation' : undefined, flightPrevious: role === 'chat', rect: () => ({ x: 0, y: 0, width: view.innerWidth, height: view.innerHeight }) });
        const unwatch = role === 'chat' ? watchChatContent(element, contentChanged => host.invalidateChatContent(element, contentChanged)) : undefined;
        overlays.set(key, entry = { element, count: 0, release: () => { unwatch?.(); release(); } });
      }
      const current = entry;
      return { element: current.element, retain() {
        clearTimeout(current.removal); current.count++;
        return () => {
          if (--current.count > 0) return;
          // A remount in the same task keeps the element and its dialog state.
          current.removal = setTimeout(() => {
            if (current.count > 0) return;
            current.release(); current.element.remove(); overlays.delete(key);
            host.post({ kind: 'surface-clear', id, role });
          });
        };
      } };
    },
    createDetailMotion(noteId, layer, options) { return new CanvasDetailMotion(host, renderer, noteId, layer, options); },
    beginConversationExit(owner, onExited) { return host.beginConversationExit(owner, onExited); },
    restoreConversationExit(owner) { host.restoreConversationExit(owner); },
    discardConversationExit(owner) { host.discardConversationExit(owner); },
    presentComposerTint(icon, tint, duration, from, onComplete) {
      return presentCanvasComposerTint(host, `chat-wash-${++washSequence}`, icon, tint, duration, from, onComplete);
    },
    createIdentityMotion() { return new CanvasIdentityMotion(host); },
    shell(noteId) { return shells.get(noteId); },
    /** The dialog takes input only while open; the note's own frontend only
     * stops while it flies, so a closed card is a card again. */
    setPhase(noteId, phase) {
      overlays.get(`detail:${noteId}`)?.element.toggleAttribute('inert', phase !== 'open');
      shells.get(noteId)?.toggleAttribute('inert', phase === 'moving');
    },
  };
  return renderer;
}

/** P1 keeps native conversation and chrome mounted in their normal DOM layers. */
function createPictureRenderer(host: CanvasDesktopHost, camera: CameraStore): DesktopRenderer & { shell(id: string): HTMLElement | undefined } {
  const shells = new Map<string, HTMLElement>();
  const residency = createCanvasNoteResidency();
  const previews = new DetailPreviews();
  let pendingFrame: HTMLIFrameElement | undefined;
  const cancelFrameClick = (frame: HTMLIFrameElement | undefined) => {
    if (!frame?.contentWindow) return;
    const token = new URL(frame.src).searchParams.get('frontendGeneration');
    if (token) frame.contentWindow.postMessage({ bridge: 'dsh-workbench-parent', version: IFRAME_BRIDGE_VERSION,
      token, kind: 'card-click-cancel' }, '*');
  };
  const cancelDeferredClick = () => {
    host.post({ kind: 'card-click-cancel' });
    cancelFrameClick(pendingFrame);
    pendingFrame = undefined;
  };
  const pictures = createCardPictures(host, camera, cancelDeferredClick);
  window.addEventListener('pointerdown', cancelDeferredClick, true);
  window.addEventListener('wheel', cancelDeferredClick, true);
  window.addEventListener('keydown', cancelDeferredClick, true);
  window.addEventListener('blur', cancelDeferredClick);
  let generation = 0;
  let backdrop: HTMLCanvasElement | undefined;
  let peekBackdrop: HTMLCanvasElement | undefined;
  let sheetBackdrop: HTMLCanvasElement | undefined;
  let detailGeneration = 0;
  let detailBackdrop: HTMLCanvasElement | undefined;
  let detailReady = false;
  const releaseBackdrop = () => {
    backdrop?.parentElement?.removeAttribute('data-ready');
    peekBackdrop?.parentElement?.removeAttribute('data-ready');
    sheetBackdrop?.parentElement?.removeAttribute('data-ready');
    backdrop?.remove();
    peekBackdrop?.remove();
    sheetBackdrop?.remove();
    backdrop = undefined;
    peekBackdrop = undefined;
    sheetBackdrop = undefined;
  };
  const releaseDetailBackdrop = () => {
    detailBackdrop?.parentElement?.removeAttribute('data-ready');
    detailBackdrop?.remove();
    detailBackdrop = undefined;
    detailReady = false;
  };
  if (!host.disposed) {
    const canvas = host.canvas.ownerDocument.createElement('canvas');
    if (canvas.transferControlToOffscreen) {
      canvas.className = 'note-detail-backdrop-canvas';
      canvas.setAttribute('aria-hidden', 'true');
      const owner = ++detailGeneration;
      try {
        const surface = canvas.transferControlToOffscreen();
        host.post({ kind: 'detail-backdrop', generation: owner, canvas: surface }, [surface]);
        detailBackdrop = canvas;
      } catch {}
    }
  }
  let hoveredNote: string | null = null;
  const publishHover = (noteId: string | null, hovered: boolean) => {
    const shell = noteId ? shells.get(noteId) : undefined;
    if (shell?.dataset.mode !== 'compact') return;
    const frame = shell.querySelector<HTMLIFrameElement>('.note-frontend-live iframe');
    if (!frame?.contentWindow) return;
    const token = new URL(frame.src).searchParams.get('frontendGeneration');
    if (token) frame.contentWindow.postMessage({ bridge: 'dsh-workbench-parent', version: IFRAME_BRIDGE_VERSION,
      token, kind: 'card-hover', hovered }, '*');
  };
  const unlisten = host.onMessage(message => {
    if (message.kind === 'card-hover') {
      publishHover(hoveredNote, false);
      hoveredNote = message.noteId;
      publishHover(hoveredNote, true);
      return;
    }
    if (message.kind === 'composer-backdrop' && message.generation === generation) {
      backdrop?.parentElement?.toggleAttribute('data-ready', message.ready);
      peekBackdrop?.parentElement?.toggleAttribute('data-ready', message.ready);
      return;
    }
    if (message.kind === 'sheet-backdrop' && message.generation === generation) {
      sheetBackdrop?.parentElement?.toggleAttribute('data-ready', message.ready);
      return;
    }
    if (message.kind === 'detail-backdrop' && message.generation === detailGeneration) {
      detailReady = message.ready;
      detailBackdrop?.parentElement?.toggleAttribute('data-ready', message.ready);
      return;
    }
    if (message.kind !== 'card-click') return;
    const frame = shells.get(message.noteId)?.querySelector<HTMLIFrameElement>('.note-frontend-live iframe');
    if (frame) {
      if (pendingFrame !== frame) cancelFrameClick(pendingFrame);
      pendingFrame = frame;
      clickCardRegion(frame, { ...message, whenReady: true });
    }
  });
  host.onDispose(() => {
    cancelDeferredClick();
    window.removeEventListener('pointerdown', cancelDeferredClick, true);
    window.removeEventListener('wheel', cancelDeferredClick, true);
    window.removeEventListener('keydown', cancelDeferredClick, true);
    window.removeEventListener('blur', cancelDeferredClick);
    unlisten();
    releaseBackdrop();
    host.post({ kind: 'sheet-backdrop', generation });
    if (detailBackdrop) {
      releaseDetailBackdrop();
      host.post({ kind: 'detail-backdrop', generation: detailGeneration });
    }
    previews.dispose();
  });
  return {
    kind: 'canvas', Board: CanvasDesktopBoard, frontendLayer: host.frontendLayer, pictureIdentity: true,
    bindComposerBackdrop(aperture, peekAperture, sheetAperture) {
      const canvas = aperture.ownerDocument.createElement('canvas');
      if (!canvas.transferControlToOffscreen || host.disposed) return;
      const peekCanvas = peekAperture ? peekAperture.ownerDocument.createElement('canvas') : undefined;
      const sheetCanvas = sheetAperture ? sheetAperture.ownerDocument.createElement('canvas') : undefined;
      releaseBackdrop();
      const owner = ++generation;
      try {
        const surface = canvas.transferControlToOffscreen();
        const peekSurface = peekCanvas?.transferControlToOffscreen();
        const transfers: Transferable[] = peekSurface ? [surface, peekSurface] : [surface];
        host.post({ kind: 'composer-backdrop', generation: owner, canvas: surface, peekCanvas: peekSurface }, transfers);
        if (sheetCanvas) {
          const sheetSurface = sheetCanvas.transferControlToOffscreen();
          host.post({ kind: 'sheet-backdrop', generation: owner, canvas: sheetSurface }, [sheetSurface]);
        }
      } catch { return; }
      backdrop = canvas;
      aperture.append(canvas);
      if (peekAperture && peekCanvas) {
        peekBackdrop = peekCanvas;
        peekAperture.append(peekCanvas);
      }
      if (sheetAperture && sheetCanvas) {
        sheetBackdrop = sheetCanvas;
        sheetAperture.append(sheetCanvas);
      }
      return () => {
        if (backdrop !== canvas) return;
        releaseBackdrop();
        host.post({ kind: 'composer-backdrop', generation: owner });
        if (sheetCanvas) host.post({ kind: 'sheet-backdrop', generation: owner });
      };
    },
    createIdentityMotion() { return new PictureIdentityMotion(); }, cardPictures: pictures, detailPreviews: previews, compactResidency: residency,
    shell(id) { return shells.get(id); },
    registerFrontend(id, shell) {
      shells.set(id, shell);
      const release = residency.guard(id, () => shell.dataset.mode === 'expanded' || shell.contains(shell.ownerDocument.activeElement));
      return () => { release(); residency.remove(id); shells.delete(id); };
    },
    createDetailMotion(id, layer, options) {
      return new PictureDetailMotion(id, layer, () => shells.get(id), options, target => previews.forTarget(id, target),
        open => {
          if (open && hoveredNote) {
            publishHover(hoveredNote, false);
            hoveredNote = null;
          }
          if (open && detailBackdrop) {
            const target = layer.previousElementSibling;
            if (target instanceof HTMLElement && target.classList.contains('note-detail-backdrop')) {
              if (detailBackdrop.parentElement !== target) {
                detailBackdrop.parentElement?.removeAttribute('data-ready');
                target.prepend(detailBackdrop);
              }
              target.toggleAttribute('data-ready', detailReady);
            }
          }
          pictures.detail(layer, open);
        });
    },
  };
}

export function CanvasDesktopProvider({ cameraStore, children, presenter: host }: { cameraStore: CameraStore; children: ReactNode; presenter: CanvasDesktopHost }) {
  const renderer = useMemo(() => host.bitmapMode ? createPictureRenderer(host, cameraStore) : createCanvasRenderer(host), [host, cameraStore]);
  const visit = useContext(UsageVisitContext);
  useEffect(() => {
    if (!visit || !host.bitmapMode) return;
    let previous = host.presentedContent;
    for (const id of previous) visit.presented(id, true);
    const stop = host.onMessage(message => {
      if (message.kind !== 'content-in-viewport') return;
      for (const id of previous) if (!message.noteIds.includes(id)) visit.presented(id, false);
      for (const id of message.noteIds) visit.presented(id, true);
      previous = message.noteIds;
    });
    return () => { stop(); for (const id of previous) visit.presented(id, false); };
  }, [host, visit]);
  const disposal = useRef<ReturnType<typeof setTimeout>>(undefined);
  // Each card's live view is kept as its snapshot, under the theme it was drawn in.
  const client = useWorkbenchClient(), theme = useTheme().theme?.id;
  const scope = useRef({ client, theme, themeAt: 0 });
  if (scope.current.theme !== theme) scope.current = { client, theme, themeAt: Date.now() };
  scope.current.client = client;
  useEffect(() => host.onMessage(message => {
    if (host.bitmapMode || message.kind !== 'card-snapshot') return;
    const { client, theme, themeAt } = scope.current, address = noteSnapshotAddress(client, message.noteId, theme);
    const frame = renderer.shell(message.noteId) && liveCompactFrame(renderer.shell(message.noteId)!);
    if (!address || !frame || message.capturedAt < themeAt) return;
    rememberLiveCard(renderer.shell(message.noteId)!, theme);
    void saveNoteSnapshot(address, { image: message.image, width: message.width, height: message.height, hot: compactHotAreas(frame),
      bare: Boolean(renderer.shell(message.noteId)!.querySelector(BARE_COMPACT)) }, message.capturedAt);
  }), [host, renderer]);
  useEffect(() => {
    const residency = renderer.compactResidency!;
    const down = () => residency.interacting(true), up = () => residency.interacting(false);
    const visibility = () => residency.pause(document.visibilityState === 'hidden');
    host.inputLayer.addEventListener('pointerdown', down, true);
    window.addEventListener('pointerup', up, true); window.addEventListener('pointercancel', up, true); window.addEventListener('blur', up);
    document.addEventListener('visibilitychange', visibility); visibility();
    return () => { host.inputLayer.removeEventListener('pointerdown', down, true); window.removeEventListener('pointerup', up, true); window.removeEventListener('pointercancel', up, true); window.removeEventListener('blur', up); document.removeEventListener('visibilitychange', visibility); };
  }, [host, renderer]);
  useEffect(() => {
    clearTimeout(disposal.current);
    return () => { disposal.current = setTimeout(() => { renderer.compactResidency?.dispose(); host.dispose(); }); };
  }, [host]);
  return <CanvasHostContext.Provider value={host}><DesktopRendererContext.Provider value={renderer}>{children}</DesktopRendererContext.Provider></CanvasHostContext.Provider>;
}
