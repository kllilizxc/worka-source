import { Button, Textarea } from "@realiz3r/worka-ui";
import { useHostLocale } from './locales';
import { ui } from './ui-copy';
import { useWorkbenchClient } from './connection-context';
import { addCapturedReference } from './reference-delivery';
import { submitReference } from './reference-submit';
import { recordReferenceDiagnostic } from './reference-diagnostics';
import { DOM_SNAPSHOT_ERRORS } from '../dom-snapshot-contract';
import type { ConversationReferenceOwner } from '../conversation-reference-contract';
import { ArrowUp, ImagePlus, MessageCircle, MessageCircleMore, X } from 'lucide-react';
import { createPortal } from 'react-dom';
import { memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type PointerEvent as ReactPointerEvent } from 'react';
import type { CommentContextV1, CommentPoint, CommentRect } from '../comment-contract';
import type { NoteSummary, SessionSummary } from './api';
import type { CameraStore } from './camera-store';
import { useEscapeBack, escapeLayer } from './use-escape-back';
import { CANVAS_LAYOUT_CHANGE_EVENT } from './canvas-geometry';
import { annotationFrameAtPoint, annotationFrames, type AnnotationResolveResult } from './annotation-frame-registry';
import { commentAnchorPoint, commentPopoverPosition, commentSelectionFitsBelow, commentSelectionPopoverPosition, commentWorldPosition, commentWorldPopoverPosition, type CommentSurface } from './comment-anchors';
import { captureCommentContext, dragRect, initialCommentContext, pointRect, selectionFromDrag, type CommentSnap } from './comment-capture';
import { deleteReferenceDraft, draftKey, loadReferenceDrafts, saveReferenceDraft, type ReferenceDraft } from './reference-drafts';
import { CommentScreenshotCapture, commentSelectionTime, contextWithScreenshot, prepareCommentImageUpload, type FrozenCommentScreenshot } from './comment-screenshot';
import { annotationRoute, markedRecord, useAnnotationTargetLabel } from './annotation-target';
import { clusterMarkers, groupReviewMarks, shouldShowAnnotationMarkers, visibleAnnotationPins } from './annotation-review';
import { NoteNavigation, ResourceClientContext } from './runtime-contexts';
import { retainRecordListIdentity } from './snapshot-identity';

type MarkerSource = { id: string; anchor: CommentContextV1['selection']; surfaces: CommentContextV1['surfaces']; latestText: string; pending?: boolean; draft?: boolean; status?: import('../conversation-reference-contract').AnnotationPin['status'] };
type Marker = { world?: CommentPoint; id: string; x: number; y: number; text: string; pending?: boolean; draft?: boolean; status?: MarkerSource['status'] };
const viewportRect = () => {
  const viewport = window.visualViewport;
  const x = viewport?.offsetLeft ?? 0, y = viewport?.offsetTop ?? 0;
  const width = viewport?.width ?? innerWidth, height = viewport?.height ?? innerHeight;
  const layer = typeof document !== 'undefined' ? document.querySelector<HTMLElement>('.comment-floating-layer') : null;
  const entry = !layer && typeof document !== 'undefined' ? document.querySelector<HTMLElement>('.shell-desktop-entry') : null;
  const topInset = layer ? parseFloat(getComputedStyle(layer).paddingTop) || 0
    : entry ? Math.max(0, (parseFloat(getComputedStyle(entry).top) || 0) - 12) : 0;
  const bottomInset = layer && height >= innerHeight - 1 ? parseFloat(getComputedStyle(layer).paddingBottom) || 0 : 0;
  return { x, y: y + topInset, width, height: Math.max(0, height - topInset - bottomInset) };
};

function usePopoverPosition(anchor: CommentRect | undefined, visibleKey: string | null, world?: CommentPoint, beside = true) {
  useHostLocale();
  const ref = useRef<HTMLElement>(null);
  const [size, setSize] = useState({ width: 320, height: 104 });
  const [viewport, setViewport] = useState(viewportRect);
  const [selectionPlacement, setSelectionPlacement] = useState<{ key: string; below: boolean } | null>(null);
  useLayoutEffect(() => {
    if (!visibleKey) return;
    const update = () => {
      // The entrance animation scales the painted rectangle. Placement needs
      // layout dimensions, otherwise an observer can cache the smaller frame.
      const panel = ref.current;
      const box = panel ? { width: panel.offsetWidth, height: panel.offsetHeight } : undefined;
      if (box && anchor && !beside) {
        setSelectionPlacement(current => current?.key === visibleKey ? current : {
          key: visibleKey, below: commentSelectionFitsBelow(anchor, box, viewportRect()),
        });
      }
      if (box) setSize(current => current.width === box.width && current.height === box.height ? current : { width: box.width, height: box.height });
      setViewport(current => {
        const next = viewportRect();
        return current.x === next.x && current.y === next.y && current.width === next.width && current.height === next.height ? current : next;
      });
    };
    const observer = new ResizeObserver(update);
    if (ref.current) observer.observe(ref.current);
    update();
    window.addEventListener('resize', update);
    window.visualViewport?.addEventListener('resize', update);
    window.visualViewport?.addEventListener('scroll', update);
    return () => {
      observer.disconnect(); window.removeEventListener('resize', update);
      window.visualViewport?.removeEventListener('resize', update);
      window.visualViewport?.removeEventListener('scroll', update);
    };
  }, [visibleKey]);
  const bounds = anchor ?? { x: viewport.x + viewport.width / 2, y: viewport.y + viewport.height / 3, width: 0, height: 0 };
  return { ref, style: world ? commentWorldPopoverPosition(world, size, viewport)
    : beside ? commentPopoverPosition(bounds, size, viewport)
    : commentSelectionPopoverPosition(bounds, size, viewport, selectionPlacement?.key === visibleKey ? selectionPlacement.below : undefined) };
}

/** Probe a click directly, including clicks that arrive before a hover probe resolves. */
async function probeClickSnap(point: CommentPoint): Promise<CommentSnap | undefined> {
  if (typeof document.elementsFromPoint !== 'function') return undefined;
  const frame = annotationFrameAtPoint(point), iframe = frame?.frame();
  if (!frame || !iframe) return undefined;
  const box = iframe.getBoundingClientRect(), generation = frame.generation();
  if (box.width <= 0 || box.height <= 0) return undefined;
  const localPoint = { x: (point.x - box.left) * iframe.clientWidth / box.width, y: (point.y - box.top) * iframe.clientHeight / box.height };
  const result = await frame.probe([], localPoint, 250).catch(() => undefined);
  if (!result?.block || frame.frame() !== iframe || frame.generation() !== generation) return undefined;
  const fresh = iframe.getBoundingClientRect(), width = Math.max(1, iframe.clientWidth), height = Math.max(1, iframe.clientHeight);
  if (fresh.width <= 0 || fresh.height <= 0) return undefined;
  const block = result.block;
  return { noteId: frame.noteId, semantic: block.semantic, rect: {
    x: fresh.left + block.rect.x * fresh.width / width, y: fresh.top + block.rect.y * fresh.height / height,
    width: block.rect.width * fresh.width / width, height: block.rect.height * fresh.height / height,
  } };
}

function ComposerImageThumb({ blob, onRemove }: { blob: Blob; onRemove?: () => void }) {
  useHostLocale();
  const url = useMemo(() => URL.createObjectURL(blob), [blob]);
  useEffect(() => () => URL.revokeObjectURL(url), [url]);
  return <span className="comment-attachment">
    <img src={url} alt={ui("附加图片预览")} />
    {onRemove && <button type="button" aria-label={ui("移除附加图片")} onClick={onRemove}><X size={12} /></button>}
  </span>;
}

const surfaceKey = (id: string, surface: { noteId?: string }) => `${id}:${surface.noteId}`;function noteAnchorBounds(surface: CommentSurface, mode: 'compact' | 'expanded') {
  const selector = mode === 'expanded'
    ? `.widget-modal[data-comment-note-id="${CSS.escape(surface.noteId!)}"]`
    : `.note-card[data-note-id="${CSS.escape(surface.noteId!)}"]`;
  const frame = annotationFrames().find(item => item.noteId === surface.noteId && item.mode === mode && item.host.getBoundingClientRect().width > 0);
  const element = surface.surfaceId.startsWith('host-note:') ? document.querySelector<HTMLElement>(selector) : frame?.frame() ?? document.querySelector<HTMLElement>(selector);
  const rect = element?.getBoundingClientRect();
  return rect && rect.width > 0 && rect.height > 0 ? { x: rect.left, y: rect.top, width: rect.width, height: rect.height } : undefined;
}

