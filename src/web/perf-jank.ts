import type {} from './desktop-api';
import { useEffect } from 'react';
import type { WorkbenchClient } from './api';
import type { WorkerPerfJank } from './desktop/canvas/protocol';
import {
  PERF_JANK_MAX_BATCH,
  sanitizeScriptInvoker,
  sanitizeScriptSource,
  type PerfJankClient,
  type PerfJankEvent,
  type PerfJankInteraction,
  type PerfJankScene,
  type PerfJankScript,
  type PerfJankTarget,
} from '../perf-jank-contract';

interface PerformanceScriptTimingLike {
  invoker?: string;
  invokerType?: string;
  sourceURL?: string;
  sourceCharPosition?: number;
  duration?: number;
  pauseDuration?: number;
  forcedStyleAndLayoutDuration?: number;
}

interface PerformanceLongAnimationFrameTimingLike extends PerformanceEntry {
  blockingDuration?: number;
  renderStart?: number;
  styleAndLayoutStart?: number;
  scripts?: readonly PerformanceScriptTimingLike[];
}

const FLUSH_INTERVAL_MS = 10_000;
const INTERACTION_WATCH_MS = 1_500;
const RESUME_GRACE_MS = 500;
const MAX_JANK_MS = 2_000;
const RATE_WINDOW_MS = 60_000;
const MAX_EVENTS_PER_MINUTE = 60;
const NODE_SAMPLE_INTERVAL_MS = 5_000;
const SHELL_VERSION_RE = /^[a-f0-9]{8,64}$/;

export function snapRefreshHz(medianFrameMs: number): number {
  if (medianFrameMs < 9.5) return 120;
  if (medianFrameMs < 12.5) return 90;
  if (medianFrameMs < 14.5) return 75;
  return 60;
}

export function jankThresholdMs(refreshHz: number): number {
  const budget = 1000 / Math.max(24, refreshHz);
  return Math.max(budget * 1.65, refreshHz >= 90 ? 14 : 26);
}

export function estimateDroppedFrames(durationMs: number, refreshHz: number): number {
  const budget = 1000 / Math.max(24, refreshHz);
  return Math.min(1_000, Math.max(1, Math.round(durationMs / budget) - 1));
}

export function detectClientShell(win: Window): PerfJankClient {
  if (win.workaDesktop || win.workaOwner?.client === 'desktop') return 'electron';
  if (win.workaOwner?.client === 'ios' || win.__WORKA_NATIVE_SHELL__) return 'ios';
  return 'browser';
}

