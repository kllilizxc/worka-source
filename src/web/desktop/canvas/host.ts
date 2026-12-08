import { NOTE_PALETTES } from '@dsh-workbench/runtime/internal';
import { PRESENTER_ASSET, type ChatWashFrame, type ConnectionTone, type ElementImage, type FromPresenter, type GlassShape, type LineStyle, type Placement, type PointerTarget, type PresenterTheme, type Rgba, type ShadowLayer, type SurfaceRole, type ToPresenter, type Viewport } from './protocol';
import type { Camera, Rect } from './scene';
import { wheelCamera } from '../../canvas-camera';
import { bubbleDisplayMode } from '../../bubble-placement';
import { CHAT_HANDOFF_TIMEOUT } from './chat-timing';
import { parseColor } from './color';
import type { NoteStartupEvent } from './card-pictures';
import { ChatInputMotion } from './chat-input-motion';
import { ChatAvatarCache } from './chat-avatar-cache';
import { recordWorkerPerfJank } from '../../perf-jank';
export { parseColor } from './color';

/** Capture ignores the chat root's own transform; metadata must be in that
 * same untransformed coordinate space. Native iframe-local rects already are. */
export function chatLayoutRect(element: Element): DOMRect {
  const rect = element.getBoundingClientRect();
  const root = element.closest('.desktop-chat-surface');
  if (!root) return rect;
  const offset = root.getBoundingClientRect();
  return new DOMRect(rect.x - offset.x, rect.y - offset.y, rect.width, rect.height);
}

type DrawingCanvas = HTMLCanvasElement & {
  layoutSubtree: boolean;
  requestPaint(): void;
  captureElementImage(element: Element): ElementImage;
};
type PaintEvent = Event & { changedElements?: readonly Element[] };
/** `role` is undefined while the element's picture would be a stale layout.
 * A `placed` surface is a world surface: the presenter tells where it sits.
 * `content` is where a card's own live view sits, while it is worth keeping. */
type Surface = { id: string; role(): SurfaceRole | undefined; rect(): Rect; placed?: SurfaceRole; content?(): Rect | undefined; hovered?(): boolean; captured?(): void; flightId?: string; flightTransient?: boolean; speculative?: boolean; flightPrevious?: boolean; captureGroup?: string; held?: boolean; heldDirty?: boolean; prepared?: () => void };
/** Input inside these stays with the real DOM; everywhere else the desktop pans. */
const NATIVE_SCROLL = '.desktop-overlay-surface, .note-frontend-host[data-mode="expanded"]';
/** Not world DOM: these keep their input while the desktop moves. */
const UNMOVED = '.desktop-chrome-surface, .desktop-chat-surface';
/** Moved surfaces recaptured per frame once the scene rests. */
const SETTLE_PER_FRAME = 4;
const LINE_TONES: Array<[ConnectionTone | 'selected', string]> = [['enabled', 'is-enabled'], ['disabled', 'is-disabled'],
  ['running', 'is-enabled is-running'], ['failed', 'is-enabled is-failed'], ['needs-input', 'is-enabled is-needs-input'], ['selected', 'is-enabled is-selected']];

/** A computed box-shadow (`rgba(…) 0px 2px 8px -2px, …`) as its outer layers. */
export function parseShadow(value: string): ShadowLayer[] {
  if (!value || value === 'none') return [];
  return value.split(/,(?![^(]*\))/).filter(layer => !/\binset\b/.test(layer)).map(layer => {
    const color = layer.match(/\b(?:rgba?|color|lab|lch|oklab|oklch)\([^)]*\)/i)?.[0] ?? 'rgba(0, 0, 0, 0)';
    const [x = 0, y = 0, blur = 0, spread = 0] = layer.replace(color, '').match(/-?[\d.]+(?=px)/g)?.map(Number) ?? [];
    return { x, y, blur, spread, color: parseColor(color) };
  });
}

/** The page controls drawn as liquid glass with `?glass=liquid` (experimental): the top bar's pills, the camera controls and the composer. */
const LIQUID_GLASS = '.desktop-trigger, .shell-view-shortcuts, .profile-trigger, .camera-controls, .native-conversation-composer-material';
/** The composer is two translated plates, each shown on its side of the centre: from the start plate's left edge to
 * the end plate's right edge, at the material's height. */
function composerShape(material: Element): GlassShape | undefined {
  const [start, end] = Array.from(material.querySelectorAll('.native-conversation-composer-plate'));
  if (!start || !end) return;
  const style = getComputedStyle(start);
  if (style.visibility === 'hidden') return;
  const box = chatLayoutRect(material), left = chatLayoutRect(start).x, right = chatLayoutRect(end).right;
  const width = right - left, height = box.height;
  if (width <= 0 || height <= 0) return;
  const radius = parseFloat(style.borderTopLeftRadius) || 0;
  return { x: left, y: box.y, width, height, radius: Math.min(radius, width / 2, height / 2) };
}
/** The visible shape of one glass element: its box, inset by its clip-path, with its corner radius. */
function glassShape(element: Element): GlassShape | undefined {
  if (element.classList.contains('native-conversation-composer-material')) return composerShape(element);
  const style = getComputedStyle(element), box = chatLayoutRect(element);
  if (style.visibility === 'hidden' || Number(style.opacity) === 0 || !box.width || !box.height) return;
  const inset = style.clipPath.match(/^inset\(([^)]*)\)/)?.[1];
  const [edges = '', round] = inset?.split(' round ') ?? [];
  const [top = 0, right = top, bottom = top, left = right] = edges.match(/-?[\d.]+/g)?.map(Number) ?? [];
  const width = box.width - left - right, height = box.height - top - bottom;
  if (width <= 0 || height <= 0) return;
  const radius = parseFloat(round ?? style.borderTopLeftRadius) || 0;
  return { x: box.x + left, y: box.y + top, width, height, radius: Math.min(radius, width / 2, height / 2) };
}
/** Where `layer`'s liquid glass lies: each control's shape. */
export function glassShapes(layer: Element): GlassShape[] {
  const shapes: GlassShape[] = [];
  for (const element of layer.querySelectorAll(LIQUID_GLASS)) { const shape = glassShape(element); if (shape) shapes.push(shape); }
  return shapes;
}

