import { applyOps, diffJson, type JsonOp } from '../core/json-ops';
import type { JsonObject, StoreSnapshot } from './types';

/**
 * State crosses the host/worker boundary as a version the other side already
 * holds plus what changed. The host remembers which version each worker was
 * last given; the worker keeps that version privately and hands callers copies.
 * A worker that answers from a different version than the host assumed simply
 * asks again for the whole value, so a lost or reordered reply only costs one
 * full transfer.
 */
export type WireSnapshot =
  | StoreSnapshot<unknown>
  | { revision: string; updatedAt?: string; origin?: StoreSnapshot['origin']; unchanged: true }
  | { revision: string; updatedAt?: string; origin?: StoreSnapshot['origin']; base: string; ops: JsonOp[] }
  | { revision: string; updatedAt?: string; origin?: StoreSnapshot['origin']; applied: true };

type Held = { revision: string; updatedAt?: string; origin?: StoreSnapshot['origin']; value: unknown };

/** Host side: the last version per channel within one call or subscription owner. */
export class HostStateMirror {
  private readonly sent = new Map<string, Held>();
  private closed = false;

  /** An admitted conditional read holds this immutable base even if its owner closes. */
  baseline(channel: string, known: string | undefined): StoreSnapshot<unknown> | undefined {
    const value = this.closed ? undefined : this.sent.get(channel);
    return known !== undefined && value?.revision === known ? value : undefined;
  }

  /** Encode `snapshot` for a channel whose holder says it has `known`. */
  encode(channel: string, snapshot: StoreSnapshot<unknown>, known?: string): WireSnapshot {
    if (this.closed) return snapshot;
    const previous = this.sent.get(channel);
    this.sent.set(channel, { revision: snapshot.revision, updatedAt: snapshot.updatedAt, origin: snapshot.origin, value: snapshot.value });
    const meta = { revision: snapshot.revision, ...(snapshot.updatedAt === undefined ? {} : { updatedAt: snapshot.updatedAt }), ...(snapshot.origin ? { origin: snapshot.origin } : {}) };
    if (known !== undefined && known === snapshot.revision && previous?.revision === known) return { ...meta, unchanged: true };
    if (known !== undefined && previous?.revision === known) return { ...meta, base: known, ops: diffJson(previous.value, snapshot.value) };
    return snapshot;
  }

  /** The worker computed this version itself from an update it sent. */
  committed(channel: string, snapshot: StoreSnapshot<unknown>): WireSnapshot {
    if (!this.closed) this.sent.set(channel, { revision: snapshot.revision, updatedAt: snapshot.updatedAt, origin: snapshot.origin, value: snapshot.value });
    return { revision: snapshot.revision, ...(snapshot.updatedAt === undefined ? {} : { updatedAt: snapshot.updatedAt }), ...(snapshot.origin ? { origin: snapshot.origin } : {}), applied: true };
  }

  /** The version a channel was last given, for channels whose deliveries are ordered. */
  revision(channel: string): string | undefined { return this.sent.get(channel)?.revision; }
  forget(channel: string): void { this.sent.delete(channel); }
  clear(): void { this.sent.clear(); }
  /** End an owner permanently; a late in-flight read cannot retain a new version. */
  close(): void { this.closed = true; this.clear(); }
}

/** Raised when a reply is relative to a version this worker does not hold; the caller asks again for the full value. */
export class StaleStateError extends Error {}

/** Worker side: owner-scoped private versions, with independent copies for callers. */
export class WorkerStateCache {
  private readonly held = new Map<string, Held>();
  private closed = false;

  known(channel: string): string | undefined { return this.held.get(channel)?.revision; }

  /** An admitted read owns its decoding base until its reply, even after its call ends. */
  receiver(channel: string): { known?: string; accept: (wire: WireSnapshot) => StoreSnapshot<unknown> } {
    const base = this.held.get(channel);
    return { known: base?.revision, accept: wire => this.accept(channel, wire, base) };
  }

