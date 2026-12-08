import { lstat, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createHash } from 'node:crypto';
import type { JsonValue } from './types';

export const PREVIEW_FIXTURE_BYTES = 64 * 1024;
export interface PreviewFixture {
  documents: Array<{ collection: string; id: string; value: { [key: string]: JsonValue } }>;
  now?: string;
  config?: { [key: string]: JsonValue };
}
const object = (value: unknown): value is Record<string, any> => !!value && typeof value === 'object' && !Array.isArray(value);
/** Only explicit authored JSON can seed a preview. No instance/database import format is accepted. */
export function parsePreviewFixture(value: unknown, publication = false): PreviewFixture {
  if (!object(value) || Object.keys(value).some(key => !(publication ? ['documents'] : ['documents', 'now', 'config']).includes(key)) || !Array.isArray(value.documents)) throw new Error('无效预览样例');
  if (Buffer.byteLength(JSON.stringify(value)) > PREVIEW_FIXTURE_BYTES || value.documents.length > 64) throw new Error('预览样例超出预算（64 条 / 64 KiB）');
  if (value.now !== undefined && (typeof value.now !== 'string' || !/^\d{4}-\d\d-\d\dT.*(?:Z|[+-]\d\d:\d\d)$/.test(value.now) || !Number.isFinite(Date.parse(value.now)))) throw new Error('预览 now 需要带时区的 ISO 日期');
  if (value.config !== undefined && !object(value.config)) throw new Error('预览 config 需要对象');
  const seen = new Set<string>();
  for (const row of value.documents) {
    if (!object(row) || Object.keys(row).sort().join(',') !== 'collection,id,value' || typeof row.collection !== 'string' || !row.collection || typeof row.id !== 'string' || !row.id || !object(row.value)) throw new Error('无效预览记录');
    const key = JSON.stringify([row.collection, row.id]);
    if (seen.has(key)) throw new Error('预览样例包含重复记录');
    seen.add(key);
  }
  return value as PreviewFixture;
}
export async function readPreviewFixture(directory: string): Promise<(PreviewFixture & { source: string; revision: string }) | undefined> {
  for (const source of ['preview.json', 'publication-validation.json']) {
    const file = resolve(directory, source);
    let stat;
    try { stat = await lstat(file); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue; throw error; }
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > PREVIEW_FIXTURE_BYTES) throw new Error('预览样例必须是 64 KiB 以内的普通文件');
    const bytes = await readFile(file);
    return { ...parsePreviewFixture(JSON.parse(bytes.toString('utf8')), source !== 'preview.json'), source, revision: createHash('sha256').update(bytes).digest('hex') };
  }
}
export interface PreviewSession {
  fixture: PreviewFixture & { source: string; revision: string };
  read(ref: unknown): Promise<unknown>;
  query(name: string, input: JsonValue): Promise<JsonValue>;
  dispose(): Promise<void>;
}