/** Resolves theme tokens, including color-mix expressions, as the page computes them. */
export function readTheme(doc: Document): PresenterTheme {
  const probe = doc.createElement('div');
  probe.style.cssText = 'position:fixed;visibility:hidden;pointer-events:none;width:0;height:0';
  doc.body.appendChild(probe);
  const read = (property: 'backgroundColor' | 'borderTopLeftRadius', value: string) => {
    probe.style.background = ''; probe.style.borderRadius = '';
    if (property === 'backgroundColor') probe.style.background = value; else probe.style.borderRadius = value;
    return getComputedStyle(probe)[property];
  };
  // Connection strokes as the DOM overlay's CSS styles each state.
  const svg = doc.createElementNS('http://www.w3.org/2000/svg', 'svg'), path = doc.createElementNS('http://www.w3.org/2000/svg', 'path');
  svg.setAttribute('class', 'connection-overlay'); svg.style.cssText = 'position:fixed;visibility:hidden;width:0;height:0';
  // Without this, each class change would read the previous state mid-transition.
  path.style.transition = 'none';
  svg.appendChild(path); doc.body.appendChild(svg);
  const line = (classes: string, preview = false): LineStyle => {
    svg.setAttribute('class', preview ? 'link-drag-preview' : 'connection-overlay');
    path.setAttribute('class', preview ? '' : `connection-line ${classes}`);
    const style = getComputedStyle(path), dash = style.strokeDasharray.match(/[\d.]+/g)?.map(Number);
    return { color: parseColor(style.stroke), width: parseFloat(style.strokeWidth) || 1.25, opacity: Number(style.opacity) || 1,
      dash: dash && dash.length >= 2 ? [dash[0]!, dash[1]!] : null };
  };
  try {
    probe.style.outline = 'var(--ui-ring-focus)';
    const ring = { color: parseColor(getComputedStyle(probe).outlineColor), width: parseFloat(getComputedStyle(probe).outlineWidth) || 2 };
    probe.style.outline = '';
    const readFilter = (token: string) => {
      probe.style.filter = token;
      const match = /^blur\(([\d.]+)px\)(?:\s+saturate\(([\d.]+)\))?$/.exec(getComputedStyle(probe).filter);
      probe.style.filter = '';
      const blur = Number(match?.[1]);
      return match && blur > 0 ? { blur, saturation: match[2] ? Number(match[2]) : 1 } : undefined;
    };
    const composerFilter = readFilter('var(--ui-material-blur)');
    const scrimFilter = readFilter('var(--ui-scrim-filter)');
    const sheetSoft = readFilter('var(--ui-conversation-sheet-blur-soft)');
    const sheetMedium = readFilter('var(--ui-conversation-sheet-blur-medium)');
    const sheetStrong = readFilter('var(--ui-conversation-sheet-blur-strong)');
    const sheetFilters = sheetSoft && sheetMedium && sheetStrong ? [sheetSoft, sheetMedium, sheetStrong] as const : undefined;
    const shadow = (value: string) => { probe.style.boxShadow = value; const layers = parseShadow(getComputedStyle(probe).boxShadow); probe.style.boxShadow = ''; return layers; };
    const color = (token: string) => parseColor(read('backgroundColor', token));
    const length = (token: string, fallback: number) => {
      probe.style.fontSize = token;
      const value = parseFloat(getComputedStyle(probe).fontSize) || fallback;
      probe.style.fontSize = '';
      return value;
    };
    const worldChrome = {
      font: getComputedStyle(doc.body).fontFamily || 'system-ui, sans-serif',
      bodySize: length('var(--ui-text-body)', 14), smallSize: length('var(--ui-text-small)', 13),
      captionSize: length('var(--ui-text-caption)', 12), controlHeight: length('var(--ui-control-sm)', 28),
      touchHeight: length('var(--ui-touch)', 44),
      primary: color('var(--primary)'), success: color('var(--success)'), warning: color('var(--warning)'),
      danger: color('var(--destructive)'), hover: color('var(--hover)'), accent: color('var(--accent)'),
      palettes: Object.fromEntries(NOTE_PALETTES.map(name =>
        [name, color(`var(--palette-${name}-primary, var(--primary))`)])),
      hoverShadow: shadow('var(--shadow-card-hover)'), smallShadow: shadow('var(--shadow-sm)'),
      groupBorder: !doc.documentElement.matches('[data-theme="dark"]'),
    };
    return { worldChrome, lines: { ...Object.fromEntries(LINE_TONES.map(([tone, classes]) => [tone, line(classes)])), link: line('', true) } as PresenterTheme['lines'], ring, composerFilter, scrimFilter, ...(sheetFilters ? { sheetFilters } : {}),
      surface: parseColor(read('backgroundColor', 'var(--card)')), scrim: parseColor(read('backgroundColor', 'var(--ui-scrim)')),
      paper: parseColor(read('backgroundColor', 'var(--background)')), ink: parseColor(read('backgroundColor', 'var(--foreground)')),
      groupFill: parseColor(read('backgroundColor', 'var(--ui-material-island)')), cardShadow: shadow('var(--shadow-card)'), popoverShadow: shadow('var(--shadow-popover)'),
      liquid: doc.querySelector<HTMLElement>('.desktop-canvas')?.dataset.glass === 'liquid',
      grid: parseColor(read('backgroundColor', 'var(--muted-foreground)')),
      cardRadius: parseFloat(read('borderTopLeftRadius', 'var(--ui-radius-lg)')) || 16,
      detailRadius: parseFloat(read('borderTopLeftRadius', 'var(--ui-radius-xl)')) || 20 };
  } finally { probe.remove(); svg.remove(); }
}

const hosts = new WeakMap<Document, CanvasDesktopHost>();
/** Diagnostics and browser tests: the document's canvas desktop, if any. */
export function canvasDesktopForDocument(doc: Document) { return hosts.get(doc); }

/** Owns the page's input and live DOM layers. The presenter draws and hit-tests the board. */
export class CanvasDesktopHost {
  readonly canvas: DrawingCanvas;
  readonly bitmapMode = true;
  readonly noteStartupEvents: NoteStartupEvent[] = [];
  /** Latest 100 measured live compact changes for this desktop's P1 device check. */
  readonly cardPictureTimings: Array<{ noteId: string; version: string; duration: number }> = [];
  readonly inputLayer: HTMLElement;
  readonly frontendLayer: HTMLElement;
  readonly worldLayer: HTMLElement;
  readonly worldPlane: HTMLElement;
  private readonly worker: Worker;
  private readonly avatarCache: ChatAvatarCache;
  private readonly surfaces = new Map<Element, Surface>();
  /** World surfaces by role and id, for the presenter's placements. */
  private readonly placed = new Map<string, HTMLElement>();
  private readonly lastPlacements = new Map<string, Placement>();
  private liveCamera: Camera;
  camera(): Camera { return this.liveCamera; }
  private applyWorldCamera(camera: Camera) {
    this.liveCamera = camera;
    this.worldPlane.style.transform = `translate3d(${camera.x}px, ${camera.y}px, 0) scale(${camera.scale})`;
    const display = bubbleDisplayMode(camera.scale);
    if (this.worldLayer.dataset.conversationDisplay !== display) this.worldLayer.dataset.conversationDisplay = display;
  }
  private readonly pending = new Set<Element>();
  private chatContentRevision = 0;
  private readonly afterChatCapture = new Set<() => void>();
  private afterChatCaptureSequence = new WeakMap<() => void, number>();
  private chatCaptureSequence = 0;
  private chatWashOwner?: string;
  /** A picture ignores its element's own transform, so placing a surface does
   * not change it. The transform each surface had when last captured. */
  private readonly capturedAt = new WeakMap<Element, string>();
  private readonly captureRetries = new WeakMap<Element, number>();
  private readonly captureRetryTimers = new Map<Element, ReturnType<typeof setTimeout>>();
  /** Placed since their last capture; recaptured at rest in case their content
   * changed in the same frame. */
  private readonly settling = new Set<Element>();
  private flightDeferred?: WeakSet<Element>;
  private moving = false;
  /** While anything moves, every other paint captures cards only: each capture
   * costs the GPU a texture, and the motion is what must keep its frame rate. */
  private paints = 0;
  private readonly captureBindings = new Map<string, { owner: string; flightId?: string; phase: 'preparing' | 'active' | 'handoff' | 'fallback'; afterCapture?: number; prepared?: () => void; pendingHandoff?: () => void; fallbackTimer?: ReturnType<typeof setTimeout> }>();
  private chatLayout?: { id: string; timer?: ReturnType<typeof setTimeout>; exitOwner?: string };
  private chatLayoutSequence = 0;
  private washGates?: Set<object>;
  private deferredWashFinish?: Array<() => void>;
  private chatInput?: { owner: string; motion: ChatInputMotion; done: () => void; exited?: boolean; entering?: boolean; pendingOwner?: string; afterExit?: Set<() => void>; stopDiscard?: () => void; timer?: ReturnType<typeof setTimeout> };
  private pendingChatMotion?: { id: string; start: () => void; input: NonNullable<CanvasDesktopHost['chatInput']> };
  private pendingChatWash?: { action: ChatWashFrame; timer: ReturnType<typeof setTimeout>; captured: () => void; failed: () => void };
  /** Last successful paint, also available to a usage visit attached after the first frame. */
  presentedContent: readonly string[] = [];
  private readonly listeners = new Set<(message: FromPresenter) => void>();
  /** Fence replies still in the worker queue when the renderer cancels an intent. */
  private cardClickEpoch = 0;
  private readonly cleanup: Array<() => void> = [];
  private readonly activePointers = new Set<number>();
  private readonly disposeListeners = new Set<() => void>();
  disposed = false;
  onDispose(listener: () => void) { this.disposeListeners.add(listener); return () => { this.disposeListeners.delete(listener); }; }
  private readonly reducedMotion: MediaQueryList;

