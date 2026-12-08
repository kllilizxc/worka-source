import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { MASCOT_PACK_WORKER_SOURCE, parseMascotPackManifest, type MascotPackListing, type MascotPackOrigin } from './shared/mascot/pack';
import { HttpError } from './http/status-error';
import { PUBLICATION_SOURCE_FILE, publicationPath } from './note-publication';
import { repositoryHost } from './updates/sources';

/** Installed mascot packs live in `<dataRoot>/mascot-packs/<id>/{manifest.json,pack.js}`. */
export const MASCOT_PACK_DIRECTORY = 'mascot-packs';
/** Market packs fetched to look at before installing; same layout, never listed as installed. */
export const MASCOT_PREVIEW_DIRECTORY = 'mascot-previews';
/** Served as `<root><id>/<hash>/worker.js` and `…/pack.js`; the hash makes each module immutable. */
export const MASCOT_PACK_ROOT = '/workbench/mascot-packs/';
const MAX_MANIFEST = 64 * 1024, MAX_MODULE = 256 * 1024, MAX_RECEIPT = 16 * 1024;

interface InstalledPack extends MascotPackListing { source: string }

function parseMascotOrigin(raw: unknown): MascotPackOrigin | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
  const value = raw as Record<string, unknown>;
  if (value.schemaVersion !== undefined && (value.schemaVersion !== 2 || value.kind !== 'mascot-publication')) return;
  const repository = value.repository;
  const commit = value.commit;
  const ref = value.ref;
  const path = typeof value.template === 'string' ? value.template : typeof value.path === 'string' ? value.path : '.';
  if (typeof repository !== 'string' || typeof commit !== 'string' || typeof ref !== 'string' || !ref) return;
  repositoryHost(repository);
  if (!/^[a-f0-9]{40,64}$/i.test(commit) || (path !== '.' && !publicationPath(path))) return;
  const pinned = value.pinned === true;
  if (value.trackTags !== undefined && (value.trackTags !== true || pinned)) return;
  return {
    repository,
    commit: commit.toLowerCase(),
    ref,
    path,
    pinned,
    ...(value.trackTags === true ? { trackTags: true } : {}),
  };
}

function serializeMascotReceipt(origin: MascotPackOrigin): string {
  const normalized = parseMascotOrigin(origin);
  if (!normalized) throw new HttpError(400, '无效形象安装来源');
  return JSON.stringify({
    schemaVersion: 2,
    kind: 'mascot-publication',
    repository: normalized.repository,
    commit: normalized.commit,
    ref: normalized.ref,
    template: normalized.path,
    pinned: normalized.pinned,
    ...(normalized.trackTags ? { trackTags: true } : {}),
  }, null, 2) + '\n';
}

async function readBounded(file: string, max: number): Promise<string | undefined> {
  const info = await stat(file).catch(() => undefined);
  if (!info?.isFile() || info.size > max) return;
  return readFile(file, 'utf8').catch(() => undefined);
}

export async function readMascotPackSource(dataRoot: string | undefined, id: string, directory = MASCOT_PACK_DIRECTORY): Promise<MascotPackOrigin | undefined> {
  if (!dataRoot || !/^[a-z0-9][a-z0-9-]{1,39}$/.test(id)) return;
  const text = await readBounded(join(dataRoot, directory, id, PUBLICATION_SOURCE_FILE), MAX_RECEIPT);
  if (text === undefined) return;
  try { return parseMascotOrigin(JSON.parse(text)); } catch { return; }
}

export async function readInstalledMascotPack(dataRoot: string | undefined, id: string): Promise<{ manifest: MascotPackListing['manifest']; source: string; hash: string; origin?: MascotPackOrigin } | undefined> {
  if (!dataRoot || !/^[a-z0-9][a-z0-9-]{1,39}$/.test(id)) return;
  const found = (await installed(dataRoot)).find(pack => pack.manifest.id === id);
  return found ? { manifest: found.manifest, source: found.source, hash: found.hash, ...(found.origin ? { origin: found.origin } : {}) } : undefined;
}

