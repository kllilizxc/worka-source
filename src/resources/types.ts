/** Wire values are JSON. Resources are scoped by the host, never by an iframe-supplied identity. */
export type ResourceValue = null | boolean | number | string | ResourceValue[] | { [key: string]: ResourceValue };
export interface ResourceRequest { name: string; input: ResourceValue; /** Name in the calling note's saved config.connections. */ connection?: string; /** Parent-owned managed display admission. Control resources have their own contract. */ displayContract?: 1; /** Parent-owned attribution, separate from access scope. */ displayNoteId?: string }
export interface ResourceScope { workspace: string; access: string; noteId?: string; /** Host-resolved saved connection, identical to caller.providerConnection. */ providerConnection?: import('../runtime/types').RuntimeCaller['providerConnection']; /** Host-derived query provenance; never accepted from resource input. */ caller?: import('../runtime/types').RuntimeCaller; /** Browser device of the channel; recorded only. */ device?: string; /** Host-bound browser page; never an authorization identity. */ displayPage?: string; displayContract?: 1; /** Parent-owned attribution, separate from access scope. */ displayNoteId?: string }
export type CommittedVersions = Record<string, { epoch: string; version: number }>;
/** A subscription named a channel the host no longer holds: its lease ran out while the
 * stream was away, or the host restarted. The browser opens a new stream instead of failing. */
export const RESOURCE_CHANNEL_EXPIRED = 'Resource channel expired; reconnect';
export interface ResourceSnapshot<T = ResourceValue> {
  key: string;
  epoch: string;
  version: number;
  data?: T;
  stale: boolean;
  error?: string;
  /** Stable machine-readable cause for display-capacity/JSON-size failures; views localize from this, never from `error` text. */
  errorCode?: string;
}
/** The note a read is made for, resolved by the host. Providers never reach into host storage for it. */
export interface ResourceNote {
  id: string;
  name: string;
  codeVersion: string | null;
  archived: boolean;
  paused: boolean;
  /** Not archived, not a draft, and not paused. */
  runnable: boolean;
  /** This note's saved config; empty when none is saved. */
  config: { [key: string]: ResourceValue };
}
export interface ResourceContext {
  signal: AbortSignal;
  scope: ResourceScope;
  /** Same-provider dependencies inherit the connection; aliases are selected at the note runtime boundary. */
  read<T extends ResourceValue = ResourceValue>(request: ResourceRequest): Promise<T>;
  /** The calling note, when the read is made for one. Changes to it refresh the resource. */
  note(): Promise<ResourceNote | undefined>;
}
export type ResourceDisposer = () => void | Promise<void>;
/** Explicit, per-resource permission to compute a local projection inside a note query.
 * Both callbacks must stay local: no remote network, login, ingestion or business writes.
 * A provider may read its own already-running loopback service if the endpoint
 * is read-only and the real caller is authorized; it must never start the service.
 * This is a trusted provider contract, not an I/O sandbox. */
export interface ResourceQuery<I extends ResourceValue = ResourceValue, O extends ResourceValue = ResourceValue> {
  load(input: I, context: ResourceContext): Promise<O>;
  /** Local invalidation only. Attach before the first read; detach with the last consumer. */
  subscribe?(input: I, invalidate: (error?: unknown) => void, context: Omit<ResourceContext, 'read'>): ResourceDisposer | Promise<ResourceDisposer>;
}
export type ResourceCacheScope = 'caller' | 'note' | 'workspace';
export interface ResourceSnapshotStore {
  read(key: string): ResourceValue | undefined;
  write(key: string, value: ResourceValue): void;
  remove?(key: string): void;
  close?(): Promise<void> | void;
}
export interface ResourceDefinition<I extends ResourceValue = ResourceValue, O extends ResourceValue = ResourceValue> {
  version: string;
  /** `owner`: only a note may read it, and `context.note()` is always that note. */
  access?: 'owner';
  /** Snapshot sharing scope; defaults to `caller` so per-caller authorization never leaks.
   * `note` shares across triggers, schedules and views of the same note; `workspace` shares public data. */
  cacheScope?: ResourceCacheScope;
  /** Retain the last valid JSON snapshot across host restarts and idle eviction as `stale: true`. */
  durable?: boolean;
  load(input: I, context: ResourceContext): Promise<O>;
  /** Query-safe local projection. Its dependencies must also declare `query`.
   * Uses a separate cache with the original caller/scope; never runs the ordinary load/refresh/poll. */
  query?: ResourceQuery<I, O>;
  /** Optional external ingestion, run by the host independently of the read-only projection. */
  refresh?(input: I, context: Omit<ResourceContext, 'read'>): Promise<void>;
  /** Trusted adapters only. Events invalidate; an error requests upstream reattachment with host backoff. */
  subscribe?(input: I, invalidate: (error?: unknown) => void, context: Omit<ResourceContext, 'read'>): ResourceDisposer | Promise<ResourceDisposer>;
  poll?: import('./polling').RetryPolicy & { intervalMs: number | ((input: I, value: O | undefined) => number) };
}
export function canonical(value: ResourceValue): string {
  if (value === null || typeof value !== 'object') {
    if (typeof value === 'number' && !Number.isFinite(value)) throw new Error('Resource parameters must be finite JSON');
    const text = JSON.stringify(value);
    if (text === undefined) throw new Error('Resource parameters must be JSON');
    return text;
  }
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) throw new Error('Resource parameters must be plain JSON');
  return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
}
