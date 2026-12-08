import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { RecordChange } from './types';
import type { QueryStamp, ReactiveChanges } from '../protocol';

type Capture = { reads?: Record<string, number>; writes: Record<string, number> };
export const dependencyKey = (...parts: unknown[]) => JSON.stringify(parts);

/** Dependency collection follows async reads; only durable commits advance versions. */
export class QueryDependencies {
  readonly epoch = randomUUID();
  private context = new AsyncLocalStorage<Capture>();
  private queryContext = new AsyncLocalStorage<boolean>();
  private listeners = new Set<(changes: ReactiveChanges) => void>();
  private delivery: Record<string, number> = {};
  private scheduled = false;
  private retained = new Map<string, number>();
  private captures = new Set<Capture>();
  private released = new Set<string>();
  private pruning = false;
  private schedulePrune() {
    if (this.pruning || !this.released.size) return;
    this.pruning = true;
    setImmediate(() => { this.pruning = false; this.prune(); });
  }
  /** Cached queries own their dependency versions; eviction releases that ownership. */
  retain(stamp: QueryStamp) {
    const keys = Object.keys(stamp.dependencies);
    for (const key of keys) { this.retained.set(key, (this.retained.get(key) ?? 0) + 1); this.released.delete(key); }
    let disposed = false;
    return () => {
      if (disposed) return; disposed = true;
      for (const key of keys) {
        const owners = this.retained.get(key)! - 1;
        if (owners) this.retained.set(key, owners);
        else { this.retained.delete(key); this.released.add(key); }
      }
      this.schedulePrune();
    };
  }
  private prune() {
    for (const key of this.released) {
      if ([...this.captures].some(capture => capture.reads && key in capture.reads)) continue;
      this.released.delete(key); this.versions.delete(key); delete this.delivery[key];
      // Reverse selectors have the same lifetime as their dependency version.
      // Keeping retired prefixes would scan every historical database query on
      // each write, even after the resource cache has evicted all of its data.
      if (!key.startsWith('["prefix",') && !key.startsWith('["index",')) continue;
      let parts: unknown[];
      try { parts = JSON.parse(key) as unknown[]; } catch { continue; }
      const [kind, table, selector] = parts;
      if (typeof table !== 'string' || typeof selector !== 'string') continue;
      if (kind === 'prefix') {
        const prefixes = this.prefixes.get(table);
        prefixes?.delete(selector);
        if (!prefixes?.size) this.prefixes.delete(table);
      } else if (kind === 'index') {
        const fields = this.indexes.get(table);
        const remaining = (fields?.get(selector) ?? 1) - 1;
        if (remaining) fields?.set(selector, remaining); else fields?.delete(selector);
        if (!fields?.size) this.indexes.delete(table);
      }
    }
  }
  /** Internal consistency fences are not query data dependencies. */
  untracked<T>(operation: () => T): T { return this.context.run({ writes: this.context.getStore()?.writes ?? {} }, operation); }
  readonlyQuery<T>(operation: () => T): T { return this.queryContext.run(true, operation); }
  assertWritable() { if (this.queryContext.getStore()) throw new Error('Resource queries cannot perform mutations'); }
  subscribe(listener: (changes: ReactiveChanges) => void) { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; }
  invalidate(key: string) { this.touch(key); }
  /** A removed resource cannot keep its serialized parameters alive indefinitely. */
  forgetResource(resourceKey: string) {
    const key = dependencyKey('resource', resourceKey);
    this.versions.delete(key); delete this.delivery[key];
  }
  inspect() { return {versionKeys:this.versions.size,pendingKeys:Object.keys(this.delivery).length}; }
  private versions = new Map<string, number>();
  private sequence = 0;
  private indexes = new Map<string, Map<string, number>>();
  private prefixes = new Map<string, Set<string>>();

