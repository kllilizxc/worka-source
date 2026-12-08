/**
 * A mascot pack: `manifest.json` (all data) plus `pack.js` (draw functions only).
 * The module exports `bodies` and `eyes`, each a record of `{ draw(ctx, state) }`
 * keyed by the manifest ids. It runs in a sandboxed worker with no network, DOM or
 * storage; everything the host needs synchronously (labels, tones, flags, send icons)
 * comes from the manifest.
 */
import { MASCOT_BUBBLE_OVERFLOW, sendIconMask, type MascotBubbleTone, type MascotColorScheme, type MascotSendIcon, type MascotTone } from './contract';
import { curveMascotEyes } from './head';

export interface MascotPackBubble {
  tone: Record<MascotColorScheme, MascotBubbleTone>;
  /** Declares bodies[id].bubble.draw in pack.js. Omitted keeps only the colours. */
  draw?: boolean;
}

export interface MascotPackBody {
  id: string;
  label: string;
  description: string;
  material: 'solid' | 'glass';
  ambient: boolean;
  reactive: boolean;
  tone: Record<MascotColorScheme, MascotTone>;
  send?: MascotSendIcon;
  bubble?: MascotPackBubble;
}

export interface MascotPackEyes {
  id: string;
  label: string;
  description: string;
  ambient: boolean;
}

export interface MascotPackForkOrigin {
  repository: string;
  commit: string;
  path?: string;
}

export interface MascotPackManifest {
  id: string;
  version: string;
  name: string;
  forkedFrom?: MascotPackForkOrigin;
  bodies: MascotPackBody[];
  eyes: MascotPackEyes[];
}

export interface MascotPackOrigin {
  repository: string;
  commit: string;
  ref: string;
  path: string;
  pinned: boolean;
  trackTags?: true;
}

/** An installed pack as the host lists it; `hash` addresses its immutable module. */
export interface MascotPackListing { manifest: MascotPackManifest; hash: string; origin?: MascotPackOrigin }

/** Worker code changes independently of pack.js, whose source hash is the path key. */
export const MASCOT_PACK_RUNTIME_VERSION = 3;
export const mascotPackWorkerUrl = ({ manifest, hash }: MascotPackListing): string =>
  `/workbench/mascot-packs/${manifest.id}/${hash}/worker.js?v=${MASCOT_PACK_RUNTIME_VERSION}`;

const PACK_ID = /^[a-z0-9][a-z0-9-]{1,39}$/;
const ENTRY_ID = /^[a-z0-9][a-z0-9-]{0,31}$/;
const VERSION = /^\d{1,4}\.\d{1,4}\.\d{1,4}(?:-[0-9a-z.-]{1,32})?$/i;
const HEX = /^#[0-9a-f]{6}$/i;
const MAX_ENTRIES = 32;

/** `pack:entry`: how a preference names a design from an installed pack. */
export const packRef = (packId: string, entryId: string) => `${packId}:${entryId}`;
export function parsePackRef(value: string): { packId: string; entryId: string } | undefined {
  const [packId, entryId, extra] = value.split(':');
  return extra === undefined && packId && entryId && PACK_ID.test(packId) && ENTRY_ID.test(entryId) ? { packId, entryId } : undefined;
}

const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const label = (value: unknown, max: number): string | undefined =>
  typeof value === 'string' && value.trim() && [...value.trim()].length <= max && !/[\u0000-\u001f<>]/.test(value) ? value.trim() : undefined;

function tone(value: unknown): MascotTone | undefined {
  if (!record(value)) return;
  const keys = ['ink', 'text', 'surface', 'accent', 'onAccent'] as const;
  if (!keys.every(key => typeof value[key] === 'string' && HEX.test(value[key] as string))) return;
  return Object.fromEntries(keys.map(key => [key, (value[key] as string).toLowerCase()])) as unknown as MascotTone;
}

