import { COMMENT_IMAGE_MAX_BYTES, COMMENT_IMAGE_MAX_DIMENSION, COMMENT_IMAGE_MAX_PIXELS } from './comment-image-contract';

/** Reserved framework asset, served beside every activated note HTML. */
export const NOTE_SNAPSHOT_ASSET = '__worka_snapshot.js';
export const DOM_SNAPSHOT_DEADLINE_MS = 10_000;
export const ANNOTATION_UI = '.comment-capture-layer, .comment-marker-layer, .comment-floating-layer, .comment-selection-held, .comment-capture-hint';
export const DOM_SNAPSHOT_ERRORS = {
  embedded: '选区内嵌入内容无法生成快照，请缩小范围或附加图片',
  resources: '部分图片或图表无法生成快照，请缩小范围或附加图片',
  changed: '画面已变化或捕获过慢，请重新圈选',
  viewport: '视口刚刚变化，请重新圈选',
  size: '截图超过 4 MB，请圈选小一点的范围',
  read: '截图读取失败，请重试',
  busy: '上一张截图尚未完成，请重新圈选',
  unavailable: '便笺快照不可用，请刷新后重新圈选',
  frameChanged: '便笺画面已变化，请重新圈选',
  failed: '截图失败，请重新圈选',
} as const;

export type DomSnapshotReply = {
  png: Blob;
  width: number;
  height: number;
  capturedAt: number;
} | { error: string };

export function validDomSnapshotReply(value: unknown, now = Date.now()): value is DomSnapshotReply {
  if (!value || typeof value !== 'object') return false;
  const reply = value as Record<string, unknown>;
  if (typeof reply.error === 'string') return reply.error.length > 0 && reply.error.length <= 200;
  return reply.png instanceof Blob && reply.png.type === 'image/png' && reply.png.size > 0 && reply.png.size <= COMMENT_IMAGE_MAX_BYTES
    && Number.isInteger(reply.width) && Number.isInteger(reply.height) && (reply.width as number) > 0 && (reply.height as number) > 0
    && (reply.width as number) <= COMMENT_IMAGE_MAX_DIMENSION && (reply.height as number) <= COMMENT_IMAGE_MAX_DIMENSION
    && (reply.width as number) * (reply.height as number) <= COMMENT_IMAGE_MAX_PIXELS
    && typeof reply.capturedAt === 'number' && Number.isFinite(reply.capturedAt) && reply.capturedAt >= 0 && reply.capturedAt <= now + 20;
}
