import { crowdedBubbleIds } from '../../bubble-placement';
import { createCandidatePictures } from './candidate-pictures';
import { memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type Dispatch, type ReactNode, type RefObject, type SetStateAction, type PointerEvent as ReactPointerEvent } from 'react';
import { createPortal } from 'react-dom';
import { watchBoardFocus } from '../../board-focus';
import { CameraControls, DraftRangeForm, DrawingHint, GroupFrame, NoteCard, notesNeedFraming, useGroupEditing, useNoteConnections, useNoteSessions } from '../../CanvasBoard';
import { cameraForCommand, cameraShowsBox, cameraViewportRect, type CameraBox, type CameraCommand } from '../../canvas-camera';
import { dispatchCanvasLayoutChange, registerCanvasGeometryWorld } from '../../canvas-geometry';
import { groupBubbles, groupNotes } from '../../canvas-groups';
import { ConversationBubble, type BubblePlacement, type ConversationBubbleView } from '../../ConversationBubble';
import { connectionMarkerLabel, visibleConnectionRelations } from '../../ConnectionOverlay';
import { useNoteFrontendGeometry } from '../../NoteFrontendHost';
import { useWorkbenchClient } from '../../connection-context';
import { useWorkbenchOnline } from '../../use-workbench-availability';
import type { SnapshotArea } from '../../note-snapshots';
import { useTheme } from '../../themes';
import { BackgroundHostContext } from '../../runtime-contexts';
import { escapeLayer, useEscapeBack } from '../../use-escape-back';
import { useHostLocale } from '../../locales';
import { GROUP_DEFAULT_COLOR, NOTE_DEFAULT_WIDTH } from '../../view-model';
import { ui } from '../../ui-copy';
import { DEFAULT_COMPACT_HEIGHT } from '../../../widget-layout';
import type { CanvasGroup, NoteSummary, SessionId, SkillConnectionSummary } from '../../api';
import type { Anchor, Camera } from '../../ui-types';
import { OverlayPortal, useDesktopRenderer, type BoardProps } from '../context';
import { syncNoteIcons } from './note-icon-bitmap';
import { equal } from '../../snapshot-identity';
import { useCanvasHost } from './host-context';
import type { ConnectionTone, SceneNote, SceneRelation, SurfaceRole, ToPresenter } from './protocol';

/** Controls a tap on a compact picture reaches inside the note. */
const COMPACT_CONTROL = 'button, a[href], input, select, textarea, label, summary, [role=button], [role=link], [role=checkbox], [role=switch], [role=tab], [role=menuitem]';
/** Boxes beyond this many are not kept with a snapshot. */
const MAX_HOT_AREAS = 64;

/** The boxes of a live compact view's controls, in its own pixels: where a tap
 * on its snapshot still means something. */
export function compactHotAreas(frame: HTMLIFrameElement): SnapshotArea[] {
  const doc = frame.contentDocument;
  if (!doc) return [];
  return [...doc.querySelectorAll(COMPACT_CONTROL)].map(control => control.getBoundingClientRect())
    .filter(box => box.width > 0 && box.height > 0 && box.right > 0 && box.bottom > 0 && box.x < frame.clientWidth && box.y < frame.clientHeight)
    .slice(0, MAX_HOT_AREAS).map(box => ({ x: box.x, y: box.y, width: box.width, height: box.height }));
}

function connectionTone(relation: SkillConnectionSummary): ConnectionTone {
  if (relation.status === 'running') return 'running';
  if (relation.status === 'failed') return 'failed';
  if (relation.status === 'needs-input') return 'needs-input';
  return relation.enabled ? 'enabled' : 'disabled';
}

