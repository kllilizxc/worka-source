import { cssDuration } from '../surface-motion';
import { WAVE_EASING, type ComposerButtonTint } from './composer-button-tint';

const setStyle = (element: HTMLElement, property: string, value: string) => {
  if (element.style.getPropertyValue(property) !== value) element.style.setProperty(property, value);
};
const clearStyle = (element: HTMLElement, property: string) => {
  if (element.style.getPropertyValue(property)) element.style.removeProperty(property);
};
type Face = { tint: HTMLElement; wave: HTMLElement; disc: HTMLElement; colourLayer?: HTMLElement };

/** Two bounded colour layers in each of the composer's two faces. A fixed rounded viewport clips a prepainted disc;
 * only transforms and opacity change in flight, including interrupted palettes. Both faces paint the same wave in
 * page coordinates, each on its own side of the centre. The native send button, when given, changes colour on it. */
export class ComposerTintMotion {
  constructor(readonly button?: ComposerButtonTint) {}
  /** A canvas renderer paints the wave itself, while the native DOM stays live. */
  present?: (icon: HTMLElement, tint: HTMLElement, duration: number, from: { color: string; opacity: number }, onComplete: () => void) => (() => void) | undefined;
  private cancelPresentation?: () => void;
  private presentedColour?: string;
  private faces: Face[] = [];
  private plates: HTMLElement[] = [];
  private animations?: Animation[];
  private colour?: Animation[];
  private accent?: string;
  private painted = false;
  private held = false;