function bubbleTone(value: unknown): MascotBubbleTone | undefined {
  if (!record(value) || typeof value.surface !== 'string' || !HEX.test(value.surface)
    || typeof value.text !== 'string' || !HEX.test(value.text)) return;
  return { surface: value.surface.toLowerCase(), text: value.text.toLowerCase() };
}

function unique<T extends { id: string }>(items: T[]): boolean { return new Set(items.map(item => item.id)).size === items.length; }

/** Validates an untrusted manifest. Returns the normalized manifest or the first problem found. */
export function parseMascotPackManifest(value: unknown): MascotPackManifest | Error {
  if (!record(value)) return new Error('manifest must be an object');
  const id = typeof value.id === 'string' && PACK_ID.test(value.id) ? value.id : undefined;
  if (!id) return new Error('id must be 2–40 lowercase letters, digits or dashes');
  if (typeof value.version !== 'string' || !VERSION.test(value.version)) return new Error('version must look like 1.0.0');
  const name = label(value.name, 40);
  if (!name) return new Error('name must be 1–40 characters');
  const rawBodies = Array.isArray(value.bodies) ? value.bodies : [], rawEyes = Array.isArray(value.eyes) ? value.eyes : [];
  if (!rawBodies.length && !rawEyes.length) return new Error('a pack needs at least one body or eyes');
  if (rawBodies.length > MAX_ENTRIES || rawEyes.length > MAX_ENTRIES) return new Error(`at most ${MAX_ENTRIES} bodies and ${MAX_ENTRIES} eyes`);
  const bodies: MascotPackBody[] = [];
  for (const item of rawBodies) {
    if (!record(item) || typeof item.id !== 'string' || !ENTRY_ID.test(item.id)) return new Error('body id must be 1–32 lowercase letters, digits or dashes');
    const bodyLabel = label(item.label, 20), description = label(item.description ?? item.label, 80);
    if (!bodyLabel || !description) return new Error(`body ${item.id}: label must be 1–20 characters`);
    if (!record(item.tone)) return new Error(`body ${item.id}: tone needs light and dark`);
    const light = tone(item.tone.light), dark = tone(item.tone.dark);
    if (!light || !dark) return new Error(`body ${item.id}: tone colours must be #rrggbb`);
    if (item.material !== undefined && item.material !== 'solid' && item.material !== 'glass') return new Error(`body ${item.id}: material is solid or glass`);
    let send: MascotSendIcon | undefined;
    if (item.send !== undefined) {
      const icon = record(item.send) && typeof item.send.path === 'string'
        ? { path: item.send.path, ...(typeof item.send.stroke === 'number' ? { stroke: item.send.stroke } : {}) } : undefined;
      if (!icon || !sendIconMask(icon)) return new Error(`body ${item.id}: send icon must be SVG path data`);
      send = icon;
    }
    let bubble: MascotPackBubble | undefined;
    if (item.bubble !== undefined) {
      const raw = item.bubble;
      if (!record(raw) || !record(raw.tone)) return new Error(`body ${item.id}: bubble tone needs light and dark`);
      const light = bubbleTone(raw.tone.light), dark = bubbleTone(raw.tone.dark);
      if (!light || !dark) return new Error(`body ${item.id}: bubble tone colours must be #rrggbb`);
      if (raw.draw !== undefined && typeof raw.draw !== 'boolean') return new Error(`body ${item.id}: bubble draw must be a boolean`);
      bubble = { tone: { light, dark }, ...(raw.draw === undefined ? {} : { draw: raw.draw }) };
    }
    bodies.push({ id: item.id, label: bodyLabel, description, material: item.material === 'glass' ? 'glass' : 'solid',
      ambient: item.ambient === true, reactive: item.reactive === true, tone: { light, dark }, ...(send ? { send } : {}), ...(bubble ? { bubble } : {}) });
  }
  const eyes: MascotPackEyes[] = [];
  for (const item of rawEyes) {
    if (!record(item) || typeof item.id !== 'string' || !ENTRY_ID.test(item.id)) return new Error('eyes id must be 1–32 lowercase letters, digits or dashes');
    const eyesLabel = label(item.label, 20), description = label(item.description ?? item.label, 80);
    if (!eyesLabel || !description) return new Error(`eyes ${item.id}: label must be 1–20 characters`);
    eyes.push({ id: item.id, label: eyesLabel, description, ambient: item.ambient === true });
  }
  if (!unique(bodies) || !unique(eyes)) return new Error('ids must be unique within bodies and within eyes');
  let forkedFrom: MascotPackForkOrigin | undefined;
  if (value.forkedFrom !== undefined) {
    const origin = value.forkedFrom;
    if (!record(origin) || typeof origin.repository !== 'string' || !/^https:\/\/[^\s/]+\/[\w.-]+\/[\w.-]+$/.test(origin.repository)
      || typeof origin.commit !== 'string' || !/^[a-f0-9]{40,64}$/i.test(origin.commit)
      || (origin.path !== undefined && (typeof origin.path !== 'string' || !origin.path || origin.path.startsWith('/') || origin.path.includes('\\') || origin.path.split('/').includes('..')))) {
      return new Error('forkedFrom must include a canonical HTTPS repository and commit');
    }
    forkedFrom = { repository: origin.repository, commit: origin.commit.toLowerCase(), ...(origin.path && origin.path !== '.' ? { path: origin.path } : {}) };
  }
  return { id, version: value.version, name, ...(forkedFrom ? { forkedFrom } : {}), bodies, eyes };
}

