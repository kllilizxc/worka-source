import { bubbleDisplayMode, crowdedBubbleIds } from './bubble-placement';
import { LoaderCircle } from "lucide-react";
import { Button } from '@realiz3r/worka-ui/components/ui/button';
import { NoteAuthoringPreview } from './NoteAuthoringPreview';
import { UsageVisitContext } from './usage-visit';
import { observeCompactViewport } from './usage-visibility';
import { useDesktopRenderer } from './desktop/context';
import { useHostLocale } from './locales';
import { watchBoardFocus } from './board-focus';
import { ui } from './ui-copy';
import { modKey } from './ShortcutsSheet';
import { NoteArrivalTracker, NoteArrivalMotion } from './note-arrival';
import { noteIdentityStyle } from './note-palette';
import { cameraForCommand, cameraShowsBox, cameraViewportRect, canvasGridTransform, fitCamera, zoomCameraAt, type CameraBox, type CameraCommand, type CameraCommands } from "./canvas-camera";
import { createCanvasTouchGesture } from "./canvas-touch-gesture";
import { mobileNoteReadingOrder } from "../mobile-note-order";
import { useMobileNoteReorder } from "./use-mobile-note-reorder";
import { useEscapeBack, escapeLayer } from "./use-escape-back";
import { createPortal } from 'react-dom';
import { groupNotes, groupBubbles } from './canvas-groups';
import { DEFAULT_COMPACT_HEIGHT, NOTE_HEADER_HEIGHT } from "../widget-layout";
import { GitBranch, GripVertical, Layers3, Maximize, Maximize2, MessageCircle, MoreHorizontal, Move, Pencil, SquareDashed, Trash, Waypoints, ZoomIn, ZoomOut } from 'lucide-react';
import { memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type RefObject, type ReactNode, type CSSProperties, type Dispatch, type SetStateAction, type PointerEvent as ReactPointerEvent } from 'react';
import { type CanvasGroup, type NoteId, type NoteSummary, type SessionId, type SessionSummary, type SessionInteraction, type SkillConnectionSummary } from './api';
import type { CameraStore } from './camera-store';
import { ConnectionOverlay, connectionEdgePath } from './ConnectionOverlay';
import { ConversationBubble, noteActivityEntry, type BubblePlacement, type ConversationBubbleView, type NoteActivityEntry } from './ConversationBubble';
import { ConversationIcon } from './ConversationIcon';
import { conversationAccent, conversationIdentity, type ConversationGlyph } from './conversation-identity';
import { dispatchCanvasLayoutChange, readCanvasGeometry, registerCanvasGeometryWorld, subscribeCanvasGeometry } from './canvas-geometry';
import { LINK_DRAG_IDLE, linkDragStep, type LinkDragEvent, type LinkDragState } from './link-drag';
import { LinkifiedText } from './LinkifiedText';
import { noteViewSource } from './note-view-source';
import { BackgroundHostContext } from './runtime-contexts';
import { NoteLoadingCard } from './NoteLoadingCard';
import { NoteCardHost, NoteFrontendSlot, useCompactOverview, type CanvasFrontendEvents } from './NoteFrontendHost';
import { type Anchor, type Camera, type RuntimeSessionOpener } from './ui-types';
import { GROUP_DEFAULT_COLOR, NOTE_DEFAULT_WIDTH } from './view-model';

const EMPTY_INTERACTIONS: readonly SessionInteraction[] = [];
const EMPTY_CONNECTIONS: SkillConnectionSummary[] = [];
export const MOBILE_RECENT_BUBBLE_LIMIT = 3;