/** Native hit/edit surfaces. Their visual primitives are painted by the presenter. */
function WorldSurface({ id, role, width, height, onPointerDownCapture, children }: { id: string; role: SurfaceRole; width?: number; height?: number;
  onPointerDownCapture?: (event: ReactPointerEvent<HTMLDivElement>) => void; children: ReactNode }) {
  const host = useCanvasHost();
  const element = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const surface = element.current!;
    const unregister = host.register(surface, { id, placed: role, role: () => role, rect: () => {
      const margin = parseFloat(getComputedStyle(surface).paddingLeft) || 0;
      return { x: -margin, y: -margin, width: surface.offsetWidth, height: surface.offsetHeight };
    } });
    if (!host.bitmapMode || (role !== 'group' && role !== 'bubble' && role !== 'marker')) return unregister;
    const worldRole = role;
    let hovered = surface.matches(':hover'), focused = surface.contains(surface.ownerDocument.activeElement);
    let part: import('./protocol').WorldIntent['part'];
    let previous = '';
    const send = (pop = false, dip = false) => {
      const intent = { hovered, focused, part, lentSignal: Boolean(surface.querySelector('[data-lent-signal]')) };
      const signature = JSON.stringify(intent);
      if (!pop && !dip && signature === previous) return;
      previous = signature;
      host.post({ kind: 'world-intent', id, role: worldRole, intent, ...(pop ? { pop } : {}), ...(dip ? { dip } : {}) });
    };
    const pointer = (target: EventTarget | null) => {
      hovered = target instanceof Node && surface.contains(target);
      part = hovered && target instanceof Element ? target.closest('.group-title') ? 'title'
        : target.closest('.group-menu-btn') ? 'menu' : target.closest('.group-resize-handle') ? 'resize' : undefined : undefined;
      send();
    };
    const over = (event: PointerEvent) => pointer(event.target);
    const out = (event: PointerEvent) => pointer(event.relatedTarget);
    const focus = () => { focused = true; send(); };
    const blur = (event: FocusEvent) => {
      if (!(event.relatedTarget instanceof Node) || !surface.contains(event.relatedTarget)) { focused = false; send(); }
    };
    const dip = () => send(false, true);
    surface.addEventListener('pointerover', over); surface.addEventListener('pointerout', out);
    surface.addEventListener('focusin', focus); surface.addEventListener('focusout', blur);
    surface.addEventListener('worka-bubble-dip', dip);
    const observer = new MutationObserver(() => send());
    if (worldRole === 'bubble') observer.observe(surface, { subtree: true, attributes: true, attributeFilter: ['data-lent-signal'] });
    send(worldRole === 'bubble' && Boolean(surface.querySelector('[data-pop]')));
    return () => {
      observer.disconnect();
      surface.removeEventListener('pointerover', over); surface.removeEventListener('pointerout', out);
      surface.removeEventListener('focusin', focus); surface.removeEventListener('focusout', blur);
      surface.removeEventListener('worka-bubble-dip', dip);
      unregister();
    };
  }, [host, id, role]);
  return createPortal(<div ref={element} className="desktop-world-surface" data-role={role} style={{ width, height }} onPointerDownCapture={onPointerDownCapture}>{children}</div>, host.bitmapMode ? host.worldPlane : host.worldLayer);
}

