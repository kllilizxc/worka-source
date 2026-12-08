/** Quiet reply materials. The host keeps its base fill, typography, tail and elevation. */
import type { BodyId } from './appearance';
import { MASCOT_BUBBLE_OVERFLOW, type MascotBubbleDesign, type MascotBubbleDrawState } from './contract';

type Ctx = CanvasRenderingContext2D;
type Point = [number, number];
type Draw = NonNullable<MascotBubbleDesign['draw']>;
const hash = (n: number): number => { const x = Math.sin(n * 127.1 + 311.7) * 43758.5453; return x - Math.floor(x); };
const palette: Record<BodyId, { surface: [string, string]; text: [string, string] }> = {
  ink:      { surface: ['#eceef0', '#34363d'], text: ['#292b30', '#e7e8ec'] },
  cream:    { surface: ['#f4eddf', '#40392d'], text: ['#342f28', '#f3ebdf'] },
  cat:      { surface: ['#ece8f0', '#39323f'], text: ['#392d42', '#f2e9f7'] },
  olive:    { surface: ['#e7eddf', '#343d2e'], text: ['#30372b', '#e9efdf'] },
  navy:     { surface: ['#e5ebf3', '#2b374a'], text: ['#2b3543', '#e7eef8'] },
  tomato:   { surface: ['#f6e4de', '#493735'], text: ['#493630', '#f4e8e1'] },
  white:    { surface: ['#f9fafb', '#3b3f46'], text: ['#292d34', '#eef0f3'] },
  gunmetal: { surface: ['#e7eaee', '#343a44'], text: ['#2c333d', '#e9edf3'] },
  violet:   { surface: ['#eee8f5', '#40364e'], text: ['#3a3146', '#f0eaf8'] },
  paper:    { surface: ['#f8f3e8', '#403b32'], text: ['#383023', '#f2ead8'] },
  cloud:    { surface: ['#e7f0f8', '#303e4b'], text: ['#30465a', '#e4edf5'] },
  yarn:     { surface: ['#eee6f4', '#41364b'], text: ['#44364d', '#eee7f4'] },
  fluff:    { surface: ['#e4e5e9', '#34363d'], text: ['#30333d', '#efeff5'] },
};

function roundClip(c: Ctx, s: MascotBubbleDrawState): void {
  c.beginPath(); c.roundRect(0, 0, s.width, s.height, s.radius); c.clip();
}

/** Straight/curved perimeter samples, with bounded work even for a very long reply. */
function perimeter(w: number, h: number, r: number, step: number): Point[] {
  const points: Point[] = [[r, 0]];
  const stride = Math.max(step, (2 * (w + h)) / 2048);
  const line = (x: number, y: number) => {
    const a = points.at(-1)!, n = Math.max(1, Math.ceil(Math.hypot(x - a[0], y - a[1]) / stride));
    for (let i = 1; i <= n; i++) points.push([a[0] + (x - a[0]) * i / n, a[1] + (y - a[1]) * i / n]);
  };
  const arc = (cx: number, cy: number, start: number, end: number) => {
    const n = Math.max(3, Math.ceil(r * (end - start) / stride));
    for (let i = 1; i <= n; i++) { const a = start + (end - start) * i / n; points.push([cx + Math.cos(a) * r, cy + Math.sin(a) * r]); }
  };
  line(w - r, 0); arc(w - r, r, -Math.PI / 2, 0);
  line(w, h - r); arc(w - r, h - r, 0, Math.PI / 2);
  line(r, h); arc(r, h - r, Math.PI / 2, Math.PI);
  line(0, r); arc(r, r, Math.PI, Math.PI * 1.5);
  points.pop();
  return points;
}

/** Never lay an additional outline on the fold's reserved right shoulder. */
function keepFoldEdge(c: Ctx, s: MascotBubbleDrawState): void {
  if (!s.path) return;
  const { side, top, bottom } = MASCOT_BUBBLE_OVERFLOW;
  c.beginPath(); c.rect(-side, -top, Math.max(0, s.width - Math.max(s.radius, 24)) + side, s.height + top + bottom); c.clip();
}

const yarn: Draw = (c, s) => {
  const { height: h, dark } = s;
  c.save();
  try {
    roundClip(c, s);
    const fade = c.createLinearGradient(0, h - 40, 66, h);
    const rgb = dark ? '192,163,210' : '157,125,181';
    fade.addColorStop(0, `rgba(${rgb},${dark ? .27 : .36})`);
    fade.addColorStop(.62, `rgba(${rgb},${dark ? .16 : .19})`);
    fade.addColorStop(1, `rgba(${rgb},0)`);
    c.strokeStyle = fade; c.lineWidth = 1.05; c.lineCap = 'round';
    for (let i = 0; i < 3; i++) {
      c.beginPath(); c.moveTo(-6, h - (45 - i * 11));
      c.bezierCurveTo(5, h - (28 - i * 8), 23, h - (9 - i * 7), 55, h + (8 + i * 5)); c.stroke();
    }
  } finally { c.restore(); }
};

