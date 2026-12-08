/**
 * The mascot design contract. A design only draws: the host owns gaze, blinking,
 * idle glances, hops, layout and the composer's widening, and calls these
 * functions with the current state. Built-in and market designs use the same shape,
 * so any body combines with any eyes.
 */
import type { MascotMaterial } from './appearance';

export type MascotColorScheme = 'light' | 'dark';

/** Colours a body hands to whatever eyes it wears, and to the composer around it. */
export interface MascotTone {
  /** Eye colour on this body. */
  ink: string;
  /** Composer text on this body. */
  text: string;
  /** Representative fill, for host chrome that mixes against the body (chips, controls). */
  surface: string;
  /** The send button's fill on this body, and its icon colour. */
  accent: string;
  onAccent: string;
}

/** Reply colours are independent of the composer's stronger body colour. */
export interface MascotBubbleTone {
  surface: string;
  text: string;
}

/** Static background state only. Message content never enters a design or its worker. */
export interface MascotBubbleDrawState {
  width: number;
  height: number;
  radius: number;
  dark: boolean;
  /** One CSS pixel in design units. Bubble designs use CSS-sized coordinates. */
  px: number;
  pixel: number;
  tone: MascotBubbleTone;
  /** The host's current body outline; its right edge remains owned by the reply fold. */
  path?: string;
}

export interface MascotBubbleDesign {
  tone(scheme: MascotColorScheme): MascotBubbleTone;
  /** Optional static material/edge paint. The host retains fill, text, tail and shadow. */
  draw?(ctx: CanvasRenderingContext2D, state: MascotBubbleDrawState): void;
}

/** SVG path data in a 24×24 box, drawn in the button's icon colour: filled, or stroked at `stroke` units with round ends. */
export interface MascotSendIcon {
  path: string;
  stroke?: number;
}

/** Path data only: commands, numbers and separators, so an icon can never carry markup. */
const SEND_PATH = /^[MmLlHhVvCcSsQqTtAaZz0-9.,\s-]{1,2000}$/;

/** A CSS mask image for a send icon, or undefined when the icon is not plain path data. */
export function sendIconMask(icon: MascotSendIcon | undefined): string | undefined {
  if (!icon || !SEND_PATH.test(icon.path)) return;
  const stroke = icon.stroke !== undefined && Number.isFinite(icon.stroke) ? Math.max(.5, Math.min(4, icon.stroke)) : undefined;
  const paint = stroke ? `fill='none' stroke='black' stroke-width='${stroke}' stroke-linecap='round' stroke-linejoin='round'` : `fill='black'`;
  const svg = `<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24'><path ${paint} d='${icon.path}'/></svg>`;
  return `url("data:image/svg+xml,${encodeURIComponent(svg)}")`;
}

export interface MascotDrawState {
  /** Body size in design units. The face is the 64×56 box at the bottom left; the body widens into the composer. */
  width: number;
  height: number;
  /** Gaze, -1..1 on both axes, and its velocity in gaze units per second. */
  gx: number;
  gy: number;
  vx: number;
  vy: number;
  /** 0..1: how close the pointer is. */
  near: number;
  /** 0..1 eyelid. */
  blink: number;
  /** Brief 0..1 surprise when something arrives. */
  surprise: number;
  /** Milliseconds for ambient motion; stays 0 when motion is reduced. */
  time: number;
  dark: boolean;
  /** One CSS pixel in design units, for hairlines. */
  px: number;
  /** Device pixels per design unit, for shadow blur (which ignores transforms). */
  pixel: number;
  tone: MascotTone;
}

export interface MascotBodyDesign {
  id: string;
  /** 'glass' leaves the host composer material visible; the body draws only decoration, if any. */
  material?: MascotMaterial;
  /** Redraws with `time` (an ear twitch, a swaying tuft). */
  ambient?: boolean;
  /** Redraws with `near` and `surprise` (a coat that puffs up). Gaze alone never repaints a body. */
  reactive?: boolean;
  tone(scheme: MascotColorScheme): MascotTone;
  /** An optional send-button icon replacing the arrow. Most designs keep the default. */
  send?: MascotSendIcon;
  /** Omitted keeps the host's existing reply theme; tone alone is a colour-only theme. */
  bubble?: MascotBubbleDesign;
  /** May draw up to 14 units above, 10 to each side and 6 below the body box. */
  draw(ctx: CanvasRenderingContext2D, state: MascotDrawState): void;
}

export interface MascotEyesDesign {
  id: string;
  ambient?: boolean;
  /** Draws inside the 64×56 face box with the body's tone. */
  draw(ctx: CanvasRenderingContext2D, state: MascotDrawState): void;
}

/** Room around the body box a design may draw into. */
export const MASCOT_OVERFLOW = Object.freeze({ top: 14, side: 10, bottom: 6 });

/** Room for static reply material; it does not change content layout or the source tail. */
export const MASCOT_BUBBLE_OVERFLOW = Object.freeze({ top: 20, side: 12, bottom: 16 });
