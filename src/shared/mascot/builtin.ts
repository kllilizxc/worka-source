/** The built-in mascot set. Each design follows the market contract in ./contract. */
import type { BodyId, EyesId } from './appearance';
import type { MascotBodyDesign, MascotDrawState, MascotEyesDesign, MascotTone } from './contract';
import { BUILTIN_BUBBLES } from './builtin-bubbles';

type Ctx = CanvasRenderingContext2D;
const TAU = Math.PI * 2;
const clamp = (value: number, min: number, max: number): number => Math.max(min, Math.min(max, value));
const hash = (n: number): number => { const s = Math.sin(n * 127.1 + 311.7) * 43758.5453; return s - Math.floor(s); };
const isLight = (hex: string): boolean => {
  const n = parseInt(hex.slice(1, 7), 16);
  return ((n >> 16) * .3 + (n >> 8 & 255) * .59 + (n & 255) * .11) > 140;
};
const tone = (ink: string, text: string, surface: string, accent: string, onAccent: string): MascotTone => ({ ink, text, surface, accent, onAccent });

/** A rounded head at rest that relaxes into a pill as it widens. */
export const bodyRadius = (w: number, h: number): number => Math.min(h / 2, 22 + 6 * clamp((w - 64) / 80, 0, 1));

function solid(c: Ctx, s: MascotDrawState, fill: string, hairline?: string): void {
  c.beginPath(); c.roundRect(0, 0, s.width, s.height, bodyRadius(s.width, s.height)); c.fillStyle = fill; c.fill();
  if (!hairline) return;
  c.beginPath(); c.roundRect(s.px / 2, s.px / 2, s.width - s.px, s.height - s.px, bodyRadius(s.width, s.height));
  c.strokeStyle = hairline; c.lineWidth = s.px; c.stroke();
}

/** Walks a rounded rectangle's edge by arc length. */
function perimeter(w: number, h: number, r: number) {
  const per = 2 * (w + h) - (8 - 2 * Math.PI) * r;
  const segments: [number, (u: number) => [number, number]][] = [
    [w - 2 * r, u => [r + u, 0]],
    [Math.PI * r / 2, u => { const a = -Math.PI / 2 + u / r; return [w - r + Math.cos(a) * r, r + Math.sin(a) * r]; }],
    [h - 2 * r, u => [w, r + u]],
    [Math.PI * r / 2, u => { const a = u / r; return [w - r + Math.cos(a) * r, h - r + Math.sin(a) * r]; }],
    [w - 2 * r, u => [w - r - u, h]],
    [Math.PI * r / 2, u => { const a = Math.PI / 2 + u / r; return [r + Math.cos(a) * r, h - r + Math.sin(a) * r]; }],
    [h - 2 * r, u => [0, h - r - u]],
    [Math.PI * r / 2, u => { const a = Math.PI + u / r; return [r + Math.cos(a) * r, r + Math.sin(a) * r]; }],
  ];
  const at = (distance: number): [number, number] => {
    let d = ((distance % per) + per) % per;
    for (const [length, point] of segments) { if (d <= length) return point(Math.max(0, d)); d -= length; }
    return [r, 0];
  };
  const normal = ([x, y]: [number, number]): [number, number] => {
    const cx = clamp(x, r, w - r), cy = clamp(y, r, h - r), d = Math.hypot(x - cx, y - cy) || 1;
    return [(x - cx) / d, (y - cy) / d];
  };
  return { per, at, normal };
}

const darkHairline = (s: MascotDrawState, alpha = .14) => s.dark ? `rgba(255,255,255,${alpha})` : undefined;

