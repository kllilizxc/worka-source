import type { SceneNote, ToPresenter } from './protocol';

type Host = { post(message: ToPresenter, transfer?: Transferable[]): void };
const posted = new WeakMap<Host, Map<string, string>>();

/** Decode SVG in an image context. Worker ImageBitmap decoders need not accept SVG. */
export function syncNoteIcons(host: Host, notes: readonly Pick<SceneNote, 'id' | 'icon'>[]) {
  let active = true;
  const known = posted.get(host) ?? new Map<string, string>();
  posted.set(host, known);
  const sources = new Map(notes.flatMap(({ id, icon }) => icon?.type === 'svg' ? [[id, icon.src] as const] : []));
  for (const [id, src] of known) if (sources.get(id) !== src) known.delete(id);
  for (const [id, src] of sources) {
    if (known.get(id) === src) continue;
    const image = new Image();
    image.crossOrigin = 'anonymous';
    image.src = src;
    void image.decode().then(async () => {
      if (!active) return;
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = 64;
      const context = canvas.getContext('2d');
      if (!context) return;
      const scale = 64 / Math.max(1, image.naturalWidth, image.naturalHeight);
      const width = image.naturalWidth * scale, height = image.naturalHeight * scale;
      context.drawImage(image, (64 - width) / 2, (64 - height) / 2, width, height);
      const bitmap = await createImageBitmap(canvas);
      if (!active) { bitmap.close(); return; }
      try { host.post({ kind: 'note-icon', noteId: id, src, bitmap }, [bitmap]); }
      finally { bitmap.close(); }
      known.set(id, src);
    }).catch(() => { /* The worker already draws the standard missing-icon glyph. */ });
  }
  return () => { active = false; };
}
