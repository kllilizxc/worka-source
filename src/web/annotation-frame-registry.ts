import type { CommentPoint, CommentRect } from '../comment-contract';

export interface AnnotationSemantic {
  anchorId?: string;
  itemId?: string;
  role?: string;
  elementId?: string;
  structuralPath?: string;
  frameRoute?: string;
  pageHint?: string;
  itemKey?: string;
  listPath?: string;
  dataAttr?: string;
  dataValue?: string;
}
export interface AnnotationBlock {
  rect: CommentRect;
  semantic?: AnnotationSemantic;
}
export interface AnnotationProbeResult {
  viewport: { width: number; height: number };
  scroll: CommentPoint;
  text?: { exact: string; method: 'region-intersection' | 'selection'; truncated: boolean; prefix?: string; suffix?: string };
  semantic?: AnnotationSemantic;
  /** The semantic module container under the pointer/selection, in iframe CSS pixels. */
  block?: AnnotationBlock;
  capture: 'complete' | 'partial' | 'unavailable';
  missing: string[];
}
export interface AnnotationResolveResult {
  results: Array<{ commentId: string; rects: CommentRect[]; confidence: 'exact' | 'fallback' | 'missing' }>;
}
export interface AnnotationRevealAnchor {
  commentId: string;
  semantic?: AnnotationSemantic;
  text?: { exact: string };
}
export interface AnnotationRevealResult {
  commentId: string;
  found: boolean;
  pageChanged: boolean;
  confidence: 'exact' | 'fallback' | 'missing';
  rects: CommentRect[];
}
/** The reveal reply carries its payload under `result`, unlike probe/resolve. */
export interface AnnotationRevealReply {
  result: AnnotationRevealResult;
}
export interface AnnotationFrame {
  host: HTMLElement;
  frame: () => HTMLIFrameElement | null;
  noteId: string;
  mode: 'compact' | 'expanded';
  generation: () => string;
  viewVersion: () => string | undefined;
  probe: (rects: CommentRect[], point?: CommentPoint, deadlineMs?: number) => Promise<AnnotationProbeResult | undefined>;
  resolve: (anchors: Array<{ commentId: string; semantic?: AnnotationSemantic; text?: { exact: string }; normalizedRect?: CommentRect }>) => Promise<AnnotationResolveResult | undefined>;
  reveal: (anchor: AnnotationRevealAnchor, deadlineMs?: number) => Promise<AnnotationRevealResult | undefined>;
}
const frames = new Map<HTMLElement, AnnotationFrame>();
export function registerAnnotationFrame(frame: AnnotationFrame) {
  frames.set(frame.host, frame);
  return () => { if (frames.get(frame.host) === frame) frames.delete(frame.host); };
}
export function annotationFrames(): AnnotationFrame[] { return [...frames.values()].filter(item => item.host.isConnected); }
export function annotationFrameAt(element: Element | null): AnnotationFrame | undefined {
  for (let current = element; current; current = current.parentElement) {
    const frame = frames.get(current as HTMLElement);
    if (frame) return frame;
  }
  return undefined;
}
/** The visible annotation frame under a screen point, skipping annotation overlays. */
export function annotationFrameAtPoint(point: CommentPoint): AnnotationFrame | undefined {
  const element = document.elementsFromPoint(point.x, point.y)
    .find(item => !item.closest('.comment-capture-layer, .comment-marker-layer, .comment-floating-layer, .comment-selection-held'));
  const frame = annotationFrameAt(element ?? null);
  return frame?.frame() ? frame : undefined;
}
