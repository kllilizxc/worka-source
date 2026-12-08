import type { CardRegion } from '../../../card-picture-contract';
import type { PerfJankMotion, PerfJankWorkerEvent } from '../../../perf-jank-contract';
import type { NoteIcon } from '@dsh-workbench/runtime/internal';
import type { Camera, Point, Rect } from './scene';
import type { ConversationGlyph } from '../../conversation-identity';
import type { NoteTagLaunch } from '../../note-surface-motion';

/** Cached pages and workers must agree on the presentation protocol. */
export const PRESENTER_ASSET = 'desktop-presenter-v22.js';

export type WorkerPerfJank = {
  ts: number;
  interval: number;
  cpu: number;
  refreshHz: number;
  motions: PerfJankMotion[];
  cards: number;
  recentEvents: PerfJankWorkerEvent[];
};

/** A snapshot of a canvas child, taken by `HTMLCanvasElement.captureElementImage`.
 * It is transferable and is drawn by the worker without touching the DOM. */
export type ElementImage = { readonly width?: number; readonly height?: number; close?(): void };
export type Rgba = readonly [number, number, number, number];
export type Viewport = { width: number; height: number; dpr: number };
export type ConnectionTone = 'enabled' | 'disabled' | 'running' | 'failed' | 'needs-input';
/** A connection stroke as the DOM overlay styles it; `dash` is [on, off] in screen pixels. */
export type LineStyle = { color: Rgba; width: number; dash: readonly [number, number] | null; opacity: number };
/** One layer of a CSS box-shadow, in CSS pixels. */
/** A rounded rectangle of glass in a full-viewport layer, in viewport pixels. */
export type GlassShape = Rect & { radius: number };
export type ShadowLayer = { x: number; y: number; blur: number; spread: number; color: Rgba };
/** `link` is the link-drag preview; `ring` the focus outline that marks a link target.
 * `cardShadow` and `popoverShadow` are the page's own shadow tokens. `liquid`
 * draws the page controls' glass as refracting liquid glass (experimental, `?glass=liquid`). */
export type ComposerFilter = { blur: number; saturation: number };
export type WorldChromeTheme = {
  font: string; bodySize: number; smallSize: number; captionSize: number; controlHeight: number; touchHeight: number;
  primary: Rgba; success: Rgba; warning: Rgba; danger: Rgba; hover: Rgba; accent: Rgba;
  palettes: Record<string, Rgba>; hoverShadow: ShadowLayer[]; smallShadow: ShadowLayer[]; groupBorder: boolean;
};
export type WorldIntent = { hovered: boolean; focused: boolean; lentSignal: boolean; part?: 'title' | 'menu' | 'resize' };
export type PresenterTheme = { worldChrome?: WorldChromeTheme; composerFilter?: ComposerFilter; scrimFilter?: ComposerFilter; sheetFilters?: readonly [ComposerFilter, ComposerFilter, ComposerFilter]; surface: Rgba; scrim: Rgba; paper: Rgba; ink: Rgba; groupFill: Rgba; cardShadow: ShadowLayer[]; popoverShadow: ShadowLayer[]; liquid: boolean; grid: Rgba; cardRadius: number; detailRadius: number;
  lines: Record<ConnectionTone | 'selected' | 'link', LineStyle>; ring: { color: Rgba; width: number } };

/** Pictures by role. A note owns `card`, `expanded`, `detail`, `identity` and `identity-paper`
 * (its icon and name, which hold the panel while it opens); `group`,
 * `bubble` and `marker` are world surfaces owned by a group, a conversation
 * and a connection; `chrome` (the page's controls) and `chat` are full-viewport layers; */
