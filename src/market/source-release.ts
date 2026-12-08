import { HttpError } from '../http/status-error';
import { createHash } from 'node:crypto';
import { gt, inc, valid } from 'semver';
import { latestGitHubReleaseTag, type GitHubTag } from '../git-source';
import { ApiError, type GitHubPublicationClient } from '../github-repository';
import { publicationPath } from '../note-publication';
import type { MarketKind } from './catalog';

export type VersionBump = 'patch'|'minor'|'major';
export interface SourceRelease {
  repository: string;
  path?: string;
  author: string;
  marketId: string;
  version: string;
  branch: string;
  expectedHead: string | null;
  expectedTree?: string;
  readme?: {path:string; sha:string; size:number};
  previousTag?: string;
  previousTagCommit?: string;
  createRepository: boolean;
  private: boolean;
}
interface Repo { default_branch: string; private: boolean; description?: string; parent?: {full_name?: string}; permissions?: {push?: boolean} }
interface Head { sha: string; commit: {message: string; tree: {sha: string}} }
interface TreeEntry { path: string; type: string; mode: string; sha: string; size?: number }
const api = (repository: string) => '/repos' + new URL(repository).pathname;
const normalizePath = (value?: string) => !value || value === '.' ? '.' : value;
const manifestFile = (kind: MarketKind) => kind === 'note' ? 'worka-note.json' : kind === 'mascot' ? 'manifest.json' : 'desktop.json';

async function optional<T>(read: Promise<T>, statuses: number[] = [404]): Promise<T|undefined> {
  try { return await read; }
  catch (error) { if (!(error instanceof ApiError) || !statuses.includes(error.status)) throw error; }
}
async function head(client: GitHubPublicationClient, base: string, branch: string) {
  try { return await optional(client.request<Head>(base + '/commits/' + encodeURIComponent(branch)), [409]); }
  catch (error) {
    if (!(error instanceof ApiError) || error.status !== 404) throw error;
    // Enterprise can report 404 instead of 409 for a truly empty repository.
    // A missing default branch in a nonempty repository is not permission to initialize it.
    const branches = await client.request<unknown[]>(base + '/branches?per_page=1');
    if (!Array.isArray(branches) || branches.length) throw error;
  }
}
const tag = (client: GitHubPublicationClient, base: string, version: string) =>
  optional(client.request<{object:{sha:string}}>(base + '/git/ref/tags/v' + version), [404,409]);
const latestTag = (client: GitHubPublicationClient, base: string) => latestGitHubReleaseTag(page =>
  client.request<GitHubTag[]>(base + '/tags?per_page=100&page=' + page), true);
const creationMarker = (operation: string) => 'Worka publication source ' + operation;
/** Git's own object id, so an interrupted upload can tell which files GitHub already has. */
const gitObject = (type:'blob'|'tree',bytes:Uint8Array) => createHash('sha1').update(`${type} ${bytes.length}\0`).update(bytes).digest('hex');
export const gitBlob = (bytes:Uint8Array) => gitObject('blob',bytes);
/** Every published file has mode 100644. Git orders directory names with a trailing slash. */
export function publicationTree(files:Record<string,Uint8Array>): string {
  type Entry = string | Map<string,Entry>;
  const root = new Map<string,Entry>();
  for (const [path,bytes] of Object.entries(files)) {
    const parts = path.split('/'), name = parts.pop()!;
    let parent = root;
    for (const part of parts) {
      let sub = parent.get(part);
      if (typeof sub==='string') throw new Error('发布路径同时是文件和目录');
      if (!sub) { sub=new Map(); parent.set(part,sub); }
      parent=sub;
    }
    if (parent.has(name)) throw new Error('发布路径同时是文件和目录');
    parent.set(name,gitBlob(bytes));
  }
  function tree(dir:Map<string,Entry>):string {
    const entries = [...dir].map(([name,entry])=>({key:Buffer.from(name+(typeof entry==='string'?'':'/')),
      data:Buffer.concat([Buffer.from((typeof entry==='string'?'100644':'40000')+' '+name+'\0'),Buffer.from(typeof entry==='string'?entry:tree(entry),'hex')])}));
    return gitObject('tree',Buffer.concat(entries.sort((a,b)=>Buffer.compare(a.key,b.key)).map(e=>e.data)));
  }
  return tree(root);
}

