import type { RecordFilter, RecordQuery, RecordStorage, RecordStorageCheck, RecordStorageWrite, StateRecordMetadata, StateDisplayRecord } from '../../src/core/record-storage';
import { RevisionConflictError } from '../../src/core/store-errors';
import { executionReferences } from '../../src/core/execution-retention';
import type { RecordSnapshot } from '../../src/core/types';
import { isListedSession } from '../../src/session-list-visibility';
import type { SessionRef } from '../../src/core/types';

type Tables = Record<string, Record<string, unknown>>;
type Envelope = { __dshWorkbenchRecord: 1; value: unknown; revision: string; createdAt: number; updatedAt: number; previousValue?: unknown };
function envelope(raw: unknown): raw is Envelope {
  return !!raw && typeof raw === 'object' && (raw as Envelope).__dshWorkbenchRecord === 1 &&
    Object.hasOwn(raw, 'value') && typeof (raw as Envelope).revision === 'string' && Number.isFinite((raw as Envelope).createdAt) && Number.isFinite((raw as Envelope).updatedAt);
}
function payload(raw: unknown): unknown {
  if (!envelope(raw)) throw new TypeError('A canonical record envelope is required');
  return raw.value;
}
function currentState(raw: unknown): unknown {
  if (raw === undefined) return undefined;
  if (!envelope(raw)) throw new TypeError('A canonical record envelope is required');
  const { previousValue: _previous, ...current } = raw;
  return current;
}
function snapshot(table: string, key: string, raw: unknown): RecordSnapshot | undefined {
  if (raw === undefined) return undefined;
  if (!envelope(raw)) throw new TypeError('A canonical record envelope is required');
  return { table, key, value: raw.value, revision: raw.revision, createdAt: raw.createdAt, updatedAt: raw.updatedAt };
}
function field(value: unknown, path: string): unknown {
  if (path === '__sessionListed') return isListedSession(value as SessionRef);
  const valueAtPath = path.split('.').reduce<unknown>((current, key) => current !== null && typeof current === 'object'
    ? (current as Record<string, unknown>)[key] : undefined, value);
  return path.startsWith('value.index.') && valueAtPath !== null && !['string','number','boolean'].includes(typeof valueAtPath) ? undefined : valueAtPath;
}
function compare(a: unknown, b: unknown): number {
  if (a === b || (a == null && b == null)) return 0;
  if (a == null) return -1;
  if (b == null) return 1;
  return a < b ? -1 : a > b ? 1 : 0;
}
function matches(value: unknown, filter: RecordFilter): boolean {
  const actual = field(value, filter.field), expected = filter.value;
  switch (filter.op ?? 'eq') {
    case 'contains': return typeof actual === 'string' && typeof expected === 'string' && actual.includes(expected);
    case 'eq': return actual === expected || (actual == null && expected == null);
    case 'ne': return !(actual === expected || (actual == null && expected == null));
    case 'in': return Array.isArray(expected) && expected.some(item => actual === item || (actual == null && item == null));
    case 'gt': return actual != null && expected != null && compare(actual, expected) > 0;
    case 'gte': return actual != null && expected != null && compare(actual, expected) >= 0;
    case 'lt': return actual != null && expected != null && compare(actual, expected) < 0;
    case 'lte': return actual != null && expected != null && compare(actual, expected) <= 0;
  }
}

/** In-memory tooling backend for isolated evaluations and tests; never a production fallback. */
export class MemoryRecordStorage implements RecordStorage {
  readonly ready: Promise<void>;
  readonly tables: Tables = {};
  global: unknown = null;
  beforeCommit?: (writes: readonly RecordStorageWrite[], checks: readonly RecordStorageCheck[]) => void | Promise<void>;

