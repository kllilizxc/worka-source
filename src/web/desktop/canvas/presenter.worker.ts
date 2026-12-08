/// <reference lib="webworker" />
import { compactVisible } from '../../usage-visibility';
import { bitmapLabel, bitmapAuthoringStatus } from './bitmap-label';
import { Compositor, type Draw } from './compositor';
import type { CardRegion } from '../../../card-picture-contract';
import type { PerfJankMotion, PerfJankWorkerEvent, PerfJankWorkerEventKind } from '../../../perf-jank-contract';
import type { ChatWashFrame, FromPresenter, Placement, PointerTarget, PresenterTheme, Rgba, SceneBubble, SceneGroup, SceneNote, SceneRelation, GlassShape, ShadowLayer, SurfaceRole, ToPresenter, Viewport, WorkerPerfJank } from './protocol';
import { APPEARANCE_DURATION, OPEN_DURATION, contains, contentOffset, estimatedDetailRect, restingPose, sampleTransition,
  screenRect, smooth, transitionFrom, type Camera, type Point, type Pose, type Rect, type Transition } from './scene';
import { wheelCamera } from '../../canvas-camera';
import { createCanvasTouchGesture } from '../../canvas-touch-gesture';
import { connectionChainSegments, connectionCurve, connectionSegmentsMarker } from '../../connection-geometry';
import { flightProfile, flightSampleAt, flightSamples, trailPose, FLIGHT_SAMPLE_MS, type FlightProfile, type FlightSample } from '../../conversation-surface/flight-trajectory';
import { cardLaunch } from './card-launch';
import { noteTitleDraw } from './note-title';
import { IDENTITY_EXIT_DURATION, IDENTITY_FLIGHT_EXIT_DURATION, identityExitPoseAt, identityReturnPoseAt } from '../../conversation-surface/identity-exit-motion';
import { ChatPictures, displayedFlightContinuation } from './chat-handoff';
import { ChatWashHandoff, chatWashPose, shiftedChatWash } from './chat-wash';
import { composerCutout } from './chat-reveal';
import { chatArrivalPose, chatArrivalTrajectory, TAG_ARRIVAL_DURATION } from '../../conversation-surface/tag-arrival-trajectory';
import { TransitionCarry } from './chat-transition';
import { FlightExitSamples, flightExitGeometry } from './chat-flight-exit';
import { carriedFlightSample, flightCarrier, flightCarrierSeat, type FlightCarrier } from './chat-flight-carrier';
import { CHAT_SWITCH_DURATION, CHAT_SWITCH_EXIT_MS, chatLandingReady, chatSlideDistance, chatSwitchPose } from './chat-switch';
import { ChatSwitchFrame } from './chat-switch-frame';
import { ChatCaptureVisibility } from './chat-capture-visibility';
import { arrivalHandoffMix, arrivalHandoffOpacity } from './arrival-handoff';
import { ArrivalGroupCache } from './arrival-group-cache';
import { RetiredTextures } from './retired-textures';
import { sameTheme, sameViewport, worldSceneKey } from './world-invalidation';
import { linkHandleHit, linkHandleRect } from './link-handle';
import { WorldChrome, bubbleSeat } from './world-chrome';

/** The presenter owns everything that moves: notes, groups, conversations,
 * camera, gestures and the expanded note's pose. The page only supplies
 * pictures and input, so a busy main thread delays new pictures but never
 * the motion. */
declare const self: DedicatedWorkerGlobalScope;

/** `pixels` is the texture's size; `content` is set while a card's picture shows its live view.
 * A hovered card keeps its picture from before the hover as `still`: that one opens and closes. */
type Picture = { usageContent?: boolean; bare?: boolean; changedAt?: number; version?: string; regions?: CardRegion[]; texture: WebGLTexture; rect: Rect; arrived: number; pixels: { width: number; height: number }; content?: Rect; composer?: Rect; composerSeat?: GlassShape; capturedAt: number;
  hovered?: boolean; still?: WebGLTexture; glass?: GlassShape[]; chatContentRevision?: number; chatCapture?: number; flattened?: boolean };
/** `target` is the visible panel the card becomes: the note's content slot,
 * or the whole dialog when the note shows host UI without a content slot. */
/** `fill` is the card's own colour, which the panel takes while it flies. */
type Detail = {
  noteId: string; target: Rect; content: boolean; transition?: Transition; settled?: Pose; opened: number; launchAt: number; fillTexture?: WebGLTexture };
type GestureKind = 'pan' | 'note' | 'draw' | PointerTarget['kind'];
/** `origin` holds the world position, at the press, of everything it moves. */
type Gesture = { pointerId: number; pointerType?: string; startedAt: number; start: Point; current: Point; moved: boolean; kind: GestureKind; id?: string; cameraStart: Camera;
  lastMoveAt?: number; vx?: number; vy?: number; moveSamples?: number;
  region?: ReturnType<typeof cardRegion>; clickEpoch: number; clickCancelled?: boolean; origin: Map<string, Point>; size?: { width: number; height: number }; linkTarget?: string | null };

let bitmapMode = false;
let composerBackdrop: { generation: number; context: OffscreenCanvasRenderingContext2D; peekContext?: OffscreenCanvasRenderingContext2D; ready: boolean } | undefined;
function composerBackdropReady(ready: boolean) {
  if (!composerBackdrop || composerBackdrop.ready === ready) return;
  composerBackdrop.ready = ready;
  post({ kind: 'composer-backdrop', generation: composerBackdrop.generation, ready });
}
let detailBackdrop: { generation: number; context: OffscreenCanvasRenderingContext2D; ready: boolean } | undefined;
function detailBackdropReady(ready: boolean) {
  if (!detailBackdrop || detailBackdrop.ready === ready) return;
  detailBackdrop.ready = ready;
  post({ kind: 'detail-backdrop', generation: detailBackdrop.generation, ready });
}
let sheetBackdrop: { generation: number; context: OffscreenCanvasRenderingContext2D; ready: boolean } | undefined;
function sheetBackdropReady(ready: boolean) {
  if (!sheetBackdrop || sheetBackdrop.ready === ready) return;
  sheetBackdrop.ready = ready;
  post({ kind: 'sheet-backdrop', generation: sheetBackdrop.generation, ready });
}
// Hit regions belong to the frame on screen, even if a replacement upload has arrived.
const displayedCards = new Map<string, Picture>();
// A compact frame pauses while expanded. Its last pixels remain visible while
// it wakes; retain their hit identities without treating them as live controls.
const inactiveCards = new Map<string, Pick<Picture, 'version' | 'regions' | 'rect' | 'texture'>>();
let visibleContent = new Set<string>();
const cardStatuses = new Map<string, { text: string; kind: 'host' | 'empty' | 'timeout' }>();
function clearCardFallback(id: string) {
  if (cardStatuses.get(id)?.kind !== 'host' && cardStatuses.delete(id)) clearLabels(id);
}
const noteIcons = new Map<string, { src: string; bitmap: ImageBitmap }>();
type LabelRole = 'authoring' | 'overview' | 'identity' | 'identity-paper';
const labels = new Map<string, Map<LabelRole, Picture>>();
function clearLabels(noteId: string) {
  for (const picture of labels.get(noteId)?.values() ?? []) releasePicture(picture);
  labels.delete(noteId);
}
function label(note: SceneNote, role: LabelRole): Picture {
  const cached = labels.get(note.id)?.get(role);
  if (cached) return cached;
  const source = role === 'authoring' ? bitmapAuthoringStatus(note, theme.ink, theme.paper, viewport.dpr) : bitmapLabel(note, role === 'overview', role === 'identity-paper' ? theme.paper : theme.ink,
    viewport.dpr, noteIcons.get(note.id)?.bitmap, cardStatuses.get(note.id)?.text, theme.grid);
  const { bitmap, width, height } = source;
  try {
    const picture: Picture = { texture: compositor!.upload(bitmap), pixels: { width: bitmap.width, height: bitmap.height },
      rect: { x: 0, y: 0, width, height }, capturedAt: Date.now(), arrived: now() };
    const byRole = labels.get(note.id) ?? new Map<LabelRole, Picture>();
    byRole.set(role, picture); labels.set(note.id, byRole);
    return picture;
  } finally { bitmap.close(); }
}
let compositor: Compositor | undefined;
const worldChrome = new WorldChrome(bitmap => compositor!.upload(bitmap), texture => { preserveSwitchTexture(texture); compositor?.release(texture); });
let worldPulseTimer: ReturnType<typeof setTimeout> | undefined;
let viewport: Viewport = { width: 1, height: 1, dpr: 1 };
let theme: PresenterTheme;
let reducedMotion = false;
let camera: Camera = { x: 0, y: 0, scale: 1 };
const notes = new Map<string, SceneNote>();
const groups = new Map<string, SceneGroup>();
const bubbles = new Map<string, SceneBubble>();
let relations: SceneRelation[] = [];
let drawMode: { requestId: number } | undefined;
let draft: Rect | undefined;
const pictures = new Map<string, Picture>();
function releasePicture(picture: Picture) {
  preserveSwitchTexture(picture.texture);
  if (picture.still) preserveSwitchTexture(picture.still);
  compositor?.release(picture.texture);
  if (picture.still) compositor?.release(picture.still);
}
/** Prepared and outgoing pictures have explicit flight ownership. */
const chatPictures = new ChatPictures(pictures, releasePicture);
const chatCaptureVisibility = new ChatCaptureVisibility();
const arrivalGroups = new ArrivalGroupCache<WebGLTexture>();
/** A staging owner cannot activate if any of its required pictures failed. */
const failedChatUploads = new Set<string>();
// Ignore captures already in transit after their short-lived owner has left.
const retiredTags = new Set<string>();
const retiredNotes = new Set<string>();
let sceneReady = false;
let detail: Detail | undefined;
function acknowledgeClose(noteId: string) {
  post({ kind: 'detail-phase', noteId, phase: 'closed' });
}
type ChatFlight = { id: string; samples: FlightSample[]; profile: FlightProfile; start: number; segment: number; angle: number; landed: boolean; awaitingFirstFrame: boolean; runningCarrier?: boolean; carrier?: FlightCarrier; reveal?: { rect: Rect; start: number }; announced?: boolean };
let chatFlight: ChatFlight | undefined;
let pendingFlightChat: { id: string; reveal?: { rect: Rect } } | undefined;
type PresentedFlight = { id: string; sample: FlightSample; profile: FlightProfile; at: number };
let presentedFlight: PresentedFlight | undefined;
let nextPresentedFlight: PresentedFlight | undefined;
const flightExits = new FlightExitSamples();
/** Conversation switches never overlap two composer pictures. */
let chatSwitch: { id: string; start: number; layout?: boolean; exitOwner?: string; rootFrom?: number; exitDistance?: number } | undefined;
let finishedChatSwitch: { id: string; layout?: boolean; exitOwner?: string } | undefined;
/** Two-phase switch: the old live conversation exits before its binding changes. */
let chatExit: { id: string; start: number; from: number; phase: 'exit' | 'parked' | 'restore'; carried?: boolean; base?: number } | undefined;
function chatExitOffset(time: number) {
  if (!chatExit) return 0;
  const distance = chatSlideDistance(viewport.height, 0);
  if (chatExit.phase === 'parked') return distance;
  const pose = chatSwitchPose(time - chatExit.start + (chatExit.phase === 'restore' ? CHAT_SWITCH_EXIT_MS : 0));
  return chatExit.phase === 'restore' ? chatExit.from * pose.offset : chatExit.from + (distance - chatExit.from) * pose.offset;
}
type SwitchDraws = { draws: Draw[]; composer?: Rect; composerSeat?: GlassShape };
const lastSwitchFrame = new ChatSwitchFrame<SwitchDraws, Picture>(({ draws, composer, composerSeat }) => {
  const texture = compositor!.snapshot(draws);
  return { texture, rect: { x: 0, y: 0, width: viewport.width, height: viewport.height },
    pixels: { width: Math.round(viewport.width * viewport.dpr), height: Math.round(viewport.height * viewport.dpr) },
    arrived: now(), capturedAt: Date.now(), flattened: true, composer, composerSeat };
}, releasePicture);
let nextSwitchDraws: SwitchDraws | undefined;
function switchReferences(texture: WebGLTexture) {
  return Boolean(lastSwitchFrame.current?.draws.some(draw => draw.texture === texture || draw.mask === texture || draw.liquid?.sharp === texture));
}
const retiredSwitchTextures = new RetiredTextures(switchReferences, texture => compositor?.release(texture));
function clearSwitchFrame() { lastSwitchFrame.clear(); retiredSwitchTextures.collect(); }
function takeSwitchFrame() { const carried = lastSwitchFrame.take(); retiredSwitchTextures.collect(); return carried; }
function preserveSwitchTexture(texture: WebGLTexture) { if (switchReferences(texture)) lastSwitchFrame.preserve(); }

const transitionCarry = new TransitionCarry<Picture>(releasePicture);
type ActiveChatWash = Extract<ChatWashFrame, { kind: 'start' }> & { start: number; finished: boolean };
let chatWash: ActiveChatWash | undefined;
const washHandoff = new ChatWashHandoff<Picture, ActiveChatWash>(releasePicture);
const stagedWash = new Map<string, ChatWashFrame[]>();
function applyChatWash(action: ChatWashFrame) {
  if (action.kind === 'start') {
    washHandoff.clear();
    // A wash staged ahead of the landing waits at its first frame and starts with it; a landed or absent flight starts it now.
    const waiting = action.awaitFlight !== undefined && chatFlight?.id === action.awaitFlight && !chatFlight.landed;
    chatWash = { ...action, start: waiting ? Infinity : now(), finished: false };
  }
  else {
    if (chatWash?.id === action.id) chatWash = undefined;
    post({ kind: 'chat-wash-cleared', id: action.id });
  }
}
function activateChatWash(owner: string) {
  const actions = stagedWash.get(owner); stagedWash.delete(owner);
  for (const action of actions ?? []) applyChatWash(action);
}
function discardChatWash(owner: string) {
  const actions = stagedWash.get(owner); stagedWash.delete(owner);
  for (const id of new Set(actions?.map(action => action.id) ?? [])) post({ kind: 'chat-wash-discarded', id });
}
type ChatTagExit = { id: string; rect: Rect; pivot: Point; flying: boolean; destination?: Point; start: number };
const chatTags = new Map<string, ChatTagExit>();
type ChatArrival = { id: string; rect: Rect; circle: Rect; label: Rect; start: number; ended: boolean; handoffCapture?: number; trajectory: ReturnType<typeof chatArrivalTrajectory> };
const chatArrivals = new Map<string, ChatArrival>();
/** Arrivals included in the old side of this frame's chat-picture mix. */
const mixedArrivals = new Set<string>();
let gesture: Gesture | undefined;
const touchPinch = createCanvasTouchGesture();
const TOUCH_LIFT_HOLD_MS = 450;
let touchPicked: { kind: 'note' | 'group' | 'bubble'; id: string } | null = null;
let touchHoldTimer: ReturnType<typeof setTimeout> | undefined;
function clearTouchHold() {
  if (touchHoldTimer !== undefined) { clearTimeout(touchHoldTimer); touchHoldTimer = undefined; }
}
function setTouchPicked(next: typeof touchPicked) {
  if (touchPicked?.kind === next?.kind && touchPicked?.id === next?.id) return;
  touchPicked = next;
  invalidate();
}
let hoveredLinkNoteId: string | null = null;
let cursor = '';
let frame = 0;
let documentHidden = false;
let pendingViewport: Viewport | undefined;
let cameraReport: ReturnType<typeof setTimeout> | undefined;
/** A camera command in flight, eased as the DOM board does. */
let glide: { from: Camera; to: Camera; start: number; persist: boolean } | undefined;
/** Touch pan momentum decay in worker space: zero main-thread React renders until settled. */
let panInertia: { vx: number; vy: number; lastTime: number } | undefined;
let wheeling = false;
let interactive = true;
let placementsDirty = true;
let placedCameraKey: string | undefined;
function syncWorldCamera() {
  if (!bitmapMode) return;
  const cameraKey = `${camera.x},${camera.y},${camera.scale}`;
  if (placedCameraKey !== cameraKey) {
    placedCameraKey = cameraKey;
    post({ kind: 'world-camera', camera });
  }
}
/** Blurred backdrops by name, each redrawn only when what lies under it changes:
 * `world` under the chrome's glass, `board` under an open note's scrim, `chat`
 * under the conversation's glass. */
const backdrops = new Map<string, { texture: WebGLTexture; geometry: string; content: string; at: number }>();
/** Bumped by messages: `world` when the board's layout changes, the others when a layer's pictures repaint. */
const revision = { world: 0, pictures: 0, chrome: 0, detail: 0 };
/** A repaint alone (a live card, a hover) refreshes a blurred backdrop at most this often. */
const BACKDROP_CONTENT_INTERVAL = 100;
let backdropRefresh: ReturnType<typeof setTimeout> | undefined;
/** Connection polylines as last drawn, in screen space, for tapping. */
let drawnLines: Array<{ id: string; points: Point[] }> = [];
const GLIDE_DURATION = 340;
const MIN_GROUP = { width: 220, height: 160 };
/** Cards whose live view changed, read back once they settle and at most every
 * SNAPSHOT_INTERVAL, so the page can keep their last look. */
const snapshotDue = new Map<string, ReturnType<typeof setTimeout>>();
const snapshotAt = new Map<string, number>();
const SNAPSHOT_SETTLE = 1500, SNAPSHOT_INTERVAL = 10_000;
/** Diagnostics: intervals between consecutive frames while anything moves. */
const intervals: number[] = [];
const frameTimings: Array<{ at: number; interval: number; cpu: number }> = [];
const events: Array<{ at: number; kind: string; ms?: number; detail?: string }> = [];
const trace = (kind: string, ms?: number, detail?: string) => { events.push({ at: Math.round(now()), kind, ms: ms && Math.round(ms * 10) / 10, detail }); if (events.length > 200) events.shift(); };
let lastMotionFrame: number | undefined;
let lastFrameAnimated = false;
let frameRequestedAt: number | undefined;
const cadenceSamples: number[] = [];
let estimatedRefreshHz = 60;
let ignoreJankUntil = 0;
const pendingJanks: WorkerPerfJank[] = [];
let lastJankFlush = 0;
const WORKER_TRACE_KINDS = new Set<string>(['upload', 'backdrop', 'snapshot', 'chat-switch', 'detail', 'card-colour-error']);

