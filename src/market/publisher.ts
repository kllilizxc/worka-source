import { mapDesktopMembers } from '../desktop-member-queue';
import { HttpError } from '../http/status-error';
import { PREBUILT, preparePublishedNote, readPublishedArtifact } from '../runtime/published-artifact';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile, rm, rename, lstat } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { unzipSync } from 'fflate';
import type { CoreStore } from '../core/store';
import { dependencyKey } from '../core/query-dependencies';
import { AdmissionOwner } from '../lifecycle/admission-owner';
import { type ForkOrigin, PUBLICATION_LIMITS, checkPublicationBytes, checkPublicationCount, publicationFile, publicationFileAliases, publicationPath, publishedDependencyFile, readNotePublication } from '../note-publication';
import { isGitAttributes, publicationGitAttributes } from '../publication-transport';
import { completePublicationSource } from '../publication-source-files';
import { publicationHash } from '../published-note-source';
import { repositoryIdentity } from '../updates/repository-source';
import { readPublicationSource, recordPublicationSource, resolvePublicationSource } from '../updates/publication-source';
import { gitBlob, publicationTree, planSourceRelease, replaceRepositorySubtree, sourceReleaseTrailer, writeSourceRelease, type SourceRelease, type VersionBump } from './source-release';
import { applySelectedHunks, computeDiffHunks, decodeUtf8Text, isPrivateContributionPath, readUpstreamPackageFiles, renderUnifiedDiff, submitContribution, type ContributionFileChange, type ContributionInspection, type ContributionSelection, type FrozenContribution } from './contributions';
import { validateTemplate, type DesktopTemplates } from '../desktop-template';
import { ARCHIVE_BYTES, DESKTOP_SOURCE_MAX_BYTES } from '../desktop-source-project';
import { DESKTOP_EXTENSION, readDesktopExtension } from '../desktop-extension-publication';
import { parseProviderSource } from '../provider-requirements';
import { ApiError, type GitHubRepositories, type GitHubPublicationClient } from '../github-repository';
import { contained, parseRepository } from '../git-source';
import { MARKET_CATALOG_URL, type MarketKind } from './catalog';
import { installMascotPack, listMascotPacks, MASCOT_PACK_DIRECTORY, readMascotPackSource } from '../mascot-packs';
import { parseMascotPackManifest } from '../shared/mascot/pack';
import { publicationStore, submitCatalogListing } from './submissions';
export { publicationStore } from './submissions';
import type { MarketSettings } from './settings';
import { PRIVATE_MEMBER_REASON, type PublicationJob, type PublicationPreview, type PublicationTarget } from './types';

type Files = Record<string, string>; // Frozen bytes, base64 encoded. Never instance state.
type Association = {repository:string; path?:string; commit?:string; marketId:string; version?:string; private?:boolean; author?:string; name?:string; description?:string; forkedFrom?:ForkOrigin};
interface Draft extends Omit<PublicationPreview, 'version'|'repository'|'createPrivate'|'path'> { release?:SourceRelease; contribution?:FrozenContribution; priorTarget?:Pick<Association,'repository'|'commit'>|null; filesData: Files; uploaded?: Record<string,string[]>; forkedFrom?:ForkOrigin; sourceCommit?: string }
interface Ports {
  core: Pick<CoreStore, 'listNotes'|'getNote'|'updateNote'|'readRecord'|'writeRecord'|'updateRecord'|'deleteRecord'|'scanRecords'|'dependencies'>;
  dataRoot:string;
  desktops: {list(): Promise<import('../core/types').DesktopRecord[]>};
  exportDesktop: DesktopTemplates['export'];
  publishing: GitHubRepositories['publishing'];
  publicGitHubMetadata: GitHubRepositories['publicGitHubMetadata'];
  isPublishingHost: (origin:string) => Promise<boolean>;
  settings: () => Promise<MarketSettings | undefined>;
}
const prefix = 'market:publish:';
const hash = (value:string | Uint8Array) => createHash('sha256').update(value).digest('hex');
const repoPath = (repo:string) => '/repos/' + repo.split('/').map(encodeURIComponent).join('/');
const id = (value:string) => { if (!/^[a-f0-9-]{36}$/.test(value)) throw new Error('无效发布 ID'); return value; };
const currentJob = (job:PublicationJob) => 'schemaVersion' in job && job.schemaVersion === 4;
const missing = (error:unknown) => error instanceof ApiError && error.status === 404;
/** Small UTF-8 files travel inside the tree request: one API call instead of one per file. */
const inlineText = (bytes:Buffer) => {
  if (bytes.length > 256*1024 || bytes.includes(0)) return undefined;
  const text = bytes.toString('utf8');
  return Buffer.from(text,'utf8').equals(bytes) ? text : undefined;
};
const message = (error:unknown) => error instanceof Error ? error.message : String(error);
async function shareableUpstream(source:ForkOrigin, isPublishingHost:Ports['isPublishingHost']):Promise<ForkOrigin|undefined> {
  const address = source.repository;
  let web:URL, repository:string;
  try {
    web = new URL('https://'+repositoryIdentity(address));
    if (/^ssh:/i.test(address)) web.port = ''; // SSH transport ports do not identify web endpoints.
    if (web.pathname.split('/').length !== 3) return; // A release origin identifies one owner and one repository.
    repository = parseRepository(web.href).repository;
  } catch { return; }
  // A Git remote may use a local SSH alias. Only a configured site establishes its web identity.
  if (!/^https:/i.test(address) && !await isPublishingHost(web.origin)) return;
  return {...source,repository};
}
function view(draft:Draft, job?:PublicationJob): PublicationPreview {
  if (draft.contribution) {
    const c = draft.contribution;
    const path = c.path && c.path !== '.' ? c.path : undefined;
    return {
      id: draft.id, kind: draft.kind, objectId: draft.objectId, name: draft.name, description: draft.description,
      destination: 'contribute', repository: c.repository, ...(path ? {path} : {}),
      createPrivate: false, version: c.baseBranch, files: draft.files, createdAt: draft.createdAt,
      ...(job ? {job} : {}),
    };
  }
  const release = draft.release!;
  const path = release.path && release.path !== '.' ? release.path : undefined;
  return {id:draft.id, kind:draft.kind, objectId:draft.objectId, name:draft.name, description:draft.description,
    repository:release.repository, ...(path ? {path} : {}), ...(draft.destination ? {destination:draft.destination} : {}),
    createPrivate:release.private, version:release.version, files:draft.files,
    createdAt:draft.createdAt, ...(job ? {job} : {}), ...(job?.replacement ? {replacement:job.replacement} : {})};
}
function containsCredential(bytes: Uint8Array, dependency: boolean) {
  const text = Buffer.from(bytes).toString('utf8');
  if (/\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})\b/.test(text)) return true;
  const header = /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/;
  if (!dependency) return header.test(text);
  // Verified libraries can contain PEM parser delimiters. Keep rejecting actual
  // key bodies, including keys embedded in escaped JavaScript/JSON strings.
  const decoded = text.replaceAll('\\r', '\r').replaceAll('\\n', '\n');
  return /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----\s*(?:(?:Proc-Type|DEK-Info):[^\r\n]*\r?\n\s*)*(?:[A-Za-z0-9+/=][\t \r\n]*){32,}/.test(decoded);
}
/** Validate the exact snapshot, including each desktop member's own artifact authority. */
/** A mascot pack is exactly its manifest, its draw module and a README, nothing else. */
const MASCOT_FILES = new Set(['manifest.json', 'pack.js', 'README.md']);
function validateMascotSnapshot(files: Record<string, Uint8Array>) {
  for (const path of Object.keys(files)) if (!MASCOT_FILES.has(path)) throw new Error(`形象包只能包含 manifest.json、pack.js 和 README.md：${path}`);
  if (!files['manifest.json'] || !files['pack.js']) throw new Error('形象包需要 manifest.json 和 pack.js');
  const manifest = parseMascotPackManifest(JSON.parse(Buffer.from(files['manifest.json']).toString('utf8')));
  if (manifest instanceof Error) throw new Error(`形象包清单无效：${manifest.message}`);
  if (files['pack.js'].length > 256 * 1024) throw new Error('pack.js 不能超过 256 KB');
  for (const [path, bytes] of Object.entries(files)) if (containsCredential(bytes, false)) throw new Error(`发布文件可能包含凭据：${path}`);
}
async function validateSnapshot(stage: string, kind: MarketKind, files: Record<string, Uint8Array>, origin: string, privateRepository: boolean) {
  if (kind === 'mascot') return validateMascotSnapshot(files);
  const roots: string[] = [], extensions: string[] = [];
  const providerSource = (source: string) => {
    const providerOrigin = new URL(parseProviderSource(source).repository).origin;
    if (origin === 'https://github.com' && !privateRepository && providerOrigin !== origin)
      throw new Error('内部 Provider 引用不能发布到公共市场');
  };
  if (kind === 'note') roots.push('');
  else {
    const template = validateTemplate(JSON.parse(Buffer.from(files['desktop.json'] ?? []).toString('utf8')));
    for (const extension of template.extensions ?? []) {
      extensions.push(extension.path + '/');
      if (extension.source) providerSource(extension.source);
    }
    for (const note of template.notes) if (note.source && !note.source.repository) {
      if (note.source.path !== '.' && !publicationFile(note.source.path)) throw new Error('市场桌面便笺路径无效');
      roots.push(note.source.path === '.' ? '' : note.source.path + '/');
    }
  }
  const candidate = (path: string) => roots.some(prefix => path.startsWith(prefix) && publishedDependencyFile(path.slice(prefix.length)))
    || extensions.some(prefix => path.startsWith(prefix) && publishedDependencyFile(PREBUILT + path.slice(prefix.length)));
  let size = 0;
  const sizeLimit = kind === 'desktop' ? DESKTOP_SOURCE_MAX_BYTES : PUBLICATION_LIMITS.bytes;
  // Desktop source projects already bound complete source + runtime snapshots
  // to 8192 files. Retain the smaller authored-source budget separately below.
  const count = Object.keys(files).length;
  checkPublicationCount(count,0);
  for (const [path, bytes] of Object.entries(files)) {
    if (!publicationFile(path) && !candidate(path)) throw new Error(`发布文件不允许：${path}`);
    size += bytes.length;
    checkPublicationBytes(bytes.length,size,candidate(path),sizeLimit);
  }
  // Lexical candidates are safe to stage, but cannot be uploaded until their own
  // manifest, closure and hashes authorize these exact bytes below.
  for (const [path, bytes] of Object.entries(files)) {
    const target = resolve(stage, path); await mkdir(dirname(target), { recursive: true }); await writeFile(target, bytes);
  }
  const verified = new Set<string>(), dependencies = new Set<string>();
  for (const prefix of roots) {
    const directory = prefix ? await contained(stage, prefix) : stage;
    const definition = await readNotePublication(directory);
    for (const requirement of Object.values(definition.providers ?? {})) providerSource(requirement.source);
    const artifact = await readPublishedArtifact(directory);
    verified.add(prefix + PREBUILT + 'manifest.json');
    for (const file of Object.keys(artifact.files)) {
      verified.add(prefix + PREBUILT + file);
      if (publishedDependencyFile(PREBUILT + file)) dependencies.add(prefix + PREBUILT + file);
    }
  }
  for (const prefix of extensions) {
    const artifact = await readDesktopExtension(await contained(stage, prefix));
    verified.add(prefix + DESKTOP_EXTENSION);
    for (const file of Object.keys(artifact.files)) {
      verified.add(prefix + file);
      if (publishedDependencyFile(PREBUILT + file)) dependencies.add(prefix + file);
    }
  }
  let authored = 0;
  for (const [path, bytes] of Object.entries(files)) {
    if (!publicationFile(path) && !dependencies.has(path)) throw new Error(`发布依赖未由预构建产物验证：${path}`);
    if (!verified.has(path)) checkPublicationCount(count,++authored);
    if (containsCredential(bytes, dependencies.has(path))) throw new Error(`发布文件可能包含凭据：${path}`);
  }
}
/** One durable intent owns the frozen package, source commit and version tag.
 * Unknown network outcomes are reconciled using saved SHAs and deterministic refs. */
