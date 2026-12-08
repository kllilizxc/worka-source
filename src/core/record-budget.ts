import { encodeJsonWithin } from './execution-budget';

/** UTF-8 JSON bytes, including record/page wrappers. Ownership copies retain this bound. */
export const RECORD_PAGE_BYTES = 4 * 1024 * 1024;
export const RECORD_VALUE_BYTES = 2 * 1024 * 1024;
export const RECORD_PAGE_ROWS = 1000;

export class RecordBudgetError extends Error {
  readonly code = 'record-budget';
  constructor(readonly table: string, readonly key: string, readonly bytes: number,
    readonly limit: number, readonly sizeIsLowerBound = false) {
    super(`Record ${table}/${key} requires ${sizeIsLowerBound ? 'at least ' : ''}${bytes} UTF-8 JSON bytes; limit ${limit}. Use the internal record export/maintenance entry to recover it; resume a page with after/key or a matching cursor only after handling this record.`);
    this.name = 'RecordBudgetError';
  }
}

/** Conservative upper bound for both the raw worker row and the host snapshot. */
export function recordResponseBytes(table: string, key: string, encodedBytes: number): number {
  // The raw envelope already includes owner, origin, revision and timestamps.
  // Add both key wrappers, table, and room for metadata and RPC framing.
  return encodedBytes + Buffer.byteLength(JSON.stringify({ table, key, storageKey: key }), 'utf8') + 512;
}

export function recordPageBytes(value: unknown = RECORD_PAGE_BYTES): number {
  if (!Number.isSafeInteger(value) || (value as number) < 256 || (value as number) > RECORD_PAGE_BYTES)
    throw new TypeError(`Record page maxBytes must be 256..${RECORD_PAGE_BYTES}`);
  return value as number;
}

/** Called before cloning/freezing or handing a cold write to a worker. */
export function admitRecordValue(table: string, key: string, value: unknown, origin?: unknown): void {
  const overhead = recordResponseBytes(table, key, 0);
  const encoded = encodeJsonWithin({ value, ...(origin === undefined ? {} : { origin }) }, RECORD_VALUE_BYTES - overhead - 256, 'record', true);
  if (encoded.tooLarge) throw new RecordBudgetError(table, key, RECORD_VALUE_BYTES + 1, RECORD_VALUE_BYTES, true);
  if (encoded.json === undefined) throw new TypeError('A durable record must be JSON');
}