export const BUILTIN_BODIES: Record<BodyId, MascotBodyDesign> = {
  ink: {
    id: 'ink', material: 'glass', bubble: BUILTIN_BUBBLES.ink,
    tone: scheme => scheme === 'dark'
      ? tone('#f2f0ea', '#d6d6db', '#2a2b30', '#f2f0ea', '#18181b')
      : tone('#18181b', '#3f4046', '#f7f7f8', '#18181b', '#ffffff'),
    draw() { /* The host's composer glass is the body. */ },
  },
  cream: {
    id: 'cream', bubble: BUILTIN_BUBBLES.cream,
    tone: () => tone('#16130e', '#3a3328', '#ece4d4', '#16130e', '#ece4d4'),
    draw(c, s) { solid(c, s, '#ece4d4', 'rgba(70,50,20,.14)'); },
  },
  cat: {
    id: 'cat', ambient: true, bubble: BUILTIN_BUBBLES.cat,
    tone: () => tone('#f0c03c', '#d8d5e6', '#211f2a', '#f0c03c', '#211f2a'),
    // A paw print.
    send: { path: 'M4.3 10.5a2.2 2.2 0 1 0 4.4 0a2.2 2.2 0 1 0-4.4 0ZM7.7 6.8a2.3 2.3 0 1 0 4.6 0a2.3 2.3 0 1 0-4.6 0ZM11.7 6.8a2.3 2.3 0 1 0 4.6 0a2.3 2.3 0 1 0-4.6 0ZM15.3 10.5a2.2 2.2 0 1 0 4.4 0a2.2 2.2 0 1 0-4.4 0ZM12 12.5c-3 0-5.8 3.2-5.8 5.6 0 1.6 1.3 2.4 2.8 2.4 1.2 0 2-.6 3-.6s1.8.6 3 .6c1.5 0 2.8-.8 2.8-2.4 0-2.4-2.8-5.6-5.8-5.6Z' },
    draw(c, s) {
      const phase = s.time % 6400, twitch = s.time && phase < 240 ? Math.sin(phase / 240 * Math.PI) * .2 : 0;
      const turn = (p: [number, number]): [number, number] => {
        const [ox, oy] = [48, 8], cos = Math.cos(twitch), sin = Math.sin(twitch);
        return [ox + (p[0] - ox) * cos - (p[1] - oy) * sin, oy + (p[0] - ox) * sin + (p[1] - oy) * cos];
      };
      const ear = (a: [number, number], b: [number, number], d: [number, number]) => {
        c.moveTo(...a); c.arcTo(b[0], b[1], d[0], d[1], 3.5); c.lineTo(...d); c.closePath();
      };
      // One silhouette: the outline is stroked before the fill, so it never crosses the ear joints.
      c.beginPath(); c.roundRect(0, 0, s.width, s.height, bodyRadius(s.width, s.height));
      ear([3, 19], [11, -7], [29, 3]); ear(turn([35, 3]), turn([53, -7]), turn([61, 19]));
      if (s.dark) { c.strokeStyle = 'rgba(255,255,255,.2)'; c.lineWidth = 2 * s.px; c.stroke(); }
      c.fillStyle = '#211f2a'; c.fill();
    },
  },
  olive: {
    id: 'olive', bubble: BUILTIN_BUBBLES.olive,
    tone: () => tone('#f3ecd6', '#f1ead6', '#5a7146', '#e59b3b', '#ffffff'),
    draw(c, s) { solid(c, s, '#5a7146', darkHairline(s, .12)); },
  },
  navy: {
    id: 'navy', bubble: BUILTIN_BUBBLES.navy,
    tone: () => tone('#7df5c6', '#bfe9d7', '#152039', '#7df5c6', '#152039'),
    // An arrow built from whole pixels.
    send: { path: 'M10.5 4h3v3h-3zM7.5 7h9v3h-9zM4.5 10h3v3h-3zM10.5 10h3v9h-3zM16.5 10h3v3h-3z' },
    draw(c, s) { solid(c, s, '#152039', darkHairline(s, .12)); },
  },
  tomato: {
    id: 'tomato', bubble: BUILTIN_BUBBLES.tomato,
    tone: () => tone('#3a0d07', '#fff1ec', '#e14a38', '#3d9a4c', '#ffffff'),
    draw(c, s) {
      solid(c, s, '#e14a38');
      c.fillStyle = 'rgba(255,255,255,.22)'; c.beginPath(); c.ellipse(13, 13, 5.5, 2.8, -.6, 0, TAU); c.fill();
      c.fillStyle = '#3d9a4c';
      for (let i = 0; i < 5; i++) {
        const a = i * TAU / 5 - Math.PI / 2;
        c.beginPath(); c.ellipse(32 + Math.cos(a) * 4.6, 1.5 + Math.sin(a) * 2, 5, 2, a, 0, TAU); c.fill();
      }
      c.save(); c.translate(32, 1); c.rotate(.25); c.beginPath(); c.roundRect(-1.2, -6.5, 2.4, 6.5, 1.2); c.fill(); c.restore();
    },
  },
  white: {
    id: 'white', bubble: BUILTIN_BUBBLES.white,
    tone: () => tone('#161a2e', '#2a2f3d', '#f1f2f4', '#161a2e', '#ffffff'),
    draw(c, s) { solid(c, s, '#f1f2f4', 'rgba(0,0,0,.12)'); },
  },
  gunmetal: {
    id: 'gunmetal', bubble: BUILTIN_BUBBLES.gunmetal,
    tone: () => tone('#e6e8ec', '#e6e8ec', '#3a3f48', '#ff3d6e', '#ffffff'),
    draw(c, s) { solid(c, s, '#3a3f48', darkHairline(s)); },
  },
  violet: {
    id: 'violet', bubble: BUILTIN_BUBBLES.violet,
    tone: () => tone('#e5def7', '#e5def7', '#2c2742', '#ffb547', '#2c2742'),
    draw(c, s) { solid(c, s, '#2c2742', darkHairline(s)); },
  },
  paper: {
    id: 'paper', ambient: true, bubble: BUILTIN_BUBBLES.paper,
    tone: () => tone('#24211c', '#2b2822', '#fbf8f0', '#24211c', '#fbf8f0'),
    // A hand-drawn arrow: a slightly bent shaft and an uneven head.
    send: { path: 'M12.3 19.2c-.2-4.1.1-8.6-.4-13.4M7.2 10.8c1.9-1.7 3.3-3.5 4.7-5.3 1.5 1.7 3.1 3.4 4.7 5.5', stroke: 2.2 },
    draw(c, s) {
      const r = bodyRadius(s.width, s.height), seed = Math.floor(s.time / 130), edge = perimeter(s.width, s.height, r);
      const n = Math.round(edge.per / 4.3);
      c.beginPath(); c.roundRect(0, 0, s.width, s.height, r); c.fillStyle = '#fbf8f0'; c.fill();
      // A new seed every 130ms makes the ink line "boil" like a hand-drawn loop.
      c.beginPath();
      for (let i = 0; i <= n; i++) {
        const [x, y] = edge.at(i / n * edge.per), j = i % n;
        const px = x + (hash(seed * 97 + j) - .5) * 1.4, py = y + (hash(seed * 53 + j + 7) - .5) * 1.4;
        if (i) c.lineTo(px, py); else c.moveTo(px, py);
      }
      c.strokeStyle = '#24211c'; c.lineWidth = 2; c.lineJoin = 'round'; c.stroke();
    },
  },
  cloud: {
    id: 'cloud', bubble: BUILTIN_BUBBLES.cloud,
    tone: () => tone('#26507e', '#21456f', '#d6eaff', '#26507e', '#ffffff'),
    draw(c, s) {
      const bumps: [number, number, number][] = [[16, 17, 11], [33, 11, 13.5], [50, 18, 10]];
      for (let x = 72, i = 0; x < s.width - 14; x += 24, i++) bumps.push([x, i % 2 ? 17 : 14, (i % 2 ? 9 : 11) * clamp((s.width - x - 10) / 24, 0, 1)]);
      c.save(); c.shadowColor = 'rgba(40,90,150,.22)'; c.shadowBlur = 6 * s.pixel; c.shadowOffsetY = 2 * s.pixel;
      c.beginPath(); c.roundRect(0, 10, s.width, s.height - 10, bodyRadius(s.width, s.height) - 2);
      for (const [x, y, r] of bumps) if (r > .5) { c.moveTo(x + r, y); c.arc(x, y, r, 0, TAU); }
      c.fillStyle = s.dark ? '#c4dfff' : '#d6eaff'; c.fill('nonzero'); c.restore();
    },
  },
  yarn: {
    id: 'yarn', ambient: true, bubble: BUILTIN_BUBBLES.yarn,
    tone: () => tone('#2f2044', '#3b2a52', '#c7a6ea', '#3b2a52', '#ffffff'),
    draw(c, s) {
      const r = Math.min(s.height / 2, bodyRadius(s.width, s.height) + 4), sway = Math.sin(s.time / 700) * 2.5, h = s.height;
      c.strokeStyle = '#9d77cf'; c.lineWidth = 2; c.lineCap = 'round';
      c.beginPath(); c.moveTo(s.width - 9, h - 9); c.bezierCurveTo(s.width - 2, h, s.width + 1 + sway, h - 6, s.width + 4 + sway, h + 1); c.stroke();
      c.beginPath(); c.roundRect(0, 0, s.width, h, r); c.fillStyle = '#c7a6ea'; c.fill();
      // Three wound strands across the ball: the whole idea, nothing more.
      c.save(); c.beginPath(); c.roundRect(0, 0, Math.min(s.width, 64), h, r); c.clip();
      c.strokeStyle = '#a57fd6'; c.lineWidth = 1.8;
      for (const radius of [30, 39, 48]) { c.beginPath(); c.arc(-4, h + 6, radius, -1.45, -.05); c.stroke(); }
      c.restore();
      if (s.dark) { c.beginPath(); c.roundRect(s.px / 2, s.px / 2, s.width - s.px, h - s.px, r); c.strokeStyle = 'rgba(255,255,255,.18)'; c.lineWidth = s.px; c.stroke(); }
    },
  },
  fluff: {
    id: 'fluff', ambient: true, reactive: true, bubble: BUILTIN_BUBBLES.fluff,
    tone: scheme => tone('#f4f2ec', '#e8e6e1', scheme === 'dark' ? '#26262c' : '#1b1b1f', '#f2f0ea', '#18181b'),
    draw(c, s) {
      // One filled shape: a rounded body whose edge is a run of small, uneven soft bumps, plus a three-hair cowlick.
      const r = Math.min(s.height / 2 - 3, bodyRadius(s.width, s.height) + 1), edge = perimeter(s.width, s.height, r);
      const n = Math.round(edge.per / 4), puff = .8 * s.near + .8 * s.surprise, fill = s.dark ? '#26262c' : '#1b1b1f';
      c.beginPath();
      for (let i = 0; i < n; i++) {
        const d0 = i / n * edge.per, d1 = (i + 1) / n * edge.per, a = edge.at(d0), b = edge.at(d1), m = edge.at((d0 + d1) / 2);
        const [nx, ny] = edge.normal(m), out = (1.1 + hash(i * 3.1) * 1.5 + puff) * 1.4;
        if (!i) c.moveTo(...a);
        c.quadraticCurveTo(m[0] + nx * out, m[1] + ny * out, b[0], b[1]);
      }
      c.closePath();
      if (s.dark) { c.strokeStyle = 'rgba(255,255,255,.18)'; c.lineWidth = 2 * s.px; c.stroke(); }
      c.fillStyle = fill; c.fill();
      const sway = Math.sin(s.time / 900) * 1.2;
      c.strokeStyle = fill; c.lineWidth = 1.6; c.lineCap = 'round';
      for (const [x, length, lean] of [[29, 6, -2.5], [32, 8, .5], [35, 6, 3]] as const) {
        c.beginPath(); c.moveTo(x, 3); c.quadraticCurveTo(x + lean * .2, 3 - length * .6, x + lean + sway, 3 - length); c.stroke();
      }
    },
  },
};