function updateRefreshEstimate(interval: number) {
  if (cadenceSamples.length >= 24 || interval < 4 || interval > 22) return;
  cadenceSamples.push(interval);
  if (cadenceSamples.length < 12) return;
  const sorted = [...cadenceSamples].sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)]!;
  estimatedRefreshHz = median < 9.5 ? 120 : median < 12.5 ? 90 : median < 14.5 ? 75 : 60;
}

function collectActiveMotions(): PerfJankMotion[] {
  const motions: PerfJankMotion[] = [];
  if (touchPinch.claimed || wheeling) motions.push('zoom');
  if (gesture?.moved) {
    if (gesture.kind === 'pan') motions.push('pan');
    else if (gesture.kind === 'note') motions.push('drag-card');
    else if (gesture.kind === 'group') motions.push('drag-group');
    else if (gesture.kind === 'bubble') motions.push('drag-bubble');
    else if (gesture.kind === 'group-resize') motions.push('resize-group');
    else if (gesture.kind === 'link' || gesture.kind === 'draw') motions.push('link-draw');
  }
  if (panInertia) motions.push('inertia');
  if (glide) motions.push('glide');
  if (detail?.transition) motions.push('detail-transition');
  if (chatFlight && !chatFlight.landed) motions.push('chat-flight');
  if (chatSwitch) motions.push('chat-switch');
  if (chatExit && chatExit.phase !== 'parked') motions.push('chat-exit');
  if ((chatWash && !chatWash.finished) || washHandoff.current) motions.push('chat-wash');
  if (chatArrivals.size > 0) motions.push('chat-arrival');
  return motions.slice(0, 6);
}

function sanitizeTraceDetail(kind: string, detail?: string): string | undefined {
  if (!detail || kind === 'card-colour-error') return undefined;
  let cleaned = detail;
  if (kind === 'snapshot') cleaned = detail.replace(/^[A-Za-z0-9_-]+\s+/, '');
  else if (kind === 'chat-switch') cleaned = detail.split(' ', 1)[0] ?? '';
  cleaned = cleaned.replace(/[^A-Za-z0-9 ._:/-]/g, '').slice(0, 48).trim();
  return cleaned || undefined;
}

function recentWorkerEvents(frameTime: number): PerfJankWorkerEvent[] {
  const out: PerfJankWorkerEvent[] = [];
  for (let i = events.length - 1; i >= 0 && out.length < 8; i--) {
    const entry = events[i]!;
    const dtMs = Math.round((entry.at - frameTime) * 10) / 10;
    if (dtMs < -500) break;
    if (dtMs > 50 || !WORKER_TRACE_KINDS.has(entry.kind)) continue;
    const detail = sanitizeTraceDetail(entry.kind, entry.detail);
    out.push({
      kind: entry.kind as PerfJankWorkerEventKind,
      dtMs,
      ...(entry.ms !== undefined ? { ms: entry.ms } : {}),
      ...(detail ? { detail } : {}),
    });
  }
  return out.reverse();
}

function flushPendingJanks(time: number, force = false) {
  if (!pendingJanks.length) return;
  if (!force && pendingJanks.length < 16 && time - lastJankFlush < 2000) return;
  lastJankFlush = time;
  post({ kind: 'perf-jank', samples: pendingJanks.splice(0) });
}
const now = () => performance.now();
const post = (message: FromPresenter) => self.postMessage(message);
const key = (id: string, role: SurfaceRole) => `${id}:${role}`;
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
/** The share of the flight over which the card gives way to the panel, and back. */
const CARD_HANDOFF = 0.25;

/** The card's own colour, from points just inside its edges; none for a see-through card. */
function cardFill(noteId: string): WebGLTexture | undefined {
  const picture = pictures.get(key(noteId, 'card')), { width, height } = picture?.pixels ?? { width: 0, height: 0 };
  if (!compositor || !picture || width < 8 || height < 8) return;
  const margin = -picture.rect.x * width / picture.rect.width, inner = Math.min(width, height) - 2 * margin;
  const inset = Math.round(margin + inner * 0.12);
  const points = [{ x: Math.round(width / 2), y: inset }, { x: Math.round(width / 2), y: height - inset },
    { x: inset, y: Math.round(height / 2) }, { x: width - inset, y: Math.round(height / 2) }];
  try { return compositor.cardColor(picture.still ?? picture.texture, width, height, points); }
  catch (error) {
    // The launch colour is decorative. If its GPU pass fails, the note still
    // opens in the theme's paper colour and uses the normal title ink.
    trace('card-colour-error', undefined, String(error));
    return;
  }
}

const clamp01 = (value: number) => Math.max(0, Math.min(1, value));
const grow = (rect: Rect, by: number): Rect => ({ x: rect.x - by, y: rect.y - by, width: rect.width + by * 2, height: rect.height + by * 2 });
const offset = <T extends Rect>(rect: T, dx: number, dy: number): T => ({ ...rect, x: rect.x + dx, y: rect.y + dy });
/** A CSS box-shadow under `rect`, its lengths multiplied by `scale`. */
function boxShadow(draws: Draw[], rect: Rect, radius: number, layers: readonly ShadowLayer[], scale: number, opacity: number) {
  for (const layer of layers) {
    const sigma = layer.blur / 2 * scale, shape = offset(grow(rect, layer.spread * scale), layer.x * scale, layer.y * scale);
    draws.push({ kind: 2, rect: grow(shape, 3 * sigma + 1), clip: shape, opacity, radius: Math.max(0, radius + layer.spread * scale), color: layer.color, softness: sigma });
  }
}
const toScreen = (point: Point): Point => ({ x: camera.x + point.x * camera.scale, y: camera.y + point.y * camera.scale });

/** A card's picture reaches past the card by a margin (its hover controls and
 * shadow): its rect starts at minus that margin, in the card's own units. */
function noteRect(note: SceneNote): Rect {
  if (bitmapMode) return note;
  const card = pictures.get(key(note.id, 'card'));
  return { x: note.x, y: note.y, width: card ? card.rect.width + 2 * card.rect.x : note.width, height: card ? card.rect.height + 2 * card.rect.y : note.height };
}
/** Where a card's whole picture is drawn, margin included. */
function cardPictureRect(note: SceneNote, picture: Picture): Rect {
  return { x: note.x + picture.rect.x, y: note.y + picture.rect.y, width: picture.rect.width, height: picture.rect.height };
}
/** A conversation pill sits as its CSS anchors it: 22px left of its point, vertically centred. */
function bubbleRect(bubble: SceneBubble): Rect {
  if (bitmapMode && theme?.worldChrome && bubble.chrome) return bubbleSeat(bubble, Math.max(44, theme.worldChrome.touchHeight));
  const picture = pictures.get(key(bubble.id, 'bubble'));
  const width = picture ? picture.rect.width + 2 * picture.rect.x : 48, height = picture ? picture.rect.height + 2 * picture.rect.y : 48;
  return { x: bubble.x - 22, y: bubble.y - height / 2, width, height };
}
function cardScreenRect(noteId: string) {
  const note = notes.get(noteId);
  return note ? screenRect(noteRect(note), camera) : undefined;
}
function ordered() { return [...notes.values()].sort((a, b) => a.order - b.order); }
function hitNote(point: Point) {
  const list = ordered();
  for (let i = list.length - 1; i >= 0; i--) if (contains(screenRect(noteRect(list[i]!), camera), point)) return list[i];
}

/** Bitmap cards have no visible DOM link button: start the same gesture at the drawn edge dot. */
function hitLinkHandle(point: Point, pointerType?: string) {
  if (!bitmapMode || drawMode || detail || pointerType === 'touch') return;
  const top = hitNote(point);
  for (const note of ordered().reverse()) {
    if (note.authoringLabel || (top && top.id !== note.id)) continue;
    if (linkHandleHit(screenRect(note, camera), camera.scale, point)) return note;
  }
}

function updateLinkHover(point: Point, pointerType?: string) {
  const handle = hitLinkHandle(point, pointerType);
  const note = bitmapMode && !drawMode && !detail && pointerType !== 'touch'
    ? handle ?? hitNote(point) : undefined;
  const next = note?.authoringLabel ? null : note?.id ?? null;
  setLinkHover(next);
  return handle;
}
function setLinkHover(noteId: string | null) {
  if (hoveredLinkNoteId === noteId) return;
  hoveredLinkNoteId = noteId;
  post({ kind: 'card-hover', noteId });
  invalidate();
}
function sameControl(pressed: NonNullable<Gesture['region']>, region: Pick<CardRegion, 'id' | 'controlKey'>, version?: string) {
  return region.controlKey ? region.controlKey === pressed.controlKey : region.id === pressed.id && version === pressed.version;
}

function cardRegion(note: SceneNote, point: Point, inactive = false) {
  const displayed = displayedCards.get(note.id);
  const picture = inactive ? inactiveCards.get(note.id) : displayed;
  if (inactive && (!displayed || displayed.texture !== picture?.texture)) return;
  if (!picture?.version || !picture.regions) return;
  const bounds = screenRect(note, camera);
  const local = { x: (point.x - bounds.x) * picture.rect.width / bounds.width, y: (point.y - bounds.y) * picture.rect.height / bounds.height };
  const region = picture.regions.find(region => contains(region, local));
  return region && { id: region.id, controlKey: region.controlKey, version: picture.version, point: local, inactive };
}

function drawBitmapCard(draws: Draw[], note: SceneNote, picture: Picture | undefined, rect: Rect, radius: number, opacity: number) {
  if (!picture?.bare) draws.push({ kind: 1, rect, clip: rect, opacity, radius, color: theme.paper });
  const pixels = picture ?? label(note, 'overview');
  const shown = picture ? rect : { ...rect, width: pixels.rect.width * rect.width / note.width, height: pixels.rect.height * rect.height / note.height };
  draws.push({ kind: 0, texture: pixels.texture, rect: shown, clip: rect, opacity, radius });
  if (note.authoringLabel) {
    const status = label(note, 'authoring'), scale = rect.width / note.width, height = status.rect.height * scale;
    draws.push({ kind: 0, texture: status.texture, rect: { ...rect, y: rect.y + (rect.height - height) / 2, height }, clip: rect, opacity, radius: 0 });
  }
}

function hitBubble(point: Point) { return worldChrome.bubbleOrder(bubbles.values()).reverse().find(bubble => bitmapMode && theme?.worldChrome && bubble.chrome ? worldChrome.hitBubble(bubble, camera, theme, point) : contains(screenRect(bubbleRect(bubble), camera), point)); }
function pose(time: number) { return detail?.transition ? sampleTransition(detail.transition, time) : detail?.settled; }

function invalidate() {
  if (!documentHidden && !frame && compositor) {
    frameRequestedAt = now();
    frame = self.requestAnimationFrame(draw);
  }
}

function reportCamera() {
  clearTimeout(cameraReport);
  // The page persists the camera after the gesture, not once per frame.
  wheeling = true;
  cameraReport = setTimeout(() => { wheeling = false; post({ kind: 'camera', camera, persist: true }); updateInteractive(); }, 160);
}

/** World DOM matches the pictures only while nothing moves. */
function updateInteractive() {
  // A stationary press must keep its picture version actionable until release.
  const next = !(bitmapMode ? gesture?.moved || touchPinch.claimed : gesture || touchPinch.claimed) && !glide && !panInertia && !wheeling && !detail?.transition;
  if (next !== interactive) { interactive = next; placementsDirty ||= next; post({ kind: 'interactive', interactive }); }
}

function sampleGlide(time: number) {
  if (!glide) return;
  const t = Math.min(1, (time - glide.start) / GLIDE_DURATION), eased = 1 - Math.pow(1 - t, 3);
  camera = { scale: glide.from.scale * Math.pow(glide.to.scale / glide.from.scale, eased),
    x: glide.from.x + (glide.to.x - glide.from.x) * eased, y: glide.from.y + (glide.to.y - glide.from.y) * eased };
  if (t < 1) return;
  camera = glide.to;
  post({ kind: 'camera', camera, persist: glide.persist });
  glide = undefined;
}

const PAN_INERTIA_TAU_MS = 280;
function samplePanInertia(time: number) {
  if (!panInertia) return;
  const dt = Math.min(48, Math.max(0, time - panInertia.lastTime));
  panInertia.lastTime = time;
  if (dt > 0) {
    const decay = Math.exp(-dt / PAN_INERTIA_TAU_MS);
    const avgFactor = PAN_INERTIA_TAU_MS * (1 - decay);
    camera = { ...camera, x: camera.x + panInertia.vx * avgFactor, y: camera.y + panInertia.vy * avgFactor };
    panInertia.vx *= decay;
    panInertia.vy *= decay;
  }
  if (Math.hypot(panInertia.vx, panInertia.vy) < 0.025) {
    panInertia = undefined;
    placementsDirty = true;
    post({ kind: 'camera', camera, persist: true });
  }
}

function setCursor(next: string) { if (next !== cursor) { cursor = next; post({ kind: 'cursor', cursor }); } }

function retarget(targetOpen: 0 | 1, time = now()) {
  if (!detail) return;
  const target = targetOpen ? detail.target : cardScreenRect(detail.noteId);
  if (!target) return;
  const from = pose(time) ?? restingPose(cardScreenRect(detail.noteId) ?? target, 0);
  detail.transition = transitionFrom(from, target, targetOpen, time, reducedMotion ? 1 : OPEN_DURATION);
  detail.settled = undefined;
  post({ kind: 'detail-phase', noteId: detail.noteId, phase: 'moving' });
  invalidate();
}


const centre = (rect: Rect): Point => ({ x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 });
function beginChatFlight(message: Extract<ToPresenter, { kind: 'chat-flight' }>, time: number) {
  const visible = displayedFlightContinuation(chatFlight, message.previousId, presentedFlight);
  const incoming = visible?.sample;
  if (incoming && chatFlight) flightExits.remember(chatFlight, time, incoming);
  const started = Number.isFinite(message.startedAt) ? message.startedAt - performance.timeOrigin : time;
  const launch = !incoming ? (message.launch && { ...message.launch, startTime: message.launch.startTime - performance.timeOrigin }) ?? (message.noteId && detail?.noteId === message.noteId
    ? cardLaunch(detail.transition, detail.launchAt, cardScreenRect(message.noteId), message.from, camera.scale, started) : undefined) : undefined;
  const destination = message.seatMotion?.from ?? message.to;
  const start = incoming ? time : launch?.startTime ?? time;
  const runningCarrier = Boolean(incoming && message.seatMotion?.replacement);
  // The predecessor may itself have interrupted a partially moved seat.
  // Reuse its rebased carrier instead of reconstructing from the stale DOM
  // layout endpoints sent while the replacement was staging.
  const carrier = runningCarrier && chatFlight?.runningCarrier && chatFlight.carrier ? { ...chatFlight.carrier }
    : message.seatMotion && flightCarrier(message.seatMotion.from, message.to, message.seatMotion.duration,
      runningCarrier ? message.seatMotion.startedAt - performance.timeOrigin : start);
  const origin = incoming ?? (launch?.points[0] || message.from);
  let source: FlightSample = incoming ?? { ...origin, vx: 0, vy: 0, scale: 1, vs: 0, age: 0 };
  if (incoming && visible && carrier && runningCarrier) {
    const shifted = carriedFlightSample(source, carrier, visible.at);
    source = { ...source, x: 2 * source.x - shifted.x, y: 2 * source.y - shifted.y };
  }
  const profile = visible ? visible.profile : flightProfile(source, centre(destination), viewport.width);
  const samples = flightSamples(source, centre(destination), profile, launch);
  const trailSource = launch ? samples[launch.points.length - 1]! : source;
  // Non-card WAAPI flights begin when their first frame is presented, not at
  // the earlier click. Do not spend unseen trajectory while GPU capture is
  // still pending. A card-carried launch has its own shared timeline.
  // Both DOM WAAPI tracks start on the first presented frame. Start the
  // carrier alongside the non-card flight so the first picture is still at
  // its source, even if capture took longer than a frame.
  chatFlight = { id: message.id, samples, profile, start, segment: message.segment, angle: Math.atan2(trailSource.vy, trailSource.vx), landed: false, awaitingFirstFrame: !launch, runningCarrier, carrier };
  pendingFlightChat = { id: message.id, reveal: message.reveal };
}
function retargetChatFlight(destination: Rect, segment: number, time: number) {
  if (!chatFlight) return;
  const source = carriedFlightSample(flightSampleAt(chatFlight.samples, time - chatFlight.start), chatFlight.carrier, time);
  const path = flightSamples(source, centre(destination), chatFlight.profile);
  chatFlight.samples = path;
  chatFlight.start = time; chatFlight.segment = segment; chatFlight.landed = false; chatFlight.carrier = undefined;
}
/** How long before touchdown the host is told, to stage the picture its landing needs (capture and upload take about this long). */
const LANDING_LEAD = 220;
function drawChatFlight(draws: Draw[], time: number, full: Rect, landings: ChatFlight[]) {
  const flight = chatFlight;
  if (!flight) return false;
  if (flight.awaitingFirstFrame) { flight.start = time; if (flight.carrier && !flight.runningCarrier) flight.carrier.start = time; }
  const base = carriedFlightSample(flightSampleAt(flight.samples, time - flight.start), flight.carrier, time);
  const sample = flight.landed && chatExit ? { ...base, y: base.y + chatExitOffset(time) } : base;
  const trail = trailPose(sample, flight.angle); flight.angle = trail.angle;
  const identity = pictures.get(key('conversation', 'chat-identity'));
  const tail = pictures.get(key('conversation', 'chat-tail'));
  const stretch = trail.stretch, scale = sample.scale;
  // The small arrival picture replaces the landed circle in the same frame;
  // drawing both makes the tag pulse when their antialiasing differs.
  const arriving = flight.landed && chatArrivals.size > 0;
  if (tail && stretch > 0 && !arriving) {
    const width = tail.rect.width * scale * stretch, height = tail.rect.height * scale * trail.height;
    const rect = { x: sample.x - width, y: sample.y - height / 2, width, height };
    draws.push({ kind: 0, texture: tail.texture, rect, clip: full, opacity: trail.opacity, radius: 0, rotation: flight.angle, pivot: [sample.x, sample.y] });
  }
  if (identity && !arriving) {
    const width = identity.rect.width * scale, height = identity.rect.height * scale;
    const rect = { x: sample.x - width / 2, y: sample.y - height / 2, width, height };
    draws.push({ kind: 0, texture: identity.texture, rect, clip: full, opacity: 1, radius: 0 });
    nextPresentedFlight = { id: flight.id, sample, profile: flight.profile, at: time };
  }
  const switchDone = chatLandingReady(time, chatSwitch, chatExit);
  const remaining = (flight.samples.length - 1) * FLIGHT_SAMPLE_MS - (time - flight.start);
  if (!flight.landed && !flight.announced && pendingFlightChat?.id !== flight.id && switchDone && remaining <= LANDING_LEAD) {
    flight.announced = true; post({ kind: 'chat-flight-landing', id: flight.id, segment: flight.segment });
  }
  if (!flight.landed && pendingFlightChat?.id !== flight.id && switchDone && time - flight.start >= (flight.samples.length - 1) * FLIGHT_SAMPLE_MS) {
    landings.push(flight);
  }
  return !flight.landed;
}

