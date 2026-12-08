import type { CommentContextV1, CommentRect } from './comment-contract';

/** Bounds apply to stored screenshots, uploads, and decoded pixels. */
export const COMMENT_IMAGE_MAX_BYTES = 4 * 1024 * 1024;
export const COMMENT_IMAGE_MAX_DIMENSION = 4096;
export const COMMENT_IMAGE_MAX_PIXELS = 8 * 1024 * 1024;
export const COMMENT_IMAGE_PREFIX = 'comment-image:';

export interface CommentImageMetadata {
  imageId: string;
  desktopId: string;
  commentId: string;
  messageId: string;
  selectedAt: number;
  capturedAt: number;
  source: 'native' | 'browser-element' | 'browser-dom' | 'user-upload';
  selection: CommentContextV1['selection'];
  /** The visible intersection in layout-viewport CSS pixels, before raster rounding. */
  clip: CommentRect;
  viewport: CommentRect & { devicePixelRatio: number };
  width: number;
  height: number;
}

export interface CommentImageRef {
  assetRef: string;
  mimeType: 'image/png' | 'image/jpeg';
  capturedAt: number;
  selectedAt: number;
  width: number;
  height: number;
  clip: CommentRect;
  sourceMessageId: string;
}

export const commentImageRef = (meta: CommentImageMetadata): CommentImageRef => ({
  assetRef: COMMENT_IMAGE_PREFIX + meta.imageId, mimeType: meta.source === 'native' ? 'image/jpeg' : 'image/png',
  capturedAt: meta.capturedAt, selectedAt: meta.selectedAt, width: meta.width,
  height: meta.height, clip: meta.clip, sourceMessageId: meta.messageId,
});

export function screenshotCrop(rect: CommentRect, viewport: CommentRect, pixels: { width: number; height: number }) {
  const x = Math.max(rect.x, viewport.x), y = Math.max(rect.y, viewport.y);
  const right = Math.min(rect.x + rect.width, viewport.x + viewport.width);
  const bottom = Math.min(rect.y + rect.height, viewport.y + viewport.height);
  if (![x, y, right, bottom, pixels.width, pixels.height].every(Number.isFinite)
    || right <= x || bottom <= y || viewport.width <= 0 || viewport.height <= 0) throw new Error('选区不在可见画面内，请重新圈选');
  const sx = pixels.width / viewport.width, sy = pixels.height / viewport.height;
  // Capture must cover the whole viewport; do not stretch a cropped or differently shaped source.
  if (Math.abs(sx / sy - 1) > 0.015) throw new Error('捕获画面尺寸已变化，请重新圈选');
  const left = Math.max(0, Math.floor((x - viewport.x) * sx));
  const top = Math.max(0, Math.floor((y - viewport.y) * sy));
  const width = Math.min(pixels.width, Math.ceil((right - viewport.x) * sx)) - left;
  const height = Math.min(pixels.height, Math.ceil((bottom - viewport.y) * sy)) - top;
  const scale = Math.min(1, COMMENT_IMAGE_MAX_DIMENSION / width, COMMENT_IMAGE_MAX_DIMENSION / height,
    Math.sqrt(COMMENT_IMAGE_MAX_PIXELS / (width * height)));
  return { clip: { x, y, width: right - x, height: bottom - y },
    left, top, width, height, outputWidth: Math.max(1, Math.floor(width * scale)), outputHeight: Math.max(1, Math.floor(height * scale)) };
}