export const CanvasBoard = memo(function CanvasBoard({ cameraCommands, notificationBaseline = 0, notes, mobileOrder, onReorderNote, sessions, interactions = EMPTY_INTERACTIONS, bubbles, placedBubbles = bubbles, recentBubbleId, getBubbleActivityTime, selectedSessionId, onOpenBubble, onOpenRecent, onOpenSession, onMoveBubble, onRemoveBubble, groups, skillConnections = EMPTY_CONNECTIONS, showAllConnections, onToggleConnections, connectionFocusNoteId, selectedConnectionId, onSelectConnections, onSelectConnection, cameraStore, drawMode, drawRect, onCameraChange, onOpenBlank, onOpenLink, onOpenNote, onOpenDetails, onMoveNote, onMoveGroup, onResizeGroup, onRenameGroup, onDrawStart, onDrawCancel, onDrawComplete, onCreateGroup, onDeleteGroup }: {
  /** Toolbar, keyboard and command-palette camera moves; the canvas animates them. */
  cameraCommands?: CameraCommands;
  notificationBaseline?: number;
  notes: NoteSummary[];
  mobileOrder?: readonly string[];
  onReorderNote?: (noteId: string, beforeId: string | null) => Promise<readonly string[]>;
  sessions: SessionSummary[];
  interactions?: readonly SessionInteraction[];
  bubbles: ConversationBubbleView[];
  /** Saved membership, independent of presentation-only auto-hide. */
  placedBubbles?: BubblePlacement[];
  recentBubbleId?: string;
  getBubbleActivityTime?: (id: string) => string | undefined;
  selectedSessionId?: SessionId;
  onOpenBubble: (session: BubblePlacement, anchor: Anchor) => void;
  onOpenRecent?: () => void;
  onOpenSession: RuntimeSessionOpener;
  onMoveBubble: (sessionId: SessionId, position: Anchor) => Promise<void>;
  onRemoveBubble: (sessionId: SessionId) => void;
  groups: CanvasGroup[];
  skillConnections?: SkillConnectionSummary[];
  /** Draw every registered relation, not only the focused note's. */
  showAllConnections: boolean;
  onToggleConnections: () => void;
  connectionFocusNoteId: NoteId | null;
  selectedConnectionId?: string | null;
  onSelectConnections: (noteId: NoteId) => void;
  onSelectConnection: (relation: SkillConnectionSummary) => void;
  cameraStore: CameraStore;
  drawMode: boolean;
  drawRect: CanvasGroup | null;
  onCameraChange: (camera: Camera) => void;
  onOpenBlank: (anchor: Anchor, canvasPosition?: Anchor) => void;
  /** A link was dragged from one note and released on another. */
  onOpenLink: (fromId: NoteId, toId: NoteId, anchor: Anchor) => void;
  onOpenNote: (note: NoteSummary, anchor: Anchor, activity?: NoteActivityEntry) => void;
  onOpenDetails: (noteId: NoteId, showState?: boolean, runId?: string) => void;
  onMoveNote: (note: NoteSummary, x: number, y: number) => void;
  onMoveGroup: (group: CanvasGroup, x: number, y: number, dx: number, dy: number, bubbles: BubblePlacement[]) => void;
  onResizeGroup: (group: CanvasGroup, width: number, height: number) => void;
  onRenameGroup: (group: CanvasGroup, name: string) => void;
  onDrawStart: () => void;
  onDrawCancel: () => void;
  onDrawComplete: (rect: CanvasGroup) => void;
  onCreateGroup: (name: string) => void;
  onDeleteGroup: (group: CanvasGroup) => void;
}) {
  useHostLocale();
  const compactOverview = useCompactOverview();
  const mobileSummary = Boolean(compactOverview && onOpenRecent);
  const mobileOrderedBubbles = useMemo(() => {
    if (!mobileSummary) return [];
    const sorted = [...bubbles].sort((a, b) => (getBubbleActivityTime?.(b.id) ?? '').localeCompare(getBubbleActivityTime?.(a.id) ?? ''));
    const pinned = sorted.find(session => session.id === selectedSessionId)
      ?? sorted.find(session => session.id === recentBubbleId);
    return pinned ? [pinned, ...sorted.filter(session => session.id !== pinned.id)] : sorted;
  }, [bubbles, getBubbleActivityTime, mobileSummary, recentBubbleId, selectedSessionId]);
  const visibleBubbles = useMemo(
    () => mobileSummary ? mobileOrderedBubbles.slice(0, MOBILE_RECENT_BUBBLE_LIMIT) : bubbles,
    [bubbles, mobileOrderedBubbles, mobileSummary],
  );
  const mobileStackItems = useMemo(() => {
    if (!mobileSummary) return [];
    const remaining = mobileOrderedBubbles.slice(visibleBubbles.length);
    const picked: Array<{ id: string; glyph: ConversationGlyph; accent: string }> = [];
    const seen = new Set<string>();
    const pushBubble = (item: ConversationBubbleView) => {
      if (seen.has(item.id) || picked.length >= 3) return;
      seen.add(item.id);
      picked.push({ id: item.id, glyph: item.identity.glyph, accent: conversationAccent(item.identity.palette) });
    };
    for (const item of remaining) pushBubble(item);
    for (const item of mobileOrderedBubbles) pushBubble(item);
    if (picked.length < 3) {
      const sortedSessions = [...sessions].sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''));
      for (const session of sortedSessions) {
        if (seen.has(session.id) || picked.length >= 3) continue;
        seen.add(session.id);
        const identity = conversationIdentity(session.id, session.paletteId);
        picked.push({ id: session.id, glyph: identity.glyph, accent: conversationAccent(identity.palette) });
      }
    }
    return picked;
  }, [mobileOrderedBubbles, mobileSummary, sessions, visibleBubbles.length]);
  const crowdedBubbles = useMemo(() => crowdedBubbleIds(visibleBubbles), [visibleBubbles]);
  const backgroundHost = useContext(BackgroundHostContext);
  const camera = useSyncExternalStore(cameraStore.subscribe, cameraStore.getSnapshot, cameraStore.getSnapshot);
  const [activationOrder,setActivationOrder] = useState<Record<string,number>>({});
  const stacking = useMemo(() => new Map([...notes].sort((a,b)=>Math.max(activationOrder[a.id]??0,a.zIndex??0)-Math.max(activationOrder[b.id]??0,b.zIndex??0)).map((note,index)=>[note.id,index+4])), [notes, activationOrder]);
  const notesRef = useRef(notes); notesRef.current = notes;
  const activateNote = useCallback((noteId: NoteId) => {
    backgroundHost?.reportCompact({ type: "activate", noteId });
    setActivationOrder(current => {
      // Advance beyond persisted ordering too, even with equal timestamps.
      const highest = Math.max(0, ...notesRef.current.map(note => Math.max(current[note.id] ?? 0, note.zIndex ?? 0)));
      if (current[noteId] === highest) return current;
      return { ...current, [noteId]: highest + 1 };
    });
  }, [backgroundHost]);
  const boardRef = useRef<HTMLDivElement>(null);
  const [arrivals] = useState(() => new NoteArrivalTracker());
  const [arrivalMotion] = useState(() => new NoteArrivalMotion());
  useLayoutEffect(() => { arrivalMotion.cancel(); }, [notificationBaseline, arrivalMotion]);
  useLayoutEffect(() => {
    const ids = arrivals.update(notes, notificationBaseline);
    if (boardRef.current) arrivalMotion.enter(boardRef.current, ids, notes);
  }, [notes, notificationBaseline, arrivals, arrivalMotion]);
  useEffect(() => {
    const cancel = () => arrivalMotion.cancel();
    const preference = window.matchMedia?.('(prefers-reduced-motion: reduce)');
    const stopCamera = cameraStore.subscribe(cancel);
    window.addEventListener('pointerdown', cancel); window.addEventListener('scroll', cancel, true);
    window.addEventListener('resize', cancel); preference?.addEventListener('change', cancel);
    return () => { stopCamera(); window.removeEventListener('pointerdown', cancel); window.removeEventListener('scroll', cancel, true); window.removeEventListener('resize', cancel); preference?.removeEventListener('change', cancel); cancel(); };
  }, [arrivalMotion, cameraStore]);
  const worldRef = useRef<HTMLDivElement>(null);
  const reorderAnnouncement = useMobileNoteReorder(worldRef, mobileNoteReadingOrder(notes), mobileOrder, onReorderNote);
  const gridRef = useRef<HTMLDivElement>(null);
  const suppressGestureClick = useRef(false);
  const touchGestureRef = useRef(createCanvasTouchGesture());
  const cancelCanvasDragRef = useRef<() => void>(() => {});
  const panRef = useRef<{ startX: number; startY: number; lastX: number; lastY: number; lastMoveAt: number; vx: number; vy: number; moveSamples: number; camera: Camera; moved: boolean; pointerType?: string } | null>(null);
  const panInertiaRafRef = useRef<number | null>(null);
  const boardOffsetRef = useRef<{ left: number; top: number } | null>(null);
  const dragNoteRef = useRef<{ note: NoteSummary; startX: number; startY: number; scale: number; pointerId: number; pointerType?: string; startedAt: number; moved: boolean } | null>(null);
  const dragGroupRef = useRef<{ group: CanvasGroup; notes: NoteSummary[]; bubbles: BubblePlacement[]; startX: number; startY: number; scale: number; pointerId: number; pointerType?: string; startedAt: number; moved: boolean } | null>(null);
  const touchPickedRef = useRef<{ kind: "note" | "group"; id: string } | null>(null);
  const resizeGroupRef = useRef<{ group: CanvasGroup; startX: number; startY: number; scale: number; pointerId: number; width: number; height: number; moved: boolean } | null>(null);
  const drawGestureRef = useRef<HTMLDivElement>(null);
  const drawRef = useRef<{ startX: number; startY: number; currentX: number; currentY: number } | null>(null);
  const linkDragRef = useRef<LinkDragState>(LINK_DRAG_IDLE);
  const linkPreviewRef = useRef<SVGPathElement>(null);
  const [linking, setLinking] = useState(false);
  const panRafRef = useRef<number | null>(null);
  const nextCameraRef = useRef<Camera | null>(null);
  const wheelCommitRef = useRef<number | null>(null);
  const cameraRef = useRef(camera);
  const appliedCameraRef = useRef<Camera | null>(null);
  const stopPanInertia = useCallback((commit = false) => {
    if (panInertiaRafRef.current !== null) {
      window.cancelAnimationFrame(panInertiaRafRef.current);
      panInertiaRafRef.current = null;
      if (boardRef.current) delete boardRef.current.dataset.pointerGesture;
      if (commit && nextCameraRef.current) {
        const settled = nextCameraRef.current;
        nextCameraRef.current = null;
        const rootStyle = document.documentElement.style;
        const rect = boardOffsetRef.current ?? boardRef.current?.getBoundingClientRect();
        rootStyle.setProperty("--worka-camera-x", `${settled.x + (rect?.left ?? 0)}px`);
        rootStyle.setProperty("--worka-camera-y", `${settled.y + (rect?.top ?? 0)}px`);
        rootStyle.setProperty("--worka-camera-scale", String(settled.scale));
        onCameraChange(settled);
      }
    }
  }, [onCameraChange]);
  // Pan/zoom gestures write the world transform imperatively per frame; React
  // state is committed once the gesture settles, so a gesture costs no renders.
  const applyCamera = useCallback((next: Camera, inFlight = false) => {
    const previous = appliedCameraRef.current;
    const changed = !previous || previous.x !== next.x || previous.y !== next.y || previous.scale !== next.scale;
    if (!inFlight || document.querySelector("[data-comment-anchor], .workbench-floating-component")) {
      const rootStyle = document.documentElement.style;
      const boardRect = (inFlight ? boardOffsetRef.current : null) ?? boardRef.current?.getBoundingClientRect();
      if (boardRect && !inFlight) boardOffsetRef.current = { left: boardRect.left, top: boardRect.top };
      rootStyle.setProperty("--worka-camera-x", `${next.x + (boardRect?.left ?? 0)}px`);
      rootStyle.setProperty("--worka-camera-y", `${next.y + (boardRect?.top ?? 0)}px`);
      rootStyle.setProperty("--worka-camera-scale", String(next.scale));
    }
    cameraRef.current = next;
    const world = worldRef.current;
    if (world) {
      world.style.transform = `translate3d(${next.x}px, ${next.y}px, 0) scale(${next.scale})`;
      const display = bubbleDisplayMode(next.scale);
      if (world.dataset.conversationDisplay !== display) world.dataset.conversationDisplay = display;
    }
    const grid = gridRef.current;
    if (grid) {
      grid.style.setProperty("--grid-transform", canvasGridTransform(next));
      grid.style.setProperty("--grid-scale", String(next.scale));
    }
    appliedCameraRef.current = next;
    if (changed) dispatchCanvasLayoutChange(world, next.scale, "camera");
  }, []);
  const commitCamera = useCallback(() => {
    const next = nextCameraRef.current;
    nextCameraRef.current = null;
    if (next) {
      applyCamera(next, false);
      onCameraChange(next);
    }
  }, [applyCamera, onCameraChange]);
  const [renamingGroup, setRenamingGroup] = useState<string | null>(null);
  const [groupName, setGroupName] = useState("");
  const [activeGroupMenuId, setActiveGroupMenuId] = useState<string | null>(null);
  useEscapeBack(Boolean(activeGroupMenuId || renamingGroup || drawMode || drawRect || linking), escapeLayer.canvas + 1, () => {
    if (linkDragRef.current.phase === "dragging") stepLinkRef.current({ type: "cancel" }, { x: 0, y: 0 });
    else if (renamingGroup) setRenamingGroup(null);
    else if (activeGroupMenuId) setActiveGroupMenuId(null);
    else { drawRef.current = null; if (drawGestureRef.current) drawGestureRef.current.hidden = true; onDrawCancel(); }
  }, undefined, () => {
    if (linkDragRef.current.phase === "dragging") stepLinkRef.current({ type: "cancel" }, { x: 0, y: 0 });
    setRenamingGroup(null); setActiveGroupMenuId(null);
    drawRef.current = null; if (drawGestureRef.current) drawGestureRef.current.hidden = true;
    onDrawCancel();
  });
  const [drawDraftName, setDrawDraftName] = useState(ui("新范围"));
  const drawInputRef = useRef<HTMLInputElement>(null);

  const restoreCamera = useCallback((next: Camera) => {
    stopPanInertia(false);
    if (panRafRef.current !== null) window.cancelAnimationFrame(panRafRef.current);
    panRafRef.current = null;
    if (wheelCommitRef.current !== null) window.clearTimeout(wheelCommitRef.current);
    wheelCommitRef.current = null;
    nextCameraRef.current = null;
    panRef.current = null;
    applyCamera(next, false);
  }, [applyCamera, stopPanInertia]);
  // Only this effect and gesture frames own transforms. A committed/restored
  // camera supersedes any older gesture, before the browser paints.
  useLayoutEffect(() => restoreCamera(camera), [camera, restoreCamera]);
  /** Programmatic moves glide: each frame goes through applyCamera like a gesture frame, and the end commits once. */
  const cameraAnimation = useRef<number | null>(null);
  const stopCameraAnimation = () => {
    stopPanInertia(false);
    if (cameraAnimation.current !== null) window.cancelAnimationFrame(cameraAnimation.current);
    cameraAnimation.current = null;
  };
  /** A view-only move (persist false) frames this screen without replacing the view the desk saves for every device. */
  const animateCamera = (target: Camera, persist = true) => {
    stopCameraAnimation();
    const from = cameraRef.current;
    if (from.x === target.x && from.y === target.y && from.scale === target.scale) return;
    const commit = () => { restoreCamera(target); if (persist) onCameraChange(target); else cameraStore.set(target); };
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) { commit(); return; }
    const started = performance.now();
    const duration = 340;
    const frame = (now: number) => {
      const t = Math.min(1, (now - started) / duration);
      const eased = 1 - Math.pow(1 - t, 3);
      if (t >= 1) { cameraAnimation.current = null; commit(); return; }
      applyCamera({
        scale: from.scale * Math.pow(target.scale / from.scale, eased),
        x: from.x + (target.x - from.x) * eased,
        y: from.y + (target.y - from.y) * eased,
      });
      cameraAnimation.current = window.requestAnimationFrame(frame);
    };
    cameraAnimation.current = window.requestAnimationFrame(frame);
  };
  useEffect(() => () => stopCameraAnimation(), []);
  const contentRef = useRef<CameraBox[]>([]);
  contentRef.current = [
    ...notes.map(note => ({ x: note.x, y: note.y, width: note.width ?? NOTE_DEFAULT_WIDTH, height: (note.height ?? DEFAULT_COMPACT_HEIGHT) + (note.viewUrl ? 0 : NOTE_HEADER_HEIGHT) })),
    ...groups.map(group => ({ x: group.x, y: group.y, width: group.width, height: group.height })),
    ...bubbles.filter(session => session.canvasPosition).map(session => ({ x: session.canvasPosition!.x, y: session.canvasPosition!.y, width: 48, height: 48 })),
  ];
  const viewport = () => {
    const rect = boardRef.current?.getBoundingClientRect();
    return { width: rect?.width ?? window.innerWidth, height: rect?.height ?? window.innerHeight };
  };
  const cameraFor = (command: CameraCommand): Camera => cameraForCommand(command, cameraRef.current, contentRef.current, viewport());
  const runCameraCommand = useRef<(command: CameraCommand, persist?: boolean) => void>(() => {});
  runCameraCommand.current = (command, persist) => animateCamera(cameraFor(command), persist);
  const runCameraCallback = useCallback((command: CameraCommand) => runCameraCommand.current(command), []);
  useEffect(() => cameraCommands?.subscribe(command => runCameraCommand.current(command)), [cameraCommands]);
  useEffect(() => cameraCommands?.attach({
    viewportRect() {
      if (!boardRef.current || window.innerWidth <= 768) return;
      return cameraViewportRect(cameraRef.current, viewport());
    },
    reveal(box) {
      if (!boardRef.current || window.innerWidth <= 768) return;
      if (!cameraShowsBox(cameraRef.current, box, viewport())) runCameraCommand.current({ kind: 'focus', box });
    },
  }), [cameraCommands]);
  useEffect(() => watchBoardFocus(document, () => cameraRef.current, command => runCameraCommand.current(command)), []);
  // A desk that opens with none of its notes in view (a view saved on a wider screen, or opened folded and then unfolded)
  // frames them instead of showing an empty grid. Once per desk: after that, the view is the person's.
  const framedOnOpen = useRef(false);
  const frameInitialNotes = useCallback(() => {
    const currentNotes = notesRef.current;
    if (window.innerWidth <= 768 || framedOnOpen.current || !currentNotes.length) return;
    const { width, height } = viewport();
    // A canvas that is not laid out yet has nothing to judge visibility against.
    if (width < 1 || height < 1) return;
    framedOnOpen.current = true;
    const currentCam = cameraRef.current;
    const coarse = window.matchMedia?.('(pointer: coarse)')?.matches === true;
    if (notesNeedFraming(currentNotes, currentCam, { width, height })) {
      const fitted = fitCamera(currentNotes.map(n => ({ x: n.x, y: n.y, width: n.width ?? NOTE_DEFAULT_WIDTH, height: n.height ?? DEFAULT_COMPACT_HEIGHT })), { width, height });
      if (coarse && fitted.scale < 0.65) {
        const primary = currentNotes.slice().sort((a, b) => (a.y - b.y) || (a.x - b.x))[0]!;
        const scale = 0.65;
        applyCamera({ scale, x: Math.round(Math.max(48, width * 0.12) - primary.x * scale), y: Math.round(92 - primary.y * scale) });
      } else {
        runCameraCommand.current({ kind: 'fit' }, false);
      }
    } else if (coarse && currentCam.scale < 0.55) {
      const scale = 0.65;
      const cx = width / 2, cy = height / 2;
      applyCamera({ scale, x: Math.round(cx - (cx - currentCam.x) / currentCam.scale * scale), y: Math.round(cy - (cy - currentCam.y) / currentCam.scale * scale) });
    }
  }, [applyCamera]);
  useEffect(() => { frameInitialNotes(); }, [notes, frameInitialNotes]);
  useEffect(() => {
    const media = window.matchMedia?.('(max-width: 768px)');
    if (!media) return;
    let frame = 0;
    const onCross = () => {
      cancelAnimationFrame(frame);
      if (!media.matches) frame = requestAnimationFrame(frameInitialNotes);
    };
    media.addEventListener('change', onCross);
    return () => {
      cancelAnimationFrame(frame);
      media.removeEventListener('change', onCross);
    };
  }, [frameInitialNotes]);

  useEffect(() => {
    const world = worldRef.current;
    if (!world) return;
    return registerCanvasGeometryWorld(world, cameraRef.current.scale);
  }, []);

  const noteLayoutSignature = useMemo(
    () => JSON.stringify(notes.map((note) => [note.id, note.x, note.y, note.width ?? null, note.height ?? null])),
    [notes],
  );
  useEffect(() => {
    dispatchCanvasLayoutChange(worldRef.current, cameraRef.current.scale, "layout");
  }, [noteLayoutSignature]);

  const toWorld = useCallback((clientX: number, clientY: number) => {
    const rect = boardRef.current?.getBoundingClientRect();
    if (!rect) return { x: 0, y: 0 };
    const { x, y, scale } = cameraRef.current;
    return { x: (clientX - rect.left - x) / scale, y: (clientY - rect.top - y) / scale };
  }, []);

  const isMobile = useCallback(() => typeof window !== "undefined" && window.innerWidth <= 768, []);

  /** Advance the link drag: redraw the preview path, mark the hovered card, open the conversation on a release over a card. */
  const stepLink = (event: LinkDragEvent, client: { x: number; y: number }) => {
    const previous = linkDragRef.current;
    const { state, outcome } = linkDragStep(previous, event);
    linkDragRef.current = state;
    const noteElement = (id: string | null) => id ? document.querySelector<HTMLElement>(`.note-card[data-note-id="${CSS.escape(id)}"]`) : null;
    const previousTarget = previous.phase === "dragging" ? previous.targetId : null;
    const nextTarget = state.phase === "dragging" ? state.targetId : null;
    if (previousTarget !== nextTarget) {
      noteElement(previousTarget)?.classList.remove("is-link-target");
      noteElement(nextTarget)?.classList.add("is-link-target");
    }
    const preview = linkPreviewRef.current;
    if (state.phase === "dragging") {
      const boxes = readCanvasGeometry(worldRef.current, cameraRef.current.scale)?.boxes;
      const from = boxes?.get(state.fromId);
      const pointer = toWorld(client.x, client.y);
      const to = (state.targetId && boxes?.get(state.targetId)) || { x: pointer.x, y: pointer.y, width: 0, height: 0 };
      if (preview && from) { preview.setAttribute("d", connectionEdgePath(from, to)); preview.ownerSVGElement?.style.removeProperty("display"); }
    } else {
      preview?.ownerSVGElement?.style.setProperty("display", "none");
    }
    if (previous.phase !== state.phase) setLinking(state.phase === "dragging");
    if (outcome?.kind === "link") onOpenLink(outcome.fromId, outcome.toId, { x: client.x, y: client.y });
  };
  const stepLinkRef = useRef(stepLink);
  stepLinkRef.current = stepLink;
  const noteUnderPointerRef = useRef<(x: number, y: number) => NoteId | null>(() => null);
  noteUnderPointerRef.current = (x: number, y: number): NoteId | null => {
    for (const element of document.elementsFromPoint(x, y)) {
      const frontend = element.closest<HTMLElement>('.note-frontend-host[data-mode="compact"]');
      if (frontend) return frontend.dataset.frontendNoteId ?? null;
      const card = element.closest<HTMLElement>(".note-card[data-note-id]");
      if (card) return card.dataset.noteId ?? null;
      if (element === boardRef.current) return null;
    }
    return null;
  };

  const blankGestureMoved = useRef(false);
  const blankAnchor = useCallback((clientX: number, clientY: number): Anchor => ({ x: clientX, y: clientY }), []);

  const touchPoint = useCallback((event: ReactPointerEvent<HTMLElement>) => {
    const rect = boardRef.current!.getBoundingClientRect();
    return { x: event.clientX - rect.left, y: event.clientY - rect.top };
  }, []);
  const handleTouchPointerDown = useCallback((event: ReactPointerEvent<HTMLElement>) => {
    if (event.pointerType !== "touch" || isMobile() || drawMode) return false;
    if (event.target instanceof Element && event.target.closest('input:not([type="button"],[type="submit"],[type="reset"],[type="checkbox"],[type="radio"]), textarea, select, [contenteditable]:not([contenteditable="false"]), .camera-controls, .group-menu, .conversation-bubble')) return false;
    const touch = touchGestureRef.current;
    // A pinch takes over a provisional one-finger pan/note drag; do not save it.
    if (touch.size === 1) cancelCanvasDragRef.current();
    stopCameraAnimation();
    if (!touch.down(event.pointerId, touchPoint(event), cameraRef.current, event.isPrimary)) return false;
    if (boardRef.current) boardRef.current.dataset.pointerGesture = "true";
    suppressGestureClick.current = true;
    event.preventDefault(); event.stopPropagation();
    for (const id of touch.pointerIds) {
      try { boardRef.current?.setPointerCapture(id); } catch {}
    }
    return true;
  }, [drawMode, isMobile, touchPoint]);

  const isBoardBackgroundTarget = (target: EventTarget | null, currentTarget: EventTarget) =>
    target === currentTarget
    || target === worldRef.current
    || (target instanceof Element && (target.classList.contains("group-frame") || target.classList.contains("canvas-grid")));

  const handleBoardPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    blankGestureMoved.current = false;
    if (isMobile() || event.button !== 0) return;
    if (drawMode) {
      // A completed rectangle is a form awaiting confirmation, not a new gesture.
      // Do not capture input/button pointers or replace the draft on a blank click.
      if (drawRect || !isBoardBackgroundTarget(event.target, event.currentTarget)) return;
      const world = toWorld(event.clientX, event.clientY);
      drawRef.current = { startX: world.x, startY: world.y, currentX: world.x, currentY: world.y };
      try { event.currentTarget.setPointerCapture(event.pointerId); } catch {}
      return;
    }
    if (!isBoardBackgroundTarget(event.target, event.currentTarget)) return;
    stopCameraAnimation();
    const bRect = boardRef.current?.getBoundingClientRect();
    if (bRect) boardOffsetRef.current = { left: bRect.left, top: bRect.top };
    panRef.current = { startX: event.clientX, startY: event.clientY, lastX: event.clientX, lastY: event.clientY, lastMoveAt: event.nativeEvent.timeStamp, vx: 0, vy: 0, moveSamples: 0, camera: cameraRef.current, moved: false, pointerType: event.pointerType };
    if (event.pointerType !== "touch") {
      try { event.currentTarget.setPointerCapture(event.pointerId); } catch {}
    }
  };

  const handleBoardPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (isMobile()) return;
    if (drawRef.current) {
      const world = toWorld(event.clientX, event.clientY);
      drawRef.current.currentX = world.x;
      drawRef.current.currentY = world.y;
      const current = drawRef.current;
      const preview = drawGestureRef.current;
      if (preview) {
        preview.hidden = false;
        preview.style.left = `${Math.min(current.startX, current.currentX)}px`;
        preview.style.top = `${Math.min(current.startY, current.currentY)}px`;
        preview.style.width = `${Math.abs(current.currentX - current.startX)}px`;
        preview.style.height = `${Math.abs(current.currentY - current.startY)}px`;
      }
      return;
    }
  };

  const handleBoardPointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (isMobile()) return;
    if (drawRef.current) {
      const current = drawRef.current;
      drawRef.current = null;
      if (drawGestureRef.current) drawGestureRef.current.hidden = true;
      const endpoint = toWorld(event.clientX, event.clientY);
      current.currentX = endpoint.x;
      current.currentY = endpoint.y;
      const x = Math.min(current.startX, current.currentX);
      const y = Math.min(current.startY, current.currentY);
      const width = Math.abs(current.currentX - current.startX);
      const height = Math.abs(current.currentY - current.startY);
      if (width >= 220 && height >= 160) {
        onDrawComplete({ id: "draft", name: drawDraftName, x, y, width, height, color: GROUP_DEFAULT_COLOR });
        window.requestAnimationFrame(() => {
          drawInputRef.current?.focus();
          drawInputRef.current?.select();
        });
      } else {
        onDrawCancel();
      }
      return;
    }
  };

  useEffect(() => {
    const board = boardRef.current;
    if (!board) return;

    const handleWheelNative = (event: WheelEvent) => {
      if (isMobile()) return;
      // When ctrlKey is true on Mac trackpad, it's a pinch-to-zoom gesture
      const isPinch = event.ctrlKey;
      const isCanvasEvent = !(event.target instanceof Element && event.target.closest(".note-card, .note-frontend-content, .conversation-bubble, .group-header, .camera-controls, .draw-preview, .connection-overlay"));

      // Prevent the browser's native viewport zoom across the board
      if (isPinch || isCanvasEvent) {
        event.preventDefault();
      }

      if (!isCanvasEvent) return;
      if (touchGestureRef.current.claimed || dragNoteRef.current || dragGroupRef.current || resizeGroupRef.current || panRef.current) return;

      // Smooth trackpad pinch / mouse wheel canvas zoom
      // Mac trackpad pinch fires deltaY with ctrlKey, typically around 1~15 per frame
      let factor = 1;
      if (isPinch) {
        // Clamped exponential smoothing for trackpad pinch (approx 0.003 dampening)
        const delta = Math.max(-50, Math.min(50, event.deltaY));
        factor = Math.exp(-delta * 0.0035);
      } else {
        // Mouse wheel steps (normalized to avoid huge jumps on notched wheels)
        const delta = Math.max(-100, Math.min(100, event.deltaY));
        factor = Math.exp(-delta * 0.0015);
      }
      stopCameraAnimation();
      const current = cameraRef.current;
      const rect = board.getBoundingClientRect();
      const next = zoomCameraAt(current, factor, event.clientX - rect.left, event.clientY - rect.top);
      if (next === current) return;
      nextCameraRef.current = next;
      applyCamera(next);
      if (wheelCommitRef.current !== null) window.clearTimeout(wheelCommitRef.current);
      wheelCommitRef.current = window.setTimeout(commitCamera, 160);
    };

    const handleGesture = (event: Event) => {
      // Touch PointerEvents above own canvas pinch; suppress Safari viewport zoom.
      event.preventDefault();
    };

    const sharedWheel = (event: WheelEvent) => { if (event.target instanceof Element && event.target.closest('.note-frontend-host[data-mode="compact"]')) handleWheelNative(event); };
    const sharedGesture = (event: Event) => { if (event.target instanceof Element && event.target.closest('.note-frontend-host[data-mode="compact"]')) handleGesture(event); };
    window.addEventListener('wheel', sharedWheel, { passive: false });
    window.addEventListener('gesturestart', sharedGesture);
    window.addEventListener('gesturechange', sharedGesture);
    window.addEventListener('gestureend', sharedGesture);
    window.addEventListener("pagehide", commitCamera);
    board.addEventListener("wheel", handleWheelNative, { passive: false });
    board.addEventListener("gesturestart", handleGesture);
    board.addEventListener("gesturechange", handleGesture);
    board.addEventListener("gestureend", handleGesture);

    return () => {
      if (wheelCommitRef.current !== null) window.clearTimeout(wheelCommitRef.current);
      window.removeEventListener('wheel', sharedWheel);
      window.removeEventListener('gesturestart', sharedGesture);
      window.removeEventListener('gesturechange', sharedGesture);
      window.removeEventListener('gestureend', sharedGesture);
      window.removeEventListener("pagehide", commitCamera);
      board.removeEventListener("wheel", handleWheelNative);
      board.removeEventListener("gesturestart", handleGesture);
      board.removeEventListener("gesturechange", handleGesture);
      board.removeEventListener("gestureend", handleGesture);
    };
  }, [isMobile, applyCamera, commitCamera]);

  useEffect(() => {
    const noteElement = (id: string) => boardRef.current?.querySelector<HTMLElement>(`[data-note-id="${CSS.escape(id)}"]`);
    const bubbleElement = (id: string) => boardRef.current?.querySelector<HTMLElement>(`[data-session-id="${CSS.escape(id)}"]`);
    const groupElement = (id: string) => boardRef.current?.querySelector<HTMLElement>(`[data-group-id="${CSS.escape(id)}"]`);
    const position = (element: HTMLElement | null | undefined, x: number, y: number) => {
      if (!element) return;
      element.style.left = `${x}px`;
      element.style.top = `${y}px`;
    };
    const delta = (event: PointerEvent, gesture: { startX: number; startY: number; scale: number }) => ({
      x: (event.clientX - gesture.startX) / gesture.scale,
      y: (event.clientY - gesture.startY) / gesture.scale,
    });
    const setTouchPicked = (next: { kind: "note" | "group"; id: string } | null) => {
      const prior = touchPickedRef.current;
      if (prior) {
        const el = prior.kind === "note" ? noteElement(prior.id) : groupElement(prior.id);
        if (el) delete el.dataset.touchPicked;
      }
      touchPickedRef.current = next;
      if (next) {
        const el = next.kind === "note" ? noteElement(next.id) : groupElement(next.id);
        if (el) el.dataset.touchPicked = "true";
      }
    };
    const handleMove = (event: PointerEvent) => {
      if (event.pointerType === "touch" && boardRef.current) {
        const rect = boardRef.current.getBoundingClientRect();
        const touch = touchGestureRef.current;
        const next = touch.move(event.pointerId, { x: event.clientX - rect.left, y: event.clientY - rect.top }, cameraRef.current);
        if (touch.claimed) {
          event.preventDefault();
          if (next) { nextCameraRef.current = next; applyCamera(next, true); }
          return;
        }
      }
      if (linkDragRef.current.phase === "dragging") {
        stepLinkRef.current({ type: "move", pointerId: event.pointerId, overNoteId: noteUnderPointerRef.current(event.clientX, event.clientY) }, { x: event.clientX, y: event.clientY });
        return;
      }
      const resize = resizeGroupRef.current;
      if (resize && event.pointerId === resize.pointerId) {
        const d = delta(event, resize);
        resize.moved ||= Math.abs(event.clientX - resize.startX) + Math.abs(event.clientY - resize.startY) > 4;
        if (!resize.moved) return;
        const element = groupElement(resize.group.id);
        if (element) {
          element.style.width = `${Math.max(220, Math.round(resize.width + d.x))}px`;
          element.style.height = `${Math.max(160, Math.round(resize.height + d.y))}px`;
        }
        dispatchCanvasLayoutChange(worldRef.current, cameraRef.current.scale, "resize");
        return;
      }
      let moved = false;
      const note = dragNoteRef.current;
      if (note && event.pointerId === note.pointerId) {
        const d = delta(event, note);
        const threshold = note.pointerType === "touch" ? 6 : 4;
        if (!note.moved && Math.hypot(event.clientX - note.startX, event.clientY - note.startY) > threshold) {
          if (note.pointerType !== "touch" && boardRef.current) boardRef.current.dataset.pointerGesture = "true";
          if (note.pointerType === "touch" && !(touchPickedRef.current?.kind === "note" && touchPickedRef.current.id === note.note.id)) {
            setTouchPicked(null);
            dragNoteRef.current = null;
            suppressGestureClick.current = true;
            const bRect = boardRef.current?.getBoundingClientRect();
            if (bRect) boardOffsetRef.current = { left: bRect.left, top: bRect.top };
            panRef.current = { startX: note.startX, startY: note.startY, lastX: note.startX, lastY: note.startY, lastMoveAt: note.startedAt, vx: 0, vy: 0, moveSamples: 0, camera: cameraRef.current, moved: true, pointerType: note.pointerType };
          } else {
            note.moved = true;
          }
        }
        if (dragNoteRef.current && note.moved) {
          suppressGestureClick.current = true;
          position(noteElement(note.note.id), note.note.x + d.x, note.note.y + d.y);
          moved = true;
        }
      }
      const group = dragGroupRef.current;
      if (group && event.pointerId === group.pointerId) {
        const d = delta(event, group);
        const threshold = group.pointerType === "touch" ? 6 : 4;
        if (!group.moved && Math.hypot(event.clientX - group.startX, event.clientY - group.startY) > threshold) {
          if (group.pointerType !== "touch" && boardRef.current) boardRef.current.dataset.pointerGesture = "true";
          if (group.pointerType === "touch" && !(touchPickedRef.current?.kind === "group" && touchPickedRef.current.id === group.group.id)) {
            setTouchPicked(null);
            dragGroupRef.current = null;
            suppressGestureClick.current = true;
            const bRect = boardRef.current?.getBoundingClientRect();
            if (bRect) boardOffsetRef.current = { left: bRect.left, top: bRect.top };
            panRef.current = { startX: group.startX, startY: group.startY, lastX: group.startX, lastY: group.startY, lastMoveAt: group.startedAt, vx: 0, vy: 0, moveSamples: 0, camera: cameraRef.current, moved: true, pointerType: group.pointerType };
          } else {
            group.moved = true;
          }
        }
        if (dragGroupRef.current && group.moved) {
          position(groupElement(group.group.id), group.group.x + d.x, group.group.y + d.y);
          group.notes.forEach(note => position(noteElement(note.id), note.x + d.x, note.y + d.y));
          group.bubbles.forEach(session => position(bubbleElement(session.id), session.canvasPosition!.x + d.x, session.canvasPosition!.y + d.y));
          moved = true;
        }
      }
      // The window handlers own pan movement and release, including in-board events.
      if (panRef.current && !dragNoteRef.current && !dragGroupRef.current) {
        const moveNow = event.timeStamp;
        const stepDx = event.clientX - panRef.current.lastX;
        const stepDy = event.clientY - panRef.current.lastY;
        const stepDt = moveNow - panRef.current.lastMoveAt;
        if (stepDt >= 1 && stepDt <= 64) {
          const instVx = stepDx / stepDt, instVy = stepDy / stepDt;
          panRef.current.vx = panRef.current.moveSamples === 0 ? instVx : panRef.current.vx * 0.35 + instVx * 0.65;
          panRef.current.vy = panRef.current.moveSamples === 0 ? instVy : panRef.current.vy * 0.35 + instVy * 0.65;
          panRef.current.moveSamples += 1;
        } else if (stepDt > 64) {
          panRef.current.vx = 0; panRef.current.vy = 0; panRef.current.moveSamples = 0;
        }
        panRef.current.lastX = event.clientX;
        panRef.current.lastY = event.clientY;
        panRef.current.lastMoveAt = moveNow;
        const deltaX = event.clientX - panRef.current.startX;
        const deltaY = event.clientY - panRef.current.startY;
        const threshold = panRef.current.pointerType === "touch" ? 6 : 4;
        if (!panRef.current.moved && Math.hypot(deltaX, deltaY) <= threshold) return;
        panRef.current.moved = true;
        if (panRef.current.pointerType === "touch") suppressGestureClick.current = true;
        if (boardRef.current) boardRef.current.dataset.pointerGesture = "true";
        nextCameraRef.current = { ...panRef.current.camera, x: panRef.current.camera.x + deltaX, y: panRef.current.camera.y + deltaY };
        if (panRafRef.current === null) {
          panRafRef.current = window.requestAnimationFrame(() => {
            panRafRef.current = null;
            if (nextCameraRef.current) applyCamera(nextCameraRef.current, true);
          });
        }
      }
      if (moved) dispatchCanvasLayoutChange(worldRef.current, cameraRef.current.scale, "drag");
    };
    const handleUp = (event: PointerEvent) => {
      if (event.pointerType === "touch" && touchGestureRef.current.up(event.pointerId)) {
        event.preventDefault();
        if (touchGestureRef.current.size === 0) {
          if (boardRef.current) delete boardRef.current.dataset.pointerGesture;
          commitCamera();
        }
        return;
      }
      if (boardRef.current) delete boardRef.current.dataset.pointerGesture;
      if (linkDragRef.current.phase === "dragging") {
        stepLinkRef.current({ type: "release", pointerId: event.pointerId, overNoteId: noteUnderPointerRef.current(event.clientX, event.clientY) }, { x: event.clientX, y: event.clientY });
        return;
      }
      const resize = resizeGroupRef.current;
      if (resize && event.pointerId === resize.pointerId) {
        resizeGroupRef.current = null;
        const d = delta(event, resize);
        if (resize.moved) onResizeGroup(resize.group, Math.max(220, Math.round(resize.width + d.x)), Math.max(160, Math.round(resize.height + d.y)));
      }
      const note = dragNoteRef.current;
      if (note && event.pointerId === note.pointerId) {
        dragNoteRef.current = null;
        const d = delta(event, note);
        if (note.pointerType === "touch") {
          if (touchPickedRef.current?.kind === "note" && touchPickedRef.current.id === note.note.id) {
            setTouchPicked(null);
            if (note.moved) onMoveNote(note.note, Math.round(note.note.x + d.x), Math.round(note.note.y + d.y));
            else suppressGestureClick.current = true;
          } else if (touchPickedRef.current) {
            setTouchPicked(null);
            suppressGestureClick.current = true;
          } else if (!note.moved && event.timeStamp - note.startedAt >= 450) {
            setTouchPicked({ kind: "note", id: note.note.id });
            suppressGestureClick.current = true;
          }
        } else if (note.moved) {
          // Keep the final screen position until the optimistic React update takes over.
          onMoveNote(note.note, Math.round(note.note.x + d.x), Math.round(note.note.y + d.y));
        }
      }
      const group = dragGroupRef.current;
      if (group && event.pointerId === group.pointerId) {
        dragGroupRef.current = null;
        const d = delta(event, group);
        if (group.pointerType === "touch") {
          if (touchPickedRef.current?.kind === "group" && touchPickedRef.current.id === group.group.id) {
            setTouchPicked(null);
            if (group.moved) onMoveGroup(group.group, Math.round(group.group.x + d.x), Math.round(group.group.y + d.y), Math.round(d.x), Math.round(d.y), group.bubbles);
            else suppressGestureClick.current = true;
          } else if (touchPickedRef.current) {
            setTouchPicked(null);
            suppressGestureClick.current = true;
          } else if (!group.moved && event.timeStamp - group.startedAt >= 450) {
            setTouchPicked({ kind: "group", id: group.group.id });
            suppressGestureClick.current = true;
          }
        } else if (group.moved) {
          onMoveGroup(group.group, Math.round(group.group.x + d.x), Math.round(group.group.y + d.y), Math.round(d.x), Math.round(d.y), group.bubbles);
        }
      }
      if (panRef.current) {
        const finishedPan = panRef.current;
        panRef.current = null;
        blankGestureMoved.current = finishedPan.moved;
        if (touchPickedRef.current) setTouchPicked(null);
        if (finishedPan.moved) {
          if (panRafRef.current !== null) {
            window.cancelAnimationFrame(panRafRef.current);
            panRafRef.current = null;
            if (nextCameraRef.current) applyCamera(nextCameraRef.current, true);
          }
          const releaseAge = event.timeStamp - finishedPan.lastMoveAt;
          const reduced = Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)").matches);
          if (finishedPan.pointerType === "touch" && !reduced && finishedPan.moveSamples >= 2
            && releaseAge >= 0 && releaseAge <= 45 && Math.hypot(finishedPan.vx, finishedPan.vy) > 0.16) {
            let vx = Math.max(-4, Math.min(4, finishedPan.vx));
            let vy = Math.max(-4, Math.min(4, finishedPan.vy));
            let lastTime = performance.now();
            if (boardRef.current) boardRef.current.dataset.pointerGesture = "true";
            const stepInertia = () => {
              const now = performance.now();
              const dt = Math.min(48, Math.max(0, now - lastTime));
              lastTime = now;
              if (dt > 0) {
                const tau = 280;
                const decay = Math.exp(-dt / tau);
                const factor = tau * (1 - decay);
                const cur = cameraRef.current;
                const next = { ...cur, x: cur.x + vx * factor, y: cur.y + vy * factor };
                nextCameraRef.current = next;
                applyCamera(next, true);
                vx *= decay;
                vy *= decay;
              }
              if (Math.hypot(vx, vy) < 0.025) {
                panInertiaRafRef.current = null;
                if (boardRef.current) delete boardRef.current.dataset.pointerGesture;
                commitCamera();
                return;
              }
              panInertiaRafRef.current = window.requestAnimationFrame(stepInertia);
            };
            panInertiaRafRef.current = window.requestAnimationFrame(stepInertia);
          } else {
            commitCamera();
          }
        }
      }
    };
    const cancel = () => {
      stopPanInertia(false);
      if (boardRef.current) delete boardRef.current.dataset.pointerGesture;
      setTouchPicked(null);
      if (linkDragRef.current.phase === "dragging") stepLinkRef.current({ type: "cancel" }, { x: 0, y: 0 });
      commitCamera();
      const note = dragNoteRef.current;
      const changed = Boolean(note?.moved || dragGroupRef.current?.moved || resizeGroupRef.current?.moved);
      if (note) position(noteElement(note.note.id), note.note.x, note.note.y);
      const group = dragGroupRef.current;
      if (group) {
        position(groupElement(group.group.id), group.group.x, group.group.y);
        group.notes.forEach(note => position(noteElement(note.id), note.x, note.y));
        group.bubbles.forEach(session => position(bubbleElement(session.id), session.canvasPosition!.x, session.canvasPosition!.y));
      }
      const resize = resizeGroupRef.current;
      if (resize) {
        const element = groupElement(resize.group.id);
        if (element) { element.style.width = `${resize.width}px`; element.style.height = `${resize.height}px`; }
      }
      dragNoteRef.current = null;
      dragGroupRef.current = null;
      resizeGroupRef.current = null;
      panRef.current = null;
      drawRef.current = null;
      if (drawGestureRef.current) drawGestureRef.current.hidden = true;
      if (changed) dispatchCanvasLayoutChange(worldRef.current, cameraRef.current.scale, "layout");
    };
    cancelCanvasDragRef.current = cancel;
    const cancelAll = () => {
      if (touchGestureRef.current.cancel()) suppressGestureClick.current = true;
      cancel();
    };
    const onVisibility = () => {
      if (document.hidden) {
        cancelAll();
        return;
      }
      if (boardRef.current) delete boardRef.current.dataset.pointerGesture;
      restoreCamera(cameraRef.current);
      dispatchCanvasLayoutChange(worldRef.current, cameraRef.current.scale, "layout");
    };
    const onPageShow = () => {
      cancelAll();
      restoreCamera(cameraRef.current);
      dispatchCanvasLayoutChange(worldRef.current, cameraRef.current.scale, "layout");
    };
    window.addEventListener("pointermove", handleMove);
    window.addEventListener("pointerup", handleUp);
    window.addEventListener("pointercancel", cancelAll);
    window.addEventListener("blur", cancelAll);
    window.addEventListener("pagehide", cancelAll);
    window.addEventListener("pageshow", onPageShow);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      stopPanInertia(false);
      if (panRafRef.current !== null) {
        window.cancelAnimationFrame(panRafRef.current);
        panRafRef.current = null;
      }
      window.removeEventListener("pointermove", handleMove);
      window.removeEventListener("pointerup", handleUp);
      window.removeEventListener("pointercancel", cancelAll);
      window.removeEventListener("blur", cancelAll);
      window.removeEventListener("pagehide", cancelAll);
      window.removeEventListener("pageshow", onPageShow);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [applyCamera, onMoveGroup, onMoveNote, onResizeGroup, commitCamera, restoreCamera, stopPanInertia]);

  const startNoteDrag = useCallback((event: ReactPointerEvent<HTMLElement>, note: NoteSummary) => {
    if (isMobile() || drawMode || event.button !== 0) return;
    if (event.pointerType !== "touch") {
      event.preventDefault();
      try { event.currentTarget.setPointerCapture(event.pointerId); } catch {}
    }
    event.stopPropagation();
    dragNoteRef.current = { note, startX: event.clientX, startY: event.clientY, scale: cameraRef.current.scale, pointerId: event.pointerId, pointerType: event.pointerType, startedAt: event.nativeEvent.timeStamp, moved: false };
  }, [drawMode, isMobile]);

  const startLinkDrag = useCallback((event: ReactPointerEvent<HTMLElement>, note: NoteSummary) => {
    if (isMobile() || drawMode || event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    try { event.currentTarget.setPointerCapture(event.pointerId); } catch {}
    if (boardRef.current) boardRef.current.dataset.pointerGesture = "true";
    stepLinkRef.current({ type: "start", fromId: note.id, pointerId: event.pointerId }, { x: event.clientX, y: event.clientY });
  }, [drawMode, isMobile]);

  const membersRef = useRef({ notes, bubbles: placedBubbles });
  membersRef.current = { notes, bubbles: placedBubbles };
  const startGroupDrag = useCallback((event: ReactPointerEvent<HTMLElement>, group: CanvasGroup) => {
    if (isMobile() || drawMode || event.button !== 0 || (event.target instanceof Element && event.target.closest("input, .icon-button, .group-menu, .group-menu-btn"))) return;
    if (event.pointerType !== "touch") {
      event.preventDefault();
      try { event.currentTarget.setPointerCapture(event.pointerId); } catch {}
    }
    event.stopPropagation();
    dragGroupRef.current = { group, notes: groupNotes(group, membersRef.current.notes), bubbles: groupBubbles(group, membersRef.current.bubbles), startX: event.clientX, startY: event.clientY, scale: cameraRef.current.scale, pointerId: event.pointerId, pointerType: event.pointerType, startedAt: event.nativeEvent.timeStamp, moved: false };
  }, [drawMode, isMobile]);

  const startGroupResize = useCallback((event: ReactPointerEvent<HTMLElement>, group: CanvasGroup) => {
    if (isMobile() || drawMode || event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    try { event.currentTarget.setPointerCapture(event.pointerId); } catch {}
    resizeGroupRef.current = { group, startX: event.clientX, startY: event.clientY, scale: cameraRef.current.scale, pointerId: event.pointerId, width: group.width, height: group.height, moved: false };
  }, [drawMode, isMobile]);

  const displayDrawRect = drawRect && drawRect.id === "draft" ? drawRect : null;
  const { connectionCounts, relatedNoteIds } = useNoteConnections(skillConnections, connectionFocusNoteId);
  const { sessionsById, sessionsByNote, interactionsForNote } = useNoteSessions(sessions, interactions);

  const { toggleGroupMenu, closeGroupMenu, startGroupRename, cancelGroupRename, renameGroup, deleteGroup } = useGroupEditing(
    { setRenamingGroup, setGroupName, setActiveGroupMenuId }, onRenameGroup, onDeleteGroup);
  const groupFrames = groups.map(group => <GroupFrame key={group.id} group={group}
    inside={groupNotes(group, notes).length} insideBubbles={groupBubbles(group, placedBubbles).length}
    menuContainer={worldRef} renaming={renamingGroup === group.id}
    name={renamingGroup === group.id ? groupName : group.name} menuOpen={activeGroupMenuId === group.id}
    onToggleMenu={toggleGroupMenu} onCloseMenu={closeGroupMenu} onStartDrag={startGroupDrag} onStartResize={startGroupResize}
    onRenameStart={startGroupRename} onRenameChange={setGroupName} onRename={renameGroup} onRenameCancel={cancelGroupRename} onDelete={deleteGroup} />);

  const handleCreateSubmit = (e?: React.FormEvent | React.MouseEvent) => {
    e?.preventDefault?.();
    e?.stopPropagation?.();
    onCreateGroup(drawDraftName.trim() || ui("新范围"));
  };

  const canvasFrontendEvents: CanvasFrontendEvents = useMemo((): CanvasFrontendEvents => ({ onPointerDownCapture: (event) => {
        // Keep captured mouse gestures in the parent document while crossing iframes;
        // touch sets pointerGesture only once movement/pinch begins so stationary iframe taps still synthesize click.
        if (!isMobile() && event.button === 0 && event.pointerType !== "touch" && boardRef.current) boardRef.current.dataset.pointerGesture = "true";
        if (!touchGestureRef.current.claimed) suppressGestureClick.current = false;
        if (handleTouchPointerDown(event)) return;
        // Compact note content slots (such as cached snapshots and loading cards) sit beside .note-card inside .note-frontend-host;
        // start a provisional 1-finger pan on them so swiping > 6px pans the canvas while stationary taps still open the note.
        if (!isMobile() && !drawMode && event.button === 0 && event.pointerType === "touch"
          && event.target instanceof Element
          && event.target.closest('.note-frontend-host[data-mode="compact"] .note-frontend-content')
          && !event.target.closest('input:not([type="button"],[type="submit"],[type="reset"],[type="checkbox"],[type="radio"]), textarea, select, [contenteditable]:not([contenteditable="false"])')) {
          stopCameraAnimation();
          const bRect = boardRef.current?.getBoundingClientRect();
          if (bRect) boardOffsetRef.current = { left: bRect.left, top: bRect.top };
          panRef.current = { startX: event.clientX, startY: event.clientY, lastX: event.clientX, lastY: event.clientY, lastMoveAt: event.nativeEvent.timeStamp, vx: 0, vy: 0, moveSamples: 0, camera: cameraRef.current, moved: false, pointerType: "touch" };
        }
        if (!(event.target instanceof Element && event.target.closest(".group-menu, .group-menu-btn"))) setActiveGroupMenuId(null);
      }, onClickCapture: (event) => {
        if (!suppressGestureClick.current || event.detail === 0) return;
        suppressGestureClick.current = false;
        event.preventDefault();
        event.stopPropagation();
      } }), [handleTouchPointerDown, isMobile]);

  return (
    <>
    <main ref={boardRef} data-mobile-sortable={onReorderNote ? true : undefined} {...canvasFrontendEvents} className={`canvas-board ${drawMode ? "drawing" : ""}${linking ? " is-linking" : ""}`} onPointerDown={handleBoardPointerDown} onPointerMove={handleBoardPointerMove} onPointerUp={handleBoardPointerUp} onDoubleClick={(event) => {
        if (isMobile() || (event.target !== event.currentTarget && !(event.target instanceof Element && event.target.classList.contains("group-frame"))) || drawMode || blankGestureMoved.current) return;
        const world = toWorld(event.clientX, event.clientY);
        onOpenBlank(blankAnchor(event.clientX, event.clientY), { x: Math.round(world.x), y: Math.round(world.y) });
      }}>
      <div ref={gridRef} className="canvas-grid" aria-hidden="true">
        <div className="canvas-grid-sharp" />
        <div className="canvas-grid-blur" />
      </div>
      <span className="mobile-note-reorder-status" role="status" aria-live="polite">{reorderAnnouncement}</span>
      <div ref={worldRef} className="world">
        <ConnectionOverlay skillConnections={skillConnections} focusNoteId={connectionFocusNoteId} showAll={showAllConnections} selectedConnectionId={selectedConnectionId} worldRef={worldRef} onSelectConnection={onSelectConnection} />
        <svg className="link-drag-preview" style={{ display: "none" }} aria-hidden="true"><path ref={linkPreviewRef} /></svg>
        {groupFrames}
        {notes.map((note) => <NoteCard key={note.id} mobileReorder={compactOverview && Boolean(onReorderNote)} canvasFrontendEvents={canvasFrontendEvents} stackOrder={stacking.get(note.id)!} onActivate={activateNote} note={note} interactions={interactionsForNote(note)} relatedSessions={sessionsByNote.get(note.id)} executionSession={sessionsById.get(note.activeRun?.sessionId ?? note.latestRun?.sessionId ?? '')} conversation={note.sessionId ? sessionsById.get(note.sessionId) : undefined} connectionCount={connectionCounts.get(note.id) ?? 0} connectionRelated={relatedNoteIds.has(note.id)} connectionSelected={connectionFocusNoteId === note.id} onSelectConnections={onSelectConnections} onOpenSession={onOpenSession} onStartDrag={startNoteDrag} onStartLink={startLinkDrag} onOpen={onOpenNote} onOpenDetails={onOpenDetails} pending={false} />)}
        <nav className={`canvas-conversations${mobileSummary ? ' is-compact-summary' : ''}`} aria-label={ui("桌面对话")}>
          {visibleBubbles.map(session => <CanvasBubble key={session.id} crowded={!mobileSummary && crowdedBubbles.has(session.id)} bubble={session} selected={session.id === selectedSessionId} getActivityTime={getBubbleActivityTime} getCamera={cameraStore.getSnapshot} onOpen={onOpenBubble} onMove={onMoveBubble} onRemove={onRemoveBubble} />)}
          {mobileSummary && sessions.length > 0 && <button type="button" className="canvas-recent-conversations" aria-label={ui('最近对话')} title={ui('最近对话')} onClick={onOpenRecent}>
            <span className="canvas-recent-icons" aria-hidden="true">
              {mobileStackItems.map((item, index) => (
                <span key={item.id} className="canvas-recent-icon" data-session-id={item.id} style={{ zIndex: 3 - index, '--c': item.accent } as CSSProperties}>
                  <span className="canvas-recent-icon-face"><ConversationIcon size={20} diameter={34} glyph={item.glyph} /></span>
                </span>
              ))}
              {Array.from({ length: Math.max(0, 3 - mobileStackItems.length) }, (_, index) => (
                <span key={`backing-${index}`} className="canvas-recent-icon is-stack-backing" style={{ zIndex: 3 - mobileStackItems.length - index } as CSSProperties}>
                  <span className="canvas-recent-icon-face" />
                </span>
              ))}
            </span>
          </button>}
        </nav>
        <CanvasWorldOverlay worldRef={worldRef}><div ref={drawGestureRef} className="draw-preview" hidden style={{ pointerEvents: "none" }} />
        {displayDrawRect && <DraftRangeForm rect={displayDrawRect} name={drawDraftName} inputRef={drawInputRef} onNameChange={name => { setDrawDraftName(name); onDrawComplete({ ...displayDrawRect, name }); }}
          onSubmit={handleCreateSubmit} onCancel={onDrawCancel} />}
        </CanvasWorldOverlay>
      </div>
      {drawMode && !displayDrawRect && <DrawingHint onCancel={onDrawCancel} />}
    </main>
      <CameraControls scale={camera.scale} run={runCameraCallback} showAllConnections={showAllConnections}
        onToggleConnections={onToggleConnections} drawMode={drawMode} onDrawStart={onDrawStart} onDrawCancel={onDrawCancel} />
    </>
  );
});