  async capture<T>(read: boolean, operation: () => Promise<T>, transient = false) {
    const context: Capture = { ...(read ? { reads: {} } : {}), writes: {} };
    this.captures.add(context);
    try {
      const data = await this.context.run(context, operation);
      return { data, reactive: { epoch: this.epoch, changes: context.writes, ...(context.reads ? { dependencies: context.reads } : {}) } };
    } finally {
      this.captures.delete(context);
      if (transient) for (const key of Object.keys(context.reads ?? {})) if (!this.retained.has(key)) this.released.add(key);
      // The caller installs the returned stamp before retired keys are collected.
      this.schedulePrune();
    }
  }
  read(key: string) {
    const reads = this.context.getStore()?.reads;
    if (!reads) return;
    const version = this.versions.get(key) ?? 0;
    this.versions.set(key, version);
    // Keep the first version if a write interleaves with repeated reads.
    if (reads) reads[key] ??= version;
  }
  inherit(stamp: QueryStamp) {
    const reads = this.context.getStore()?.reads;
    if (reads) for (const [key, version] of Object.entries(stamp.dependencies)) reads[key] ??= version;
  }
  current(stamp: QueryStamp) {
    return stamp.epoch === this.epoch && Object.entries(stamp.dependencies).every(([key, version]) => (this.versions.get(key) ?? 0) === version);
  }
  private touch(key: string) {
    if (!this.versions.has(key)) return;
    const version = ++this.sequence;
    this.versions.set(key, version);
    this.delivery[key] = version;
    if (!this.scheduled) {
      this.scheduled = true;
      queueMicrotask(() => {
        this.scheduled = false;
        const changes = this.delivery; this.delivery = {};
        for (const listener of this.listeners) listener({ epoch: this.epoch, changes });
      });
    }
    const writes = this.context.getStore()?.writes;
    if (writes) writes[key] = version;
  }
  source(name: string) { this.touch(dependencyKey('source', name)); }
  existence(table: string, key: string) { this.read(dependencyKey('exists', table, key)); }
  record(table: string, key: string) { this.read(dependencyKey('record', table, key)); }
  collection(table: string) { this.read(dependencyKey('table', table)); }
  index(table: string, field: string, value: unknown) {
    if (!this.context.getStore()?.reads) return;
    const key = dependencyKey('index', table, field, value);
    if (!this.versions.has(key)) {
      let fields = this.indexes.get(table);
      if (!fields) this.indexes.set(table, fields = new Map());
      fields.set(field, (fields.get(field) ?? 0) + 1);
    }
    this.read(key);
  }
  prefix(table: string, prefix: string) {
    if (!this.context.getStore()?.reads) return;
    let prefixes = this.prefixes.get(table);
    if (!prefixes) this.prefixes.set(table, prefixes = new Set());
    prefixes.add(prefix);
    this.read(dependencyKey('prefix', table, prefix));
  }
  members(table: string) { this.read(dependencyKey('members', table)); }
  project<T>(table: string, key: string, value: T): T {
    if (!this.context.getStore()?.reads || !value || typeof value !== 'object') {
      this.record(table, key);
      return value;
    }
    return new Proxy(value as object, {
      get: (target, field, receiver) => {
        if (typeof field === 'string') this.read(dependencyKey('field', table, key, field));
        return Reflect.get(target, field, receiver);
      },
      ownKeys: target => { this.record(table, key); return Reflect.ownKeys(target); },
      has: (target, field) => { if (typeof field === 'string') this.read(dependencyKey('field', table, key, field)); return Reflect.has(target, field); },
    }) as T;
  }
  metadata<T extends object>(table: string, key: string, row: T): T {
    if (!this.context.getStore()?.reads) return row;
    return new Proxy(row, { get: (target, field, receiver) => {
      if (field === 'revision' || field === 'updatedAt' || field === 'createdAt') this.record(table, key);
      return Reflect.get(target, field, receiver);
    } });
  }
  /** `values` are the store's in-memory values, compared read-only; reading `.value` on a snapshot deep-copies it. */
  change(change: RecordChange, values?: { readonly before: unknown; readonly after: unknown }) {
    const before = values ? values.before : change.previous?.value;
    const after = values ? values.after : change.current?.value;
    // Camera persists a starting view; it is deliberately not live navigation.
    if (change.table === 'desktops' && before && after && typeof before === 'object' && typeof after === 'object') {
      const { camera: a, ...oldMetadata } = before as Record<string, unknown>;
      const { camera: b, ...newMetadata } = after as Record<string, unknown>;
      if (isDeepStrictEqual(oldMetadata, newMetadata)) return;
    }
    this.touch(dependencyKey('record', change.table, change.key));
    this.touch(dependencyKey('table', change.table));
    for (const prefix of this.prefixes.get(change.table) ?? [])
      if (change.key.startsWith(prefix)) this.touch(dependencyKey('prefix', change.table, prefix));
    if (!change.previous || !change.current) {
      this.touch(dependencyKey('members', change.table));
      this.touch(dependencyKey('exists', change.table, change.key));
    }
    const oldValue = before && typeof before === 'object' ? before as Record<string, unknown> : {};
    const newValue = after && typeof after === 'object' ? after as Record<string, unknown> : {};
    for (const field of new Set([...Object.keys(oldValue), ...Object.keys(newValue)])) {
      const fieldKey = dependencyKey('field', change.table, change.key, field);
      if (this.versions.has(fieldKey) && !isDeepStrictEqual(oldValue[field], newValue[field])) this.touch(fieldKey);

    }
    for (const field of this.indexes.get(change.table)?.keys() ?? [])
      for (const value of new Set([indexedValue(before, field), indexedValue(after, field)]))
        this.touch(dependencyKey('index', change.table, field, value));
  }
}

export function indexedValue(value: unknown, path: string): unknown {
  for (const part of path.split('.')) value = value && typeof value === 'object' ? (value as Record<string, unknown>)[part] : undefined;
  return value;
}
