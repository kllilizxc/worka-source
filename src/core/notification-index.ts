import type { NotificationMetadata, RecordSnapshot } from './types';

const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_NOTIFICATION_PAGE_LIMIT = 50;
const DEFAULT_CLEARED_NOTIFICATION_TTL_MS = 30 * DAY_MS;
const DEFAULT_CLEARED_NOTIFICATION_MAX = 1000;

/** Retention applies only after the producer explicitly confirms recovery. */
export interface NotificationRetentionOptions {
  /** Maximum number of explicitly cleared records kept in history. */
  readonly maxCleared?: number;
  /** Age of an explicitly cleared record before it becomes eligible for deletion. */
  readonly clearedTtlMs?: number;
}

export interface NormalizedNotificationRetention {
  readonly maxCleared: number;
  readonly clearedTtlMs: number;
}

export function normalizeNotificationRetention(
  options: NotificationRetentionOptions | false | undefined,
): NormalizedNotificationRetention | undefined {
  if (options === false) return undefined;
  const maxCleared = options?.maxCleared ?? DEFAULT_CLEARED_NOTIFICATION_MAX;
  const clearedTtlMs = options?.clearedTtlMs ?? DEFAULT_CLEARED_NOTIFICATION_TTL_MS;
  if (!Number.isSafeInteger(maxCleared) || maxCleared < 0) {
    throw new TypeError('notification maxCleared must be a non-negative integer');
  }
  if (!Number.isSafeInteger(clearedTtlMs) || clearedTtlMs < 0) {
    throw new TypeError('notification clearedTtlMs must be a non-negative integer');
  }
  return { maxCleared, clearedTtlMs };
}

export interface NotificationIndexEntry {
  readonly quietDelivery?: true;
  readonly key: string;
  readonly revision: string;
  readonly occurredAt: number;
  readonly createdAt: number;
  readonly archivedAt?: number;
  readonly clearedAt?: number;
  readonly resolved: boolean;
}

export interface NotificationIndexQuery {
  readonly includeResolved?: boolean;
  /** Return only records that have ended (archive or explicit clear). */
  readonly historyOnly?: boolean;
  readonly limit?: number;
  readonly cursor?: string;
}

export interface NotificationIndexPage {
  readonly entries: readonly NotificationIndexEntry[];
  readonly nextCursor?: string;
}

export interface NotificationPage<T> {
  readonly items: readonly RecordSnapshot<T>[];
  readonly nextCursor?: string;
}

export interface NotificationCursor {
  readonly occurredAt: number;
  readonly key: string;
}

/**
 * Small in-memory metadata index for the notification table.
 *
 * Notification values can contain a large Markdown body. Keeping only the
 * fields needed for filtering and ordering lets the store choose rows before
 * a public snapshot materializes a value.
 */
export class NotificationIndex {
  private readonly entries = new Map<string, NotificationIndexEntry>();
  private readonly activeKeys = new Set<string>();
  private readonly endedKeys = new Set<string>();
  private readonly clearedKeys = new Set<string>();
  private readonly openInputKeys = new Set<string>();
  private readonly activeSessionKeys = new Set<string>();

  replace(key: string, value: NotificationMetadata | undefined, revision?: string): void {
    this.remove(key);
    if (!value) return;
    const entry: NotificationIndexEntry = {
      key,
      revision: revision ?? '0',
      occurredAt: finite(value.occurredAt, finite(value.createdAt, 0)),
      createdAt: finite(value.createdAt, 0),
      ...(finiteOptional(value.archivedAt) === undefined ? {} : { archivedAt: value.archivedAt }),
      ...(finiteOptional(value.clearedAt) === undefined ? {} : { clearedAt: value.clearedAt }),
      resolved: value.resolved === true,
      ...(value.quietDelivery ? {quietDelivery:true as const} : {}),
    };
    this.entries.set(key, entry);
    if (!value.quietDelivery) {
      if (isEnded(entry)) this.endedKeys.add(key);
      else this.activeKeys.add(key);
      if (key.startsWith('input:') && !isEnded(entry)) this.openInputKeys.add(key);
      const target=value.target as {type?:unknown;id?:unknown}|undefined;
      if (!isEnded(entry) && value.readAt===undefined && (value.sourceSessionId || target && typeof target==='object' && !Array.isArray(target) && target.type==='conversation' && typeof target.id==='string')) this.activeSessionKeys.add(key);
    }
    if (entry.clearedAt !== undefined) this.clearedKeys.add(key);
  }