/** A desk opened with none of its notes at least half in view should be framed. */
export function notesNeedFraming(notes: readonly NoteSummary[], camera: Camera, viewport: { width: number; height: number }) {
  const { x, y, scale } = camera;
  const top = 60, bottom = viewport.height - 120;
  return !notes.some(note => {
    const w = (note.width ?? NOTE_DEFAULT_WIDTH) * scale, h = (note.height ?? DEFAULT_COMPACT_HEIGHT) * scale;
    const left = note.x * scale + x, upper = note.y * scale + y;
    const shownW = Math.max(0, Math.min(left + w, viewport.width) - Math.max(left, 0));
    const shownH = Math.max(0, Math.min(upper + h, bottom) - Math.max(upper, top));
    return shownW * shownH >= 0.5 * w * h;
  });
}

/** The naming form over a range that was just drawn. */
export function DraftRangeForm({ rect, name, inputRef, onNameChange, onSubmit, onCancel }: {
  rect: CanvasGroup; name: string; inputRef: RefObject<HTMLInputElement | null>; onNameChange: (name: string) => void;
  onSubmit: (event?: React.FormEvent | React.MouseEvent) => void; onCancel: () => void;
}) {
  useHostLocale();
  return (
          <div
            className="draw-preview"
            style={{
              left: rect.x,
              top: rect.y,
              width: rect.width,
              height: rect.height,
            }}
            onPointerDown={(e) => e.stopPropagation()}
          >
            <form className="draw-preview-bar" onSubmit={onSubmit}>
              <div className="draw-preview-inputs">
                <Layers3 size={14} className="draw-preview-icon" />
                <input
                  ref={inputRef}
                  className="draw-name-input"
                  aria-label={ui("范围名称")}
                  placeholder={ui("范围名称")}
                  value={name}
                  onChange={(event) => onNameChange(event.target.value)}
                />
              </div>
              <div className="draw-preview-actions">
                <Button size="sm" variant="default" type="submit">
                  {ui.rich("创建范围")}</Button>
                <Button size="sm" variant="ghost" type="button" onClick={onCancel}>
                  {ui.rich("取消")}</Button>
              </div>
            </form>
          </div>
  );
}