  /** Absorb a host reply and return a snapshot the caller owns. */
  accept(channel: string, wire: WireSnapshot, pendingBase?: Held): StoreSnapshot<unknown> {
    const current = this.held.get(channel) ?? (this.closed ? pendingBase : undefined);
    // A trial run's snapshot is not a stored version: hand it over with its markers, keep nothing.
    if ('value' in wire && (wire as { dryRun?: unknown }).dryRun === true) return wire;
    let next: Held;
    if ('value' in wire) next = { revision: wire.revision, updatedAt: wire.updatedAt, origin: wire.origin, value: wire.value };
    else if ('unchanged' in wire) {
      if (current?.revision !== wire.revision) throw this.stale(channel);
      next = { ...current, updatedAt: wire.updatedAt ?? current.updatedAt, origin: wire.origin ?? current.origin };
    } else if ('ops' in wire) {
      if (current?.revision !== wire.base) throw this.stale(channel);
      next = { revision: wire.revision, updatedAt: wire.updatedAt, origin: wire.origin, value: applyOps(current.value, wire.ops) };
    } else throw this.stale(channel);
    if (!this.closed) this.held.set(channel, next);
    return owned(next);
  }

  /**
   * Prepare an update against the held base: the request carries only what
   * `{...base, ...patch}` changes. Returns undefined when the base is not held.
   */
  prepare(channel: string, baseRevision: string, patch: Partial<JsonObject>): { ops: JsonOp[]; value: JsonObject } | undefined {
    const current = this.held.get(channel);
    if (current?.revision !== baseRevision || !isObject(current.value)) return undefined;
    // The same JSON semantics the host applies: undefined fields vanish, later mutations of `patch` cannot leak in.
    const value = { ...current.value, ...(JSON.parse(JSON.stringify(patch)) as JsonObject) };
    return { ops: diffJson(current.value, value), value };
  }

  /** Prepare an exact replacement, including deleted keys and non-object roots. */
  prepareReplacement(channel: string, baseRevision: string, replacement: unknown): { ops: JsonOp[]; value: unknown } {
    // Match the wire's JSON semantics and detach before awaiting the host. Neither
    // caller mutations nor a rejected write may change the private held version.
    const value: unknown = JSON.parse(JSON.stringify(replacement));
    const current = this.held.get(channel);
    const root: JsonOp[] = [{ path: [], value }];
    if (current?.revision !== baseRevision) return { ops: root, value };
    const ops = diffJson(current.value, value);
    // Path application uses ordinary JS property assignment. Keep special keys
    // inside an opaque root value rather than traversing a prototype-sensitive path.
    if (ops.some(op => op.path.some(key => key === '__proto__' || key === 'constructor' || key === 'prototype'))) return { ops: root, value };
    return { ops, value };
  }

  /** Record the version the host committed from a prepared update. */
  commit(channel: string, wire: WireSnapshot, value: unknown): StoreSnapshot<unknown> {
    if ('value' in wire) return this.accept(channel, wire);
    const next = { revision: wire.revision, updatedAt: wire.updatedAt, origin: wire.origin, value };
    if (!this.closed) this.held.set(channel, next);
    return owned(next);
  }

  forget(channel: string): void { this.held.delete(channel); }
  /** Call-owned caches stay empty even if an unawaited reply arrives later. */
  close(): void { this.closed = true; this.held.clear(); }

  private stale(channel: string): StaleStateError {
    this.held.delete(channel);
    return new StaleStateError('状态版本已变化，重新读取');
  }
}

/** Callers may edit what they read; the held version stays private. The copy is made only when `value` is used. */
function owned(held: Held): StoreSnapshot<unknown> {
  let copy: unknown, made = false;
  return Object.defineProperties({ revision: held.revision, ...(held.updatedAt === undefined ? {} : { updatedAt: held.updatedAt }), ...(held.origin ? { origin: held.origin } : {}) }, {
    value: { enumerable: true, get: () => { if (!made) { copy = structuredClone(held.value); made = true; } return copy; }, set: (next: unknown) => { copy = next; made = true; } },
  }) as StoreSnapshot<unknown>;
}

function isObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
