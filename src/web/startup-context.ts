import { parseContentIdentity, type ContentIdentity } from '../content-identity';
import { parseWorkaSource, validDesktopTarget, type WorkaSource } from '../worka-source-contract';
import type { WorkbenchBootstrap } from '../workbench-bootstrap';

export const STARTUP_CONTEXT_KEY = 'worka:startup-context:v1';
export interface RecoveryContext {
  version: 1;
  identity: ContentIdentity;
  source: WorkaSource;
  origin: string;
  desktopId?: string;
  connectionId?: string;
  profileKey?: string;
  hash?: string;
  canvasMode?: 'dom';
}
export interface SavedStartupContext extends RecoveryContext {
  session?: number;
  remoteOwner: boolean;
}
declare global { interface Window { __WORKA_RECOVERY__?: RecoveryContext } }
type Storage = Pick<globalThis.Storage, 'getItem' | 'setItem' | 'removeItem'>;
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
export const validRecoveryHash = (value: unknown): value is string => typeof value === 'string' && value.length <= 4096
  && (value === '' || value.startsWith('#')) && !/[\u0000-\u001f]/.test(value);

/** Rebuild the allowlist instead of spreading a response: tokens and direct
 * transport credentials can never become persistent startup metadata. */
export function parseRecoveryContext(value: unknown, expectedOrigin?: string): RecoveryContext | undefined {
  if (!record(value) || value.version !== 1) return;
  const identity = parseContentIdentity(value.identity), source = parseWorkaSource(value.source);
  if (!identity || !source || source.id !== identity.sourceId || typeof value.origin !== 'string') return;
  let origin: URL;
  try { origin = new URL(value.origin); } catch { return; }
  if (!['http:', 'https:'].includes(origin.protocol) || origin.origin !== value.origin || origin.username || origin.password
    || expectedOrigin !== undefined && origin.origin !== expectedOrigin) return;
  return { version: 1, identity, source, origin: origin.origin,
    ...(validDesktopTarget(value.desktopId) ? { desktopId: value.desktopId } : {}),
    ...(validDesktopTarget(value.connectionId) ? { connectionId: value.connectionId } : {}),
    ...(validDesktopTarget(value.profileKey) ? { profileKey: value.profileKey } : {}),
    ...(value.canvasMode === 'dom' ? { canvasMode: value.canvasMode } : {}),
    ...(validRecoveryHash(value.hash) ? { hash: value.hash } : {}),
  };
}
export function startupContext(bootstrap: WorkbenchBootstrap, origin: string, desktopId?: string, connectionId?: string): SavedStartupContext | undefined {
  const context = parseRecoveryContext({ version: 1, identity: bootstrap.contentIdentity, source: bootstrap.source, origin,
    desktopId, connectionId, profileKey: bootstrap.workbench.profileKey }, origin);
  return context ? { ...context, remoteOwner: bootstrap.workbench.remoteOwner === true,
    ...(bootstrap.workbench.session === 1 ? { session: 1 } : {}) } : undefined;
}
export function readStartupContext(storage: Storage, origin: string): SavedStartupContext | undefined {
  try {
    const raw: unknown = JSON.parse(storage.getItem(STARTUP_CONTEXT_KEY) ?? 'null');
    const context = parseRecoveryContext(raw, origin);
    if (!context || !record(raw)) return;
    return { ...context, remoteOwner: raw.remoteOwner === true,
      ...(raw.session === 1 ? { session: 1 } : {}) };
  } catch { return; }
}
export function saveStartupContext(storage: Storage, context: SavedStartupContext): void {
  const safe = parseRecoveryContext(context, context.origin);
  if (!safe) return;
  try { storage.setItem(STARTUP_CONTEXT_KEY, JSON.stringify({ ...safe, remoteOwner: context.remoteOwner === true,
    ...(context.session === 1 ? { session: 1 } : {}) })); } catch { /* Live use works without persistence. */ }
}
export function clearStartupContext(storage: Storage): void { try { storage.removeItem(STARTUP_CONTEXT_KEY); } catch {} }
export function sameContentIdentity(a: ContentIdentity | undefined, b: ContentIdentity | undefined) {
  return (!a && !b) || !!a && !!b && ['sourceId', 'instanceId', 'accountId', 'deviceId'].every(key => a[key as keyof ContentIdentity] === b[key as keyof ContentIdentity]);
}