export type SurfaceRole = 'card' | 'expanded' | 'detail' | 'identity' | 'identity-paper' | 'chrome' | 'chat' | 'chat-identity' | 'chat-tail' | 'chat-tag' | 'chat-arrival-plane' | 'chat-arrival-content' | 'group' | 'bubble' | 'marker' | 'draft';
export type SceneNote = { id: string; x: number; y: number; width: number; height: number; order: number; name?: string; icon?: NoteIcon; summary?: string; staticContent?: boolean; loading?: boolean; authoringLabel?: string };
/** A group moves with the cards and conversations inside it. */
export type SceneGroup = { id: string; x: number; y: number; width: number; height: number; notes: string[]; bubbles: string[]; chrome?: { title: string; count: string; color: string; editing: boolean; menuOpen: boolean } };
export type SceneBubble = { id: string; x: number; y: number; chrome?: { title: string; state: string; palette: string; glyph: ConversationGlyph; selected: boolean; crowded: boolean } };
/** One visible relation, drawn card to card; its label pill is `markerWidth` wide. */
export type SceneRelation = {
  id: string;
  nodeIds: string[];
  enabled?: boolean;
  subscribedNodeIds?: string[];
  activeSourceNodeIds?: string[];
  activeTargetNodeIds?: string[];
  activeFlow?: boolean;
  hideIdleSegments?: boolean;
  tone: ConnectionTone;
  selected: boolean;
  markerWidth: number;
  label?: string;
};
/** A press that began on world DOM and names what it moves. */
export type PointerTarget = { kind: 'group' | 'group-resize' | 'bubble' | 'link'; id: string };
/** Where a world surface is drawn, so its DOM can sit there at rest. */
export type Placement = { id: string; role: SurfaceRole; x: number; y: number; scale: number };
/** A tint handover travels with the picture it belongs to. */
export type ChatWashMaterial = { base: Rgba; glass: Rgba; backdrop?: boolean; peek?: { rect: Rect; color: Rgba; opacity: number } };
export type ChatWashFrame =
  | { kind: 'start'; id: string; rect: Rect; center: Point; radius: number; waveRect?: Rect; from: Rgba; to: Rgba; duration: number; material?: ChatWashMaterial;
    /** Staged before the tag lands: the wash waits at its first frame and runs the moment this flight lands, with no capture in between. */
    awaitFlight?: string }
  | { kind: 'finish'; id: string; immediate?: boolean };

