import type { CapturedSurface, CommentContextV1, CommentRect } from './comment-contract';

const CONTEXT_LIMIT = 64 * 1024;
const VISIBLE_TEXT_LIMIT = 16 * 1024;
const encoder = new TextEncoder();
const bytes = (value: string) => encoder.encode(value).byteLength;
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
const id = (value: unknown, name: string): string => {
  if (typeof value !== 'string' || !value || value.length > 200 || /[\u0000-\u001f]/.test(value)) throw new Error(`${name} 无效`);
  return value;
};
const rect = (value: unknown): value is CommentRect => object(value) && finite(value.x) && finite(value.y)
  && finite(value.width) && finite(value.height) && value.width >= 0 && value.height >= 0;
const capture = (value: unknown): value is CapturedSurface['capture'] => ['complete', 'partial', 'unavailable'].includes(String(value));
const optionalText = (value: unknown, max = 200) => value === undefined || typeof value === 'string' && value.length <= max;

export function validateCaptureContext(value: unknown, desktopId: string): Omit<CommentContextV1, 'image'> {
  if (!object(value) || value.schemaVersion !== 1 || value.desktopId !== desktopId || !finite(value.capturedAt)
    || !object(value.selection) || !['point', 'rect'].includes(String(value.selection.kind))
    || !rect(value.selection.screenRect) || value.selection.canvasRect !== undefined && !rect(value.selection.canvasRect)
    || !Array.isArray(value.surfaces) || value.surfaces.length > 64 || !Array.isArray(value.relatedSessionIds)
    || !Array.isArray(value.relatedRunIds) || !capture(value.capture) || !Array.isArray(value.missing)) throw new Error('批注上下文无效');
  if (value.selection.camera !== undefined && (!object(value.selection.camera) || !finite(value.selection.camera.x)
    || !finite(value.selection.camera.y) || !finite(value.selection.camera.scale) || value.selection.camera.scale <= 0)) throw new Error('批注相机坐标无效');
  if (value.image !== undefined) throw new Error('旧批注图片不能用于新引用');
  if (value.record !== undefined) {
    const record = value.record;
    const address = (item: unknown) => object(item) && optionalText(item.noteId) && Boolean(item.noteId) && optionalText(item.recordId) && Boolean(item.recordId);
    if (!object(record) || !address(record.source) || record.owner !== undefined && !address(record.owner)
      || !Number.isSafeInteger(record.ownerCount) || Number(record.ownerCount) < 0 || Number(record.ownerCount) > 10000
      || record.path !== undefined && (!Array.isArray(record.path) || record.path.length > 64 || !record.path.every(step => object(step) && address(step.from) && address(step.to) && optionalText(step.via)))) throw new Error('批注记录资料无效');
  }
  if (value.preview !== undefined && (!object(value.preview) || !optionalText(value.preview.candidateKey) || !value.preview.candidateKey
    || !optionalText(value.preview.route, 2048) || !optionalText(value.preview.candidateRoute, 2048) || value.preview.elementAccess !== 'cross-origin'
    || !Array.isArray(value.preview.commits) || value.preview.commits.length > 32 || !value.preview.commits.every(item => typeof item === 'string' && /^[a-f0-9]{40}$/i.test(item)))) throw new Error('批注预览资料无效');

  let textBytes = 0;
  for (const surface of value.surfaces) {
    if (!object(surface) || !['note', 'canvas', 'host'].includes(String(surface.kind)) || !capture(surface.capture)
      || !object(surface.viewport) || !finite(surface.viewport.width) || !finite(surface.viewport.height)
      || surface.viewport.width < 0 || surface.viewport.height < 0 || surface.viewport.width > 20000 || surface.viewport.height > 20000)
      throw new Error('批注表面无效');
    id(surface.surfaceId, 'surfaceId');
    if (surface.noteId !== undefined) id(surface.noteId, 'noteId');
    if (!['hostSurface', 'frameGeneration', 'objectRevision', 'stateRef', 'stateRevision', 'viewVersion'].every(field => optionalText(surface[field]))
      || surface.mode !== undefined && !['compact', 'expanded'].includes(String(surface.mode))
      || surface.scroll !== undefined && (!object(surface.scroll) || !finite(surface.scroll.x) || !finite(surface.scroll.y))
      || surface.semantic !== undefined && (!object(surface.semantic)
        || !['anchorId', 'itemId', 'role', 'elementId', 'structuralPath', 'pageHint', 'itemKey', 'listPath', 'dataAttr', 'dataValue', 'frameRoute'].every(field => optionalText((surface.semantic as Record<string, unknown>)[field])))
      || surface.missing !== undefined && (!Array.isArray(surface.missing) || surface.missing.length > 32
        || !surface.missing.every(item => typeof item === 'string' && item.length <= 200))) throw new Error('批注表面资料无效');
    if (surface.localRect !== undefined && !rect(surface.localRect) || surface.normalizedRect !== undefined && !rect(surface.normalizedRect)
      || surface.visibleRects !== undefined && (!Array.isArray(surface.visibleRects) || surface.visibleRects.length > 32 || !surface.visibleRects.every(rect))) throw new Error('批注表面坐标无效');
    if (surface.text !== undefined) {
      if (!object(surface.text) || typeof surface.text.exact !== 'string' || !['selection', 'region-intersection'].includes(String(surface.text.method))
        || typeof surface.text.truncated !== 'boolean' || !optionalText(surface.text.prefix, 16_384)
        || !optionalText(surface.text.suffix, 16_384)) throw new Error('批注引用文本无效');
      textBytes += bytes(surface.text.exact) + bytes(typeof surface.text.prefix === 'string' ? surface.text.prefix : '')
        + bytes(typeof surface.text.suffix === 'string' ? surface.text.suffix : '');
    }
  }
  if (textBytes > VISIBLE_TEXT_LIMIT || bytes(JSON.stringify(value)) > CONTEXT_LIMIT
    || value.relatedSessionIds.length > 32 || value.relatedRunIds.length > 32
    || value.missing.length > 32 || !value.relatedSessionIds.every(item => typeof item === 'string' && item.length <= 200)
    || !value.relatedRunIds.every(item => typeof item === 'string' && item.length <= 200)
    || !value.missing.every(item => typeof item === 'string' && item.length <= 200)) throw new Error('批注上下文过大或无效');
  return value as unknown as Omit<CommentContextV1, 'image'>;
}