  constructor(private readonly doc: Document, camera: Camera, private readonly onError?: (message: string) => void) {
    const view = doc.defaultView!;
    if (typeof createImageBitmap !== 'function') throw new Error('Card picture decoding requires createImageBitmap');
    this.canvas = doc.createElement('canvas') as DrawingCanvas;
    this.canvas.className = 'desktop-canvas';
    this.canvas.dataset.cardPictures = '';
    this.inputLayer = doc.createElement('div');
    this.inputLayer.className = 'desktop-picture-input';
    this.frontendLayer = doc.createElement('div');
    this.frontendLayer.className = 'desktop-picture-frontends note-frontend-layer';
    this.worldLayer = doc.createElement('div');
    this.worldLayer.className = 'desktop-picture-world';
    this.worldLayer.dataset.worldChrome = '';
    this.worldPlane = doc.createElement('div');
    this.worldPlane.className = 'desktop-picture-world-plane';
    this.liveCamera = camera;
    this.applyWorldCamera(camera);
    this.worldLayer.append(this.worldPlane);
    this.canvas.tabIndex = -1;
    // The page controls are frosted glass, as on the DOM board; `?glass=liquid` tries the experimental liquid glass.
    this.canvas.dataset.glass = new URLSearchParams(view.location.search).get('glass') === 'liquid' ? 'liquid' : 'frost';

    this.reducedMotion = view.matchMedia('(prefers-reduced-motion: reduce)');
    this.worker = new Worker(new URL(PRESENTER_ASSET, doc.baseURI), { type: 'module', name: 'desktop-presenter' });
    this.worker.onmessage = (event: MessageEvent<FromPresenter>) => this.receive(event.data);
    this.worker.onerror = event => { event.preventDefault(); this.fail(event.message); };
    try {
      const offscreen = this.canvas.transferControlToOffscreen();
      this.post({ kind: 'init', bitmapMode: this.bitmapMode, canvas: offscreen, viewport: this.viewport(), theme: readTheme(doc), camera, reducedMotion: this.reducedMotion.matches }, [offscreen]);
    } catch (error) {
      this.worker.terminate();
      throw error;
    }
    doc.body.append(this.inputLayer, this.frontendLayer, this.canvas, this.worldLayer);
    hosts.set(doc, this);
    (doc.defaultView as Window & { __WORKA_CANVAS_DESKTOP__?: CanvasDesktopHost }).__WORKA_CANVAS_DESKTOP__ = this;
    this.avatarCache = new ChatAvatarCache(this);

    const syncViewport = () => {
      if (doc.hidden || this.disposed) return;
      this.post({ kind: 'viewport', viewport: this.viewport() });
      this.avatarCache.warm();
    };
    let resumeViewportFrame = 0;
    const resumeTimers: Array<ReturnType<typeof setTimeout>> = [];
    const clearResumeTimers = () => {
      view.cancelAnimationFrame(resumeViewportFrame);
      resumeViewportFrame = 0;
      while (resumeTimers.length) clearTimeout(resumeTimers.pop()!);
    };
    const syncViewportOnResume = () => {
      clearResumeTimers();
      this.post({ kind: 'visibility', hidden: doc.hidden });
      if (doc.hidden) return;
      syncViewport();
      resumeViewportFrame = view.requestAnimationFrame(() => { resumeViewportFrame = 0; syncViewport(); });
      // Foldable/iOS standalone views can settle innerWidth a few frames after returning from portrait switcher snapshots.
      for (const delay of [120, 350]) resumeTimers.push(setTimeout(syncViewport, delay));
    };
    const canvasResize = typeof view.ResizeObserver === 'function' ? new view.ResizeObserver(syncViewport) : undefined;
    canvasResize?.observe(this.canvas);
    this.listen(view, 'resize', syncViewport);
    this.listen(view, 'focusout', syncViewportOnResume);
    this.listen(view, 'orientationchange', syncViewportOnResume);
    this.listen(view, 'pageshow', syncViewportOnResume);
    this.listen(doc, 'visibilitychange', syncViewportOnResume);
    if (view.visualViewport) this.listen(view.visualViewport, 'resize', syncViewportOnResume);
    this.listen(this.canvas, 'webglcontextlost', event => { event.preventDefault(); this.fail('WebGL context lost'); });
    if (doc.hidden) this.post({ kind: 'visibility', hidden: true });
    this.cleanup.push(() => { canvasResize?.disconnect(); clearResumeTimers(); });
    let themeFrame = 0;
    const themeKey = () => `${doc.documentElement.className}|${doc.documentElement.dataset.theme ?? ''}|${doc.documentElement.style.cssText.replace(/--worka-[^;]+;?/g, '').trim()}`;
    let lastThemeKey = themeKey();
    const theme = () => {
      this.avatarCache.invalidate();
      if (themeFrame) return;
      themeFrame = view.requestAnimationFrame(() => { themeFrame = 0; lastThemeKey = themeKey(); this.post({ kind: 'theme', theme: readTheme(doc), reducedMotion: this.reducedMotion.matches }); });
    };
    const themeObserver = new MutationObserver(() => {
      const nextKey = themeKey();
      if (nextKey === lastThemeKey) return;
      lastThemeKey = nextKey;
      theme();
    });
    themeObserver.observe(doc.documentElement, { attributes: true, attributeFilter: ['class', 'style', 'data-theme'] });
    // Styles split into lazily loaded chunks arrive after the first read.
    const styleObserver = new MutationObserver(records => { if (records.some(record => [...record.addedNodes].some(node => node instanceof HTMLStyleElement))) theme(); });
    styleObserver.observe(doc.head, { childList: true });
    this.listen(doc, 'load', event => { if (event.target instanceof HTMLLinkElement && event.target.rel === 'stylesheet') theme(); }, { capture: true });
    this.cleanup.push(() => { themeObserver.disconnect(); styleObserver.disconnect(); view.cancelAnimationFrame(themeFrame); });
    this.listen(view.matchMedia('(prefers-color-scheme: dark)'), 'change', theme);
    this.listen(this.reducedMotion, 'change', theme);
    this.installInput();
  }

  private listen(target: EventTarget, type: string, listener: (event: Event) => void, options?: AddEventListenerOptions) {
    target.addEventListener(type, listener, options);
    this.cleanup.push(() => target.removeEventListener(type, listener, options));
  }

  private viewport(): Viewport {
    const view = this.doc.defaultView!;
    const rect = this.canvas?.isConnected ? this.canvas.getBoundingClientRect() : undefined;
    const width = Math.max(view.innerWidth, Math.round(rect?.width ?? 0));
    const height = Math.max(view.innerHeight, Math.round(rect?.height ?? 0));
    return { width: Math.max(1, width), height: Math.max(1, height), dpr: view.devicePixelRatio || 1 };
  }

