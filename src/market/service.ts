import { makeNoteVisible } from '../note-lifecycle';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, rename, rm, writeFile, stat, lstat, utimes } from 'node:fs/promises';
import { resolve, posix } from 'node:path';
import { checkoutPackage as checkout, contained, parseRepository } from '../git-source';
import type { AuthorizationNotice, RepositoryAuthorization, RepositoryCheckout } from '../github-repository';
import { copyPublication, readNotePublication } from '../note-publication';
import { previewMascotPack } from '../mascot-packs';
import { parseMascotPackManifest } from '../shared/mascot/pack';
import type { NoteCreationOptions } from '../note-create';
import { readPublicationIcon } from '../note-metadata';
import { initializeNoteConfig, requiredConfigFields } from '../note-config';
import { missingConfigFields, noteConfigRef } from '@dsh-workbench/runtime/internal';
import { recordPublicationSource, resolveInstalledNoteSource } from '../updates/publication-source';
import { AdmissionOwner } from '../lifecycle/admission-owner';
import { dependencyKey } from '../core/query-dependencies';
import type { CoreStore } from '../core/store';
import type { JsonValue } from '../core/types';
import type { Caller, CodeEngine } from '../application/contracts';
import { desktopReviewKey, previewDesktopMembers, validateTemplate } from '../desktop-template';
import { MARKET_CACHE_MS, MARKET_CATALOG_URL, MARKET_CATALOG_BYTES, packageAddress, packageFolder, parseCatalog, type MarketCatalog, type MarketEntry } from './catalog';
import type { MarketInstance, MarketLinkChoice, MarketLinkResolution, MarketView, NoteImportJob, NoteImportPreview } from './types';
import { isCompatibilityError, readPublishedArtifact } from '../runtime/published-artifact';
import type { CompatibilityUpgradeRequest } from '../compatibility-upgrade';
import { ProviderDependencyError, type ProviderDependencies } from '../provider-dependencies';