export const BUILTIN_EYES: Record<EyesId, MascotEyesDesign> = {
  pills: {
    id: 'pills',
    draw(c, s) {
      const gap = 8 * (1 - .12 * Math.abs(s.gx)), h = Math.max(1.8, 18 * (1 + .07 * s.near) * (1 - s.blink));
      c.fillStyle = s.tone.ink;
      for (const side of [-1, 1]) {
        const x = 32 + side * gap + s.gx * 7, y = 28 + s.gy * 5;
        c.beginPath(); c.roundRect(x - 3.5, y - h / 2, 7, h, Math.min(3.5, h / 2)); c.fill();
      }
    },
  },
  iris: {
    id: 'iris',
    draw(c, s) {
      const x = 32 + s.gx * 8, y = 28 + s.gy * 6, r = 12.5 + 2.2 * s.near, ry = Math.max(.8, r * (1 - s.blink));
      c.fillStyle = s.tone.ink; c.beginPath(); c.ellipse(x, y, r, ry, 0, 0, TAU); c.fill();
      if (ry < 6) return;
      c.fillStyle = isLight(s.tone.ink) ? 'rgba(0,0,0,.28)' : 'rgba(255,255,255,.92)';
      c.beginPath(); c.arc(x - 4.6 - s.gx * 1.6, y - 4.6 * ry / r, 3.1, 0, TAU); c.fill();
    },
  },
  almond: {
    id: 'almond',
    draw(c, s) {
      const h = Math.max(1, 12 * (1 - s.blink));
      for (const ex of [21.5, 42.5]) {
        const x = ex + s.gx * 4.5, y = 29 + s.gy * 3.5;
        c.save(); c.beginPath(); c.moveTo(x - 7.5, y); c.quadraticCurveTo(x, y - h, x + 7.5, y); c.quadraticCurveTo(x, y + h, x - 7.5, y); c.closePath();
        c.fillStyle = '#f0c03c'; c.fill(); c.clip();
        c.fillStyle = '#100d08'; c.beginPath(); c.ellipse(x + s.gx * 1.8, y + s.gy * 1.2, 1.1 + 3.4 * s.near, 7, 0, 0, TAU); c.fill();
        c.restore();
      }
    },
  },
  owl: {
    id: 'owl',
    draw(c, s) {
      for (const ex of [20.5, 43.5]) {
        const ry = Math.max(.8, 11 * (1 - s.blink));
        c.save(); c.beginPath(); c.ellipse(ex, 27, 11, ry, 0, 0, TAU); c.fillStyle = '#f3ecd6'; c.fill(); c.clip();
        c.fillStyle = '#1b1a14'; c.beginPath(); c.arc(ex + s.gx * 5, 27 + s.gy * 4, 4.6 + 1.3 * s.near, 0, TAU); c.fill();
        c.restore();
      }
      c.fillStyle = '#e59b3b'; c.strokeStyle = '#e59b3b'; c.lineWidth = 1.6; c.lineJoin = 'round';
      c.beginPath(); c.moveTo(28.8, 36); c.lineTo(35.2, 36); c.lineTo(32, 41.6); c.closePath(); c.fill(); c.stroke();
    },
  },
  led: {
    id: 'led',
    draw(c, s) {
      const cell = 3.4, gap = 1.3, size = 4 * cell + 3 * gap;
      const qx = clamp(Math.round(s.gx * 1.4), -1, 1), qy = clamp(Math.round(s.gy * 1.3), -1, 1);
      const lit = (i: number, j: number) => s.blink > .45 ? j === 2
        : s.near > .55 ? (j === 2 && (i === 0 || i === 3)) || (j === 1 && (i === 1 || i === 2))
          : i >= 1 + qx && i <= 2 + qx && j >= 1 + qy && j <= 2 + qy;
      c.fillStyle = s.tone.ink;
      for (const ex of [22, 42]) {
        const ox = ex - size / 2, oy = 28 - size / 2;
        for (let i = 0; i < 4; i++) for (let j = 0; j < 4; j++) {
          c.globalAlpha = lit(i, j) ? 1 : .12;
          c.beginPath(); c.roundRect(ox + i * (cell + gap), oy + j * (cell + gap), cell, cell, .9); c.fill();
        }
      }
      c.globalAlpha = 1;
    },
  },
  bean: {
    id: 'bean',
    draw(c, s) {
      for (const ex of [23, 41]) {
        const x = ex + s.gx * 2.6, y = 31 + s.gy * 2, ry = Math.max(1, 7.4 * (1 - s.blink));
        c.save(); c.beginPath(); c.ellipse(x, y, 6.2, ry, 0, 0, TAU); c.fillStyle = '#ffffff'; c.fill(); c.clip();
        c.fillStyle = '#1a1110'; c.beginPath(); c.arc(x + s.gx * 2.8, y + s.gy * 3, 3.4 + .5 * s.near, 0, TAU); c.fill();
        c.restore();
      }
    },
  },
  screen: {
    id: 'screen',
    draw(c, s) {
      c.beginPath(); c.roundRect(6, 12, 52, 31, 15.5); c.fillStyle = '#161a2e'; c.fill();
      c.fillStyle = '#7ff3e6';
      for (const ex of [24, 40]) {
        const x = ex + s.gx * 6.5, y = 27.5 + s.gy * 4, h = Math.max(1.6, 8 * (1 - s.blink));
        c.beginPath(); c.roundRect(x - 3.5, y - h / 2, 7, h, Math.min(3, h / 2)); c.fill();
      }
    },
  },
  slot: {
    id: 'slot',
    draw(c, s) {
      // A slot wrapped around a round head seen from slightly above: it sits low and sags in the middle,
      // the eye rides a little high in it, and the slot's upper lip hides the top of the eye.
      const p0: [number, number] = [12, 30], ctl: [number, number] = [32, 38], p1: [number, number] = [52, 30], half = 5.5;
      const point = (t: number): [number, number] => {
        const v = 1 - t;
        return [v * v * p0[0] + 2 * v * t * ctl[0] + t * t * p1[0], v * v * p0[1] + 2 * v * t * ctl[1] + t * t * p1[1]];
      };
      const band = (lift: number) => {
        // The slot as a closed shape: the curve offset half its width either side, with round ends.
        const top: [number, number][] = [], bottom: [number, number][] = [];
        for (let i = 0; i <= 16; i++) {
          const t = i / 16, [x, y] = point(t), dx = 2 * ((1 - t) * (ctl[0] - p0[0]) + t * (p1[0] - ctl[0])), dy = 2 * ((1 - t) * (ctl[1] - p0[1]) + t * (p1[1] - ctl[1]));
          const len = Math.hypot(dx, dy) || 1, nx = -dy / len, ny = dx / len;
          top.push([x - nx * half, y - ny * half + lift]); bottom.push([x + nx * half, y + ny * half]);
        }
        c.beginPath(); c.moveTo(...top[0]!);
        for (const q of top.slice(1)) c.lineTo(...q);
        c.arc(p1[0], p1[1], half, -Math.PI / 2, Math.PI / 2);
        for (const q of bottom.reverse()) c.lineTo(...q);
        c.arc(p0[0], p0[1], half, Math.PI / 2, Math.PI * 1.5);
        c.closePath();
      };
      band(0); c.fillStyle = '#0e1014'; c.fill();
      const [x, y] = point(clamp((s.gx + 1) / 2, 0, 1)), on = 1 - s.blink;
      c.save(); band(1.6); c.clip();
      c.shadowColor = `rgba(255,61,110,${.8 * on})`; c.shadowBlur = 6 * s.pixel;
      c.fillStyle = on > .1 ? '#ff3d6e' : '#3a1420'; c.beginPath(); c.arc(x, y - 1.4, 4.6, 0, TAU); c.fill();
      c.restore();
    },
  },
  cross: {
    id: 'cross',
    draw(c, s) {
      c.beginPath(); c.roundRect(8, 23, 48, 11, 5.5); c.roundRect(26.5, 8, 11, 41, 5.5); c.fillStyle = '#0f0d18'; c.fill('nonzero');
      // The eye runs along whichever arm points toward the pointer, always through the centre.
      const across = clamp(.5 + (Math.abs(s.gx) - Math.abs(s.gy) * 1.4) * 3, 0, 1);
      const x = 32 + clamp(s.gx, -1, 1) * 18 * across, y = 28.5 + clamp(s.gy, -1, 1) * 14 * (1 - across);
      c.save(); c.shadowColor = `rgba(255,181,71,${.6 * (1 - s.blink)})`; c.shadowBlur = 6 * s.pixel;
      c.fillStyle = s.blink < .9 ? '#ffb547' : '#3a2a10'; c.beginPath(); c.arc(x, y, 3.8, 0, TAU); c.fill();
      c.restore();
    },
  },
  sketch: {
    id: 'sketch', ambient: true,
    draw(c, s) {
      const seed = Math.floor(s.time / 130);
      c.strokeStyle = s.tone.ink; c.lineCap = 'round'; c.lineJoin = 'round';
      for (const [k, ex] of [[0, 23], [1, 41]] as const) {
        const x = ex + s.gx * 2.5, y = 30 + s.gy * 2, r = 6.2 + .6 * s.near;
        if (s.blink > .5) { c.lineWidth = 1.8; c.beginPath(); c.moveTo(x - r, y + .5); c.quadraticCurveTo(x, y + 3.2, x + r, y + .5); c.stroke(); continue; }
        c.beginPath();
        for (let i = 0; i <= 13; i++) {
          const a = i / 13 * TAU + k, rr = r + (hash(seed * 31 + k * 17 + (i % 13)) - .5) * 1.1;
          if (i) c.lineTo(x + Math.cos(a) * rr, y + Math.sin(a) * rr); else c.moveTo(x + Math.cos(a) * rr, y + Math.sin(a) * rr);
        }
        c.closePath(); c.fillStyle = '#fffdf7'; c.fill(); c.lineWidth = 1.6; c.stroke();
        c.fillStyle = '#24211c'; c.beginPath(); c.arc(x + clamp(s.gx, -1, 1) * (r - 3), y + clamp(s.gy, -1, 1) * (r - 3), 2.5, 0, TAU); c.fill();
      }
    },
  },
  sleepy: {
    id: 'sleepy',
    draw(c, s) {
      c.fillStyle = 'rgba(255,135,170,.42)';
      c.beginPath(); c.ellipse(15.5, 40.5, 6, 3.3, 0, 0, TAU); c.ellipse(49.5, 40.5, 6, 3.3, 0, 0, TAU); c.fill();
      const open = clamp(s.near * 1.7 + s.surprise, 0, 1);
      c.strokeStyle = s.tone.ink; c.fillStyle = s.tone.ink; c.lineCap = 'round'; c.lineWidth = 2.2;
      for (const ex of [24.5, 40.5]) {
        const x = ex + s.gx * 3.5 * open + s.gx * 1.2, y = 33.5 + s.gy * 2.5 * open;
        if (open < 1) { c.globalAlpha = 1 - open; c.beginPath(); c.moveTo(x - 4, y - .8); c.quadraticCurveTo(x, y + 3.4, x + 4, y - .8); c.stroke(); c.globalAlpha = 1; }
        if (open > 0) { c.beginPath(); c.ellipse(x, y, 3 * open, Math.max(.6, 3.9 * open * (1 - s.blink)), 0, 0, TAU); c.fill(); }
      }
    },
  },
  dots: {
    id: 'dots',
    draw(c, s) {
      c.fillStyle = s.tone.ink;
      for (const ex of [24, 40]) {
        const x = ex + s.gx * 4, y = 30 + s.gy * 3;
        c.beginPath();
        if (s.blink > .5) c.roundRect(x - 3, y - .9, 6, 1.8, .9); else c.arc(x, y, 2.9 + .4 * s.near, 0, TAU);
        c.fill();
      }
    },
  },
  ovals: {
    id: 'ovals',
    draw(c, s) {
      c.fillStyle = s.tone.ink;
      for (const ex of [24, 40]) {
        const x = ex + s.gx * 5, y = 29 + s.gy * 3.5, ry = Math.max(.7, (4.2 + .7 * s.near) * (1 - s.blink));
        c.beginPath(); c.ellipse(x, y, 3.1 + .5 * s.near, ry, 0, 0, TAU); c.fill();
      }
    },
  },
};
