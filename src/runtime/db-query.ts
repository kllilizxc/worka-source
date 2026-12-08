import type { DbListOptions, DbQueryOptions, DbFilter } from '../../sdk/runtime/src/types';
import type { RecordQuery } from '../core/record-storage';

import { NOTE_DB_QUERY_FIELDS } from '../core/note-db-index';
const fields = new Set<string>(NOTE_DB_QUERY_FIELDS);
const scalar = (value: unknown) => value === null || typeof value === 'string' || typeof value === 'boolean' || typeof value === 'number' && Number.isFinite(value);
export function validateDbQuery(prefix: string, options: DbQueryOptions = {}): DbQueryOptions {
  const field = (value: unknown): string => {
    if (typeof value !== 'string' || !fields.has(value)) throw new TypeError('Database queries require a declared indexed field');
    return value;
  };
  if (options.filters !== undefined && !Array.isArray(options.filters)) throw new TypeError('Invalid database filters');
  const groups = [options.filters ?? [], ...(options.anyOf ?? [])];
  if (options.anyOf !== undefined && (!Array.isArray(options.anyOf) || options.anyOf.length > 32)) throw new TypeError('Invalid database filter groups');
  for (const filters of groups) {
    if (!Array.isArray(filters) || filters.length > 32) throw new TypeError('Invalid database filters');
    for (const filter of filters) {
      if (!filter || typeof filter !== 'object') throw new TypeError('Invalid database filter');
      field(filter.field);
      if (!['eq', 'ne', 'gt', 'gte', 'lt', 'lte', 'in', 'contains'].includes(filter.op ?? 'eq')) throw new TypeError('Invalid database filter operator');
      if (filter.op === 'contains' && typeof filter.value !== 'string') throw new TypeError('contains requires text');
      if (filter.op === 'in' ? !Array.isArray(filter.value) || !filter.value.every(scalar) : !scalar(filter.value)) throw new TypeError('Database filters require scalar values');
    }
  }
  if (options.orderBy !== undefined) {
    if (!options.orderBy || typeof options.orderBy !== 'object') throw new TypeError('Invalid database ordering');
    field(options.orderBy.field);
    if (!['asc', 'desc'].includes(options.orderBy.direction)) throw new TypeError('Invalid database ordering');
  }
  if (options.distinct !== undefined) field(options.distinct);
  return options;
}
export function noteDbQuery(owner: string, prefix: string, options: DbListOptions = {}): RecordQuery {
  validateDbQuery(prefix, options);
  return { prefix: `${owner}/${prefix}`, indexedOnly: true,
    filters: [{ field: 'owner', value: owner }, ...(options.filters ?? []).map(filter => ({ ...filter, field: `value.${filter.field}` }))],
    ...(options.anyOf ? { anyOf: options.anyOf.map(group => group.map(filter => ({ ...filter, field: `value.${filter.field}` }))) } : {}),
    ...(options.distinct ? { distinct: `value.${options.distinct}` } : {}),
    ...(options.orderBy ? { orderBy: { ...options.orderBy, field: `value.${options.orderBy.field}` } } : {}),
    ...(options.cursor !== undefined ? { cursor: options.cursor } : {}),
    ...(options.limit !== undefined ? { limit: options.limit } : {}),
    ...(options.maxBytes !== undefined ? { maxBytes: options.maxBytes } : {}),
  };
}
export function dbField(value: unknown, field: string): unknown {
  for (const part of field.split('.')) value = value && typeof value === 'object' ? (value as Record<string, unknown>)[part] : undefined;
  return scalar(value) ? value : null;
}
export function matchesDbFilter(value: unknown, filter: DbFilter): boolean {
  const actual = dbField(value, filter.field), expected = filter.value;
  if (filter.op === 'contains') return typeof actual === 'string' && actual.includes(expected as string);
  if (filter.op === 'in') return (expected as readonly unknown[]).some(item => actual === item);
  if (filter.op === 'ne') return actual !== expected;
  if (!filter.op || filter.op === 'eq') return actual === expected;
  if (actual === null || expected === null || typeof actual !== typeof expected) return false;
  const order = compareDbValue(actual, expected);
  return filter.op === 'gt' ? order > 0 : filter.op === 'gte' ? order >= 0 : filter.op === 'lt' ? order < 0 : order <= 0;
}
export function compareDbValue(a: unknown, b: unknown): number {
  if (a === b || a == null && b == null) return 0;
  if (a == null) return -1;
  if (b == null) return 1;
  // SQLite orders numeric/boolean JSON scalars before text.
  if (typeof a === 'string' && typeof b === 'string') return Buffer.compare(Buffer.from(a,'utf8'),Buffer.from(b,'utf8'));
  if (typeof a === 'string' && typeof b !== 'string') return 1;
  if (typeof b === 'string' && typeof a !== 'string') return -1;
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Counts never expose host checkpoints, including an empty caller prefix. */
export function noteDbStatsQuery(owner:string,prefix:string,options:DbQueryOptions={}):RecordQuery {
  return {...noteDbQuery(owner,prefix,options),excludePrefixes:[`${owner}/__worka:`]};
}
