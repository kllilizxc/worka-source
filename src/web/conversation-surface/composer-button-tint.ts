import { cubicBezierAt } from '../surface-motion';
export type ComposerButtonColours = { accent: string; foreground: string };
export type ComposerWave = { x: number; y: number; radius: number; from: number; duration: number; feather: number };

/** The composer's own easing, cubic-bezier(.2,.8,.25,1): the disc's scale over its time. */
export const WAVE_EASING = [.2, .8, .25, 1] as const;
const RULE = 'data-worka-host-accent';

/** The time fraction at which the wave's scale reaches `progress`. */
export function waveTime(progress: number, [x1, y1, x2, y2] = WAVE_EASING) {
  return cubicBezierAt(progress, [y1, x1, y2, x2]);
}

/** The send button wears the conversation colour too, but it is native: it sits in the frame above the host's glass and
 * would keep the old colour until the incoming chrome reaches the native page, after the session opens. The host lends
 * it the arriving colour with one rule in the native document (only the buttons restyle; nothing inherits it), and
 * crosses the button over while the wave's edge passes it. The chrome later carries the same values. */
export class ComposerButtonTint {
  private colours?: ComposerButtonColours;
  private animations: Animation[] = [];
  constructor(private readonly frame: () => HTMLIFrameElement | null) {}

  private page() {
    try {
      const page = this.frame()?.contentDocument;
      // Navigation/teardown can expose a document before its head exists.
      return page?.head ? page : undefined;
    } catch { return undefined; }
  }
  private buttons(page: Document) { return Array.from(page.querySelectorAll<HTMLElement>('[data-worka-embedded] [data-composer-primary]')); }
  private write(page: Document) {
    let rule = page.querySelector<HTMLStyleElement>(`style[${RULE}]`);
    const colours = this.colours;
    // Theme tokens, or a note's own colour: a value, never a way out of the declaration.
    const valid = colours && [colours.accent, colours.foreground].every(value => /^[^;{}<>\\\n]{1,128}$/.test(value));
    if (!valid) { rule?.remove(); return; }
    if (!rule) { rule = page.createElement('style'); rule.setAttribute(RULE, ''); page.head.append(rule); }
    const text = `[data-worka-embedded] [data-composer-primary]{--worka-accent:${colours.accent};--dsw-alias-button-info-fill:${colours.accent};--worka-foreground:${colours.foreground};--worka-composer-control-fill:color-mix(in srgb,${colours.accent} 9%,transparent)}`;
    if (rule.textContent !== text) rule.textContent = text;
  }
  private stop() { const animations = this.animations; this.animations = []; animations.forEach(animation => animation.cancel()); }
  set(colours?: ComposerButtonColours) { this.colours = colours; }
  /** Paint the current colours at once, as the glass does when nothing is moving. */
  commit() { this.stop(); const page = this.page(); if (page) this.write(page); }
  /** Cross each button over from its visible colours as the wave covers it, or over `duration` from now without a wave. */
  sweep(wave: ComposerWave | number) {
    const page = this.page(), frame = this.frame();
    if (!page || !frame) return;
    const buttons = this.buttons(page);
    const read = () => buttons.map(button => { const style = getComputedStyle(button); return { backgroundColor: style.backgroundColor, color: style.color }; });
    const from = read();
    this.stop(); this.write(page);
    const to = read();
    if (page.defaultView?.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const origin = frame.getBoundingClientRect();
    buttons.forEach((button, index) => {
      if (from[index]!.backgroundColor === to[index]!.backgroundColor && from[index]!.color === to[index]!.color) return;
      let duration = typeof wave === 'number' ? wave : wave.duration, start = 0, end = 1;
      if (typeof wave !== 'number') {
        const box = button.getBoundingClientRect();
        if (!box.width) return;
        const distance = Math.hypot(origin.left + box.left + box.width / 2 - wave.x, origin.top + box.top + box.height / 2 - wave.y);
        // The disc's soft rim leads its solid colour by half the feather.
        const at = (reach: number) => waveTime((reach / wave.radius - wave.from) / (1 - wave.from || 1));
        start = at(distance - box.width / 2 + wave.feather / 2); end = Math.max(start + .01, at(distance + box.width / 2 + wave.feather / 2));
        if (start >= 1) { start = .99; end = 1; }
      }
      if (!duration) return;
      const animation = button.animate([
        { ...from[index], offset: 0 }, { ...from[index], offset: start }, { ...to[index], offset: Math.min(1, end) }, { ...to[index], offset: 1 },
      ], { duration, easing: 'linear' });
      animation.finished.catch(() => {});
      this.animations.push(animation);
    });
  }
  clear() { this.stop(); this.colours = undefined; this.page()?.querySelector(`style[${RULE}]`)?.remove(); }
}
