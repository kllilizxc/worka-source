import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { deflateSync } from 'node:zlib';
import { resolve } from 'node:path';
import { WorkaMark } from '../src/web/WorkaMark';
import theme from '../design/themes/light/theme.json';

// Rasterize the existing WorkaMark with light theme tokens into the iOS
// home-screen icon; do not redraw or recolor the mark here.

const SAMPLES = 4;
const MARK_RATIO = 780 / 1024;

type Color = [number, number, number];
type Shape =
  | {
      kind: 'rect';
      centerX: number; centerY: number; innerHalfW: number; innerHalfH: number; r: number;
      angle: number; cos: number; sin: number; cx: number; cy: number;
      minX: number; maxX: number; minY: number; maxY: number;
      color: Color; opacity: number;
    }
  | {
      kind: 'circle'; cx: number; cy: number; r: number; rSq: number;
      minX: number; maxX: number; minY: number; maxY: number;
      color: Color; opacity: number;
    };

function parseColor(value: string): Color {
  const token = value === 'currentColor' ? theme.tokens.foreground : value === 'var(--primary)' ? theme.tokens.primary : value;
  const match = /^#([0-9a-f]{6})$/i.exec(token);
  if (!match) throw new Error(`无法识别的图标颜色: ${value}`);
  const hex = match[1]!;
  return [parseInt(hex.slice(0, 2), 16), parseInt(hex.slice(2, 4), 16), parseInt(hex.slice(4, 6), 16)];
}

function attrs(tag: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const match of tag.matchAll(/([\w-]+)="([^"]*)"/g)) out[match[1]!] = match[2]!;
  return out;
}

function parseShapes(svg: string): Shape[] {
  const shapes: Shape[] = [];
  for (const match of svg.matchAll(/<(rect|circle)\b[^>]*>/g)) {
    const a = attrs(match[0]);
    const opacity = a.opacity === undefined ? 1 : Number(a.opacity);
    const color = parseColor(a.fill ?? '#000000');
    if (match[1] === 'circle') {
      const cx = Number(a.cx), cy = Number(a.cy), r = Number(a.r);
      shapes.push({
        kind: 'circle', cx, cy, r, rSq: r * r,
        minX: cx - r - 1e-6, maxX: cx + r + 1e-6, minY: cy - r - 1e-6, maxY: cy + r + 1e-6,
        color, opacity,
      });
    } else {
      const rotate = /rotate\(\s*(-?[\d.]+)[ ,]+(-?[\d.]+)[ ,]+(-?[\d.]+)\s*\)/.exec(a.transform ?? '');
      if (a.transform && !rotate) throw new Error(`无法解析的图标变换: ${a.transform}`);
      const x = Number(a.x), y = Number(a.y), w = Number(a.width), h = Number(a.height);
      const r = Math.min(Number(a.rx ?? 0), w / 2, h / 2);
      const angle = rotate ? Number(rotate[1]) : 0;
      const cx = rotate ? Number(rotate[2]) : 0;
      const cy = rotate ? Number(rotate[3]) : 0;
      const rad = (-angle * Math.PI) / 180;
      const cos = Math.cos(rad), sin = Math.sin(rad);
      const fwdCos = Math.cos((angle * Math.PI) / 180), fwdSin = Math.sin((angle * Math.PI) / 180);
      let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
      for (const [vx, vy] of [[x, y], [x + w, y], [x, y + h], [x + w, y + h]] as const) {
        const wx = angle === 0 ? vx : cx + (vx - cx) * fwdCos - (vy - cy) * fwdSin;
        const wy = angle === 0 ? vy : cy + (vx - cx) * fwdSin + (vy - cy) * fwdCos;
        if (wx < minX) minX = wx;
        if (wx > maxX) maxX = wx;
        if (wy < minY) minY = wy;
        if (wy > maxY) maxY = wy;
      }
      shapes.push({
        kind: 'rect',
        centerX: x + w / 2, centerY: y + h / 2, innerHalfW: w / 2 - r, innerHalfH: h / 2 - r, r,
        angle, cos, sin, cx, cy,
        minX: minX - 1e-6, maxX: maxX + 1e-6, minY: minY - 1e-6, maxY: maxY + 1e-6,
        color, opacity,
      });
    }
  }
  if (shapes.length === 0) throw new Error('WorkaMark 渲染结果中没有可栅格化的图形');
  return shapes;
}