export async function isAncestorCommit(client: GitHubPublicationClient, base: string, ancestor: string, descendant: string): Promise<boolean> {
  if (ancestor === descendant) return true;
  const comparison = await optional(client.request<{status?:string;merge_base_commit?:{sha?:string}}>(
    `${base}/compare/${encodeURIComponent(ancestor)}...${encodeURIComponent(descendant)}`), [404]);
  return comparison?.merge_base_commit?.sha === ancestor || comparison?.status === 'ahead' || comparison?.status === 'identical';
}

export async function readRepositorySubtree(client: GitHubPublicationClient, base: string, rootTreeSha: string, packagePath = '.'): Promise<{exists:boolean; treeSha?:string; entries:TreeEntry[]}> {
  const path = normalizePath(packagePath);
  let cursor = rootTreeSha;
  for (const part of path === '.' ? [] : path.split('/')) {
    const listing = await client.request<{truncated:boolean;tree:TreeEntry[]}>(base + '/git/trees/' + cursor);
    if (listing.truncated) throw new HttpError(409, '目标仓库目录清单过大，无法安全更新', 'publication-conflict');
    const found = listing.tree.find(entry => entry.path === part);
    if (!found) return {exists: false, entries: []};
    if (found.type !== 'tree') throw new HttpError(409, '目标路径已是普通文件，无法作为发布目录', 'publication-conflict');
    cursor = found.sha;
  }
  const finalTree = await client.request<{truncated:boolean;tree:TreeEntry[]}>(base + '/git/trees/' + cursor);
  if (finalTree.truncated) throw new HttpError(409, '目标仓库目录清单过大，无法安全更新', 'publication-conflict');
  return {exists: true, treeSha: cursor, entries: finalTree.tree};
}

async function subtreeAtCommit(client: GitHubPublicationClient, base: string, commitSha: string, packagePath: string): Promise<string | undefined> {
  const commit = await optional(client.request<{tree?:{sha?:string}}>(base + '/git/commits/' + commitSha), [404]);
  if (!commit?.tree?.sha) return undefined;
  return (await readRepositorySubtree(client, base, commit.tree.sha, packagePath)).treeSha;
}

/** Replace only one package directory inside an existing root tree, keeping sibling packages and root files intact. */
export async function replaceRepositorySubtree(client: GitHubPublicationClient, base: string, rootTreeSha: string | undefined, packagePath: string, packageTreeSha: string, readBase = base): Promise<string> {
  const path = normalizePath(packagePath);
  if (path === '.') return packageTreeSha;
  async function replace(parentSha: string | undefined, parts: string[]): Promise<string> {
    if (!parts.length) return packageTreeSha;
    const [segment, ...rest] = parts as [string, ...string[]];
    const entries = parentSha ? (await client.request<{truncated:boolean;tree:TreeEntry[]}>(readBase + '/git/trees/' + parentSha)).tree : [];
    const existing = entries.find(entry => entry.path === segment);
    if (existing && existing.type !== 'tree') throw new HttpError(409, '目标路径已是普通文件，无法作为发布目录', 'publication-conflict');
    const childSha = await replace(existing?.sha, rest);
    const nextTree = [
      ...entries.filter(entry => entry.path !== segment).map(({path: entryPath, mode, type, sha}) => ({path: entryPath, mode, type, sha})),
      {path: segment, mode: '040000', type: 'tree', sha: childSha},
    ];
    return (await client.request<{sha:string}>(base + '/git/trees', 'POST', {tree: nextTree})).sha;
  }
  return replace(rootTreeSha, path.split('/'));
}