export function DrawingHint({ onCancel }: { onCancel: () => void }) {
  useHostLocale();
  return <div className="drawing-hint"><Move size={14} />{ui.rich("拖出一个空间范围，卡片位置不会自动改变 ")}<button onClick={onCancel}>{ui.rich("取消")}</button></div>;
}

/** Screen-space view controls, shared by every desktop renderer. */
export const CameraControls = memo(function CameraControls({ scale, run, showAllConnections, onToggleConnections, drawMode, onDrawStart, onDrawCancel }: {
  scale: number; run: (command: CameraCommand) => void; showAllConnections: boolean; onToggleConnections: () => void;
  drawMode: boolean; onDrawStart: () => void; onDrawCancel: () => void;
}) {
  useHostLocale();
  const mod = modKey();
  const shortcutPrefix = mod === '⌘' ? mod : `${mod} `;
  return <div className="camera-controls" role="toolbar" aria-label={ui("画布视图")}>
    <button aria-label={ui("缩小")} title={ui("缩小（{p0}）", { p0: `${shortcutPrefix}−` })} onClick={() => run({ kind: 'zoom', factor: 1 / 1.2 })}><ZoomOut size={15} /></button>
    <button className="camera-scale" aria-label={ui("缩放 {p0}%，点按回到 100%", { p0: Math.round(scale * 100) })} title={ui("回到 100%（{p0}）", { p0: `${shortcutPrefix}0` })} onClick={() => run({ kind: 'actual-size' })}>{Math.round(scale * 100)}%</button>
    <button aria-label={ui("放大")} title={ui("放大（{p0}）", { p0: `${shortcutPrefix}+` })} onClick={() => run({ kind: 'zoom', factor: 1.2 })}><ZoomIn size={15} /></button>
    <button className="camera-fit" aria-label={ui("适合全部")} title={ui("适合全部便笺（⇧1）")} onClick={() => run({ kind: 'fit' })}><Maximize size={15} /></button>
    <button className={`camera-connection-toggle ${showAllConnections ? "active" : ""}`} aria-label={showAllConnections ? ui("隐藏所有连线") : ui("显示所有连线")} aria-pressed={showAllConnections} title={showAllConnections ? ui("隐藏所有连线，回到按便笺查看") : ui("显示所有连线")} onClick={onToggleConnections}>{<Waypoints size={16} strokeWidth={1.75} />}</button>
    <button className={`camera-scope-toggle ${drawMode ? "active" : ""}`} aria-label={drawMode ? ui("退出框选范围") : ui("在画布上框选新建范围")} aria-pressed={drawMode} title={drawMode ? ui("退出框选范围") : ui("框选一个范围，把相关便笺放在一起")} onClick={drawMode ? onDrawCancel : onDrawStart}><SquareDashed size={16} strokeWidth={1.75} /></button>
  </div>;
});