/** Outgoing capsules remain independent of the frozen chat snapshot. */
function drawChatTags(draws: Draw[], time: number, full: Rect) {
  let animating = false;
  for (const tag of chatTags.values()) {
    const elapsed = Math.max(0, time - tag.start), duration = tag.flying && !tag.destination ? IDENTITY_FLIGHT_EXIT_DURATION : IDENTITY_EXIT_DURATION;
    if (elapsed >= duration) { chatTags.delete(tag.id); retiredTags.add(tag.id); drop(tag.id, 'chat-tag'); post({ kind: 'chat-tag-end', id: tag.id }); continue; }
    const picture = pictures.get(key(tag.id, 'chat-tag'));
    if (picture) {
      const from = { x: tag.rect.x + tag.pivot.x, y: tag.rect.y + tag.pivot.y };
      const pose = tag.destination ? identityReturnPoseAt(elapsed, from, tag.destination) : identityExitPoseAt(elapsed, tag.flying);
      const { scale, opacity: alpha, x: dx, y: dy } = pose;
      const pivot = { x: tag.rect.x + tag.pivot.x + dx, y: tag.rect.y + tag.pivot.y + dy };
      const rect = { x: pivot.x - tag.pivot.x * scale, y: pivot.y - tag.pivot.y * scale, width: tag.rect.width * scale, height: tag.rect.height * scale };
      draws.push({ kind: 0, texture: picture.texture, rect, clip: full, opacity: alpha, radius: 0,
        rotation: pose.rotation * Math.PI / 180, pivot: [pivot.x, pivot.y] });
    }
    animating = true;
  }
  return animating;
}

function appendChatArrival(draws: Draw[], arrival: ChatArrival, time: number, opacity: number) {
    const plane = pictures.get(key(arrival.id, 'chat-arrival-plane'));
    const content = pictures.get(key(arrival.id, 'chat-arrival-content'));
    const elapsed = Math.max(0, time - arrival.start), pose = chatArrivalPose(arrival.trajectory, elapsed), rect = arrival.rect;
    if (plane && opacity > 0) draws.push({ kind: 0, texture: plane.texture, rect: offset(rect, pose.plane, 0), clip: rect, opacity, radius: Math.min(rect.width, rect.height) / 2 });
    if (content) {
      const circle = { ...arrival.circle, x: rect.x + arrival.circle.x, y: rect.y + arrival.circle.y };
      draws.push({ kind: 0, texture: content.texture, rect, clip: circle, opacity, radius: 0 });
      const left = Math.max(arrival.circle.x + arrival.circle.width, arrival.label.x - 12);
      const labelClip = { x: rect.x + left, y: rect.y, width: Math.max(0, rect.width - left), height: rect.height };
      draws.push({ kind: 0, texture: content.texture, rect: offset(rect, pose.label, 0), clip: labelClip, opacity: pose.alpha * opacity, radius: 0 });
    }
}

function drawChatArrival(draws: Draw[], time: number, completed: ChatArrival[]) {
  let animating = false;
  const first = draws.length;
  const chat = [...pictures].find(([id]) => id.endsWith(':chat'))?.[1];
  const revealing = Boolean(chatFlight?.reveal && time - chatFlight.reveal.start < 300);
  const obscured = Boolean(chatSwitch || chatExit || transitionCarry.current || revealing || chatWash);
  for (const arrival of chatArrivals.values()) {
    const elapsed = Math.max(0, time - arrival.start);
    const opacity = arrivalHandoffOpacity(chat?.chatCapture, arrival.handoffCapture, obscured, washHandoff.progress(time));
    if (!mixedArrivals.has(arrival.id)) appendChatArrival(draws, arrival, time, opacity);
    if (elapsed >= TAG_ARRIVAL_DURATION && !arrival.ended) completed.push(arrival);
    animating ||= !arrival.ended;
  }
  const shift = chatExitOffset(time);
  if (shift) for (let i = first; i < draws.length; i++) {
    const draw = draws[i]!;
    draw.rect = offset(draw.rect, 0, shift); draw.clip = offset(draw.clip, 0, shift);
  }
  return animating;
}

function noteBoxes(): Map<string, Rect> {
  const map = new Map<string, Rect>();
  for (const [id, note] of notes) map.set(id, noteRect(note));
  return map;
}

function relationSegments(relation: SceneRelation, boxMap: ReadonlyMap<string, Rect>) {
  return connectionChainSegments({
    nodeIds: relation.nodeIds,
    status: relation.tone === 'running' ? 'running' : relation.tone === 'failed' ? 'failed' : relation.tone === 'needs-input' ? 'needs-input' : 'idle',
    subscribedNodeIds: relation.subscribedNodeIds,
    activeSourceNodeIds: relation.activeSourceNodeIds,
    activeTargetNodeIds: relation.activeTargetNodeIds,
    activeFlow: relation.activeFlow,
  }, boxMap, { hideIdleSegments: relation.hideIdleSegments });
}

function drawArrowhead(draws: Draw[], end: Point, before: Point, radius: number, style: PresenterTheme['lines'][keyof PresenterTheme['lines']]) {
  const angle = Math.atan2(end.y - before.y, end.x - before.x);
  for (const turn of [Math.PI * 0.82, -Math.PI * 0.82]) {
    const tip = { x: end.x + Math.cos(angle + turn) * 7, y: end.y + Math.sin(angle + turn) * 7 };
    draws.push({ kind: 4, rect: { x: Math.min(end.x, tip.x) - 2, y: Math.min(end.y, tip.y) - 2, width: Math.abs(tip.x - end.x) + 4, height: Math.abs(tip.y - end.y) + 4 },
      clip: { x: end.x, y: end.y, width: tip.x, height: tip.y }, radius, opacity: style.opacity, color: style.color });
  }
}

/** Each relation as card-to-card cubic segments, sampled in screen space. */
function relationLines() {
  if (!relations.length) return [];
  const boxMap = noteBoxes();
  const lines: Array<{ relation: SceneRelation; points: Point[]; flowing: boolean; arrowStart: boolean; arrowEnd: boolean }> = [];
  const padding = 8 + Math.max(...Object.values(theme.lines).map(style => style.width / 2));
  for (const relation of relations) {
    for (const segment of relationSegments(relation, boxMap)) {
      const curve = connectionCurve(segment.from, segment.to);
      // A cubic stays inside its control-point hull. Cull only a hull wholly
      // outside the viewport, keeping crossings with both endpoints offscreen.
      // Hidden running links must not keep the entire desktop requesting frames.
      const hull = [curve.start, curve.control1, curve.control2, curve.end].map(toScreen);
      if (hull.every(point => point.x < -padding) || hull.every(point => point.x > viewport.width + padding)
        || hull.every(point => point.y < -padding) || hull.every(point => point.y > viewport.height + padding)) continue;
      const points: Point[] = [];
      for (let step = 0; step <= 24; step++) {
        const t = step / 24, a = (1 - t) ** 3, b = 3 * (1 - t) ** 2 * t, c = 3 * (1 - t) * t ** 2, d = t ** 3;
        points.push(toScreen({ x: a * curve.start.x + b * curve.control1.x + c * curve.control2.x + d * curve.end.x,
          y: a * curve.start.y + b * curve.control1.y + c * curve.control2.y + d * curve.end.y }));
      }
      lines.push({ relation, points, flowing: segment.flowing, arrowStart: segment.arrowStart, arrowEnd: segment.arrowEnd });
    }
  }
  return lines;
}

/** Strokes every visible relation; true while a running one keeps flowing. */
function drawLines(draws: Draw[], time: number) {
  const lines = relationLines();
  drawnLines = lines.map(({ relation, points }) => ({ id: relation.id, points }));
  let flowing = false;
  for (const { relation, points, flowing: segmentFlowing, arrowStart, arrowEnd } of lines) {
    const segTone = relation.tone === 'running' && !segmentFlowing ? (relation.enabled === false ? 'disabled' : 'enabled') : relation.tone;
    const style = relation.selected ? theme.lines.selected : theme.lines[segTone];
    const radius = style.width / 2, running = segmentFlowing && !reducedMotion;
    flowing ||= running;
    // The DOM line's dashes flow 16px every 0.9s while the segment runs.
    stroke(draws, points, style, running ? -(time / 900) * 16 : 0);
    if (arrowStart) drawArrowhead(draws, points[0]!, points[2] ?? points.at(-1)!, radius, style);
    if (arrowEnd) drawArrowhead(draws, points.at(-1)!, points.at(-3) ?? points[0]!, radius, style);
  }
  return flowing;
}

/** World position of a relation's label pill, as the DOM overlay places it. */
function markerRect(relation: SceneRelation): Rect | undefined {
  const boxMap = noteBoxes();
  const segments = relationSegments(relation, boxMap);
  const picture = pictures.get(key(relation.id, 'marker'));
  if (!segments.length || (!picture && !bitmapMode)) return;
  const centre = connectionSegmentsMarker(segments, [...boxMap.values()], relation.markerWidth);
  // The picture path leaves the standard marker SVG in the DOM.
  const { width, height } = picture?.rect ?? { width: relation.markerWidth + 8, height: 30 };
  return { x: centre.x - width / 2, y: centre.y - height / 2, width, height };
}

function placements(worldSpace = false): Placement[] {
  const place = (id: string, role: SurfaceRole, world: Point): Placement =>
    worldSpace ? { id, role, x: world.x, y: world.y, scale: 1 } : { id, role, ...toScreen(world), scale: camera.scale };
  return [
    ...[...groups.values()].map(group => place(group.id, 'group', group)),
    ...[...bubbles.values()].map(bubble => place(bubble.id, 'bubble', bubbleRect(bubble))),
    ...relations.flatMap(relation => { const rect = markerRect(relation); return rect ? [place(relation.id, 'marker', rect)] : []; }),
    ...(draft ? [place('draft', 'draft', draft)] : []),
  ];
}

const toWorld = (point: Point): Point => ({ x: (point.x - camera.x) / camera.scale, y: (point.y - camera.y) / camera.scale });
function drawnRect(from: Point, to: Point): Rect {
  const a = toWorld(from), b = toWorld(to);
  return { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), width: Math.abs(b.x - a.x), height: Math.abs(b.y - a.y) };
}

/** A polyline in screen space, stroked like a connection. */
function stroke(draws: Draw[], points: Point[], style: PresenterTheme['lines'][keyof PresenterTheme['lines']], phase = 0) {
  const radius = style.width / 2;
  let along = 0;
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1]!, b = points[i]!;
    draws.push({ kind: 4, rect: { x: Math.min(a.x, b.x) - radius - 1, y: Math.min(a.y, b.y) - radius - 1, width: Math.abs(b.x - a.x) + radius * 2 + 2, height: Math.abs(b.y - a.y) + radius * 2 + 2 },
      clip: { x: a.x, y: a.y, width: b.x, height: b.y }, radius, opacity: style.opacity, color: style.color,
      pattern: style.dash ? [style.dash[0], style.dash[1], phase, along] : undefined });
    along += Math.hypot(b.x - a.x, b.y - a.y);
  }
}

/** The live previews of a link being dragged and a range being drawn. */
function drawGesturePreview(draws: Draw[]) {
  if (gesture?.kind === 'link' && gesture.id) {
    const from = notes.get(gesture.id), target = gesture.linkTarget ? notes.get(gesture.linkTarget) : undefined;
    if (!from) return;
    const pointer = toWorld(gesture.current);
    const curve = connectionCurve(noteRect(from), target ? noteRect(target) : { x: pointer.x, y: pointer.y, width: 0, height: 0 });
    const points = Array.from({ length: 25 }, (_, step) => {
      const t = step / 24, a = (1 - t) ** 3, b = 3 * (1 - t) ** 2 * t, c = 3 * (1 - t) * t ** 2, d = t ** 3;
      return toScreen({ x: a * curve.start.x + b * curve.control1.x + c * curve.control2.x + d * curve.end.x, y: a * curve.start.y + b * curve.control1.y + c * curve.control2.y + d * curve.end.y });
    });
    stroke(draws, points, theme.lines.link);
    // The target's focus outline sits outside its card, beyond its picture.
    if (target) {
      const ring = grow(screenRect(noteRect(target), camera), 3 + theme.ring.width / 2);
      draws.push({ kind: 5, rect: grow(ring, theme.ring.width), clip: ring, opacity: 1, radius: theme.cardRadius * camera.scale + 3, color: theme.ring.color, softness: theme.ring.width });
    }
  }
  if (gesture?.kind === 'draw' && gesture.moved) {
    const rect = screenRect(drawnRect(gesture.start, gesture.current), camera), accent = theme.lines.selected.color;
    draws.push({ kind: 1, rect, clip: rect, opacity: 0.08, radius: theme.cardRadius * camera.scale, color: accent });
    const corners = [{ x: rect.x, y: rect.y }, { x: rect.x + rect.width, y: rect.y }, { x: rect.x + rect.width, y: rect.y + rect.height }, { x: rect.x, y: rect.y + rect.height }];
    stroke(draws, [...corners, corners[0]!], { ...theme.lines.selected, dash: [6, 5], opacity: 0.9 });
  }
}

/** Redrawn at once when what lies beneath moves (`geometry`); when it only repaints
 * (`content`), at most every BACKDROP_CONTENT_INTERVAL, the blur hiding the lag. */
function blurred(name: string, geometry: string, content: string, draws: readonly Draw[], first = 0) {
  const cached = backdrops.get(name), time = now();
  if (cached?.geometry === geometry && cached.content === content) return cached.texture;
  if (cached?.geometry === geometry && time - cached.at < BACKDROP_CONTENT_INTERVAL) {
    backdropRefresh ??= setTimeout(() => { backdropRefresh = undefined; invalidate(); }, BACKDROP_CONTENT_INTERVAL - (time - cached.at));
    return cached.texture;
  }
  const filter = name === 'composer' ? theme?.composerFilter : name === 'scrim' ? theme?.scrimFilter : undefined;
  const texture = compositor!.backdrop(name, theme!.surface, first ? draws.slice(first) : draws, filter);
  backdrops.set(name, { texture, geometry, content, at: time }); trace('backdrop', undefined, name);
  return texture;
}

function transitionBlend(previous: WebGLTexture, next: WebGLTexture, progress: number): Draw {
  const rect = { x: 0, y: 0, width: viewport.width, height: viewport.height };
  return { kind: 11, texture: previous, mask: next, rect, clip: rect, opacity: 1, radius: 0, flip: true, pattern: [progress, 0, 0, 0] };
}

/** Carry precisely the last visible switch frame across rapid replacement. */
function interruptChatSwitch() {
  if (!compositor || !chatSwitch) return;
  transitionCarry.clear();
  if (lastSwitchFrame.current) {
    transitionCarry.replace(takeSwitchFrame());
  } else {
    const entry = chatPictures.previous.entries().next().value;
    if (entry) { chatPictures.previous.delete(entry[0]); transitionCarry.replace(entry[1]); }
  }
  chatSwitch = undefined; clearSwitchFrame();
}

function releaseTransitionCarry() { transitionCarry.clear(); }

function useTransitionCarry() {
  if (!transitionCarry.current) return;
  const entry = [...pictures.keys()].find(id => id.endsWith(':chat'));
  if (!entry) { releaseTransitionCarry(); return; }
  chatPictures.releasePrevious();
  chatPictures.previous.set(entry, transitionCarry.take()!);
}

/** Full-viewport layers: the chrome under an open note, the conversation over it.
 * A picture only sees itself, so CSS glass in it cannot blur the board; the
 * blurred layers beneath show wherever the picture is not transparent. */