const CanvasWorldGroup = memo(function CanvasWorldGroup({
  group, inside, insideBubbles, menuContainer, menuZIndex, renaming, name, menuOpen,
  onToggleMenu, onCloseMenu, onStartDrag, onStartResize,
  onRenameStart, onRenameChange, onRename, onRenameCancel, onDelete,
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
  return <WorldSurface id={group.id} role="group" width={group.width} height={group.height}>
    <GroupFrame group={group} inside={inside} insideBubbles={insideBubbles}
      menuContainer={menuContainer} menuZIndex={menuZIndex} renaming={renaming}
      name={name} menuOpen={menuOpen}
      onToggleMenu={onToggleMenu} onCloseMenu={onCloseMenu} onStartDrag={onStartDrag} onStartResize={onStartResize}
      onRenameStart={onRenameStart} onRenameChange={onRenameChange} onRename={onRename} onRenameCancel={onRenameCancel} onDelete={onDelete} />
  </WorldSurface>;
});

const CanvasWorldBubble = memo(function CanvasWorldBubble({ bubble, crowded, pictureTheme, selected, drawMode, getActivityTime, getCamera, host, onOpen, onMove, onRemove }: {
  bubble: ConversationBubbleView;
  crowded: boolean;
  pictureTheme?: string;
  selected: boolean;
  drawMode: boolean;
  getCamera: () => Camera;
  getActivityTime?: (id: string) => string | undefined;
  host: ReturnType<typeof useCanvasHost>;
  onOpen: (session: BubblePlacement, anchor: Anchor) => void;
  onMove: (id: SessionId, position: Anchor) => Promise<void>;
  onRemove: (id: SessionId) => void;
}) {
  const getScale = useCallback(() => getCamera().scale, [getCamera]);
  return <WorldSurface id={bubble.id} role="bubble">
    <div onPointerDownCapture={event => {
      // The conversation's own drag would move stale DOM; its press is the presenter's.
      if (event.button !== 0 || drawMode || !(event.target instanceof Element) || !event.target.closest('.conversation-bubble-open')) return;
      event.preventDefault(); event.stopPropagation();
      host.forwardDown(event.nativeEvent, { kind: 'bubble', id: bubble.id });
    }}>
      <ConversationBubble bubble={bubble} crowded={crowded} pictureTheme={pictureTheme} selected={selected} getActivityTime={getActivityTime} getScale={getScale}
        onOpen={anchor => onOpen(bubble, anchor)} onMove={position => onMove(bubble.id, position)} onRemove={() => onRemove(bubble.id)} />
    </div>
  </WorldSurface>;
});

const EMPTY_CONNECTIONS: readonly SkillConnectionSummary[] = [];
let nextDrawRequestId = 0;

/** Keeps the presenter's scene in step with the desktop data. Cards are real
 * `NoteCard`s inside the resident frontends; at rest they, the ranges,
 * conversations and connection labels sit where they are drawn, so their own
 * controls work natively. Every drag is the presenter's. */
export const CanvasDesktopBoard = memo(function CanvasDesktopBoard(props: BoardProps) {
  const locale = useHostLocale();
  const host = useCanvasHost();
  const residency = useDesktopRenderer()?.compactResidency;
  const backgroundHost = useContext(BackgroundHostContext);
  const geometry = useNoteFrontendGeometry();
  const latest = useRef(props); latest.current = props;
  const client = useWorkbenchClient(), theme = useTheme().theme?.id;
  const online = useWorkbenchOnline();
  const { notes, groups, bubbles, placedBubbles = bubbles, cameraStore, cameraCommands, skillConnections = EMPTY_CONNECTIONS, connectionFocusNoteId, showAllConnections, selectedConnectionId, drawMode, drawRect } = props;
  const crowdedBubbles = useMemo(() => crowdedBubbleIds(bubbles), [bubbles]);
  const draft = drawRect?.id === 'draft' ? drawRect : undefined;
  const [draftName, setDraftName] = useState(() => ui('新范围'));
  const draftInput = useRef<HTMLInputElement>(null);
  const camera = useSyncExternalStore(cameraStore.subscribe, cameraStore.getSnapshot, cameraStore.getSnapshot);
  const { sessionsById, sessionsByNote, interactionsForNote } = useNoteSessions(props.sessions, props.interactions);
  const { connectionCounts, relatedNoteIds } = useNoteConnections(skillConnections, connectionFocusNoteId);
  const ranked = useMemo(() => new Map([...notes].sort((a, b) => (a.zIndex ?? 0) - (b.zIndex ?? 0)).map((note, index) => [note.id, index])), [notes]);
  const relations = useMemo(() => visibleConnectionRelations(skillConnections, connectionFocusNoteId, showAllConnections), [skillConnections, connectionFocusNoteId, showAllConnections]);
  const [renamingGroup, setRenamingGroup] = useState<string | null>(null);
  const [groupName, setGroupName] = useState('');
  const [activeGroupMenuId, setActiveGroupMenuId] = useState<string | null>(null);
  const editing = useGroupEditing({ setRenamingGroup, setGroupName, setActiveGroupMenuId }, props.onRenameGroup, props.onDeleteGroup);
  useEscapeBack(Boolean(activeGroupMenuId || renamingGroup || drawMode || draft), escapeLayer.canvas + 1, () => {
    if (renamingGroup) setRenamingGroup(null);
    else if (activeGroupMenuId) setActiveGroupMenuId(null);
    else props.onDrawCancel();
  }, undefined, () => {
    setRenamingGroup(null); setActiveGroupMenuId(null); props.onDrawCancel();
  });

  const candidatePictures = useMemo(() => host.bitmapMode ? createCandidatePictures(host, client) : undefined, [host, client]);
  useEffect(() => { candidatePictures?.update(notes); }, [candidatePictures, notes]);
  useEffect(() => () => candidatePictures?.dispose(), [candidatePictures]);
  useEffect(() => host.bitmapMode ? syncNoteIcons(host, notes) : undefined, [host, notes]);
  const previousSceneRef = useRef<Extract<ToPresenter, { kind: 'scene' }> | undefined>(undefined);
  useLayoutEffect(() => {
    const nextScene: Extract<ToPresenter, { kind: 'scene' }> = { kind: 'scene',
      notes: notes.map((note): SceneNote => ({ id: note.id, name: note.title, icon: note.icon ?? undefined, summary: note.viewUnavailable ? ui("界面需要重新构建") : note.summary || note.purpose || ui("打开便笺"),
        authoringLabel: !note.codeVersion ? ui('尚未完成') + ' · ' + ui('打开对话') : undefined,
        staticContent: Boolean(note.codeVersion) && (note.viewUnavailable || (!note.hasCode && !note.viewUrl)), loading: online && Boolean(note.codeVersion) && !note.viewUnavailable && Boolean(note.hasCode || note.viewUrl), x: note.x, y: note.y,
        width: note.width ?? NOTE_DEFAULT_WIDTH, height: note.height ?? DEFAULT_COMPACT_HEIGHT, order: ranked.get(note.id) ?? 0 })),
      groups: groups.map(group => {
        const members = groupNotes(group, notes), conversations = groupBubbles(group, placedBubbles);
        return { id: group.id, x: group.x, y: group.y, width: group.width, height: group.height,
          notes: members.map(note => note.id), bubbles: conversations.map(session => session.id),
          chrome: { title: group.name, color: group.color ?? GROUP_DEFAULT_COLOR, editing: renamingGroup === group.id, menuOpen: activeGroupMenuId === group.id,
            count: ui("{p0} 张便笺{p1}", { p0: members.length, p1: conversations.length ? ui(" · {p0} 条对话", { p0: conversations.length }) : "" }) } };
      }),
      bubbles: bubbles.filter(session => session.canvasPosition).map(session => ({ id: session.id, ...session.canvasPosition!,
        chrome: { title: session.title, state: session.state, ...session.identity, selected: session.id === props.selectedSessionId, crowded: crowdedBubbles.has(session.id) } })),
      relations: relations.map((relation): SceneRelation => {
        const selected = selectedConnectionId === relation.id;
        return { id: relation.id, nodeIds: relation.nodeIds, enabled: relation.enabled,
          ...(relation.subscribedNodeIds !== undefined ? { subscribedNodeIds: relation.subscribedNodeIds } : {}),
          ...(relation.activeSourceNodeIds?.length ? { activeSourceNodeIds: relation.activeSourceNodeIds } : {}),
          ...(relation.activeTargetNodeIds?.length ? { activeTargetNodeIds: relation.activeTargetNodeIds } : {}),
          ...(relation.activeFlow !== undefined ? { activeFlow: relation.activeFlow } : {}),
          ...(relation.status === 'running' && !showAllConnections && !connectionFocusNoteId && !selected ? { hideIdleSegments: true } : {}),
          tone: connectionTone(relation), selected, markerWidth: connectionMarkerLabel(relation).width, label: connectionMarkerLabel(relation).label };
      }),
      drawMode: drawMode && (previousSceneRef.current?.drawMode || { requestId: ++nextDrawRequestId }),
      draft: draft && { x: draft.x, y: draft.y, width: draft.width, height: draft.height } };
    if (equal(previousSceneRef.current, nextScene)) return;
    previousSceneRef.current = nextScene;
    host.post(nextScene);
  }, [host, notes, online, ranked, groups, bubbles, placedBubbles, relations, selectedConnectionId, showAllConnections, connectionFocusNoteId, drawMode, draft, locale, renamingGroup, activeGroupMenuId, props.selectedSessionId, crowdedBubbles]);
  useEffect(() => cameraStore.subscribe(() => host.post({ kind: 'camera', camera: cameraStore.getSnapshot() })), [host, cameraStore]);

  // The world below moves with the saved camera; the resident cards follow it,
  // and other world geometry readers (range menus, overlays) see it too.
  const world = useRef<HTMLDivElement>(null);
  const noteGeometryKey = useMemo(
    () => JSON.stringify(notes.map(note => [note.id, note.x, note.y, note.width ?? NOTE_DEFAULT_WIDTH, note.height ?? DEFAULT_COMPACT_HEIGHT, ranked.get(note.id) ?? 0])),
    [notes, ranked],
  );
  useLayoutEffect(() => registerCanvasGeometryWorld(world.current!, cameraStore.getSnapshot().scale), [cameraStore]);
  useLayoutEffect(() => {
    for (const note of latest.current.notes) geometry?.committed(note.id);
    dispatchCanvasLayoutChange(world.current, camera.scale, 'camera');
  }, [geometry, camera, noteGeometryKey]);

  const contentBoxes = (): CameraBox[] => {
    const current = latest.current;
    return [
      ...current.notes.map(note => ({ x: note.x, y: note.y, width: note.width ?? NOTE_DEFAULT_WIDTH, height: note.height ?? DEFAULT_COMPACT_HEIGHT })),
      ...current.groups.map(group => ({ x: group.x, y: group.y, width: group.width, height: group.height })),
      ...current.bubbles.filter(session => session.canvasPosition).map(session => ({ x: session.canvasPosition!.x, y: session.canvasPosition!.y, width: 48, height: 48 })),
    ];
  };
  const runCamera = (command: CameraCommand, persist = true) => host.post({ kind: 'camera-to', persist,
    camera: cameraForCommand(command, cameraStore.getSnapshot(), contentBoxes(), { width: window.innerWidth, height: window.innerHeight }) });
  const runCameraRef = useRef(runCamera); runCameraRef.current = runCamera;
  const runCameraCallback = useCallback((command: CameraCommand) => runCameraRef.current(command), []);
  useEffect(() => cameraCommands?.subscribe(command => runCameraRef.current(command)), [cameraCommands]);
  useEffect(() => cameraCommands?.attach({
    viewportRect() {
      return cameraViewportRect(cameraStore.getSnapshot(), { width: window.innerWidth, height: window.innerHeight });
    },
    reveal(box) {
      if (!cameraShowsBox(cameraStore.getSnapshot(), box, { width: window.innerWidth, height: window.innerHeight })) {
        runCameraRef.current({ kind: 'focus', box });
      }
    },
  }), [cameraCommands, cameraStore]);
  useEffect(() => watchBoardFocus(document, cameraStore.getSnapshot, command => runCameraRef.current(command)), [cameraStore]);
  // A desk that opens with none of its notes in view frames them, once.
  const framed = useRef(false);
  useEffect(() => {
    if (framed.current || !notes.length) return;
    framed.current = true;
    const currentCam = cameraStore.getSnapshot();
    const vp = { width: window.innerWidth, height: window.innerHeight };
    const coarse = window.matchMedia?.('(pointer: coarse)')?.matches === true;
    if (notesNeedFraming(notes, currentCam, vp)) {
      const fitted = cameraForCommand({ kind: 'fit' }, currentCam, contentBoxes(), vp);
      if (coarse && fitted.scale < 0.65) {
        const primary = notes.slice().sort((a, b) => (a.y - b.y) || (a.x - b.x))[0]!;
        const scale = 0.65;
        host.post({ kind: 'camera-to', persist: false, camera: {
          scale,
          x: Math.round(Math.max(48, vp.width * 0.12) - primary.x * scale),
          y: Math.round(92 - primary.y * scale),
        } });
      } else {
        runCameraRef.current({ kind: 'fit' }, false);
      }
    } else if (coarse && currentCam.scale < 0.55) {
      const scale = 0.65;
      const cx = vp.width / 2, cy = vp.height / 2;
      host.post({ kind: 'camera-to', persist: false, camera: {
        scale,
        x: Math.round(cx - (cx - currentCam.x) / currentCam.scale * scale),
        y: Math.round(cy - (cy - currentCam.y) / currentCam.scale * scale),
      } });
    }
  }, [notes, cameraStore]);
  // A double click on the empty desktop starts a conversation there.
  useEffect(() => {
    const open = (event: MouseEvent) => {
      if (event.target !== host.inputLayer || latest.current.drawMode) return;
      const cam = host.camera?.() ?? cameraStore.getSnapshot();
      const wx = (event.clientX - cam.x) / cam.scale, wy = (event.clientY - cam.y) / cam.scale;
      const overNote = latest.current.notes.some(note =>
        wx >= note.x && wx <= note.x + (note.width ?? NOTE_DEFAULT_WIDTH)
        && wy >= note.y && wy <= note.y + (note.height ?? DEFAULT_COMPACT_HEIGHT));
      if (!overNote) latest.current.onOpenBlank({ x: event.clientX, y: event.clientY }, { x: Math.round(wx), y: Math.round(wy) });
    };
    host.inputLayer.addEventListener('dblclick', open);
    return () => host.inputLayer.removeEventListener('dblclick', open);
  }, [host, cameraStore]);

  useEffect(() => host.onMessage(message => {
    const current = latest.current;
    const group = 'id' in message ? current.groups.find(item => item.id === message.id) : undefined;
    const session = 'id' in message ? current.bubbles.find(item => item.id === message.id) : undefined;
    const authoringNote = 'noteId' in message ? current.notes.find(note => note.id === message.noteId) : undefined;
    const openAuthoringConversation = (note: NoteSummary) => {
      const sessionId = note.sessionId;
      if (sessionId) void current.onOpenSession(sessionId);
      else current.onOpenNote(note, { x: cameraStore.getSnapshot().x + note.x * cameraStore.getSnapshot().scale, y: cameraStore.getSnapshot().y + note.y * cameraStore.getSnapshot().scale });
    };
    if (message.kind === 'open' || message.kind === 'tap') {
      if (authoringNote && !authoringNote.codeVersion) openAuthoringConversation(authoringNote);
      else current.onOpenDetails(message.noteId);
    } else if (message.kind === 'activate') { residency?.activate(message.noteId); backgroundHost?.reportCompact({ type: 'activate', noteId: message.noteId }); }
    else if (message.kind === 'camera') {
      if (message.persist) current.onCameraChange(message.camera); else current.cameraStore.set(message.camera);
    } else if (message.kind === 'move') {
      const note = current.notes.find(item => item.id === message.noteId);
      if (note) current.onMoveNote(note, message.x, message.y);
    } else if (message.kind === 'move-group' && group) current.onMoveGroup(group, message.x, message.y, message.dx, message.dy, groupBubbles(group, current.placedBubbles ?? current.bubbles));
    else if (message.kind === 'resize-group' && group) current.onResizeGroup(group, message.width, message.height);
    else if (message.kind === 'move-bubble' && session) void current.onMoveBubble(session.id, { x: message.x, y: message.y });
    else if (message.kind === 'tap-bubble' && session) current.onOpenBubble(session, message.anchor);
    else if (message.kind === 'link-target') {
      host.canvas.querySelector('.note-card.is-link-target')?.classList.remove('is-link-target');
      if (message.id) host.canvas.querySelector(`.note-card[data-note-id="${CSS.escape(message.id)}"]`)?.classList.add('is-link-target');
    } else if (message.kind === 'link') current.onOpenLink(message.fromId, message.toId, message.anchor);
    else if (message.kind === 'draw' || message.kind === 'draw-cancel') {
      const drawing = previousSceneRef.current?.drawMode;
      if (!drawing || message.requestId !== drawing.requestId) return;
      if (message.kind === 'draw-cancel') { current.onDrawCancel(); return; }
      current.onDrawComplete({ id: 'draft', name: draftNameRef.current, ...message.rect, x: Math.round(message.rect.x), y: Math.round(message.rect.y),
        width: Math.round(message.rect.width), height: Math.round(message.rect.height), color: GROUP_DEFAULT_COLOR });
      requestAnimationFrame(() => { draftInput.current?.focus(); draftInput.current?.select(); });
    } else if (message.kind === 'select-connection') {
      const relation = (current.skillConnections ?? []).find(item => item.id === message.id);
      if (relation) current.onSelectConnection(relation);
    }
  }), [host, backgroundHost, residency]);

  const draftNameRef = useRef(draftName); draftNameRef.current = draftName;
  // A press on a card body, range header or conversation is the presenter's
  // gesture. Drawing a range takes every press, as on the DOM board.
  const startNoteDrag = useCallback((event: ReactPointerEvent<HTMLElement>, _note: NoteSummary) => {
    if (event.button !== 0 || drawMode) return;
    event.preventDefault(); event.stopPropagation();
    host.forwardDown(event.nativeEvent);
  }, [drawMode, host]);
  const startLink = useCallback((event: ReactPointerEvent<HTMLElement>, note: NoteSummary) => {
    if (event.button !== 0 || drawMode) return;
    event.preventDefault(); event.stopPropagation();
    host.forwardDown(event.nativeEvent, { kind: 'link', id: note.id });
  }, [drawMode, host]);
  const startGroupDrag = useCallback((event: ReactPointerEvent<HTMLElement>, group: { id: string }) => {
    if (event.button !== 0 || drawMode || (event.target instanceof Element && event.target.closest('input, .icon-button, .group-menu, .group-menu-btn'))) return;
    const cam = cameraStore.getSnapshot();
    const wx = (event.clientX - cam.x) / cam.scale, wy = (event.clientY - cam.y) / cam.scale;
    const overNote = latest.current.notes.some(note =>
      wx >= note.x && wx <= note.x + (note.width ?? NOTE_DEFAULT_WIDTH)
      && wy >= note.y && wy <= note.y + (note.height ?? DEFAULT_COMPACT_HEIGHT));
    event.preventDefault(); event.stopPropagation();
    host.forwardDown(event.nativeEvent, overNote ? undefined : { kind: 'group', id: group.id });
  }, [cameraStore, drawMode, host]);
  const startGroupResize = useCallback((event: ReactPointerEvent<HTMLElement>, group: { id: string }) => {
    if (event.button !== 0 || drawMode) return;
    event.preventDefault(); event.stopPropagation();
    host.forwardDown(event.nativeEvent, { kind: 'group-resize', id: group.id });
  }, [drawMode, host]);
  const activate = useCallback((noteId: string) => {
    residency?.activate(noteId);
    backgroundHost?.reportCompact({ type: 'activate', noteId });
  }, [residency, backgroundHost]);

  return <>
    <div ref={world} className="desktop-world" aria-hidden="true" style={{ transform: `translate(${camera.x}px, ${camera.y}px) scale(${camera.scale})` }}>
      {notes.map(note => <NoteCard key={note.id} note={note} stackOrder={ranked.get(note.id) ?? 0} onActivate={activate}
        interactions={interactionsForNote(note)} relatedSessions={sessionsByNote.get(note.id)}
        executionSession={sessionsById.get(note.activeRun?.sessionId ?? note.latestRun?.sessionId ?? '')}
        conversation={note.sessionId ? sessionsById.get(note.sessionId) : undefined}
        connectionCount={connectionCounts.get(note.id) ?? 0} connectionRelated={relatedNoteIds.has(note.id)} connectionSelected={connectionFocusNoteId === note.id}
        onSelectConnections={props.onSelectConnections} onOpenSession={props.onOpenSession} onStartDrag={startNoteDrag} onStartLink={startLink}
        onOpen={props.onOpenNote} onOpenDetails={props.onOpenDetails} pending={false} />)}
    </div>
    {groups.map(group => <CanvasWorldGroup key={group.id} group={group}
      inside={groupNotes(group, notes).length} insideBubbles={groupBubbles(group, placedBubbles).length}
      menuContainer={world} renaming={renamingGroup === group.id}
      name={renamingGroup === group.id ? groupName : group.name} menuOpen={activeGroupMenuId === group.id}
      onToggleMenu={editing.toggleGroupMenu} onCloseMenu={editing.closeGroupMenu} onStartDrag={startGroupDrag} onStartResize={startGroupResize}
      onRenameStart={editing.startGroupRename} onRenameChange={setGroupName} onRename={editing.renameGroup} onRenameCancel={editing.cancelGroupRename} onDelete={editing.deleteGroup} />)}
    {bubbles.filter(session => session.canvasPosition).map(session => <CanvasWorldBubble key={session.id} bubble={session} crowded={crowdedBubbles.has(session.id)} pictureTheme={host.bitmapMode ? theme ?? '' : undefined} selected={session.id === props.selectedSessionId} drawMode={drawMode} getActivityTime={props.getBubbleActivityTime} getCamera={cameraStore.getSnapshot} host={host} onOpen={props.onOpenBubble} onMove={props.onMoveBubble} onRemove={props.onRemoveBubble} />)}
    {relations.map(relation => {
      const { attention, label, width, actionLabel } = connectionMarkerLabel(relation);
      const choose = () => latest.current.onSelectConnection(relation);
      return <WorldSurface key={relation.id} id={relation.id} role="marker">
        <svg className="desktop-connection-marker" width={width + 8} height={30} viewBox={`0 0 ${width + 8} 30`} aria-hidden="true">
          <g className={`connection-marker${relation.status === 'failed' ? ' is-failed' : ''}${attention ? ' is-needs-input' : ''}`} role="button" tabIndex={0} aria-label={`${actionLabel}：${relation.name}`}
            transform={`translate(${width / 2 + 4} 15)`} onClick={choose} onKeyDown={event => { if (event.key === 'Enter' || event.key === ' ') choose(); }}>
            <rect className="connection-marker-dot" x={-width / 2} y={-11} width={width} height={22} rx={11} />
            <text className="connection-marker-text" y="0.5">{label}</text>
          </g>
        </svg>
      </WorldSurface>;
    })}
    {draft && <WorldSurface id="draft" role="draft" width={draft.width} height={draft.height}>
      <DraftRangeForm rect={draft} name={draftName} inputRef={draftInput} onCancel={props.onDrawCancel}
        onNameChange={name => { setDraftName(name); props.onDrawComplete({ ...draft, name }); }}
        onSubmit={event => { event?.preventDefault?.(); event?.stopPropagation?.(); props.onCreateGroup(draftName.trim() || ui('新范围')); }} />
    </WorldSurface>}
    <OverlayPortal id="shell" role="chrome">{useMemo(() => <>
      {drawMode && !draft && <DrawingHint onCancel={props.onDrawCancel} />}
      <CameraControls scale={camera.scale} run={runCameraCallback} showAllConnections={showAllConnections}
        onToggleConnections={props.onToggleConnections} drawMode={props.drawMode} onDrawStart={props.onDrawStart} onDrawCancel={props.onDrawCancel} />
    </>, [drawMode, Boolean(draft), props.onDrawCancel, camera.scale, runCameraCallback, showAllConnections, props.onToggleConnections, props.onDrawStart])}</OverlayPortal>
  </>;
});