/** Canvas overlays follow the same geometry but paint above the stable note shells. */
function CanvasWorldOverlay({ worldRef, children }: { worldRef: RefObject<HTMLDivElement | null>; children: ReactNode }) {
  useHostLocale();
  const element = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const world = worldRef.current;
    if (!world) return;
    const position = (geometry: NonNullable<ReturnType<typeof readCanvasGeometry>>) => {
      if (element.current) element.current.style.transform = `translate(${geometry.worldRect.left}px, ${geometry.worldRect.top}px) scale(${geometry.cameraScale})`;
    };
    const geometry = readCanvasGeometry(world);
    if (geometry) position(geometry);
    return subscribeCanvasGeometry(world, position);
  }, [worldRef]);
  return createPortal(<div ref={element} className="canvas-world-overlay">{children}</div>, document.body);
}

const CanvasBubble = memo(function CanvasBubble({ bubble, selected, crowded, getActivityTime, getCamera, onOpen, onMove, onRemove }: {
  bubble: ConversationBubbleView;
  selected: boolean;
  crowded: boolean;
  getCamera: () => Camera;
  getActivityTime?: (id: string) => string | undefined;
  onOpen: (session: BubblePlacement, anchor: Anchor) => void;
  onMove: (id: SessionId, position: Anchor) => Promise<void>;
  onRemove: (id: SessionId) => void;
}) {
  useHostLocale();
  const getScale = useCallback(() => getCamera().scale, [getCamera]);
  return <ConversationBubble bubble={bubble} crowded={crowded} selected={selected} getActivityTime={getActivityTime} getScale={getScale} onOpen={anchor => onOpen(bubble, anchor)} onMove={position => onMove(bubble.id, position)} onRemove={() => onRemove(bubble.id)} />;
});