const initialReadme = Buffer.from('# Worka publication source\n');
const initialReadmeSha = gitBlob(initialReadme);
export const sourceReleaseTrailer = (kind: MarketKind, id: string, version: string) => `Worka-Release: ${kind} ${id} v${version}`;

/** Root snapshots and declared package subdirectories can be released safely, including after normal Git merges. */
export async function planSourceRelease(client: GitHubPublicationClient, input: {
  repository: string; path?: string; author: string; kind: MarketKind; bump: VersionBump; expected?: string; expectedCommits?: string[];
  marketId?: string; priorVersion?: string; createPrivate: boolean;
  requireAttempt: boolean; allowRecreation: boolean; matchesAttempt: (operation: string, sourceCommit?: string) => Promise<boolean>;
}): Promise<SourceRelease> {
  const packagePath = normalizePath(input.path);
  if (packagePath !== '.' && !publicationPath(packagePath)) throw new HttpError(400, '发布包目录路径无效', 'invalid-publication');
  const base = api(input.repository), repo = await optional(client.request<Repo>(base));
  const name = new URL(input.repository).pathname.slice(1).toLowerCase();
  if (!repo && name.split('/')[0] !== input.author.toLowerCase()) throw new HttpError(403, '只能在当前账号下创建源码仓库', 'publication-forbidden');
  if (repo && repo.permissions?.push !== true) throw new HttpError(403, '当前账号没有源码仓库写入权限', 'publication-forbidden');
  const branch = repo?.default_branch || 'main';
  const current = repo ? await head(client, base, branch) : undefined;
  let unfinishedCommit = false, ownedAttempt = false;
  if (repo) {
    // The name alone cannot distinguish our interrupted creation from an unrelated repo.
    const firstLine = current ? current.commit.message.split('\n')[0] : repo.description;
    const proof = (current ? /^(Initialize Worka publication|Publish Worka snapshot) ([a-f0-9-]{36})$/ : /^(Worka publication source) ([a-f0-9-]{36})$/).exec(firstLine ?? '');
    const snapshot = proof?.[1] === 'Publish Worka snapshot';
    ownedAttempt = !!proof && await input.matchesAttempt(proof[2]!, snapshot ? current?.sha : undefined);
    if (input.requireAttempt && !ownedAttempt)
      throw new HttpError(409, '自动生成的仓库已存在，请选择其他发布目标', 'publication-conflict');
    unfinishedCommit = ownedAttempt && snapshot;
  }
  const knownCommits = [...new Set([...(input.expectedCommits ?? []), ...(input.expected ? [input.expected] : [])])];
  const currentSubtree = current ? await readRepositorySubtree(client, base, current.commit.tree.sha, packagePath) : undefined;
  if (knownCommits.length && !(input.allowRecreation && (!repo || ownedAttempt))) {
    let synchronized = !!current && knownCommits.includes(current.sha);
    if (!synchronized && current && packagePath !== '.' && currentSubtree?.treeSha) {
      for (const commitSha of knownCommits) {
        if (await isAncestorCommit(client, base, commitSha, current.sha) && await subtreeAtCommit(client, base, commitSha, packagePath) === currentSubtree.treeSha) {
          synchronized = true;
          break;
        }
      }
    }
    if (!synchronized)
      throw new HttpError(409, '源码仓库已前进或移动，请先同步并重新预览', 'publication-conflict');
  }
  const slug = packagePath === '.' ? name : `${name.split('/')[0]}/${packagePath.split('/').at(-1)!.toLowerCase()}`;
  const defaultId = slug.length <= 100 && /^[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*$/.test(slug) ? slug :
    input.author.toLowerCase()+'/'+input.kind+'-'+createHash('sha256').update(name + ':' + packagePath).digest('hex').slice(0,16);
  let marketId = input.marketId ?? defaultId, priorVersion = input.priorVersion;
  const latest = repo ? await latestTag(client, base) : undefined;
  let previousTag: string | undefined, previousTagCommit: string | undefined;
  let readme: SourceRelease['readme'];
  if (current && currentSubtree) {
    const marker = /^Worka-Release: (note|desktop|mascot) ([a-z0-9._-]+\/[a-z0-9._-]+) v(\S+)$/m.exec(current.commit.message);
    const pathLine = /^Worka-Path: (.+)$/m.exec(current.commit.message)?.[1] ?? '.';
    const markerMatchesTarget = !!marker && pathLine === packagePath;
    if (markerMatchesTarget) {
      const [,kind,id,previous] = marker!;
      const expectedTreeLine = 'Worka-Tree: ' + (currentSubtree.treeSha ?? current.commit.tree.sha);
      if (!current.commit.message.split('\n').includes(expectedTreeLine) || kind !== input.kind || !valid(previous) || (input.marketId && input.marketId !== id))
        throw new HttpError(409, '源码仓库的发布身份不匹配', 'publication-conflict');
      const repoOwner = name.split('/')[0];
      if (!repo?.parent || id!.split('/')[0] === repoOwner) marketId = id!;
      if (!unfinishedCommit || latest) {
        previousTag = 'v' + previous;
        if (latest?.name !== previousTag || latest.commit.sha !== current.sha)
          throw new HttpError(409, '源码仓库当前版本尚未完成发布或标签已移动，请先恢复原发布', 'publication-conflict');
        previousTagCommit = latest.commit.sha;
        if (!priorVersion || gt(previous!, priorVersion)) priorVersion = previous;
      }
    } else if (packagePath === '.') {
      const entries = currentSubtree.entries;
      const readmes = entries.filter(file => file.path.toLowerCase() === 'readme.md');
      const readmeOnly = entries.length === readmes.length && readmes.length <= 1;
      const hasManifest = entries.some(file => file.type === 'blob' && file.path === manifestFile(input.kind));
      const established = hasManifest && (knownCommits.length > 0 || !!latest);
      if (readmes.length > 1 || (!readmeOnly && !established))
        throw new HttpError(409, '请选择 Worka 专属仓库。现有仓库含其他文件，无法覆盖默认分支。', 'publication-conflict');
      if (latest) {
        if (!await isAncestorCommit(client, base, latest.commit.sha, current.sha))
          throw new HttpError(409, '源码仓库当前版本尚未完成发布或标签已移动，请先恢复原发布', 'publication-conflict');
        previousTag = latest.name;
        previousTagCommit = latest.commit.sha;
        const latestVersion = latest.name.slice(1);
        if (!priorVersion || gt(latestVersion, priorVersion)) priorVersion = latestVersion;
      }
    } else {
      const entries = currentSubtree.entries;
      const hasManifest = entries.some(file => file.type === 'blob' && file.path === manifestFile(input.kind));
      if (currentSubtree.exists && !hasManifest && knownCommits.length === 0)
        throw new HttpError(409, '目标目录已含其他文件，请选择独立的包目录', 'publication-conflict');
      if (latest) {
        if (!await isAncestorCommit(client, base, latest.commit.sha, current.sha))
          throw new HttpError(409, '源码仓库当前版本尚未完成发布或标签已移动，请先恢复原发布', 'publication-conflict');
        previousTag = latest.name;
        previousTagCommit = latest.commit.sha;
        const latestVersion = latest.name.slice(1);
        if (!priorVersion || gt(latestVersion, priorVersion)) priorVersion = latestVersion;
      }
    }
    const readmes = currentSubtree.entries.filter(file => file.path.toLowerCase() === 'readme.md');
    if (readmes.length > 1) throw new HttpError(409, '目标目录含多个 README 文件', 'publication-conflict');
    const file = readmes[0];
    if (file) {
      if (file.type !== 'blob' || !['100644','100755'].includes(file.mode) || typeof file.size !== 'number')
        throw new HttpError(409, '目标仓库 README.md 必须是普通文件', 'publication-conflict');
      const bootstrap = packagePath === '.' && /^Initialize Worka publication [a-f0-9-]{36}$/.test(current.commit.message) && file.path === 'README.md' && file.sha === initialReadmeSha;
      if (!bootstrap) readme = {path:file.path,sha:file.sha,size:file.size};
    }
  }
  if (latest && !previousTag) throw new HttpError(409, '仓库已有独立发行标签，请选择专属仓库', 'publication-conflict');
  const version = priorVersion ? inc(priorVersion, input.bump)! : '0.1.0';
  return {
    repository: input.repository, ...(packagePath !== '.' ? {path: packagePath} : {}), author: input.author, marketId, version, branch,
    previousTag, ...(previousTagCommit ? {previousTagCommit} : {}), expectedHead: current?.sha ?? null,
    expectedTree: currentSubtree?.treeSha, readme, createRepository: !repo, private: repo?.private ?? input.createPrivate,
  };
}

export async function writeSourceRelease(client: GitHubPublicationClient, release: SourceRelease, operation: string, saved: string|undefined,
  createCommit: (parent:string, rootTreeSha?:string)=>Promise<string>) {
  const base = api(release.repository), {version} = release;
  let repo = await optional(client.request<Repo>(base));
  const appeared = !!repo && release.createRepository;
  if (!repo && release.createRepository) {
    try { repo = await client.request<Repo>('/user/repos','POST',{name:new URL(release.repository).pathname.split('/')[2],private:release.private,description:creationMarker(operation),auto_init:false}); }
    catch (error) {
      if (error instanceof ApiError && error.status === 422) throw new HttpError(409, '无法创建目标仓库，请检查仓库是否已存在、账号访问权限或选择新的仓库名', 'publication-conflict');
      throw error;
    }
  }
  if (!repo || !release.createRepository && repo.default_branch !== release.branch || repo.private !== release.private || repo.permissions?.push === false) throw new HttpError(409, '源码仓库或可见性已改变，请重新预览', 'publication-conflict');
  const branch = repo.default_branch;
  const existing = await tag(client, base, version);
  if (existing) {
    if (saved && existing.object.sha === saved) return saved;
    throw new HttpError(409, '版本标签已被其他发布使用，请重新预览', 'publication-conflict');
  }
  const latest = await latestTag(client, base);
  const expectedTagCommit = release.previousTagCommit ?? release.expectedHead;
  if (latest?.name !== release.previousTag || latest && latest.commit.sha !== expectedTagCommit) throw new HttpError(409, '源码仓库的发行标签已变化，请重新预览', 'publication-conflict');
  const initialization = 'Initialize Worka publication ' + operation;
  let current = await head(client, base, branch);
  if (appeared && repo.description !== creationMarker(operation) && !(current && (current.commit.message === initialization || current.sha === saved)))
    throw new HttpError(409, '源码仓库已由其他操作创建，请重新预览', 'publication-conflict');
  if (!current && release.expectedHead === null) {
    await client.request(base + '/contents/README.md','PUT',{message:initialization,content:initialReadme.toString('base64'),branch});
    current = await head(client, base, branch);
  }
  if (!current) throw new Error('无法读取源码仓库的默认分支');
  if (current.sha !== saved && current.sha !== release.expectedHead && !(release.expectedHead === null && current.commit.message === initialization)) throw new HttpError(409, '源码仓库已前进，请重新预览', 'publication-conflict');
  const commit = saved ?? await createCommit(current.sha, current.commit.tree.sha);
  if (current.sha !== commit) await client.request(base + '/git/refs/heads/' + encodeURIComponent(branch),'PATCH',{sha:commit,force:false});
  await client.request(base + '/git/refs','POST',{ref:'refs/tags/v'+version,sha:commit});
  return commit;
}
