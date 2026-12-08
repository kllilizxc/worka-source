import { isTimeZone } from './time-zones.ts';
import { createHash } from 'node:crypto';

export interface ReminderPayload {
  instanceId: string;
  deviceId: string;
  noteId: string;
  capability: 'reminder.create.v1';
  scopeRevision: number;
  params: { title: string; dueAt: string; timeZone: string; listRef: string };
}

// Fixed field order, Unicode preserved, no normalization, no optional/null fields.
// JSON.stringify's escaping is part of v1; Swift implements the same string encoding.
export function canonicalPayload(value: ReminderPayload): string {
  return JSON.stringify({
    instanceId: value.instanceId, deviceId: value.deviceId, noteId: value.noteId,
    capability: value.capability, scopeRevision: value.scopeRevision,
    params: { title: value.params.title, dueAt: value.params.dueAt,
      timeZone: value.params.timeZone, listRef: value.params.listRef },
  });
}
export function payloadHash(value: ReminderPayload): string {
  return createHash('sha256').update(canonicalPayload(value), 'utf8').digest('hex');
}

export type ActionStatus = 'draft' | 'pending' | 'executing' | 'succeeded' |
  'rejected' | 'failed' | 'cancelled' | 'expired' | 'unknown';
export type ActionEvent = 'accept' | 'reject' | 'cancel' | 'expire' | 'start' |
  'saveSucceeded' | 'definitelyNotSaved' | 'uncertain';
// Evidence must be verified by the caller; this reducer does not grant authorization.
export function transition(state: ActionStatus, event: ActionEvent): ActionStatus {
  const transitions: Partial<Record<ActionStatus, Partial<Record<ActionEvent, ActionStatus>>>> = {
    draft: { accept: 'pending', reject: 'rejected', cancel: 'cancelled', expire: 'expired' },
    pending: { start: 'executing', cancel: 'cancelled', expire: 'expired' },
    executing: { saveSucceeded: 'succeeded', definitelyNotSaved: 'failed', uncertain: 'unknown' },
    unknown: { saveSucceeded: 'succeeded', definitelyNotSaved: 'failed', uncertain: 'unknown' },
    succeeded: { saveSucceeded: 'succeeded' },
    failed: { definitelyNotSaved: 'failed' },
  };
  const next = transitions[state]?.[event];
  if (!next) throw new Error(`Illegal action transition: ${state}/${event}`);
  return next;
}

export interface DeviceScope {
  instanceId: string; deviceId: string; noteId: string; revision: number; listRef: string;
}
export interface ReminderEnvelope extends ReminderPayload {
  protocolVersion: 1; requestId: string; createdAt: string; expiresAt: string;
  authorizationRef: string; payloadHash: string;
}
/** Strict wire reference. Parsing alone does not authorize execution. */
export function parseEnvelope(json: string, scope: DeviceScope, now: number): ReminderEnvelope {
  if (Buffer.byteLength(json, 'utf8') > 16384) throw new Error('Envelope too large');
  const value = JSON.parse(json);
  const exact = (object: unknown, keys: string[]) => object !== null && typeof object === 'object' && !Array.isArray(object)
    && Object.keys(object).sort().join('|') === [...keys].sort().join('|');
  if (!exact(value, ['protocolVersion','requestId','createdAt','expiresAt','authorizationRef','payloadHash','instanceId','deviceId','noteId','capability','scopeRevision','params'])
      || !exact(value.params,['title','dueAt','timeZone','listRef'])) throw new Error('Invalid fields');
  const string = (v: unknown): v is string => typeof v === 'string' && v.isWellFormed();
  const identifier = (v: unknown) => string(v) && [...v].length > 0 && [...v].length <= 256 && !/[\u0000-\u001f]/.test(v);
  const uuid = (v: unknown) => string(v) && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(v);
  const date = (v: unknown) => {
    if (!string(v) || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(v)) throw new Error('Invalid date');
    const n = Date.parse(v);
    if (!Number.isFinite(n) || new Date(n).toISOString().replace('.000Z','Z') !== v) throw new Error('Invalid date');
    return n;
  };
  if (value.protocolVersion !== 1 || value.capability !== 'reminder.create.v1' || !uuid(value.requestId) || !uuid(value.instanceId) || !uuid(value.deviceId)
      || !Number.isSafeInteger(value.scopeRevision) || value.scopeRevision <= 0 || !identifier(value.noteId) || !identifier(value.authorizationRef) || !identifier(value.params.listRef)
      || !string(value.params.title) || !value.params.title.trim() || [...value.params.title].length > 200 || /[\u0000-\u001f]/.test(value.params.title)
      || !string(value.params.timeZone) || !isTimeZone(value.params.timeZone)) throw new Error('Invalid value');
  new Intl.DateTimeFormat('en', {timeZone:value.params.timeZone});
  if (value.instanceId !== scope.instanceId || value.deviceId !== scope.deviceId || value.noteId !== scope.noteId || value.scopeRevision !== scope.revision || value.params.listRef !== scope.listRef) throw new Error('Wrong binding');
  const created=date(value.createdAt),expires=date(value.expiresAt),due=date(value.params.dueAt);
  if (!(created <= now && expires > now && due > now && expires > created && expires <= due && expires-created <= 1800000)) throw new Error('Expired');
  if (value.payloadHash !== payloadHash(value)) throw new Error('Invalid hash');
  return value;
}