export const GroupFrame = memo(function GroupFrame({
  group,
  inside,
  insideBubbles,
  menuContainer,
  menuZIndex,
  renaming,
  name,
  menuOpen,
  onToggleMenu,
  onCloseMenu,
  onStartDrag,
  onStartResize,
  onRenameStart,
  onRenameChange,
  onRename,
  onRenameCancel,
  onDelete,
}: {
  group: CanvasGroup;
  inside: number;
  insideBubbles: number;
  menuContainer: RefObject<HTMLDivElement | null>;
  menuZIndex?: number;
  renaming: boolean;
  name: string;
  menuOpen: boolean;
  onToggleMenu: (id: string) => void;
  onCloseMenu: () => void;
  onStartDrag: (event: ReactPointerEvent<HTMLElement>, group: CanvasGroup) => void;
  onStartResize: (event: ReactPointerEvent<HTMLElement>, group: CanvasGroup) => void;
  onRenameStart: (group: CanvasGroup) => void;
  onRenameChange: (name: string) => void;
  onRename: (group: CanvasGroup, name: string) => void;
  onRenameCancel: () => void;
  onDelete: (group: CanvasGroup) => void;
}) {
  useHostLocale();
  const menuRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const world = menuContainer.current;
    if (!menuOpen || !world) return;
    const position = (geometry: NonNullable<ReturnType<typeof readCanvasGeometry>>) => {
      if (!menuRef.current) return;
      menuRef.current.style.left = `${geometry.worldRect.left + (group.x + group.width - 12) * geometry.cameraScale}px`;
      menuRef.current.style.top = `${geometry.worldRect.top + (group.y + 40) * geometry.cameraScale}px`;
      menuRef.current.style.transform = `scale(${geometry.cameraScale}) translateX(-100%)`;
    };
    const geometry = readCanvasGeometry(world);
    if (geometry) position(geometry);
    return subscribeCanvasGeometry(world, position);
  }, [menuOpen, menuContainer, group.x, group.y, group.width]);
  return (
    <div
      data-group-id={group.id}
      className="group-frame"
      style={{
        left: group.x,
        top: group.y,
        width: group.width,
        height: group.height,
        ["--group-border" as string]: !group.color || group.color === GROUP_DEFAULT_COLOR ? "transparent" : `color-mix(in srgb, ${group.color} 18%, transparent)`,
      }}
    >
      <div className="group-header" onPointerDown={(event) => onStartDrag(event, group)}>
        <Layers3 size={14} style={{ color: group.color ?? GROUP_DEFAULT_COLOR }} />
        {renaming ? (
          <input
            autoFocus
            value={name}
            onChange={(event) => onRenameChange(event.target.value)}
            onPointerDown={(e) => e.stopPropagation()}
            onBlur={(event) => {
              if (event.currentTarget.value.trim()) onRename(group, event.currentTarget.value.trim());
              else onRenameCancel();
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
                // The input is removed by onRename and focus may return to the
                // menu button before Enter's default click is dispatched.
                event.preventDefault();
                event.stopPropagation();
                onRename(group, event.currentTarget.value.trim() || ui("新范围"));
              }
            }}
          />
        ) : (
          <button
            type="button"
            className="group-title"
            title={ui("双击或点击更多按钮重命名")}
            onDoubleClick={() => onRenameStart(group)}
            onClick={(e) => {
              // Single click does not trigger rename directly to prevent accidental edit during move, but allows double click
            }}
          >
            {name}
          </button>
        )}
        <small>{ui.rich("{p0} 张便笺{p1}", { p0: inside, p1: insideBubbles > 0 && ui(" · {p0} 条对话", { p0: insideBubbles }) })}</small>
        <div className="group-header-actions" onPointerDown={(e) => e.stopPropagation()}>
          <button
            type="button"
            className={`icon-button group-menu-btn ${menuOpen ? "active" : ""}`}
            aria-label={ui("范围设置")}
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            onClick={(event) => {
              event.stopPropagation();
              onToggleMenu(group.id);
            }}
          >
            <MoreHorizontal size={15} />
          </button>
          {menuOpen && menuContainer.current && createPortal(
            <div ref={menuRef}
              className="group-menu"
              style={{ position: "fixed", transformOrigin: "top left", zIndex: "var(--z-canvas-menu)" }}
              onPointerDown={(event) => event.stopPropagation()}
              role="menu"
              aria-label={ui("范围操作")}
              onClick={(e) => e.stopPropagation()}
            >
              <button
                type="button"
                className="group-menu-item"
                role="menuitem"
                onClick={() => {
                  onCloseMenu();
                  onRenameStart(group);
                }}
              >
                <Pencil size={13} />
                <span>{ui.rich("重命名")}</span>
              </button>
              <button
                type="button"
                className="group-menu-item danger"
                role="menuitem"
                onClick={() => {
                  onCloseMenu();
                  onDelete(group);
                }}
              >
                <Trash size={13} />
                <span>{ui.rich("删除范围")}</span>
              </button>
            </div>, document.body
          )}
        </div>
      </div>
      <span className="group-resize-handle" role="presentation" onPointerDown={(event) => onStartResize(event, group)} />
    </div>
  );
});