function useMarkerPositions(items: MarkerSource[], cameraStore: CameraStore, expandedNoteId?: string) {
  useHostLocale();
  const camera = useSyncExternalStore(cameraStore.subscribe, cameraStore.getSnapshot, cameraStore.getSnapshot);
  const viewKey = expandedNoteId ?? 'compact';
  const [resolved, setResolved] = useState<{ modeKey: string; points: Record<string, { point: CommentPoint | null; generation: string }> }>({ modeKey: '', points: {} });
  const [version, setVersion] = useState(0);
  const modeKey = viewKey;
  const [, setLayoutVersion] = useState(0);
  useEffect(() => {
    // Camera motion is shared through CSS variables, without React renders.
    // Individual note moves/resizes still change its anchor in world space.
    const update = (event: Event) => {
      if ((event as CustomEvent).detail?.reason !== 'camera') setLayoutVersion(value => value + 1);
    };
    window.addEventListener(CANVAS_LAYOUT_CHANGE_EVENT, update, true);
    return () => window.removeEventListener(CANVAS_LAYOUT_CHANGE_EVENT, update, true);
  }, []);
  useEffect(() => {
    let settleTimer: ReturnType<typeof setTimeout> | undefined;
    let pushSeenAt = 0;
    const update = (event: Event) => {
      const detail = (event as CustomEvent<{ noteId?: string; moved?: AnnotationResolveResult['results'] }>).detail;
      // Scroll frames arrive as pushed re-resolutions from inside the note;
      // apply them directly instead of waiting for a resolve round trip.
      if (detail?.moved && typeof detail.noteId === 'string') {
        pushSeenAt = Date.now();
        const moved = detail.moved;
        const noteId = detail.noteId;
        setResolved(previous => {
          if (previous.modeKey !== modeKey) return previous;
          let changed = false;
          const points = { ...previous.points };
          for (const item of moved) {
            const key = `${item.commentId}:${noteId}`;
            const entry = points[key];
            if (!entry) continue;
            changed = true;
            points[key] = { ...entry, point: item.confidence !== 'missing' && item.rects[0]
              ? { x: item.rects[0].x + item.rects[0].width, y: item.rects[0].y } : null };
          }
          return changed ? { ...previous, points } : previous;
        });
        // A pulled resolve started mid-scroll would answer with stale pixels
        // and overwrite the fresh push, so it only runs once motion settles.
        clearTimeout(settleTimer);
        settleTimer = setTimeout(() => setVersion(value => value + 1), 150);
        return;
      }
      if (detail && typeof detail.noteId === 'string' && Date.now() - pushSeenAt < 1000) {
        clearTimeout(settleTimer);
        settleTimer = setTimeout(() => setVersion(value => value + 1), 150);
        return;
      }
      setVersion(value => value + 1);
    };
    window.addEventListener('resize', update);
    window.addEventListener('scroll', update, true);
    window.addEventListener('worka:annotation-frame-change', update);
    return () => { clearTimeout(settleTimer); window.removeEventListener('resize', update); window.removeEventListener('scroll', update, true); window.removeEventListener('worka:annotation-frame-change', update); };
  }, [modeKey]);
  useEffect(() => {
    let live = true;
    const work = async () => {
      const positions: Record<string, { point: CommentPoint | null; generation: string }> = {};
      await Promise.all(annotationFrames().filter(item => item.mode === (expandedNoteId ? 'expanded' : 'compact') && (!expandedNoteId || item.noteId === expandedNoteId)).map(async frame => {
        const linked = items.filter(item => item.surfaces.some(surface => surface.noteId === frame.noteId && !surface.surfaceId.startsWith('host-note:')));
        const iframe = frame.frame();
        if (!linked.length || !iframe || !iframe.getBoundingClientRect().width) return;
        const generation = frame.generation();
        for (let offset = 0; offset < linked.length; offset += 50) {
          const result = await frame.resolve(linked.slice(offset, offset + 50).map(item => {
            const surface = item.surfaces.find(value => value.noteId === frame.noteId)!;
            return { commentId: item.id, semantic: surface.semantic, text: surface.text ? { exact: surface.text.exact } : undefined,
              normalizedRect: surface.mode === frame.mode && !surface.text?.exact && item.anchor.kind === 'rect' ? surface.normalizedRect : undefined };
          }));
          if (!live || !result || frame.generation() !== generation || frame.frame() !== iframe) continue;
          // Cache iframe-local coordinates. Moving the canvas only reprojects them;
          // a pending scroll probe must not replace them with the original selection.
          for (const item of result.results) positions[surfaceKey(item.commentId, frame)] = {
            generation,
            point: item.confidence !== 'missing' && item.rects[0]
              ? { x: item.rects[0].x + item.rects[0].width, y: item.rects[0].y } : null,
          };
        }
      }));
      if (live) setResolved(previous => ({ modeKey, points: { ...(previous.modeKey === modeKey ? previous.points : {}), ...positions } }));
    };
    void work();
    return () => { live = false; };
  }, [items, expandedNoteId, modeKey, version]);
  const canvasWorld = document.querySelector<HTMLElement>('.canvas-board .world');
  // Narrow layouts use a normal scrolling feed, not the desktop camera.
  const world = canvasWorld && getComputedStyle(canvasWorld).transform !== 'none' ? canvasWorld : null;
  const worldRect = world?.getBoundingClientRect();
  const liveCamera = worldRect ? { x: worldRect.left, y: worldRect.top,
    scale: Number(document.documentElement.style.getPropertyValue('--worka-camera-scale')) || camera.scale } : camera;
  return items.flatMap((item): Marker[] => {
    const point = commentAnchorPoint(item, {
      camera: liveCamera, expandedNoteId, noteBounds: noteAnchorBounds,
      resolved: surface => {
        const cached = resolved.modeKey === modeKey ? resolved.points[surfaceKey(item.id, surface)] : undefined;
        const frame = annotationFrames().find(frame => frame.noteId === surface.noteId && frame.mode === (expandedNoteId ? 'expanded' : 'compact'));
        if (!cached || !frame || frame.generation() !== cached.generation) return undefined;
        if (!cached.point) return null;
        const iframe = frame.frame(), rect = iframe?.getBoundingClientRect();
        return iframe && rect ? { x: rect.left + cached.point.x * rect.width / Math.max(1, iframe.clientWidth),
          y: rect.top + cached.point.y * rect.height / Math.max(1, iframe.clientHeight) } : undefined;
      },
      hostPoint: surface => {
        const anchor = item.anchor.screenRect;
        const element = document.elementsFromPoint(anchor.x + anchor.width / 2, anchor.y + anchor.height / 2)
          .find(value => !value.closest('.comment-marker-layer, .comment-floating-layer'));
        const host = element?.closest<HTMLElement>('.desktop-popover, .topbar, .widget-modal');
        return host?.className === surface.hostSurface ? { x: anchor.x + anchor.width, y: anchor.y } : undefined;
      },
    });
    if (!point) return [];
    const worldPoint = !expandedNoteId && world && !item.surfaces.some(surface => surface.kind === 'host')
      ? { x: (point.x - liveCamera.x) / liveCamera.scale, y: (point.y - liveCamera.y) / liveCamera.scale } : undefined;
    return [{ id: item.id, ...point, world: worldPoint, text: item.latestText, pending: item.pending, draft: item.draft, status: item.status }];
  });
}

