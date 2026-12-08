import type { ResourceState, ResourceView } from './resource-client';
import { displayErrorCode } from '../resources/display-limits';
import { releaseSubscriptions } from './resource-subscriptions';

export interface StagedResourceState<T> extends ResourceState<T> {
  sections: Readonly<Record<string, ResourceState<unknown>>>;
}

function supersedesRead(current: ResourceState<unknown>, previous: ResourceState<unknown>) {
  // offline/connect/disconnect clone state without delivering a result. Those
  // transitions must not erase a failed explicit read or its Retry affordance.
  return current !== previous && (
    (current.value !== undefined && (current.value !== previous.value || (!current.stale && !current.error)))
    || (current.error !== undefined && current.error !== previous.error)
  );
}

function sameResourceState(a: ResourceState<unknown> | undefined, b: ResourceState<unknown>) {
  return Boolean(a && Object.is(a.value, b.value) && Object.is(a.error, b.error)
    && a.errorCode === b.errorCode && a.loading === b.loading && a.stale === b.stale);
}

/** A desktop can become usable before its secondary panels finish loading.
 * Required sections publish first; unavailable secondary sections stay unknown.
 */
export class StagedResource<T> implements ResourceView<T> {
  private state: StagedResourceState<T> = { loading: true, stale: true, sections: {} };
  private listeners = new Set<() => void>();
  private partStops = new Map<string, () => void>();
  private requiredSubscribed = false;
  private secondarySubscribed = false;
  private subscriptionErrors = new Map<string, unknown>();
  private lastValues = new Map<string, unknown>();
  private reads = new Map<string, { source: ResourceState<unknown>; error?: unknown; loading: boolean }>();
  private queued?: object;
  private valueBytes: number | undefined = 0;
  private bytesValues: Record<string, unknown> = {};
  private pending = 0;
  private secondaryTimer?: ReturnType<typeof setTimeout>;
  private secondaryStarted = false;
  constructor(
    private readonly parts: Record<string, ResourceView<unknown>>,
    private readonly required: readonly string[],
    private readonly project: (values: Record<string, unknown>) => T,
    private readonly touched = () => {},
  ) {}
  get = () => this.state;
  retained() { return this.listeners.size > 0 || this.pending > 0; }
  bytes() { return this.valueBytes ??= JSON.stringify(this.bytesValues).length * 2; }
  discard() {
    if (this.retained()) return;
    this.queued = undefined;
    this.lastValues.clear(); this.reads.clear(); this.subscriptionErrors.clear(); this.valueBytes = 0; this.bytesValues = {};
    this.state = { loading: true, stale: true, sections: {} };
  }
  /** Retarget one dynamic part (such as the active session parameter) without
   * tearing down and re-admitting every other resource on the desktop. */
  replacePart(key: string, next: ResourceView<unknown>) {
    if (this.parts[key] === next) return;
    const previousStop = this.partStops.get(key);
    this.parts[key] = next;
    const active = this.listeners.size > 0 && (this.required.includes(key) ? this.requiredSubscribed : this.secondarySubscribed);
    if (previousStop) {
      this.partStops.delete(key);
      previousStop();
    }
    if (!active) return;
    try {
      this.partStops.set(key, next.subscribe(this.update));
      this.subscriptionErrors.delete(key);
    } catch (error) {
      this.subscriptionErrors.set(key, error);
    } finally {
      this.update();
    }
  }
  private collect() {
    const previousSections = this.state.sections;
    const nextSections: Record<string, ResourceState<unknown>> = {};
    let sectionsChanged = false;
    let valuesChanged = false;
    const values: Record<string, unknown> = {};
    for (const [key, part] of Object.entries(this.parts)) {
      const source = part.get();
      if (source.value !== undefined) this.lastValues.set(key, source.value);
      const value = this.lastValues.get(key);
      if (!Object.is(value, this.bytesValues[key])) valuesChanged = true;
      const read = this.reads.get(key);
      // A newer stream result wins over an older explicit read failure.
      if (read && !read.loading && supersedesRead(source, read.source)) this.reads.delete(key);
      const currentRead = this.reads.get(key);
      const error = this.subscriptionErrors.get(key) ?? currentRead?.error ?? source.error;
      const errorCode = error !== undefined && error === source.error ? source.errorCode : displayErrorCode(error);
      const candidate: ResourceState<unknown> = {
        ...(value === undefined ? {} : { value }),
        ...(error ? { error } : {}),
        ...(errorCode ? { errorCode } : {}),
        loading: currentRead?.loading ?? (!error && (value === undefined || source.loading)),
        stale: source.stale || source.value === undefined || Boolean(error) || Boolean(currentRead?.loading),
      };
      const prior = previousSections[key];
      if (sameResourceState(prior, candidate)) {
        nextSections[key] = prior!;
      } else {
        nextSections[key] = candidate;
        sectionsChanged = true;
      }
      if (value !== undefined) values[key] = value;
    }
    if (!sectionsChanged && Object.keys(previousSections).length !== Object.keys(nextSections).length) {
      sectionsChanged = true;
    }
    const sections = sectionsChanged ? nextSections : previousSections;
    const required = this.required.map(key => sections[key]);
    const ready = required.every(section => section.value !== undefined);
    const failed = required.find(section => section.error);
    // Loading, stale and error updates belong to the section state. Rebuilding
    // the desktop's joined note/session data is only necessary for new values.
    const nextState: StagedResourceState<T> = {
      ...(ready ? { value: valuesChanged || this.state.value === undefined ? this.project(values) : this.state.value } : {}),
      loading: !ready && !failed,
      stale: required.some(section => section.stale),
      ...(failed ? { error: failed.error } : {}),
      ...(failed?.errorCode ? { errorCode: failed.errorCode } : {}),
      sections,
    };
    if (sectionsChanged || !sameResourceState(this.state, nextState)) this.state = nextState;
    // Include last-good data even if a required section has not arrived yet.
    // Computed lazily in bytes() when ResourceCache inspects idle entries.
    if (valuesChanged) {
      this.bytesValues = values;
      this.valueBytes = undefined;
    }
  }
  private update = () => {
    if (this.queued) return;
    const queued = this.queued = {};
    queueMicrotask(() => {
      if (this.queued !== queued) return;
      this.queued = undefined;
      this.collect();
      for (const listener of this.listeners) listener();
      this.touched();
      // Admit secondary work after the first usable publication. Do not add it
      // to the initial server subscription batch or retain a disposed desktop.
      if (this.state.value !== undefined && this.requiredSubscribed && this.listeners.size > 0 && !this.secondaryStarted && !this.secondaryTimer) {
        this.secondaryTimer = setTimeout(() => {
          this.secondaryTimer = undefined;
          if (!this.listeners.size) return;
          this.startSecondary();
        }, 0);
      }
    });
  };
  private subscribeParts(keys: readonly string[]) {
    const stops: (() => void)[] = [];
    const added: string[] = [];
    try {
      for (const key of keys) {
        if (this.partStops.has(key)) continue;
        const stop = this.parts[key].subscribe(this.update);
        stops.push(stop);
        added.push(key);
        this.partStops.set(key, stop);
      }
      for (const key of keys) this.subscriptionErrors.delete(key);
      return true;
    } catch (error) {
      // A group is either fully observed or fully released. Keep the composite
      // listener so its consumer receives an error and still owns cleanup/Retry.
      for (const key of added) this.partStops.delete(key);
      try { releaseSubscriptions(stops); }
      catch (cleanupError) { error = new AggregateError([error, cleanupError], 'Resource subscription setup failed'); }
      for (const key of keys) this.subscriptionErrors.set(key, error);
      return false;
    } finally { this.update(); }
  }
  private startSecondary() {
    if (this.secondarySubscribed) return;
    // One deferred attempt per subscription lifetime; failures wait for Retry.
    this.secondaryStarted = true;
    this.secondarySubscribed = this.subscribeParts(Object.keys(this.parts).filter(key => !this.required.includes(key)));
  }
  private ensureSubscribed(key: string) {
    if (!this.listeners.size) return;
    if (!this.requiredSubscribed) this.requiredSubscribed = this.subscribeParts(this.required);
    if (!this.requiredSubscribed) throw this.subscriptionErrors.get(this.required[0]);
    if (!this.required.includes(key) && !this.secondarySubscribed) this.startSecondary();
    if (this.subscriptionErrors.has(key)) throw this.subscriptionErrors.get(key);
  }
  subscribe = (listener: () => void) => {
    this.listeners.add(listener); this.touched();
    if (this.listeners.size === 1) {
      this.requiredSubscribed = this.subscribeParts(this.required);
    }
    // A cached composite may predate the parts' disconnect/reconnect states.
    // Publish current freshness before a subscriber can establish its baseline.
    this.collect();
    listener();
    return () => {
      this.listeners.delete(listener);
      if (!this.listeners.size) {
        if (this.secondaryTimer !== undefined) clearTimeout(this.secondaryTimer);
        this.secondaryTimer = undefined; this.secondaryStarted = false;
        const stops = [...this.partStops.values()];
        this.partStops.clear();
        this.requiredSubscribed = false;
        this.secondarySubscribed = false;
        this.queued = undefined;
        try { releaseSubscriptions(stops); } finally { this.queued = undefined; this.touched(); }
        return;
      }
      this.touched();
    };
  };
  async readSection(key: string, force = true, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const part = this.parts[key];
    if (!part) throw new Error(`Unknown resource section: ${key}`);
    this.ensureSubscribed(key);
    const read = { source: part.get(), loading: true };
    this.pending++; this.touched();
    this.reads.set(key, read); this.update();
    try { return await part.read(force, signal); }
    catch (error) {
      if (this.reads.get(key) === read && !signal?.aborted && !supersedesRead(part.get(), read.source)) {
        this.reads.set(key, { ...read, loading: false, error });
      }
      throw error;
    } finally {
      if (this.reads.get(key) === read) this.reads.delete(key);
      this.pending--; this.update(); this.touched();
    }
  }
  async read(force = false, signal?: AbortSignal): Promise<T> {
    signal?.throwIfAborted();
    if (this.required.length) this.ensureSubscribed(this.required[0]);
    // A secondary failure never makes a healthy canvas refresh fail.
    await Promise.all(this.required.map(key => this.readSection(key, force, signal)));
    this.collect();
    if (this.state.value === undefined) throw this.state.error ?? new Error('Desktop data is unavailable');
    return this.state.value;
  }
}
