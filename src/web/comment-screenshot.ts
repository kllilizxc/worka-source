import { ui } from './ui-copy';
import type { CommentContextV1, CommentRect } from '../comment-contract';
import { COMMENT_IMAGE_MAX_BYTES, COMMENT_IMAGE_MAX_DIMENSION, COMMENT_IMAGE_MAX_PIXELS, commentImageRef, screenshotCrop, type CommentImageMetadata } from '../comment-image-contract';

export interface FrozenCommentScreenshot { metadata: CommentImageMetadata; blob: Blob }
export function commentSelectionTime(timeStamp: number, now = Date.now(), monotonicNow = performance.now()) {
  if (!Number.isFinite(timeStamp) || timeStamp < 0) return now;
  return timeStamp > 1e12 ? Math.min(timeStamp, now) : now - Math.max(0, monotonicNow - timeStamp);
}
const visibleViewport = (): CommentRect & { devicePixelRatio: number } => ({
  x: visualViewport?.offsetLeft ?? 0, y: visualViewport?.offsetTop ?? 0,
  width: visualViewport?.width ?? innerWidth, height: visualViewport?.height ?? innerHeight,
  devicePixelRatio,
});
/** Native compositor capture, with no screen sharing stream or DOM clone. */
export class CommentScreenshotCapture {
  private generation = 0;
  private active = 0;
  get supported() { return Boolean(window.workaDesktop); }
  stop() { this.generation++; }

  async freeze(context: CommentContextV1, commentId: string, messageId: string, _painted?: Promise<void>): Promise<FrozenCommentScreenshot> {
    const generation = this.generation;
    const viewport = visibleViewport();
    const selection = context.selection.screenRect;
    const rect = context.selection.kind === 'point'
      ? { x: selection.x - 120, y: selection.y - 80, width: 240, height: 160 } : selection;
    const clip = screenshotCrop(rect, viewport, { width: viewport.width, height: viewport.height }).clip;
    const x = Math.floor(clip.x), y = Math.floor(clip.y);
    const bounds = { x, y, width: Math.ceil(clip.x + clip.width) - x, height: Math.ceil(clip.y + clip.height) - y };
    if (!window.workaDesktop) throw new Error(ui("截图失败，请重新圈选"));
    this.active++;
    document.documentElement.dataset.workaCommentCapture = 'true';
    try {
      await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
      const result = await window.workaDesktop.call('comment.capture', { rect: bounds });
      if (generation !== this.generation) throw new Error(ui("截图失败，请重新圈选"));
      const blob = new Blob([new Uint8Array(result.jpeg)], { type: 'image/jpeg' });
      return { blob, metadata: { imageId: crypto.randomUUID(), desktopId: context.desktopId, commentId, messageId,
        selectedAt: context.capturedAt, capturedAt: result.capturedAt, selection: structuredClone(context.selection), clip,
        viewport, width: result.width, height: result.height, source: 'native' } };
    } finally { if (--this.active === 0) delete document.documentElement.dataset.workaCommentCapture; }
  }
}

export function contextWithScreenshot(context: CommentContextV1, screenshot: FrozenCommentScreenshot): CommentContextV1 {
  return { ...context, image: commentImageRef(screenshot.metadata), missing: context.missing.filter(item => item !== 'image'),
    surfaces: context.surfaces.map(surface => ({ ...surface, missing: surface.missing?.filter(item => item !== 'image') })) };
}

/** User-picked photos are whole-image, honestly unbound to the selection moment. */
export async function prepareCommentImageUpload(file: File, context: CommentContextV1, commentId: string, messageId: string): Promise<FrozenCommentScreenshot> {
  let bitmap: ImageBitmap | undefined;
  let source: CanvasImageSource;
  let rawWidth: number, rawHeight: number;
  try {
    bitmap = await createImageBitmap(file);
    source = bitmap; rawWidth = bitmap.width; rawHeight = bitmap.height;
  } catch {
    bitmap = undefined;
    const url = URL.createObjectURL(file);
    try {
      const image = await new Promise<HTMLImageElement>((resolve, reject) => {
        const element = new Image();
        element.onload = () => resolve(element);
        element.onerror = () => reject(new Error(ui("图片解码失败，请换一张图片")));
        element.src = url;
      });
      source = image; rawWidth = image.naturalWidth; rawHeight = image.naturalHeight;
    } finally { URL.revokeObjectURL(url); }
  }
  try {
    if (!rawWidth || !rawHeight) throw new Error(ui("图片解码失败，请换一张图片"));
    let width = rawWidth, height = rawHeight, blob: Blob | undefined;
    for (let attempt = 0; attempt < 6; attempt++) {
      const scale = Math.min(1, COMMENT_IMAGE_MAX_DIMENSION / width, COMMENT_IMAGE_MAX_DIMENSION / height, Math.sqrt(COMMENT_IMAGE_MAX_PIXELS / (width * height)));
      width = Math.max(1, Math.floor(width * scale)); height = Math.max(1, Math.floor(height * scale));
      const canvas = document.createElement('canvas'); canvas.width = width; canvas.height = height;
      const drawing = canvas.getContext('2d', { alpha: false });
      if (!drawing) throw new Error(ui("图片处理不可用，请刷新后重试"));
      drawing.drawImage(source, 0, 0, width, height);
      blob = await new Promise<Blob>((resolve, reject) => canvas.toBlob(value => value ? resolve(value) : reject(new Error(ui("图片编码失败，请换一张图片"))), 'image/png'));
      if (blob.size <= COMMENT_IMAGE_MAX_BYTES) break;
      width = Math.max(1, Math.floor(width * 0.7)); height = Math.max(1, Math.floor(height * 0.7));
      if (attempt === 5) throw new Error(ui("图片超过 4 MB，请压缩后再附加"));
    }
    const metadata: CommentImageMetadata = { imageId: crypto.randomUUID(), desktopId: context.desktopId, commentId, messageId,
      selectedAt: context.capturedAt, capturedAt: Date.now(), source: 'user-upload', selection: structuredClone(context.selection),
      clip: { x: 0, y: 0, width, height }, viewport: { x: 0, y: 0, width, height, devicePixelRatio: 1 }, width, height };
    return { metadata, blob: blob! };
  } finally { bitmap?.close(); }
}