export function classifyInteractionTarget(target: EventTarget | null, fallback: PerfJankTarget = 'other'): PerfJankTarget {
  if (!target || typeof (target as Element).closest !== 'function') return fallback;
  const el = target as Element;
  if (el.closest('dialog, [role="dialog"], .desktop-settings')) return 'dialog';
  if (el.closest('.native-conversation-composer, .native-conversation-composer-material, [data-conversation-region="composer"], [data-composer], textarea, [contenteditable="true"]')) return 'composer';
  if (el.closest('.native-conversation-popover, .desktop-chat-surface, .native-conversation-panel, .conversation-panel, [data-conversation-region="chat"], [data-worka-messages]')) return 'conversation';
  if (el.closest('.note-detail-layer, .note-detail-shell, .note-detail-modal, .note-frontend-host[data-mode="expanded"]')) return 'note-detail';
  if (el.closest('.desktop-card-surface, .note-card, [data-role="card"]')) return 'note-card';
  if (el.closest('.note-detail-toolbar, .desktop-chrome-surface, .workbench-toolbar, .camera-controls, header')) return 'toolbar';
  if (el.closest('.workbench-sidebar, aside, nav')) return 'sidebar';
  if (el.closest('.desktop-canvas, .desktop-picture-input, .canvas-board')) return 'desktop-canvas';
  return fallback;
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

export type PerfJankSender = (events: PerfJankEvent[]) => Promise<boolean> | boolean;

export class PerfJankMonitor {
  private readonly buffer: PerfJankEvent[] = [];
  private readonly rateTimestamps: number[] = [];
  private readonly cleanup: Array<() => void> = [];
  private refreshHz = 60;
  private hasLoaf = false;
  private ignoreUntil = 0;
  private lastInteraction: { kind: PerfJankInteraction; target: PerfJankTarget; at: number } | undefined;
  private watchUntil = 0;
  private watchFrame = 0;
  private watchLast = 0;
  private calibrateFrame = 0;
  private flushTimer: ReturnType<typeof setTimeout> | undefined;
  private idleHandle: number | undefined;
  private lastNodeCountAt = -Infinity;
  private cachedNodeCount: number | undefined;
  private lastScrollAt = -Infinity;
  private disposed = false;

  constructor(
    private readonly win: Window,
    private readonly doc: Document,
    private readonly send: PerfJankSender,
  ) {}

  start(): void {
    const perf = this.win.performance;
    const now = () => perf.now();
    this.ignoreUntil = now() + RESUME_GRACE_MS;

    const recordInteraction = (kind: PerfJankInteraction, event: Event, fallback: PerfJankTarget = 'other') => {
      const t = now();
      if (kind === 'scroll' && t - this.lastScrollAt < 200) return;
      if (kind === 'scroll') this.lastScrollAt = t;
      this.lastInteraction = { kind, target: classifyInteractionTarget(event.target, fallback), at: t };
      this.extendWatch(t);
    };

    const listen = (target: EventTarget, type: string, handler: EventListener, options?: AddEventListenerOptions) => {
      target.addEventListener(type, handler, options);
      this.cleanup.push(() => target.removeEventListener(type, handler, options));
    };

    const attachInteractionListeners = (doc: EventTarget, fallback: PerfJankTarget = 'other') => {
      listen(doc, 'pointerdown', event => recordInteraction('pointerdown', event, fallback), { capture: true, passive: true });
      listen(doc, 'wheel', event => recordInteraction('wheel', event, fallback), { capture: true, passive: true });
      listen(doc, 'keydown', event => recordInteraction('keydown', event, fallback), { capture: true, passive: true });
      listen(doc, 'touchstart', event => recordInteraction('touch', event, fallback), { capture: true, passive: true });
      listen(doc, 'scroll', event => recordInteraction('scroll', event, fallback), { capture: true, passive: true });
    };

    attachInteractionListeners(this.doc);

    const observedFrameDocs = new WeakSet<Document>();
    const bindConversationFrame = (node: unknown) => {
      if (!node || typeof (node as Element).matches !== 'function') return;
      const el = node as HTMLIFrameElement;
      if (!el.matches('iframe.native-conversation-frame')) return;
      try {
        const frameDoc = el.contentDocument;
        if (!frameDoc || observedFrameDocs.has(frameDoc)) return;
        observedFrameDocs.add(frameDoc);
        attachInteractionListeners(frameDoc, 'conversation');
      } catch {
        // Cross-origin or detached frames are ignored.
      }
    };
    if (typeof this.doc.querySelectorAll === 'function') {
      for (const frame of Array.from(this.doc.querySelectorAll('iframe.native-conversation-frame'))) {
        bindConversationFrame(frame);
      }
    }
    listen(this.doc, 'load', event => bindConversationFrame(event.target), { capture: true, passive: true });

    const onResume = () => {
      this.ignoreUntil = now() + RESUME_GRACE_MS;
      this.stopWatch();
    };
    listen(this.doc, 'visibilitychange', () => {
      if (this.doc.hidden) {
        this.stopWatch();
        this.flushNow();
      } else {
        onResume();
      }
    });
    listen(this.win, 'pageshow', onResume);
    listen(this.win, 'focus', onResume);
    listen(this.win, 'pagehide', () => {
      this.stopWatch();
      this.flushNow();
    });

    this.calibrateRefreshRate();
    this.installLoafObserver();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.stopWatch();
    if (this.calibrateFrame) {
      this.win.cancelAnimationFrame?.(this.calibrateFrame);
      this.calibrateFrame = 0;
    }
    this.cancelScheduledFlush();
    this.flushNow();
    while (this.cleanup.length) this.cleanup.pop()!();
  }

  recordWorkerSamples(samples: readonly WorkerPerfJank[]): void {
    if (this.disposed || this.doc.hidden || !samples.length) return;
    const t = this.win.performance.now();
    if (t < this.ignoreUntil) return;
    for (const sample of samples) {
      if (!Number.isFinite(sample.interval) || sample.interval <= 0 || sample.interval >= MAX_JANK_MS) continue;
      const hz = sample.refreshHz >= 24 && sample.refreshHz <= 240 ? Math.round(sample.refreshHz) : this.refreshHz;
      const interaction = this.currentInteraction(t);
      this.enqueue({
        ts: Math.round(sample.ts),
        source: 'worker',
        durationMs: round1(sample.interval),
        blockingMs: round1(Math.max(0, sample.cpu)),
        refreshHz: hz,
        droppedFrames: estimateDroppedFrames(sample.interval, hz),
        client: this.client(),
        ...(this.shellVersion() ? { shellVersion: this.shellVersion() } : {}),
        ...(interaction ?? {}),
        ...(sample.motions.length ? { activeMotions: sample.motions.slice(0, 6) } : {}),
        ...(sample.recentEvents.length ? { workerEvents: sample.recentEvents.slice(0, 8) } : {}),
        scene: this.sceneSnapshot(sample.cards),
      }, t);
    }
  }

  /** Exposed for deterministic tests. */
  ingestLoafEntry(entry: PerformanceLongAnimationFrameTimingLike): void {
    if (this.disposed || this.doc.hidden) return;
    const now = this.win.performance.now();
    const duration = entry.duration;
    if (!Number.isFinite(duration) || duration < 50 || duration >= MAX_JANK_MS) return;
    if (entry.startTime < this.ignoreUntil) return;

    const end = entry.startTime + duration;
    const blockingMs = typeof entry.blockingDuration === 'number' && Number.isFinite(entry.blockingDuration)
      ? round1(Math.max(0, entry.blockingDuration)) : undefined;
    const renderMs = typeof entry.renderStart === 'number' && entry.renderStart > 0
      ? round1(Math.max(0, end - entry.renderStart)) : undefined;
    const styleLayoutMs = typeof entry.styleAndLayoutStart === 'number' && entry.styleAndLayoutStart > 0
      ? round1(Math.max(0, end - entry.styleAndLayoutStart)) : undefined;

    let scriptMs = 0;
    const scripts: PerfJankScript[] = [];
    if (Array.isArray(entry.scripts)) {
      const sorted = [...entry.scripts]
        .filter(item => typeof item.duration === 'number' && Number.isFinite(item.duration) && item.duration >= 1)
        .sort((a, b) => (b.duration ?? 0) - (a.duration ?? 0));
      for (const item of sorted) scriptMs += item.duration ?? 0;
      for (const item of sorted.slice(0, 4)) {
        const invokerType = typeof item.invokerType === 'string' && /^[a-z-]{1,32}$/.test(item.invokerType)
          ? item.invokerType : 'other';
        const pauseMs = typeof item.pauseDuration === 'number' && item.pauseDuration > 0 ? round1(item.pauseDuration) : undefined;
        const forcedStyleMs = typeof item.forcedStyleAndLayoutDuration === 'number' && item.forcedStyleAndLayoutDuration > 0
          ? round1(item.forcedStyleAndLayoutDuration) : undefined;
        scripts.push({
          invokerType,
          invoker: sanitizeScriptInvoker(item.invoker),
          source: sanitizeScriptSource(item.sourceURL, item.sourceCharPosition),
          durationMs: round1(item.duration ?? 0),
          ...(pauseMs !== undefined ? { pauseMs } : {}),
          ...(forcedStyleMs !== undefined ? { forcedStyleMs } : {}),
        });
      }
    }

    const interaction = this.currentInteraction(entry.startTime);
    const ts = Math.round(this.win.performance.timeOrigin + entry.startTime);
    this.enqueue({
      ts,
      source: 'loaf',
      durationMs: round1(duration),
      ...(blockingMs !== undefined ? { blockingMs } : {}),
      ...(renderMs !== undefined ? { renderMs } : {}),
      ...(styleLayoutMs !== undefined ? { styleLayoutMs } : {}),
      ...(scriptMs > 0 ? { scriptMs: round1(Math.min(10_000, scriptMs)) } : {}),
      refreshHz: this.refreshHz,
      droppedFrames: estimateDroppedFrames(duration, this.refreshHz),
      client: this.client(),
      ...(this.shellVersion() ? { shellVersion: this.shellVersion() } : {}),
      ...(interaction ?? {}),
      ...(scripts.length ? { scripts } : {}),
      scene: this.sceneSnapshot(),
    }, now);
  }

  private installLoafObserver(): void {
    const Observer = (this.win as Window & typeof globalThis).PerformanceObserver;
    if (typeof Observer !== 'function') return;
    const supported = (Observer as unknown as { supportedEntryTypes?: readonly string[] }).supportedEntryTypes;
    if (!Array.isArray(supported) || !supported.includes('long-animation-frame')) return;
    try {
      const observer = new Observer((list: PerformanceObserverEntryList) => {
        for (const entry of list.getEntries()) {
          this.ingestLoafEntry(entry as PerformanceLongAnimationFrameTimingLike);
        }
      });
      observer.observe({ type: 'long-animation-frame', buffered: false } as PerformanceObserverInit);
      this.hasLoaf = true;
      this.cleanup.push(() => observer.disconnect());
    } catch {
      this.hasLoaf = false;
    }
  }

  private calibrateRefreshRate(): void {
    if (typeof this.win.requestAnimationFrame !== 'function') return;
    const samples: number[] = [];
    let last = 0;
    const step = (ts: number) => {
      this.calibrateFrame = 0;
      if (this.disposed) return;
      if (this.doc.hidden) return;
      if (last > 0) {
        const dt = ts - last;
        if (dt >= 4 && dt <= 25) samples.push(dt);
      }
      last = ts;
      if (samples.length >= 16) {
        samples.sort((a, b) => a - b);
        this.refreshHz = snapRefreshHz(samples[Math.floor(samples.length / 2)]!);
        return;
      }
      this.calibrateFrame = this.win.requestAnimationFrame(step);
    };
    this.calibrateFrame = this.win.requestAnimationFrame(step);
  }

  private extendWatch(now: number): void {
    if (this.disposed || this.doc.hidden || typeof this.win.requestAnimationFrame !== 'function') return;
    this.watchUntil = Math.max(this.watchUntil, now + INTERACTION_WATCH_MS);
    if (this.watchFrame) return;
    this.watchLast = 0;
    const tick = (frameTime: number) => {
      this.watchFrame = 0;
      if (this.disposed || this.doc.hidden) return;
      const current = this.win.performance.now();
      if (this.watchLast > 0) {
        const dt = frameTime - this.watchLast;
        const threshold = jankThresholdMs(this.refreshHz);
        // When LoAF is active, it captures >= 50ms frames with full script/layout attribution;
        // the interaction rAF watcher fills the sub-LoAF gap without double counting.
        const upperBound = this.hasLoaf ? 50 : MAX_JANK_MS;
        if (current >= this.ignoreUntil && dt >= threshold && dt < upperBound) {
          const interaction = this.currentInteraction(current);
          this.enqueue({
            ts: Math.round(this.win.performance.timeOrigin + frameTime),
            source: 'raf',
            durationMs: round1(dt),
            refreshHz: this.refreshHz,
            droppedFrames: estimateDroppedFrames(dt, this.refreshHz),
            client: this.client(),
            ...(this.shellVersion() ? { shellVersion: this.shellVersion() } : {}),
            ...(interaction ?? {}),
            scene: this.sceneSnapshot(),
          }, current);
        }
      }
      this.watchLast = frameTime;
      if (current < this.watchUntil) {
        this.watchFrame = this.win.requestAnimationFrame(tick);
      }
    };
    this.watchFrame = this.win.requestAnimationFrame(tick);
  }

  private stopWatch(): void {
    if (this.watchFrame) {
      this.win.cancelAnimationFrame?.(this.watchFrame);
      this.watchFrame = 0;
    }
    this.watchLast = 0;
    this.watchUntil = 0;
  }

  private currentInteraction(at: number): { interaction: PerfJankInteraction; interactionAgeMs: number; target: PerfJankTarget } | undefined {
    const last = this.lastInteraction;
    if (!last) return undefined;
    const age = Math.round(at - last.at);
    if (age < -100 || age > 30_000) return undefined;
    return { interaction: last.kind, interactionAgeMs: Math.max(0, age), target: last.target };
  }

  private client(): PerfJankClient {
    return detectClientShell(this.win);
  }

  private shellVersion(): string | undefined {
    const raw = this.doc.documentElement?.dataset?.workaShellVersion;
    return raw && SHELL_VERSION_RE.test(raw) ? raw : undefined;
  }

  private sceneSnapshot(cards?: number): PerfJankScene {
    const now = this.win.performance.now();
    if (now - this.lastNodeCountAt >= NODE_SAMPLE_INTERVAL_MS) {
      this.lastNodeCountAt = now;
      this.cachedNodeCount = Math.min(200_000, this.doc.getElementsByTagName('*').length);
    }
    const iframes = Math.min(512, this.doc.getElementsByTagName('iframe').length);
    const dpr = Math.min(6, Math.max(0.5, Math.round((this.win.devicePixelRatio || 1) * 100) / 100));
    const vw = Math.min(16_384, Math.max(1, Math.round(this.win.innerWidth || 1)));
    const vh = Math.min(16_384, Math.max(1, Math.round(this.win.innerHeight || 1)));
    return {
      ...(cards !== undefined ? { cards: Math.min(5_000, Math.max(0, Math.round(cards))) } : {}),
      iframes,
      ...(this.cachedNodeCount !== undefined ? { nodes: this.cachedNodeCount } : {}),
      dpr,
      vw,
      vh,
    };
  }

  private enqueue(event: PerfJankEvent, now: number): void {
    while (this.rateTimestamps.length && now - this.rateTimestamps[0]! > RATE_WINDOW_MS) {
      this.rateTimestamps.shift();
    }
    if (this.rateTimestamps.length >= MAX_EVENTS_PER_MINUTE) return;
    this.rateTimestamps.push(now);
    this.buffer.push(event);
    if (this.buffer.length > PERF_JANK_MAX_BATCH) this.buffer.shift();
    this.scheduleFlush();
  }

  private scheduleFlush(): void {
    if (this.flushTimer !== undefined || this.idleHandle !== undefined) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = undefined;
      if (this.disposed || !this.buffer.length) return;
      const ric = (this.win as Window & { requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number }).requestIdleCallback;
      if (typeof ric === 'function') {
        this.idleHandle = ric(() => {
          this.idleHandle = undefined;
          this.flushNow();
        }, { timeout: 2_000 });
      } else {
        this.flushNow();
      }
    }, FLUSH_INTERVAL_MS);
  }

  private cancelScheduledFlush(): void {
    if (this.flushTimer !== undefined) {
      clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
    }
    if (this.idleHandle !== undefined) {
      (this.win as Window & { cancelIdleCallback?: (id: number) => void }).cancelIdleCallback?.(this.idleHandle);
      this.idleHandle = undefined;
    }
  }

  flushNow(): void {
    this.cancelScheduledFlush();
    if (!this.buffer.length) return;
    const batch = this.buffer.splice(0, PERF_JANK_MAX_BATCH);
    try {
      void Promise.resolve(this.send(batch)).catch(() => {});
    } catch {
      // Diagnostics must never interfere with page execution.
    }
  }
}

let activeMonitor: PerfJankMonitor | undefined;

export function recordWorkerPerfJank(samples: readonly WorkerPerfJank[]): void {
  activeMonitor?.recordWorkerSamples(samples);
}

async function sendPerfJankBatch(client: WorkbenchClient, events: PerfJankEvent[]): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return false;
  try {
    const token = client.transport.token?.();
    const res = await client.transport.fetch('perf-jank', {
      method: 'POST',
      credentials: 'same-origin',
      cache: 'no-store',
      keepalive: true,
      headers: {
        'content-type': 'application/json',
        ...(token ? { 'x-workbench-token': token } : {}),
      },
      body: JSON.stringify({ events }),
    });
    return res.status === 204;
  } catch {
    return false;
  }
}

export function usePerfJankReporter(client: WorkbenchClient): void {
  useEffect(() => {
    if (typeof window === 'undefined' || typeof document === 'undefined') return;
    const monitor = new PerfJankMonitor(window, document, events => sendPerfJankBatch(client, events));
    activeMonitor = monitor;
    monitor.start();
    return () => {
      if (activeMonitor === monitor) activeMonitor = undefined;
      monitor.dispose();
    };
  }, [client]);
}