async function installed(dataRoot: string, directory = MASCOT_PACK_DIRECTORY): Promise<InstalledPack[]> {
  const root = join(dataRoot, directory);
  const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
  const packs: InstalledPack[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const [manifestText, source, receiptText] = await Promise.all([
      readBounded(join(root, entry.name, 'manifest.json'), MAX_MANIFEST),
      readBounded(join(root, entry.name, 'pack.js'), MAX_MODULE),
      readBounded(join(root, entry.name, PUBLICATION_SOURCE_FILE), MAX_RECEIPT),
    ]);
    if (manifestText === undefined || source === undefined) continue;
    let manifest: ReturnType<typeof parseMascotPackManifest>;
    try { manifest = parseMascotPackManifest(JSON.parse(manifestText)); } catch { continue; }
    // A pack is addressed by its folder; a manifest claiming another id is not trusted.
    if (manifest instanceof Error || manifest.id !== entry.name) continue;
    let origin: MascotPackOrigin | undefined;
    if (receiptText !== undefined) {
      try { origin = parseMascotOrigin(JSON.parse(receiptText)); } catch { origin = undefined; }
    }
    packs.push({
      manifest,
      source,
      hash: createHash('sha256').update(source).digest('hex').slice(0, 20),
      ...(origin ? { origin } : {}),
    });
  }
  return packs.sort((a, b) => a.manifest.name.localeCompare(b.manifest.name) || a.manifest.id.localeCompare(b.manifest.id));
}

/** Valid installed packs, without their code. Invalid or mismatched folders are skipped. */
export async function listMascotPacks(dataRoot: string | undefined): Promise<MascotPackListing[]> {
  if (!dataRoot) return [];
  return (await installed(dataRoot)).map(({ manifest, hash, origin }) => ({ manifest, hash, ...(origin ? { origin } : {}) }));
}

/**
 * A pack's worker or module for `<root><id>/<hash>/(worker|pack).js`, with the CSP that
 * confines it: scripts only from its own immutable path, and no network of any kind.
 */
export async function resolveMascotPackFile(dataRoot: string | undefined, pathname: string, origin: string)
  : Promise<{ body: string; headers: Record<string, string> } | undefined> {
  const match = /^\/workbench\/mascot-packs\/([a-z0-9][a-z0-9-]{1,39})\/([0-9a-f]{20})\/(worker|pack)\.js$/.exec(pathname);
  if (!match || !dataRoot) return;
  const [, id, hash, file] = match;
  // A preview is served exactly like an installed pack: same sandbox, addressed by its own hash.
  const matches = (item: InstalledPack) => item.manifest.id === id && item.hash === hash;
  const pack = (await installed(dataRoot)).find(matches) ?? (await installed(dataRoot, MASCOT_PREVIEW_DIRECTORY)).find(matches);
  if (!pack) return;
  return {
    body: file === 'worker' ? MASCOT_PACK_WORKER_SOURCE : pack.source,
    headers: {
      'Content-Type': 'text/javascript; charset-utf-8'.replace('charset-utf-8', 'charset=utf-8'),
      'Cache-Control': 'private, max-age=31536000, immutable',
      'X-Content-Type-Options': 'nosniff',
      'Cross-Origin-Resource-Policy': 'same-origin',
      'Content-Security-Policy': `default-src 'none'; script-src ${origin}${MASCOT_PACK_ROOT}${id}/${hash}/`,
    },
  };
}

/**
 * Validates a pack and installs it, replacing an earlier version with the same id.
 * The new folder is written beside the old one and swapped in, so a reader never sees half a pack.
 */
export function installMascotPack(dataRoot: string | undefined, input: { manifest: unknown; source: string; origin?: MascotPackOrigin | string | null; provenance?: MascotPackOrigin }): Promise<MascotPackListing> {
  return writeMascotPack(dataRoot, MASCOT_PACK_DIRECTORY, input);
}

/** Stores a market pack for its detail page without installing it; each pack id keeps one preview. */
export function previewMascotPack(dataRoot: string | undefined, input: { manifest: unknown; source: string; origin?: MascotPackOrigin | string | null; provenance?: MascotPackOrigin }): Promise<MascotPackListing> {
  return writeMascotPack(dataRoot, MASCOT_PREVIEW_DIRECTORY, input);
}