  private get tint() { return this.faces[0]?.tint; }
  private connect(panel: HTMLElement) {
    this.plates = Array.from(panel.querySelectorAll<HTMLElement>('.native-conversation-composer-plate'));
    const faces: Face[] = [];
    for (const face of panel.querySelectorAll<HTMLElement>('.native-conversation-composer-face')) {
      const tint = face.querySelector<HTMLElement>('.native-conversation-composer-tint:not([data-tint-wave])');
      const wave = face.querySelector<HTMLElement>('[data-tint-wave]');
      if (!tint || !wave) continue;
      let disc = wave.querySelector<HTMLElement>('.native-conversation-tint-disc');
      if (!disc) { disc = panel.ownerDocument.createElement('div'); disc.className = 'native-conversation-tint-disc'; wave.append(disc); }
      const existing = this.faces.find(face => face.disc === disc);
      faces.push({ tint, wave, disc, colourLayer: existing?.colourLayer });
    }
    this.faces = faces;
  }
  sync(panel: HTMLElement, accent: string) {
    this.connect(panel); const previous = this.accent; this.accent = accent;
    if (this.held) return;
    if (this.animations && this.faces.length) {
      if (previous !== accent) {
        const from = this.freezeColour();
        for (const { disc } of this.faces) { disc.style.setProperty('--native-tint-accent', accent); disc.style.removeProperty('background-color'); }
        this.paintShadow(accent);
        const lead = this.animations[0]!, remaining = Number(lead.effect?.getComputedTiming().endTime ?? 280) - Number(lead.currentTime ?? 0);
        this.fadeColour(from, Math.max(0, Math.min(180, remaining)));
        this.button?.sweep(Math.max(0, Math.min(180, remaining)));
      }
      return;
    }
    this.commit();
    // A sync may be caused by an unrelated target update. Keep the running
    // wave unless its resolved colour actually changed (including theme tokens).
    if (this.cancelPresentation && (!this.tint || this.targetColour(this.tint) !== this.presentedColour)) this.endPresentation();
  }
  hold(panel: HTMLElement) {
    this.endPresentation();
    this.connect(panel);
    if (this.animations) {
      // Preserve the spatial colour mixture, including a partially grown disc.
      this.freezeColour();
      const poses = this.faces.flatMap(({ tint, wave, disc }) => [tint, wave, disc]).map(layer => {
        const style = getComputedStyle(layer);
        return { layer, opacity: style.opacity, transform: style.transform, backgroundColor: style.backgroundColor };
      });
      for (const { layer, ...pose } of poses) Object.assign(layer.style, pose);
      this.stop();
    }
    this.held = true;
    if (!this.painted && this.faces.length) {
      for (const { tint } of this.faces) tint.style.opacity = '0';
      this.paintShadow('transparent');
    }
  }
  land(icon: HTMLElement) {
    const faces = this.faces, first = faces[0];
    if (!first) { this.cancel(); return; }
    const { tint, wave, disc } = first;
    if (wave.ownerDocument.defaultView?.matchMedia('(prefers-reduced-motion: reduce)').matches) { this.cancel(); return; }
    if (this.present) {
      const duration = cssDuration(getComputedStyle(wave), '--ui-duration-composer-tint', 280);
      const old = getComputedStyle(tint), from = { color: old.backgroundColor, opacity: Number(old.opacity) };
      this.endPresentation(); this.stop(); this.held = false; this.commit();
      const targetColour = getComputedStyle(tint).backgroundColor;
      let presentation: (() => void) | undefined;
      presentation = this.present(icon, tint, duration, from, () => {
        if (this.cancelPresentation === presentation) { this.cancelPresentation = undefined; this.presentedColour = undefined; }
      });
      this.cancelPresentation = presentation;
      this.presentedColour = this.cancelPresentation ? targetColour : undefined;
      return;
    }
    if (typeof wave.animate !== 'function') { this.cancel(); return; }
    // The wave spreads over the whole material, as one disc in page coordinates; each face shows its side of it.
    const area = (wave.closest('.native-conversation-composer-material') ?? wave).getBoundingClientRect(), mark = icon.getBoundingClientRect();
    if (!area.width || !area.height || !mark.width) { this.cancel(); return; }
    // Snapshot computed values before changing either colour plane. Alternating
    // reads with disc sizing/colour writes forces several style flushes per land.
    const waveStyle = getComputedStyle(wave);
    const waveOpacity = Number(waveStyle.opacity);
    const duration = cssDuration(waveStyle, '--ui-duration-composer-tint', 280);
    const resumed = waveOpacity > 0;
    const fromTransform = resumed ? getComputedStyle(disc).transform : 'scale(0)';
    const tintAlpha = getComputedStyle(tint).opacity;
    // The disc reaches past the farthest corner by its feathered rim, so it ends fully covering the box.
    const feather = parseFloat(getComputedStyle(disc).getPropertyValue('--native-tint-feather')) || 0;
    const fromColour = this.freezeColour();
    let centre: { x: number; y: number; radius: number } | undefined;
    if (!resumed) {
      const x = Math.max(0, Math.min(area.width, mark.left + mark.width / 2 - area.left));
      const y = Math.max(0, Math.min(area.height, mark.top + mark.height / 2 - area.top));
      centre = { x: area.left + x, y: area.top + y, radius: Math.hypot(Math.max(x, area.width - x), Math.max(y, area.height - y)) + 2 + feather };
    }
    const timing = { duration, easing: `cubic-bezier(${WAVE_EASING.join(',')})`, fill: 'both' as const };
    const waveAlpha = resumed ? waveOpacity : .5;
    const animations: Animation[] = [];
    for (const face of faces) {
      if (centre) {
        const box = face.wave.getBoundingClientRect(), { x, y, radius } = centre;
        Object.assign(face.disc.style, { width: `${2 * radius}px`, height: `${2 * radius}px`, left: `${x - box.left - radius}px`, top: `${y - box.top - radius}px` });
      }
      face.disc.style.setProperty('--native-tint-accent', this.accent ?? 'var(--note-accent, var(--primary))'); face.disc.style.removeProperty('background-color');
      animations.push(face.disc.animate([{ transform: fromTransform }, { transform: 'scale(1)' }], timing));
      // A constant opacity effect cannot run on Blink's compositor and needlessly
      // keeps animation/style updates alive while an interrupted ripple resumes.
      if (waveAlpha < 1) {
        const opacity = face.wave.animate([{ opacity: waveAlpha }, { opacity: 1 }], timing);
        opacity.finished.catch(() => {}); animations.push(opacity);
      } else face.wave.style.opacity = '1';
      if (this.painted && Number(tintAlpha) > 0) {
        const fade = face.tint.animate([{ opacity: tintAlpha }, { opacity: 0 }], timing);
        fade.finished.catch(() => {}); animations.push(fade);
      }
    }
    this.paintShadow(this.accent);
    const animation = animations[0]!;
    this.animations = animations; this.held = false; this.painted = true;
    if (resumed) this.fadeColour(fromColour, timing.duration);
    if (this.button) {
      // The disc's geometry as laid out (a resumed ripple keeps its own) and the scale it grows from.
      const radius = (parseFloat(disc.style.width) || 0) / 2, box = wave.getBoundingClientRect();
      const from = resumed ? new DOMMatrixReadOnly(fromTransform === 'none' ? undefined : fromTransform).a : 0;
      if (radius) this.button.sweep({ x: box.left + (parseFloat(disc.style.left) || 0) + radius, y: box.top + (parseFloat(disc.style.top) || 0) + radius,
        radius, from, duration: timing.duration, feather });
      else this.button.commit();
    }
    const finish = () => { if (this.animations === animations) this.cancel(); };
    animation.finished.then(finish, finish);
  }
  /** Resolve an interrupted colour blend once, before replacing its two planes.
   * Both colours are opaque inside the disc's shared tint opacity, so their
   * source-over blend is exactly the same sRGB mix at every interruption. */
  private freezeColour() {
    const first = this.faces[0];
    if (!first) return 'transparent';
    let colour = getComputedStyle(first.disc).backgroundColor;
    if (first.colourLayer) {
      const old = getComputedStyle(first.colourLayer);
      const opacity = Math.max(0, Math.min(1, Number(old.opacity)));
      colour = `color-mix(in srgb, ${old.backgroundColor} ${opacity * 100}%, ${colour})`;
      for (const { disc } of this.faces) disc.style.backgroundColor = colour;
      colour = getComputedStyle(first.disc).backgroundColor;
    }
    this.stopColour();
    return colour;
  }
  private fadeColour(from: string, duration: number) {
    const first = this.faces[0];
    if (!first || !duration || from === getComputedStyle(first.disc).backgroundColor) return;
    const animations = this.colour = this.faces.map(face => {
      const layer = face.disc.ownerDocument.createElement('div');
      layer.className = 'native-conversation-tint-colour'; layer.style.backgroundColor = from;
      face.disc.append(layer); face.colourLayer = layer;
      return layer.animate([{ opacity: 1 }, { opacity: 0 }], { duration, easing: 'ease-out', fill: 'both' });
    });
    void animations[0]!.finished.then(() => { if (this.colour === animations) this.stopColour(); }, () => {});
  }
  private stopColour() {
    const colour = this.colour; this.colour = undefined; colour?.forEach(animation => animation.cancel());
    for (const face of this.faces) { face.colourLayer?.remove(); face.colourLayer = undefined; }
  }
  private stop() {
    const animations = this.animations; this.animations = undefined;
    animations?.forEach(animation => animation.cancel()); this.stopColour();
  }
  private paintShadow(accent?: string) {
    for (const plate of this.plates) {
      if (accent) setStyle(plate, '--native-tint-accent', accent);
      else clearStyle(plate, '--native-tint-accent');
    }
  }
  private commit() {
    for (const { tint, wave, disc } of this.faces) {
      if (this.accent) setStyle(tint, '--native-tint-accent', this.accent);
      if (!this.cancelPresentation) clearStyle(tint, 'background-color');
      clearStyle(tint, 'transform');
      // The presenter temporarily owns this fill; same-colour syncs must not
      // reintroduce it into the live chat picture partway through the wash.
      if (!this.cancelPresentation) setStyle(tint, 'opacity', this.accent ? '1' : '0');
      clearStyle(wave, 'background-color'); clearStyle(wave, 'transform'); setStyle(wave, 'opacity', '0');
      clearStyle(disc, 'background-color'); clearStyle(disc, 'transform');
    }
    this.paintShadow(this.accent);
    this.painted = Boolean(this.accent);
    this.button?.commit();
  }
  /** Resolve the target in a non-painting probe outside the chat surface so
   * checking a theme change never mutates the presenter's live tint. */
  private targetColour(tint: HTMLElement) {
    const doc = tint.ownerDocument, style = getComputedStyle(tint);
    const probe = tint.cloneNode(false) as HTMLElement;
    probe.removeAttribute('id'); probe.style.removeProperty('background-color');
    for (const name of ['--native-tint-accent', '--note-accent', '--primary', '--ui-composer-tint-strength']) {
      const value = style.getPropertyValue(name);
      if (value) probe.style.setProperty(name, value);
    }
    Object.assign(probe.style, { position: 'fixed', width: '0', height: '0', visibility: 'hidden', pointerEvents: 'none' });
    doc.body.append(probe);
    try { return getComputedStyle(probe).backgroundColor; }
    finally { probe.remove(); }
  }
  private endPresentation() { this.cancelPresentation?.(); this.cancelPresentation = undefined; this.presentedColour = undefined; }
  cancel() { this.endPresentation(); this.stop(); this.held = false; this.commit(); }
  clear() { this.accent = undefined; this.cancel(); this.button?.clear(); }
}
