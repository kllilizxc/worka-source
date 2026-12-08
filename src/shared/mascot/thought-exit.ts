/** One reversible progress, sampled from the existing message scale spring. */
export const MASCOT_THOUGHT_PAINT = 'worka-mascot-thought-paint';
export const MASCOT_THOUGHT_EXIT_MS = 640;

const unit = (x: number) => Math.max(0, Math.min(1, x));
const smooth = (x: number) => { const t = unit(x); return t * t * (3 - 2 * t); };

export function mascotThoughtExit(scale: number) {
  const progress = 1 - unit(scale);
  return {
    // No hold: a single smooth rise and release follows both exit and reversal.
    face: progress === 0 || progress === 1 ? 0 : Math.sin(Math.PI * progress) ** 2,
    crossfade: smooth((progress - .20) / .33),
    morph: smooth((progress - .20) / .52),
    split: smooth((progress - .45) / .46),
    fade: 1 - smooth((progress - .72) / .28),
  };
}