type GroupEditingState = { setRenamingGroup: (id: string | null) => void; setGroupName: (name: string) => void; setActiveGroupMenuId: Dispatch<SetStateAction<string | null>> };
/** A range's menu and rename actions, for every board. */
export function useGroupEditing({ setRenamingGroup, setGroupName, setActiveGroupMenuId }: GroupEditingState,
  onRenameGroup: (group: CanvasGroup, name: string) => void, onDeleteGroup: (group: CanvasGroup) => void) {
  const toggleGroupMenu = useCallback((id: string) => setActiveGroupMenuId(current => current === id ? null : id), [setActiveGroupMenuId]);
  const closeGroupMenu = useCallback(() => setActiveGroupMenuId(null), [setActiveGroupMenuId]);
  const startGroupRename = useCallback((group: CanvasGroup) => {
    setActiveGroupMenuId(null); setRenamingGroup(group.id); setGroupName(group.name);
  }, [setActiveGroupMenuId, setRenamingGroup, setGroupName]);
  const cancelGroupRename = useCallback(() => setRenamingGroup(null), [setRenamingGroup]);
  const renameGroup = useCallback((group: CanvasGroup, name: string) => { setRenamingGroup(null); onRenameGroup(group, name); }, [setRenamingGroup, onRenameGroup]);
  const deleteGroup = useCallback((group: CanvasGroup) => { setActiveGroupMenuId(null); onDeleteGroup(group); }, [setActiveGroupMenuId, onDeleteGroup]);
  return { toggleGroupMenu, closeGroupMenu, startGroupRename, cancelGroupRename, renameGroup, deleteGroup };
}

/** Connection badges and the focused note's related cards, for every board. */
export function useNoteConnections(skillConnections: readonly SkillConnectionSummary[], connectionFocusNoteId: NoteId | null) {
  const connectionCounts = useMemo(() => {
    const counts = new Map<NoteId, number>();
    for (const relation of skillConnections) for (const noteId of relation.nodeIds) counts.set(noteId, (counts.get(noteId) ?? 0) + 1);
    return counts;
  }, [skillConnections]);
  const relatedNoteIds = useMemo(() => {
    const ids = new Set<NoteId>();
    if (connectionFocusNoteId) {
      for (const relation of skillConnections) if (relation.nodeIds.includes(connectionFocusNoteId)) for (const id of relation.nodeIds) if (id !== connectionFocusNoteId) ids.add(id);
    }
    return ids;
  }, [skillConnections, connectionFocusNoteId]);
  return { connectionCounts, relatedNoteIds };
}

