import { randomUUID } from 'node:crypto';
import { lstat, open, readFile, rename, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { PUBLICATION_SOURCE_FILE, publicationFileAliases, publicationPath, readNotePublication } from '../note-publication';
import { publicationHash, sourceReceiptCapabilities } from '../published-note-source';
import { officialSourceHash } from '../runtime/official-artifacts';
import { repositoryHost } from './sources';
import type { UpdateConfig, UpdateItem } from './types';

/** Recorded by the importer or updater from the revision it actually activated. */
export type PublicationSource = {
  readonly schemaVersion: 2;
  readonly kind: 'note-publication';
  readonly repository: string;
  readonly commit: string;
  readonly ref: string;
  readonly template: string;
  readonly pinned: boolean;
  readonly trackTags?: true;
  readonly capabilities?: readonly string[];
  readonly sourceHash?: string;
};
export type OfficialNoteSource = {
  readonly schemaVersion: 2;
  readonly kind: 'official-note';
  readonly template: string;
  readonly commit: string;
  readonly sourceHash?: string;
};
export type InstalledNoteSource = PublicationSource | OfficialNoteSource;

function validOptionalHash(value: unknown): value is string | undefined {
  return value === undefined || typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
}

export function publicationSource(value: any): PublicationSource | undefined {
  if (value?.schemaVersion !== 2 || value.kind !== 'note-publication') return;
  if (typeof value.repository !== 'string' || typeof value.commit !== 'string') throw new Error('无效便笺发布来源');
  repositoryHost(value.repository);
  if (!/^[a-f0-9]{40,64}$/.test(value.commit) || typeof value.ref !== 'string' || !value.ref || (value.template !== '.' && !publicationPath(value.template))
    || value.pinned !== undefined && typeof value.pinned !== 'boolean'
    || value.trackTags !== undefined && (value.trackTags !== true || value.pinned)
    || !validOptionalHash(value.sourceHash)) throw new Error('无效便笺发布来源');
  sourceReceiptCapabilities(value);
  return {
    schemaVersion: 2,
    kind: 'note-publication',
    repository: value.repository,
    commit: value.commit,
    ref: value.ref,
    template: value.template,
    pinned: value.pinned ?? false,
    ...(value.trackTags ? { trackTags: true } : {}),
    ...(value.capabilities ? { capabilities: [...value.capabilities] } : {}),
    ...(value.sourceHash ? { sourceHash: value.sourceHash } : {}),
  };
}

async function readReceipt(directory: string, name: string): Promise<Record<string, unknown> | undefined> {
  const path = resolve(directory, name);
  try {
    if (!(await lstat(path)).isFile()) throw new Error('便笺发布来源必须是普通文件');
    const receipt: unknown = JSON.parse(await readFile(path, 'utf8'));
    sourceReceiptCapabilities(receipt);
    return receipt as Record<string, unknown>;
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
}

export function installedNoteSource(value: any): InstalledNoteSource {
  if (value?.schemaVersion === 2 && value.kind === 'official-note' && typeof value.template === 'string' && /^[\w-]+$/.test(value.template)
    && typeof value.commit === 'string' && /^[a-f0-9]{64}$/.test(value.commit) && validOptionalHash(value.sourceHash)) {
    return { schemaVersion: 2, kind: 'official-note', template: value.template, commit: value.commit, ...(value.sourceHash ? { sourceHash: value.sourceHash } : {}) };
  }
  const publication = publicationSource(value);
  if (publication) return publication;
  throw new Error('无效便笺安装来源');
}

export function sameInstalledSourceIdentity(left?: InstalledNoteSource, right?: InstalledNoteSource): boolean {
  if (!left || !right || left.kind !== right.kind) return false;
  if (left.kind === 'official-note' && right.kind === 'official-note') {
    return left.template === right.template && left.commit === right.commit;
  }
  if (left.kind === 'note-publication' && right.kind === 'note-publication') {
    return left.repository === right.repository && left.commit === right.commit && left.ref === right.ref
      && left.template === right.template && left.pinned === right.pinned && Boolean(left.trackTags) === Boolean(right.trackTags);
  }
  return false;
}

export async function directoryNoteSourceHash(directory: string, kind: InstalledNoteSource['kind']): Promise<string | undefined> {
  try {
    return kind === 'official-note' ? await officialSourceHash(directory) : await publicationHash(directory);
  } catch { return undefined; }
}

/** Read sidecar provenance from a directory (compatibility fallback and pre-activation staging). */
export async function readInstalledNoteSource(directory: string): Promise<InstalledNoteSource | undefined> {
  const receipt = await readReceipt(directory, PUBLICATION_SOURCE_FILE);
  return receipt === undefined ? undefined : installedNoteSource(receipt);
}

/** Resolve a note's authoritative installed origin from its durable record, falling back to existing sidecars. */
export async function resolveInstalledNoteSource(note: { installedSource?: unknown; activeDirectory?: unknown; officialTemplate?: { readonly key: string; readonly hash: string } }): Promise<InstalledNoteSource | undefined> {
  if (note.installedSource !== undefined && note.installedSource !== null) return installedNoteSource(note.installedSource);
  if (typeof note.activeDirectory === 'string') {
    const sidecar = await readInstalledNoteSource(note.activeDirectory);
    if (sidecar) return sidecar;
  }
  if (note.officialTemplate && /^[\w-]+$/.test(note.officialTemplate.key) && /^[a-f0-9]{64}$/.test(note.officialTemplate.hash)) {
    return { schemaVersion: 2, kind: 'official-note', template: note.officialTemplate.key, commit: note.officialTemplate.hash, sourceHash: note.officialTemplate.hash };
  }
  return undefined;
}

/** Publication-only adapter for market/import consumers. */
export async function readPublicationSource(directory: string): Promise<PublicationSource | undefined> {
  const source = await readInstalledNoteSource(directory);
  return source?.kind === 'note-publication' ? source : undefined;
}

export async function resolvePublicationSource(note: { installedSource?: unknown; activeDirectory?: unknown }): Promise<PublicationSource | undefined> {
  const source = await resolveInstalledNoteSource(note);
  return source?.kind === 'note-publication' ? source : undefined;
}

export async function recordInstalledNoteSource(directory: string, source: InstalledNoteSource) {
  const receipt = installedNoteSource(source);
  await readReceipt(directory, PUBLICATION_SOURCE_FILE);
  const path = resolve(directory, PUBLICATION_SOURCE_FILE), temporary = `${path}.${randomUUID()}.tmp`;
  const file = await open(temporary, 'wx');
  try {
    try { await file.writeFile(JSON.stringify(receipt, null, 2) + '\n'); }
    finally { await file.close(); }
    await rename(temporary, path);
  } finally { await rm(temporary, { force: true }); }
}

export async function recordPublicationSource(directory: string, origin: Omit<PublicationSource, 'schemaVersion' | 'kind' | 'capabilities'>) {
  const definition = await readNotePublication(directory);
  const authored = definition.files.find(path => publicationFileAliases(path, 'worka-source.json'));
  if (authored) await readReceipt(directory, authored);
  await recordInstalledNoteSource(directory, { ...origin, schemaVersion: 2, kind: 'note-publication' });
}

export function updateNoteSource(item: UpdateItem, sourceHash?: string): InstalledNoteSource {
  if (item.official) return installedNoteSource({ schemaVersion: 2, kind: 'official-note', template: item.official.key, commit: item.target, ...(sourceHash ?? item.target ? { sourceHash: sourceHash ?? item.target } : {}) });
  if (!item.source || !item.target) throw new Error('缺少固定便笺来源');
  const source = item.source, template = item.template ?? '.';
  return installedNoteSource({
    schemaVersion: 2, kind: 'note-publication', ...source, ref: source.ref ?? 'main',
    commit: item.target, template, pinned: source.pinned ?? false,
    ...(item.capabilities ? { capabilities: item.capabilities } : {}),
    ...(sourceHash ? { sourceHash } : {}),
  });
}

/** Capability assets remain authored inputs; installed origins never replace them. */
export async function noteSourceCapabilities(directory: string, installed?: InstalledNoteSource): Promise<string[]> {
  const source = installed ?? await readInstalledNoteSource(directory);
  const manifest = await lstat(resolve(directory, 'worka-note.json')).catch(error => { if (error.code !== 'ENOENT') throw error; return undefined; });
  const path = manifest ? (await readNotePublication(directory)).files.find(path => publicationFileAliases(path, 'worka-source.json')) : undefined;
  const authored = path ? await readReceipt(directory, path) : undefined;
  return [...new Set([...(source && source.kind !== 'official-note' ? source.capabilities ?? [] : []), ...(authored ? sourceReceiptCapabilities(authored) : [])])];
}

/** Installed notes and backends keep their explicitly selected origin. */
export function publicationConfig(item: UpdateItem, config: UpdateConfig): UpdateConfig {
  return item.source ? { ...config, github: `https://${repositoryHost(item.source.repository)}` } : config;
}