  post(message: ToPresenter, transfer: Transferable[] = []) {
    if (message.kind === 'camera' && this.bitmapMode && !this.moving) this.applyWorldCamera(message.camera);
    if (message.kind === 'card-click-cancel') message = { ...message, clickEpoch: ++this.cardClickEpoch };
    else if (message.kind === 'pointer') message = { ...message, clickEpoch: this.cardClickEpoch };
    if (message.kind === 'chat-wash-cancel' && this.chatWashOwner === message.id) this.chatWashOwner = undefined;
    if (!this.disposed) this.worker.postMessage(message, transfer);
  }

  openNote(noteId: string) {
    if (!this.disposed) for (const listener of [...this.listeners]) listener({ kind: 'open', noteId });
  }

  onMessage(listener: (message: FromPresenter) => void) { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; }

  /** Prepare small destination pictures while the desk is idle. */
  warmChatAvatars() { this.avatarCache.warm(); }
  takeChatAvatar(sessionId: string | undefined, icon: HTMLElement, owner: string) { return this.avatarCache.take(sessionId, icon, owner); }

  ownsConversationExit(owner: string) { return this.chatInput?.owner === owner; }
  isConversationParked() { return Boolean(this.chatInput?.exited && !this.chatInput.entering); }

  /** Diagnostics: the presenter's current scene and pictures. */
  snapshot() {
    return new Promise<unknown>(resolve => {
      const release = this.onMessage(message => { if (message.kind === 'snapshot') { release(); resolve(message.state); } });
      this.post({ kind: 'snapshot' });
    });
  }

  private fail(message: string) {
    if (this.disposed) return;
    console.error('Desktop presenter:', message);
    // Stop the failed worker once. Keep its last canvas/HTML controls until
    // normal unmount; this is not a renderer switch or a recovery attempt.
    this.dispose(false);
    this.onError?.(message);
  }

  private receive(message: FromPresenter) {
    if (this.disposed) return;
    if (message.kind === 'perf-jank') { recordWorkerPerfJank(message.samples); return; }
    if (message.kind === 'card-click' && message.clickEpoch !== this.cardClickEpoch) return;
    if (message.kind === 'content-in-viewport') this.presentedContent = message.noteIds;
    if (message.kind === 'error' && message.fatal) { this.fail(message.message); return; }
    const input = this.chatInput;
    if (input && 'id' in message && message.id === input.owner) {
      const height = this.viewport().height + 1;
      if (message.kind === 'chat-exit-start') input.motion.exit(message.start, message.offset, height);
      else if (message.kind === 'chat-exit-end' && !input.exited) {
        clearTimeout(input.timer); input.exited = true;
        for (const callback of input.afterExit ?? []) callback();
        input.afterExit?.clear(); input.done();
      }
      else if (message.kind === 'chat-enter-start') { input.entering = true; input.motion.enter(message.start, message.from ?? height); }
      else if (message.kind === 'chat-exit-park') input.motion.hold(height);
      else if (message.kind === 'chat-switch-rebase') input.motion.switch(message.start, message.offset, height);
      else if (message.kind === 'chat-enter-end') { clearTimeout(input.timer); input.stopDiscard?.(); input.motion.clear(); this.chatInput = undefined; }
    }
    if (input?.exited && !input.entering && 'id' in message && message.id === input.pendingOwner
      && ((message.kind === 'chat-flight-end' && !message.landed) || message.kind === 'chat-transition-end')) this.restoreConversationExit(input.owner);
    if (message.kind === 'chat-capture-published') this.chatCapturePublished(message.capture);
    if (message.kind === 'chat-motion-activated') this.chatMotionActivated(message.id);
    if (message.kind === 'surface-retry') for (const [element, surface] of this.surfaces) {
      if (surface.id === message.id && surface.role() === message.role) this.invalidate(element);
    }
    if ((message.kind === 'chat-wash-end' || message.kind === 'chat-wash-cleared' || message.kind === 'chat-wash-error') && this.chatWashOwner === message.id)
      this.chatWashOwner = undefined;
    if (message.kind === 'chat-transition-end' && this.chatLayout?.id === message.id) {
      this.stopChatLayout(); this.endChatMotion(message.id);
    }
    if (message.kind === 'cursor') this.inputLayer.style.cursor = message.cursor;
    // World DOM matches the pictures only at rest; CSS stops its hit testing meanwhile.
    if (message.kind === 'interactive') {
      this.moving = !message.interactive;
      this.canvas.toggleAttribute('data-moving', this.moving);
      if (!this.bitmapMode && !this.moving && this.settling.size) this.canvas.requestPaint();
      if (!this.moving && !this.bitmapMode) this.avatarCache?.warm();
    }
    if (message.kind === 'error') console.error('Desktop presenter:', message.message);
    if (message.kind === 'world-camera') {
      // The plane is only the native hit/edit layer; visible chrome is in the rendered frame.
      this.applyWorldCamera(message.camera);
    }
    if (message.kind === 'placements') for (const placement of message.placements) {
      const key = `${placement.role}:${placement.id}`;
      this.lastPlacements.set(key, placement);
      const element = this.placed.get(key);
      if (element) {
        element.style.transform = this.bitmapMode
          ? `translate3d(${placement.x}px, ${placement.y}px, 0)`
          : `translate(${placement.x}px, ${placement.y}px) scale(${placement.scale})`;
      }
    }
    for (const listener of [...this.listeners]) listener(message);
  }

  private chatCapturePublished(capture: number) {
    const binding = this.captureBindings.get('conversation');
    if (binding && (binding.phase === 'handoff' || binding.phase === 'fallback') && capture >= (binding.afterCapture ?? 0)) binding.prepared?.();
    for (const callback of [...this.afterChatCapture]) if (capture >= (this.afterChatCaptureSequence?.get(callback) ?? 0)) {
      this.afterChatCapture.delete(callback); callback();
    }
  }

  private chatMotionActivated(owner: string) {
    const binding = this.captureBindings.get('conversation');
    if (!binding || binding.owner !== owner || binding.phase !== 'active') return;
    const handoff = binding.pendingHandoff; binding.pendingHandoff = undefined;
    handoff?.();
  }

  /** A canvas child whose repaints become the owner's `role` picture. */
  register(element: HTMLElement, surface: Surface) {
    if (this.bitmapMode) {
      if (!surface.placed) return () => {};
      const key = `${surface.placed}:${surface.id}`;
      this.placed.set(key, element);
      const known = this.lastPlacements.get(key);
      if (known) element.style.transform = `translate3d(${known.x}px, ${known.y}px, 0)`;
      return () => { if (this.placed.get(key) === element) this.placed.delete(key); };
    }
    const binding = surface.captureGroup && this.captureBindings.get(surface.captureGroup);
    if (binding) { surface.flightId = binding.flightId; surface.held = false; surface.heldDirty = false; surface.prepared = binding.prepared; }
    if (surface.captureGroup === 'conversation' && this.chatInput && !this.chatInput.exited) surface.held = true;
    this.surfaces.set(element, surface);
    const place = surface.placed && `${surface.placed}:${surface.id}`;
    if (place) this.placed.set(place, element);
    this.invalidate(element);
    const releaseAvatar = surface.placed === 'bubble' ? this.avatarCache?.register(surface.id, element) : undefined;
    return () => {
      if (this.surfaces.get(element) !== surface) return;
      this.surfaces.delete(element); this.pending.delete(element);
      releaseAvatar?.();
      this.resetCaptureRetry(element);
      if (place && this.placed.get(place) === element) this.placed.delete(place);
      this.settling.delete(element);
      if (surface.placed) this.post({ kind: 'surface-clear', id: surface.id, role: surface.placed });
    };
  }

  /** Captures the element at the next paint even if the browser reports no change. */
  invalidate(element: Element) { this.pending.add(element); this.canvas.requestPaint(); }