/** Derive an independent personal copy of an installed pack so both versions can coexist and switch freely. */
export async function forkMascotPack(dataRoot: string | undefined, input: {
  id: string;
  newId?: string;
  name?: string;
  manifest?: Record<string, unknown>;
  source?: string;
}): Promise<MascotPackListing> {
  if (!dataRoot) throw new HttpError(503, '形象包存储尚未就绪');
  const base = await readInstalledMascotPack(dataRoot, input.id);
  if (!base) throw new HttpError(404, '找不到要复制的已安装形象包');
  const existingIds = new Set((await listMascotPacks(dataRoot)).map(pack => pack.manifest.id));
  let nextId = input.newId?.trim();
  if (!nextId) {
    const stem = `${base.manifest.id}-personal`.slice(0, 36).replace(/-+$/, '');
    nextId = stem.length >= 2 ? stem : `${base.manifest.id}-my`;
    let suffix = 2;
    while (existingIds.has(nextId)) {
      const tag = `-${suffix++}`;
      nextId = `${stem.slice(0, 40 - tag.length).replace(/-+$/, '')}${tag}`;
    }
  }
  if (nextId === base.manifest.id) throw new HttpError(400, '个人版形象需要独立的标识');
  const shareableOrigin = base.origin && /^https:\/\/[^\s/]+\/[\w.-]+\/[\w.-]+$/.test(base.origin.repository)
    ? { repository: base.origin.repository, commit: base.origin.commit, ...(base.origin.path && base.origin.path !== '.' ? { path: base.origin.path } : {}) }
    : base.manifest.forkedFrom;
  const mergedManifest = {
    ...base.manifest,
    ...(input.manifest ?? {}),
    id: nextId,
    version: typeof input.manifest?.version === 'string' ? input.manifest.version : '0.1.0',
    name: (input.name?.trim() || (typeof input.manifest?.name === 'string' ? input.manifest.name.trim() : '') || `${base.manifest.name}（个人版）`).slice(0, 40),
    ...(shareableOrigin ? { forkedFrom: shareableOrigin } : {}),
  };
  return writeMascotPack(dataRoot, MASCOT_PACK_DIRECTORY, {
    manifest: mergedManifest,
    source: input.source ?? base.source,
    origin: null,
  });
}

async function writeMascotPack(dataRoot: string | undefined, directory: string, input: { manifest: unknown; source: string; origin?: MascotPackOrigin | string | null; provenance?: MascotPackOrigin }): Promise<MascotPackListing> {
  if (!dataRoot) throw new HttpError(503, '形象包存储尚未就绪');
  const manifest = parseMascotPackManifest(input.manifest);
  if (manifest instanceof Error) throw new HttpError(400, `形象包清单无效：${manifest.message}`);
  if (typeof input.source !== 'string' || !input.source.trim()) throw new HttpError(400, '形象包需要 pack.js 源码');
  if (Buffer.byteLength(input.source) > MAX_MODULE) throw new HttpError(413, `pack.js 不能超过 ${MAX_MODULE / 1024} KB`);
  const root = join(dataRoot, directory), target = join(root, manifest.id);
  const staging = join(root, `.${manifest.id}-${randomUUID()}`), retired = `${staging}-old`;
  const explicitOrigin = input.provenance ?? (typeof input.origin === 'object' ? input.origin : undefined);
  const preservedOrigin = explicitOrigin === undefined ? await readMascotPackSource(dataRoot, manifest.id, directory) : explicitOrigin ?? undefined;
  await mkdir(staging, { recursive: true });
  try {
    await writeFile(join(staging, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
    await writeFile(join(staging, 'pack.js'), input.source);
    if (preservedOrigin) {
      await writeFile(join(staging, PUBLICATION_SOURCE_FILE), serializeMascotReceipt(preservedOrigin));
    }
    const existed = await stat(target).then(() => true, () => false);
    if (existed) await rename(target, retired);
    await rename(staging, target);
    if (existed) await rm(retired, { recursive: true, force: true });
  } catch (error) {
    await rm(staging, { recursive: true, force: true });
    throw error;
  }
  const written = (await installed(dataRoot, directory)).find(pack => pack.manifest.id === manifest.id);
  if (!written) throw new HttpError(500, '形象包写入后无法读取');
  return { manifest: written.manifest, hash: written.hash, ...(written.origin ? { origin: written.origin } : {}) };
}

export async function removeMascotPack(dataRoot: string | undefined, id: string): Promise<{ removed: boolean }> {
  if (!dataRoot || !/^[a-z0-9][a-z0-9-]{1,39}$/.test(id)) return { removed: false };
  const target = join(dataRoot, MASCOT_PACK_DIRECTORY, id);
  const existed = await stat(target).then(info => info.isDirectory(), () => false);
  if (existed) await rm(target, { recursive: true, force: true });
  return { removed: existed };
}