function overlay(draws: Draw[], role: 'chrome' | 'chat', geometry: string, content: string, time: number) {
  const layers = [...pictures].filter(([id]) => id.endsWith(`:${role}`));
  if (role === 'chat' && (chatSwitch || transitionCarry.current || !washHandoff.current)) arrivalGroups.clear();
  if (!layers.length) { if (role === 'chat') { chatPictures.releasePrevious(); arrivalGroups.clear(); } return; }
  // A parked chat contributes no pixels. Its next visible frame will ask for
  // the backdrop using the current scene keys, including changes made here.
  if (role === 'chat' && chatExit?.phase === 'parked') { arrivalGroups.clear(); return; }
  const name = role === 'chrome' ? 'world' : 'chat', backdrop = blurred(name, geometry, content, draws), sharp = compositor!.sharp(name);
  const reveal = role === 'chat' ? chatFlight?.reveal : undefined;
  const progress = reveal ? smooth(clamp01((time - reveal.start) / 300)) : 1;
  const bounds = reveal && progress < 1 ? { x: 0, y: Math.max(0, (reveal.rect.y + reveal.rect.height) * (1 - progress)), width: viewport.width, height: viewport.height } : undefined;
  const cutout = reveal && progress < 1 ? composerCutout(layers[0]?.[1].composer, [...chatPictures.previous.values()].map(picture => picture.composer)) : undefined;
  const drawLayer = (picture: Picture, opacity: number, offsetY = 0, clipBounds?: Rect, wash?: ActiveChatWash, exclude?: Rect) => {
    const clip = { x: 0, y: 0, width: viewport.width, height: viewport.height };
    const rect = offset(picture.rect, 0, offsetY);
    if (picture.flattened) {
      draws.push({ kind: 0, texture: picture.texture, rect, clip, opacity, radius: 0, bounds: clipBounds, exclude, flip: true });
      return;
    }
    // Fading the backdrop and picture separately leaks the board through their
    // intermediate source-over blend. Composite them first, then fade once.
    const glass = theme!.liquid && sharp && picture.glass?.length === 1 ? picture.glass[0] : undefined;
    if (!wash && opacity < 1 && (!theme!.liquid || !sharp || (picture.glass?.length ?? 0) <= 1)) {
      const liquid = glass && sharp ? { rect: offset(glass, 0, offsetY), radius: glass.radius, softness: Math.min(glass.width, glass.height) * .45, sharp } : undefined;
      draws.push({ kind: liquid ? 10 : 9, texture: picture.texture, mask: backdrop, rect, clip, opacity, radius: 0, bounds: clipBounds, exclude,
        color: theme!.popoverShadow[0]?.color ?? [0, 0, 0, .12], liquid });
      return;
    }
    draws.push({ kind: 6, texture: backdrop, mask: picture.texture, rect, clip, opacity, radius: 0, bounds: clipBounds, exclude });
    if (theme!.liquid && sharp) for (const shape of picture.glass ?? []) {
      const bend = Math.min(shape.width, shape.height) * 0.45, shifted = offset(shape, 0, offsetY);
      draws.push({ kind: 7, texture: sharp, mask: backdrop, rect: grow(shifted, 24), clip: shifted, opacity, radius: shape.radius, bounds: clipBounds, exclude,
        color: theme!.popoverShadow[0]?.color ?? [0, 0, 0, 0.12], softness: bend });
    }
    // The worker's wash stays beneath the chat picture and its live controls.
    if (wash) {
      const moved = shiftedChatWash(wash, offsetY);
      const washRect = moved.rect, center = moved.center, waveRect = moved.waveRect;
      const pose = chatWashPose(washRect, center, time - wash.start, wash.duration, waveRect);
      if (wash.material) {
        // The capture has a hole in the opaque dome and no composer fill.
        // Rebuild the DOM stack: dome, glass, old tint fading, then new disc.
        if (wash.material.backdrop) {
          const peek = moved.material?.peek;
          draws.push({ kind: 12, texture: backdrop, rect: clip, clip: washRect, radius: wash.radius, opacity, bounds: clipBounds, exclude, flip: true,
            color: peek?.color ?? [0, 0, 0, 0], color2: [0, 0, 0, peek?.opacity ?? 0],
            pattern: peek ? [peek.rect.x, peek.rect.y, peek.rect.width, peek.rect.height] : [0, 0, 0, 0] });
        }
        draws.push({ kind: 1, rect: washRect, clip: washRect, radius: 0, color: wash.material.base, opacity, bounds: clipBounds, exclude });
        draws.push({ kind: 1, rect: washRect, clip: washRect, radius: wash.radius, color: wash.material.glass, opacity, bounds: clipBounds, exclude });
        draws.push({ kind: 1, rect: washRect, clip: washRect, radius: wash.radius, color: wash.from, opacity: opacity * (1 - pose.scale), bounds: clipBounds, exclude });
        draws.push({ kind: 8, rect: washRect, clip: washRect, radius: wash.radius, color: [0, 0, 0, 0], color2: wash.to,
          opacity: opacity * (.5 + .5 * pose.scale), bounds: clipBounds, exclude, pattern: [center.x, center.y, pose.radius, pose.feather] });
      } else {
        draws.push({ kind: 8, rect: washRect, clip: washRect, radius: wash.radius, color: wash.from, color2: wash.to,
          opacity, bounds: clipBounds, exclude, pattern: [center.x, center.y, pose.radius, pose.feather] });
      }
    }
    draws.push({ kind: 0, texture: picture.texture, rect, clip, opacity, radius: 0, bounds: clipBounds, exclude });
  };
  if (role === 'chat' && chatExit) {
    const dy = chatExitOffset(time);
    const scene = draws.splice(0);
    let composer: Rect | undefined, composerSeat: GlassShape | undefined;
    // An interrupted presentation may still be showing its outgoing picture.
    // Its owned snapshot already contains the last displayed displacement, so
    // move it only by the exit's displacement since that frame.
    const visible = chatExit.carried && transitionCarry.current ? [transitionCarry.current] : layers.map(([, picture]) => picture);
    const offsetY = chatExit.carried && transitionCarry.current ? dy - (chatExit.base ?? 0) : dy;
    for (const picture of visible) {
      drawLayer(picture, 1, offsetY, undefined, chatExit.carried ? undefined : chatWash);
      if (picture.composer) composer = offset(picture.composer, 0, offsetY);
      if (picture.composerSeat) composerSeat = offset(picture.composerSeat, 0, offsetY);
    }
    const parts = draws.splice(0);
    draws.push(...scene, ...parts);
    nextSwitchDraws = { draws: parts, composer, composerSeat };
    return;
  }
  if (role === 'chat' && transitionCarry.current) {
    drawLayer(transitionCarry.current, 1);
    return;
  }
  if (role === 'chat' && chatSwitch) {
    const pose = chatSwitchPose(time - chatSwitch.start);
    const visible = pose.phase === 'exit' ? [...chatPictures.previous.values()] : layers.map(([, picture]) => picture);
    const scene = draws.splice(0);
    let composer: Rect | undefined, composerSeat: GlassShape | undefined;
    for (const picture of visible) {
      // The entire picture clears the viewport, including any messages above
      // the composer, before the other conversation can become visible.
      const distance = pose.phase === 'exit' && chatSwitch.exitDistance !== undefined
        ? chatSwitch.exitDistance : chatSlideDistance(viewport.height, picture.rect.y);
      const dy = distance * pose.offset;
      const wash = pose.phase === 'enter' ? chatWash : undefined;
      const handoff = pose.phase === 'enter' ? washHandoff.current : undefined;
      const handoffProgress = handoff ? washHandoff.progress(time) : 1;
      if (handoff && handoffProgress >= 1) washHandoff.clear(handoff.id);
      if (handoff && handoffProgress < 1) drawLayer(handoff.picture, 1, dy, undefined, handoff.wash);
      drawLayer(picture, handoffProgress, dy, undefined, wash);
      if (picture.composer) composer = offset(picture.composer, 0, dy);
      if (picture.composerSeat) composerSeat = offset(picture.composerSeat, 0, dy);
    }
    const parts = draws.splice(0);
    draws.push(...scene, ...parts);
    nextSwitchDraws = { draws: parts, composer, composerSeat };
    if (pose.done) {
      const finished = chatSwitch;
      trace('chat-switch', undefined, `end ${finished.id}`);
      chatSwitch = undefined; nextSwitchDraws = undefined; chatPictures.releasePrevious();
      finishedChatSwitch = finished;
    }
    return;
  }
  // Keep the composer and the prior chat visible as the new content opens.
  // The prepared picture is transparent outside the panel, so drawing it alone
  // at partial opacity would also fade the composer's existing surface away.
  if (role === 'chat' && progress < 1) for (const picture of chatPictures.previous.values())
    drawLayer(picture, 1, 0, undefined, undefined, cutout);
  if (role === 'chat' && progress >= 1 && chatPictures.previous.size) chatPictures.releasePrevious();
  const handoff = role === 'chat' ? washHandoff.current : undefined;
  const handoffProgress = handoff ? washHandoff.progress(time) : 1;
  const arrivals = handoff && handoffProgress < 1 && progress >= 1 && !cutout && !chatWash
    ? [...chatArrivals.values()].filter(arrival => arrivalHandoffMix(layers[0]?.[1].chatCapture, arrival.handoffCapture, false, handoffProgress) !== undefined)
    : [];
  if (handoff && arrivals.length) {
    if (compositor!.lost) arrivalGroups.clear();
    // Mix the two complete premultiplied pictures. Fading the old tag over a
    // partially drawn new tag exposes the board even when both are opaque.
    const scene = draws.splice(0);
    drawLayer(handoff.picture, 1, 0, undefined, handoff.wash);
    for (const arrival of arrivals) { appendChatArrival(draws, arrival, time, 1); mixedArrivals.add(arrival.id); }
    // Picture and backdrop records change even when uploads reuse their GL
    // textures. Include them so live content and scene changes redraw the mix.
    const inputs = [handoff.picture, handoff.wash, backdrops.get(name), theme, ...layers.map(([, picture]) => picture),
      ...arrivals.flatMap(arrival => [pictures.get(key(arrival.id, 'chat-arrival-plane')), pictures.get(key(arrival.id, 'chat-arrival-content'))])];
    const previous = draws.splice(0);
    const before = arrivalGroups.group('chat-arrival:previous', viewport, inputs, previous, () => compositor!.group('chat-arrival:previous', previous));
    for (const [, picture] of layers) drawLayer(picture, 1);
    const next = draws.splice(0);
    const after = arrivalGroups.group('chat-arrival:next', viewport, inputs, next, () => compositor!.group('chat-arrival:next', next));
    draws.push(...scene, transitionBlend(before, after, handoffProgress));
    return;
  }
  if (role === 'chat') arrivalGroups.clear();
  if (handoff && handoffProgress < 1) drawLayer(handoff.picture, 1, 0, undefined, handoff.wash);
  else if (handoff) washHandoff.clear(handoff.id);
  for (const [, picture] of layers) {
    drawLayer(picture, progress * handoffProgress, 0, bounds, role === 'chat' ? chatWash : undefined, cutout);
    if (cutout) drawLayer(picture, handoffProgress, 0, cutout, role === 'chat' ? chatWash : undefined);
  }
}