  /** DOM mutations during staging become one refresh after activation. */
  invalidateChatContent(element: Element, contentChanged = false) {
    const surface = this.surfaces.get(element);
    if (!surface) return;
    if (contentChanged) this.chatContentRevision++;
    if (surface.held) { surface.heldDirty = true; return; }
    this.invalidate(element);
  }

  private invalidateChat() {
    let found = false;
    for (const [element, surface] of this.surfaces) if (surface.captureGroup === 'conversation') { found = true; this.invalidate(element); }
    return found;
  }

  /** A slow capture keeps the visible handoff. Once its panel is explicitly
   * closed or detached, clear the stale picture instead of retrying forever. */
  retryChatCapture() {
    if (this.disposed) return false;
    let open = false;
    const stale = new Set<string>();
    for (const [element, surface] of this.surfaces) if (surface.captureGroup === 'conversation') {
      const panel = element.querySelector?.<HTMLElement>('.native-conversation-popover');
      if (!element.isConnected || (typeof element.querySelector === 'function' && (!panel || panel.hidden))) {
        stale.add(surface.id); continue;
      }
      open = true; this.invalidate(element);
    }
    if (!open) {
      for (const id of stale) this.post({ kind: 'surface-clear', id, role: 'chat' });
      const binding = this.captureBindings.get('conversation');
      if (binding?.phase === 'handoff' || binding?.phase === 'fallback') binding.prepared?.();
    }
    return open;
  }

  /** Switch a small presenter-owned overlay back only after the live chat
   * picture containing it has reached the worker. */
  afterNextChatCapture(callback: () => void, arrivalId?: string) {
    if (this.disposed || !this.invalidateChat()) return;
    const capture = (this.chatCaptureSequence ?? 0) + 1;
    if (arrivalId) this.post({ kind: 'chat-arrival-handoff', id: arrivalId, capture });
    (this.afterChatCaptureSequence ??= new WeakMap()).set(callback, capture);
    this.afterChatCapture.add(callback);
    return () => this.afterChatCapture.delete(callback);
  }

  /** Keep the finished tag in the presenter until the wash restores its DOM
   * fill so both handoffs can share a chat capture. */
  afterCurrentChatWash(callback: () => void) {
    const id = this.chatWashOwner;
    if (!id || this.disposed) return;
    const unlisten = this.onMessage(message => {
      if (!('id' in message) || message.id !== id || !['chat-wash-end', 'chat-wash-cleared', 'chat-wash-error'].includes(message.kind)) return;
      unlisten(); callback();
    });
    return unlisten;
  }

  /** While the worker still presents a landed tag, a finished tint wash waits, so that
   * the tag and the tint hand back to the live chat in one capture, not two. */
  holdWashFinish() {
    const gate = {};
    (this.washGates ??= new Set()).add(gate);
    return () => {
      if (!this.washGates?.delete(gate) || this.washGates.size) return;
      for (const callback of (this.deferredWashFinish ??= []).splice(0)) callback();
    };
  }
  deferWashFinish(callback: () => void) {
    if (!this.washGates?.size) return false;
    (this.deferredWashFinish ??= []).push(callback);
    return true;
  }

  /** The flight whose touchdown is imminent while its host staging runs; a wash staged then waits for that landing. */
  landingFlight?: string;
  /** Transfer a wash action atomically with the next chat picture. */
  stageChatWash(action: ChatWashFrame, captured: () => void, failed: () => void, { replace = true }: { replace?: boolean } = {}) {
    if (this.disposed) { failed(); return () => {}; }
    const previous = this.pendingChatWash;
    if (previous && !replace) { failed(); return () => {}; }
    const pending = { action, captured, failed, timer: setTimeout(() => {
      if (this.pendingChatWash !== pending) return;
      this.pendingChatWash = undefined; failed();
    }, CHAT_HANDOFF_TIMEOUT) };
    this.pendingChatWash = pending;
    if (action.kind === 'start') this.chatWashOwner = action.id;
    if (previous) { clearTimeout(previous.timer); previous.failed(); }
    if (this.pendingChatWash === pending) this.invalidateChat();
    return () => {
      if (this.pendingChatWash !== pending) return;
      this.pendingChatWash = undefined; clearTimeout(pending.timer);
    };
  }

  private resetCaptureRetry(element: Element) {
    this.captureRetries.delete(element);
    const timer = this.captureRetryTimers.get(element);
    if (timer !== undefined) clearTimeout(timer);
    this.captureRetryTimers.delete(element);
  }