function covers(shape: Shape, px: number, py: number): boolean {
  if (px < shape.minX || px > shape.maxX || py < shape.minY || py > shape.maxY) return false;
  if (shape.kind === 'circle') {
    const dx = px - shape.cx, dy = py - shape.cy;
    return dx * dx + dy * dy <= shape.rSq;
  }
  let lx = px, ly = py;
  if (shape.angle !== 0) {
    const dx = px - shape.cx, dy = py - shape.cy;
    lx = shape.cx + dx * shape.cos - dy * shape.sin;
    ly = shape.cy + dx * shape.sin + dy * shape.cos;
  }
  const qx = Math.abs(lx - shape.centerX) - shape.innerHalfW;
  const qy = Math.abs(ly - shape.centerY) - shape.innerHalfH;
  if (qx <= 0 && qy <= 0) return true;
  const mx = qx > 0 ? qx : 0;
  const my = qy > 0 ? qy : 0;
  return mx * mx + my * my <= shape.r * shape.r;
}

const CRC_TABLE = new Int32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c;
});

function crc32(buf: Buffer): number {
  let crc = -1;
  for (const byte of buf) crc = CRC_TABLE[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
  return (crc ^ -1) >>> 0;
}

function chunk(type: string, data: Buffer): Buffer {
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const out = Buffer.alloc(8 + body.length);
  out.writeUInt32BE(data.length, 0);
  body.copy(out, 4);
  out.writeUInt32BE(crc32(body), 4 + body.length);
  return out;
}

function encodePng(size: number, pixels: Uint8Array): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; ihdr[9] = 6;
  const raw = Buffer.alloc(size * (1 + size * 4));
  for (let y = 0; y < size; y++) {
    const row = y * (1 + size * 4);
    raw[row] = 0;
    Buffer.from(pixels.buffer, y * size * 4, size * 4).copy(raw, row + 1);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

export async function generateWebIcon(root: string, output = resolve(root, 'src/web/apple-touch-icon.png'), SIZE = 180) {
  const svg = renderToStaticMarkup(createElement(WorkaMark));
  const viewBox = /viewBox="0 0 ([\d.]+) ([\d.]+)"/.exec(svg);
  if (!viewBox) throw new Error('WorkaMark 缺少可用的 viewBox');
  const shapes = parseShapes(svg);
  const mark = SIZE * MARK_RATIO;
  const scale = mark / Number(viewBox[1]);
  const offset = (SIZE - mark) / 2;
  const paper = parseColor(theme.tokens.background);
  const pixels = new Uint8Array(SIZE * SIZE * 4);
  for (let y = 0; y < SIZE; y++) {
    for (let x = 0; x < SIZE; x++) {
      let r = 0, g = 0, b = 0;
      for (let sy = 0; sy < SAMPLES; sy++) {
        for (let sx = 0; sx < SAMPLES; sx++) {
          const px = (x + (sx + 0.5) / SAMPLES - offset) / scale;
          const py = (y + (sy + 0.5) / SAMPLES - offset) / scale;
          let cr = paper[0], cg = paper[1], cb = paper[2];
          for (const shape of shapes) {
            if (!covers(shape, px, py)) continue;
            cr = shape.color[0] * shape.opacity + cr * (1 - shape.opacity);
            cg = shape.color[1] * shape.opacity + cg * (1 - shape.opacity);
            cb = shape.color[2] * shape.opacity + cb * (1 - shape.opacity);
          }
          r += cr; g += cg; b += cb;
        }
      }
      const at = (y * SIZE + x) * 4;
      const total = SAMPLES * SAMPLES;
      pixels[at] = Math.round(r / total);
      pixels[at + 1] = Math.round(g / total);
      pixels[at + 2] = Math.round(b / total);
      pixels[at + 3] = 255;
    }
  }
  // Bun.write also invalidates the bundler's directory cache on first Windows builds.
  await Bun.write(output, encodePng(SIZE, pixels));
  console.log(`Web icon ready: ${output}`);
}

if (import.meta.main) await generateWebIcon(resolve(import.meta.dir, '..'));