interface MarketHost {
  core: Pick<CoreStore, 'getNoteState' | 'writeNoteState' | 'dependencies' | 'listNotes' | 'getNote' | 'updateNote' | 'listRecords' | 'scanRecords' | 'readRecord' | 'writeRecord' | 'updateRecord'>;
  dataRoot: string;
  createNote: (input: Record<string, unknown>, caller: Caller, options?: Pick<NoteCreationOptions, 'compactSize'>) => Promise<{ id: string }>;
  discardDraft: (request: ReturnType<typeof draftRequest>) => Promise<string | undefined>;
  requireEngine: () => CodeEngine;
  onError: (error: unknown) => void;
  initializeImportedNote?: (noteId: string, requestId: string) => Promise<import('../note-provider-initialization').InitializationStart>;
  registerNoteSource?: (desktopId: string, noteId: string) => Promise<void>;
  resolveInitialState?: (value: JsonValue) => Promise<JsonValue>;
  providerDependencies?: Pick<ProviderDependencies, 'plan' | 'withPlan'>;
  /** Hands a provider installation problem to the user's repair session. */
  repair?: (input: InstallRepair) => Promise<string>;
  /** Proactively reminds and asks the user whether to upgrade confirmed-incompatible notes. */
  offerCompatibilityUpgrade?: (request: CompatibilityUpgradeRequest) => Promise<{ sessionId?: string; sent: boolean }>;
}
export interface InstallRepair { noteId: string; desktopId: string; name: string; problem: string; retry: { previewId: string; desktopId: string; requestId: string } }
interface MarketOptions {
  fetchCatalog?: (url: string, init: RequestInit, notice?: AuthorizationNotice, timeoutMs?: number) => Promise<Response>;
  settings?: () => Promise<import('./settings').MarketSettings | undefined>;
  catalogUrl?: string; fetch?: (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => Promise<Response>; checkout?: RepositoryCheckout; now?: () => number;
}
const JOB = 'note:import:';
const PREVIEW = 'note:import-preview:';
const message = (error: unknown) => error instanceof Error ? error.message : String(error);
const key = (requestId: string) => JOB + createHash('sha256').update(requestId).digest('hex');
const draftRequest = (job: NoteImportJob) => ({desktopId:job.desktopId, name:job.name,
  followingPaused:true, canvasHidden:true, requestId:'market:' + job.requestId});
const previewId = (id: string) => { if (!/^[a-f0-9-]{36}$/.test(id)) throw new Error('无效便笺预览'); return id; };
const sourceKeyOf = (key: string) => { if (!/^[a-f0-9]{64}$/.test(key)) throw new Error('无效便笺来源缓存'); return key; };
/** Repeated reads of a fixed revision with the same tracking policy share a preview. */
const uuidOf = (hash: string) => `${hash.slice(0, 8)}-${hash.slice(8, 12)}-${hash.slice(12, 16)}-${hash.slice(16, 20)}-${hash.slice(20, 32)}`;
/** Installation diagnostics are shared with the UI and must omit local filesystem paths. */
const redactPaths = (text: string) => text.replace(/(?:[A-Za-z]:\\|\/)(?:[^\s'"`()（）]+[\\/])+[^\s'"`()（）]*/g, '[path]');
const UNUSED_MS = 7 * 24 * 60 * 60 * 1000;
interface CachedPreview { key: string; preview: Omit<NoteImportPreview, 'id' | 'source' | 'path' | 'createdAt' | 'sourceKey' | 'usesProviders' | 'providerPlan' | 'providerPlanHash'> }

export class NoteMarket {
  private readonly owner = new AdmissionOwner('便笺市场');
  private readonly controller = new AbortController();
  private readonly pending = new Map<string, Promise<void>>();
  private readonly admission = new Map<string, Promise<NoteImportJob>>();
  private cache?: { catalog: MarketCatalog; fetchedAt: number };
  private loaded?: Promise<void>;
  private refreshing?: Promise<void>;
  private error?: string;
  private readonly authorizations = new Map<symbol, RepositoryAuthorization>();
  private attemptedAt = -Infinity;
  private readonly directory: string;
  private url: string;
  private origins: string[] = [];
  private assets: Record<string, string> = {};
  private readonly now: () => number;
  private readonly checkout: RepositoryCheckout;
  constructor(private readonly host: MarketHost, private readonly options: MarketOptions = {}) {
    this.directory = resolve(host.dataRoot, 'market');
    this.url = options.catalogUrl ?? MARKET_CATALOG_URL;
    this.now = options.now ?? Date.now;
    this.checkout = options.checkout ?? ((address, dir, ref, signal, _notice, path) => checkout(address, dir, ref, signal, path));
  }
  private changed() { this.host.core.dependencies.source('market'); }
  private authorizationNotice(): AuthorizationNotice {
    const operation = Symbol();
    return notice => {
      if (notice) this.authorizations.set(operation, notice);
      else this.authorizations.delete(operation);
      this.changed();
    };
  }
  private parseCachedCatalog(raw: string) {
    const catalog = parseCatalog(raw, this.url, this.origins, this.host.onError);
    if (!catalog.entries.length && raw.trim()) throw new Error('市场目录没有有效条目');
    return catalog;
  }
  private loadCache() {
    return this.loaded ??= (async () => {
      const settings = await this.options.settings?.();
      if (settings) { this.url = settings.catalogUrl; this.origins = [new URL(this.url).origin]; }
      try {
        const saved = JSON.parse(await readFile(resolve(this.directory, 'catalog.json'), 'utf8'));
        if (saved.url === this.url && Number.isFinite(saved.fetchedAt)) {
          const catalog = this.parseCachedCatalog(saved.catalog);
          this.assets = saved.assets ?? {};
          this.cache = {catalog: this.catalogAssets(catalog), fetchedAt: saved.fetchedAt};
        }
      } catch { /* Missing/corrupt local cache is replaced only after a valid fetch. */ }
    })();
  }
  private catalogAssets(catalog: MarketCatalog) {
    for (const entry of catalog.entries) {
      if (entry.icon?.type === 'svg') {
        const src = this.assets[entry.icon.src];
        if (src) entry.icon = {...entry.icon, src};
        else if (this.origins.length) delete entry.icon;
      }
      entry.screenshots = this.origins.length
        ? entry.screenshots.flatMap(src => this.assets[src] ? [this.assets[src]!] : [])
        : entry.screenshots.map(src => this.assets[src] ?? src);
    }
    return catalog;
  }
  private refresh(): Promise<void> {
    if (this.refreshing) return this.refreshing;
    this.attemptedAt = this.now();
    this.refreshing = this.owner.run(async () => {
      try {
        // Device authorization can take minutes. Time only each catalog request,
        // while shutdown still cancels authorization and reading immediately.
        const response = this.options.fetchCatalog
          ? await this.options.fetchCatalog(this.url, {signal: this.controller.signal, redirect: 'error'}, this.authorizationNotice(), 15_000)
          : await (this.options.fetch ?? fetch)(this.url, {signal: AbortSignal.any([this.controller.signal, AbortSignal.timeout(15_000)]), redirect: 'error'});
        if (!response.ok) throw new Error(`市场目录读取失败（${response.status}）`);
        const reader = response.body?.getReader();
        if (!reader) throw new Error('市场目录为空');
        const parts: Uint8Array[] = []; let size = 0;
        try { for (;;) { const { done, value } = await reader.read(); if (done) break; size += value.length; if (size > MARKET_CATALOG_BYTES) throw new Error('市场目录过大'); parts.push(value); } }
        finally { await reader.cancel(); }
        const raw = Buffer.concat(parts).toString('utf8'), catalog = this.parseCachedCatalog(raw), fetchedAt = this.now();
        // Private assets need the native credential too; img elements cannot supply it.
        const assets: Record<string, string> = {};
        if (this.origins.length) for (const entry of catalog.entries) {
          for (const src of [...(entry.icon?.type === 'svg' ? [entry.icon.src] : []), ...entry.screenshots]) {
            if (assets[src]) continue;
            const image = await (this.options.fetchCatalog ?? this.options.fetch ?? fetch)(src, {signal: AbortSignal.any([this.controller.signal, AbortSignal.timeout(15_000)]), redirect: 'error'});
            if (!image.ok) throw new Error(`市场图片读取失败（${image.status}）`);
            const bytes = Buffer.from(await image.arrayBuffer());
            const extension = new URL(src).pathname.split('.').at(-1)?.toLowerCase();
            const mime = ({svg:'image/svg+xml',png:'image/png',jpg:'image/jpeg',jpeg:'image/jpeg',webp:'image/webp',gif:'image/gif'} as Record<string,string>)[extension ?? ''];
            if (!mime || bytes.length > 8 * 1024 * 1024) throw new Error('市场图片类型或大小无效');
            if (extension === 'svg' && (bytes.length > 64 * 1024 || !/<svg[\s>]/.test(bytes.toString('utf8')))) throw new Error('无效市场 SVG 图标');
            assets[src] = `data:${mime};base64,${bytes.toString('base64')}`;
          }
        }
        this.assets = assets;
        this.catalogAssets(catalog);
        await mkdir(this.directory, { recursive: true });
        const temporary = resolve(this.directory, `catalog-${randomUUID()}.tmp`);
        await writeFile(temporary, JSON.stringify({ url: this.url, catalog: raw, assets: this.assets, fetchedAt }));
        await rename(temporary, resolve(this.directory, 'catalog.json'));
        this.cache = { catalog, fetchedAt }; this.error = undefined;
      } catch (error) { this.error = message(error); }
      finally { this.refreshing = undefined; this.changed(); }
    });
    this.changed();
    return this.refreshing;
  }
  /** The catalog already on disk, without waiting for the network; a missing or stale one refreshes in the background. */
  cachedEntries(): Promise<MarketEntry[] | undefined> {
    return this.owner.run(async () => {
      await this.loadCache();
      if (!this.cache || this.now() - Math.max(this.cache.fetchedAt, this.attemptedAt) >= MARKET_CACHE_MS) void this.refresh().catch(this.host.onError);
      return this.cache?.catalog.entries;
    });
  }
  list(refresh = false): Promise<MarketView> {
    return this.owner.run(async () => {
      this.host.core.dependencies.read(dependencyKey('source', 'market'));
      await this.loadCache();
      if (refresh || !this.cache && this.now() - this.attemptedAt >= MARKET_CACHE_MS) {
        if (this.origins.length) void this.refresh().catch(this.host.onError);
        else await this.refresh();
      }
      else if (this.cache && this.now() - Math.max(this.cache.fetchedAt, this.attemptedAt) >= MARKET_CACHE_MS) void this.refresh().catch(this.host.onError);
      // A refresh can finish while the installed note receipts are being read.
      const instances = await this.instances();
      return {
        entries: this.cache?.catalog.entries ?? [], instances, fetchedAt: this.cache?.fetchedAt,
        refreshing: !!this.refreshing, authorization: [...this.authorizations.values()].at(-1), ...(this.error ? { error: this.error } : {}),
      };
    });
  }
  async instances(): Promise<MarketInstance[]> {
    const desktops = await this.host.core.listRecords<{ name: string; archived: boolean }>('desktops');
    const rows = await Promise.all((await this.host.core.listNotes({ includeArchived: true })).map(async ({ value: note }) => {
      if (!note.codeVersion || typeof note.activeDirectory !== 'string') return [];
      const receipt = await resolveInstalledNoteSource(note).catch(() => undefined);
      if (receipt?.kind !== 'note-publication') return [];
      const desktop = desktops.find(row => row.key === note.desktopId)?.value;
      return [{ noteId: note.id, name: note.name, icon: note.icon, desktopId: note.desktopId, desktopName: desktop?.name ?? '桌面', desktopArchived: desktop?.archived ?? false, archived: note.archived, followingPaused:note.followingPaused, source:receipt.repository, path:receipt.template }];
    }));
    return rows.flat();
  }
  /** A published mascot pack's manifest and draw module at its current release, for installation. */
  fetchMascotPack(address: string, path?: string, signal?: AbortSignal): Promise<{ manifest: unknown; source: string; origin: string; provenance: import('../shared/mascot/pack').MascotPackOrigin }> {
    return this.owner.run(async () => {
      await this.loadCache();
      const source = packageAddress(address, this.origins, path), root = resolve(this.directory, 'mascot-downloads', randomUUID());
      const abort = AbortSignal.any([this.controller.signal, ...(signal ? [signal] : [])]);
      try {
        await mkdir(root, { recursive: true });
        const downloaded = await this.checkout(source, resolve(root, 'pack'), undefined, abort, this.authorizationNotice(), path === undefined ? undefined : packageFolder(path));
        const read = async (name: string, max: number) => {
          const file = await contained(downloaded.root, name);
          const info = await lstat(file);
          if (!info.isFile() || info.size > max) throw new Error(`形象包的 ${name} 需要是小于 ${Math.round(max / 1024)} KB 的普通文件`);
          return readFile(file, 'utf8');
        };
        const manifest = JSON.parse(await read('manifest.json', 64 * 1024));
        const code = await read('pack.js', 256 * 1024);
        const origin = downloaded.source, suffix = origin.path === '.' ? '' : `/${origin.path}`;
        const provenance: import('../shared/mascot/pack').MascotPackOrigin = {
          repository: origin.repository,
          commit: origin.commit,
          ref: origin.ref,
          path: origin.path,
          pinned: origin.pinned,
          ...('trackTags' in origin && origin.trackTags ? { trackTags: true } : {}),
        };
        return { manifest, source: code, origin: `${origin.repository}/tree/${origin.commit}${suffix}`, provenance };
      } finally { await rm(root, { recursive: true, force: true }); }
    });
  }
  previewDesktop(address: string, signal?: AbortSignal, path?: string): Promise<import('./types').DesktopMarketPreview> {
    return this.owner.run(async () => {
      await this.loadCache();
      const source = packageAddress(address, this.origins, path), root = resolve(this.directory, 'desktop-previews', randomUUID());
      const abort = AbortSignal.any([this.controller.signal, ...(signal ? [signal] : [])]);
      try {
        await mkdir(root,{recursive:true});
        const notice = this.authorizationNotice();
        const downloaded = await this.checkout(source, resolve(root, 'desktop'), undefined, abort, notice, path === undefined ? undefined : packageFolder(path));

        const manifest = await contained(downloaded.root, 'desktop.json');
        if ((await stat(manifest)).size > 1024 * 1024) throw new Error('桌面发布声明过大');
        const template = validateTemplate(JSON.parse(await readFile(manifest, 'utf8')));
        let readme = '';
        try { const path = await contained(downloaded.root, 'README.md'); if ((await stat(path)).size <= 256 * 1024) readme = await readFile(path, 'utf8'); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
        abort.throwIfAborted();
        const origin = downloaded.source;
        const suffix = origin.path === '.' ? '' : `/${origin.path}`;
        const notes = await previewDesktopMembers(template, this.checkout, resolve(root,'members'), abort);
        return {source: `${origin.repository}/tree/${origin.commit}${suffix}`, requestedSource: source, ...(path ? {path} : {}), review: desktopReviewKey(origin), name: template.name, version:template.version, readme,
          notes, relations: (template.relations ?? []).map(({key, name}) => ({key, name})),
          origin: {repository: origin.repository, commit: origin.commit, template: origin.path, ref: origin.ref, pinned: origin.pinned, ...('trackTags' in origin && origin.trackTags ? {trackTags: true} : {})}};
      } finally {await rm(root, {recursive: true, force: true});}
    });
  }
  private async detectPackageDirectory(dir: string): Promise<{ kind: import('./catalog').MarketKind; name: string; description?: string; version?: string } | undefined> {
    const regularFile = async (name: string, maxBytes: number) => {
      const info = await lstat(resolve(dir, name)).catch(() => undefined);
      return info?.isFile() && !info.isSymbolicLink() && info.size <= maxBytes ? info : undefined;
    };
    if (await regularFile('desktop.json', 1024 * 1024)) {
      try {
        const template = validateTemplate(JSON.parse(await readFile(resolve(dir, 'desktop.json'), 'utf8')));
        return { kind: 'desktop', name: template.name, ...(template.version ? { version: template.version } : {}) };
      } catch { return undefined; }
    }
    if (await regularFile('worka-note.json', 1024 * 1024)) {
      try {
        const definition = await readNotePublication(dir);
        return {
          kind: 'note',
          name: definition.name,
          ...(definition.scenarios ? { description: definition.scenarios } : {}),
          ...(definition.version ? { version: definition.version } : {}),
        };
      } catch { return undefined; }
    }
    if (await regularFile('manifest.json', 64 * 1024) && await regularFile('pack.js', 256 * 1024)) {
      try {
        const parsed = parseMascotPackManifest(JSON.parse(await readFile(resolve(dir, 'manifest.json'), 'utf8')));
        if (!(parsed instanceof Error)) {
          const description = parsed.bodies[0]?.description ?? parsed.eyes[0]?.description;
          return {
            kind: 'mascot',
            name: parsed.name,
            version: parsed.version,
            ...(description ? { description } : {}),
          };
        }
      } catch { return undefined; }
    }
    return undefined;
  }
  inspectLink(address: string, signal?: AbortSignal, path?: string): Promise<MarketLinkResolution> {
    return this.owner.run(async () => {
      await this.loadCache();
      const folder = path === undefined ? undefined : packageFolder(path);
      const source = packageAddress(address, this.origins, folder);
      const parsed = parseRepository(source);
      const abort = AbortSignal.any([this.controller.signal, ...(signal ? [signal] : [])]);
      const root = resolve(this.directory, 'link-inspections', randomUUID());
      let kindAtTarget: import('./catalog').MarketKind | undefined;
      let resolvedSource = source;
      let resolvedPath = folder;
      try {
        await mkdir(root, { recursive: true });
        const downloaded = await this.checkout(source, resolve(root, 'checkout'), undefined, abort, this.authorizationNotice(), folder);
        abort.throwIfAborted();
        const direct = await this.detectPackageDirectory(downloaded.root);
        if (direct) {
          kindAtTarget = direct.kind;
        } else {
          const skipNames = new Set(['.git', 'node_modules', 'worka-prebuilt', 'output', 'extensions', '.sdk', '.build']);
          const choices: MarketLinkChoice[] = [];
          let visited = 0;
          const scan = async (dir: string, rel: string, depth: number) => {
            if (depth > 4 || visited >= 256) return;
            const entries = (await readdir(dir, { withFileTypes: true }).catch(() => [])).sort((a, b) => a.name.localeCompare(b.name));
            for (const entry of entries) {
              if (!entry.isDirectory() || entry.isSymbolicLink() || entry.name.startsWith('.') || skipNames.has(entry.name)) continue;
              visited++;
              if (visited > 256) break;
              const childRel = rel ? `${rel}/${entry.name}` : entry.name;
              const childDir = resolve(dir, entry.name);
              const detected = await this.detectPackageDirectory(childDir);
              if (detected) {
                const fullPath = downloaded.source.path === '.' ? childRel : posix.join(downloaded.source.path, childRel);
                const choiceSource = parsed.tree.length
                  ? `${downloaded.source.repository}/tree/${downloaded.source.ref.split('/').map(encodeURIComponent).join('/')}/${fullPath.split('/').map(encodeURIComponent).join('/')}`
                  : downloaded.source.repository;
                choices.push({
                  kind: detected.kind,
                  path: fullPath,
                  source: choiceSource,
                  ...(parsed.tree.length ? {} : { choicePath: fullPath }),
                  name: detected.name,
                  ...(detected.description ? { description: detected.description } : {}),
                  ...(detected.version ? { version: detected.version } : {}),
                });
                continue; // Do not descend into discovered packages (e.g. embedded desktop notes).
              }
              await scan(childDir, childRel, depth + 1);
            }
          };
          await scan(downloaded.root, '', 1);
          if (!choices.length) {
            throw new Error('此链接未包含可识别的便笺、桌面或形象发布包，请提供具体的作品目录链接。');
          }
          if (choices.length > 1) {
            return { kind: 'choices', source, commit: downloaded.source.commit, choices };
          }
          const single = choices[0]!;
          kindAtTarget = single.kind;
          resolvedSource = single.source;
          resolvedPath = single.choicePath;
        }
      } finally {
        await rm(root, { recursive: true, force: true });
      }
      if (kindAtTarget === 'desktop') {
        return { kind: 'desktop', preview: await this.previewDesktop(resolvedSource, signal, resolvedPath) };
      }
      if (kindAtTarget === 'mascot') {
        const fetched = await this.fetchMascotPack(resolvedSource, resolvedPath, signal);
        const pack = await previewMascotPack(this.host.dataRoot, { manifest: fetched.manifest, source: fetched.source, origin: fetched.provenance });
        const packPath = fetched.provenance.path !== '.' ? fetched.provenance.path : undefined;
        return {
          kind: 'mascot',
          source: parsed.tree.length ? resolvedSource : fetched.provenance.repository,
          ...(parsed.tree.length ? {} : packPath ? { path: packPath } : {}),
          pack,
        };
      }
      return { kind: 'note', preview: await this.preview(resolvedSource, signal, undefined, resolvedPath) };
    });
  }
  /** A fixed commit never changes, so its publication is downloaded once and shared by previews, installs and retries. */
  private sourceKey(repository: string, commit: string, path: string) { return createHash('sha256').update(`${repository}\n${commit.toLowerCase()}\n${path}`).digest('hex'); }
  private async installationSource(preview: NoteImportPreview) {
    const root = resolve(this.directory, 'sources', sourceKeyOf(preview.sourceKey));
    const directory = resolve(root, 'source');
    try { await readPublishedArtifact(directory, undefined, {standaloneNote:true}); }
    catch (error) { if (!isCompatibilityError(error)) throw error; }
    // Startup prunes by the last use of these bytes, including previews reopened by ID.
    const now = new Date(this.now());
    await utimes(root, now, now).catch(() => {});
    return directory;
  }
  private async installationProviders(preview: NoteImportPreview, signal?: AbortSignal) {
    return this.planProviders(await this.installationSource(preview), signal);
  }
  private async planProviders(directory: string, signal?: AbortSignal): Promise<Pick<NoteImportPreview, 'usesProviders' | 'providerPlan' | 'providerPlanHash'>> {
    const {providers:requirements, prerequisites} = await readNotePublication(directory);
    if (!requirements) return {usesProviders:!!prerequisites?.length};
    if (!this.host.providerDependencies) throw new ProviderDependencyError('当前 Worka 不支持安装这个便笺的 Provider 依赖，请更新后重试');
    const providerPlan = await this.host.providerDependencies.plan(requirements, signal);
    const signature = providerPlan.map(plan => [plan.packageName, plan.range, plan.requirementSource ?? null, plan.version, plan.source ?? null, plan.integrity])
      .sort((a, b) => String(a[0]).localeCompare(String(b[0])));
    return { usesProviders:true, providerPlan, providerPlanHash: createHash('sha256').update(JSON.stringify(signature)).digest('hex') };
  }
  private async cachedPreview(key: string): Promise<CachedPreview | undefined> {
    const root = resolve(this.directory, 'sources', key);
    try {
      return JSON.parse(await readFile(resolve(root, 'preview.json'), 'utf8')) as CachedPreview;
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error; return undefined; }
  }
  private async savedPreview(id: string) {
    return (await this.host.core.readRecord<NoteImportPreview>('records', PREVIEW + previewId(id)))?.value;
  }
  preview(address: string, signal?: AbortSignal, existingId?: string, path?: string): Promise<NoteImportPreview> {
    return this.owner.run(async () => {
      const abort = AbortSignal.any([this.controller.signal, ...(signal ? [signal] : [])]);
      await this.loadCache();
      const source = packageAddress(address, this.origins, path);
      if (path !== undefined) path = packageFolder(path);
      if (existingId) {
        const saved = await this.savedPreview(existingId);
        if (!saved || saved.source !== source || path !== undefined && saved.path !== path) throw new Error('便笺预览不存在，请重新读取链接');
        const next = {...saved, providerPlan: undefined, providerPlanHash: undefined, ...await this.installationProviders(saved, abort)};
        await this.host.core.writeRecord('records', PREVIEW + saved.id, next);
        return next;
      }
      const parsed = parseRepository(source), pinnedCommit = /^[a-f0-9]{40}$/i.test(parsed.tree[0] ?? '') ? parsed.tree[0]! : undefined;
      let cached = pinnedCommit ? await this.cachedPreview(this.sourceKey(parsed.repository, pinnedCommit, parsed.tree.slice(1).join('/') || '.')) : undefined;
      if (!cached) cached = await this.download(source, abort, path);
      abort.throwIfAborted();
      // Cached bytes belong to a commit; branch/pin provenance belongs to this request.
      const origin = pinnedCommit
        ? {repository: parsed.repository, template: parsed.tree.slice(1).join('/') || '.', commit: pinnedCommit, ref: pinnedCommit, pinned: true}
        : cached.preview.origin;
      const id = uuidOf(createHash('sha256').update(JSON.stringify([cached.key, source, origin.ref, origin.pinned, origin.trackTags])).digest('hex'));
      const preview: NoteImportPreview = { ...cached.preview, origin, id, source, ...(path ? {path} : {}), sourceKey: cached.key, createdAt: this.now() };
      Object.assign(preview, await this.installationProviders(preview, abort));
      await this.host.core.writeRecord('records', PREVIEW + preview.id, preview);
      return preview;
    });
  }
  private async download(source: string, abort: AbortSignal, path?: string): Promise<CachedPreview> {
    const staging = resolve(this.directory, 'sources', `.staging-${randomUUID()}`);
    await mkdir(staging, { recursive: true });
    try {
      const downloaded = await this.checkout(source, resolve(staging, 'checkout'), undefined, abort, this.authorizationNotice(), path);
      abort.throwIfAborted();
      const manifest = await lstat(resolve(downloaded.root, 'worka-note.json')).catch(error => {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new Error('此目录缺少 worka-note.json 发布声明，请提供便笺所在的 GitHub 目录链接。', { cause: error });
        throw error;
      });
      if (!manifest.isFile() || manifest.size > 1024 * 1024) throw new Error('发布声明需要小于 1 MiB 的普通文件');
      const definition = await readNotePublication(downloaded.root);
      await copyPublication(downloaded.root, resolve(staging, 'source'), definition,{standaloneNote:true, allowIncompatibleAbi:true});
      let compatibilityWarning: string | undefined;
      try { await readPublishedArtifact(resolve(staging, 'source'),undefined,{standaloneNote:true}); }
      catch (error) {
        if (isCompatibilityError(error)) compatibilityWarning = redactPaths(message(error));
        else throw error;
      }
      let readme = '';
      try { const path = await contained(downloaded.root, 'README.md'); if ((await stat(path)).size <= 256 * 1024) readme = await readFile(path, 'utf8'); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      const origin = { repository: downloaded.source.repository, template: downloaded.source.path, ref: downloaded.source.ref, commit: downloaded.source.commit, pinned: downloaded.source.pinned, ...(downloaded.source.trackTags ? {trackTags: true as const} : {}) };
      const key = this.sourceKey(origin.repository, origin.commit, origin.template);
      const cached: CachedPreview = { key, preview: { name: definition.name, version:definition.version, scenarios: definition.scenarios, icon: await readPublicationIcon(resolve(staging, 'source')), readme,
        requiredConfig: [], requiredConfigKnown: false, onboarding: definition.onboarding, origin,
        ...(compatibilityWarning ? { compatibilityWarning } : {}) } };
      await rm(resolve(staging, 'checkout'), { recursive: true, force: true });
      await writeFile(resolve(staging, 'preview.json'), JSON.stringify(cached));
      abort.throwIfAborted();
      const target = resolve(this.directory, 'sources', key);
      // Another download of the same commit may have finished first; its copy is identical.
      try { await rename(staging, target); }
      catch (error) { if (!['EEXIST', 'ENOTEMPTY', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error; }
      return cached;
    } finally { await rm(staging, { recursive: true, force: true }); }
  }
  install(input: { previewId: string; desktopId: string; requestId: string; retry?: boolean; providerPlanHash?: string }, caller: Caller = { kind: 'user' }, signal?: AbortSignal): Promise<NoteImportJob> {
    return this.owner.run(async () => {
      if (caller.kind !== 'user' && caller.kind !== 'agent') throw new Error('便笺安装需要用户或原生 Agent 调用');
      if (caller.replay || caller.dryRun) throw new Error('Market installs are disabled during replay or trial runs');
      if (caller.kind === 'agent' && !caller.sessionId) throw new Error('请在原生 DSH 会话中安装便笺');
      const abort = AbortSignal.any([this.controller.signal, ...(signal ? [signal] : [])]);
      abort.throwIfAborted();
      if (!input.requestId.trim() || input.requestId.length > 200) throw new Error('无效安装请求 ID');
      const recordKey = key(input.requestId);
      const previous = this.admission.get(recordKey);
      if (previous) return previous.then(job => {
        abort.throwIfAborted();
        if (job.previewId !== input.previewId || job.desktopId !== input.desktopId) throw new Error('该 requestId 已用于另一份安装请求');
        return job;
      });
      const request = Promise.resolve().then(async () => {
        abort.throwIfAborted();
        const preview = await this.savedPreview(input.previewId);
        if (!preview) throw new Error('便笺预览不存在，请重新读取链接');
        const desktop = await this.host.core.readRecord<{ name?: string; archived: boolean }>('desktops', input.desktopId);
        if (!desktop || desktop.value.archived) throw new Error('目标桌面不可用');
        let job = (await this.host.core.readRecord<NoteImportJob>('records', recordKey))?.value;
        if (job && (job.previewId !== input.previewId || job.desktopId !== input.desktopId)) throw new Error('该 requestId 已用于另一份安装请求');
        if (job?.status === 'completed' || this.pending.has(recordKey) || job && !input.retry) return job!;
        if (job?.cleanupPending) job = await this.patch(recordKey, {...await this.discardFailedDraft(job), cleanupPending:false});
        const plan = await this.installationProviders(preview, abort);
        const approvedPlan = input.providerPlanHash ?? job?.providerPlanHash;
        if (plan.providerPlanHash && caller.kind === 'user' && approvedPlan !== plan.providerPlanHash)
          throw new ProviderDependencyError('依赖安装计划已变化，请重新读取便笺详情，确认后再次添加');
        if (input.providerPlanHash && plan.providerPlanHash !== input.providerPlanHash)
          throw new ProviderDependencyError('依赖安装计划已变化，请重新读取便笺详情后确认');
        abort.throwIfAborted();
        const currentDesktop = await this.host.core.readRecord<{ archived: boolean }>('desktops', input.desktopId);
        if (!currentDesktop || currentDesktop.value.archived) throw new Error('目标桌面不可用');
        abort.throwIfAborted();
        job = { ...job, initializeOnInstall: job?.initializeOnInstall ?? (caller.kind === 'user'), requestId: input.requestId, previewId: preview.id, desktopId: input.desktopId, source: preview.source, path:preview.path, name: preview.name,
          status: 'running', stage: '准备便笺', error: undefined, providerPlanHash: plan.providerPlanHash, providerPlan: plan.providerPlan,
          ...(plan.providerPlan ? { pinnedSource: `${preview.origin.repository}/tree/${preview.origin.commit}${preview.origin.template === '.' ? '' : '/' + preview.origin.template.split('/').map(encodeURIComponent).join('/')}` } : {}),
          createdAt: job?.createdAt ?? this.now(), updatedAt: this.now() };
        await this.host.core.writeRecord('records', recordKey, job);
        const task = this.owner.run(() => this.perform(recordKey, preview, caller.kind === 'user'));
        this.pending.set(recordKey, task);
        void task.catch(this.host.onError).finally(() => this.pending.delete(recordKey));
        return job;
      });
      this.admission.set(recordKey, request);
      try { return await request; } finally { if (this.admission.get(recordKey) === request) this.admission.delete(recordKey); }
    });
  }
  private async patch(recordKey: string, update: Partial<NoteImportJob>) {
    return (await this.host.core.updateRecord<NoteImportJob>('records', recordKey, value => ({ ...value!, ...update, updatedAt: this.now() }))).value;
  }
  private async perform(recordKey: string, preview: NoteImportPreview, repair: boolean) {
    const signal = this.controller.signal;
    try {
      let job = (await this.host.core.readRecord<NoteImportJob>('records', recordKey))!.value;
      const sourceDirectory = await this.installationSource(preview);
      const approved = await this.planProviders(sourceDirectory, signal);
      if (approved.providerPlanHash !== job.providerPlanHash || approved.providerPlan?.length && !job.providerPlan?.length) throw new ProviderDependencyError('依赖安装计划已变化，请重新读取便笺详情，确认后再次添加');
      const definition = await readNotePublication(sourceDirectory);
      signal.throwIfAborted();
      if (!job.noteId || !await this.host.core.getNote(job.noteId)) {
        const note = await this.host.createNote(draftRequest(job), {kind: 'user'}, {compactSize: definition.compactSize});
        job = await this.patch(recordKey, { noteId: note.id, prepared:false });
      }
      const note = await this.host.core.getNote(job.noteId!);
      if (!note) throw new Error('这次安装的便笺已删除；重新添加请使用新的请求');
      if (!job.prepared) {
        signal.throwIfAborted();
        await this.patch(recordKey, { stage: '复制发布文件' });
        const target = note.value.codePath;
        if (!target) throw new Error('便笺没有作者目录');
        if (!definition.files.includes('README.md')) await rm(resolve(target, 'README.md'), {force:true});
        await copyPublication(sourceDirectory, target, definition);
        await recordPublicationSource(target, preview.origin);
        await initializeNoteConfig(this.host.core, note.key);
        await this.host.core.updateNote(note.key, { publicationDefinition: definition as unknown as JsonValue,
          templateSource: { repository: preview.origin.repository, path: preview.origin.template, ref: preview.origin.ref, commit: preview.origin.commit, pinned: preview.origin.pinned } });
        job = await this.patch(recordKey, { prepared: true });
      }
      signal.throwIfAborted();
      let incompatibleReason: string | undefined;
      if (!note.value.codeVersion) {
        await this.patch(recordKey, { stage: '校验并加载便笺' });
        const activate = async () => {
          const result = await this.host.requireEngine().activatePublished(note.key, signal);
          if (!result.accepted || ('ok' in result && result.ok === false)) throw new Error('便笺激活未完成');
        };
        try {
          if (job.providerPlan?.length) {
            if (!this.host.providerDependencies) throw new ProviderDependencyError('当前宿主不支持 Provider 依赖安装');
            await this.host.providerDependencies.withPlan(job.providerPlan, activate);
          } else await activate();
        } catch (error) {
          signal.throwIfAborted();
          if (isCompatibilityError(error)) incompatibleReason = redactPaths(message(error));
          else throw error;
        }
      }
      signal.throwIfAborted();
      if (incompatibleReason !== undefined) {
        await makeNoteVisible({ core: this.host.core, registerNoteSource: this.host.registerNoteSource }, note.key, 'unhide');
        let repairSessionId: string | undefined;
        if (repair && this.host.offerCompatibilityUpgrade) {
          try {
            const offered = await this.host.offerCompatibilityUpgrade({
              desktopId: job.desktopId,
              requestId: `market-compat:${job.requestId}`,
              trigger: 'import',
              notes: [{ id: note.key, name: preview.name, desktopId: job.desktopId, problem: incompatibleReason }],
            });
            repairSessionId = offered.sessionId;
          } catch (cause) { this.host.onError(cause); }
        }
        await this.patch(recordKey, {
          status: 'completed',
          stage: '已添加，版本不兼容需升级',
          followingPaused: true,
          needsSetup: true,
          missingConfig: [],
          error: incompatibleReason,
          ...(repairSessionId ? { repairSessionId } : {}),
        });
        this.changed();
        return;
      }
      const config = (await this.host.core.readRecord<Record<string, JsonValue>>('states', noteConfigRef(note.key)))?.value;
      const missingConfig = missingConfigFields(config, requiredConfigFields((await this.host.core.getNote(note.key))?.value));
      await makeNoteVisible({ core: this.host.core, registerNoteSource: this.host.registerNoteSource }, note.key, 'unhide');
      let setupError: string | undefined;
      let needsSetup = missingConfig.length > 0;
      if (job.initializeOnInstall && this.host.initializeImportedNote) {
        try {
          const result = await this.host.initializeImportedNote(note.key, 'market-install:' + job.requestId);
          needsSetup ||= !!(result.executionId || result.sessionId);
        } catch (error) {
          if (signal.aborted) throw error;
          setupError = redactPaths(message(error));
          needsSetup = true;
        }
      }
      const followingPaused = (await this.host.core.getNote(note.key))?.value.followingPaused === true;
      await this.patch(recordKey, {status: 'completed', stage: followingPaused ? '已添加，自动运行已暂停' : needsSetup ? '已添加，需要完成设置' : '已添加', followingPaused, needsSetup, missingConfig, error: setupError});
      this.changed();
    } catch (error) {
      const failed = (await this.host.core.readRecord<NoteImportJob>('records', recordKey))!.value;
      let discarded: Partial<NoteImportJob>;
      try { discarded = await this.discardFailedDraft(failed); }
      catch (cleanupError) {
        await this.patch(recordKey,{status:'failed',stage:'安装未完成',cleanupPending:true,
          error:redactPaths(message(error) + '\n' + message(cleanupError))});
        return;
      }
      const job = await this.patch(recordKey, { ...discarded, status: signal.aborted ? 'interrupted' : 'failed', stage: signal.aborted ? '安装已中断' : '安装未完成', error: redactPaths(message(error)) });
      if (!signal.aborted && repair && error instanceof ProviderDependencyError && this.host.repair && job.noteId && !job.repairSessionId) {
        try {
          const sessionId = await this.host.repair({ noteId: job.noteId, desktopId: job.desktopId, name: job.name, problem: job.error ?? '',
            retry: { previewId: job.previewId, desktopId: job.desktopId, requestId: job.requestId } });
          await this.patch(recordKey, { stage: '正在由 Agent 修复', repairSessionId: sessionId });
        } catch (cause) { this.host.onError(cause); }
      }
    }
  }
  async status(requestId?: string, desktopId?: string): Promise<NoteImportJob[]> {
    if (requestId) { const row = await this.host.core.readRecord<NoteImportJob>('records', key(requestId)); return row && (!desktopId || row.value.desktopId === desktopId) ? [row.value] : []; }
    const jobs: NoteImportJob[] = [];
    for await (const row of this.host.core.scanRecords<NoteImportJob>('records', { prefix: JOB, ...(desktopId ? { filters: [{ field: 'desktopId', value: desktopId }] } : {}) })) jobs.push(row.value);
    return jobs.sort((a, b) => b.updatedAt - a.updatedAt);
  }
  private async discardFailedDraft(job: NoteImportJob) {
    const noteId = await this.host.discardDraft(draftRequest(job));
    return noteId ? {noteId, prepared:false} : {};
  }
  async recover() {
    for (const status of ['failed','interrupted','running'] as const) for await (const row of this.host.core.scanRecords<NoteImportJob>('records', { prefix: JOB, filters: [{ field: 'status', value: status }] })) {
      const job = row.value;
      let discarded: Partial<NoteImportJob>;
      try { discarded = await this.discardFailedDraft(job); }
      catch (error) {
        await this.patch(row.key, {status:status === 'running' ? 'interrupted' : status, stage:'安装未完成',cleanupPending:true,
          error:job.error ?? redactPaths(message(error))});
        this.host.onError(error); continue;
      }
      if (status === 'running') await this.patch(row.key,{...discarded, status:'interrupted',stage:'上次安装已中断，可重试'});
      else if (job.cleanupPending || discarded.noteId && (discarded.noteId !== job.noteId || job.prepared !== false)) await this.patch(row.key,{...discarded,cleanupPending:false});
    }
    await this.prune().catch(this.host.onError);
  }
  /** Drop downloads nobody opened for a week. Unfinished installs keep theirs so a retry needs no network. */
  private async prune() {
    const kept = new Set<string>();
    for (const status of ['failed', 'interrupted'] as const) for await (const row of this.host.core.scanRecords<NoteImportJob>('records', { prefix: JOB, filters: [{ field: 'status', value: status }] })) {
      const preview = await this.savedPreview(row.value.previewId);
      if (preview?.sourceKey) kept.add(preview.sourceKey);
    }
    const root = resolve(this.directory, 'sources');
    let names: string[];
    try { names = await readdir(root); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
    for (const name of names) {
      if (kept.has(name)) continue;
      const path = resolve(root, name), staging = name.startsWith('.staging-');
      if (!staging && this.now() - (await stat(path)).mtimeMs < UNUSED_MS) continue;
      await rm(path, { recursive: true, force: true });
    }
  }
  close() { this.controller.abort(); return this.owner.close(); }
}
