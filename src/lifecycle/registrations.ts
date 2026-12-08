import { AdmissionOwner } from './admission-owner';

export type Disposer = () => void | Promise<void>;
export interface Availability { readonly available: boolean }
type Entry<T> = { value: T; owner: AdmissionOwner };

/** Exactly one authority, replaced only after its previous registration is revoked. */
export class SingleProvider<T> implements Availability {
  private entry?: Entry<T>;
  constructor(private readonly label: string) {}
  get available() { return this.entry !== undefined; }
  register(value: T): () => Promise<void> {
    if (this.entry) throw new Error(`Provider already registered: ${this.label}`);
    const entry = {value, owner: new AdmissionOwner(this.label)};
    this.entry = entry;
    return () => {
      if (this.entry === entry) this.entry = undefined;
      return entry.owner.close();
    };
  }
  call<R>(operation: (provider: T) => R | PromiseLike<R>, label = this.label): Promise<R> {
    const entry = this.entry;
    if (!entry) return Promise.reject(new Error(`Note capability unavailable: ${label}. Install or enable its note extension.`));
    return entry.owner.run(() => operation(entry.value));
  }
  optional<R>(operation: (provider: T) => R | PromiseLike<R>): Promise<R | undefined> {
    return this.entry ? this.call(operation) : Promise.resolve(undefined);
  }
}

/** Typed multicast, without event names. Each registration owns its own admission and drain. */
export class Subscribers<T> implements Availability {
  private readonly entries = new Set<Entry<T>>();
  constructor(private readonly label: string) {}
  get available() { return this.entries.size > 0; }
  get inFlightCount(): number {
    let total = 0;
    for (const entry of this.entries) total += entry.owner.inFlightCount;
    return total;
  }
  register(value: T): () => Promise<void> {
    const entry = {value, owner: new AdmissionOwner(this.label)};
    this.entries.add(entry);
    return () => { this.entries.delete(entry); return entry.owner.close(); };
  }
  /** Registration order, all observers attempted; report errors only after every observer settles. */
  async notify(operation: (subscriber: T) => void | PromiseLike<void>): Promise<void> {
    const failures: unknown[] = [];
    for (const entry of [...this.entries]) {
      try { await entry.owner.run(() => operation(entry.value)); }
      catch (error) { failures.push(error); }
    }
    if (failures.length) throw new AggregateError(failures, `${this.label} subscribers failed`);
  }
  /** Registration-order transformation; failure stops later projections and never publishes a partial result. */
  async reduce<R>(initial: R, operation: (subscriber: T, current: R) => R | PromiseLike<R>): Promise<R> {
    let result = initial;
    for (const entry of [...this.entries]) result = await entry.owner.run(() => operation(entry.value, result));
    return result;
  }
}

/** Own every acquired registration immediately; revoke all before awaiting any drain. */
export class RegistrationScope {
  private readonly releases: Disposer[] = [];
  private draining?: Promise<void>;
  private closing?: Promise<void>;
  constructor(private readonly label: string, private readonly finalize?: Disposer) {}
  add(release: Disposer): void {
    if (this.draining) throw new Error(`${this.label} registrations are closing`);
    this.releases.push(release);
  }
  beginClose = (): Promise<void> => {
    if (this.draining) return this.draining;
    const pending: Promise<void>[] = [];
    // Publish ownership before invoking a disposer which could reenter this scope.
    this.draining = Promise.resolve().then(async () => {
      const results = await Promise.allSettled(pending);
      const failures = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected');
      if (failures.length) throw new AggregateError(failures.map(result => result.reason), `${this.label} drainage failed`);
    });
    for (const release of this.releases.splice(0).reverse()) {
      try { pending.push(Promise.resolve(release())); }
      catch (error) { pending.push(Promise.reject(error)); }
    }
    return this.draining;
  };
  close = (): Promise<void> => {
    if (this.closing) return this.closing;
    let draining: Promise<void>;
    this.closing = Promise.resolve().then(async () => {
      const results = await Promise.allSettled([draining]);
      results.push(...await Promise.allSettled([Promise.resolve().then(this.finalize)]));
      const failures = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected');
      if (failures.length) throw new AggregateError(failures.map(result => result.reason), `${this.label} cleanup failed`);
    });
    draining = this.beginClose();
    return this.closing;
  };
}
