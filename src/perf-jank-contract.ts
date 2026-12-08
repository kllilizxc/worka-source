export const PERF_JANK_SOURCES = ['loaf', 'worker', 'raf'] as const;
export type PerfJankSource = typeof PERF_JANK_SOURCES[number];

export const PERF_JANK_CLIENTS = ['electron', 'ios', 'browser'] as const;
export type PerfJankClient = typeof PERF_JANK_CLIENTS[number];

export const PERF_JANK_INTERACTIONS = ['pointerdown', 'pointermove', 'wheel', 'keydown', 'scroll', 'touch', 'none'] as const;
export type PerfJankInteraction = typeof PERF_JANK_INTERACTIONS[number];

export const PERF_JANK_TARGETS = ['desktop-canvas', 'note-card', 'note-detail', 'conversation', 'composer', 'sidebar', 'dialog', 'toolbar', 'other'] as const;
export type PerfJankTarget = typeof PERF_JANK_TARGETS[number];

export const PERF_JANK_MOTIONS = [
  'pan',
  'zoom',
  'inertia',
  'glide',
  'drag-card',
  'drag-group',
  'drag-bubble',
  'resize-group',
  'link-draw',
  'detail-transition',
  'chat-flight',
  'chat-switch',
  'chat-exit',
  'chat-wash',
  'chat-arrival',
  'world-pulse',
] as const;
export type PerfJankMotion = typeof PERF_JANK_MOTIONS[number];

export const PERF_JANK_WORKER_EVENTS = ['upload', 'backdrop', 'snapshot', 'chat-switch', 'detail', 'long-frame', 'card-colour-error'] as const;
export type PerfJankWorkerEventKind = typeof PERF_JANK_WORKER_EVENTS[number];

export const PERF_JANK_MAX_BATCH = 64;
export const PERF_JANK_MAX_BODY_BYTES = 32_768;

export interface PerfJankScript {
  invokerType: string;
  invoker: string;
  source: string;
  durationMs: number;
  pauseMs?: number;
  forcedStyleMs?: number;
}

export interface PerfJankWorkerEvent {
  kind: PerfJankWorkerEventKind;
  ms?: number;
  dtMs: number;
  detail?: string;
}

export interface PerfJankScene {
  cards?: number;
  iframes?: number;
  nodes?: number;
  dpr?: number;
  vw?: number;
  vh?: number;
}

export interface PerfJankEvent {
  ts: number;
  source: PerfJankSource;
  durationMs: number;
  blockingMs?: number;
  renderMs?: number;
  styleLayoutMs?: number;
  scriptMs?: number;
  refreshHz?: number;
  droppedFrames?: number;
  client: PerfJankClient;
  shellVersion?: string;
  interaction?: PerfJankInteraction;
  interactionAgeMs?: number;
  target?: PerfJankTarget;
  activeMotions?: PerfJankMotion[];
  workerEvents?: PerfJankWorkerEvent[];
  scripts?: PerfJankScript[];
  scene?: PerfJankScene;
}

export interface PerfJankRecord extends PerfJankEvent {
  at: string;
  remote: boolean;
}

const SOURCE_SET = new Set<string>(PERF_JANK_SOURCES);
const CLIENT_SET = new Set<string>(PERF_JANK_CLIENTS);
const INTERACTION_SET = new Set<string>(PERF_JANK_INTERACTIONS);
const TARGET_SET = new Set<string>(PERF_JANK_TARGETS);
const MOTION_SET = new Set<string>(PERF_JANK_MOTIONS);
const WORKER_EVENT_SET = new Set<string>(PERF_JANK_WORKER_EVENTS);

const SAFE_SHELL_VERSION = /^[a-f0-9]{8,64}$/;
const SAFE_INVOKER_TYPE = /^[a-z-]{1,32}$/;
const SAFE_INVOKER = /^[A-Za-z0-9_.$:#() -]{1,64}$/;
const SAFE_SCRIPT_SOURCE = /^[A-Za-z0-9._:@-]{1,80}$/;
const SAFE_WORKER_DETAIL = /^[A-Za-z0-9 ._:/-]{1,48}$/;

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function boundedNumber(value: unknown, min: number, max: number): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) return undefined;
  return round1(value);
}

function boundedInt(value: unknown, min: number, max: number): number | undefined {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) return undefined;
  return value;
}

