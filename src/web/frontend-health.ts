/** One page scheduler. It observes foreground responsiveness, never infers OOM. */
export const FRONTEND_HEALTH_POLICY = Object.freeze({ intervalMs: 5_000, graceMs: 10_000, missedProbes: 3, documentMs: 60_000, startupMs: 15_000 });
export type FrontendHealthTarget = {
  generation: string;
  /** Optional per-target pre-document download timeout; defaults to FRONTEND_HEALTH_POLICY.documentMs. */
  documentMs?: number;
  /** Protect an already running view; an unfinished startup still has a deadline. */
  allowAutomaticRecovery?(): boolean;
  active(): boolean;
  connected(): boolean;
  ping(probeId: string): void;
  renew?(): void;
  suspect(): void;
  /** A retained startup can still commit or be checked again after another foreground budget. */
  startupExpired(): 'retained' | void;
};
type Entry = FrontendHealthTarget & { ready: boolean; documentReceived: boolean; outstanding?: string; misses: number; activeSince?: number; graceUntil: number; startupElapsed: number; startupObservedAt: number; lastRenewed: number };

export class FrontendHealthScheduler {
  private entries = new Map<string, Entry>();
  private serial = 0;
  private lastTick?: number;
  private wasForeground = false;
  constructor(private now: () => number = Date.now) {}
  register(target: FrontendHealthTarget) {
    const now = this.now();
    const entry: Entry = { ...target, ready: false, documentReceived: false, misses: 0, graceUntil: now + FRONTEND_HEALTH_POLICY.graceMs, startupElapsed: 0, startupObservedAt: now, lastRenewed: now };
    this.entries.set(target.generation, entry);
    return () => { if (this.entries.get(target.generation) === entry) this.entries.delete(target.generation); };
  }
  documentLoaded(generation: string) {
    const entry = this.entries.get(generation);
    if (!entry || entry.ready || entry.documentReceived) return;
    entry.documentReceived = true; entry.startupElapsed = 0; entry.startupObservedAt = this.now();
  }
  ready(generation: string) {
    const entry = this.entries.get(generation);
    if (!entry) return;
    entry.ready = true; entry.misses = 0; entry.outstanding = undefined;
    entry.graceUntil = this.now() + FRONTEND_HEALTH_POLICY.graceMs;
  }
  pong(generation: string, probeId: string) {
    const entry = this.entries.get(generation);
    if (!entry || !entry.outstanding || entry.outstanding !== probeId) return false;
    entry.misses = 0; entry.outstanding = undefined;
    return true;
  }
  tick(foreground: boolean) {
    const now = this.now(), elapsed = this.lastTick === undefined ? 0 : now - this.lastTick;
    // A suspended or stalled parent cannot assign its missed time to children.
    const observedForeground = this.wasForeground && elapsed >= 0 && elapsed <= FRONTEND_HEALTH_POLICY.intervalMs * 2;
    this.lastTick = now; this.wasForeground = foreground;
    for (const entry of [...this.entries.values()]) {
      const active = entry.active();
      if (foreground && active && entry.connected() && now - entry.lastRenewed >= 30_000) { entry.lastRenewed = now; entry.renew?.(); }
      if (!entry.ready) {
        // Hiding ends an observed foreground slice, even between interval ticks.
        // Admission and document load may have started this phase partway through it.
        if (observedForeground && active) {
          entry.startupElapsed += Math.min(Math.max(0, now - entry.startupObservedAt), FRONTEND_HEALTH_POLICY.intervalMs);
        }
        entry.startupObservedAt = now;
        const deadline = entry.documentReceived ? FRONTEND_HEALTH_POLICY.startupMs : (entry.documentMs ?? FRONTEND_HEALTH_POLICY.documentMs);
        if (foreground && active && entry.startupElapsed >= deadline) {
          if (entry.startupExpired() === 'retained') entry.startupElapsed = 0;
          else if (this.entries.get(entry.generation) === entry) this.entries.delete(entry.generation);
          continue;
        }
      }
      if (!foreground || !observedForeground || !active
        || (entry.ready && (entry.allowAutomaticRecovery?.() === false || !entry.connected()))) {
        entry.outstanding = undefined; entry.misses = 0; entry.activeSince = undefined;
        entry.graceUntil = now + FRONTEND_HEALTH_POLICY.graceMs;
        continue;
      }
      if (entry.activeSince === undefined) { entry.activeSince = now; entry.graceUntil = now + FRONTEND_HEALTH_POLICY.graceMs; }
      if (!entry.ready || now < entry.graceUntil) continue;
      if (entry.outstanding && ++entry.misses >= FRONTEND_HEALTH_POLICY.missedProbes) {
        this.entries.delete(entry.generation); entry.suspect(); continue;
      }
      // Keep the probe id stable until acknowledged; late replies remain useful.
      entry.outstanding ??= `${entry.generation}:${++this.serial}`;
      entry.ping(entry.outstanding);
    }
  }
  get size() { return this.entries.size; }
}

let pageScheduler: FrontendHealthScheduler | undefined;
let pageTimer: ReturnType<typeof setInterval> | undefined;
export function frontendHealth() { return pageScheduler ??= new FrontendHealthScheduler(); }
function observePageVisibility() {
  frontendHealth().tick(document.visibilityState === 'visible');
}
export function observeFrontendHealth(target: FrontendHealthTarget) {
  const scheduler = frontendHealth();
  if (pageTimer === undefined) {
    observePageVisibility();
    pageTimer = setInterval(observePageVisibility, FRONTEND_HEALTH_POLICY.intervalMs);
    document.addEventListener('visibilitychange', observePageVisibility);
  }
  const release = scheduler.register(target);
  return () => {
    release();
    if (!scheduler.size && pageTimer !== undefined) {
      clearInterval(pageTimer);
      pageTimer = undefined;
      document.removeEventListener('visibilitychange', observePageVisibility);
    }
  };
}