export type ToPresenter =
  | { kind: 'init'; bitmapMode?: boolean; canvas: OffscreenCanvas; viewport: Viewport; theme: PresenterTheme; camera: Camera; reducedMotion: boolean }
  | { kind: 'viewport'; viewport: Viewport }
  | { kind: 'visibility'; hidden: boolean }
  | { kind: 'theme'; theme: PresenterTheme; reducedMotion: boolean }
  /** Each entry into range drawing owns its result. A draft is a drawn range awaiting its name. */
  | { kind: 'scene'; notes: SceneNote[]; groups: SceneGroup[]; bubbles: SceneBubble[]; relations: SceneRelation[]; drawMode: false | { requestId: number }; draft?: Rect }
  | { kind: 'composer-backdrop'; generation: number; canvas?: OffscreenCanvas; peekCanvas?: OffscreenCanvas }
  | { kind: 'detail-backdrop'; generation: number; canvas?: OffscreenCanvas }
  | { kind: 'sheet-backdrop'; generation: number; canvas?: OffscreenCanvas }
  | { kind: 'camera'; camera: Camera }
  | { kind: 'world-intent'; id: string; role: 'group' | 'bubble' | 'marker'; intent: WorldIntent; pop?: boolean; dip?: boolean }
  /** A camera command: the presenter glides there and reports it like a gesture. */
  | { kind: 'camera-to'; camera: Camera; persist: boolean }
  /** `rect` is the picture's box: world size for world surfaces, viewport position for the others.
   * A card's rect starts at minus the margin its picture has around the card.
   * `content` is where a card's own live view sits in it, set only while that view is live and at rest.
   * `glass` is where a full-viewport layer's liquid glass lies. */
  | { kind: 'surface'; id: string; role: SurfaceRole; image: ElementImage; rect: Rect; content?: Rect; composer?: Rect; composerSeat?: GlassShape; hovered?: boolean; glass?: GlassShape[]; flightId?: string; flightTransient?: boolean; flightPrevious?: boolean; chatWash?: ChatWashFrame; chatContentRevision?: number; chatCapture?: number }
  | { kind: 'card-picture'; usageContent?: boolean; noteId: string; bitmap: ImageBitmap; width: number; height: number; version?: string; regions?: CardRegion[]; changedAt?: number; bare?: boolean }
  | { kind: 'card-inactive'; noteId: string; fallback?: string; timedOut?: boolean; awaitingVersion?: string }
  /** The host advances this epoch before accepting any later click reply. */
  | { kind: 'card-click-cancel'; clickEpoch?: number }
  | { kind: 'card-status'; noteId: string; status?: string }
  | { kind: 'note-icon'; noteId: string; src: string; bitmap: ImageBitmap }
  | { kind: 'surface-clear'; id: string; role: SurfaceRole }
  | { kind: 'detail'; noteId: string; open: boolean; startedAt?: number }
  /** Identity pictures are uploaded before starting; an existing flight is smoothly replaced. */
  | { kind: 'chat-flight-prepare'; id: string }
  | { kind: 'chat-avatar-prepare'; id: string }
  | { kind: 'chat-avatar-check'; id: string }
  | { kind: 'chat-avatar-adopt'; id: string; cached: string }
  | { kind: 'chat-avatar-discard'; id: string }
  | { kind: 'chat-exit-begin'; id: string; offset: number }
  | { kind: 'chat-exit-restore'; id: string }
  | { kind: 'chat-exit-cancel'; id: string }
  | { kind: 'chat-transition'; id: string; duration: number }
  | { kind: 'chat-flight'; id: string; segment: number; previousId?: string; from: Point; to: Rect; noteId?: string; launch?: NoteTagLaunch; startedAt: number; reveal?: { rect: Rect }; seatMotion?: { from: Rect; duration: number; startedAt: number; replacement?: boolean }; switching?: boolean }
  | { kind: 'chat-flight-seat'; id: string; from: Rect; to: Rect; duration: number; response: number; startedAt: number }
  | { kind: 'chat-flight-chat'; id: string; switching?: boolean }
  | { kind: 'chat-flight-retarget'; id: string; segment: number; to: Rect }
  | { kind: 'chat-wash-geometry'; id: string; rect: Rect; center: Point; radius: number; waveRect?: Rect; material?: ChatWashMaterial }
  | { kind: 'chat-wash-cancel'; id: string }
  | { kind: 'chat-tag-exit'; id: string; rect: Rect; pivot: Point; flying: boolean; flightId?: string; destination?: Point }
  | { kind: 'chat-tag-retarget'; id: string; rect: Rect }
  | { kind: 'chat-tag-cancel'; id: string }
  | { kind: 'chat-arrival'; id: string; rect: Rect; circle: Rect; label: Rect; elapsed: number }
  | { kind: 'chat-arrival-retarget'; id: string; rect: Rect }
  /** The next live chat capture contains the final native tag. */
  | { kind: 'chat-arrival-handoff'; id: string; capture: number }
  | { kind: 'chat-arrival-cancel'; id: string }
  /** Release the held landing or cancel the active flight. */
  | { kind: 'chat-flight-end'; id: string; replacing?: boolean }
  /** The panel the card becomes; `content` when the note's own frame fills it. */
  | { kind: 'detail-layout'; noteId: string; target: Rect; content: boolean }
  /** The host stamps `clickEpoch` before posting; a gesture keeps its press's epoch. */
  | { kind: 'pointer'; type: 'down' | 'move' | 'up' | 'cancel' | 'leave'; x: number; y: number; button: number; pointerId: number; pointerType?: string; eventTime?: number; isPrimary?: boolean; target?: PointerTarget; clickEpoch?: number }
  | { kind: 'wheel'; x: number; y: number; dx: number; dy: number; pinch: boolean }
  | { kind: 'snapshot' };

