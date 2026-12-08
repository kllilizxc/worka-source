import type { ContentIdentity } from './content-identity';
import type { ResourceValue } from './resources/types';

/** Display records, never credentials or resumable transport cursors. Native
 * storage binds these records to its already verified source identity. */
export type WorkingSetIdentity = ContentIdentity;
export type WorkingSetKind = 'directory' | 'overview' | 'resource' | 'projection' | 'messages' | 'navigation' | 'draft' | 'pending-operation';
export interface WorkingSetKey {
  desktopId: string;
  kind: WorkingSetKind;
  schema: number;
  objectId?: string;
  query?: string;
  input?: ResourceValue;
}
export interface WorkingSetMetadata {
  id: string; owner: string; desktop: string; kind: WorkingSetKind;
  object?: string; bytes: number; touchedAt: number;
}
export interface WorkingSetEntry extends WorkingSetMetadata { format: 1; json: string; savedAt: number }
export interface WorkingSetMutation {
  put: WorkingSetEntry[];
  delete: Array<{ id: string; protected: boolean }>;
  touch: Array<{ id: string; touchedAt: number }>;
}

/** Runs the policy callback against current metadata and atomically commits its
 * result. A backend may rerun it after a concurrent writer wins. The callback
 * is synchronous and must not send requests or publish changes before commit. */
export interface WorkingSetBackend {
  read(id: string, protectedRecord: boolean): Promise<WorkingSetEntry | undefined>;
  mutate(build: (metadata: readonly WorkingSetMetadata[]) => WorkingSetMutation): Promise<void>;
  /** Read/transform one protected record in the same write transaction. The
   * callback may run again after a CAS conflict; undefined keeps the record. */
  updateProtected(id: string, build: (current: WorkingSetEntry | undefined) => WorkingSetEntry | undefined): Promise<WorkingSetEntry | undefined>;
}

export type NativeWorkingSetRequest = { version: 1 } & (
  | { method: 'workingSet.read'; id: string; protected: boolean }
  | { method: 'workingSet.snapshot' }
  | ({ method: 'workingSet.commit'; revision: string } & WorkingSetMutation)
);
export interface NativeWorkingSetBridge { postMessage(request: NativeWorkingSetRequest): Promise<unknown> }
export const isProtectedWorkingSetKind = (kind: WorkingSetKind) => kind === 'draft' || kind === 'pending-operation';

export function workingSetMetadata(entry: WorkingSetMetadata): WorkingSetMetadata {
  const { id, owner, desktop, kind, object, bytes, touchedAt } = entry;
  return { id, owner, desktop, kind, ...(object ? { object } : {}), bytes, touchedAt };
}

export function validWorkingSetMetadata(value: unknown): value is WorkingSetMetadata {
  if (!value || typeof value !== 'object') return false;
  const entry = value as WorkingSetMetadata;
  return typeof entry.id === 'string' && typeof entry.owner === 'string' && typeof entry.desktop === 'string'
    && (entry.object === undefined || typeof entry.object === 'string')
    && ['directory', 'overview', 'resource', 'projection', 'messages', 'navigation', 'draft', 'pending-operation'].includes(entry.kind)
    && Number.isSafeInteger(entry.bytes) && entry.bytes >= 0 && Number.isFinite(entry.touchedAt);
}