  /** Each capture binding belongs to one motion, including its pending handover. */
  private bindCapture(group: string, owner: string, flightId: string | undefined, phase: 'preparing' | 'active' | 'handoff' | 'fallback', afterCapture?: () => void) {
    let found = false, done = false;
    const previous = this.captureBindings.get(group);
    clearTimeout(previous?.fallbackTimer);
    // A replacing owner inherits the handoff until its own picture is active.
    // This also carries the same handoff across multiple abandoned preparations.
    const pending = previous?.pendingHandoff;
    const replaced = previous?.owner !== owner && previous?.phase === 'handoff' ? previous.prepared : undefined;
    const pendingHandoff = pending || replaced ? () => { pending?.(); replaced?.(); } : undefined;
    const binding = { owner, flightId, phase, afterCapture: (this.chatCaptureSequence ?? 0) + 1, pendingHandoff, prepared: afterCapture && (() => {
      if (!done) { done = true; afterCapture(); }
    }) };
    this.captureBindings.set(group, binding);
    for (const [element, surface] of this.surfaces) if (surface.captureGroup === group) {
      found = true; surface.flightId = flightId; surface.held = false; surface.heldDirty = false; surface.prepared = binding.prepared;
      this.invalidate(element);
    }
    if (!found) binding.prepared?.();
    return found;
  }
  private bindChatFlight(owner: string, flightId: string | undefined, phase: 'preparing' | 'active' | 'handoff' | 'fallback', afterCapture?: () => void) {
    return this.bindCapture('conversation', owner, flightId, phase, afterCapture);
  }
  private holdOutgoingChat(held: boolean) {
    for (const [element, surface] of this.surfaces) if (surface.captureGroup === 'conversation') {
      surface.held = held;
      if (!held && surface.heldDirty) { surface.heldDirty = false; this.invalidate(element); }
    }
  }
  beginConversationExit(owner: string, done: () => void) {
    const element = [...this.surfaces].find(([, surface]) => surface.captureGroup === 'conversation')?.[0] as HTMLElement | undefined;
    if (!element || this.disposed || this.reducedMotion.matches) { queueMicrotask(done); return () => {}; }
    const offset = element.getBoundingClientRect().y;
    this.clearPendingChatMotion();
    clearTimeout(this.chatInput?.timer); this.chatInput?.stopDiscard?.(); this.chatInput?.motion.clear();
    const input = this.chatInput = { owner, motion: new ChatInputMotion(element), done } as NonNullable<typeof this.chatInput>;
    input.motion.hold(offset);
    // The destination may render immediately, but the worker must keep the
    // outgoing conversation's last picture until the slide has cleared.
    this.holdOutgoingChat(true);
    this.post({ kind: 'chat-exit-begin', id: owner, offset });
    input.timer = setTimeout(() => {
      if (this.chatInput !== input) return;
      this.cancelConversationExit(owner); done();
    }, 2500);
    return () => {
      if (this.chatInput !== input) return;
      this.clearPendingChatMotion();
      clearTimeout(input.timer); input.stopDiscard?.(); input.motion.clear(); this.chatInput = undefined;
      this.holdOutgoingChat(false);
      this.post({ kind: 'chat-exit-cancel', id: owner });
    };
  }
  restoreConversationExit(owner: string) {
    if (this.chatInput?.owner === owner) { this.holdOutgoingChat(false); this.post({ kind: 'chat-exit-restore', id: owner }); }
  }
  private cancelConversationExit(owner: string) {
    const input = this.chatInput;
    if (input?.owner !== owner) return;
    this.clearPendingChatMotion();
    clearTimeout(input.timer); input.stopDiscard?.(); input.motion.clear(); this.chatInput = undefined;
    this.holdOutgoingChat(false);
    this.post({ kind: 'chat-exit-cancel', id: owner });
  }
  discardConversationExit(owner: string) {
    const input = this.chatInput;
    if (input?.owner !== owner) return;
    const element = [...this.surfaces].find(([, surface]) => surface.captureGroup === 'conversation')?.[0];
    const finish = () => {
      if (this.chatInput !== input || element?.querySelector('.native-conversation-popover:not([hidden])')) return;
      this.clearPendingChatMotion();
      clearTimeout(input.timer); input.stopDiscard?.(); input.motion.clear(); this.chatInput = undefined;
      this.holdOutgoingChat(false);
      // Drop the outgoing picture before clearing the parked worker state.
      this.post({ kind: 'surface-clear', id: 'conversation', role: 'chat' });
      this.post({ kind: 'chat-exit-cancel', id: owner });
    };
    if (element) {
      const observer = new MutationObserver(finish);
      observer.observe(element, { attributes: true, childList: true, subtree: true, attributeFilter: ['hidden'] });
      input.stopDiscard = () => observer.disconnect();
    }
    queueMicrotask(finish);
  }
  /** A prepared picture is held only until the worker is told to activate it. */
  activateChatMotion(owner: string) {
    const binding = this.captureBindings.get('conversation');
    if (!binding || binding.owner !== owner || binding.phase !== 'preparing') return;
    binding.phase = 'active';
    if (this.chatInput?.exited && !this.chatInput.entering) this.chatInput.pendingOwner = owner;
    for (const [element, surface] of this.surfaces) if (surface.captureGroup === 'conversation' && surface.flightId === binding.flightId) {
      // Subsequent real content changes update the live flight, not the
      // one-shot staging map that the worker has just merged.
      surface.flightId = owner;
      surface.held = false;
      if (surface.heldDirty) { surface.heldDirty = false; this.invalidate(element); }
    }
    binding.flightId = owner;
  }
  transitionChat(prepare: () => void, duration: number, switching = false) {
    // The flight owns its identity and chat pictures together; while it is
    // active, update its target layout without stealing that ownership.
    const binding = this.captureBindings.get('conversation');
    if (this.pendingChatMotion || (binding?.flightId && binding.owner !== this.chatLayout?.id)) { prepare(); this.invalidateChat(); return; }
    const id = `layout-${++this.chatLayoutSequence}`;
    this.stopChatLayout(true);
    const layout = this.chatLayout = { id } as { id: string; timer?: ReturnType<typeof setTimeout>; exitOwner?: string };
    let prepared = false;
    const prepareOnce = () => { if (!prepared) { prepared = true; prepare(); } };
    const finish = () => {
      if (this.chatLayout !== layout) return;
      this.stopChatLayout(); this.endChatMotion(id);
    };
    const capture = () => {
      if (this.chatLayout !== layout) return;
      clearTimeout(layout.timer); layout.timer = undefined;
      prepareOnce();
      this.post({ kind: 'chat-flight-prepare', id });
      this.bindChatFlight(id, id, 'preparing', () => {
        if (this.chatLayout !== layout) return;
        this.post({ kind: 'chat-transition', id, duration });
        this.activateChatMotion(id);
        clearTimeout(layout.timer);
        // The worker's clock starts after upload; only its completion message
        // ends the transition normally. Keep a generous failure watchdog.
        layout.timer = setTimeout(finish, duration + 1500);
      });
      // Capture failure cannot leave a permanent held layer.
      if (!layout.timer) layout.timer = setTimeout(finish, CHAT_HANDOFF_TIMEOUT);
    };
    if (!switching && !this.chatInput) capture();
    else if (this.chatInput && !this.chatInput.exited) {
      // The outgoing picture is already pinned, so the destination may lay
      // itself out immediately even though its full capture waits for exit.
      // In particular this gives the early flight its final composer seat.
      prepareOnce();
      (this.chatInput.afterExit ??= new Set()).add(capture);
      layout.timer = setTimeout(() => { if (this.chatLayout === layout) capture(); }, 2500);
    }
    else if (this.chatInput && !this.chatInput.entering) capture();
    else {
      layout.exitOwner = id;
      this.beginConversationExit(id, capture);
      // A lost worker must not leave the layout permanently uncommitted.
      layout.timer = setTimeout(() => {
        if (this.chatLayout !== layout) return;
        this.cancelConversationExit(id); capture();
      }, 2000);
    }
  }
  private stopChatLayout(replacing = false) {
    if (!this.chatLayout) return;
    clearTimeout(this.chatLayout.timer);
    if (!replacing && this.chatLayout.exitOwner) this.cancelConversationExit(this.chatLayout.exitOwner);
    this.post({ kind: 'chat-flight-end', id: this.chatLayout.id, ...(replacing ? { replacing: true } : {}) });
    this.chatLayout = undefined;
  }
  beginChatMotion(id: string, afterCapture: () => void, onStage?: () => void) {
    this.stopChatLayout(true);
    this.clearPendingChatMotion();
    // The small identity textures can fly immediately. The full chat capture
    // has a separate stage because note switches must first park the old DOM.
    onStage?.();
    this.post({ kind: 'chat-flight-prepare', id });
    this.post({ kind: 'chat-flight-prepare', id: `${id}:chat` });
    const start = () => {
      if (this.pendingChatMotion?.id === id) this.pendingChatMotion = undefined;
      this.bindChatFlight(id, `${id}:chat`, 'preparing', afterCapture);
    };
    const input = this.chatInput;
    if (input && !input.exited) {
      this.pendingChatMotion = { id, start, input };
      (input.afterExit ??= new Set()).add(start);
    } else start();
  }
  private clearPendingChatMotion(id?: string) {
    const pending = this.pendingChatMotion;
    if (!pending || (id && pending.id !== id)) return;
    pending.input.afterExit?.delete(pending.start); this.pendingChatMotion = undefined;
  }
  endChatMotion(id: string, afterCapture?: () => void) {
    const pending = this.pendingChatMotion?.id === id ? this.pendingChatMotion : undefined;
    this.clearPendingChatMotion(id);
    if (pending && !afterCapture) (pending.input.afterExit ??= new Set()).add(() => {
      // A capture timeout before the exit acknowledgement must not leave the
      // outgoing composer parked forever. A newer owner takes precedence.
      if (this.chatInput === pending.input && !this.pendingChatMotion && !pending.input.pendingOwner && !this.chatLayout)
        this.restoreConversationExit(pending.input.owner);
    });
    const binding = this.captureBindings.get('conversation');
    if (pending && afterCapture && binding?.owner !== id) {
      // An unsent replacement can still own its predecessor's handoff while
      // exit is pending and no B capture lease exists yet. Install that lease
      // once the exit is parked; otherwise the retry loop can never finish.
      (pending.input.afterExit ??= new Set()).add(() => {
        if (this.chatInput !== pending.input || this.pendingChatMotion || this.chatLayout
          || this.captureBindings.get('conversation') !== binding) return;
        this.bindChatFlight(id, undefined, 'handoff', () => {
          const current = this.captureBindings.get('conversation');
          if (current?.owner !== id || current.phase !== 'handoff') return;
          const inherited = current.pendingHandoff; current.pendingHandoff = undefined;
          afterCapture(); inherited?.();
          if (this.captureBindings.get('conversation') === current) this.captureBindings.delete('conversation');
        });
      });
      return;
    }
    if (!binding || binding.owner !== id || (!afterCapture && binding.phase === 'fallback')) return;
    if (!afterCapture && this.chatInput?.exited && !this.chatInput.entering) this.restoreConversationExit(this.chatInput.owner);
    if (!afterCapture) {
      // Cancelling a pending handoff still needs the real tag to be captured.
      // A preparation that inherited another handoff has the same requirement.
      const pending = binding.pendingHandoff;
      const ownHandoff = binding.phase === 'handoff' ? binding.prepared : undefined;
      if (pending || ownHandoff) {
        binding.pendingHandoff = () => { pending?.(); ownHandoff?.(); };
        this.bindChatFlight(id, undefined, 'fallback', () => {
          const current = this.captureBindings.get('conversation');
          if (current?.owner !== id || current.phase !== 'fallback') return;
          clearTimeout(current.fallbackTimer);
          this.captureBindings.delete('conversation');
          const handoff = current.pendingHandoff; current.pendingHandoff = undefined;
          handoff?.();
        });
        const fallback = this.captureBindings.get('conversation');
        if (fallback?.owner === id && fallback.phase === 'fallback') {
          const retry = () => {
            if (this.captureBindings.get('conversation') !== fallback) return;
            if (!this.retryChatCapture()) { fallback.prepared?.(); return; }
            fallback.fallbackTimer = setTimeout(retry, CHAT_HANDOFF_TIMEOUT);
          };
          fallback.fallbackTimer = setTimeout(retry, CHAT_HANDOFF_TIMEOUT);
        }
        return;
      }
      clearTimeout(binding.fallbackTimer);
      this.captureBindings.delete('conversation');
      for (const [element, surface] of this.surfaces) if (surface.captureGroup === 'conversation') {
        surface.flightId = undefined; surface.held = false; surface.heldDirty = false; surface.prepared = undefined;
        this.invalidate(element);
      }
      return;
    }
    this.bindChatFlight(id, undefined, 'handoff', () => {
      const current = this.captureBindings.get('conversation');
      const pending = current?.owner === id && current.phase === 'handoff' ? current.pendingHandoff : undefined;
      if (current?.owner === id && current.phase === 'handoff') current.pendingHandoff = undefined;
      afterCapture(); pending?.();
      if (this.captureBindings.get('conversation') === current && current?.phase === 'handoff') this.captureBindings.delete('conversation');
    });
  }

