import type { ComposerNextStep } from '../next-step-contract';

export const ACTIVE_USER_WINDOW_MS = 2 * 60_000;
export const PASSIVE_IGNORE_EXPOSURE_MS = 60 * 60_000;
export const EXPOSURE_TICK_MS = 30_000;

export interface ExposureClock {
  now(): number;
  isVisible(): boolean;
  isFocused(): boolean;
  setInterval(fn: () => void, ms: number): unknown;
  clearInterval(id: unknown): void;
}

export interface ExposureCallbacks {
  onShown(candidate: ComposerNextStep): void;
  onPassiveIgnore(candidate: ComposerNextStep): void;
}

interface CandidateExposureState {
  shownReported: boolean;
  ignoredReported: boolean;
  activeMs: number;
  lastSampleAt: number | null;
}

const isQueuedCandidate = (candidate: ComposerNextStep | null | undefined): candidate is ComposerNextStep =>
  Boolean(candidate && candidate.id.startsWith('suggestion:queue:'));

const candidateKey = (c: ComposerNextStep) => `${c.desktopId}\0${c.sessionId}\0${c.id}\0${c.token}`;

/**
 * Presence-gated exposure tracker for queued composer suggestions:
 * - Never counts background/unfocused/idle arrival (e.g. 03:00 Daydream) as shown.
 * - Accumulates passive-ignore time only while the page is visible AND the user
 *   has interacted within ACTIVE_USER_WINDOW_MS, pausing whenever away.
 */
export class RecommendationExposureTracker {
  private lastUserActivityAt: number;
  private current: ComposerNextStep | null = null;
  private rendered = false;
  private timer: unknown = null;
  private readonly states = new Map<string, CandidateExposureState>();

  constructor(
    private readonly callbacks: ExposureCallbacks,
    private readonly clock: ExposureClock,
  ) {
    this.lastUserActivityAt = clock.isVisible() && clock.isFocused() ? clock.now() : 0;
  }

  noteUserActivity(): void {
    if (!this.clock.isVisible()) return;
    this.lastUserActivityAt = this.clock.now();
    if (this.current && this.rendered) this.step();
  }

  noteVisibilityChange(): void {
    if (!this.clock.isVisible()) {
      if (this.current) {
        const state = this.states.get(candidateKey(this.current));
        if (state) state.lastSampleAt = null;
      }
      return;
    }
    if (this.clock.isFocused()) {
      this.lastUserActivityAt = this.clock.now();
    }
    if (this.current && this.rendered) this.step();
  }

  sync(candidate: ComposerNextStep | null | undefined, rendered: boolean): void {
    const activeCandidate = rendered && isQueuedCandidate(candidate) ? candidate : null;
    const prevKey = this.current ? candidateKey(this.current) : '';
    const nextKey = activeCandidate ? candidateKey(activeCandidate) : '';
    if (prevKey && prevKey !== nextKey) {
      const prevState = this.states.get(prevKey);
      if (prevState) prevState.lastSampleAt = null;
    }
    this.current = activeCandidate;
    this.rendered = Boolean(activeCandidate);
    if (!activeCandidate) {
      this.stopTimer();
      return;
    }
    if (this.states.size > 64 && !this.states.has(nextKey)) {
      const oldest = this.states.keys().next().value;
      if (oldest !== undefined) this.states.delete(oldest);
    }
    this.ensureTimer();
    this.step();
  }

  step(): void {
    const candidate = this.current;
    if (!candidate || !this.rendered) return;
    const key = candidateKey(candidate);
    let state = this.states.get(key);
    if (!state) {
      state = { shownReported: false, ignoredReported: false, activeMs: 0, lastSampleAt: null };
      this.states.set(key, state);
    }
    if (state.ignoredReported) {
      this.stopTimer();
      return;
    }
    const t = this.clock.now();
    const present = this.clock.isVisible()
      && this.lastUserActivityAt > 0
      && t - this.lastUserActivityAt >= 0
      && t - this.lastUserActivityAt <= ACTIVE_USER_WINDOW_MS;
    if (!present) {
      state.lastSampleAt = null;
      return;
    }
    if (!state.shownReported) {
      state.shownReported = true;
      state.lastSampleAt = t;
      this.callbacks.onShown(candidate);
      return;
    }
    if (state.lastSampleAt !== null && t > state.lastSampleAt) {
      state.activeMs += Math.min(t - state.lastSampleAt, EXPOSURE_TICK_MS * 2);
    }
    state.lastSampleAt = t;
    if (state.activeMs >= PASSIVE_IGNORE_EXPOSURE_MS && !state.ignoredReported) {
      state.ignoredReported = true;
      this.stopTimer();
      this.callbacks.onPassiveIgnore(candidate);
    }
  }

  dispose(): void {
    this.stopTimer();
    this.current = null;
    this.rendered = false;
  }

  private ensureTimer(): void {
    if (this.timer !== null) return;
    this.timer = this.clock.setInterval(() => this.step(), EXPOSURE_TICK_MS);
  }

  private stopTimer(): void {
    if (this.timer === null) return;
    this.clock.clearInterval(this.timer);
    this.timer = null;
  }
}
