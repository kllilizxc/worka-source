import type { CommentRect } from '../../../src/comment-contract';

type CaptureImage = {
  isEmpty(): boolean;
  getSize(): { width: number; height: number };
  resize(options: { width: number; height: number }): CaptureImage;
  toJPEG(quality: number): Uint8Array;
};

/** Capture only the already-authorized main Worka webContents, never a screen/window picker. */
export async function captureCommentPage(contents: {
  isDestroyed(): boolean;
  executeJavaScript(source: string): Promise<unknown>;
  capturePage(rect: CommentRect): Promise<CaptureImage>;
}, rect: CommentRect) {
  if (!rect || ![rect.x, rect.y, rect.width, rect.height].every(Number.isSafeInteger)
    || rect.x < 0 || rect.y < 0 || rect.width <= 0 || rect.height <= 0
    || rect.width > 16384 || rect.height > 16384) throw new Error('选区无效，请重新圈选');
  if (contents.isDestroyed() || !await contents.executeJavaScript("document.documentElement.dataset.workaCommentCapture === 'true'"))
    throw new Error('截图界面尚未就绪，请重新圈选');
  let image = await contents.capturePage(rect);
  const capturedAt = Date.now();
  let size = image.getSize();
  if (image.isEmpty() || size.width <= 0 || size.height <= 0) throw new Error('未取得画面，请重新圈选');
  const scale = Math.min(1, 4096 / size.width, 4096 / size.height, Math.sqrt(8 * 1024 * 1024 / (size.width * size.height)));
  if (scale < 1) image = image.resize({ width: Math.max(1, Math.floor(size.width * scale)), height: Math.max(1, Math.floor(size.height * scale)) });
  size = image.getSize();
  let jpeg = image.toJPEG(85);
  if (jpeg.byteLength > 4 * 1024 * 1024) jpeg = image.toJPEG(65);
  if (!jpeg.byteLength || jpeg.byteLength > 4 * 1024 * 1024) throw new Error('画面过大，请缩小选区后重新圈选');
  return { jpeg: new Uint8Array(jpeg), capturedAt, width: size.width, height: size.height };
}
