import { DETAIL_PREVIEW_PIXELS } from '../../../detail-preview-contract';
import type { Rect } from './scene';

type View = { source: string; presentation: string };
type Preview = View & { url: string; image: HTMLImageElement; width: number; height: number; dpr: number; at: number };
const LIMIT = 12, MAX_AGE = 5 * 60_000;

/** A last-seen, non-interactive detail image. Capture and decode happen while
 * resting. A recycled iframe may consume it, but only its owner can publish. */
export class DetailPreviews {
  private readonly views = new Map<string, View>();
  private readonly entries = new Map<string, Preview>();

  bind(id: string, source: string, presentation: string) {
    const view = { source, presentation };
    this.views.set(id, view);
    return () => { if (this.views.get(id) === view) this.views.delete(id); };
  }

  async receive(id: string, message: Record<string, unknown>) {
    const view = this.views.get(id), { picture, width, height, dpr, presentation, capturedAt } = message;
    if (!view || view.presentation !== presentation || !(picture instanceof Blob) || picture.type !== 'image/png' || !picture.size
      || picture.size > 4 * 1024 * 1024 || typeof width !== 'number' || typeof height !== 'number'
      || !Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 || width > 4096 || height > 4096
      || typeof dpr !== 'number' || !Number.isFinite(dpr) || dpr <= 0 || dpr > 8
      || typeof capturedAt !== 'number' || !Number.isFinite(capturedAt)
      || capturedAt > Date.now() || Date.now() - capturedAt > MAX_AGE) return;
    // Read the PNG header before asking the browser to allocate its pixel buffer.
    const bytes = await picture.slice(0, 24).arrayBuffer().catch(() => undefined);
    if (!bytes) return;
    const header = new DataView(bytes);
    if (header.byteLength < 24 || header.getUint32(0) !== 0x89504e47 || header.getUint32(12) !== 0x49484452) return;
    const w = header.getUint32(16), h = header.getUint32(20);
    if (!w || !h || w * h > DETAIL_PREVIEW_PIXELS + 4096 || Math.abs(h - w * height / width) > 1 + height / width) return;
    const url = URL.createObjectURL(picture);
    const image = new Image();
    let saved = false;
    try {
      image.src = url;
      await image.decode();
      if (this.views.get(id) !== view || (this.entries.get(id)?.at ?? 0) > capturedAt
        || image.naturalWidth !== w || image.naturalHeight !== h) return;
      this.remove(id);
      this.entries.set(id, { ...view, url, image, width, height, dpr, at: capturedAt });
      saved = true;
      if (this.entries.size > LIMIT) {
        const oldest = this.entries.keys().next().value;
        if (oldest !== undefined) this.remove(oldest);
      }
    } catch { /* An incomplete decode leaves the previous good image available. */ }
    finally { if (!saved) URL.revokeObjectURL(url); }
  }

  forTarget(id: string, target: Pick<Rect, 'width' | 'height'>) {
    const preview = this.entries.get(id), active = this.views.get(id);
    if (!preview || !active) return;
    if (Date.now() - preview.at > MAX_AGE) { this.remove(id); return; }
    if (preview.source !== active.source || preview.presentation !== active.presentation
      || Math.abs(preview.width - target.width) > 1 || Math.abs(preview.height - target.height) > 1) return;
    this.entries.delete(id); this.entries.set(id, preview);
    return preview.url;
  }

  private remove(id: string) {
    const old = this.entries.get(id);
    if (old) { URL.revokeObjectURL(old.url); this.entries.delete(id); }
  }

  dispose() {
    this.views.clear();
    for (const id of this.entries.keys()) this.remove(id);
  }
}
