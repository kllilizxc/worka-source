import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { SdkSurface } from './sdk-surface';

export interface BreakingSurfaceReview {
  fromAbi: number;
  toAbi: number;
  removedModules: string[];
  removedExports: Record<string, string[]>;
  majorChanges: Record<string, { from: number; to: number | null }>;
}

/** Exact change list a reviewer must accept before recording a new ABI. */
export function breakingSurfaceReview(previous: SdkSurface, current: SdkSurface): BreakingSurfaceReview {
  const removedModules: string[] = [], removedExports: Record<string, string[]> = {}, majorChanges: BreakingSurfaceReview['majorChanges'] = {};
  for (const name of Object.keys(previous.modules).sort()) {
    const present = current.modules[name];
    if (!present) { removedModules.push(name); continue; }
    const missing = previous.modules[name]!.filter(item => !present.includes(item)).sort();
    if (missing.length) removedExports[name] = missing;
  }
  for (const name of Object.keys(previous.majors).sort()) if (previous.majors[name] !== current.majors[name]) {
    majorChanges[name] = { from: previous.majors[name]!, to: current.majors[name] ?? null };
  }
  return { fromAbi: previous.abi, toAbi: current.abi, removedModules, removedExports, majorChanges };
}

const stable = (value: any): string => JSON.stringify(value, (_key, item) => item && typeof item === 'object' && !Array.isArray(item)
  ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item);
const fail = (message: string): never => { throw new Error(message); };

/** Fail closed if catalog evidence is incomplete, stale, or contains an old ABI. */
export function validateFinalizationEvidence(input: {
  previous: SdkSurface; current: SdkSurface; review: unknown; manifest: any; rows: any[];
  catalogHash: string; hostCommit: string; surfaceHash: string;
}): void {
  const { previous, current, review, manifest, rows, catalogHash, hostCommit, surfaceHash } = input;
  const expected = breakingSurfaceReview(previous, current);
  if (previous.abi !== current.abi - 1) fail('Breaking finalization requires the immediately preceding ABI snapshot');
  if (stable(review) !== stable(expected)) fail('Breaking change review must list exactly the removed modules, exports and changed majors');
  if (!manifest || manifest.schemaVersion !== 1 || manifest.finalizationEvidence?.cleanHost !== true || manifest.hostCommit !== hostCommit || !/^[a-f0-9]{40}$/.test(hostCommit)
    || manifest.sdkSurfaceHash !== surfaceHash || !manifest.catalog?.source || manifest.catalog.sha256 !== catalogHash
    || !Array.isArray(manifest.items) || !Array.isArray(rows) || !rows.length || manifest.items.length !== rows.length)
    fail('Catalog evidence does not match the current source, host, or runtime');
  const items = new Map<string, any>();
  for (const item of manifest.items) {
    if (!item || typeof item.id !== 'string' || items.has(item.id)) fail('Duplicate or invalid manifest item');
    items.set(item.id, item);
  }
  const rowIds = new Set<string>();
  for (const row of rows) {
    if (!row || typeof row.id !== 'string' || rowIds.has(row.id)) fail('Duplicate or invalid catalog item');
    rowIds.add(row.id);
    const item = items.get(row.id);
    if (!item || item.source?.repository !== row.repository || item.source?.path !== row.path || !/^[a-f0-9]{40}$/.test(item.source?.commit ?? '') || item.status !== 'passed'
      || !Array.isArray(item.expectedNotePaths) || !item.expectedNotePaths.length || !Array.isArray(item.notes)
      || item.notes.length !== item.expectedNotePaths.length || new Set(item.expectedNotePaths).size !== item.expectedNotePaths.length)
      fail(`Incomplete catalog evidence: ${row.id}`);
    const paths = new Set<string>();
    for (const note of item.notes) {
      if (!note || typeof note.path !== 'string' || paths.has(note.path) || !item.expectedNotePaths.includes(note.path)
        || note.packageAbi !== current.abi || note.workerAbi !== current.abi
        || !note.checks || !['package', 'worker', 'view', 'providers'].every(key => note.checks[key]?.status === 'passed'))
        fail(`Old ABI or incomplete note checks: ${row.id}`);
      paths.add(note.path);
    }
    if (row.kind === 'note' && (paths.size !== 1 || !paths.has('.'))) fail(`Invalid note member evidence: ${row.id}`);
  }
}

/** Bind a reviewed change list to a complete catalog check from this clean commit. */
export async function verifyFinalization(previous: SdkSurface, current: SdkSurface, reviewPath: string, manifestPath: string, catalogPath: string): Promise<void> {
  const root = resolve(import.meta.dir, '..');
  const status = execFileSync('git', ['status', '--porcelain', '--untracked-files=all'], { cwd: root, encoding: 'utf8' });
  if (status.trim()) fail('Commit the host before finalization');
  const hostCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
  const [reviewRaw, manifestRaw, catalog] = await Promise.all([readFile(reviewPath, 'utf8'), readFile(manifestPath, 'utf8'), readFile(catalogPath, 'utf8')]);
  const { parseCatalog, MARKET_CATALOG_URL } = await import('../src/market/catalog');
  const { trustedMarketOrigin } = await import('./market-source');
  const origin = trustedMarketOrigin(process.env.WORKA_MARKET_CI_ORIGIN);
  const rows = parseCatalog(catalog,MARKET_CATALOG_URL,[origin],error=>{throw error;}).entries;
  const { runtimeExportsAndHash } = await import('./check-market-catalog');
  const { hash } = await runtimeExportsAndHash();
  const manifest=JSON.parse(manifestRaw);
  validateFinalizationEvidence({ previous, current, review: JSON.parse(reviewRaw), manifest, rows,
    catalogHash: createHash('sha256').update(catalog).digest('hex'), hostCommit, surfaceHash: hash });
  const {remotePackageRef,parseRepository}=await import('../src/git-source');
  for (const item of manifest.items) {
    for (const source of [item.source,...item.notes.map((note:{source?:unknown})=>note.source).filter(Boolean)]) {
      const repository=parseRepository(source.repository).repository;
      const commit=/^[a-f0-9]{40}$/.test(source.requestedRef ?? '') ? source.requestedRef : (await remotePackageRef(repository,source.requestedRef)).commit;
      if (commit !== source.commit) fail('Published package changed after SDK audit: '+item.id);
    }
  }
}