/** The script a pack's worker starts with. Served from the pack's own path, under a CSP
 * that allows scripts only from that path and no network at all. */
export const MASCOT_PACK_WORKER_SOURCE = `import * as pack from './pack.js';
const curveMascotEyes = ${curveMascotEyes.toString()};
const views = new Map();
const designs = { body: pack.bodies ?? {}, eyes: pack.eyes ?? {} };
const overflow = ${JSON.stringify(MASCOT_BUBBLE_OVERFLOW)};
self.onmessage = event => {
  const message = event.data;
  if (message.type === 'attach') { views.set(message.key, { canvas: message.canvas }); return; }
  if (message.type === 'detach') {
    const view = views.get(message.key);
    if (view) { view.canvas.width = view.canvas.height = 0; views.delete(message.key); }
    return;
  }
  if (message.type !== 'draw') return;
  const view = views.get(message.key);
  if (view) {
    const { canvas } = view;
    const ctx = view.ctx ??= canvas.getContext('2d', message.layer === 'eyes' ? { willReadFrequently: true } : undefined);
    if (canvas.width !== message.width) canvas.width = message.width;
    if (canvas.height !== message.height) canvas.height = message.height;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.setTransform(...message.transform);
    ctx.save();
    let failed = false;
    try {
      if (message.layer === 'bubble') {
        const s = message.state;
        if (s.path) {
          // The original fold owns the right edge; quiet material may extend elsewhere.
          const clip = new Path2D(s.path);
          clip.rect(-overflow.side, -overflow.top, Math.max(0, s.width - Math.max(s.radius, 24)) + overflow.side, s.height + overflow.top + overflow.bottom);
          ctx.clip(clip);
        }
        pack.bodies?.[message.id]?.bubble?.draw?.(ctx, s);
      } else designs[message.layer]?.[message.id]?.draw?.(ctx, message.state);
    } catch { failed = true; }
    finally { ctx.restore(); }
    if (!failed && message.layer === 'eyes' && message.curve) {
      try { view.curve = curveMascotEyes(ctx, message.curve, message.transform, view.curve); }
      catch { failed = true; }
    }
    if (failed) {
      // A partial material must not hide the host's readable fallback surface.
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, canvas.width, canvas.height);
    }
  }
  self.postMessage({ type: 'drawn', seq: message.seq });
};
self.postMessage({ type: 'ready' });
`;
