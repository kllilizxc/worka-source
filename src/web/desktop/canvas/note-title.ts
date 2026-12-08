import type { Draw } from './compositor';
import type { Rgba } from './protocol';
import type { Rect } from './scene';

type Picture = { texture: WebGLTexture };
const luminance = (color: Rgba) => .2126 * color[0] + .7152 * color[1] + .0722 * color[2];

/** A sampled card can choose either ink. Wait for both title captures before
 * showing it, so a late second capture cannot change ink during the flight. */
export function noteTitleDraw(identity: Picture | undefined, paperIdentity: Picture | undefined,
  fill: WebGLTexture | undefined, rect: Rect, clip: Rect, opacity: number, ink: Rgba, paper: Rgba): Draw | undefined {
  if (!identity || (fill && !paperIdentity)) return;
  return { kind: fill ? 14 : 0, texture: identity.texture, mask: paperIdentity?.texture, colorSource: fill,
    pattern: [luminance(ink), luminance(paper), 0, 0], rect, clip, opacity, radius: 0 };
}