function draw() {
  frame = 0;
  const requestedAt = frameRequestedAt;
  frameRequestedAt = undefined;
  if (documentHidden || !compositor || !theme) return;
  nextSwitchDraws = undefined;
  nextPresentedFlight = undefined;
  mixedArrivals.clear();
  const time = now(), draws: Draw[] = [], landings: ChatFlight[] = [], completedArrivals: ChatArrival[] = [];
  // Captured surfaces can resume a stalled frame. A live iframe and its
  // shell share a wall clock: sample both at the elapsed time after a stall.
  const gap = lastMotionFrame === undefined ? 0 : time - lastMotionFrame;
  if (!bitmapMode && detail?.transition && gap > 50) {
    // A newly retargeted motion cannot be older than its start time.
    detail.transition.start += Math.max(0, Math.min(gap, time - detail.transition.start) - 1000 / 60);
  }
  sampleGlide(time);
  samplePanInertia(time);
  const activeCameraGesture = Boolean(gesture?.moved || touchPinch.claimed || panInertia || wheeling);
  const current = pose(time);
  const cardRadius = theme.cardRadius * camera.scale;
  const full = { x: 0, y: 0, width: viewport.width, height: viewport.height };
  const spacing = 40 * camera.scale;
  const grid: Draw = { kind: 3, rect: full, clip: { x: camera.x, y: camera.y, width: spacing, height: spacing }, opacity: 0.48, radius: camera.scale, color: theme.grid, softness: camera.scale };
  draws.push(grid);
  // One shared reduced backdrop, only when a visible group needs it. The
  // render never samples note pictures or captures the desktop per group.
  let frost: { sharp: WebGLTexture; blur: WebGLTexture } | undefined;
  let frostAttempted = false;
  for (const group of groups.values()) {
    // Picture-mode group DOM supplies native controls above the canvas.
    if (bitmapMode) {
      const rect = screenRect(group, camera), shadowPad = 20;
      if (rect.width <= 0 || rect.height <= 0 || rect.x >= full.width + shadowPad || rect.y >= full.height + shadowPad ||
        rect.x + rect.width <= -shadowPad || rect.y + rect.height <= -shadowPad) continue;
      if (!frostAttempted) {
        frostAttempted = true;
        try {
          const gridPhaseX = spacing > 0 ? Math.round((((camera.x % spacing) + spacing) % spacing) * 2) / 2 : 0;
          const gridPhaseY = spacing > 0 ? Math.round((((camera.y % spacing) + spacing) % spacing) * 2) / 2 : 0;
          const name = 'desktop-group-frost', key = `${viewport.width},${viewport.height},${viewport.dpr}|${activeCameraGesture ? 'moving' : `${gridPhaseX},${gridPhaseY}`},${camera.scale}|${theme.surface}|${theme.grid}`;
          let cached = backdrops.get(name);
          if ((!activeCameraGesture || !cached || !compositor.sharp(name)) && (cached?.geometry !== key || !compositor.sharp(name))) {
            const texture = compositor.backdrop(name, theme.surface, [grid], { blur: 5.5, saturation: 1 });
            cached = { texture, geometry: key, content: '', at: time }; backdrops.set(name, cached);
          }
          const sharp = compositor.sharp(name);
          if (sharp && cached) frost = { sharp, blur: cached.texture };
        } catch { /* A failed backdrop must leave group controls and the desk usable. */ }
      }
      if (frost) draws.push({ kind: 15, texture: frost.sharp, mask: frost.blur,
        rect: { x: rect.x - shadowPad, y: rect.y - shadowPad, width: rect.width + shadowPad * 2, height: rect.height + shadowPad * 2 },
        clip: rect, opacity: 1, radius: Math.min(24 * camera.scale, rect.width / 2, rect.height / 2),
        color: [0, 0, 0, 0.15], color2: [0.48, 0.49, 0.50, 0.035] });
      else draws.push({ kind: 1, rect, clip: rect, opacity: 1, radius: cardRadius, color: theme.groupFill });
      worldChrome.groupBorder(draws, group, camera, theme);
      continue;
    }
    const picture = pictures.get(key(group.id, 'group'));
    if (picture) draws.push({ kind: 0, texture: picture.texture, rect: screenRect(group, camera), clip: screenRect(group, camera), opacity: 1, radius: cardRadius });
  }
  const visibleCards = new Map<string, Picture>();
  const contentInFrame = new Set<string>();
  let phaseAfterFrame: Extract<FromPresenter, { kind: 'detail-phase' }> | undefined;
  let animating = drawLines(draws, time);
  const firstCard = draws.length;
  let pressFeedback: { index: number; draw: Draw } | undefined;
  for (const note of ordered()) {
    const status = cardStatuses.get(note.id);
    const picture = !status || status.kind === 'empty' ? pictures.get(key(note.id, 'card')) : undefined;
    if (current && detail?.noteId === note.id) { if (picture) picture.changedAt = undefined; continue; }
    if (bitmapMode) {
      const shown = screenRect(note, camera);
      if (shown.x >= full.width || shown.y >= full.height || shown.x + shown.width <= 0 || shown.y + shown.height <= 0) {
        if (picture) picture.changedAt = undefined;
        continue;
      }
      if (!picture?.bare) boxShadow(draws, shown, cardRadius, theme.cardShadow, camera.scale, 1);
      drawBitmapCard(draws, note, picture, shown, picture?.bare ? 0 : cardRadius, 1);
      if (picture) visibleCards.set(note.id, picture);
      if (!current && (picture?.usageContent || (!picture && note.staticContent && !cardStatuses.has(note.id))) && compactVisible(shown, full)) contentInFrame.add(note.id);
      const pressed = gesture?.region;
      if (picture && pressed && !gesture?.moved && gesture?.id === note.id) {
        const region = picture.regions?.find(item => sameControl(pressed, item, picture.version));
        if (region) pressFeedback = { index: draws.length, draw: { kind: 1, rect: { x: shown.x + region.x * shown.width / picture.rect.width,
          y: shown.y + region.y * shown.height / picture.rect.height, width: region.width * shown.width / picture.rect.width,
          height: region.height * shown.height / picture.rect.height }, clip: shown, radius: cardRadius, color: theme.ink, opacity: 0.1 } };
      }
      continue;
    }
    // The picture carries the card's own corners and shadow, as the page draws them.
    if (picture) { const shown = screenRect(cardPictureRect(note, picture), camera); draws.push({ kind: 0, texture: picture.texture, rect: shown, clip: shown, opacity: 1, radius: 0 }); continue; }
    const rect = screenRect(noteRect(note), camera);
    boxShadow(draws, rect, cardRadius, theme.cardShadow, camera.scale, 1);
    draws.push({ kind: 1, rect, clip: rect, opacity: 1, radius: cardRadius, color: theme.paper });
  }
  // Only the cards and their shadows lie on the desk colour beneath this glass.
  // Skip cross-context 2D OffscreenCanvas blit/drawImage readbacks during active pan/pinch/inertia;
  // refresh once on the resting frame when activeCameraGesture clears.
  const worldKey = `${revision.world}|${camera.x},${camera.y},${camera.scale}|${gesture?.moved ? `${gesture.current.x},${gesture.current.y}` : ''}`;
  if (composerBackdrop && theme.composerFilter && !activeCameraGesture) {
    const previous = backdrops.get('composer');
    try {
      blurred('composer', worldKey, String(revision.pictures), draws, firstCard);
      if (previous !== backdrops.get('composer')) {
        compositor.paintBackdrop('composer', composerBackdrop.context, composerBackdrop.peekContext);
        composerBackdropReady(true);
      }
    } catch {
      // The native material remains usable if its optional output is lost.
      composerBackdropReady(false);
    }
  }
  if (pressFeedback) draws.splice(pressFeedback.index, 0, pressFeedback.draw);
  // Highlight an armed or lifted touch target so the user sees when to release and drag.
  const activeTouchTarget = !detail && !drawMode
    ? (touchPicked ?? (gesture && !gesture.moved && gesture.pointerType === 'touch' && gesture.id
      && (gesture.kind === 'note' && !gesture.region || gesture.kind === 'group' || gesture.kind === 'bubble')
      && now() - gesture.startedAt >= TOUCH_LIFT_HOLD_MS ? { kind: gesture.kind, id: gesture.id } : null))
    : null;
  if (activeTouchTarget) {
    const targetBox = activeTouchTarget.kind === 'note' ? (() => { const n = notes.get(activeTouchTarget.id); return n ? screenRect(noteRect(n), camera) : undefined; })()
      : activeTouchTarget.kind === 'group' ? (() => { const g = groups.get(activeTouchTarget.id); return g ? screenRect(g, camera) : undefined; })()
      : (() => { const b = bubbles.get(activeTouchTarget.id); return b ? screenRect(bubbleRect(b), camera) : undefined; })();
    if (targetBox) {
      const ring = grow(targetBox, 3 + theme.ring.width / 2);
      const radius = activeTouchTarget.kind === 'bubble' ? ring.height / 2 : theme.cardRadius * camera.scale + 3;
      draws.push({ kind: 5, rect: grow(ring, theme.ring.width), clip: ring, opacity: 1, radius, color: theme.ring.color, softness: theme.ring.width });
    }
  }
  // The 12px dot matches the DOM board's hover-only handle, but is drawn with
  // the picture so it can be hit-tested by the worker rather than hidden DOM.
  if (bitmapMode && !gesture && !detail && !drawMode && hoveredLinkNoteId) {
    const note = notes.get(hoveredLinkNoteId);
    if (note && !note.authoringLabel) {
      const handle = linkHandleRect(screenRect(note, camera), camera.scale);
      draws.push({ kind: 1, rect: handle, clip: handle, radius: handle.width / 2, opacity: 1, color: theme.lines.link.color });
    }
  }
  if (bitmapMode) for (const group of groups.values()) worldChrome.group(draws, group, camera, theme, viewport.dpr, full);
  for (const relation of relations) {
    const rect = markerRect(relation);
    if (!rect) continue;
    if (bitmapMode && relation.label !== undefined) { worldChrome.marker(draws, relation, rect, camera, theme, viewport.dpr, full); continue; }
    const picture = pictures.get(key(relation.id, 'marker'));
    if (picture) { const shown = screenRect(rect, camera); draws.push({ kind: 0, texture: picture.texture, rect: shown, clip: shown, opacity: 1, radius: 0 }); }
  }
  if (draft) {
    const picture = pictures.get(key('draft', 'draft'));
    if (picture) { const shown = screenRect(draft, camera); draws.push({ kind: 0, texture: picture.texture, rect: shown, clip: shown, opacity: 1, radius: 0 }); }
  }
  drawGesturePreview(draws);
  let worldPulse = false;
  for (const bubble of worldChrome.bubbleOrder(bubbles.values())) {
    if (bitmapMode && bubble.chrome) {
      const activity = worldChrome.bubble(draws, bubble, camera, theme, viewport.dpr, full, time, reducedMotion, Boolean(gesture?.moved));
      if (!detail) { animating ||= activity.transition; worldPulse ||= activity.pulse; }
      continue;
    }
    const picture = pictures.get(key(bubble.id, 'bubble'));
    if (!picture) continue;
    const rect = bubbleRect(bubble), shown = screenRect({ ...picture.rect, x: rect.x + picture.rect.x, y: rect.y + picture.rect.y }, camera);
    draws.push({ kind: 0, texture: picture.texture, rect: shown, clip: shown, opacity: 1, radius: 0 });
  }
  overlay(draws, 'chrome', worldKey, `${revision.pictures}`, time);
  const boardContent = `${revision.pictures}|${revision.chrome}`;
  let scrimUpdated = false;
  if (detailBackdrop && theme.scrimFilter && (!activeCameraGesture || detail)) {
    const previous = backdrops.get('scrim');
    try {
      blurred('scrim', worldKey, boardContent, draws);
      if (previous !== backdrops.get('scrim')) {
        scrimUpdated = true;
        compositor.paintBackdrop('scrim', detailBackdrop.context);
        detailBackdropReady(true);
      }
    } catch {
      detailBackdropReady(false);
    }
  }
  if (sheetBackdrop && theme.sheetFilters && !activeCameraGesture) {
    const cached = backdrops.get('sheet'), at = now();
    try {
      if (cached?.geometry === worldKey && cached.content === boardContent) {
        /* unchanged */
      } else if (cached?.geometry === worldKey && at - cached.at < BACKDROP_CONTENT_INTERVAL) {
        backdropRefresh ??= setTimeout(() => { backdropRefresh = undefined; invalidate(); }, BACKDROP_CONTENT_INTERVAL - (at - cached.at));
      } else {
        const texture = compositor.sheetBackdrop('sheet', theme.surface, draws, theme.sheetFilters, scrimUpdated ? 'scrim' : undefined);
        backdrops.set('sheet', { texture, geometry: worldKey, content: boardContent, at }); trace('backdrop', undefined, 'sheet');
        compositor.paintBackdrop('sheet', sheetBackdrop.context);
        sheetBackdropReady(true);
      }
    } catch {
      sheetBackdropReady(false);
    }
  }
  let detailKey = '';
  if (detail && current) {
    const open = clamp01(current.open), shell = current.rect;
    const backdrop = blurred('board', worldKey, boardContent, draws);
    const card = cardScreenRect(detail.noteId), cardPicture = pictures.get(key(detail.noteId, 'card'));
    const chrome = pictures.get(key(detail.noteId, 'detail')), expanded = pictures.get(key(detail.noteId, 'expanded'));
    const { dx, dy, opacity: fade } = contentOffset(shell, detail.target, open);
    const appear = (picture?: Picture) => picture && picture.arrived >= detail!.opened ? smooth((time - picture.arrived) / APPEARANCE_DURATION) : 0;
    const content = fade * (detail.content ? appear(expanded) : appear(chrome));
    const radius = lerp(cardRadius, theme.detailRadius, open);
    const resting = !detail.transition && current.open === 1;
    // The DOM backdrop blurs the board under its scrim; it deepens with the note.
    draws.push({ kind: 0, texture: backdrop, rect: full, clip: full, opacity: open, radius: 0, flip: true });
    draws.push({ kind: 1, rect: full, clip: full, opacity: open, radius: 0, color: theme.scrim });
    // The card and the panel hand over near the card: each is solid while the
    // other fades, so nothing of the panel (its corners, its shadow) is left
    // around the card, and the card at rest is exactly the last frame.
    const handoff = smooth(open / CARD_HANDOFF), panel = Math.min(1, handoff * 2), cardShown = Math.min(1, (1 - handoff) * 2);
    // A picture is clipped to its element's box, so the panel's shadow is ours,
    // at rest too. Otherwise at rest the real pictures alone are the note.
    boxShadow(draws, shell, radius, theme.popoverShadow, 1, panel);
    if (!resting || content < 1) {
      // The panel flies in the card's own colour. The card grows with it and
      // gives way early; the note's icon and name hold the panel until its
      // content has painted. Closing runs the same way back.
      draws.push({ kind: detail.fillTexture ? 13 : 1, texture: detail.fillTexture, rect: shell, clip: shell, opacity: panel, radius, color: theme.paper });
      if (card && cardPicture && handoff < 1) {
        const scale = Math.max(shell.width / card.width, shell.height / card.height), units = scale * camera.scale;
        const x = shell.x + (shell.width - card.width * scale) / 2, y = shell.y + (shell.height - card.height * scale) / 2;
        const rect = { x: x + cardPicture.rect.x * units, y: y + cardPicture.rect.y * units, width: cardPicture.rect.width * units, height: cardPicture.rect.height * units };
        // Clipped to the panel only while the panel shows; the card's own margin (its shadow) comes back with it.
        draws.push({ kind: 0, texture: cardPicture.still ?? cardPicture.texture, rect, clip: panel > 0 ? grow(shell, 32 * camera.scale * (1 - panel)) : rect, opacity: cardShown, radius: 0 });
      }
      // The name shows once the card has mostly given way, never over its text.
      const named = smooth((handoff - 0.7) / 0.3) * (1 - content);
      const identity = named > 0 && pictures.get(key(detail.noteId, 'identity'));
      if (identity) {
        const paperIdentity = pictures.get(key(detail.noteId, 'identity-paper'));
        const size = lerp(0.8 * camera.scale, 1, open), width = identity.rect.width * size, height = identity.rect.height * size;
        const rect = { x: shell.x + (shell.width - width) / 2, y: shell.y + (shell.height - height) / 2, width, height };
        const title = noteTitleDraw(identity, paperIdentity, detail.fillTexture, rect, shell, named, theme.ink, theme.paper);
        if (title) draws.push(title);
      }
    }
    // Content that paints late still rises into place as it appears.
    const rise = 12 * (1 - (detail.content ? appear(expanded) : appear(chrome)));
    const clip = resting ? full : shell;
    if (expanded) draws.push({ kind: 0, texture: expanded.texture, rect: offset(expanded.rect, dx, dy + rise), clip, opacity: content, radius: resting ? 0 : radius });
    if (chrome) draws.push({ kind: 0, texture: chrome.texture, rect: offset(chrome.rect, dx, dy + rise), clip: full, opacity: content * appear(chrome), radius: 0 });
    animating ||= Boolean(detail.transition) || [chrome, expanded].some(picture => picture && time - picture.arrived < APPEARANCE_DURATION);
    detailKey = `${shell.x},${shell.y},${shell.width},${shell.height},${open},${content}`;
    if (detail.transition && current.done) {
      const targetOpen = detail.transition.targetOpen, noteId = detail.noteId;
      if (targetOpen) { detail.settled = restingPose(detail.transition.targetRect, 1); detail.transition = undefined; }
      else { if (detail.fillTexture) compositor.release(detail.fillTexture); detail = undefined; retireNoteDetail(noteId); }
      phaseAfterFrame = { kind: 'detail-phase', noteId, phase: targetOpen ? 'open' : 'closed' };
      animating = true;
    }
  }
  // The conversation floats over the board and an open note, as it stacks in the page.
  overlay(draws, 'chat', `${worldKey}|${detailKey}`, `${boardContent}|${revision.detail}`, time);
  if ((chatWash && !chatWash.finished) || washHandoff.current) animating = true;
  animating = drawChatTags(draws, time, full) || animating;
  animating = drawChatFlight(draws, time, full, landings) || Boolean(chatSwitch) || Boolean(chatExit && chatExit.phase !== 'parked') || animating;
  animating = drawChatArrival(draws, time, completedArrivals) || animating;
  try { compositor.render(theme.surface, draws); }
  catch (error) { post({ kind: 'error', message: String(error), fatal: true }); return; }
  if (bitmapMode) {
    if (!activeCameraGesture && (visibleContent.size !== contentInFrame.size || [...contentInFrame].some(id => !visibleContent.has(id)))) {
      visibleContent = contentInFrame;
      post({ kind: 'content-in-viewport', noteIds: [...contentInFrame] });
    }
    for (const id of displayedCards.keys()) if (!visibleCards.has(id)) displayedCards.delete(id);
    for (const [noteId, picture] of visibleCards) {
      if (picture.version && displayedCards.get(noteId) !== picture) {
        const duration = !current && picture.changedAt !== undefined ? Math.max(0, performance.timeOrigin + now() - picture.changedAt) : undefined;
        post({ kind: 'card-presented', noteId, version: picture.version, duration });
        picture.changedAt = undefined;
      }
      displayedCards.set(noteId, picture);
      if (picture.version) {
        inactiveCards.delete(noteId);
      }
    }
  }
  if (phaseAfterFrame) post(phaseAfterFrame);
  if (chatFlight?.awaitingFirstFrame) chatFlight.awaitingFirstFrame = false;
  for (const flight of landings) if (chatFlight === flight && !flight.landed) {
    flight.landed = true;
    if (chatWash && chatWash.start === Infinity && chatWash.awaitFlight === flight.id) chatWash.start = now();
    post({ kind: 'chat-flight-end', id: flight.id, segment: flight.segment, landed: true });
  }
  for (const arrival of completedArrivals) if (chatArrivals.get(arrival.id) === arrival && !arrival.ended) {
    arrival.ended = true; post({ kind: 'chat-arrival-end', id: arrival.id });
  }
  presentedFlight = nextPresentedFlight;
  lastSwitchFrame.displayed(nextSwitchDraws); retiredSwitchTextures.collect();
  if (finishedChatSwitch) {
    const finished = finishedChatSwitch; finishedChatSwitch = undefined;
    if (finished.layout) post({ kind: 'chat-transition-end', id: finished.id });
    if (finished.exitOwner) post({ kind: 'chat-enter-end', id: finished.exitOwner });
  }
  if (chatExit?.phase === 'exit' && time - chatExit.start >= CHAT_SWITCH_EXIT_MS) {
    chatExit.phase = 'parked'; post({ kind: 'chat-exit-end', id: chatExit.id });
  } else if (chatExit?.phase === 'restore' && chatSwitchPose(time - chatExit.start + CHAT_SWITCH_EXIT_MS).done) {
    const exit = chatExit, id = exit.id;
    chatExit = undefined;
    if (exit.carried && transitionCarry.current) {
      // Return the exact restored frame to the live layout with the same
      // sequential slide used by other composer changes. Starting a new
      // switch at the restored frame avoids a final one-frame layout jump.
      const picture = transitionCarry.current;
      const dy = -(exit.base ?? 0);
      picture.rect = offset(picture.rect, 0, dy);
      if (picture.composer) picture.composer = offset(picture.composer, 0, dy);
      if (picture.composerSeat) picture.composerSeat = offset(picture.composerSeat, 0, dy);
      useTransitionCarry();
      if (chatPictures.previous.size) {
        chatSwitch = { id: `restore-${id}`, start: time, exitOwner: id, exitDistance: chatSlideDistance(viewport.height, 0) };
        post({ kind: 'chat-switch-rebase', id, start: performance.timeOrigin + time, offset: 0 });
        animating = true;
      } else post({ kind: 'chat-enter-end', id });
    } else post({ kind: 'chat-enter-end', id });
  }
  if (chatWash && !chatWash.finished && time - chatWash.start >= chatWash.duration) {
    chatWash.finished = true; post({ kind: 'chat-wash-end', id: chatWash.id });
  }
  const chat = [...pictures].find(([id]) => id.endsWith(':chat'))?.[1];
  const revealing = Boolean(chatFlight?.reveal && time - chatFlight.reveal.start < 300);
  const visibleCapture = chatCaptureVisibility.rendered(chat?.chatCapture,
    Boolean(chatSwitch || chatExit || transitionCarry.current || revealing || chatWash || washHandoff.current));
  if (visibleCapture !== undefined) post({ kind: 'chat-capture-published', capture: visibleCapture });
  if (glide || panInertia) animating = true;
  const moving = animating || Boolean(gesture?.moved) || touchPinch.claimed;
  const end = now();
  const cpu = end - time;
  if (moving && lastMotionFrame !== undefined) {
    const interval = time - lastMotionFrame;
    intervals.push(interval); if (intervals.length > 600) intervals.shift();
    frameTimings.push({ at: time, interval, cpu }); if (frameTimings.length > 600) frameTimings.shift();
    if (lastFrameAnimated) updateRefreshEstimate(interval);
    // Input-driven pan/drag/zoom only requests a frame on incoming pointer/wheel
    // messages; user pauses or 60Hz mouse cadence on a 120Hz display are not
    // dropped frames unless this frame's own rAF wait + CPU exceeded budget.
    const jankSample = lastFrameAnimated
      ? interval
      : requestedAt !== undefined ? Math.max(cpu, end - requestedAt) : cpu;
    if (jankSample > 20) trace('long-frame', jankSample);
    const frameBudget = 1000 / estimatedRefreshHz;
    const jankThreshold = Math.max(frameBudget * 1.65, estimatedRefreshHz >= 90 ? 14 : 26);
    if (time >= ignoreJankUntil && jankSample >= jankThreshold && jankSample < 2000) {
      pendingJanks.push({
        ts: Math.round(performance.timeOrigin + time),
        interval: Math.round(jankSample * 10) / 10,
        cpu: Math.round(cpu * 10) / 10,
        refreshHz: estimatedRefreshHz,
        motions: collectActiveMotions(),
        cards: notes.size,
        recentEvents: recentWorkerEvents(time),
      });
      if (pendingJanks.length > 16) pendingJanks.shift();
      flushPendingJanks(time, false);
    }
  } else if (!moving && pendingJanks.length) {
    flushPendingJanks(time, true);
  }
  lastMotionFrame = moving ? time : undefined;
  lastFrameAnimated = animating;
  clearTimeout(worldPulseTimer); worldPulseTimer = undefined;
  if (animating) invalidate();
  // A running dot is decorative: do not keep the entire idle desktop at 120Hz.
  else if (worldPulse) worldPulseTimer = setTimeout(invalidate, 1000 / 30);
  updateInteractive();
  // The visible world is already presented. Sync the single native hit/edit plane once per frame;
  // individual world coordinates change only when the scene or dragged items change.
  if (bitmapMode) {
    syncWorldCamera();
    if (placementsDirty) {
      placementsDirty = false;
      post({ kind: 'placements', placements: placements(true) });
    }
  } else if (interactive && placementsDirty) {
    placementsDirty = false;
    post({ kind: 'placements', placements: placements() });
  }
}

