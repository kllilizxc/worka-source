import type { AnnotationProbeResult, AnnotationResolveResult, AnnotationRevealReply } from './annotation-frame-registry';
import { IFRAME_BRIDGE_VERSION } from '@dsh-workbench/runtime/internal';

const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const finite = (value: unknown) => typeof value === 'number' && Number.isFinite(value);
const point = (value: unknown) => record(value) && finite(value.x) && finite(value.y);
const rect = (value: unknown) => record(value) && finite(value.x) && finite(value.y) && finite(value.width) && finite(value.height)
  && Math.abs(value.x as number) <= 20_000 && Math.abs(value.y as number) <= 20_000
  && (value.width as number) >= 0 && (value.height as number) >= 0 && (value.width as number) <= 20_000 && (value.height as number) <= 20_000;
export function annotationEnvelope(event: Pick<MessageEvent, 'source' | 'origin' | 'data'>,
  frame: Pick<HTMLIFrameElement, 'src' | 'contentWindow'> | null, token: string | undefined): Record<string, unknown> | undefined {
  if (!frame || !token || event.source !== frame.contentWindow || !record(event.data)) return undefined;
  const origin = new URL(frame.src).origin;
  // HTTP CSP may give this exact frame an opaque origin. Its WindowProxy and
  // per-frame token still bind the message to the current browsing context.
  if (event.origin !== origin && event.origin !== 'null') return undefined;
  const message = event.data;
  if (message.bridge !== 'dsh-workbench-iframe' || message.version !== IFRAME_BRIDGE_VERSION || message.token !== token || message.kind !== 'annotation') return undefined;
  try { if (new TextEncoder().encode(JSON.stringify(message)).length > 65_536) return undefined; }
  catch { return undefined; }
  return message;
}
export function validAnnotationReply(message: Record<string, unknown>, pending: { generation: string; deadline: number; action: 'probe' | 'resolve' | 'reveal' } | undefined,
  generation: string, now = Date.now()): boolean {
  if (typeof message.requestId !== 'string' || !pending || pending.generation !== message.frameGeneration
    || pending.generation !== generation || pending.deadline < now || message.action !== `${pending.action}-result`) return false;
  return pending.action === 'probe' ? validAnnotationProbe(message) : pending.action === 'resolve' ? validAnnotationResolve(message) : validAnnotationReveal(message);
}
const SEMANTIC_FIELDS = ['anchorId', 'itemId', 'role', 'elementId', 'structuralPath', 'pageHint', 'itemKey', 'listPath', 'dataAttr', 'dataValue', 'frameRoute'];
const semantic = (value: unknown): boolean => record(value) && !SEMANTIC_FIELDS.some(name =>
  name in value && (typeof (value as Record<string, unknown>)[name] !== 'string'
    || String((value as Record<string, unknown>)[name]).length > 200));
export function validAnnotationProbe(value: unknown): value is AnnotationProbeResult {
  if (!record(value) || !record(value.viewport) || !finite(value.viewport.width) || !finite(value.viewport.height)
    || (value.viewport.width as number) < 0 || (value.viewport.height as number) < 0
    || (value.viewport.width as number) > 20_000 || (value.viewport.height as number) > 20_000 || !point(value.scroll)
    || !['complete', 'partial', 'unavailable'].includes(String(value.capture)) || !Array.isArray(value.missing)
    || value.missing.length > 32 || !value.missing.every(item => typeof item === 'string' && item.length <= 200)) return false;
  if (value.text !== undefined && (!record(value.text) || typeof value.text.exact !== 'string' || value.text.exact.length > 16_384
    || !['selection', 'region-intersection'].includes(String(value.text.method)) || typeof value.text.truncated !== 'boolean')) return false;
  if (value.semantic !== undefined && !semantic(value.semantic)) return false;
  if (value.block !== undefined && (!record(value.block) || !rect(value.block.rect)
    || (value.block.semantic !== undefined && !semantic(value.block.semantic)))) return false;
  return true;
}
export function validAnnotationResolve(value: unknown): value is AnnotationResolveResult {
  return record(value) && Array.isArray(value.results) && value.results.length <= 50 && value.results.every(item =>
    record(item) && typeof item.commentId === 'string' && item.commentId.length <= 200
    && ['exact', 'fallback', 'missing'].includes(String(item.confidence)) && Array.isArray(item.rects)
    && item.rects.length <= 8 && item.rects.every(rect));
}
export function validAnnotationReveal(value: unknown): value is AnnotationRevealReply {
  const result = record(value) ? value.result : undefined;
  return record(result) && typeof result.commentId === 'string' && result.commentId.length <= 200
    && typeof result.found === 'boolean' && typeof result.pageChanged === 'boolean'
    && ['exact', 'fallback', 'missing'].includes(String(result.confidence))
    && Array.isArray(result.rects) && result.rects.length <= 8 && result.rects.every(rect);
}

/** Called only after annotationEnvelope validates the frame identity. */
export function annotationGesture(message: Record<string, unknown>, frame: HTMLIFrameElement, now = Date.now()) {
  if (message.action !== 'gesture' || !['start', 'move', 'end', 'cancel'].includes(String(message.phase)) || !point(message.point)) return;
  const local = message.point as { x: number; y: number };
  if (Math.abs(local.x) > 20_000 || Math.abs(local.y) > 20_000) return;
  if (message.capturedAt !== undefined && (!finite(message.capturedAt) || (message.capturedAt as number) < 0 || (message.capturedAt as number) > now + 20)) return;
  const rect = frame.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return;
  return { phase: message.phase as 'start' | 'move' | 'end' | 'cancel', source: frame, capturedAt: message.capturedAt as number | undefined,
    point: { x: rect.left + local.x * rect.width / Math.max(1, frame.clientWidth),
      y: rect.top + local.y * rect.height / Math.max(1, frame.clientHeight) } };
}