/** `moving` makes the expanded DOM inert; `open` returns its native input. */
export type DetailPhase = 'moving' | 'open' | 'closed';
export type FromPresenter =
  | { kind: 'presenter-ready' }
  /** The transferred material canvas has its first usable board frame, or lost it. */
  | { kind: 'composer-backdrop'; generation: number; ready: boolean }
  | { kind: 'detail-backdrop'; generation: number; ready: boolean }
  | { kind: 'sheet-backdrop'; generation: number; ready: boolean }
  | { kind: 'content-in-viewport'; noteIds: string[] }
  | { kind: 'card-hover'; noteId: string | null }
  | { kind: 'card-presented'; noteId: string; version: string; duration?: number }
  | { kind: 'card-click'; noteId: string; version: string; regionId: string; controlKey?: string; point: Point; clickEpoch: number; whenReady?: boolean }
  | { kind: 'chat-avatar-ready'; id: string; ok: boolean }
  | { kind: 'chat-capture-published'; capture: number }
  | { kind: 'chat-exit-start'; id: string; start: number; offset: number }
  | { kind: 'chat-exit-end'; id: string }
  | { kind: 'chat-enter-start'; id: string; start: number; from?: number }
  | { kind: 'chat-exit-park'; id: string }
  | { kind: 'chat-switch-rebase'; id: string; start: number; offset: number }
  | { kind: 'chat-enter-end'; id: string }
  | { kind: 'chat-motion-activated'; id: string }
  | { kind: 'surface-retry'; id: string; role: SurfaceRole }
  | { kind: 'open'; noteId: string }
  /** A card was tapped; `local` is in its frontend's own unscaled box, margin included. */
  | { kind: 'tap'; noteId: string; local: Point }
  | { kind: 'dismiss'; noteId: string }
  | { kind: 'activate'; noteId: string }
  | { kind: 'move'; noteId: string; x: number; y: number }
  | { kind: 'move-group'; id: string; x: number; y: number; dx: number; dy: number }
  | { kind: 'resize-group'; id: string; width: number; height: number }
  | { kind: 'move-bubble'; id: string; x: number; y: number }
  /** `anchor` is the bubble's screen centre, where its conversation opens from. */
  | { kind: 'tap-bubble'; id: string; anchor: Point }
  | { kind: 'select-connection'; id: string }
  /** The card a link drag is over, to highlight it. */
  | { kind: 'link-target'; id: string | null }
  | { kind: 'link'; fromId: string; toId: string; anchor: Point }
  /** A range drawn in draw mode, in world coordinates, at least the minimum range size. */
  | { kind: 'draw'; requestId: number; rect: Rect }
  | { kind: 'draw-cancel'; requestId: number }
  /** `persist` false keeps a view-only move out of the desk's saved camera. */
  | { kind: 'camera'; camera: Camera; persist: boolean }
  /** False while anything moves: world DOM is stale until the scene rests. */
  | { kind: 'interactive'; interactive: boolean }
  /** Sent as the scene comes to rest (screen space in canvas mode, world space in picture mode). */
  | { kind: 'placements'; placements: Placement[] }
  /** Single-plane camera transform for picture-mode world DOM (O(1) pan/zoom on the GPU compositor). */
  | { kind: 'world-camera'; camera: Camera }
  | { kind: 'detail-phase'; noteId: string; phase: DetailPhase }
  | { kind: 'chat-flight-end'; id: string; segment: number; landed: boolean }
  /** The circle is about to land: the host may stage what must start with the landing. Posted once per flight. */
  | { kind: 'chat-flight-landing'; id: string; segment: number }
  | { kind: 'chat-transition-end'; id: string }
  | { kind: 'chat-wash-end'; id: string }
  | { kind: 'chat-wash-cleared'; id: string }
  | { kind: 'chat-wash-discarded'; id: string }
  | { kind: 'chat-wash-error'; id: string }
  | { kind: 'chat-tag-end'; id: string }
  /** Arrival textures were accepted together, or could not be uploaded. */
  | { kind: 'chat-arrival-accepted'; id: string }
  | { kind: 'chat-arrival-rejected'; id: string }
  | { kind: 'chat-arrival-end'; id: string }
  | { kind: 'cursor'; cursor: string }
  | { kind: 'error'; message: string; fatal?: true }
  /** A card's live view, read back as a PNG once it settles; `capturedAt` is the wall-clock time of its picture. */
  | { kind: 'card-snapshot'; noteId: string; image: Blob; width: number; height: number; capturedAt: number }
  /** Batched frame-drop telemetry emitted after motion settles or at a bounded cadence. */
  | { kind: 'perf-jank'; samples: WorkerPerfJank[] }
  /** Diagnostics: what the presenter holds and is drawing. */
  | { kind: 'snapshot'; state: unknown };