function sameList<T>(a: readonly T[] | undefined, b: readonly T[]): boolean {
  return Boolean(a && a.length === b.length && a.every((item, index) => Object.is(item, b[index])));
}

/** Session lookups every board needs to render a note card's activity. */
export function useNoteSessions(sessions: readonly SessionSummary[], interactions: readonly SessionInteraction[] = []) {
  const sessionsById = useMemo(() => new Map(sessions.map((session) => [session.id, session])), [sessions]);
  const previousByNote = useRef(new Map<string, SessionSummary[]>());
  const sessionsByNote = useMemo(() => {
    const result = new Map<string, SessionSummary[]>();
    for (const session of sessions) {
      if (!session.noteId) continue;
      const related = result.get(session.noteId) ?? [];
      related.push(session);
      result.set(session.noteId, related);
    }
    const retained = new Map<string, SessionSummary[]>();
    for (const [noteId, rows] of result) {
      const prior = previousByNote.current.get(noteId);
      retained.set(noteId, sameList(prior, rows) ? prior! : rows);
    }
    previousByNote.current = retained;
    return retained;
  }, [sessions]);
  const previousInteractions = useRef(new Map<string, readonly SessionInteraction[]>());
  const pendingInteractions = useMemo(
    () => interactions.filter(item => !item.status || item.status === 'pending'),
    [interactions],
  );
  const interactionsForNote = useCallback((note: NoteSummary): readonly SessionInteraction[] | undefined => {
    if (!pendingInteractions.length) return undefined;
    const related = sessionsByNote.get(note.id);
    const activeSessionId = note.activeRun?.sessionId;
    const latestSessionId = note.latestRun?.sessionId;
    const matches = pendingInteractions.filter(item =>
      item.sessionId !== undefined && (
        item.sessionId === note.sessionId ||
        item.sessionId === activeSessionId ||
        item.sessionId === latestSessionId ||
        Boolean(related?.some(session => session.id === item.sessionId))
      ));
    if (!matches.length) return undefined;
    const prior = previousInteractions.current.get(note.id);
    if (sameList(prior, matches)) return prior;
    previousInteractions.current.set(note.id, matches);
    return matches;
  }, [pendingInteractions, sessionsByNote]);
  return { sessionsById, sessionsByNote, interactionsForNote };
}

export const NoteCard = memo(function NoteCard({ note, mobileReorder = false, stackOrder, canvasFrontendEvents, onActivate, conversation, executionSession, interactions, relatedSessions, connectionCount, connectionSelected, connectionRelated, onSelectConnections, onOpenSession, onStartDrag, onStartLink, onOpen, onOpenDetails, pending }: { note: NoteSummary; mobileReorder?: boolean; stackOrder:number; canvasFrontendEvents?: CanvasFrontendEvents; onActivate: (noteId: NoteId) => void; conversation?: SessionSummary; executionSession?: SessionSummary; interactions?: readonly SessionInteraction[]; relatedSessions?: readonly SessionSummary[]; connectionCount: number; connectionSelected: boolean; connectionRelated:boolean; onSelectConnections: (noteId: NoteId) => void; onOpenSession: RuntimeSessionOpener; onStartDrag: (event: ReactPointerEvent<HTMLElement>, note: NoteSummary) => void; onStartLink: (event: ReactPointerEvent<HTMLElement>, note: NoteSummary) => void; onOpen: (note: NoteSummary, anchor: Anchor, activity?: NoteActivityEntry) => void; onOpenDetails: (noteId: NoteId, showState?: boolean, runId?: string) => void;pending: boolean }) {
  useHostLocale();
  const incomplete = !note.codeVersion;
  const attention = noteActivityEntry(note, conversation, executionSession, interactions, relatedSessions);
  const identityStyle = noteIdentityStyle(note);
  const viewBase = incomplete ? undefined : note.viewUrl;
  const compactViewSrc = viewBase ? noteViewSource(viewBase, "compact", note.codeVersion) : undefined;
  const usageVisit = useContext(UsageVisitContext);
  const renderer = useDesktopRenderer();
  const staticCard = useCallback((element: HTMLElement | null) => {
    if (element && renderer?.kind === 'dom' && usageVisit && !compactViewSrc && !note.hasCode && !incomplete)
      return observeCompactViewport(element, shown => usageVisit.presented(note.id, shown));
  }, [renderer, usageVisit, compactViewSrc, note.hasCode, incomplete, note.id]);
  return <NoteCardHost noteId={note.id} order={stackOrder} events={canvasFrontendEvents} x={note.x} y={note.y} width={note.width ?? NOTE_DEFAULT_WIDTH} height={note.height ?? DEFAULT_COMPACT_HEIGHT}><article ref={staticCard} data-note-id={note.id} data-mobile-reorder={mobileReorder || undefined} tabIndex={mobileReorder ? 0 : undefined} aria-keyshortcuts={mobileReorder ? 'Alt+ArrowUp Alt+ArrowDown Alt+Home Alt+End' : undefined} aria-label={note.title} className={`note-card widget-card ${connectionSelected?"connection-focused":connectionRelated?"connection-related":""} ${compactViewSrc ? "has-view" : "text-widget"} activity-${note.activity ?? "idle"}`} style={{ zIndex:stackOrder, left: note.x, top: note.y, width: note.width ?? NOTE_DEFAULT_WIDTH,  ...identityStyle } as CSSProperties} onPointerDownCapture={(event) => { if (event.button === 0) onActivate(note.id); }} onFocusCapture={() => onActivate(note.id)} onPointerDown={(event) => {
    if (event.target instanceof Element) {
      if (event.pointerType === "touch") {
        if (event.target.closest('input:not([type="button"],[type="submit"],[type="reset"],[type="checkbox"],[type="radio"]), textarea, select, [contenteditable]:not([contenteditable="false"]), .note-link-handle')) return;
      } else if (event.target.closest("button, input, textarea, select, a, [contenteditable], .runtime-note-frame")) {
        return;
      }
    }
    onStartDrag(event, note);
  }} onClick={(event) => {
    if (event.defaultPrevented) return;
    if (event.target instanceof Element && event.target.closest("button, input, textarea, select, a, [contenteditable], [role=button]")) return;
    onOpenDetails(note.id);
  }}>
    <div className="widget-handle" title={note.title}>
      <div className="widget-toolbar">
        <div className="widget-drag-handle" aria-label={ui("拖拽移动便笺")} title={ui("拖拽移动便笺")}>
          <GripVertical size={16} aria-hidden="true" />
        </div>
        <span className="widget-title">{note.title}</span>
        <span className="note-header-actions">
          {connectionCount > 0 && <NoteRelationBadge count={connectionCount} selected={connectionSelected} onPress={() => onSelectConnections(note.id)} />}
          <button className="icon-button" aria-label={ui("打开便笺对话")} title={ui("打开便笺对话")} onClick={(event) => { event.stopPropagation(); const rect = event.currentTarget.getBoundingClientRect(); onOpen(note, { x: rect.left, y: rect.bottom }); }}><MessageCircle size={16} /></button>
          <button className="icon-button" aria-label={ui("展开便笺")} title={ui("展开便笺")} onClick={(event) => { event.stopPropagation(); onOpenDetails(note.id); }}><Maximize2 size={16} /></button>
        </span>
      </div>
    </div>
    {incomplete ? <NoteAuthoringPreview note={note} mode="compact" onViewConversation={element => {
      const sessionId = note.sessionId;
      if (sessionId) void onOpenSession(sessionId);
      else { const rect = element.getBoundingClientRect(); onOpen(note, { x: rect.left, y: rect.bottom }); }
    }} /> : compactViewSrc ? <NoteFrontendSlot presentationLocale={note.presentationLocale} paletteId={note.paletteId} color={note.color} name={note.title} icon={note.icon} compactSummary={note.summary} compactPurpose={note.purpose} noteId={note.id} mode="compact" source={compactViewSrc} data={note.storeRef ? undefined : note.state ?? note.content} stateRef={note.storeRef} title={ui("{p0}缩略视图", { p0: note.title })} className="note-compact-frame" height={note.height ?? DEFAULT_COMPACT_HEIGHT} onOpenSession={onOpenSession} onExpand={onOpenDetails} onActivate={onActivate} /> : <div className="note-body" role="button" tabIndex={0} onClick={(event) => {
      event.stopPropagation();
      if (event.defaultPrevented || (event.target instanceof Element && event.target.closest("a, button, input, textarea, select, [contenteditable]"))) return;
      onOpenDetails(note.id);
    }} onKeyDown={(event) => {
      if (event.target !== event.currentTarget || (event.key !== "Enter" && event.key !== " ")) return;
      event.preventDefault();
      onOpenDetails(note.id);
    }} style={{ height: note.height ?? DEFAULT_COMPACT_HEIGHT }}>{note.hasCode && !note.viewUnavailable
      // Its view is still being built (a new desk's first notes): hold the shape the view will take.
      ? <div className="note-body-preparing"><NoteLoadingCard name={note.title} icon={note.icon} /></div>
      : <><h2>{note.title}</h2><p>{note.viewUnavailable ? ui("界面需要重新构建") : note.summary ? <LinkifiedText text={note.summary} /> : ui("打开对话，继续补充内容。")}</p></>}</div>}
    {attention && <Button size="sm" variant="ghost" className="widget-attention" data-state={attention.state} aria-label={ui("{p0}，打开相关对话", { p0: attention.label })} onClick={event => {event.stopPropagation();
        const rect = event.currentTarget.getBoundingClientRect();
      onOpen(note, { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 }, attention);
    }}><span className="note-attention-label">{attention.label}</span></Button>}
    {!incomplete && <button type="button" className="note-link-handle" aria-label={ui("从“{p0}”拖到另一张便笺建立连线", { p0: note.title })} title={ui("拖到另一张便笺建立连线")} onPointerDown={(event) => onStartLink(event, note)} onClick={(event) => event.stopPropagation()} />}
    {pending && <div className="note-pending"><LoaderCircle size={16} className="animate-spin" /></div>}
  </article></NoteCardHost>;
});

function NoteRelationBadge({ count, selected, onPress }: { count: number; selected: boolean; onPress: () => void }) {
  useHostLocale();
  return <Button size="sm" variant="ghost" className={`note-connection-badge ${selected ? 'is-selected' : ''}`} aria-label={ui("{p0} {p1} 条连线", { p0: selected ? ui("关闭") : ui("查看"), p1: count })} aria-pressed={selected} onClick={onPress}><GitBranch size={12} /><span>{count}</span></Button>;
}