function scheduleSnapshot(noteId: string, delay = Math.max(SNAPSHOT_SETTLE, (snapshotAt.get(noteId) ?? -Infinity) + SNAPSHOT_INTERVAL - now())) {
  if (snapshotDue.has(noteId)) return;
  snapshotDue.set(noteId, setTimeout(() => { snapshotDue.delete(noteId); void snapshot(noteId); }, delay));
}

/** Reads a card's live view back as a PNG, waiting while anything moves. */
async function snapshot(noteId: string) {
  const picture = pictures.get(key(noteId, 'card')), content = picture?.content;
  if (!compositor || !picture || !content || !picture.pixels.width) return;
  // Readback waits for the GPU. Chat motion does not change the board's
  // interactive flag, so defer until both the board and chat have settled.
  const chatMoving = Boolean(chatFlight || chatSwitch || chatExit || chatArrivals.size
    || (chatWash && !chatWash.finished) || washHandoff.current);
  if (documentHidden || !interactive || chatMoving) { scheduleSnapshot(noteId, SNAPSHOT_SETTLE); return; }
  const scale = picture.pixels.width / picture.rect.width;
  const x = Math.max(0, Math.round(content.x * scale)), y = Math.max(0, Math.round(content.y * scale));
  const width = Math.min(picture.pixels.width - x, Math.round(content.width * scale)), height = Math.min(picture.pixels.height - y, Math.round(content.height * scale));
  if (width <= 0 || height <= 0) return;
  snapshotAt.set(noteId, now());
  try {
    const canvas = new OffscreenCanvas(width, height);
    canvas.getContext('2d')!.putImageData(new ImageData(compositor.read(picture.texture, { x, y, width, height }), width, height), 0, 0);
    const image = await canvas.convertToBlob({ type: 'image/png' });
    trace('snapshot', now() - (snapshotAt.get(noteId) ?? now()), `${noteId.slice(0, 8)} ${width}x${height}`);
    post({ kind: 'card-snapshot', noteId, image, width: content.width, height: content.height, capturedAt: picture.capturedAt });
  } catch (error) { post({ kind: 'error', message: `Snapshot failed: ${String(error)}` }); }
}

function drop(id: string, role: SurfaceRole) {
  if (role === 'chat') { clearSwitchFrame(); chatPictures.releasePrevious(); washHandoff.clear(); releaseTransitionCarry(); chatSwitch = undefined; }
  if (role === 'card') { clearTimeout(snapshotDue.get(id)); snapshotDue.delete(id); }
  const picture = pictures.get(key(id, role));
  if (!picture) return;
  releasePicture(picture);
  pictures.delete(key(id, role));
}

/** A replaced or closed note cannot accept a late detail capture. */
function retireNoteDetail(noteId: string) {
  retiredNotes.add(noteId);
  for (const role of ['detail', 'expanded', 'identity', 'identity-paper'] as const) drop(noteId, role);
}

/** The world positions a gesture moves, recorded at the press. */
function gestureOrigin(kind: GestureKind, id?: string) {
  const origin = new Map<string, Point>();
  const add = (prefix: string, item?: { id: string; x: number; y: number }) => { if (item) origin.set(`${prefix}:${item.id}`, { x: item.x, y: item.y }); };
  if (kind === 'note') add('note', id ? notes.get(id) : undefined);
  if (kind === 'bubble') add('bubble', id ? bubbles.get(id) : undefined);
  if (kind === 'group' && id) {
    const group = groups.get(id);
    add('group', group);
    for (const noteId of group?.notes ?? []) add('note', notes.get(noteId));
    for (const bubbleId of group?.bubbles ?? []) add('bubble', bubbles.get(bubbleId));
  }
  return origin;
}
function itemOf(entry: string) {
  const split = entry.indexOf(':'), prefix = entry.slice(0, split), id = entry.slice(split + 1);
  return prefix === 'note' ? notes.get(id) : prefix === 'group' ? groups.get(id) : bubbles.get(id);
}

function endGesture(cancelled: boolean) {
  clearTouchHold();
  if (!gesture) return;
  if (gesture.linkTarget) post({ kind: 'link-target', id: null });
  if (cancelled && gesture.moved) {
    if (gesture.kind === 'group-resize' && gesture.id && gesture.size) {
      const group = groups.get(gesture.id);
      if (group) { group.width = gesture.size.width; group.height = gesture.size.height; }
    } else if (gesture.kind !== 'pan' && gesture.kind !== 'draw') {
      for (const [entry, start] of gesture.origin) {
        const item = itemOf(entry);
        if (item) { item.x = start.x; item.y = start.y; }
      }
    }
    placementsDirty = true;
  }
  gesture = undefined;
}

function pointer(message: Extract<ToPresenter, { kind: 'pointer' }>) {
  const point = { x: message.x, y: message.y };
  if (message.type === 'leave') {
    if (!gesture) setLinkHover(null);
    return;
  }
  if (message.type === 'down') {
    if (message.button !== 0 && message.pointerType !== 'touch') return;
    clearTouchHold();
    if (detail) {
      setTouchPicked(null);
      touchPinch.cancel();
      // Only a moving expanded note reaches the presenter; at rest its DOM owns input.
      const current = pose(now()), card = cardScreenRect(detail.noteId);
      if (detail.transition?.targetOpen === 0 && card && contains(card, point)) post({ kind: 'open', noteId: detail.noteId });
      else if (current && !contains(current.rect, point)) post({ kind: 'dismiss', noteId: detail.noteId });
      return;
    }
    if (message.pointerType === 'touch' && !drawMode) {
      glide = undefined;
      panInertia = undefined;
      if (touchPinch.down(message.pointerId, point, camera, message.isPrimary)) {
        setTouchPicked(null);
        endGesture(true);
        updateInteractive();
        invalidate();
        return;
      }
    } else if (drawMode) {
      setTouchPicked(null);
      touchPinch.cancel();
    }
    const drawing = drawMode && !draft && !message.target;
    const bubble = message.target || drawing ? undefined : hitBubble(point);
    const link = message.target || bubble || drawing ? undefined : hitLinkHandle(point, message.pointerType);
    const note = message.target || bubble || drawing ? undefined : hitNote(point);
    const kind: GestureKind = message.target?.kind ?? (drawing ? 'draw' : bubble ? 'bubble' : link ? 'link' : note ? 'note' : 'pan');
    const id = message.target?.id ?? bubble?.id ?? link?.id ?? note?.id;
    const draggingPicked = message.pointerType === 'touch' && touchPicked !== null && touchPicked.kind === kind && touchPicked.id === id;
    const dismissedPicked = message.pointerType === 'touch' && touchPicked !== null && !draggingPicked;
    if (dismissedPicked) setTouchPicked(null);
    if (note && message.pointerType !== 'touch') {
      note.order = Math.max(...[...notes.values()].map(item => item.order)) + 1;
      post({ kind: 'activate', noteId: note.id });
    }
    const group = kind === 'group-resize' && id ? groups.get(id) : undefined;
    const region = bitmapMode && kind === 'note' && note ? cardRegion(note, point) ?? cardRegion(note, point, true) : undefined;
    glide = undefined;
    panInertia = undefined;
    gesture = { pointerId: message.pointerId, pointerType: message.pointerType, startedAt: now(), start: point, current: point, moved: false, kind, id, cameraStart: { ...camera },
      lastMoveAt: message.eventTime,
      clickEpoch: message.clickEpoch ?? 0,
      clickCancelled: dismissedPicked || undefined,
      region, origin: gestureOrigin(kind, id), size: group && { width: group.width, height: group.height } };
    if (message.pointerType === 'touch' && !draggingPicked && !dismissedPicked && id && (kind === 'note' && !region || kind === 'group' || kind === 'bubble')) {
      touchHoldTimer = setTimeout(() => {
        touchHoldTimer = undefined;
        if (gesture && !gesture.moved && gesture.pointerType === 'touch' && gesture.id === id) invalidate();
      }, TOUCH_LIFT_HOLD_MS);
    }
    setCursor(kind === 'link' ? 'crosshair' : 'grabbing');
    updateInteractive();
    // Picture-mode bubbles and a stationary blank press have no worker pixels.
    if (!bitmapMode || note || kind === 'link') invalidate();
    return;
  }
  if (message.type === 'move') {
    if (message.pointerType === 'touch') {
      const next = touchPinch.move(message.pointerId, point, camera);
      if (touchPinch.claimed) {
        if (next) {
          camera = next;
          syncWorldCamera();
          invalidate();
        }
        return;
      }
    }
    if (!gesture) { const handle = updateLinkHover(point, message.pointerType); if (!detail) setCursor(handle ? 'crosshair' : hitBubble(point) || hitNote(point) ? 'pointer' : 'grab'); return; }
    if (gesture.pointerId !== message.pointerId) return;
    // Worker delivery can bunch up, so sample in the input clock.
    const moveTime = message.eventTime;
    const stepDx = point.x - gesture.current.x, stepDy = point.y - gesture.current.y;
    const stepDt = (moveTime ?? NaN) - (gesture.lastMoveAt ?? NaN);
    if (stepDt >= 1 && stepDt <= 64) {
      const instVx = stepDx / stepDt, instVy = stepDy / stepDt;
      gesture.vx = gesture.vx === undefined ? instVx : gesture.vx * 0.35 + instVx * 0.65;
      gesture.vy = gesture.vy === undefined ? instVy : gesture.vy * 0.35 + instVy * 0.65;
      gesture.moveSamples = (gesture.moveSamples ?? 0) + 1;
    } else if (!(stepDt >= 0 && stepDt <= 64)) {
      gesture.vx = 0;
      gesture.vy = 0;
      gesture.moveSamples = 0;
    }
    gesture.lastMoveAt = moveTime;
    const dx = point.x - gesture.start.x, dy = point.y - gesture.start.y;
    gesture.current = point;
    const threshold = gesture.pointerType === 'touch' ? 6 : 4;
    const crossing = !gesture.moved && Math.hypot(dx, dy) > threshold;
    if (crossing) {
      clearTouchHold();
      gesture.moved = true;
      // On touch, dragging an item requires first holding and lifting it; any unpicked swipe pans the canvas.
      if (gesture.pointerType === 'touch' && (gesture.kind === 'note' || gesture.kind === 'group' || gesture.kind === 'bubble')
        && !(touchPicked && touchPicked.kind === gesture.kind && touchPicked.id === gesture.id)) {
        setTouchPicked(null);
        gesture.kind = 'pan';
        gesture.id = undefined;
        gesture.region = undefined;
        gesture.origin.clear();
      }
    }
    if (gesture.kind === 'link') {
      const over = hitNote(point)?.id, target = over && over !== gesture.id ? over : null;
      if (target !== gesture.linkTarget) { gesture.linkTarget = target; post({ kind: 'link-target', id: target }); }
      invalidate();
      return;
    }
    if (!gesture.moved) return;
    const wx = dx / camera.scale, wy = dy / camera.scale;
    if (gesture.kind === 'draw') { invalidate(); return; }
    if (gesture.kind === 'pan') {
      camera = { ...gesture.cameraStart, x: gesture.cameraStart.x + dx, y: gesture.cameraStart.y + dy };
    }
    else if (gesture.kind === 'group-resize') {
      const group = gesture.id ? groups.get(gesture.id) : undefined;
      if (group && gesture.size) { group.width = Math.max(MIN_GROUP.width, gesture.size.width + wx); group.height = Math.max(MIN_GROUP.height, gesture.size.height + wy); }
    } else {
      for (const [entry, start] of gesture.origin) {
        const item = itemOf(entry);
        if (item) { item.x = start.x + wx; item.y = start.y + wy; }
      }
      if (bitmapMode) placementsDirty = true;
    }
    invalidate();
    return;
  }
  if (message.pointerType === 'touch') {
    if (message.type === 'cancel') {
      if (touchPinch.cancel()) {
        setTouchPicked(null);
        endGesture(true);
        placementsDirty = true;
        post({ kind: 'camera', camera, persist: true });
        updateInteractive();
        invalidate();
        return;
      }
    } else if (touchPinch.up(message.pointerId)) {
      if (touchPinch.size === 0) {
        placementsDirty = true;
        post({ kind: 'camera', camera, persist: true });
        updateInteractive();
        invalidate();
      }
      return;
    }
  }
  if (!gesture || gesture.pointerId !== message.pointerId) return;
  const finished = gesture;
  endGesture(message.type === 'cancel');
  const handle = updateLinkHover(point, message.pointerType);
  setCursor(handle ? 'crosshair' : hitBubble(point) || hitNote(point) ? 'pointer' : 'grab');
  if (!bitmapMode || finished.moved || finished.region) {
    placementsDirty = true;
    invalidate();
  }
  updateInteractive();
  if (finished.kind === 'link') {
    // Use the release point, not a potentially stale last pointermove target.
    const over = message.type === 'cancel' ? undefined : hitNote(point)?.id;
    if (finished.id && over && over !== finished.id) post({ kind: 'link', fromId: finished.id, toId: over, anchor: point });
    invalidate();
    return;
  }
  if (finished.kind === 'draw' && drawMode) {
    const rect = drawnRect(finished.start, point);
    const { requestId } = drawMode;
    post(message.type !== 'cancel' && rect.width >= MIN_GROUP.width && rect.height >= MIN_GROUP.height
      ? { kind: 'draw', requestId, rect } : { kind: 'draw-cancel', requestId });
    invalidate();
    return;
  }
  if (message.type === 'cancel') {
    if (finished.pointerType === 'touch') setTouchPicked(null);
    return;
  }
  const id = finished.id;
  if (finished.pointerType === 'touch') {
    if (touchPicked && touchPicked.kind === finished.kind && touchPicked.id === id) {
      setTouchPicked(null);
      if (!finished.moved) return;
    } else if (finished.clickCancelled) {
      return;
    } else if (!finished.moved && id && (finished.kind === 'note' && !finished.region || finished.kind === 'group' || finished.kind === 'bubble')
      && now() - finished.startedAt >= TOUCH_LIFT_HOLD_MS) {
      setTouchPicked({ kind: finished.kind, id });
      return;
    }
  }
  if (finished.kind === 'note' && id) {
    const note = notes.get(id);
    if (!note) return;
    if (finished.pointerType === 'touch') {
      note.order = Math.max(...[...notes.values()].map(item => item.order)) + 1;
      post({ kind: 'activate', noteId: note.id });
    }
    if (finished.moved) { post({ kind: 'move', noteId: id, x: Math.round(note.x), y: Math.round(note.y) }); return; }
    if (bitmapMode) {
      if (finished.clickCancelled) return;
      if (hitNote(point)?.id !== id) return;
      const release = cardRegion(note, point) ?? cardRegion(note, point, true), pressed = finished.region;
      if (!pressed && !release) post({ kind: 'open', noteId: id });
      else if (pressed && release && sameControl(pressed, release, release.version)) {
        post({ kind: 'card-click', noteId: id, version: release.version, regionId: release.id,
          controlKey: release.controlKey, point: release.point, clickEpoch: finished.clickEpoch, whenReady: true });
      }
      return;
    }
    // In the frontend's own box, which includes the picture's margin.
    const picture = pictures.get(key(id, 'card')), rect = screenRect(picture ? cardPictureRect(note, picture) : noteRect(note), camera);
    post({ kind: 'tap', noteId: id, local: { x: (point.x - rect.x) / camera.scale, y: (point.y - rect.y) / camera.scale } });
  } else if (finished.kind === 'group' && id && finished.moved) {
    const group = groups.get(id), start = finished.origin.get(`group:${id}`);
    if (group && start) post({ kind: 'move-group', id, x: Math.round(group.x), y: Math.round(group.y), dx: Math.round(group.x - start.x), dy: Math.round(group.y - start.y) });
  } else if (finished.kind === 'group-resize' && id && finished.moved) {
    const group = groups.get(id);
    if (group) post({ kind: 'resize-group', id, width: Math.round(group.width), height: Math.round(group.height) });
  } else if (finished.kind === 'bubble' && id) {
    const bubble = bubbles.get(id);
    if (!bubble) return;
    if (finished.moved) { post({ kind: 'move-bubble', id, x: Math.round(bubble.x), y: Math.round(bubble.y) }); return; }
    const rect = screenRect(bubbleRect(bubble), camera);
    post({ kind: 'tap-bubble', id, anchor: { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 } });
  } else if (finished.kind === 'pan') {
    if (finished.moved) {
      const releaseAge = (message.eventTime ?? NaN) - (finished.lastMoveAt ?? NaN);
      const vx = finished.vx ?? 0, vy = finished.vy ?? 0;
      if (finished.pointerType === 'touch' && !reducedMotion && (finished.moveSamples ?? 0) >= 2
        && releaseAge >= 0 && releaseAge <= 45
        && Math.hypot(vx, vy) > 0.16) {
        panInertia = { vx: Math.max(-4, Math.min(4, vx)), vy: Math.max(-4, Math.min(4, vy)), lastTime: now() };
        updateInteractive();
        invalidate();
        return;
      }
      post({ kind: 'camera', camera, persist: true });
      return;
    }
    const line = nearestLine(point, finished.pointerType === 'touch' ? 18 : 6);
    if (line) post({ kind: 'select-connection', id: line });
  }
}

function nearestLine(point: Point, maxDistance = 6) {
  let best: { id: string; distance: number } | undefined;
  for (const line of drawnLines) for (let i = 1; i < line.points.length; i++) {
    const a = line.points[i - 1]!, b = line.points[i]!, abx = b.x - a.x, aby = b.y - a.y;
    const t = Math.max(0, Math.min(1, ((point.x - a.x) * abx + (point.y - a.y) * aby) / (abx * abx + aby * aby || 1)));
    const distance = Math.hypot(point.x - (a.x + abx * t), point.y - (a.y + aby * t));
    if (distance < maxDistance && (!best || distance < best.distance)) best = { id: line.id, distance };
  }
  return best?.id;
}

