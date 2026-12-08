import type { CapturedSurface } from '../comment-contract';
import { annotationFrames } from './annotation-frame-registry';
export type ReferenceSource = { referenceId: string; surface: CapturedSurface };

/** Opens are owned by navigation; this only locates within the admitted, current surface. */
export async function revealReferenceSource(source: ReferenceSource, current: () => boolean): Promise<'found' | 'fallback' | 'missing' | 'cancelled'> {
  const { surface } = source;
  if (!surface.noteId || !surface.semantic && !surface.text?.exact) return 'missing';
  const deadline = Date.now() + 3500;
  while (current() && Date.now() < deadline) {
    const frame = annotationFrames().find(item => item.noteId === surface.noteId && item.mode === 'expanded'
      && !item.host.closest('[hidden], [inert]') && item.frame()?.isConnected && item.frame()?.style.visibility !== 'hidden');
    if (frame) {
      const generation = frame.generation();
      const semantic = surface.semantic ? { ...surface.semantic } : undefined;
      // Structural positions are not stable across view builds. Retain business identity/text.
      if (semantic && (!surface.viewVersion || surface.viewVersion !== frame.viewVersion() || surface.frameGeneration !== generation)) { delete semantic.structuralPath; delete semantic.listPath; delete semantic.itemKey; }
      const result = await frame.reveal({ commentId: source.referenceId, semantic, text: surface.text?.exact ? { exact: surface.text.exact } : undefined });
      if (!current() || frame.generation() !== generation || !frame.host.isConnected || frame.host.closest('[hidden], [inert]')) return 'cancelled';
      return result?.commentId === source.referenceId && result.found ? result.confidence === 'exact' ? 'found' : 'fallback' : 'missing';
    }
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  return current() ? 'missing' : 'cancelled';
}