  private paint(event: PaintEvent) {
    const targets = new Set(this.pending);
    this.pending.clear();
    for (const element of event.changedElements ?? this.surfaces.keys()) {
      const surface = this.surfaces.get(element);
      if (!surface || targets.has(element)) continue;
      if (surface.held) { surface.heldDirty = true; continue; }
      // Only a picture drawn at its own size; the others' rect is where the element is.
      const sized = Boolean(surface.placed) || surface.role() === 'card';
      const transform = (element as HTMLElement).style.transform, captured = this.capturedAt.get(element);
      if (sized && captured !== undefined && captured !== transform) { this.capturedAt.set(element, transform); this.settling.add(element); }
      else targets.add(element);
    }
    if (!this.moving) for (const element of [...this.settling].slice(0, SETTLE_PER_FRAME)) { this.settling.delete(element); targets.add(element); }
    if (!this.moving && this.settling.size) this.canvas.requestPaint();
    const halved = this.moving && ++this.paints % 2 === 1;
    const stagingFlight = [...targets].some(element => { const surface = this.surfaces.get(element); return surface?.flightTransient && !surface.speculative; });
    const flightDeferred = this.flightDeferred ??= new WeakSet<Element>();
    let deferred = false;
    // Send the small flight pictures before the full viewport upload so the
    // worker can start drawing while the chat capture is still in transit.
    const ordered = [...targets].sort((a, b) => Number(Boolean(this.surfaces.get(b)?.flightTransient)) - Number(Boolean(this.surfaces.get(a)?.flightTransient)));
    for (const element of ordered) {
      const surface = this.surfaces.get(element);
      if (!surface || !element.isConnected || this.captureRetryTimers.has(element)) continue;
      if (surface.held) { surface.heldDirty = true; continue; }
      // Not ready yet: the readiness change invalidates it again.
      const role = surface.role();
      if (!role) continue;
      // Present the small identity before scheduling the full-viewport upload.
      // Deferring the chat one paint gives the worker a chance to draw its
      // first flight frame instead of queueing that upload ahead of the draw.
      // Departing tags and note decorations also yield once to the identity.
      if (stagingFlight && (role === 'chat' || role === 'chat-tag' || role === 'detail' || role === 'identity' || role === 'identity-paper') && !flightDeferred.has(element)) {
        flightDeferred.add(element); this.pending.add(element); deferred = true; continue;
      }
      flightDeferred.delete(element);
      if (halved && role !== 'card' && !(role === 'chat' && (surface.flightId || element.querySelector?.('.native-conversation-popover[data-reveal-moving]')))) { this.pending.add(element); deferred = true; continue; }
      let image: ElementImage;
      try { image = this.canvas.captureElementImage(element); }
      catch {
        const retries = this.captureRetries.get(element) ?? 0;
        if (retries < 3) { this.captureRetries.set(element, retries + 1); this.pending.add(element); deferred = true; }
        else if (!this.captureRetryTimers.has(element)) {
          // Retry transient failures without spinning every frame.
          this.captureRetryTimers.set(element, setTimeout(() => {
            this.captureRetryTimers.delete(element);
            this.captureRetries.delete(element);
            if (this.surfaces.get(element) === surface && element.isConnected) this.invalidate(element);
          }, 500));
        }
        continue;
      }
      this.resetCaptureRetry(element);
      this.capturedAt.set(element, (element as HTMLElement).style.transform); this.settling.delete(element);
      const glass = this.canvas.dataset.glass === 'liquid' && (role === 'chrome' || role === 'chat') ? glassShapes(element) : undefined;
      // Preserve the composer's captured seat with the picture. During a
      // reveal the worker draws that region once, even if the old and new
      // composer widths differ. Include its shadow and controls.
      const material = role === 'chat' ? element.querySelector?.<HTMLElement>('.native-conversation-popover:not([hidden]) .native-conversation-composer-material') : undefined;
      const seat = material && chatLayoutRect(material);
      const panel = material?.closest<HTMLElement>('.native-conversation-popover');
      const composerSeat = panel ? glassShapes(panel)[0] : undefined;
      const composer = seat && seat.width > 0 && seat.height > 0
        ? { x: seat.x - 80, y: seat.y - 48, width: seat.width + 160, height: seat.height + 128 } : undefined;
      const wash = role === 'chat' ? this.pendingChatWash : undefined;
      const chatCapture = role === 'chat' ? this.chatCaptureSequence = (this.chatCaptureSequence ?? 0) + 1 : undefined;
      this.post({ kind: 'surface', id: surface.id, role, image, rect: surface.rect(), content: surface.content?.(), hovered: surface.hovered?.(), glass,
        composer, composerSeat, flightId: surface.flightId, flightTransient: surface.flightTransient, flightPrevious: surface.flightPrevious, chatWash: wash?.action,
        chatContentRevision: role === 'chat' ? this.chatContentRevision : undefined, chatCapture }, [image as Transferable]);
      if (wash && this.pendingChatWash === wash) { this.pendingChatWash = undefined; clearTimeout(wash.timer); }
      if (surface.captureGroup && surface.flightId && this.captureBindings.get(surface.captureGroup)?.phase === 'preparing') surface.held = true;
      const phase = surface.captureGroup && this.captureBindings.get(surface.captureGroup)?.phase;
      if (surface.prepared && phase !== 'handoff' && phase !== 'fallback') { const done = surface.prepared; surface.prepared = undefined; done(); }
      surface.captured?.();
      wash?.captured();
    }
    if (deferred) this.canvas.requestPaint();
  }