const fluff: Draw = (c, s) => {
  const points = perimeter(s.width, s.height, s.radius, 3.7);
  c.save();
  try {
    keepFoldEdge(c, s);
    c.fillStyle = s.tone.surface;
    c.strokeStyle = s.dark ? 'rgba(155,159,174,.16)' : 'rgba(121,126,147,.16)';
    c.lineWidth = .65; c.lineCap = 'round';
    for (let i = 0; i < points.length; i++) {
      const a = points[i]!, b = points[(i + 1) % points.length]!, before = points[(i + points.length - 1) % points.length]!;
      const dx = b[0] - before[0], dy = b[1] - before[1], length = Math.hypot(dx, dy) || 1;
      const nx = dy / length, ny = -dx / length, size = 1.1 + hash(i * 2.7) * 1.1;
      // Only the tiny rim is filled; the host remains the owner of the body surface.
      c.beginPath(); c.moveTo(...a);
      c.quadraticCurveTo((a[0] + b[0]) / 2 + nx * size, (a[1] + b[1]) / 2 + ny * size, b[0], b[1]);
      c.closePath(); c.fill();
      if (i % 4 || hash(i + 87) > .45) continue;
      const hair = .8 + hash(i * 5) * .7;
      c.beginPath(); c.moveTo(a[0] + nx * .3, a[1] + ny * .3);
      c.quadraticCurveTo(a[0] + nx * hair, a[1] + ny * hair, a[0] + nx * hair + ny, a[1] + ny * hair - nx); c.stroke();
    }
  } finally { c.restore(); }
};

const tomato: Draw = (c, s) => {
  // One top-corner glint scales down with short replies and typing bubbles.
  const scale = Math.min(1, Math.max(.6, s.height / 56));
  c.save();
  try {
    roundClip(c, s);
    c.fillStyle = s.dark ? 'rgba(255,235,219,.19)' : 'rgba(255,255,250,.62)';
    c.beginPath(); c.ellipse(22 * scale, 6.75 * scale, 6 * scale, 2.75 * scale, -Math.PI / 6, 0, Math.PI * 2); c.fill();
  } finally { c.restore(); }
};

const cloud: Draw = (c, s) => {
  const r = s.radius, span = s.width - 2 * r;
  if (span < 8) return;
  const x = (fraction: number) => r + span * fraction;
  c.save();
  try {
    c.fillStyle = s.tone.surface; c.beginPath(); c.moveTo(r, 0);
    c.bezierCurveTo(x(.10), -3, x(.23), -4, x(.34), 0);
    c.bezierCurveTo(x(.42), -5, x(.58), -5, x(.66), 0);
    c.bezierCurveTo(x(.78), -4, x(.9), -2, x(1), 0);
    c.closePath(); c.fill();
  } finally { c.restore(); }
};

const paper: Draw = (c, s) => {
  const points = perimeter(s.width, s.height, s.radius, 7);
  c.save();
  try {
    keepFoldEdge(c, s);
    c.beginPath();
    points.forEach(([x, y], i) => {
      const px = x + (hash(i * 3.91) - .5) * .65, py = y + (hash(i * 5.3 + 19) - .5) * .65;
      if (i) c.lineTo(px, py); else c.moveTo(px, py);
    });
    c.closePath(); c.strokeStyle = s.dark ? 'rgba(221,202,164,.28)' : 'rgba(84,70,46,.30)';
    c.lineWidth = .8; c.lineJoin = 'round'; c.lineCap = 'round'; c.stroke();
  } finally { c.restore(); }
};

const materials: Partial<Record<BodyId, Draw>> = { yarn, fluff, tomato, cloud, paper };
export const BUILTIN_BUBBLES: Record<BodyId, MascotBubbleDesign> = Object.fromEntries(
  (Object.keys(palette) as BodyId[]).map(id => [id, {
    tone: scheme => { const p = palette[id], index = scheme === 'dark' ? 1 : 0; return { surface: p.surface[index], text: p.text[index] }; },
    ...(materials[id] ? { draw: materials[id] } : {}),
  } satisfies MascotBubbleDesign]),
) as Record<BodyId, MascotBubbleDesign>;