  remove(key: string): void {
    this.entries.delete(key);
    this.activeKeys.delete(key);
    this.endedKeys.delete(key);
    this.clearedKeys.delete(key);
    this.openInputKeys.delete(key);
    this.activeSessionKeys.delete(key);
  }

  openInputs(): readonly string[] { return [...this.openInputKeys]; }
  activeSessions(): readonly string[] { return [...this.activeSessionKeys]; }

  page(options: NotificationIndexQuery = {}): NotificationIndexPage {
    const keys = options.historyOnly
      ? this.endedKeys
      : options.includeResolved
        ? this.entries.keys()
        : this.activeKeys;
    const rows = [...keys]
      .map(key => this.entries.get(key))
      .filter((entry): entry is NotificationIndexEntry => entry !== undefined && !entry.quietDelivery)
      .sort(compareNotificationEntries);
    const cursor = options.cursor === undefined ? undefined : decodeNotificationCursor(options.cursor);
    const after = cursor === undefined ? rows : rows.filter(entry => compareNotificationEntries(entry, cursor) > 0);
    const limit = options.limit ?? DEFAULT_NOTIFICATION_PAGE_LIMIT;
    if (!Number.isSafeInteger(limit) || limit <= 0) throw new TypeError('notification limit must be a positive integer');
    const entries = after.slice(0, limit);
    const last = entries.at(-1);
    return {
      entries,
      ...(last !== undefined && after.length > entries.length ? { nextCursor: encodeNotificationCursor(last) } : {}),
    };
  }

  clearedForRetention(now: number, retention: NormalizedNotificationRetention): readonly NotificationIndexEntry[] {
    const rows = [...this.clearedKeys]
      .map(key => this.entries.get(key))
      .filter((entry): entry is NotificationIndexEntry => entry?.clearedAt !== undefined)
      .sort((a, b) => (b.clearedAt! - a.clearedAt!) || a.key.localeCompare(b.key));
    const cutoff = now - retention.clearedTtlMs;
    return rows.filter((entry, index) => index >= retention.maxCleared || entry.clearedAt! <= cutoff);
  }
}

export function isEndedNotification(entry: Pick<NotificationIndexEntry, 'archivedAt' | 'clearedAt' | 'resolved'>): boolean {
  return entry.resolved || entry.archivedAt !== undefined || entry.clearedAt !== undefined;
}

export function isClearedNotification(value: Readonly<NotificationMetadata>): boolean {
  return !!value && typeof value === 'object' && finiteOptional(value.clearedAt) !== undefined;
}

export function encodeNotificationCursor(entry: Pick<NotificationIndexEntry, 'occurredAt' | 'key'>): string {
  return Buffer.from(JSON.stringify({ occurredAt: entry.occurredAt, key: entry.key }), 'utf8').toString('base64url');
}

export function decodeNotificationCursor(value: string): NotificationCursor {
  try {
    const parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8')) as Record<string, unknown>;
    if (typeof parsed.key !== 'string' || !Number.isFinite(parsed.occurredAt)) throw new Error('invalid cursor');
    return { occurredAt: parsed.occurredAt as number, key: parsed.key };
  } catch {
    throw new TypeError('Invalid notification cursor');
  }
}

function compareNotificationEntries(a: NotificationCursor, b: NotificationCursor): number {
  const order = (b.occurredAt - a.occurredAt) || a.key.localeCompare(b.key);
  if (order !== 0 || a.key === b.key) return order;
  // Collation can equate distinct keys. A cursor must give each key its own position.
  return a.key < b.key ? -1 : 1;
}

function finite(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function finiteOptional(value: number | undefined): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function isEnded(entry: NotificationIndexEntry): boolean {
  return isEndedNotification(entry);
}
