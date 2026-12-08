import type { WorkbenchClient, NoteSummary } from '../../api';
import type { CanvasDesktopHost } from './host';

/** One request belongs to one candidate source, not to the desktop's changing
 * note list. Static checked pixels never mount or send events to a runtime. */
export function createCandidatePictures(host: CanvasDesktopHost, client: WorkbenchClient) {
  const sources = new Map<string, { source: string; cancel: () => void }>();
  return {
    update(notes: readonly NoteSummary[]) {
      const wanted = new Map(notes.flatMap(note => !note.codeVersion && note.candidatePreview ? [[note.id, note.candidatePreview] as const] : []));
      for (const [id, entry] of sources) if (wanted.get(id) !== entry.source) { entry.cancel(); sources.delete(id); }
      for (const [id, source] of wanted) {
        if (sources.has(id)) continue;
        const entry = { source, cancel: () => {} };
        sources.set(id, entry);
        entry.cancel = loadCandidatePicture(host, client, id, source, () => {
          if (sources.get(id) === entry) sources.delete(id);
        });
      }
    },
    dispose() { for (const entry of sources.values()) entry.cancel(); sources.clear(); },
  };
}

function loadCandidatePicture(host: CanvasDesktopHost, client: WorkbenchClient, noteId: string, source: string, failed: () => void) {
  const controller = new AbortController();
  void client.transport.fetch(source.replace(/^\/workbench\//, ''), { signal: controller.signal }).then(async response => {
    if (!response.ok) { failed(); return; }
    if (controller.signal.aborted || host.disposed) return;
    const source = await createImageBitmap(await response.blob());
    let bitmap = source;
    try {
      if (controller.signal.aborted || host.disposed) { bitmap.close(); return; }
      // Blur the inert candidate once, not on every animation frame.
      const canvas = new OffscreenCanvas(source.width, source.height);
      const context = canvas.getContext('2d');
      if (context) {
        context.filter = 'blur(4px)';
        context.drawImage(source, 0, 0);
        bitmap = canvas.transferToImageBitmap();
        source.close();
      }
      if (controller.signal.aborted || host.disposed) { bitmap.close(); return; }
      host.post({ kind: 'card-picture', noteId, bitmap, width: bitmap.width, height: bitmap.height, usageContent: false }, [bitmap]);
    } catch { bitmap.close(); failed(); /* The state label remains visible without a picture. */ }
  }).catch(failed);
  return () => controller.abort();
}