  /** Hands a gesture that began on a canvas child's DOM (a card body) to the
   * presenter. The canvas captures the pointer, so the rest of the gesture,
   * including the release that decides tap or drag, follows the canvas path. */
  forwardDown(event: PointerEvent, target?: PointerTarget) {
    this.activePointers.add(event.pointerId);
    try { this.inputLayer.setPointerCapture(event.pointerId); } catch {}
    this.post({ kind: 'pointer', type: 'down', x: event.clientX, y: event.clientY, eventTime: event.timeStamp, button: event.button, pointerId: event.pointerId, pointerType: event.pointerType, isPrimary: event.isPrimary, target });
  }

  private installInput() {
    const canvas = this.inputLayer;
    const view = this.doc.defaultView!;
    // While anything moves, world DOM lags its pictures and its input is ours.
    // Taken here rather than by styling the children: a pointer-events change
    // repaints every one of them.
    const stale = (target: EventTarget | null) => this.moving && target !== canvas && target instanceof Element && !target.closest(UNMOVED);
    this.listen(canvas, 'pointerdown', event => {
      const pointer = event as PointerEvent;
      if (pointer.target !== canvas) {
        if (!stale(pointer.target)) return;
        pointer.stopPropagation();
      }
      this.activePointers.add(pointer.pointerId);
      try { canvas.setPointerCapture(pointer.pointerId); } catch {}
      pointer.preventDefault();
      // The captured press skips the browser's focus transfer out of an embedded editor.
      if (pointer.button === 0 && pointer.isPrimary) this.canvas.focus({ preventScroll: true });
      this.post({ kind: 'pointer', type: 'down', x: pointer.clientX, y: pointer.clientY, eventTime: pointer.timeStamp, button: pointer.button, pointerId: pointer.pointerId, pointerType: pointer.pointerType, isPrimary: pointer.isPrimary });
    }, { capture: true });
    for (const type of ['click', 'dblclick', 'contextmenu']) this.listen(canvas, type, event => {
      if (stale(event.target)) { event.preventDefault(); event.stopPropagation(); }
    }, { capture: true });
    this.listen(view, 'pointermove', event => {
      const pointer = event as PointerEvent;
      if (!this.activePointers.has(pointer.pointerId) && pointer.target !== canvas && !canvas.hasPointerCapture(pointer.pointerId)) return;
      this.post({ kind: 'pointer', type: 'move', x: pointer.clientX, y: pointer.clientY, eventTime: pointer.timeStamp, button: pointer.button, pointerId: pointer.pointerId, pointerType: pointer.pointerType });
    });
    const finishPointer = (type: 'up' | 'cancel') => (event: Event) => {
      const pointer = event as PointerEvent;
      const tracked = this.activePointers.delete(pointer.pointerId);
      if (!tracked && pointer.target !== canvas && !canvas.hasPointerCapture(pointer.pointerId)) return;
      this.post({ kind: 'pointer', type, x: pointer.clientX, y: pointer.clientY, eventTime: pointer.timeStamp, button: pointer.button, pointerId: pointer.pointerId, pointerType: pointer.pointerType });
    };
    const cancelAllPointers = () => {
      for (const pointerId of [...this.activePointers]) {
        this.activePointers.delete(pointerId);
        this.post({ kind: 'pointer', type: 'cancel', x: 0, y: 0, button: 0, pointerId, pointerType: 'touch' });
      }
    };
    this.listen(view, 'pointerup', finishPointer('up'));
    this.listen(view, 'pointercancel', finishPointer('cancel'));
    this.listen(view, 'blur', cancelAllPointers);
    this.listen(view, 'pagehide', cancelAllPointers);
    this.listen(this.doc, 'visibilitychange', () => { if (this.doc.hidden) cancelAllPointers(); });
    this.listen(canvas, 'pointerleave', event => {
      const pointer = event as PointerEvent;
      if (!this.activePointers.has(pointer.pointerId) && pointer.target === canvas && !canvas.hasPointerCapture(pointer.pointerId))
        this.post({ kind: 'pointer', type: 'leave', x: pointer.clientX, y: pointer.clientY, button: pointer.button, pointerId: pointer.pointerId, pointerType: pointer.pointerType });
    });
    const suppressGesture = (event: Event) => { event.preventDefault(); };
    for (const type of ['gesturestart', 'gesturechange', 'gestureend']) {
      this.listen(canvas, type, suppressGesture);
      if (this.bitmapMode) this.listen(this.worldLayer, type, suppressGesture);
    }
    const forwardWheel = (event: Event) => {
      const wheel = event as WheelEvent;
      if (wheel.target !== canvas && !stale(wheel.target) && (!(wheel.target instanceof Element) || wheel.target.closest(NATIVE_SCROLL))) return;
      wheel.preventDefault();
      const unit = wheel.deltaMode === 1 ? 16 : wheel.deltaMode === 2 ? this.doc.defaultView!.innerHeight : 1;
      const payload = { x: wheel.clientX, y: wheel.clientY, dx: wheel.deltaX * unit, dy: wheel.deltaY * unit, pinch: wheel.ctrlKey || wheel.metaKey };
      if (this.bitmapMode && !this.doc.querySelector('.note-detail-layer:not([hidden])')) {
        this.applyWorldCamera(wheelCamera(this.liveCamera, payload));
      }
      this.post({ kind: 'wheel', ...payload });
    };
    this.listen(canvas, 'wheel', forwardWheel, { passive: false });
    if (this.bitmapMode) this.listen(this.worldLayer, 'wheel', forwardWheel, { passive: false });
  }

  dispose(removeCanvas = true) {
    this.stopChatLayout();
    if (this.bitmapMode) { this.inputLayer.remove(); this.frontendLayer.remove(); this.worldLayer.remove(); }
    if (this.disposed) { if (removeCanvas) this.canvas.remove(); return; }
    this.avatarCache.dispose();
    this.clearPendingChatMotion();
    const abandonedExit = this.chatInput;
    clearTimeout(abandonedExit?.timer); abandonedExit?.stopDiscard?.(); abandonedExit?.motion.clear(); this.chatInput = undefined;
    // A disposed presenter cannot acknowledge its exit. Commit the still
    // pending selection so its owner-bound input can reach the replacement.
    this.disposed = true;
    if (abandonedExit && !abandonedExit.exited) abandonedExit.done();
    for (const listener of [...this.disposeListeners]) listener();
    this.disposeListeners.clear();
    for (const binding of this.captureBindings.values()) {
      clearTimeout(binding.fallbackTimer);
      const handoff = binding.pendingHandoff; binding.pendingHandoff = undefined;
      if (binding.phase === 'handoff') binding.prepared?.();
      handoff?.();
    }
    this.captureBindings.clear();
    const wash = this.pendingChatWash; this.pendingChatWash = undefined;
    if (wash) { clearTimeout(wash.timer); wash.failed(); }
    for (const timer of this.captureRetryTimers.values()) clearTimeout(timer);
    this.captureRetryTimers.clear();
    if (hosts.get(this.doc) === this) {
      hosts.delete(this.doc);
      delete (this.doc.defaultView as Window & { __WORKA_CANVAS_DESKTOP__?: CanvasDesktopHost }).__WORKA_CANVAS_DESKTOP__;
    }
    for (const release of this.cleanup.splice(0)) release();
    this.worker.terminate();
    this.surfaces.clear(); this.pending.clear(); this.listeners.clear();
    if (removeCanvas) this.canvas.remove();
  }
}