function wheel(message: Extract<ToPresenter, { kind: 'wheel' }>) {
  if (detail) return;
  glide = undefined;
  panInertia = undefined;
  camera = wheelCamera(camera, message);
  syncWorldCamera();
  reportCamera(); updateInteractive(); invalidate();
}

/** Items a gesture is moving keep the finger's position until the move is saved. */
function reconcile<T extends { id: string; x: number; y: number }>(map: Map<string, T>, next: T[], prefix: string, removed: (id: string) => void) {
  const ids = new Set(next.map(item => item.id));
  for (const id of map.keys()) if (!ids.has(id)) { map.delete(id); removed(id); }
  for (const item of next) {
    const local = map.get(item.id);
    map.set(item.id, local && gesture?.origin.has(`${prefix}:${item.id}`) ? { ...item, x: local.x, y: local.y } : item);
  }
}

self.onmessage = (event: MessageEvent<ToPresenter>) => {
  const message = event.data;
  // The camera is already part of the backdrop's geometry key. Only bump the
  // revision for actual theme/viewport changes or a changed reconciled scene.
  const sceneBefore = message.kind === 'scene' ? worldSceneKey(notes.values(), groups.values(), bubbles.values(), relations, Boolean(drawMode), draft) : undefined;
  if (message.kind === 'theme' && !sameTheme(theme, message.theme)) revision.world++;
  if (message.kind === 'viewport' && !sameViewport(viewport, message.viewport)) revision.world++;
  if (message.kind === 'surface-clear') {
    if (message.role === 'chrome') revision.chrome++;
    else if (message.role === 'detail' || message.role === 'expanded') revision.detail++;
    else if (!['chat', 'chat-identity', 'chat-tail', 'chat-tag', 'chat-arrival-plane', 'chat-arrival-content'].includes(message.role)) revision.pictures++;
  }
  try {
    switch (message.kind) {
      case 'init':
        clearSwitchFrame(); retiredSwitchTextures.dispose();
        arrivalGroups.clear();
        bitmapMode = Boolean(message.bitmapMode);
        compositor = new Compositor(message.canvas, bitmapMode);
        viewport = message.viewport; theme = message.theme; camera = message.camera; reducedMotion = message.reducedMotion;
        compositor.resize(viewport);
        if (bitmapMode) compositor.verifyBitmapFrame();
        // An opaque drawing buffer starts black; present the current theme before pictures arrive.
        compositor.render(theme.surface, []);
        if (bitmapMode) post({ kind: 'presenter-ready' });
        break;
      case 'visibility':
        if (message.hidden === documentHidden && (!pendingViewport || sameViewport(viewport, pendingViewport))) {
          pendingViewport = undefined;
          return;
        }
        documentHidden = message.hidden;
        if (documentHidden) {
          lastMotionFrame = undefined;
          lastFrameAnimated = false;
          frameRequestedAt = undefined;
          flushPendingJanks(now(), true);
          if (panInertia) { panInertia = undefined; post({ kind: 'camera', camera, persist: true }); }
          if (frame) { self.cancelAnimationFrame?.(frame); frame = 0; }
          clearTimeout(worldPulseTimer); worldPulseTimer = undefined;
          return;
        }
        ignoreJankUntil = now() + 500;
        if (compositor?.lost) throw new Error('WebGL context lost');
        if (pendingViewport && !sameViewport(viewport, pendingViewport)) {
          const next = pendingViewport;
          pendingViewport = undefined;
          revision.world++;
          if (lastSwitchFrame.current) lastSwitchFrame.preserve();
          arrivalGroups.clear();
          if (bitmapMode && viewport.dpr !== next.dpr) {
            for (const id of labels.keys()) clearLabels(id);
            worldChrome.clear();
          }
          viewport = next; compositor?.resize(viewport);
          if (!bitmapMode || !detail) compositor?.render(theme.surface, []);
        } else {
          pendingViewport = undefined;
          revision.world++;
        }
        break;
      case 'viewport':
        if (documentHidden) { pendingViewport = message.viewport; return; }
        if (compositor?.lost) throw new Error('WebGL context lost');
        if (sameViewport(viewport, message.viewport)) return;
        // The displayed frame can reference compositor-owned backdrop targets,
        // which resize deletes. Freeze it first in case another motion arrives
        // before a frame with the resized targets is drawn.
        if (lastSwitchFrame.current) lastSwitchFrame.preserve();
        arrivalGroups.clear();
        if (chatExit) {
          const restarted = now(), current = chatExitOffset(restarted);
          if (chatExit.phase === 'exit') {
            chatExit = { ...chatExit, from: current, start: restarted };
            post({ kind: 'chat-exit-start', id: chatExit.id, start: performance.timeOrigin + restarted, offset: current });
          } else if (chatExit.phase === 'restore') {
            chatExit = { ...chatExit, from: current, start: restarted };
            post({ kind: 'chat-enter-start', id: chatExit.id, start: performance.timeOrigin + restarted, from: current });
          } else post({ kind: 'chat-exit-park', id: chatExit.id });
        }
        if (chatSwitch && lastSwitchFrame.current) {
          const { id, layout, exitOwner, rootFrom = 0 } = chatSwitch;
          const restarted = now();
          const oldPose = chatSwitchPose(restarted - chatSwitch.start);
          const oldDistance = chatSlideDistance(viewport.height, 0);
          const oldOffset = oldPose.phase === 'exit' ? rootFrom + (oldDistance - rootFrom) * oldPose.offset : oldDistance * oldPose.offset;
          interruptChatSwitch(); useTransitionCarry();
          chatSwitch = { id, start: restarted, layout, exitOwner, rootFrom: oldOffset,
            exitDistance: Math.max(0, message.viewport.height + 1 - oldOffset) };
          if (exitOwner) post({ kind: 'chat-switch-rebase', id: exitOwner, start: performance.timeOrigin + restarted, offset: oldOffset });
        }
        if (bitmapMode && viewport.dpr !== message.viewport.dpr) {
          for (const id of labels.keys()) clearLabels(id);
          worldChrome.clear();
        }
        viewport = message.viewport; compositor?.resize(viewport);
        if (!bitmapMode || !detail) compositor?.render(theme.surface, []);
        if (!bitmapMode && detail && (detail.transition?.targetOpen ?? detail.settled?.open) === 1) { detail.target = estimatedDetailRect(viewport); retarget(1); }
        break;
      case 'composer-backdrop': {
        composerBackdrop = undefined;
        backdrops.delete('composer');
        if (!bitmapMode || !message.canvas) return;
        const context = message.canvas.getContext('2d', { alpha: false });
        if (!context) return;
        const peekContext = message.peekCanvas?.getContext('2d', { alpha: false }) ?? undefined;
        const target = composerBackdrop = { generation: message.generation, context, peekContext, ready: false };
        message.canvas.addEventListener('contextlost', () => {
          if (composerBackdrop === target) composerBackdropReady(false);
        });
        message.canvas.addEventListener('contextrestored', () => {
          if (composerBackdrop === target) { backdrops.delete('composer'); invalidate(); }
        });
        break;
      }
      case 'detail-backdrop': {
        detailBackdrop = undefined;
        backdrops.delete('scrim');
        if (!bitmapMode || !message.canvas) return;
        const context = message.canvas.getContext('2d', { alpha: false });
        if (!context) return;
        const target = detailBackdrop = { generation: message.generation, context, ready: false };
        message.canvas.addEventListener('contextlost', () => {
          if (detailBackdrop === target) detailBackdropReady(false);
        });
        message.canvas.addEventListener('contextrestored', () => {
          if (detailBackdrop === target) { backdrops.delete('scrim'); invalidate(); }
        });
        break;
      }
      case 'sheet-backdrop': {
        sheetBackdrop = undefined;
        backdrops.delete('sheet');
        if (!bitmapMode || !message.canvas) return;
        const context = message.canvas.getContext('2d', { alpha: false });
        if (!context) return;
        const target = sheetBackdrop = { generation: message.generation, context, ready: false };
        message.canvas.addEventListener('contextlost', () => {
          if (sheetBackdrop === target) sheetBackdropReady(false);
        });
        message.canvas.addEventListener('contextrestored', () => {
          if (sheetBackdrop === target) { backdrops.delete('sheet'); invalidate(); }
        });
        break;
      }
      case 'theme':
        if (!message.theme.composerFilter) composerBackdropReady(false);
        if (!message.theme.scrimFilter) detailBackdropReady(false);
        if (!message.theme.sheetFilters) sheetBackdropReady(false);
        if (sameTheme(theme, message.theme) && reducedMotion === message.reducedMotion) return;
        if (bitmapMode && !sameTheme(theme, message.theme)) {
          for (const id of labels.keys()) clearLabels(id);
          worldChrome.clear();
        }
        theme = message.theme; reducedMotion = message.reducedMotion; break;
      case 'scene': {
        const ids = new Set(message.notes.map(note => note.id));
        for (const id of retiredNotes) if (!ids.has(id)) retiredNotes.delete(id);
        if (!sceneReady) for (const pictureId of pictures.keys()) for (const role of ['detail', 'expanded', 'identity', 'identity-paper'] as const) {
          const suffix = `:${role}`;
          if (!pictureId.endsWith(suffix)) continue;
          const id = pictureId.slice(0, -suffix.length);
          if (!ids.has(id) && detail?.noteId !== id) drop(id, role);
        }
        sceneReady = true;
        const previousOrder = new Map([...notes].map(([id, note]) => [id, note.order]));
        if (bitmapMode) for (const next of message.notes) {
          const old = notes.get(next.id);
          if (old && (old.authoringLabel !== next.authoringLabel || old.name !== next.name || old.summary !== next.summary || old.loading !== next.loading || old.width !== next.width || old.height !== next.height
            || JSON.stringify(old.icon) !== JSON.stringify(next.icon))) clearLabels(next.id);
          const icon = noteIcons.get(next.id);
          if (icon && (next.icon?.type !== 'svg' || next.icon.src !== icon.src)) { icon.bitmap.close(); noteIcons.delete(next.id); }
        }
        reconcile(notes, message.notes, 'note', id => {
          clearLabels(id); displayedCards.delete(id); inactiveCards.delete(id); cardStatuses.delete(id);
          noteIcons.get(id)?.bitmap.close(); noteIcons.delete(id);
          for (const role of ['card', 'detail', 'expanded', 'identity', 'identity-paper'] as const) drop(id, role);
          if (detail?.noteId === id) { if (detail.fillTexture) compositor?.release(detail.fillTexture); acknowledgeClose(id); detail = undefined; }
        });
        for (const note of notes.values()) note.order = Math.max(note.order, previousOrder.get(note.id) ?? -Infinity);
        reconcile(bubbles, message.bubbles, 'bubble', id => drop(id, 'bubble'));
        const resizing = gesture?.kind === 'group-resize' ? groups.get(gesture.id ?? '') : undefined;
        reconcile(groups, message.groups, 'group', id => drop(id, 'group'));
        if (resizing && groups.has(resizing.id)) groups.set(resizing.id, { ...groups.get(resizing.id)!, width: resizing.width, height: resizing.height });
        for (const relation of relations) if (!message.relations.some(next => next.id === relation.id)) drop(relation.id, 'marker');
        relations = message.relations;
        worldChrome.prune(groups.keys(), bubbles.keys(), relations.map(relation => relation.id));
        if (touchPicked && (touchPicked.kind === 'note' && !notes.has(touchPicked.id)
          || touchPicked.kind === 'group' && !groups.has(touchPicked.id)
          || touchPicked.kind === 'bubble' && !bubbles.has(touchPicked.id))) touchPicked = null;
        const nextDrawMode = message.drawMode || undefined;
        if (gesture?.kind === 'draw' && nextDrawMode?.requestId !== drawMode?.requestId) {
          endGesture(true);
          setCursor('grab');
          updateInteractive();
        }
        drawMode = nextDrawMode;
        if (!message.draft) drop('draft', 'draft');
        draft = message.draft;
        placementsDirty = true;
        if (sceneBefore !== worldSceneKey(notes.values(), groups.values(), bubbles.values(), relations, Boolean(drawMode), draft)) revision.world++;
        break;
      }
      case 'world-intent': worldChrome.intent(message.role, message.id, message.intent, now(), message.pop, message.dip); revision.world++; break;
      case 'camera': if (!gesture && !glide && !panInertia && !wheeling) { camera = message.camera; syncWorldCamera(); if (!bitmapMode) placementsDirty = true; } break;
      case 'camera-to':
        if (gesture || detail) break;
        panInertia = undefined;
        if (reducedMotion) { camera = message.camera; syncWorldCamera(); post({ kind: 'camera', camera, persist: message.persist }); break; }
        glide = { from: { ...camera }, to: message.camera, start: now(), persist: message.persist };
        updateInteractive();
        break;
      case 'note-icon': {
        const icon = notes.get(message.noteId)?.icon;
        if (!bitmapMode || icon?.type !== 'svg' || icon.src !== message.src) { message.bitmap.close(); break; }
        noteIcons.get(message.noteId)?.bitmap.close();
        noteIcons.set(message.noteId, { src: message.src, bitmap: message.bitmap });
        clearLabels(message.noteId);
        revision.pictures++;
        break;
      }
      case 'card-picture': {
        const { bitmap, noteId, width, height, regions, version } = message;
        try {
          if (!bitmapMode || !compositor || !notes.has(noteId) || !(width > 0 && height > 0)) break;
          const id = key(noteId, 'card'), previous = pictures.get(id);
          const sameSize = previous?.pixels.width === bitmap.width && previous.pixels.height === bitmap.height;
          const texture = compositor.upload(bitmap, sameSize ? previous.texture : undefined);
          if (previous && !sameSize) releasePicture(previous);
          pictures.set(id, { texture, pixels: { width: bitmap.width, height: bitmap.height },
            rect: { x: 0, y: 0, width, height }, usageContent: message.usageContent, version, regions, changedAt: message.changedAt, bare: message.bare, arrived: now(), capturedAt: Date.now() });
          if (version) clearCardFallback(noteId);
          revision.pictures++;
        } finally { bitmap.close(); }
        break;
      }
      case 'card-status': {
        const { noteId, status } = message;
        const previous = cardStatuses.get(noteId);
        if (!bitmapMode || status === (previous?.kind === 'host' ? previous.text : undefined)) break;
        if (status) {
          cardStatuses.set(noteId, { text: status, kind: 'host' });
          // Only a picture actually presented on the board can handle input.
          // A current live update can wait behind setup and draw on release.
          displayedCards.delete(noteId);
        } else cardStatuses.delete(noteId);
        clearLabels(noteId);
        revision.pictures++;
        break;
      }
      case 'card-inactive': {
        // A retained image remains useful, but its originating iframe no longer owns actions.
        const { noteId, fallback } = message;
        const picture = pictures.get(key(noteId, 'card'));
        if (message.awaitingVersion && picture?.version === message.awaitingVersion) break;
        if (fallback) inactiveCards.delete(noteId);
        else if (picture?.version && picture.regions) inactiveCards.set(noteId, { version: picture.version, regions: picture.regions, rect: picture.rect, texture: picture.texture });
        if (picture) { picture.version = undefined; picture.regions = undefined; picture.changedAt = undefined; }
        displayedCards.delete(noteId);
        const status = cardStatuses.get(noteId);
        // A retired frame releases its failure label and controls. Its
        // same-address pixels remain usable while the next frame starts.
        const kind = message.timedOut ? 'timeout' : 'empty';
        if (status?.kind !== 'host' && (status?.text !== fallback || (fallback && status?.kind !== kind))) {
          if (fallback) cardStatuses.set(noteId, { text: fallback, kind });
          else cardStatuses.delete(noteId);
          clearLabels(noteId);
          revision.pictures++;
        }
        break;
      }
      case 'surface': {
        const id = key(message.id, message.role), owner = message.flightId;
        if ((message.role === 'chat-tag' && retiredTags.has(message.id)) ||
            (['detail', 'expanded', 'identity', 'identity-paper'].includes(message.role)
              && (retiredNotes.has(message.id) || (sceneReady && !notes.has(message.id) && detail?.noteId !== message.id)))) {
          message.image.close?.();
          return;
        }
        if (owner && !chatPictures.accepts(owner)) {
          message.image.close?.();
          if (message.chatWash) post({ kind: 'chat-wash-discarded', id: message.chatWash.id });
          return;
        }
        const previous = owner ? chatPictures.picture(owner, id) : pictures.get(id);
        if (!compositor) {
          message.image.close?.();
          if (message.chatWash) post({ kind: 'chat-wash-error', id: message.chatWash.id });
          return;
        }
        let texture: WebGLTexture;
        const started = now(), pixels = { width: message.image.width ?? 0, height: message.image.height ?? 0 };
        const resized = !previous || previous.rect.width !== message.rect.width || previous.rect.height !== message.rect.height;
        const heldWash = message.role === 'chat' && message.chatWash?.kind === 'finish' && !message.chatWash.immediate && chatWash?.id === message.chatWash.id
          && (!owner || chatPictures.isActive(owner)) && previous && previous.chatContentRevision === message.chatContentRevision && (!theme?.liquid
            || Math.max(previous.glass?.length ?? 0, message.glass?.length ?? 0) <= 1) ? chatWash : undefined;
        // A hover is passing: the picture from before it stays for the card's flight.
        let into = heldWash || resized ? undefined : previous?.texture, still = heldWash || resized ? undefined : previous?.still;
        if (message.hovered && previous && !previous.hovered && !resized) { still = previous.texture; into = undefined; }
        const replaceDisplayedChat = Boolean(message.role === 'chat' && into && switchReferences(into));
        if (replaceDisplayedChat) into = undefined;
        else if (into) preserveSwitchTexture(into);
        // A reused source texture may be overwritten before its replacement
        // picture is published, including when the upload itself throws.
        if (into || message.role === 'chat' || message.role === 'chat-arrival-plane' || message.role === 'chat-arrival-content') arrivalGroups.clear();
        try { texture = compositor.upload(message.image, into); }
        catch (error) {
          // An in-place upload may have touched a picture used by a cached
          // backdrop before throwing. Rebuild that backdrop from the retained
          // scene rather than keeping its old pixels indefinitely.
          if (into) backdrops.clear();
          if (owner && !chatPictures.isActive(owner)) failedChatUploads.add(owner);
          if (message.chatWash) post({ kind: 'chat-wash-error', id: message.chatWash.id });
          throw error;
        }
        finally { message.image.close?.(); }
        if (!heldWash && previous && (resized || replaceDisplayedChat)) {
          if (message.role === 'chat') {
            retiredSwitchTextures.retire(previous.texture);
            if (previous.still && previous.still !== still) retiredSwitchTextures.retire(previous.still);
          } else releasePicture(previous);
        }
        if (!message.hovered && still) {
          if (message.role === 'chat') retiredSwitchTextures.retire(still); else compositor.release(still);
          still = undefined;
        }
        trace('upload', now() - started, `${message.role} ${message.rect.width}x${message.rect.height}`);
        const picture = { texture, rect: message.rect, arrived: resized || (detail && previous!.arrived < detail.opened) ? now() : previous!.arrived,
          pixels, content: message.content, composer: message.composer, composerSeat: message.composerSeat, capturedAt: Date.now(), hovered: message.hovered, still, glass: message.glass,
          chatContentRevision: message.chatContentRevision, chatCapture: message.chatCapture };
        if (message.role === 'chat' && (!owner || chatPictures.isActive(owner)) && message.chatContentRevision !== undefined)
          washHandoff.contentChanged(message.chatContentRevision);
        if (heldWash && previous) washHandoff.begin(heldWash.id, previous, heldWash, now(), message.chatContentRevision ?? 0);
        if (owner) chatPictures.update(owner, id, picture, { transient: message.flightTransient, preservePrevious: message.flightPrevious }); else pictures.set(id, picture);
        // A frame during validation can cache the old picture. Invalidate only
        // after publication so its backdrop is rebuilt for the new picture.
        if (message.role === 'chrome') revision.chrome++;
        else if (message.role === 'detail' || message.role === 'expanded') revision.detail++;
        else if (!['chat', 'chat-identity', 'chat-tail', 'chat-tag', 'chat-arrival-plane', 'chat-arrival-content'].includes(message.role)) revision.pictures++;
        if (message.role === 'chat' && message.chatWash) {
          if (owner && !chatPictures.isActive(owner)) stagedWash.set(owner, [...(stagedWash.get(owner) ?? []), message.chatWash]);
          else applyChatWash(message.chatWash);
        }
        if (message.role === 'card' && message.content) scheduleSnapshot(message.id);
        if (resized && (message.role === 'marker' || message.role === 'bubble')) placementsDirty = true;
        break;
      }
      case 'surface-clear':
        if (message.role === 'card') {
          displayedCards.delete(message.id);
          inactiveCards.delete(message.id);
          clearCardFallback(message.id);
        }
        drop(message.id, message.role); break;
      case 'chat-exit-begin': {
        // The live DOM is still the outgoing binding. Its root follows this
        // same clock so its real controls continue to receive pointer input.
        // An exit may itself be interrupted (for example during restore).
        // Snapshot before releasing its source; the snapshot includes its
        // current position, so the new exit can continue from that frame.
        if (chatExit?.phase === 'parked') {
          // The parked frame is completely offscreen. A staged replacement
          // may have reserved its predecessor, but a newer exit must not
          // resurrect that obsolete picture on screen.
          transitionCarry.clear(); clearSwitchFrame();
        } else if (chatExit && lastSwitchFrame.current) {
          const picture = takeSwitchFrame();
          if (picture) transitionCarry.replace(picture);
        }
        const interrupted = Boolean(chatSwitch);
        if (chatSwitch) interruptChatSwitch();
        if (interrupted) chatPictures.releasePrevious();
        const carried = Boolean(transitionCarry.current);
        if (carried) transitionCarry.reserve(message.id);
        const start = now();
        chatExit = { id: message.id, start, from: message.offset, phase: 'exit', carried, base: message.offset };
        post({ kind: 'chat-exit-start', id: message.id, start: performance.timeOrigin + start, offset: message.offset });
        break;
      }
      case 'chat-exit-restore':
        if (chatExit?.id === message.id && chatExit.phase === 'parked') {
          const start = now(); chatExit = { ...chatExit, start, from: chatSlideDistance(viewport.height, 0), phase: 'restore' };
          post({ kind: 'chat-enter-start', id: message.id, start: performance.timeOrigin + start });
        }
        break;
      case 'chat-exit-cancel':
        if (chatExit?.id === message.id) { chatExit = undefined; transitionCarry.cancel(message.id); }
        if (chatSwitch?.exitOwner === message.id) { chatSwitch = undefined; clearSwitchFrame(); chatPictures.releasePrevious(); }
        break;
      case 'chat-flight-prepare':
        failedChatUploads.delete(message.id);
        if (!message.id.endsWith(':chat')) transitionCarry.reserve(message.id);
        chatPictures.prepare(message.id); break;
      case 'chat-avatar-prepare':
        failedChatUploads.delete(message.id); chatPictures.prepare(message.id); break;
      case 'chat-avatar-check': {
        const ok = Boolean(compositor && !compositor.lost) && !failedChatUploads.has(message.id)
          && Boolean(chatPictures.picture(message.id, key('conversation', 'chat-identity')))
          && Boolean(chatPictures.picture(message.id, key('conversation', 'chat-tail')));
        post({ kind: 'chat-avatar-ready', id: message.id, ok });
        break;
      }
      case 'chat-avatar-adopt': {
        const failed = failedChatUploads.delete(message.cached);
        if (!compositor || compositor.lost || failed || !chatPictures.adopt(message.id, message.cached)) {
          chatPictures.cancel(message.cached); failedChatUploads.add(message.id);
        }
        break;
      }
      case 'chat-avatar-discard':
        failedChatUploads.delete(message.id); chatPictures.cancel(message.id); break;
      case 'chat-transition':
        if (chatSwitch) interruptChatSwitch();
        if (compositor && theme && !failedChatUploads.delete(message.id) && chatPictures.activate(message.id, true, chatFlight?.landed ? chatFlight.id : undefined)) {
          useTransitionCarry(); washHandoff.clear(); activateChatWash(message.id);
          const old = chatPictures.previous.values().next().value;
          const next = [...pictures].find(([id]) => id.endsWith(':chat'))?.[1];
          const started = now();
          const exitOwner = chatExit?.phase === 'parked' ? chatExit.id : undefined;
          // Only conversation switches are presented by the worker. Every
          // same-conversation layout is the live DOM animation, captured per paint.
          chatSwitch = { id: message.id, start: started - (exitOwner ? CHAT_SWITCH_EXIT_MS : 0), layout: true, exitOwner };
          if (exitOwner) { chatExit = undefined; post({ kind: 'chat-enter-start', id: exitOwner, start: performance.timeOrigin + started }); }
          post({ kind: 'chat-motion-activated', id: message.id });
        }
        else { discardChatWash(message.id); chatPictures.cancel(message.id); post({ kind: 'chat-transition-end', id: message.id }); }
        break;
      case 'chat-flight': {
        if (!compositor || !theme || failedChatUploads.delete(message.id)) { releaseTransitionCarry(); discardChatWash(message.id); chatPictures.cancel(message.id); post({ kind: 'chat-flight-end', id: message.id, segment: message.segment, landed: false }); break; }
        // Activating the identity releases the old flight's previous
        // pictures. Preserve any currently displayed transition first.
        if (chatSwitch) interruptChatSwitch();
        transitionCarry.reserve(message.id);
        if (pendingFlightChat && pendingFlightChat.id !== message.id) {
          const abandoned = `${pendingFlightChat.id}:chat`;
          chatPictures.cancel(abandoned); discardChatWash(abandoned); failedChatUploads.delete(abandoned);
          pendingFlightChat = undefined;
        }
        if (!chatPictures.activate(message.id, false)) {
          discardChatWash(message.id); chatPictures.cancel(message.id);
          releaseTransitionCarry();
          post({ kind: 'chat-flight-end', id: message.id, segment: message.segment, landed: false });
          break;
        }
        beginChatFlight(message, now());
        post({ kind: 'chat-motion-activated', id: message.id });
        break;
      }
      case 'chat-flight-chat': {
        if (chatFlight?.id !== message.id || pendingFlightChat?.id !== message.id) { chatPictures.cancel(`${message.id}:chat`); break; }
        if (chatSwitch) interruptChatSwitch();
        const stage = `${message.id}:chat`;
        if (failedChatUploads.delete(stage) || !chatPictures.merge(message.id, stage, Boolean(pendingFlightChat.reveal || message.switching))) {
          discardChatWash(stage); chatPictures.cancel(stage);
          post({ kind: 'chat-flight-end', id: message.id, segment: chatFlight.segment, landed: false });
          break;
        }
        useTransitionCarry();
        washHandoff.clear();
        activateChatWash(stage);
        const started = now();
        if (pendingFlightChat.reveal) chatFlight.reveal = { ...pendingFlightChat.reveal, start: started };
        pendingFlightChat = undefined;
        const exitOwner = chatExit?.phase === 'parked' ? chatExit.id : undefined;
        const switching = Boolean(exitOwner || message.switching);
        if (switching) {
          trace('chat-switch', undefined, `flight-start ${message.id}`);
          chatSwitch = { id: message.id, start: started - (exitOwner ? CHAT_SWITCH_EXIT_MS : 0), exitOwner };
        }
        if (exitOwner) { chatExit = undefined; post({ kind: 'chat-enter-start', id: exitOwner, start: performance.timeOrigin + started }); }
        post({ kind: 'chat-motion-activated', id: message.id });
        break;
      }
      case 'chat-flight-seat': if (chatFlight?.id === message.id) {
        const time = now();
        const sampleTime = chatFlight.awaitingFirstFrame ? chatFlight.start : time;
        const carrierTime = chatFlight.awaitingFirstFrame && !chatFlight.runningCarrier ? chatFlight.carrier?.start ?? time : time;
        const raw = flightSampleAt(chatFlight.samples, sampleTime - chatFlight.start);
        const displayed = carriedFlightSample(raw, chatFlight.carrier, carrierTime);
        const dx = displayed.x - raw.x, dy = displayed.y - raw.y;
        chatFlight.samples = chatFlight.samples.map(sample => ({ ...sample, x: sample.x + dx, y: sample.y + dy }));
        const currentSeat = chatFlight.carrier ? flightCarrierSeat(chatFlight.carrier, carrierTime) : message.from;
        chatFlight.carrier = flightCarrier(currentSeat, message.to, message.duration, message.startedAt - performance.timeOrigin, message.response);
        chatFlight.runningCarrier = true;
      } break;
      case 'chat-flight-retarget': if (chatFlight?.id === message.id) retargetChatFlight(message.to, message.segment, now()); break;
      case 'chat-wash-geometry': {
        const geometry = { rect: message.rect, center: message.center, radius: message.radius, waveRect: message.waveRect,
          ...(message.material ? { material: message.material } : {}) };
        if (chatWash?.id === message.id) Object.assign(chatWash, geometry);
        for (const actions of stagedWash.values()) for (const action of actions) if (action.kind === 'start' && action.id === message.id) Object.assign(action, geometry);
        break;
      }
      case 'chat-wash-cancel':
        if (chatWash?.id === message.id) chatWash = undefined;
        washHandoff.clear(message.id);
        for (const [owner, actions] of stagedWash) {
          const remaining = actions.filter(action => action.id !== message.id);
          if (remaining.length) stagedWash.set(owner, remaining); else stagedWash.delete(owner);
        }
        // A tag can be waiting for this wash before it exposes its native
        // picture. Cancellation ends that wait just like normal completion.
        post({ kind: 'chat-wash-cleared', id: message.id });
        break;
      case 'chat-tag-exit': {
        const time = now(), raw = message.flying ? flightExits.take(chatFlight, message.flightId, time) : undefined;
        const sample = raw && carriedFlightSample(raw, chatFlight && chatFlight.id === message.flightId ? chatFlight.carrier : undefined, time);
        if (message.flying && !sample) {
          drop(message.id, 'chat-tag'); post({ kind: 'chat-tag-end', id: message.id }); break;
        }
        const geometry = sample ? flightExitGeometry(message.rect, message.pivot, sample) : { rect: message.rect, pivot: message.pivot };
        chatTags.set(message.id, { ...message, ...geometry, start: time });
        break;
      }
      case 'chat-tag-retarget': { const tag = chatTags.get(message.id); if (tag) tag.rect = message.rect; break; }
      case 'chat-tag-cancel': retiredTags.delete(message.id); chatTags.delete(message.id); drop(message.id, 'chat-tag'); break;
      case 'chat-arrival':
        // The host sends this after posting both captures, but either upload
        // can still fail. Do not hide the landed circle for a partial arrival.
        if (!pictures.has(key(message.id, 'chat-arrival-plane')) || !pictures.has(key(message.id, 'chat-arrival-content'))) {
          drop(message.id, 'chat-arrival-plane'); drop(message.id, 'chat-arrival-content');
          post({ kind: 'chat-arrival-rejected', id: message.id });
          break;
        }
        // Replace the old overlay only after both new textures exist. This
        // keeps the preceding tag visible on upload failure and prevents two
        // arrivals from being drawn together after a successful replacement.
        for (const id of chatArrivals.keys()) if (id !== message.id) {
          chatArrivals.delete(id); drop(id, 'chat-arrival-plane'); drop(id, 'chat-arrival-content');
        }
        chatArrivals.set(message.id, { ...message, start: now() - message.elapsed, ended: false, trajectory: chatArrivalTrajectory(message.rect.width - message.circle.x - message.circle.width) });
        post({ kind: 'chat-arrival-accepted', id: message.id });
        break;
      case 'chat-arrival-retarget': { const arrival = chatArrivals.get(message.id); if (arrival) arrival.rect = message.rect; break; }
      case 'chat-arrival-handoff': { const arrival = chatArrivals.get(message.id); if (arrival) arrival.handoffCapture = message.capture; break; }
      case 'chat-arrival-cancel':
        chatArrivals.delete(message.id);
        drop(message.id, 'chat-arrival-plane'); drop(message.id, 'chat-arrival-content');
        break;
      case 'chat-flight-end':
        failedChatUploads.delete(message.id);
        failedChatUploads.delete(`${message.id}:chat`);
        discardChatWash(`${message.id}:chat`);
        chatPictures.cancel(`${message.id}:chat`);
        if (pendingFlightChat?.id === message.id) pendingFlightChat = undefined;
        discardChatWash(message.id);
        if (chatSwitch?.id === message.id) {
          if (message.replacing) interruptChatSwitch();
          else { chatSwitch = undefined; clearSwitchFrame(); }
        }
        transitionCarry.cancel(message.id);
        chatPictures.cancel(message.id);
        if (chatFlight?.id === message.id) chatFlight = undefined;
        break;
      case 'detail': {
        if (bitmapMode) break;
        if (message.open) retiredNotes.delete(message.noteId);
        trace('detail', undefined, message.open ? 'open' : 'close');
        const launchAt = Number.isFinite(message.startedAt) ? message.startedAt! - performance.timeOrigin : now();
        if (message.open && detail?.noteId !== message.noteId) {
          if (detail) {
            retireNoteDetail(detail.noteId);
            if (detail.fillTexture) compositor?.release(detail.fillTexture);
            acknowledgeClose(detail.noteId);
          }
          const fillTexture = cardFill(message.noteId);
          detail = { noteId: message.noteId, target: estimatedDetailRect(viewport), content: true, opened: now(), launchAt, fillTexture };
        }
        if (detail?.noteId === message.noteId) {
          if (message.open) detail.launchAt = launchAt;
          retarget(message.open ? 1 : 0);
        }
        else if (!message.open) acknowledgeClose(message.noteId);
        break;
      }
      case 'detail-layout': {
        if (detail?.noteId !== message.noteId) break;
        const changed = ['x', 'y', 'width', 'height'].some(axis => detail!.target[axis as keyof Rect] !== message.target[axis as keyof Rect]);
        detail.target = message.target; detail.content = message.content;
        if (changed && (detail.transition?.targetOpen ?? detail.settled?.open) === 1) retarget(1);
        break;
      }
      case 'pointer': pointer(message); return;
      case 'wheel': wheel(message); return;
      case 'card-click-cancel':
        if (gesture) gesture.clickCancelled = true;
        return;
      case 'snapshot': post({ kind: 'snapshot', state: { lost: compositor?.lost, viewport, camera, notes: [...notes.values()], groups: [...groups.values()],
        bubbles: [...bubbles.values()], relations, placements: placements(), interactive, drawMode: Boolean(drawMode), draft,
        gesture: gesture && { kind: gesture.kind, id: gesture.id, moved: gesture.moved, linkTarget: gesture.linkTarget, current: gesture.current },
        style: theme && { link: theme.lines.link, ring: theme.ring },
        worldChromeUploads: worldChrome.uploads, pictures: [...pictures].map(([id, picture]) => ({ id, rect: picture.rect })), intervals: intervals.splice(0), frameTimings: frameTimings.splice(0), events: events.splice(0),
        detail: detail && { noteId: detail.noteId, target: detail.target, content: detail.content, moving: Boolean(detail.transition), pose: pose(now()) } } }); return;
    }
  } catch (error) { post({ kind: 'error', message: String(error), ...(['init', 'viewport', 'visibility'].includes(message.kind) ? { fatal: true as const } : {}) }); }
  invalidate();
};