/** Reduce a raw browser script URL to a basename plus optional position, stripping origins, paths and queries. */
export function sanitizeScriptSource(raw: string | undefined, charPos?: number): string {
  if (!raw) return 'inline';
  const stripped = raw.split(/[?#]/, 1)[0] ?? '';
  const base = stripped.slice(stripped.lastIndexOf('/') + 1).replace(/[^A-Za-z0-9._-]/g, '');
  if (!base) return 'inline';
  const suffix = typeof charPos === 'number' && Number.isFinite(charPos) && charPos >= 0 ? `@${Math.round(charPos)}` : '';
  return `${base.slice(0, 64)}${suffix}`.slice(0, 80);
}

/** Strip URLs/queries from a LoAF invoker string and keep only a bounded safe identifier. */
export function sanitizeScriptInvoker(raw: string | undefined): string {
  if (!raw) return 'unknown';
  const noUrl = raw.replace(/https?:\/\/\S+/g, 'url').replace(/\s+/g, ' ').trim();
  const safe = noUrl.replace(/[^A-Za-z0-9_.$:#() -]/g, '').slice(0, 64).trim();
  return safe || 'unknown';
}

function parseScript(value: unknown): PerfJankScript | undefined {
  if (!isObject(value)) return undefined;
  const invokerType = typeof value.invokerType === 'string' && SAFE_INVOKER_TYPE.test(value.invokerType) ? value.invokerType : undefined;
  const invoker = typeof value.invoker === 'string' && SAFE_INVOKER.test(value.invoker) ? value.invoker : undefined;
  const source = typeof value.source === 'string' && SAFE_SCRIPT_SOURCE.test(value.source) ? value.source : undefined;
  const durationMs = boundedNumber(value.durationMs, 0, 10_000);
  if (!invokerType || !invoker || !source || durationMs === undefined) return undefined;
  const pauseMs = value.pauseMs === undefined ? undefined : boundedNumber(value.pauseMs, 0, 10_000);
  const forcedStyleMs = value.forcedStyleMs === undefined ? undefined : boundedNumber(value.forcedStyleMs, 0, 10_000);
  if ((value.pauseMs !== undefined && pauseMs === undefined) || (value.forcedStyleMs !== undefined && forcedStyleMs === undefined)) return undefined;
  return {
    invokerType,
    invoker,
    source,
    durationMs,
    ...(pauseMs !== undefined ? { pauseMs } : {}),
    ...(forcedStyleMs !== undefined ? { forcedStyleMs } : {}),
  };
}

function parseWorkerEvent(value: unknown): PerfJankWorkerEvent | undefined {
  if (!isObject(value)) return undefined;
  if (typeof value.kind !== 'string' || !WORKER_EVENT_SET.has(value.kind)) return undefined;
  const dtMs = boundedNumber(value.dtMs, -2_000, 2_000);
  if (dtMs === undefined) return undefined;
  const ms = value.ms === undefined ? undefined : boundedNumber(value.ms, 0, 10_000);
  if (value.ms !== undefined && ms === undefined) return undefined;
  const detail = value.detail === undefined ? undefined
    : (typeof value.detail === 'string' && SAFE_WORKER_DETAIL.test(value.detail) ? value.detail : undefined);
  if (value.detail !== undefined && detail === undefined) return undefined;
  return {
    kind: value.kind as PerfJankWorkerEventKind,
    dtMs,
    ...(ms !== undefined ? { ms } : {}),
    ...(detail !== undefined ? { detail } : {}),
  };
}

function parseScene(value: unknown): PerfJankScene | undefined {
  if (!isObject(value)) return undefined;
  const scene: PerfJankScene = {};
  if (value.cards !== undefined) {
    const cards = boundedInt(value.cards, 0, 5_000);
    if (cards === undefined) return undefined;
    scene.cards = cards;
  }
  if (value.iframes !== undefined) {
    const iframes = boundedInt(value.iframes, 0, 512);
    if (iframes === undefined) return undefined;
    scene.iframes = iframes;
  }
  if (value.nodes !== undefined) {
    const nodes = boundedInt(value.nodes, 0, 200_000);
    if (nodes === undefined) return undefined;
    scene.nodes = nodes;
  }
  if (value.dpr !== undefined) {
    if (typeof value.dpr !== 'number' || !Number.isFinite(value.dpr) || value.dpr < 0.5 || value.dpr > 6) return undefined;
    scene.dpr = Math.round(value.dpr * 100) / 100;
  }
  if (value.vw !== undefined) {
    const vw = boundedInt(value.vw, 1, 16_384);
    if (vw === undefined) return undefined;
    scene.vw = vw;
  }
  if (value.vh !== undefined) {
    const vh = boundedInt(value.vh, 1, 16_384);
    if (vh === undefined) return undefined;
    scene.vh = vh;
  }
  return Object.keys(scene).length ? scene : undefined;
}

const ALLOWED_EVENT_KEYS = new Set([
  'ts', 'source', 'durationMs', 'blockingMs', 'renderMs', 'styleLayoutMs', 'scriptMs',
  'refreshHz', 'droppedFrames', 'client', 'shellVersion', 'interaction', 'interactionAgeMs',
  'target', 'activeMotions', 'workerEvents', 'scripts', 'scene',
]);

function parseEvent(value: unknown): PerfJankEvent | undefined {
  if (!isObject(value)) return undefined;
  for (const key of Object.keys(value)) {
    if (!ALLOWED_EVENT_KEYS.has(key)) return undefined;
  }
  const ts = boundedInt(value.ts, 1_577_836_800_000, 4_102_444_800_000);
  if (ts === undefined) return undefined;
  if (typeof value.source !== 'string' || !SOURCE_SET.has(value.source)) return undefined;
  const durationMs = boundedNumber(value.durationMs, 1, 10_000);
  if (durationMs === undefined) return undefined;
  if (typeof value.client !== 'string' || !CLIENT_SET.has(value.client)) return undefined;

  const event: PerfJankEvent = {
    ts,
    source: value.source as PerfJankSource,
    durationMs,
    client: value.client as PerfJankClient,
  };

  for (const field of ['blockingMs', 'renderMs', 'styleLayoutMs', 'scriptMs'] as const) {
    if (value[field] !== undefined) {
      const parsed = boundedNumber(value[field], 0, 10_000);
      if (parsed === undefined) return undefined;
      event[field] = parsed;
    }
  }
  if (value.refreshHz !== undefined) {
    const refreshHz = boundedInt(value.refreshHz, 24, 240);
    if (refreshHz === undefined) return undefined;
    event.refreshHz = refreshHz;
  }
  if (value.droppedFrames !== undefined) {
    const droppedFrames = boundedInt(value.droppedFrames, 1, 1_000);
    if (droppedFrames === undefined) return undefined;
    event.droppedFrames = droppedFrames;
  }
  if (value.shellVersion !== undefined) {
    if (typeof value.shellVersion !== 'string' || !SAFE_SHELL_VERSION.test(value.shellVersion)) return undefined;
    event.shellVersion = value.shellVersion;
  }
  if (value.interaction !== undefined) {
    if (typeof value.interaction !== 'string' || !INTERACTION_SET.has(value.interaction)) return undefined;
    event.interaction = value.interaction as PerfJankInteraction;
  }
  if (value.interactionAgeMs !== undefined) {
    const age = boundedInt(value.interactionAgeMs, 0, 30_000);
    if (age === undefined) return undefined;
    event.interactionAgeMs = age;
  }
  if (value.target !== undefined) {
    if (typeof value.target !== 'string' || !TARGET_SET.has(value.target)) return undefined;
    event.target = value.target as PerfJankTarget;
  }
  if (value.activeMotions !== undefined) {
    if (!Array.isArray(value.activeMotions) || value.activeMotions.length > 6) return undefined;
    const motions: PerfJankMotion[] = [];
    for (const item of value.activeMotions) {
      if (typeof item !== 'string' || !MOTION_SET.has(item)) return undefined;
      motions.push(item as PerfJankMotion);
    }
    if (motions.length) event.activeMotions = motions;
  }
  if (value.workerEvents !== undefined) {
    if (!Array.isArray(value.workerEvents) || value.workerEvents.length > 8) return undefined;
    const parsedEvents: PerfJankWorkerEvent[] = [];
    for (const item of value.workerEvents) {
      const parsed = parseWorkerEvent(item);
      if (!parsed) return undefined;
      parsedEvents.push(parsed);
    }
    if (parsedEvents.length) event.workerEvents = parsedEvents;
  }
  if (value.scripts !== undefined) {
    if (!Array.isArray(value.scripts) || value.scripts.length > 4) return undefined;
    const parsedScripts: PerfJankScript[] = [];
    for (const item of value.scripts) {
      const parsed = parseScript(item);
      if (!parsed) return undefined;
      parsedScripts.push(parsed);
    }
    if (parsedScripts.length) event.scripts = parsedScripts;
  }
  if (value.scene !== undefined) {
    const scene = parseScene(value.scene);
    if (!scene) return undefined;
    event.scene = scene;
  }
  return event;
}

/** Strict projection for frame-drop telemetry: rejects unknown fields, oversized batches and unsafe strings. */
export function parsePerfJankBatch(input: unknown): PerfJankEvent[] | undefined {
  if (!isObject(input)) return undefined;
  const keys = Object.keys(input);
  if (keys.length !== 1 || keys[0] !== 'events') return undefined;
  if (!Array.isArray(input.events) || input.events.length === 0 || input.events.length > PERF_JANK_MAX_BATCH) return undefined;
  const events: PerfJankEvent[] = [];
  for (const item of input.events) {
    const parsed = parseEvent(item);
    if (!parsed) return undefined;
    events.push(parsed);
  }
  return events;
}