export class MarketPublisher {
  private owner = new AdmissionOwner('市场发布');
  private controller = new AbortController();
  private active = new Map<string, Promise<void>>();
  private tail:Promise<void> = Promise.resolve();
  private admissions = new Map<string,Promise<PublicationJob>>();
  constructor(private ports:Ports) {}
  private directory(op:string) { return resolve(this.ports.dataRoot,'market','publications',id(op)); }
  private async draft(op:string):Promise<Draft> {
    const value = JSON.parse(await readFile(resolve(this.directory(op),'snapshot.json'),'utf8'));
    if (!value?.release?.repository && !value?.contribution?.repository) throw new HttpError(409,'发布快照已过期，请重新预览','publication-conflict');
    if (value.contribution && Object.keys(value.contribution.changes).some(isPrivateContributionPath))
      throw new HttpError(409, '贡献快照含私有文件，请重新预览', 'publication-conflict');
    return value;
  }
  private async save(draft:Draft) {
    const path = resolve(this.directory(draft.id),'snapshot.json'), temporary = path+'.'+randomUUID()+'.tmp';
    await writeFile(temporary,JSON.stringify(draft)); await rename(temporary,path);
  }
  private async patch(op:string, patch:Partial<PublicationJob>, expectedStatus?: PublicationJob['status']) {
    const row = await this.ports.core.updateRecord<PublicationJob>('records',prefix + id(op), current => {
      if (!current) throw new Error('找不到发布记录');
      if (expectedStatus && current.status !== expectedStatus) return current;
      return {...current,...patch,updatedAt:Date.now()};
    });
    this.ports.core.dependencies.source('market-publications'); return row.value;
  }
  private preparing = new Map<string,PublicationJob>();
  private async installed(kind:MarketKind, objectId:string):Promise<ForkOrigin|undefined> {
    if (kind === 'mascot') {
      const source = await readMascotPackSource(this.ports.dataRoot, objectId);
      return source ? shareableUpstream({repository:source.repository, commit:source.commit, path:source.path},this.ports.isPublishingHost) : undefined;
    }
    if (kind === 'desktop') {
      const source = (await this.ports.desktops.list()).find(desktop => desktop.id === objectId)?.source;
      return source ? shareableUpstream({repository:source.repository, commit:source.commit, path:source.path},this.ports.isPublishingHost) : undefined;
    }
    const note = await this.ports.core.getNote(objectId);
    if (typeof note?.value.activeDirectory !== 'string') return;
    const source = await resolvePublicationSource(note.value);
    if (source) return shareableUpstream({repository:source.repository, commit:source.commit, path:source.template},this.ports.isPublishingHost);
  }
  targets(desktopId?:string):Promise<PublicationTarget[]> { return this.owner.run(async () => {
    const notes = await this.ports.core.listNotes(desktopId ? {desktopId} : {});
    const desktops = await this.ports.desktops.list();
    const rows:PublicationTarget[] = [...desktops.filter(d => !d.archived && (!desktopId || d.id === desktopId)).map(d => ({kind:'desktop' as const,objectId:d.id,name:d.name,icon:{type:'emoji' as const,value:'🖥️'}})),
      ...notes.filter(n => n.value.activeDirectory && n.value.codeVersion && !!n.value.codeVersion && !n.value.canvasHidden).map(n => ({kind:'note' as const,objectId:n.key,name:n.value.name,icon:n.value.icon})),
      // Installed mascot packs publish as their own kind; their description comes from the first design.
      ...(await listMascotPacks(this.ports.dataRoot)).map(({manifest}) => ({kind:'mascot' as const,objectId:manifest.id,name:manifest.name,icon:{type:'emoji' as const,value:'🙂'},
        description:(manifest.bodies[0]?.description ?? manifest.eyes[0]?.description ?? '').slice(0,300) || undefined}))];
    return Promise.all(rows.map(async row => {
      const target = (await this.ports.core.readRecord<Association>('records','market:publication-target:'+hash(row.kind+':'+row.objectId).slice(0,16)))?.value;
      const installed = await this.installed(row.kind,row.objectId);
      const upstream = installed ? {
        repository: installed.repository,
        path: installed.path || '.',
        commit: installed.commit,
        ...(target?.author && new URL(installed.repository).pathname.split('/')[1]?.toLowerCase() === target.author.toLowerCase() ? {own: true} : {}),
      } : undefined;
      const baseRow: PublicationTarget = {
        ...row,
        ...(upstream ? {upstream} : {}),
        ...(target?.repository ? {publishedRepository: target.repository} : {}),
      };
      if (target?.repository) {
        const path = target.path && target.path !== '.' ? target.path : undefined;
        return {...baseRow,repository:target.repository,...(path ? {path} : {}),name:target.name ?? row.name,description:target.description};
      }
      if (installed) {
        baseRow.repository = installed.repository;
        if (installed.path && installed.path !== '.') baseRow.path = installed.path;
      }
      if (row.kind !== 'note') return baseRow;
      const directory = String(notes.find(n => n.key === row.objectId)?.value.activeDirectory);
      const summary = await readNotePublication(directory).then(definition => definition.scenarios?.trim(), () => undefined)
        ?? await readFile(resolve(directory,'README.md'),'utf8').then(text => text.split(/\r?\n\s*\r?\n/).map(part => part.trim()).find(part => part && !part.startsWith('#')), () => undefined);
      return summary ? {...baseRow,description:summary.replace(/\s+/g,' ').slice(0,300)} : baseRow;
    }));
  }); }
  prepare(input:{kind:MarketKind;objectId:string;name:string;description:string;repository?:string;path?:string;destination?:'release'|'fork';includeCanvasLayout?:boolean;memberModes?:Record<string,'latest'|'fixed'|'embed'>;createPrivate?:boolean;bump?:VersionBump}):Promise<PublicationPreview> { return this.owner.run(async () => {
    if (!input.name.trim() || input.name.length > 100 || input.description.length > 300) throw new HttpError(400, '请填写商品名称和简介（名称最多 100 字，简介最多 300 字）', 'invalid-publication');
    if (!(await this.targets()).some(t => t.kind === input.kind && t.objectId === input.objectId)) throw new HttpError(409, '对象不可发布，请先构建并激活便笺', 'publication-conflict');
    const objectHash = hash(input.kind+':'+input.objectId).slice(0,16);
    const association = (await this.ports.core.readRecord<Association>('records','market:publication-target:'+objectHash))?.value;
    const installed = await this.installed(input.kind,input.objectId);
    const forkOnly = input.destination === 'fork';
    let requested: ReturnType<typeof parseRepository> | undefined;
    try { if (input.repository?.trim()) requested = parseRepository(input.repository.trim()); }
    catch { throw new HttpError(400, '发布目标必须是专属仓库的首页地址', 'invalid-publication'); }
    if (requested?.tree.length) throw new HttpError(400, '发布目标必须是专属仓库的首页地址', 'invalid-publication');
    const preferred = requested?.repository ?? association?.repository ?? (forkOnly ? undefined : installed?.repository);
    let origin = preferred ? new URL(preferred).origin :
      publicationStore((await this.ports.settings())?.catalogUrl ?? MARKET_CATALOG_URL).origin;
    const operation = randomUUID(), directory = this.directory(operation), stage = resolve(directory,'source'), verifyStage = resolve(directory,'verify');
    await mkdir(stage,{recursive:true});
    try {
      const connect = (site: string) => this.ports.publishing(site,this.controller.signal,authorization => {
        if (authorization) this.preparing.set(operation,{id:operation,kind:input.kind,objectId:input.objectId,name:input.name,
          status:'running',stage:'准备源码仓库',authorization,createdAt:Date.now(),updatedAt:Date.now()});
        else this.preparing.delete(operation);
        this.ports.core.dependencies.source('market-publications');
      });
      let client: GitHubPublicationClient;
      try { client = await connect(origin); }
      catch (error) {
        // Only a missing host configuration permits a different destination. A refused
        // login or explicit repository must keep its original site.
        if (requested || !preferred || !(error instanceof HttpError) || error.code !== 'github-publishing-unavailable') throw error;
        const defaultOrigin = publicationStore((await this.ports.settings())?.catalogUrl ?? MARKET_CATALOG_URL).origin;
        if (origin === defaultOrigin) throw error;
        origin = defaultOrigin;
        client = await connect(origin);
      }
      const {login} = await client.request<{login:string}>('/user');
      const savedAuthor = association?.author;
      const mine = association && new URL(association.repository).origin === origin &&
        savedAuthor?.toLowerCase() === login.toLowerCase() ? association : undefined;
      const ownSource = !forkOnly && installed && new URL(installed.repository).origin === origin
        && new URL(installed.repository).pathname.split('/')[1]?.toLowerCase() === login.toLowerCase() ? installed : undefined;
      const generated = origin+'/'+login+'/worka-'+input.kind+'-'+objectHash;
      let repository = requested?.repository ?? (forkOnly ? mine?.repository ?? generated : mine?.repository ?? ownSource?.repository ?? generated);
      if (!requested && mine && new URL(mine.repository).pathname.split('/')[1]?.toLowerCase() !== login.toLowerCase() &&
        !await this.optional(client,'/repos'+new URL(mine.repository).pathname)) repository = generated;
      const same = (repo:string|undefined) => repo?.toLowerCase() === repository.toLowerCase();
      const releasePath = input.path?.trim()
        || (same(mine?.repository) ? mine?.path : undefined)
        || (!forkOnly && same(installed?.repository) ? installed?.path : undefined)
        || '.';
      const previous = same(mine?.repository) && (mine?.path ?? '.') === releasePath ? mine : undefined;
      const original = !forkOnly && same(installed?.repository) && (installed?.path || '.') === releasePath ? installed : undefined;
      const moving = mine && (!same(mine.repository) || (mine.path ?? '.') !== releasePath) ? mine : undefined;
      const priorVersion = previous?.version ?? moving?.version;
      const expectedCommits = [...new Set([original?.commit, previous?.commit].filter((commitSha): commitSha is string => Boolean(commitSha)))];
      const recognizesAttempt = async (op: string, sourceCommit?: string) => {
        const job = (await this.status(op))[0];
        if (!job || job.repository !== repository || job.kind !== input.kind || job.objectId !== input.objectId || job.source) return false;
        const old = await this.draft(op);
        return old.release?.repository === repository && (old.release.path ?? '.') === releasePath && old.release.author.toLowerCase() === login.toLowerCase() &&
          (!mine?.commit || old.priorTarget?.commit === mine.commit) && (!sourceCommit || old.sourceCommit === sourceCommit);
      };
      const release = await planSourceRelease(client,{repository,path:releasePath,author:login,kind:input.kind,bump:input.bump ?? 'patch',
        expectedCommits,marketId:previous?.marketId ?? moving?.marketId,priorVersion,
        requireAttempt:!requested && !previous && !original, allowRecreation:!requested && !!previous, matchesAttempt:recognizesAttempt,
        createPrivate:input.createPrivate ?? (!requested && mine ? mine.private ?? true : origin !== 'https://github.com')});
      const visibleLineage = async (candidate?: ForkOrigin) => {
        if (!candidate) return;
        const parent = new URL(candidate.repository);
        if (parent.origin !== origin) return;
        if (!release.private && !await this.isPublicRepository(client,origin,candidate.repository,this.controller.signal)) return;
        return candidate;
      };
      const lineage = (inherited?: ForkOrigin) => visibleLineage(mine && (previous || moving) ? mine.forkedFrom : original || moving ? inherited : installed ?? inherited);
      let forkedFrom: ForkOrigin|undefined;
      const files:Record<string,Uint8Array> = Object.create(null);
      if (input.kind === 'mascot') {
        const directory = resolve(this.ports.dataRoot, MASCOT_PACK_DIRECTORY, input.objectId);
        const manifest = JSON.parse(await readFile(resolve(directory, 'manifest.json'), 'utf8'));
        manifest.version = release.version;
        manifest.name = input.name.trim().slice(0, 40);
        forkedFrom = await lineage(manifest.forkedFrom);
        if (forkedFrom) manifest.forkedFrom = forkedFrom; else delete manifest.forkedFrom;
        files['manifest.json'] = Buffer.from(JSON.stringify(manifest, null, 2) + '\n');
        files['pack.js'] = await readFile(resolve(directory, 'pack.js'));
        const designs = (label: string, items: { label: string }[]) => items.length ? `- ${label}: ${items.map(item => item.label).join('、')}\n` : '';
        files['README.md'] = Buffer.from(`# ${manifest.name}\n\n${input.description.trim()}\n\nA Worka mascot pack. Install it from the Worka market, then choose it under 形象 in the personal menu.\n\n${designs('Bodies', manifest.bodies ?? [])}${designs('Eyes', manifest.eyes ?? [])}`);
      } else if (input.kind === 'note') {
        const note = await this.ports.core.getNote(input.objectId);
        if (!note?.value.activeDirectory || !note.value.codeVersion) throw new HttpError(409, '请先激活便笺', 'publication-conflict');
        const source = String(note.value.activeDirectory);
        if (!(await lstat(resolve(source,'worka-note.json'))).isFile()) throw new Error('发布声明必须是普通文件，不能包含符号链接');
        const definition = await readNotePublication(source);
        definition.version = release.version;
        forkedFrom = await lineage(definition.forkedFrom);
        if (forkedFrom) definition.forkedFrom = forkedFrom; else delete definition.forkedFrom;
        if (definition.files.includes('worka-source.json')) {
          try { await readFile(resolve(source,'worka-source.json')); }
          catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; definition.files = definition.files.filter(f => f !== 'worka-source.json'); }
        }
        definition.name = input.name.trim();
        for (const path of await preparePublishedNote(source, stage, definition)) files[path] = await readFile(resolve(stage,path));
      } else {
        const exported = await this.ports.exportDesktop(input.objectId, undefined, false, {includeCanvasLayout: input.includeCanvasLayout === true, omitBase64: true, stageDownload: false, memberModes:input.memberModes ?? {}, signal:this.controller.signal});
        const archive = unzipSync(exported[ARCHIVE_BYTES] ?? Buffer.from(exported.base64,'base64'));
        for (const path of exported.preview.files) {
          if (!publicationPath(path) || !archive[path]) throw new Error('桌面导出文件清单无效');
          files[path] = archive[path]!;
        }
        const template = validateTemplate(JSON.parse(Buffer.from(files['desktop.json']!).toString('utf8')));
        if (!release.private) await this.checkPublicMembers(client,origin,template);
        template.version = release.version;
        forkedFrom = await lineage(template.forkedFrom);
        if (forkedFrom) template.forkedFrom = forkedFrom; else delete template.forkedFrom;
        for (const note of template.notes) if (note.source && !note.source.repository) {
          const declaration = JSON.parse(Buffer.from(files[(note.source.path === '.' ? '' : note.source.path + '/') + 'worka-note.json'] ?? []).toString('utf8'));
          if (declaration.forkedFrom && !await visibleLineage(declaration.forkedFrom)) throw new Error(`便笺 ${note.name} 的发布声明含不可共享的 forkedFrom 仓库，请先移除该来源并重新激活。`);
        }
        template.name = input.name.trim();
        files['desktop.json'] = Buffer.from(JSON.stringify(template,null,2));
      }
      if (input.kind !== 'mascot' && release.readme && !Object.keys(files).some(path => publicationFileAliases(path,'readme.md')))
        files[release.readme.path] = await this.destinationReadme(client,repository,release.readme);
      let sourceCommit:string|undefined;
      if (release.previousTag && release.expectedTree && release.expectedHead && (!release.previousTagCommit || release.previousTagCommit === release.expectedHead)) {
        const previousVersion = release.previousTag.slice(1);
        let previousFiles: Record<string, Uint8Array>;
        if (input.kind === 'desktop') {
          const previousManifest = {...JSON.parse(Buffer.from(files['desktop.json']!).toString('utf8')), version: previousVersion};
          previousFiles = {...files, 'desktop.json': Buffer.from(JSON.stringify(previousManifest, null, 2))};
        } else if (input.kind === 'mascot') {
          const previousManifest = {...JSON.parse(Buffer.from(files['manifest.json']!).toString('utf8')), version: previousVersion};
          previousFiles = {...files, 'manifest.json': Buffer.from(JSON.stringify(previousManifest, null, 2) + '\n')};
        } else {
          const previousDef = {...JSON.parse(Buffer.from(files['worka-note.json']!).toString('utf8')), version: previousVersion};
          const previousArtifact = {...JSON.parse(Buffer.from(files['worka-prebuilt/manifest.json']!).toString('utf8')), sourceHash: await publicationHash(stage, previousDef)};
          previousFiles = {
            ...files,
            'worka-note.json': Buffer.from(JSON.stringify(previousDef, null, 2)),
            'worka-prebuilt/manifest.json': Buffer.from(JSON.stringify(previousArtifact)),
          };
        }
        if (publicationTree(previousFiles) === release.expectedTree) {
          Object.assign(files, previousFiles);
          release.version = previousVersion;
          sourceCommit = release.expectedHead;
        }
      }
      // Check exactly the frozen bytes the recipient will receive, after all metadata edits.
      await mkdir(verifyStage, {recursive: true});
      await validateSnapshot(verifyStage, input.kind, files, origin, release.private);
      const destination = forkOnly || (installed && !same(installed.repository)) ? 'fork' as const : 'release' as const;
      const draft:Draft = {release,destination,sourceCommit,forkedFrom,priorTarget:association ? {repository:association.repository,commit:association.commit} : null, id:operation,kind:input.kind,objectId:input.objectId,name:input.name.trim(),description:input.description.trim(),
        files:Object.entries(files).map(([path,bytes]) => ({path,size:bytes.length,sha256:hash(bytes)})),createdAt:Date.now(),
        filesData:Object.fromEntries(Object.entries(files).map(([path,bytes]) => [path,Buffer.from(bytes).toString('base64')]))};
      await this.save(draft);
      const replacement = requested && !previous && !original && !moving && release.previousTag && release.expectedHead
        ? {marketId:release.marketId,version:release.previousTag.slice(1),commit:release.expectedHead} : null;
      const job:PublicationJob & {schemaVersion:4} = {schemaVersion:4,destination,replacement,id:operation,kind:draft.kind,objectId:draft.objectId,name:draft.name,status:'draft',stage:'待确认发布内容',createdAt:draft.createdAt,updatedAt:draft.createdAt};
      await this.ports.core.writeRecord('records',prefix + operation,job,{expectedRevision:null});
      this.ports.core.dependencies.source('market-publications');
      return view(draft,job);
    } catch (error) { await rm(directory,{recursive:true,force:true}); throw error; }
    finally { this.preparing.delete(operation); this.ports.core.dependencies.source('market-publications'); await rm(stage,{recursive:true,force:true}); await rm(verifyStage,{recursive:true,force:true}); }
  }); }
  private async localContributionContext(input: { kind: MarketKind; objectId: string; includeCanvasLayout?: boolean; memberModes?: Record<string, 'latest' | 'fixed' | 'embed'> }, operation: string) {
    if (!(await this.targets()).some(t => t.kind === input.kind && t.objectId === input.objectId)) {
      throw new HttpError(409, '对象不可贡献，请先构建并激活', 'publication-conflict');
    }
    const installed = await this.installed(input.kind, input.objectId);
    if (!installed) throw new HttpError(409, '当前对象没有关联的上游源码仓库，请选择发布为自己的作品', 'publication-conflict');
    const origin = new URL(installed.repository).origin;
    const client = await this.ports.publishing(origin, this.controller.signal, authorization => {
      if (authorization) this.preparing.set(operation, { id: operation, kind: input.kind, objectId: input.objectId, name: input.objectId, status: 'running', stage: '读取上游仓库', authorization, createdAt: Date.now(), updatedAt: Date.now() });
      else this.preparing.delete(operation);
      this.ports.core.dependencies.source('market-publications');
    });
    const { login } = await client.request<{ login: string }>('/user');
    const api = '/repos' + new URL(installed.repository).pathname;
    const repoMeta = await client.request<{ default_branch: string; private: boolean; permissions?: { push?: boolean } }>(api);
    const baseBranch = repoMeta.default_branch || 'main';
    const headCommit = await client.request<{ sha: string; commit: { tree: { sha: string } } }>(`${api}/commits/${encodeURIComponent(baseBranch)}`);
    const packagePath = installed.path || '.';
    const upstream = await readUpstreamPackageFiles(client, installed.repository, headCommit.sha, packagePath, input.kind);

    const localFiles: Record<string, Buffer> = Object.create(null);
    let upstreamNoteDef: Awaited<ReturnType<typeof readNotePublication>> | undefined;
    if (input.kind === 'mascot') {
      const directory = resolve(this.ports.dataRoot, MASCOT_PACK_DIRECTORY, input.objectId);
      const manifest = JSON.parse(await readFile(resolve(directory, 'manifest.json'), 'utf8'));
      const parsed = parseMascotPackManifest(manifest);
      if (parsed instanceof Error) throw new Error(`形象包清单无效：${parsed.message}`);
      if (upstream.files['manifest.json']) {
        const baseManifest = JSON.parse(upstream.files['manifest.json'].toString('utf8'));
        manifest.id = baseManifest.id;
        manifest.version = baseManifest.version;
        if (baseManifest.forkedFrom !== undefined) manifest.forkedFrom = baseManifest.forkedFrom;
        else delete manifest.forkedFrom;
      }
      localFiles['manifest.json'] = Buffer.from(JSON.stringify(manifest, null, 2) + '\n');
      localFiles['pack.js'] = await readFile(resolve(directory, 'pack.js'));
      if (upstream.files['README.md']) localFiles['README.md'] = upstream.files['README.md'];
      for (const [p, bytes] of Object.entries(localFiles)) {
        if (containsCredential(bytes, false)) throw new Error(`贡献文件可能包含凭据：${p}`);
      }
    } else if (input.kind === 'note') {
      const note = await this.ports.core.getNote(input.objectId);
      if (!note?.value.activeDirectory || !note.value.codeVersion) throw new HttpError(409, '请先激活便笺', 'publication-conflict');
      const source = String(note.value.activeDirectory);
      if (!(await lstat(resolve(source, 'worka-note.json'))).isFile()) throw new Error('发布声明必须是普通文件');
      const definition = await completePublicationSource(source, await readNotePublication(source));
      upstreamNoteDef = upstream.files['worka-note.json'] ? JSON.parse(upstream.files['worka-note.json'].toString('utf8')) : undefined;
      for (const file of definition.files) {
        if (file.startsWith(PREBUILT) || isPrivateContributionPath(file)) continue;
        if (!publicationFile(file)) throw new Error(`贡献文件不允许：${file}`);
        if (file === 'worka-source.json') {
          try { localFiles[file] = await readFile(resolve(source, file)); }
          catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
          continue;
        }
        const bytes = await readFile(resolve(source, file));
        if (bytes.length > PUBLICATION_LIMITS.sourceFileBytes) throw new Error(`贡献源码文件过大：${file}`);
        if (containsCredential(bytes, false)) throw new Error(`贡献文件可能包含凭据：${file}`);
        localFiles[file] = bytes;
      }
      if (upstream.files['.gitattributes'] && !localFiles['.gitattributes'] && publicationGitAttributes(upstream.files['.gitattributes']).equals(publicationGitAttributes(undefined))) {
        localFiles['.gitattributes'] = upstream.files['.gitattributes'];
      }
      const normalizedLocal = { ...definition };
      if (upstreamNoteDef) {
        if (upstreamNoteDef.version !== undefined) normalizedLocal.version = upstreamNoteDef.version;
        else delete normalizedLocal.version;
        if (upstreamNoteDef.forkedFrom !== undefined) normalizedLocal.forkedFrom = upstreamNoteDef.forkedFrom;
        else delete normalizedLocal.forkedFrom;
      }
      const upstreamPrebuilt = (upstreamNoteDef?.files ?? []).filter((f: string) => f.startsWith(PREBUILT));
      const upstreamAuthored = (upstreamNoteDef?.files ?? []).filter((f: string) => !f.startsWith(PREBUILT));
      normalizedLocal.files = [...upstreamAuthored, ...upstreamPrebuilt];
      localFiles['worka-note.json'] = Buffer.from(JSON.stringify(normalizedLocal, null, 2));
    } else {
      const exported = await this.ports.exportDesktop(input.objectId, undefined, false, {
        includeCanvasLayout: input.includeCanvasLayout === true,
        omitBase64: true,
        stageDownload: false,
        memberModes: input.memberModes ?? {},
        signal: this.controller.signal,
      });
      const archive = unzipSync(exported[ARCHIVE_BYTES] ?? Buffer.from(exported.base64, 'base64'));
      for (const path of exported.preview.files) {
        if (!publicationPath(path) || !archive[path]) throw new Error('桌面导出文件清单无效');
        localFiles[path] = Buffer.from(archive[path]!);
      }
      const template = validateTemplate(JSON.parse(localFiles['desktop.json']!.toString('utf8')));
      if (!repoMeta.private) await this.checkPublicMembers(client, origin, template);
      if (upstream.files['desktop.json']) {
        const baseTemplate = JSON.parse(upstream.files['desktop.json'].toString('utf8'));
        if (baseTemplate.version !== undefined) template.version = baseTemplate.version;
        else delete template.version;
        if (baseTemplate.forkedFrom !== undefined) template.forkedFrom = baseTemplate.forkedFrom;
        else delete template.forkedFrom;
      }
      localFiles['desktop.json'] = Buffer.from(JSON.stringify(template, null, 2));
      if (upstream.files['README.md'] && !Object.keys(localFiles).some(p => publicationFileAliases(p, 'readme.md'))) {
        localFiles['README.md'] = upstream.files['README.md'];
      }
      const verifyDir = resolve(this.directory(operation), 'verify-contribute');
      try {
        await mkdir(verifyDir, { recursive: true });
        await validateSnapshot(verifyDir, 'desktop', localFiles, origin, repoMeta.private);
      } finally {
        await rm(verifyDir, { recursive: true, force: true });
      }
    }

    // Build per-file diffs and hunks against upstream
    const allPaths = [...new Set([...Object.keys(upstream.files), ...Object.keys(localFiles)])].sort();
    const changes: ContributionFileChange[] = [];
    for (const path of allPaths) {
      const baseBytes = upstream.files[path];
      const nextBytes = localFiles[path];
      if (baseBytes && nextBytes && baseBytes.equals(nextBytes)) continue;
      if (input.kind === 'note' && path === 'worka-note.json' && baseBytes && nextBytes) {
        const a = JSON.parse(baseBytes.toString('utf8')), b = JSON.parse(nextBytes.toString('utf8'));
        const strip = ({ files: _f, version: _v, forkedFrom: _fk, ...rest }: any) => rest;
        if (JSON.stringify(strip(a)) === JSON.stringify(strip(b))) continue;
      }
      const status: ContributionFileChange['status'] = !baseBytes ? 'added' : !nextBytes ? 'deleted' : 'modified';
      const baseText = baseBytes ? decodeUtf8Text(baseBytes) : '';
      const nextText = nextBytes ? decodeUtf8Text(nextBytes) : '';
      if (baseText === undefined || nextText === undefined) {
        changes.push({ path, status, binary: true, hunks: [{ index: 0, header: 'binary', lines: [`Binary file ${path} (${status})`] }] });
      } else {
        const { hunks } = computeDiffHunks(baseText, nextText);
        if (hunks.length) changes.push({ path, status, hunks });
      }
    }
    return {
      client, login, origin, installed, packagePath, baseBranch, baseCommit: headCommit.sha,
      canPushUpstream: repoMeta.permissions?.push === true,
      upstream, localFiles, upstreamNoteDef, changes,
    };
  }

  inspectContribution(input: { kind: MarketKind; objectId: string; includeCanvasLayout?: boolean; memberModes?: Record<string, 'latest' | 'fixed' | 'embed'> }): Promise<ContributionInspection> {
    return this.owner.run(async () => {
      const operation = randomUUID();
      try {
        const ctx = await this.localContributionContext(input, operation);
        return {
          kind: input.kind,
          objectId: input.objectId,
          repository: ctx.installed.repository,
          path: ctx.packagePath,
          baseBranch: ctx.baseBranch,
          baseCommit: ctx.baseCommit,
          canPushUpstream: ctx.canPushUpstream,
          files: ctx.changes,
        };
      } finally {
        this.preparing.delete(operation);
        this.ports.core.dependencies.source('market-publications');
      }
    });
  }

  prepareContribution(input: {
    kind: MarketKind;
    objectId: string;
    name: string;
    description?: string;
    selections: ContributionSelection[];
    includeCanvasLayout?: boolean;
    memberModes?: Record<string, 'latest' | 'fixed' | 'embed'>;
  }): Promise<PublicationPreview> {
    return this.owner.run(async () => {
      const title = input.name.trim(), description = (input.description ?? '').trim();
      if (!title || title.length > 100 || description.length > 1000) {
        throw new HttpError(400, '请填写贡献标题（最多 100 字，说明最多 1000 字）', 'invalid-publication');
      }
      if (!input.selections.length) throw new HttpError(400, '请至少选择一项要贡献的修改', 'invalid-publication');
      const operation = randomUUID(), directory = this.directory(operation);
      await mkdir(directory, { recursive: true });
      try {
        const ctx = await this.localContributionContext(input, operation);
        const byPath = new Map(ctx.changes.map(change => [change.path, change]));
        const finalChanges: Record<string, string | null> = Object.create(null);
        const baseShas: Record<string, string | null> = Object.create(null);
        const diffs: Record<string, string> = Object.create(null);
        const previewFiles: Array<{ path: string; size: number; sha256: string }> = [];
        const filesData: Files = Object.create(null);

        for (const selection of input.selections) {
          const change = byPath.get(selection.path);
          if (!change) continue;
          if (selection.hunks !== undefined && selection.hunks.length === 0) continue;
          const baseBytes = ctx.upstream.files[selection.path];
          const localBytes = ctx.localFiles[selection.path];
          if (change.status === 'deleted') {
            finalChanges[selection.path] = null;
            baseShas[selection.path] = ctx.upstream.shas[selection.path] ?? null;
            const baseText = baseBytes ? decodeUtf8Text(baseBytes) : undefined;
            diffs[selection.path] = baseText !== undefined ? renderUnifiedDiff(selection.path, baseText, undefined) : `Deleted binary file ${selection.path}\n`;
            const diffBytes = Buffer.from(diffs[selection.path]!);
            previewFiles.push({ path: selection.path, size: 0, sha256: hash(diffBytes) });
            filesData[selection.path] = '';
            continue;
          }
          let chosenBytes: Buffer;
          if (selection.hunks !== undefined && !change.binary) {
            const baseText = baseBytes ? decodeUtf8Text(baseBytes)! : '';
            const localText = localBytes ? decodeUtf8Text(localBytes)! : '';
            const mergedText = applySelectedHunks(baseText, localText, selection.hunks);
            if (baseBytes && Buffer.from(mergedText, 'utf8').equals(baseBytes)) continue;
            chosenBytes = Buffer.from(mergedText, 'utf8');
          } else {
            chosenBytes = localBytes!;
          }
          if (containsCredential(chosenBytes, false)) throw new Error(`贡献文件可能包含凭据：${selection.path}`);
          finalChanges[selection.path] = chosenBytes.toString('base64');
          baseShas[selection.path] = ctx.upstream.shas[selection.path] ?? null;
          const baseText = baseBytes ? decodeUtf8Text(baseBytes) : undefined;
          const chosenText = decodeUtf8Text(chosenBytes);
          diffs[selection.path] = (baseText !== undefined || !baseBytes) && chosenText !== undefined
            ? renderUnifiedDiff(selection.path, baseText, chosenText)
            : `Binary file ${selection.path}\n`;
          previewFiles.push({ path: selection.path, size: chosenBytes.length, sha256: hash(chosenBytes) });
          filesData[selection.path] = chosenBytes.toString('base64');
        }

        // Reconcile worka-note.json file list when files are added or deleted in a note contribution.
        if (input.kind === 'note' && Object.keys(finalChanges).length > 0) {
          const baseNoteRaw = ctx.upstream.files['worka-note.json'];
          const baseNote = baseNoteRaw ? JSON.parse(baseNoteRaw.toString('utf8')) : {};
          const selectedNoteRaw = finalChanges['worka-note.json']
            ? JSON.parse(Buffer.from(finalChanges['worka-note.json']!, 'base64').toString('utf8'))
            : { ...baseNote };
          const upstreamList: string[] = Array.isArray(baseNote.files) ? baseNote.files : [];
          const upstreamPrebuilt = upstreamList.filter(f => f.startsWith(PREBUILT));
          const authoredSet = new Set(upstreamList.filter(f => !f.startsWith(PREBUILT)));
          for (const [changedPath, encoded] of Object.entries(finalChanges)) {
            if (changedPath === 'worka-note.json') continue;
            if (encoded === null) authoredSet.delete(changedPath);
            else authoredSet.add(changedPath);
          }
          selectedNoteRaw.files = [...authoredSet, ...upstreamPrebuilt];
          const reconciledBytes = Buffer.from(JSON.stringify(selectedNoteRaw, null, 2));
          if (!baseNoteRaw || !reconciledBytes.equals(baseNoteRaw)) {
            finalChanges['worka-note.json'] = reconciledBytes.toString('base64');
            baseShas['worka-note.json'] = ctx.upstream.shas['worka-note.json'] ?? null;
            diffs['worka-note.json'] = renderUnifiedDiff('worka-note.json', baseNoteRaw?.toString('utf8'), reconciledBytes.toString('utf8'));
            const existingIdx = previewFiles.findIndex(f => f.path === 'worka-note.json');
            const entry = { path: 'worka-note.json', size: reconciledBytes.length, sha256: hash(reconciledBytes) };
            if (existingIdx >= 0) previewFiles[existingIdx] = entry;
            else previewFiles.push(entry);
            filesData['worka-note.json'] = reconciledBytes.toString('base64');
          }
        }

        if (!Object.keys(finalChanges).length) {
          throw new HttpError(400, '所选内容与上游没有差异，请至少选择一项修改', 'invalid-publication');
        }

        const contribution: FrozenContribution = {
          repository: ctx.installed.repository,
          path: ctx.packagePath,
          baseBranch: ctx.baseBranch,
          baseCommit: ctx.baseCommit,
          author: ctx.login,
          title,
          description,
          baseShas,
          changes: finalChanges,
          diffs,
        };
        const createdAt = Date.now();
        const draft: Draft = {
          id: operation,
          kind: input.kind,
          objectId: input.objectId,
          name: title,
          description,
          destination: 'contribute',
          contribution,
          files: previewFiles.sort((a, b) => a.path.localeCompare(b.path)),
          filesData,
          createdAt,
        };
        await this.save(draft);
        const path = ctx.packagePath !== '.' ? ctx.packagePath : undefined;
        const job: PublicationJob & { schemaVersion: 4 } = {
          schemaVersion: 4,
          destination: 'contribute',
          replacement: null,
          id: operation,
          kind: draft.kind,
          objectId: draft.objectId,
          name: draft.name,
          repository: contribution.repository,
          ...(path ? { path } : {}),
          status: 'draft',
          stage: '待确认贡献内容',
          createdAt,
          updatedAt: createdAt,
        };
        await this.ports.core.writeRecord('records', prefix + operation, job, { expectedRevision: null });
        this.ports.core.dependencies.source('market-publications');
        return view(draft, job);
      } catch (error) {
        await rm(directory, { recursive: true, force: true });
        throw error;
      } finally {
        this.preparing.delete(operation);
        this.ports.core.dependencies.source('market-publications');
      }
    });
  }

  preview(op:string) { return this.owner.run(async () => {
    const job = await this.job(op);
    return view(await this.draft(op),job);
  }); }
  file(op:string,path:string) { return this.owner.run(async () => {
    await this.job(op);
    const draft = await this.draft(op), receipt = draft.files.find(f => f.path === path);
    if (!receipt) throw new Error('文件不在发布快照中');
    if (draft.contribution) {
      return { path, content: draft.contribution.diffs[path] ?? null };
    }
    const bytes = Buffer.from(draft.filesData[path]!,'base64');
    if (bytes.length > 256*1024 || bytes.includes(0)) return {path,content:null};
    return {path,content:bytes.toString('utf8')};
  }); }
  submit(op:string, replaceCommit?:string):Promise<PublicationJob> {
    id(op); const existing = this.admissions.get(op); if (existing) return existing;
    const admission = this.owner.run(async () => {
      const job = await this.job(op);
      if (this.active.has(op) || job.status === 'published') return job;
      const {replacement,acceptedReplacement} = job;
      if (replacement && replacement.commit !== acceptedReplacement && replacement.commit !== replaceCommit)
        throw new HttpError(409,'此目标已有其他发布，请先预览并确认替换','publication-conflict');
      await this.patch(op,{status:'running',error:undefined,stage:'等待发布',...(replacement ? {acceptedReplacement:replacement.commit} : {})});
      const previous = this.tail;
      const task = this.owner.run(async () => { await previous; this.controller.signal.throwIfAborted(); await this.run(op); })
        .catch(async error => { await this.patch(op,{status:'interrupted',stage:'发布已中断，可重试',error:message(error)}); });
      this.active.set(op,task); this.tail = task.catch(() => {});
      void task.then(() => this.active.delete(op), () => this.active.delete(op));
      return (await this.status(op))[0]!;
    }).finally(() => this.admissions.delete(op));
    this.admissions.set(op,admission); return admission;
  }
  private async job(op:string) {
    const row = (await this.status(op))[0];
    if (!row) throw new HttpError(404,'找不到发布记录','publication-not-found');
    return row;
  }
  async status(op?:string):Promise<PublicationJob[]> {
    this.ports.core.dependencies.read(dependencyKey('source','market-publications'));
    if (op) { const row = await this.ports.core.readRecord<PublicationJob>('records',prefix + id(op)); return row && currentJob(row.value) ? [row.value] : []; }
    const rows:PublicationJob[] = [...this.preparing.values()];
    for await (const row of this.ports.core.scanRecords<PublicationJob>('records',{prefix})) if (currentJob(row.value)) rows.push(row.value);
    return rows.sort((a,b) => b.updatedAt-a.updatedAt).slice(0,30);
  }
  async recover() {
    for await (const row of this.ports.core.scanRecords<PublicationJob>('records',{prefix})) {
      if (!currentJob(row.value)) {
        // Resource queries only hide unsupported jobs. Recovery owns deletion, without parsing old packages.
        const operation = row.key.slice(prefix.length);
        if (await this.ports.core.deleteRecord('records',row.key) && /^[a-f0-9-]{36}$/.test(operation))
          await rm(this.directory(operation),{recursive:true,force:true});
      } else if (row.value.status === 'running') {
        await this.patch(row.value.id,{status:'interrupted',stage:'上次发布已中断，可重试',authorization:undefined},'running');
      }
    }
  }
  submitListing(input:{kind:MarketKind;objectId:string;name:string;description:string}) { return this.owner.run(async () => {
    const association = (await this.ports.core.readRecord<Association>('records','market:publication-target:'+hash(input.kind+':'+input.objectId).slice(0,16)))?.value;
    const installed = !association && await this.installed(input.kind,input.objectId);
    const repository = association?.repository ?? (installed ? installed.repository : undefined);
    const path = association ? (association.path || '.') : (installed && installed.path || '.');
    if (!repository) throw new HttpError(409,'请先发布到 GitHub','publication-conflict');
    const store = publicationStore((await this.ports.settings())?.catalogUrl ?? MARKET_CATALOG_URL);
    const op = randomUUID();
    try {
      const client = await this.ports.publishing(store.origin,this.controller.signal,authorization=>{
        if (authorization) this.preparing.set(op,{...input,id:op,status:'running',stage:'准备市场投稿',createdAt:Date.now(),updatedAt:Date.now(),authorization});
        else this.preparing.delete(op);
        this.ports.core.dependencies.source('market-publications');
      });
      const {login} = await client.request<{login:string}>('/user');
      const note = input.kind==='note' ? (await this.ports.core.getNote(input.objectId))?.value : undefined;
      const icon = input.kind==='desktop' ? {type:'emoji',value:'🖥️'} : input.kind==='mascot' ? {type:'emoji',value:'🙂'} : note?.icon ??
        (typeof note?.activeDirectory==='string' ? (await readNotePublication(note.activeDirectory)).icon : undefined);
      const slug = (path==='.' ? new URL(repository).pathname : path).split('/').at(-1)!.toLowerCase();
      const listingId = association?.marketId ?? login.toLowerCase()+'/'+slug;
      const name = input.name.trim(), description = input.description.trim();
      if (!name || name.length>100 || !description || description.length>300) throw new Error('请填写商品名称和简介（名称最多 100 字，简介最多 300 字）');
      return await submitCatalogListing(client,store,{schemaVersion:4,kind:input.kind,id:listingId,author:login,name,description,repository,path,...(icon?.type==='emoji' ? {icon:icon.value} : {})},this.controller.signal);
    } finally { this.preparing.delete(op); this.ports.core.dependencies.source('market-publications'); }
  }); }
  private async optional<T>(client:GitHubPublicationClient,path:string) { try { return await client.request<T>(path); } catch (error) { if (!missing(error)) throw error; return undefined; } }
  /** A full-tree release may inherit only the README, from the reviewed commit. */
  private async isPublicRepository(client:GitHubPublicationClient, origin:string, repository:string, signal:AbortSignal) {
    const url = new URL(parseRepository(repository).repository);
    let metadata: {private:boolean;visibility?:string} | undefined;
    if (url.origin===origin) metadata=await this.optional(client,'/repos'+url.pathname);
    else if (url.origin==='https://github.com') {
      try { metadata=await this.ports.publicGitHubMetadata(url.href,signal); }
      catch (error) { if (!missing(error)) throw error; }
    }
    return metadata?.private===false && (!metadata.visibility || metadata.visibility==='public');
  }
  private async checkPublicMembers(client:GitHubPublicationClient, origin:string, template:ReturnType<typeof validateTemplate>) {
    const references=new Map<string,string>();
    for (const note of template.notes) if (note.source?.repository) {
      const repository=parseRepository(note.source.repository).repository;
      if (!references.has(repository)) references.set(repository,note.name);
    }
    await mapDesktopMembers([...references],this.controller.signal,async ([repository,name],signal) => {
      if (!await this.isPublicRepository(client,origin,repository,signal))
        throw new HttpError(409,`${name}\n${PRIVATE_MEMBER_REASON}`,'private-publication-reference');
    });
  }
  private async destinationReadme(client:GitHubPublicationClient, repository:string, file:{sha:string;size:number}) {
    if (!/^[a-f0-9]{40}$/.test(file.sha) || !Number.isSafeInteger(file.size) || file.size < 0 || file.size > PUBLICATION_LIMITS.sourceFileBytes) throw new Error('目标仓库 README.md 格式或大小无效');
    const blob = await client.request<{encoding:string;content:string}>('/repos'+new URL(repository).pathname+'/git/blobs/'+file.sha);
    if (blob.encoding !== 'base64' || typeof blob.content !== 'string') throw new Error('无法读取目标仓库 README.md');
    const bytes = Buffer.from(blob.content,'base64');
    if (bytes.length !== file.size || gitBlob(bytes) !== file.sha) throw new Error('目标仓库 README.md 校验失败');
    return bytes;
  }
  private async commit(client:GitHubPublicationClient,repo:string,files:Files,base:string | undefined,rootTreeSha:string | undefined,operation:string,draft:Draft) {
    const api = repoPath(repo), uploaded = new Set(draft.uploaded?.[repo] ?? []);
    let inlineBudget = 16 * 1024 * 1024;
    const entries = Object.entries(files).map(([path,content]) => {
      const bytes = Buffer.from(content,'base64'), text = inlineText(bytes);
      const inline = text !== undefined && (inlineBudget -= bytes.length) >= 0;
      return {path,content,sha:gitBlob(bytes),...(inline ? {text} : {})};
    });
    const remember = async () => { draft.uploaded = {...draft.uploaded,[repo]:[...uploaded]}; await this.save(draft); };
    const pending = entries.filter(entry => entry.text === undefined && !uploaded.has(entry.sha));
    let unsaved = 0, next = 0, stopped = false;
    // A few uploads at a time stay under GitHub's concurrency and content-creation limits.
    const results = await Promise.allSettled(Array.from({length:Math.min(4,pending.length)},async () => {
      for (let entry = pending[next++]; entry && !stopped; entry = pending[next++]) {
        try {
          const created = await client.request<{sha:string}>(api+'/git/blobs','POST',{content:entry.content,encoding:'base64'});
          if (created.sha !== entry.sha) throw new Error('GitHub 返回的文件校验值不一致，请重试');
        } catch (error) { stopped = true; throw error; }
        uploaded.add(entry.sha);
        if (++unsaved >= 20) { unsaved = 0; await remember(); }
      }
    }));
    // Keep what did upload, so the next attempt continues from here.
    if (pending.length) await remember();
    const failure = results.find(result => result.status === 'rejected');
    if (failure) throw (failure as PromiseRejectedResult).reason;
    const packageTree = await client.request<{sha:string}>(api + '/git/trees','POST',{
      tree:entries.map(entry => entry.text !== undefined ? {path:entry.path,mode:'100644',type:'blob',content:entry.text} : {path:entry.path,mode:'100644',type:'blob',sha:entry.sha})});
    const release = draft.release!;
    const releasePath = release.path && release.path !== '.' ? release.path : undefined;
    const rootTree = releasePath ? await replaceRepositorySubtree(client, api, rootTreeSha, releasePath, packageTree.sha) : packageTree.sha;
    const pathTrailer = releasePath ? `Worka-Path: ${releasePath}\n` : '';
    return (await client.request<{sha:string}>(api+'/git/commits','POST',{message:`Publish Worka snapshot ${operation}\n\n${sourceReleaseTrailer(draft.kind,release.marketId,release.version)}\n${pathTrailer}Worka-Tree: ${packageTree.sha}\nGeneration-Mode: AI-Pure`,tree:rootTree,parents:base ? [base] : []})).sha;
  }
  private async syncOwnNoteReceipt(noteId: string, release: SourceRelease, commit: string) {
    const note = (await this.ports.core.getNote(noteId))?.value;
    if (!note || typeof note.activeDirectory !== 'string') return;
    const releasePath = release.path && release.path !== '.' ? release.path : '.';
    const current = await resolvePublicationSource(note).catch(() => undefined);
    if (!current || repositoryIdentity(current.repository).toLowerCase() !== repositoryIdentity(release.repository).toLowerCase() || current.template !== releasePath) return;
    const nextOrigin = {
      repository: current.repository,
      commit,
      ref: current.trackTags ? 'v' + release.version : current.ref,
      template: releasePath,
      pinned: current.pinned,
      ...(current.trackTags ? {trackTags: true as const} : {}),
    };
    await recordPublicationSource(note.activeDirectory, nextOrigin).catch(() => {});
    if (typeof note.codePath === 'string' && note.codePath !== note.activeDirectory) {
      const draftReceipt = await readPublicationSource(note.codePath).catch(() => undefined);
      if (draftReceipt && repositoryIdentity(draftReceipt.repository).toLowerCase() === repositoryIdentity(release.repository).toLowerCase() && draftReceipt.template === releasePath) {
        await recordPublicationSource(note.codePath, nextOrigin).catch(() => {});
      }
    }
    const sourceHash = await publicationHash(note.activeDirectory).catch(() => undefined);
    await this.ports.core.updateNote(noteId, {
      installedSource: {
        ...nextOrigin,
        schemaVersion: 2,
        kind: 'note-publication',
        ...(current.capabilities ? { capabilities: [...current.capabilities] } : {}),
        ...(sourceHash ? { sourceHash } : {}),
      },
      ...(sourceHash ? { activeSourceHash: sourceHash } : {}),
    }).catch(() => {});
  }
  private async syncOwnMascotReceipt(packId: string, release: SourceRelease, commit: string) {
    const releasePath = release.path && release.path !== '.' ? release.path : '.';
    const current = await readMascotPackSource(this.ports.dataRoot, packId);
    if (!current || current.repository.toLowerCase() !== release.repository.toLowerCase() || current.path !== releasePath) return;
    const directory = resolve(this.ports.dataRoot, MASCOT_PACK_DIRECTORY, packId);
    const [manifestText, source] = await Promise.all([
      readFile(resolve(directory, 'manifest.json'), 'utf8').catch(() => undefined),
      readFile(resolve(directory, 'pack.js'), 'utf8').catch(() => undefined),
    ]);
    if (manifestText === undefined || source === undefined) return;
    await installMascotPack(this.ports.dataRoot, {
      manifest: JSON.parse(manifestText),
      source,
      origin: {
        repository: current.repository,
        commit,
        ref: current.trackTags ? 'v' + release.version : current.ref,
        path: releasePath,
        pinned: current.pinned,
        ...(current.trackTags ? { trackTags: true } : {}),
      },
    }).catch(() => {});
  }
  private async runContribution(op: string, draft: Draft) {
    const c = draft.contribution!;
    const origin = new URL(c.repository).origin;
    for (const [path, encoded] of Object.entries(c.changes)) {
      if (encoded === null) continue;
      const bytes = Buffer.from(encoded, 'base64');
      const receipt = draft.files.find(f => f.path === path);
      if (!receipt || bytes.length !== receipt.size || hash(bytes) !== receipt.sha256) {
        throw new HttpError(409, '贡献快照已改变，请重新预览', 'publication-conflict');
      }
      if (containsCredential(bytes, false)) throw new Error(`贡献文件可能包含凭据：${path}`);
    }
    const authWrites: Promise<unknown>[] = [];
    const client = await this.ports.publishing(origin, this.controller.signal, auth => { authWrites.push(this.patch(op, { authorization: auth })); });
    await Promise.all(authWrites);
    const user = await client.request<{ login: string }>('/user');
    if (user.login.toLowerCase() !== c.author.toLowerCase()) {
      throw new HttpError(409, '当前账号与已预览的贡献发起人不一致，请重新预览', 'publication-conflict');
    }
    if (draft.kind === 'desktop' && c.changes['desktop.json']) {
      const api = '/repos' + new URL(c.repository).pathname;
      const repoMeta = await client.request<{ private: boolean }>(api);
      if (!repoMeta.private) {
        const template = validateTemplate(JSON.parse(Buffer.from(c.changes['desktop.json']!, 'base64').toString('utf8')));
        await this.checkPublicMembers(client, origin, template);
      }
    }
    const path = c.path && c.path !== '.' ? c.path : undefined;
    await this.patch(op, { stage: '正在创建贡献分支与 PR', repository: c.repository, ...(path ? { path } : {}) });
    const result = await submitContribution(client, c, this.controller.signal, inlineText);
    await this.patch(op, {
      status: 'published',
      prUrl: result.prUrl,
      ...(result.prNumber ? { prNumber: result.prNumber } : {}),
      source: result.prUrl,
      stage: '已发起上游 PR',
      authorization: undefined,
    });
  }
  private async run(op:string) {
    try {
      const draft = await this.draft(op);
      if (draft.contribution) {
        await this.runContribution(op, draft);
        return;
      }
      const release = draft.release!, origin = new URL(release.repository).origin;
      if (Object.keys(draft.filesData).length !== draft.files.length || new Set(draft.files.map(file => file.path)).size !== draft.files.length) throw new HttpError(409, '发布快照已改变，请重新预览', 'publication-conflict');
      const files: Record<string, Uint8Array> = Object.create(null);
      for (const f of draft.files) {
        const bytes = Buffer.from(draft.filesData[f.path] ?? '', 'base64');
        if (!publicationPath(f.path) || bytes.length !== f.size || hash(bytes) !== f.sha256) throw new HttpError(409, '发布快照已改变，请重新预览', 'publication-conflict');
        files[f.path] = bytes;
      }
      const definition = JSON.parse(Buffer.from(files[draft.kind === 'note' ? 'worka-note.json' : draft.kind === 'mascot' ? 'manifest.json' : 'desktop.json']!).toString('utf8'));
      if (definition.version !== release.version) throw new HttpError(409, '发布版本与冻结快照不一致，请重新预览', 'publication-conflict');
      const stage = resolve(this.directory(op), 'verify-' + randomUUID());
      try { await validateSnapshot(stage, draft.kind, files, origin, release.private); }
      finally { await rm(stage, { recursive: true, force: true }); }
      const authWrites:Promise<unknown>[] = [];
      const client = await this.ports.publishing(origin,this.controller.signal,auth => { authWrites.push(this.patch(op,{authorization:auth})); });
      await Promise.all(authWrites);
      const user = await client.request<{login:string}>('/user');
      if (user.login.toLowerCase() !== release.author.toLowerCase()) throw new HttpError(409, '当前账号与已预览的发布目标不一致，请重新预览', 'publication-conflict');
      if (draft.kind==='desktop' && !release.private) await this.checkPublicMembers(client,origin,validateTemplate(definition));
      const sourceRepo = new URL(release.repository).pathname.slice(1);
      const releasePath = release.path && release.path !== '.' ? release.path : undefined;
      await this.patch(op,{stage:'上传已确认的源码快照',repository:release.repository,...(releasePath ? {path:releasePath} : {})});
      const commit = await writeSourceRelease(client,release,op,draft.sourceCommit,async (parent, rootTreeSha) => {
        draft.sourceCommit = await this.commit(client,sourceRepo,draft.filesData,parent,rootTreeSha,op,draft);
        await this.save(draft);
        return draft.sourceCommit;
      });
      const sourceUrl = release.repository+'/tree/'+commit+(releasePath ? '/'+releasePath : '');
      const associationKey = 'market:publication-target:' + hash(draft.kind+':'+draft.objectId).slice(0,16);
      const {value: association} = await this.ports.core.updateRecord<Association>('records',associationKey,current => {
        // A resumed job cannot replace a more recent local release association.
        if (current?.repository === release.repository && current.commit && current.commit !== release.expectedHead && current.commit !== commit &&
          (draft.priorTarget?.repository !== current.repository || draft.priorTarget.commit !== current.commit)) return current;
        if (current && current.repository !== release.repository && draft.priorTarget !== undefined &&
          (current.repository !== draft.priorTarget?.repository || current.commit !== draft.priorTarget?.commit)) return current;
        return {repository:release.repository,...(releasePath ? {path:releasePath} : {}),commit,author:user.login,marketId:release.marketId,version:release.version,private:release.private,name:draft.name,description:draft.description,forkedFrom:draft.forkedFrom};
      });
      // Recovering an older tag confirms the job. Only the current release can update installation receipts.
      if (association.repository === release.repository && association.commit === commit && (association.path ?? '.') === (releasePath ?? '.')) {
        if (draft.kind === 'note') await this.syncOwnNoteReceipt(draft.objectId, release, commit);
        if (draft.kind === 'mascot') await this.syncOwnMascotReceipt(draft.objectId, release, commit);
      }
      await this.patch(op,{status:'published',source:sourceUrl,stage:'已发布到 GitHub',authorization:undefined});
    } catch (error) {
      await this.patch(op,{status:this.controller.signal.aborted ? 'interrupted' : 'failed',stage:this.controller.signal.aborted ? '发布已中断，可重试' : '发布未完成，可重试',error:message(error),authorization:undefined});
    }
  }
  async close() { this.controller.abort(); await this.owner.close(); await Promise.allSettled([...this.active.values()]); }
}