export const AnnotationLayer = memo(function AnnotationLayer({ referenceOwner, desktopId, notes, getNotes, sessions, cameraStore, connectionState, selecting, onSelectingChange,
  expandedNoteId, homeSessionId }: {
  referenceOwner?: ConversationReferenceOwner;
  desktopId: string;
  notes: readonly NoteSummary[];
  /** Live full note metadata for selection-time context capture without re-rendering idle markers. */
  getNotes?: () => readonly NoteSummary[] | undefined;
  sessions: readonly SessionSummary[];
  cameraStore: CameraStore;
  connectionState: 'connecting' | 'live' | 'reconnecting';
  selecting: boolean;
  onSelectingChange: (value: boolean) => void;
  expandedNoteId?: string;
  homeSessionId?: string;
}) {
  useHostLocale();
  const client = useWorkbenchClient();
  const activeDesktop = useRef(desktopId); activeDesktop.current = desktopId;
  const captureSourcesRef = useRef({ notes, getNotes, sessions });
  captureSourcesRef.current = { notes, getNotes, sessions };
  const liveOwner = useRef(referenceOwner); liveOwner.current = referenceOwner;
  const selectionOwner = useRef<ConversationReferenceOwner | undefined>(undefined);
  useEffect(() => { if (selecting) selectionOwner.current = referenceOwner ? { ...referenceOwner } : undefined; }, [selecting]);
  const [drafts, setDrafts] = useState<ReferenceDraft[]>([]);
  const [pins, setPins] = useState<import('../conversation-reference-contract').AnnotationPin[]>([]);
  const [openPinId, setOpenPinId] = useState<string | null>(null);
  const [composer, setComposer] = useState<ReferenceDraft | null>(null);
  const navigation = useContext(NoteNavigation), resources = useContext(ResourceClientContext);
  const noteId = composer?.context.surfaces.find(surface => surface.noteId)?.noteId ?? expandedNoteId;
  const selectionRecord = composer ? markedRecord(composer.context) : undefined;
  const embedded = Boolean(composer?.context.surfaces.some(surface => surface.noteId === noteId && /(?:^| > )iframe(?:[:\[]|$)/i.test(surface.semantic?.structuralPath ?? '')));
  const targetLabel = useAnnotationTargetLabel(
    noteId,
    notes.find(note => note.id === noteId)?.title,
    selectionRecord,
    embedded,
    Boolean(composer?.context.missing.includes('surface-probe')),
  );
  const composerRef = useRef<ReferenceDraft | null>(null);
  const [capture] = useState(() => new CommentScreenshotCapture());
  const [composerError, setComposerError] = useState('');
  const [sending, setSending] = useState<string | null>(null);
  const [cluster, setCluster] = useState<Marker[] | null>(null);
  const [selection, setSelection] = useState<CommentRect | null>(null);
  const [dragging, setDragging] = useState<{ start: CommentPoint; current: CommentPoint; pointerId: number; moved: boolean } | null>(null);
  const dragRef = useRef<{ start: CommentPoint; current: CommentPoint; pointerId: number; moved: boolean } | null>(null);
  const rightDrag = useRef<{ source: unknown; start: CommentPoint; moved: boolean; cancelled: boolean } | null>(null);
  const [snap, setSnap] = useState<CommentSnap | null>(null);
  const snapRef = useRef<CommentSnap | null>(null);
  const snapProbe = useRef({ at: 0, seq: 0 });
  const [keyboardActive, setKeyboardActive] = useState(false);
  const [keyboardPoint, setKeyboardPoint] = useState<CommentPoint>({ x: innerWidth / 2, y: innerHeight / 2 });
  const captureRef = useRef<HTMLDivElement>(null);
  // Annotation portals belong to the note modal that initiated them. The
  // shared Escape stack must not mistake them for a hidden underlying panel.
  const escapeScope = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    escapeScope.current = expandedNoteId
      ? document.querySelector<HTMLElement>(`.widget-modal[data-comment-note-id="${CSS.escape(expandedNoteId)}"]`)
      : null;
  }, [expandedNoteId]);
  const uploadInputRef = useRef<HTMLInputElement>(null);
  // Each capture follows its draft even when another composer is opened.
  // A null draft means the empty composer was discarded while capturing.
  const captures = useRef(new Map<string, { state: { draft: ReferenceDraft | null }; promise: Promise<ReferenceDraft | undefined>; displayed: () => void }>());
  const updateComposer = useCallback((next: ReferenceDraft | null) => {
    if (next) {
      const capture = captures.current.get(next.key);
      if (capture?.state.draft?.messageId === next.messageId) capture.state.draft = next;
    }
    composerRef.current = next; setComposer(next);
  }, []);
  useLayoutEffect(() => { if (composer) captures.current.get(composer.key)?.displayed(); }, [composer?.key]);
  const flushing = useRef(new Set<string>());
  const [deliveryErrors, setDeliveryErrors] = useState<Record<string, string>>({});
  const visiblePins = useMemo(() => visibleAnnotationPins(pins), [pins]);
  const markerSources = useMemo<MarkerSource[]>(() => [...drafts
    .filter(item => item.body.trim())
    .map(item => ({ id: item.commentId, anchor: item.context.selection, surfaces: item.context.surfaces,
      latestText: item.body, pending: item.status === 'pending' || item.status === 'review-sending', draft: item.status === 'draft' || item.status === 'review' })),
    ...visiblePins.map(pin => ({ id: pin.id, anchor: pin.context.selection, surfaces: pin.context.surfaces, latestText: pin.body, status: pin.status }))], [drafts, visiblePins]);
  const markers = useMarkerPositions(markerSources, cameraStore, expandedNoteId);

  useEffect(() => {
    if(connectionState!=='live')return;
    let live=true;
    const refresh=()=>{if(document.visibilityState==='hidden')return;void client.rpc('annotation.list',{desktopId}).then(items=>{if(live && Array.isArray(items))setPins(previous => retainRecordListIdentity(previous, items));}).catch(()=>{});};
    refresh();window.addEventListener('worka:annotation-sent',refresh);
    const onVisible=()=>{if(document.visibilityState==='visible')refresh();};
    document.addEventListener('visibilitychange',onVisible);
    const timer=window.setInterval(refresh,5000);
    return ()=>{live=false;window.removeEventListener('worka:annotation-sent',refresh);document.removeEventListener('visibilitychange',onVisible);clearInterval(timer);};
  },[desktopId,client,connectionState]);

  useEffect(() => {
    let live = true;
    void loadReferenceDrafts(desktopId, client.transport.connectionId, client.transport.profileKey).then(items => {
      if (!live) return;
      setDrafts(items);
      const latest = items.filter(item => item.status === 'draft').sort((a, b) => b.updatedAt - a.updatedAt)[0];
      if (latest) { updateComposer(latest); setComposerError(''); }
    }).catch(error => setComposerError(error instanceof Error ? error.message : ui("无法读取本机草稿，请刷新后重试")));
    return () => { live = false; };
  }, [desktopId]);
  useEffect(() => {
    const stop = () => capture.stop();
    const hidden = () => { if (document.visibilityState === 'hidden') stop(); };
    window.addEventListener('pagehide', stop);
    document.addEventListener('visibilitychange', hidden);
    return () => {
      window.removeEventListener('pagehide', stop); document.removeEventListener('visibilitychange', hidden); stop();
      for (const capture of captures.current.values()) capture.displayed();
    };
  }, [capture]);
  const flush = useCallback(async (draft: ReferenceDraft): Promise<boolean> => {
    if (!navigator.onLine || connectionState !== 'live' || draft.status !== 'pending' || flushing.current.has(draft.key)) return false;
    flushing.current.add(draft.key);
    try {
      if (!draft.referenceOwner) throw new Error(ui("引用缺少原始对话，请重新圈选"));
      const added = await addCapturedReference({ owner: draft.referenceOwner, referenceId: draft.commentId,
        body: draft.body, context: draft.context, screenshot: draft.screenshot }, client);
      const result = await submitReference({ ...draft.referenceOwner, requestId: draft.messageId, text: draft.body,
        references: [{ referenceId: draft.commentId, revision: added.reference.revision }],
        delivery: { mode: 'queue', annotation: true, attachments: [], ...(draft.route ? { route: draft.route } : {}) },
        noteIds: draft.context.surfaces.flatMap(surface => surface.noteId ? [surface.noteId] : []) }, undefined, client.rpc);
      if (result.state === 'failed') {
        // This request is known not to have entered native admission. A retry needs a new request identity.
        const retry = { ...draft, messageId: crypto.randomUUID(), updatedAt: Date.now() };
        await saveReferenceDraft(retry);
        setDrafts(items => items.map(item => item.key === draft.key ? retry : item));
        if (composerRef.current?.key === draft.key) updateComposer(retry);
        throw new Error(result.message ?? ui("消息未能发送，请重试"));
      }
      if (result.state !== 'accepted') throw new Error(result.message ?? ui("尚未取得发送回执，请稍后再次检查。不会自动重发。"));
      window.dispatchEvent(new Event('worka:annotation-sent'));
      setDeliveryErrors(current => { const next = { ...current }; delete next[draft.commentId]; return next; });
      await deleteReferenceDraft(draft.key);
      setDrafts(items => items.filter(item => item.key !== draft.key || item.messageId !== draft.messageId));
      if (composerRef.current?.status === 'pending' && composerRef.current.key === draft.key && composerRef.current.messageId === draft.messageId) {
        const focused = document.activeElement;
        const ownsFocus = !!focused && !!popover.ref.current?.contains(focused);
        composerRef.current = null; setComposer(null); setSelection(null);
        if (liveOwner.current?.sessionId === draft.referenceOwner.sessionId && liveOwner.current?.desktopId === draft.referenceOwner.desktopId) {
          if (ownsFocus) queueMicrotask(() => {
            if (document.activeElement !== document.body && document.activeElement !== focused) return;
            if (!window.dispatchEvent(new Event('worka-focus-annotation-trigger', { cancelable: true }))) return;
            const activeNote = document.querySelector('.note-detail-layer:not([hidden])');
            const trigger = (activeNote ?? document).querySelector<HTMLElement>('[data-worka-annotation-trigger]');
            if (trigger && !trigger.closest('[hidden], [inert]')) trigger.focus({ preventScroll: true });
          });
        }
      }
      return true;
    } catch (error) {
      const reason = error instanceof Error ? error.message : ui("暂时无法连接工作台");
      setDeliveryErrors(current => current[draft.commentId] === reason ? current : { ...current, [draft.commentId]: reason });
      return false; // Preserve the frozen message and identity for retry.
    }
    finally { flushing.current.delete(draft.key); }
  }, [connectionState]);
  useEffect(() => {
    if (connectionState !== 'live') return;
    const retry = () => { for (const draft of [...drafts].sort((a, b) => a.updatedAt - b.updatedAt))
      if (draft.status === 'pending' && !deliveryErrors[draft.commentId]) void flush(draft); };
    retry(); window.addEventListener('online', retry);
    const timer = drafts.some(item => item.status === 'pending') ? window.setInterval(retry, 15000) : undefined;
    return () => { window.removeEventListener('online', retry); if (timer !== undefined) clearInterval(timer); };
  }, [connectionState, drafts, flush, deliveryErrors]);
  useEffect(() => { if (!selecting) return; setKeyboardActive(false); if (!rightDrag.current) captureRef.current?.focus({ preventScroll: true }); }, [selecting]);
  useEffect(() => {
    updateComposer(null); setSelection(null); onSelectingChange(false); capture.stop();
    for (const capture of captures.current.values()) capture.displayed();
  }, [desktopId, capture, updateComposer]);
  const finishSelection = useCallback((rect: CommentRect, kind: 'point' | 'rect', releasedAt?: number, snap?: CommentSnap, clickProbe?: Promise<CommentSnap | undefined>) => {
    captureRef.current?.style.setProperty('pointer-events', 'none');
    onSelectingChange(false);
    setDragging(null);
    dragRef.current = null;
    setSelection(rect);
    const boundOwner = selectionOwner.current;
    const base = initialCommentContext(desktopId, rect, kind, cameraStore, expandedNoteId);
    if (releasedAt !== undefined) base.capturedAt = releasedAt;
    const commentId = crypto.randomUUID();
    const draft: ReferenceDraft = { referenceOwner: boundOwner, key: draftKey(desktopId, commentId, undefined, client.transport.connectionId, client.transport.profileKey), desktopId, commentId, messageId: crypto.randomUUID(),
      body: '', context: base, status: 'draft', updatedAt: Date.now() };
    updateComposer(draft); setComposerError('');
    recordReferenceDiagnostic({ stage: 'selection', status: 'completed', referenceId: commentId, sessionId: boundOwner?.sessionId });
    const state = { draft: draft as ReferenceDraft | null };
    // Let the composer paint before scanning text.
    let displayed!: () => void;
    const committed = new Promise<void>(resolve => { displayed = resolve; });
    const painted = committed.then(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    const resolvedSelection = clickProbe ? clickProbe.then(found => {
      if (!found || !state.draft || activeDesktop.current !== draft.desktopId) return { context: base, snap };
      const context = initialCommentContext(desktopId, found.rect, 'rect', cameraStore, expandedNoteId);
      context.capturedAt = base.capturedAt;
      const latest = state.draft;
      const next = { ...latest, context };
      state.draft = next;
      if (composerRef.current?.key === draft.key) { updateComposer(next); setSelection(found.rect); }
      return { context, snap: found };
    }) : Promise.resolve({ context: base, snap });
    const canCapture = capture.supported;
    recordReferenceDiagnostic({ stage: 'capture', status: 'started', referenceId: commentId, sessionId: boundOwner?.sessionId });
    const pixels: Promise<FrozenCommentScreenshot | undefined> = canCapture
      ? resolvedSelection.then(({ context }) => capture.freeze(context, draft.commentId, draft.messageId, painted))
      : Promise.resolve(undefined);
    void saveReferenceDraft(draft).catch(() => setComposerError(ui("草稿未能保存在本机，请重试")));
    // Show the image as soon as it arrives, without waiting for slower surface probes.
    void pixels.then(image => {
      const latest = state.draft;
      if (!image || !latest || latest.screenshot || captures.current.get(draft.key)?.state !== state) return;
      const next = { ...latest, screenshot: image, context: contextWithScreenshot(latest.context, image) };
      state.draft = next;
      if (composerRef.current?.key === draft.key) updateComposer(next);
      void saveReferenceDraft(next).catch(() => setComposerError(ui("草稿未能保存在本机，请重试")));
    }).catch(() => {});
    const probe = Promise.all([painted, resolvedSelection]).then(([, resolved]) => {
      if (!state.draft || activeDesktop.current !== draft.desktopId) return resolved.context;
      const liveNotes = captureSourcesRef.current.getNotes?.() ?? captureSourcesRef.current.notes;
      return captureCommentContext(resolved.context, liveNotes, captureSourcesRef.current.sessions, resolved.snap);
    });
    // A slow image must not hold back the record identity needed for routing.
    void probe.then(context => {
      const latest = state.draft;
      if (!latest || captures.current.get(draft.key)?.state !== state) return;
      const next = { ...latest, context: latest.screenshot ? contextWithScreenshot(context, latest.screenshot) : context };
      state.draft = next;
      if (composerRef.current?.key === draft.key) updateComposer(next);
      void saveReferenceDraft(next).catch(() => setComposerError(ui("草稿未能保存在本机，请重试")));
    }).catch(() => {});
    const promise = Promise.allSettled([probe, pixels]).then(async ([probe, image]) => {
      const latest = state.draft;
      if (!latest || captures.current.get(draft.key)?.state !== state) return;
      const context = probe.status === 'fulfilled' ? probe.value : base;
      const screenshot = latest.screenshot ?? (image.status === 'fulfilled' ? image.value : undefined);
      const saved: ReferenceDraft = screenshot
        ? { ...latest, context: contextWithScreenshot(context, screenshot), screenshot, captureError: undefined }
        : { ...latest, context: { ...context, capture: 'partial', missing: [...new Set([...context.missing, 'image'])] },
          captureError: canCapture ? (image.status === 'rejected' && image.reason instanceof Error ? image.reason.message : ui("截图失败，请重新圈选")) : undefined };
      recordReferenceDiagnostic({ stage: 'capture', status: screenshot ? 'completed' : 'failed',
        referenceId: commentId, sessionId: boundOwner?.sessionId, hasScreenshot: Boolean(screenshot),
        imageBytes: screenshot?.blob.size, hasText: context.surfaces.some(surface => Boolean(surface.text?.exact)),
        surfaceCount: context.surfaces.length, probeSucceeded: probe.status === 'fulfilled',
        ...(!screenshot ? { captureFailure: !canCapture ? 'unsupported' :
          (Object.keys(DOM_SNAPSHOT_ERRORS) as (keyof typeof DOM_SNAPSHOT_ERRORS)[])
            .find(key => image.status === 'rejected' && image.reason instanceof Error && image.reason.message === ui(DOM_SNAPSHOT_ERRORS[key])) ?? 'failed' } : {}) });
      state.draft = saved;
      if (composerRef.current?.key === draft.key && captures.current.get(draft.key)?.state === state) {
        updateComposer(saved);
      }
      await saveReferenceDraft(saved);
      if (!state.draft || captures.current.get(draft.key)?.state !== state) return;
      const current = state.draft;
      if (activeDesktop.current === draft.desktopId) setDrafts(items => [...items.filter(item => item.key !== current.key), current]);
      return current;
    });
    captures.current.set(draft.key, { state, promise, displayed });
    // Automatic capture stays silent; explicit draft saves and Add report errors.
    void promise.catch(() => {}).finally(() => {
      if (captures.current.get(draft.key)?.state === state) captures.current.delete(draft.key);
    });

  }, [desktopId, cameraStore, onSelectingChange, expandedNoteId, capture, updateComposer]);

  const clearSnap = useCallback(() => {
    snapProbe.current.seq++;
    if (snapRef.current) { snapRef.current = null; setSnap(null); }
  }, []);
  // Throttled point probe while dragging: the selection visually snaps to the
  // semantic block under the pointer. Responses older than the latest move die here.
  const updateSnap = useCallback((point: CommentPoint) => {
    const now = Date.now();
    const state = snapProbe.current;
    if (now - state.at < 100) return;
    const frame = annotationFrameAtPoint(point);
    const iframe = frame?.frame();
    if (!frame || !iframe) { clearSnap(); return; }
    const box = iframe.getBoundingClientRect();
    if (box.width <= 0 || box.height <= 0) { clearSnap(); return; }
    state.at = now;
    const seq = ++state.seq;
    const localPoint = { x: (point.x - box.left) * iframe.clientWidth / box.width, y: (point.y - box.top) * iframe.clientHeight / box.height };
    void frame.probe([], localPoint, 250).then(result => {
      if (snapProbe.current.seq !== seq) return;
      const block = result?.block;
      const fresh = iframe.getBoundingClientRect();
      if (!block || fresh.width <= 0 || fresh.height <= 0) { snapRef.current = null; setSnap(null); return; }
      const width = Math.max(1, iframe.clientWidth), height = Math.max(1, iframe.clientHeight);
      const next: CommentSnap = { noteId: frame.noteId, semantic: block.semantic,
        rect: { x: fresh.left + block.rect.x * fresh.width / width, y: fresh.top + block.rect.y * fresh.height / height,
          width: block.rect.width * fresh.width / width, height: block.rect.height * fresh.height / height } };
      snapRef.current = next; setSnap(next);
    }).catch(() => undefined);
  }, [clearSnap]);
  /** Only a click may use the semantic block; a drag keeps its own rectangle. */
  const takeSnap = useCallback((start: CommentPoint, end: CommentPoint, moved: boolean) => {
    const result = selectionFromDrag(start, end, snapRef.current, moved || start.x !== end.x || start.y !== end.y);
    snapProbe.current.seq++;
    snapRef.current = null; setSnap(null);
    return result;
  }, []);

  const pointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    setKeyboardActive(false);
    const point = { x: event.clientX, y: event.clientY };
    const held = snapRef.current?.rect;
    if (!held || point.x < held.x || point.y < held.y || point.x > held.x + held.width || point.y > held.y + held.height) clearSnap();
    updateSnap(point);
    event.preventDefault(); event.stopPropagation();
    event.currentTarget.setPointerCapture(event.pointerId);
    const drag = { start: { x: event.clientX, y: event.clientY }, current: { x: event.clientX, y: event.clientY }, pointerId: event.pointerId, moved: false };
    dragRef.current = drag; setDragging(drag);
  };
  const pointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    event.preventDefault(); event.stopPropagation();
    const selected = takeSnap(drag.start, { x: event.clientX, y: event.clientY }, drag.moved);
    finishSelection(selected.rect, selected.kind, commentSelectionTime(event.timeStamp), selected.snap, selected.kind === 'point' ? probeClickSnap(drag.start) : undefined);
  };
  const closeComposer = useCallback(async () => {
    const current = composerRef.current;
    if (!current) return;
    const capture = captures.current.get(current.key);
    capture?.displayed();
    updateComposer(null); setSelection(null);
    if (current.body.trim()) {
      setDrafts(items => [...items.filter(item => item.key !== current.key), current]);
      try { await saveReferenceDraft(current); }
      catch { setComposerError(ui("草稿未能保存在本机，请重试")); }
    } else {
      if (capture) capture.state.draft = null;
      await deleteReferenceDraft(current.key).catch(() => {});
      setDrafts(items => items.filter(item => item.key !== current.key));
    }
  }, [updateComposer]);
  // Manual photos remain available when a DOM snapshot cannot include an embedded resource.
  // Restricted to fresh drafts; an already-sent pending message keeps its original binding.
  const attachComposerImage = useCallback(async (file: File) => {
    const current = composerRef.current;
    if (!current || current.status !== 'draft') return;
    try {
      const shot = await prepareCommentImageUpload(file, current.context, current.commentId, current.messageId);
      const latest = composerRef.current;
      if (!latest || latest.key !== current.key || latest.status !== 'draft') return;
      const next = { ...latest, context: contextWithScreenshot(latest.context, shot), screenshot: shot, captureError: undefined, updatedAt: Date.now() };
      updateComposer(next); setComposerError('');
      void saveReferenceDraft(next).catch(() => setComposerError(ui("草稿未能保存在本机")));
    } catch (error) { setComposerError(error instanceof Error ? error.message : ui("图片不可用，请换一张")); }
  }, [updateComposer]);
  const detachComposerImage = useCallback(() => {
    const current = composerRef.current;
    if (!current?.screenshot || current.status !== 'draft') return;
    const context = { ...current.context };
    delete context.image;
    const next = { ...current, context: { ...context, capture: 'partial' as const, missing: [...new Set([...context.missing, 'image'])] },
      screenshot: undefined, updatedAt: Date.now() };
    updateComposer(next);
    void saveReferenceDraft(next).catch(() => setComposerError(ui("草稿未能保存在本机")));
  }, [updateComposer]);
  useEffect(() => {
    const eligible = (event: MouseEvent) => {
      const target = event.target instanceof Element ? event.target : null;
      return !event.shiftKey && !event.defaultPrevented && target?.closest('.canvas-board, .widget-modal, .note-frontend-host, .comment-capture-layer') &&
        !target.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"]), .comment-popover');
    };
    const gesture = async (phase: string, point: CommentPoint, source: unknown, releasedAt?: number) => {
      if (phase === 'start') {
        selectionOwner.current = liveOwner.current ? { ...liveOwner.current } : undefined;
        if (rightDrag.current) rightDrag.current.cancelled = true;
        clearSnap();
        void closeComposer();
        rightDrag.current = { source, start: point, moved: false, cancelled: false };
        setCluster(null); setKeyboardActive(false);
        setDragging({ start: point, current: point, pointerId: -1, moved: false }); onSelectingChange(true);
        return;
      }
      const active = rightDrag.current;
      if (!active || active.source !== source) return;
      if (phase === 'move') { active.moved ||= point.x !== active.start.x || point.y !== active.start.y; setDragging({ start: active.start, current: point, pointerId: -1, moved: active.moved }); updateSnap(point); return; }
      rightDrag.current = null; setDragging(null); onSelectingChange(false);
      if (phase !== 'end') { active.cancelled = true; clearSnap(); return; }
      if (active.cancelled) return;
      const selected = takeSnap(active.start, point, active.moved);
      finishSelection(selected.rect, selected.kind, releasedAt, selected.snap, selected.kind === 'point' ? probeClickSnap(active.start) : undefined);
    };
    const down = (event: PointerEvent) => {
      if (event.button !== 2 || !eligible(event)) return;
      event.preventDefault();
      (event.target as Element).setPointerCapture?.(event.pointerId);
      void gesture('start', { x: event.clientX, y: event.clientY }, window);
    };
    const move = (event: PointerEvent) => {
      const active = rightDrag.current;
      if (!active) return;
      void gesture(event.buttons & 2 ? 'move' : 'cancel', { x: event.clientX, y: event.clientY }, active.source);
    };
    const up = (event: PointerEvent) => {
      const active = rightDrag.current;
      if (event.button === 2 && active) void gesture('end', { x: event.clientX, y: event.clientY }, active.source, commentSelectionTime(event.timeStamp));
    };
    const cancel = () => {
      const active = rightDrag.current;
      if (active) void gesture('cancel', active.start, active.source);
    };
    const frame = (event: Event) => {
      const detail = (event as CustomEvent).detail;
      if (detail) void gesture(detail.phase, detail.point, detail.source, detail.capturedAt);
    };
    const menu = (event: MouseEvent) => { if (eligible(event)) event.preventDefault(); };
    window.addEventListener('pointerdown', down);
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', cancel);
    window.addEventListener('blur', cancel);
    window.addEventListener('contextmenu', menu);
    window.addEventListener('worka:annotation-gesture', frame);
    return () => {
      window.removeEventListener('pointerdown', down); window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up); window.removeEventListener('pointercancel', cancel);
      window.removeEventListener('blur', cancel); window.removeEventListener('contextmenu', menu);
      window.removeEventListener('worka:annotation-gesture', frame);
    };
  }, [closeComposer, finishSelection, onSelectingChange, clearSnap, updateSnap, takeSnap]);
  useEffect(() => {
    if (!composer) return;
    const outside = (event: PointerEvent) => {
      if (event.button === 0 && event.target instanceof Element && !event.target.closest('.comment-popover, .comment-marker')) void closeComposer();
    };
    const framePress = () => { void closeComposer(); };
    window.addEventListener('pointerdown', outside);
    window.addEventListener('worka:annotation-outside-press', framePress);
    return () => { window.removeEventListener('pointerdown', outside); window.removeEventListener('worka:annotation-outside-press', framePress); };
  }, [composer, closeComposer]);
  const sendComposer = useCallback(async (review?:'another'|'finish') => {
    const current = composerRef.current;
    if (!current?.body.trim() || current.status !== 'draft' || sending) return;
    setSending(current.key); setComposerError('');
    try {
      const capture = captures.current.get(current.key);
      let timer: number | undefined;
      const captured = capture ? await Promise.race([
        capture.promise.catch(() => undefined),
        new Promise<undefined>(resolve => { timer = window.setTimeout(resolve, 3000); }),
      ]).finally(() => clearTimeout(timer)) : undefined;
      // Keep evidence that arrived during the wait, then seal out later updates.
      const latest = captured ?? capture?.state.draft ?? current;
      if (latest.context.missing.includes('surface-probe')) throw new Error(ui('未能识别选区，请重新圈选'));
      if (capture && !captured) capture.state.draft = null;
      let context = latest.context;
      let selectedNote = markedRecord(context)?.noteId ?? context.surfaces.find(surface => surface.noteId)?.noteId ?? expandedNoteId;
      const selectedSurface = context.surfaces.find(surface => surface.noteId === selectedNote);
      const routeLocation = selectedNote ? navigation?.routes?.get(selectedNote) : undefined;
      const insidePreview = Boolean(selectedSurface && /(?:^| > )iframe(?:[:\[]|$)/i.test(selectedSurface.semantic?.structuralPath ?? '') && /\/candidates\//.test(routeLocation?.pathname ?? ''));
      let record = markedRecord(context);
      if (!record && insidePreview) {
        if (!selectedNote || !routeLocation || !resources) throw new Error(ui('未能识别选区，请重新圈选'));
        const value = await resources.get<{record: import('../record-resolver').RecordAddress} | null>('note.recordTarget', { noteId: selectedNote, pathname: routeLocation.pathname }).read();
        record = value?.record;
        if (!record) throw new Error(ui('未能识别选区，请重新圈选'));
      }
      if (record) {
        const owners = await client.rpc('session.list', { record });
        const evidence = owners.length === 1 ? owners[0]?.recordReference : undefined;
        context = { ...context, record: { source: record, ownerCount: owners.length,
          ...(evidence ? { owner: evidence.owner, path: evidence.path } : {}) } };
        if (insidePreview && selectedNote && routeLocation) {
          const snapshot = await client.rpc('note.query', { noteId: selectedNote, name: 'candidateDetail', input: { key: record.recordId } });
          const candidate = snapshot.data as { repos?: Record<string, {commit?: string}>, revision?: string } | null | undefined;
          if (!candidate) throw new Error(ui('截图失败，请重新圈选'));
          const commits = Object.values(candidate.repos ?? {}).map(repo => repo.commit).filter((value): value is string => typeof value === 'string' && /^[a-f0-9]{40}$/i.test(value));
          if (candidate.revision && /^[a-f0-9]{40}$/i.test(candidate.revision)) commits.push(candidate.revision);
          if (!commits.length || !selectedSurface?.semantic?.frameRoute) throw new Error(ui('未能识别选区，请重新圈选'));
          context = { ...context, preview: { candidateKey: record.recordId, commits: [...new Set(commits)], route: selectedSurface?.semantic?.frameRoute ?? '/', candidateRoute: routeLocation.pathname + routeLocation.search, elementAccess: 'cross-origin' } };
        }
      }
      const route = annotationRoute(selectedNote, record);
      const referenceOwner = current.referenceOwner ?? { desktopId, sessionId: (await client.rpc('session.prepare', selectedNote ? { noteId: selectedNote } : { desktopId, newSession: true, creationRequestId: `home:${desktopId}` })).sessionId };
      const frozen: ReferenceDraft = { ...current, referenceOwner, context, route,
        screenshot: latest.screenshot, captureError: latest.captureError,
        status: review ? 'review' : 'pending', updatedAt: Date.now() };
      await saveReferenceDraft(frozen);
      if (activeDesktop.current === frozen.desktopId) setDrafts(items => [...items.filter(item => item.key !== frozen.key), frozen]);
      if (composerRef.current?.key === frozen.key) updateComposer(frozen);
      if(review){updateComposer(null);setSelection(null);if(review==='another')onSelectingChange(true);}
      else void flush(frozen);
    } catch (error) { setComposerError(error instanceof Error ? error.message : ui("引用草稿未能保存在本机，请重试")); }
    finally { setSending(null); }
  }, [composer, sending, flush, updateComposer, onSelectingChange]);
  const sendReview = useCallback(async () => {
    if(sending || connectionState!=='live')return;
    setSending('review');setComposerError('');
    try{
      const ready=drafts.filter(item=>item.status==='review');
      const destination=async (item:ReferenceDraft)=>{
        const route=item.route;
        if(!route)return item.referenceOwner!.sessionId;
        if(route.target==='note')return (await client.rpc('session.prepare',{noteId:route.record.noteId})).sessionId;
        if(route.target==='owner'&&route.record.recordId){
          const owners=await client.rpc('session.list',{record:{noteId:route.record.noteId,recordId:route.record.recordId}});
          if(owners.length===1)return owners[0]!.id;
        }
        return homeSessionId??`home:${desktopId}`;
      };
      const groups=await groupReviewMarks(ready,destination);
      const frozen:ReferenceDraft[]=[];
      for(const group of groups){
        const owner=group[0]?.referenceOwner;if(!owner)throw Error(ui('引用缺少原始对话，请重新圈选'));
        const routes=group.flatMap(item=>item.route?[item.route]:[]).filter((route,index,all)=>all.findIndex(other=>JSON.stringify(other)===JSON.stringify(route))===index);
        if(routes.length>32)throw Error(ui('一次标注过多，请分批发送'));
        const first=routes[0],route=first?{...first,...(routes.length>1?{additional:routes.slice(1).map(({record,target})=>({record,target}))}:{})}:undefined;
        const requestId=crypto.randomUUID();
        for(const item of group){const next:ReferenceDraft={...item,status:'review-sending',reviewGroup:{requestId,owner,route}};await saveReferenceDraft(next);frozen.push(next);}
      }
      if(frozen.length)setDrafts(items=>items.map(item=>frozen.find(next=>next.key===item.key)??item));
      const pending=[...drafts.filter(item=>item.status==='review-sending'),...frozen];
      for(const requestId of new Set(pending.map(item=>item.reviewGroup?.requestId).filter((id):id is string=>Boolean(id)))){
        const group=pending.filter(item=>item.reviewGroup?.requestId===requestId),plan=group[0]!.reviewGroup!;
        const status=await client.rpc('conversation.reference.status',{...plan.owner,requestId});
        if(status.state==='unknown')throw Error(ui('尚未取得发送回执，请稍后再次检查。不会自动重发。'));
        if(status.state==='failed'){
          for(const item of group){const next:ReferenceDraft={...item,status:'review',reviewGroup:undefined};await saveReferenceDraft(next);}
          setDrafts(items=>items.map(item=>group.some(mark=>mark.key===item.key)?{...item,status:'review',reviewGroup:undefined}:item));
          throw Error(ui('消息未能发送，请重试'));
        }
        if(status.state!=='accepted'){
          const references=[];
          for(const item of group){
            const added=await addCapturedReference({owner:plan.owner,referenceId:item.commentId,body:item.body,context:item.context,screenshot:item.screenshot},client);
            references.push({referenceId:item.commentId,revision:added.reference.revision});
          }
          const result=await submitReference({...plan.owner,requestId,text:group.map(item=>item.body).join('\n'),references,
            delivery:{mode:'queue',annotation:true,attachments:[],...(plan.route?{route:plan.route}:{})},
            noteIds:group.flatMap(item=>item.context.surfaces.flatMap(surface=>surface.noteId?[surface.noteId]:[]))},undefined,client.rpc);
          if(result.state!=='accepted')throw Error(result.message??ui(result.state==='failed'?'消息未能发送，请重试':'尚未取得发送回执，请稍后再次检查。不会自动重发。'));
        }
        for(const item of group)await deleteReferenceDraft(item.key);
        setDrafts(items=>items.filter(item=>!group.some(sent=>sent.key===item.key)));
        window.dispatchEvent(new Event('worka:annotation-sent'));
      }
    }catch(error){setComposerError(error instanceof Error?error.message:ui('暂时无法连接工作台'));}
    finally{setSending(null);}
  },[sending,connectionState,drafts,desktopId,homeSessionId,client]);
  const openMarker = useCallback((id: string) => {
    const draft = drafts.find(item => item.commentId === id);
    if (draft) {
      const current = draft.status==='review'?{...draft,status:'draft' as const}:captures.current.get(draft.key)?.state.draft ?? draft;
      if(draft.status==='review'){setDrafts(items=>items.map(item=>item.key===draft.key?current:item));void saveReferenceDraft(current);}
      setOpenPinId(null); setCluster(null); updateComposer(current); setComposerError(''); setSelection(null);
    } else if(visiblePins.some(pin=>pin.id===id)){updateComposer(null);setCluster(null);setSelection(null);setOpenPinId(id);}
  }, [drafts, visiblePins, updateComposer]);
  useEscapeBack(selecting, escapeLayer.annotation, () => {
    if (rightDrag.current) rightDrag.current.cancelled = true;
    rightDrag.current = null; dragRef.current = null; setDragging(null); clearSnap(); onSelectingChange(false);
  }, expandedNoteId ? escapeScope : captureRef);
  useEscapeBack(Boolean(composer || cluster || openPinId), escapeLayer.annotation + 1, () => {
    if (composer) void closeComposer(); else if(openPinId)setOpenPinId(null);else setCluster(null);
  }, expandedNoteId ? escapeScope : undefined);

  const lastView = useRef(expandedNoteId);
  useEffect(() => {
    if (lastView.current === expandedNoteId) return;
    lastView.current = expandedNoteId;
    if (composer) void closeComposer();
    setCluster(null); setOpenPinId(null); setSelection(null); onSelectingChange(false);
  }, [expandedNoteId, composer, closeComposer, onSelectingChange]);
  useLayoutEffect(() => {
    for (const input of document.querySelectorAll<HTMLTextAreaElement>('.comment-popover textarea')) {
      input.style.height = '0px';
      input.style.height = `${Math.min(144, Math.max(32, input.scrollHeight))}px`;
    }
  }, [composer?.body]);
  const showMarkers = shouldShowAnnotationMarkers({ selecting, dragging: Boolean(dragging), composing: Boolean(composer) });
  const markerGroups = showMarkers ? clusterMarkers(markers) : [];
  // A fresh selection keeps its placement when capture persistence publishes its marker.
  const currentMarker = selection ? undefined : markers.find(item => item.id === (composer?.commentId ?? null));
  const anchor = currentMarker ? { x: currentMarker.x, y: currentMarker.y, width: 0, height: 0 }
    : composer?.context.selection.screenRect;
  const fallbackTarget = composer && !noteId ? {
    title: sessions.find(session => session.id === composer.referenceOwner?.sessionId)?.title ?? (composer.referenceOwner?.sessionId === homeSessionId && homeSessionId ? 'Home' : ui('此对话')),
    target: 'owner' as const,
  } : undefined;
  const popover = usePopoverPosition(anchor, composer?.commentId ?? null, currentMarker?.world, Boolean(currentMarker));
  const clusterItems = showMarkers ? (cluster?.flatMap(item => {
    const current = markers.find(marker => marker.id === item.id);
    return current ? [current] : [];
  }) ?? []) : [];
  const clusterMarker = clusterItems[0];
  const clusterPopover = usePopoverPosition(clusterMarker ? { x: clusterMarker.x, y: clusterMarker.y, width: 0, height: 0 } : undefined, clusterMarker?.id ?? null, clusterMarker?.world);
  const openPin = showMarkers ? visiblePins.find(pin => pin.id === openPinId) : undefined;
  const pinMarker = showMarkers ? markers.find(marker => marker.id === openPinId) : undefined;
  const pinPopover=usePopoverPosition(pinMarker?{x:pinMarker.x,y:pinMarker.y,width:0,height:0}:undefined,openPin?openPinId:null,pinMarker?.world);
  const pinLabel=(status:MarkerSource['status'])=>status==='fixed'?ui('已修复'):status==='replied'?ui('负责人已回复'):ui('已发送');
  return <>
    {composerError && !composer && createPortal(<div className="comment-capture-hint" role="alert">{composerError}<button type="button" onClick={() => setComposerError('')}>{ui.rich("关闭")}</button></div>, document.body)}
    {!composer && !selecting && drafts.some(item=>item.status==='review'||item.status==='review-sending') && createPortal(<div className="comment-review-bar" role="region" aria-label={ui('批量批注')}>
      <span>{ui('{p0} 条待发送批注',{p0:drafts.filter(item=>item.status==='review'||item.status==='review-sending').length})}</span>
      <Button size="sm" variant="ghost" onClick={()=>onSelectingChange(true)} disabled={Boolean(sending)}>{ui.rich('继续标注')}</Button>
      <Button size="sm" variant="default" onClick={()=>void sendReview()} disabled={Boolean(sending)||connectionState!=='live'}>{ui.rich('全部发送')}</Button>
    </div>,document.body)}
    {selecting && createPortal(<div ref={captureRef} className="comment-capture-layer" role="application" aria-label={ui("选择批注位置")} tabIndex={0}
      onPointerDown={pointerDown} onPointerMove={event => { const point = { x: event.clientX, y: event.clientY }; const drag = dragRef.current; if (drag) { const next = { ...drag, current: point, moved: drag.moved || point.x !== drag.start.x || point.y !== drag.start.y }; dragRef.current = next; setDragging(next); } updateSnap(point); }} onPointerUp={pointerUp} onPointerCancel={() => { dragRef.current = null; setDragging(null); clearSnap(); }}
      onKeyDown={event => {
        if (['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(event.key)) {
          event.preventDefault(); setKeyboardActive(true); const dx = event.key === 'ArrowLeft' ? -8 : event.key === 'ArrowRight' ? 8 : 0;
          const dy = event.key === 'ArrowUp' ? -8 : event.key === 'ArrowDown' ? 8 : 0;
          setKeyboardPoint(point => ({ x: Math.max(0, Math.min(innerWidth, point.x + dx)), y: Math.max(0, Math.min(innerHeight, point.y + dy)) }));
        } else if (event.key === 'Enter' && !event.nativeEvent.isComposing) { event.preventDefault(); finishSelection(pointRect(keyboardPoint), 'point', undefined, undefined, probeClickSnap(keyboardPoint)); }
      }}>
      <div className="comment-banner" role="status">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M12.034 12.681a.498.498 0 0 1 .647-.647l9 3.5a.5.5 0 0 1-.033.943l-3.444 1.068a1 1 0 0 0-.66.66l-1.067 3.443a.5.5 0 0 1-.943.033z" /><path d="M5 3a2 2 0 0 0-2 2" /><path d="M19 3a2 2 0 0 1 2 2" /><path d="M5 21a2 2 0 0 1-2-2" /><path d="M9 3h1" /><path d="M9 21h2" /><path d="M14 3h1" /><path d="M3 9v1" /><path d="M21 9v2" /><path d="M3 14v1" /></svg>
        <span>{ui.rich("拖选区域或点选笔记，写下批注")}</span>
        <button type="button" className="comment-banner-done"
          onPointerDown={event => event.stopPropagation()} onPointerUp={event => event.stopPropagation()}
          onKeyDown={event => { if (event.key === 'Enter' || event.key === ' ') event.stopPropagation(); }}
          onClick={() => onSelectingChange(false)}>{ui.rich("标注完成")}</button>
      </div>
      {keyboardActive && <div className="comment-keyboard-point" style={{ left: keyboardPoint.x, top: keyboardPoint.y }} aria-hidden="true" />}
      {(dragging || snap) && (() => { const raw = dragging ? dragRect(dragging.start, dragging.current) : undefined;
        const showSnap = snap && !dragging?.moved;
        const shown = showSnap ? snap.rect : raw!;
        return <div className={`comment-selection ${showSnap ? 'is-snapped' : ''}`} style={{ left: shown.x, top: shown.y, width: shown.width, height: shown.height }} />; })()}
    </div>, document.body)}
    {selection && createPortal(<div className="comment-selection comment-selection-held" style={{ left: selection.x, top: selection.y, width: Math.max(selection.width, 8), height: Math.max(selection.height, 8) }} />, document.body)}
    {showMarkers && createPortal(<div className={`comment-marker-layer ${expandedNoteId ? 'is-expanded' : ''}`}>
      {markerGroups.map(({ items, lead, count, local, draft, status }) => (
        <button key={lead.id} type="button" className={`comment-marker ${local ? 'is-local' : ''} ${draft ? 'is-draft' : ''} ${status ? `is-${status}` : ''}`}
          style={lead.world ? commentWorldPosition(lead.world) : { left: lead.x, top: lead.y }}
          aria-label={count > 1 ? ui("{p0} 条批注", { p0: count }) : `${draft ? ui("草稿") : local ? ui("等待发送") : pinLabel(status)}：${lead.text.slice(0, 45)}`}
          onClick={() => count > 1 ? setCluster(items) : openMarker(lead.id)}>
          {status === 'replied' ? <MessageCircleMore size={12} strokeWidth={1.75} /> : <MessageCircle size={12} strokeWidth={1.75} />}
          {count > 1 && <span className="comment-marker-count" aria-hidden="true">{count}</span>}
        </button>
      ))}
    </div>, document.body)}
    {(composer || cluster || openPin) && createPortal(<div className="comment-floating-layer">
      {openPin && pinMarker && <section ref={pinPopover.ref} className={`comment-popover comment-pin ${openPin.context.preview ? 'is-preview' : ''}`} role="dialog" aria-label={ui('批注')} style={pinPopover.style}>
        <header><strong>{pinLabel(openPin.status)}</strong><Button size="sm" variant="ghost" aria-label={ui('关闭批注')} onClick={()=>setOpenPinId(null)}><X size={15}/></Button></header>
        <p>{openPin.body}</p>{openPin.reply && <blockquote>{openPin.reply}</blockquote>}
        <Button size="sm" variant="ghost" onClick={()=>navigation?.openConversation?.({sessionId:openPin.sessionId})}>{ui.rich('打开会话')}</Button>
      </section>}
      {composer && <section ref={popover.ref} className={`comment-popover comment-composer ${embedded ? 'is-preview' : ''}`} role="dialog" aria-label={ui("写批注")} style={popover.style}>
        <header>
          <strong title={composer.context.surfaces.map(surface => notes.find(note => note.id === surface.noteId)?.title).filter(Boolean).join('、')}>
            {ui.rich("引用 · {p0}", { p0: [...new Set(composer.context.surfaces.map(surface => notes.find(note => note.id === surface.noteId)?.title).filter(Boolean))].join('、') || ui("桌面位置") })}</strong>
          <Button size="sm" variant="ghost" aria-label={ui("关闭批注")} onClick={() => void closeComposer()}><X size={15} /></Button>
        </header>
        {composer.context.surfaces.some(surface => surface.text?.exact) && <blockquote className="comment-reference-excerpt">
          {composer.context.surfaces.map(surface => surface.text?.exact).filter(Boolean).join(' · ').slice(0, 120)}
        </blockquote>}
        {(targetLabel ?? fallbackTarget) && <div className="comment-target" data-record-target={(targetLabel ?? fallbackTarget)!.target}>→ {(targetLabel ?? fallbackTarget)!.title}</div>}
        <Textarea readOnly={composer.status === 'pending' || sending === composer.key} rows={1} autoFocus value={composer.body} placeholder={ui("说说你的想法…")} aria-label={ui("批注正文")} onChange={event => {
          const current = composerRef.current;
          if (!current || current.key !== composer.key || current.status !== 'draft') return;
          const next = { ...current, body: event.target.value, updatedAt: Date.now() };
          updateComposer(next); void saveReferenceDraft(next).catch(() => setComposerError(ui("草稿未能保存在本机")));
        }} onKeyDown={event => { if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); void sendComposer(); } }} />
        {(composerError || deliveryErrors[composer.commentId]) && <div role="alert" className="comment-error">{composerError || ui("发送尚未确认：{p0}", { p0: deliveryErrors[composer.commentId] })}
          {deliveryErrors[composer.commentId] && <Button size="sm" variant="ghost" onClick={() => void flush(composer)}>{ui.rich("重试")}</Button>}
        </div>}
        {composer.screenshot && <ComposerImageThumb blob={composer.screenshot.blob} onRemove={composer.status === 'draft' ? detachComposerImage : undefined} />}
        {composer.status === 'draft' && <input ref={uploadInputRef} type="file" accept="image/*" className="comment-upload-input" aria-hidden="true" tabIndex={-1}
          onChange={event => { const file = event.target.files?.[0]; event.target.value = ''; if (file) void attachComposerImage(file); }} />}
        {composer.status === 'pending' && !deliveryErrors[composer.commentId] && <p role="status">{connectionState === 'live' ? ui("正在发送…") : ui("已保存在本机，连接恢复后发送")}</p>}
        <div className="comment-send-row">
          {composer.status === 'draft' && <Button className="comment-attach" size="sm" variant="ghost" aria-label={ui("附加图片")} onClick={() => uploadInputRef.current?.click()}><ImagePlus size={16}/></Button>}
          {composer.status === 'draft' && <Button size="sm" variant="ghost" disabled={!composer.body.trim()||Boolean(sending)} onClick={()=>void sendComposer('another')}>{ui.rich('再标一处')}</Button>}
          {composer.status === 'draft' && drafts.some(item=>item.status==='review') && <Button size="sm" variant="ghost" disabled={!composer.body.trim()||Boolean(sending)} onClick={()=>void sendComposer('finish')}>{ui.rich('加入待发送')}</Button>}
          <Button className="comment-send" size="sm" variant="default" aria-label={ui("发送")} disabled={!composer.body.trim() || composer.status !== 'draft' || Boolean(sending)} onClick={() => void sendComposer()}><ArrowUp size={16}/></Button>
        </div>
      </section>}
      {clusterMarker && <section ref={clusterPopover.ref} className="comment-popover comment-cluster" role="dialog" aria-label={ui("选择批注")} style={clusterPopover.style}>
        <header><strong>{ui.rich("这里的批注")}</strong><button className="icon-button" aria-label={ui("关闭")} onClick={() => setCluster(null)}><X size={15}/></button></header>
        {clusterItems.map(item => <button key={item.id} onClick={() => { setCluster(null); openMarker(item.id); }}>{item.text.slice(0, 90)} <small>{item.pending ? ui("等待发送") : item.draft ? ui("草稿") : pinLabel(item.status)}</small></button>)}
      </section>}
    </div>, document.body)}
  </>;
});