  constructor(seed: Tables | Promise<{ tables: Tables; global: unknown }> = {}) {
    this.ready = Promise.resolve(seed).then(loaded => {
      const state = 'tables' in loaded && 'global' in loaded ? loaded as { tables: Tables; global: unknown } : { tables: loaded as Tables, global: null };
      Object.assign(this.tables, structuredClone(state.tables));
      this.global = structuredClone(state.global);
    });
    // CoreStore exposes initialization failures through ready, including before a caller awaits it.
    void this.ready.catch(() => {});
  }
  async getRecord(table: string, key: string): Promise<unknown | undefined> {
    await this.ready;
    return structuredClone(this.tables[table]?.[key]);
  }
  async getStateRecord(key: string): Promise<unknown | undefined> {
    return currentState(await this.getRecord('states', key));
  }
  async getStateDisplay(key: string): Promise<StateDisplayRecord | undefined> {
    await this.ready;
    const raw = this.tables.states?.[key];
    if (raw === undefined) return undefined;
    const value = payload(raw) as { summary?: unknown; preview?: { key?: unknown } } | null;
    if (!envelope(raw)) throw new TypeError('A canonical record envelope is required');
    return { revision: raw.revision, value: {
      ...(typeof value?.summary === 'string' ? { summary: value.summary } : {}),
      ...(typeof value?.preview?.key === 'string' ? { previewKey: value.preview.key } : {}),
    } };
  }
  async loadTables(names: readonly string[]) {
    await this.ready;
    const tables: Tables = {};
    for (const name of names) if (this.tables[name]) tables[name] = structuredClone(this.tables[name]);
    return { tables, global: structuredClone(this.global) };
  }
  async loadStateMetadata(): Promise<Record<string, StateRecordMetadata>> {
    await this.ready;
    const rows: Record<string, StateRecordMetadata> = Object.create(null);
    for (const [key, raw] of Object.entries(this.tables.states ?? {})) {
      if (!envelope(raw)) throw new TypeError('A canonical record envelope is required');
      const stored = raw;
      rows[key] = {
        revision: stored.revision,
        bytes: Buffer.byteLength(JSON.stringify(raw) ?? 'null', 'utf8'),
        currentBytes: Buffer.byteLength(JSON.stringify(currentState(raw)) ?? 'null', 'utf8'),
        createdAt: stored.createdAt, updatedAt: stored.updatedAt,
      };
    }
    return rows;
  }
  async loadNotificationMetadata(): Promise<Record<string, unknown>> {
    await this.ready;
    const rows: Record<string, unknown> = Object.create(null);
    for (const [key, raw] of Object.entries(this.tables.notifications ?? {})) {
      if (!envelope(raw)) throw new TypeError('A canonical record envelope is required');
      const { previousValue: _previous, ...current } = raw;
      let value = current.value;
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        const { body, ...metadata } = value as Record<string, unknown>;
        if (typeof body === 'string') {
          let preview = '', count = 0;
          for (const character of body) { if (count++ === 240) break; preview += character; }
          metadata.bodyPreview = preview;
        } else delete metadata.bodyPreview;
        value = metadata;
      }
      rows[key] = structuredClone({ ...current, value });
    }
    return rows;
  }
  async queryRecords(table: string, query: RecordQuery = {}) {
    await this.ready;
    if (query.after !== undefined && query.orderBy) throw new TypeError('after requires key ordering');
    if (query.orderAfter !== undefined && (!query.orderBy || query.cursor !== undefined || query.after !== undefined)) throw new TypeError('orderAfter requires field ordering and no other cursor');
    const signature = JSON.stringify({ table, prefix: query.prefix, excludePrefixes: query.excludePrefixes, keys: query.keys, filters: query.filters, anyOf: query.anyOf, orderBy: query.orderBy, keyDirection: query.keyDirection, after: query.after, orderAfter: query.orderAfter });
    const keys = query.keys ? new Set(query.keys) : undefined;
    let rows = Object.entries(this.tables[table] ?? {}).filter(([key, raw]) =>
      (!query.prefix || key.startsWith(query.prefix)) && !(query.excludePrefixes ?? []).some(prefix => key.startsWith(prefix)) && (!keys || keys.has(key)) &&
      (query.after === undefined || (query.keyDirection === 'desc' ? key < query.after : key > query.after)) && (query.filters ?? []).every(filter => matches(payload(raw), filter)) &&
      (!query.anyOf || query.anyOf.some(filters => filters.every(filter => matches(payload(raw), filter)))))
      .map(([key, value]) => ({ key, value }));
    const direction = (query.orderBy?.direction ?? query.keyDirection) === 'desc' ? -1 : 1;
    const rowCompare = (a: { key: string; value: unknown }, b: { key: string; value: unknown }) => direction *
      ((query.orderBy ? compare(field(payload(a.value), query.orderBy.field), field(payload(b.value), query.orderBy.field)) : 0) || compare(a.key, b.key));
    rows.sort(rowCompare);
    if (query.orderAfter) {
      const position = query.orderAfter;
      rows = rows.filter(row => direction * (compare(field(payload(row.value), query.orderBy!.field), position.value) || compare(row.key, position.key)) > 0);
    }
    if (query.cursor) {
      const cursor = JSON.parse(Buffer.from(query.cursor, 'base64url').toString()) as { key: string; value: unknown; query: string };
      if (!cursor || cursor.query !== signature || typeof cursor.key !== 'string') throw new TypeError('Record cursor does not match query');
      rows = rows.filter(row => direction * ((query.orderBy ? compare(field(payload(row.value), query.orderBy.field), cursor.value) : 0) || compare(row.key, cursor.key)) > 0);
    }
    const limit = query.limit ?? 100;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) throw new RangeError('Invalid record query limit');
    const page = rows.slice(0, limit), last = page.at(-1);
    return { rows: structuredClone(page), ...(last && rows.length > page.length ? { nextCursor: Buffer.from(JSON.stringify({
      query: signature, key: last.key, value: query.orderBy ? field(payload(last.value), query.orderBy.field) ?? null : null,
    })).toString('base64url') } : {}) };
  }
  private check(checks: readonly RecordStorageCheck[]) {
    for (const check of checks) {
      const current = snapshot(check.table, check.key, this.tables[check.table]?.[check.key]);
      if ((current?.revision ?? null) !== check.expectedRevision)
        throw new RevisionConflictError(check.table, check.key, check.expectedRevision, current);
    }
  }
  async checkRecords(checks: readonly RecordStorageCheck[]) { await this.ready; this.check(checks); }
  async commit(writes: readonly RecordStorageWrite[], checks: readonly RecordStorageCheck[] = []) {
    await this.ready;
    const targets = new Set<string>();
    for (const write of writes) {
      const target = JSON.stringify([write.table, write.key]);
      if (targets.has(target)) throw new TypeError('Duplicate commit target');
      targets.add(target);
    }
    this.check([...writes, ...checks]);
    // Independent transactions may be delayed by a test hook; CAS is rechecked on publication.
    const prepared = structuredClone(writes);
    await this.beforeCommit?.(prepared, checks);
    this.check([...writes, ...checks]);
    for (const write of prepared) {
      if (write.delete) delete this.tables[write.table]?.[write.key];
      else (this.tables[write.table] ??= {})[write.key] = write.value;
    }
  }
  async executionReferences() {
    await this.ready;
    const ids = new Set<string>();
    for (const name of ['records', 'sessions', 'states'])
      for (const raw of Object.values(this.tables[name] ?? {})) for (const id of executionReferences(payload(raw))) ids.add(id);
    return [...ids];
  }
  async stats(table: string, query: RecordQuery = {}) {
    let rows = 0, bytes = 0, cursor: string | undefined; const distinct = new Set<unknown>();
    do {
      const page = await this.queryRecords(table, { ...query, cursor, limit: 100 });
      for (const row of page.rows) {
        const value = payload(row.value), measured = table === 'note_db' ? field(value, 'value') : value;
        rows += 1;
        if(query.distinct){const found=field(value,query.distinct);if(found!=null)distinct.add(found);}
        bytes += Buffer.byteLength(JSON.stringify(measured) ?? 'null');
      }
      cursor = page.nextCursor;
    } while (cursor);
    return { rows, bytes, ...(query.distinct?{distinct:distinct.size}:{}) };
  }
  async close() {}
}
