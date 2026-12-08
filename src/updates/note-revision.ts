import { execFile } from 'node:child_process';
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { PUBLICATION_LIMITS, checkPublicationBytes, checkPublicationCount, publicationFileByteLimit, isPublicationSourcePath, parseNotePublication, publicationFile, publishedDependencyFile, type NotePublication } from '../note-publication';
import { publicationHash, publicationHashFromFiles } from '../published-note-source';
import { officialSourceHash } from '../runtime/official-artifacts';
import { PREBUILT, readPublishedArtifact } from '../runtime/published-artifact';
import { withRepositoryCache } from './git-cache';
import { publicationConfig } from './publication-source';
import { sourceText } from './source-tree';
import { allowedRepository, command } from './sources';
import type { RepositorySource, UpdateConfig, UpdateEntry, UpdateItem } from './types';

/** Downloads exactly one pinned repository commit, without requiring git. */
export type SourceDownload = (repository: string, commit: string, destination: string, signal?: AbortSignal) => Promise<void>;
export interface NoteRevision {
  definition: NotePublication;
  text: Record<string, string>;
  assets: Record<string, Buffer>;
  /** Verified prebuilt cache, present only when its sourceHash matches the revision's authored source. */
  artifactDirectory?: string;
  prebuiltFiles?: string[];
}
interface SourceReader {
  /** git ls-tree rows, including non-regular entries so validation can reject them. */
  list(revision: string, template: string): Promise<string[]>;
  prefetch?(revision: string, template: string, blobs: Set<string>): Promise<void>;
  bytes(revision: string, path: string, limit: number): Promise<Buffer>;
}
function gitReader(repo: string, environment?: NodeJS.ProcessEnv): SourceReader {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0', ...environment };
  const gitArgs = ['-c', 'http.followRedirects=false', '-C', repo];
  const runGit = (args: string[], maxBuffer: number, input?: string, timeout = 60_000) => new Promise<string>((ok, fail) => {
    const child = execFile('git', [...gitArgs, ...args], { maxBuffer, timeout, env }, (error, stdout) => error ? fail(error) : ok(stdout));
    if (input !== undefined) child.stdin!.on('error', fail).end(input);
  });
  return {
    async list(revision, template) {
      const maxBuffer = PUBLICATION_LIMITS.sourceFileBytes + PUBLICATION_LIMITS.files * (80 + Buffer.byteLength(template));
      const stdout = await runGit(['ls-tree', '-rz', '--full-tree', revision, '--', template], maxBuffer);
      return stdout.split('\0').filter(Boolean);
    },
    async prefetch(revision, template, blobs) {
      const tree = template === '.' ? revision + '^{tree}' : revision + ':' + template;
      const stdout = await runGit(['rev-list', '--objects', '--quiet', '--missing=print', tree],
        PUBLICATION_LIMITS.sourceFileBytes + PUBLICATION_LIMITS.files * 80);
      const missing = stdout.split('\n').map(line => line.slice(1)).filter(oid => blobs.has(oid));
      if (!missing.length) return;
      await runGit(['fetch', '--no-tags', '--no-write-fetch-head', '--recurse-submodules=no', '--stdin', 'origin'],
        1024 * 1024, missing.join('\n') + '\n', 300_000);
    },
    bytes: (revision, path, limit) => new Promise<Buffer>((ok, fail) => execFile('git', [...gitArgs, 'show', `${revision}:${path}`], { encoding: 'buffer', maxBuffer: limit, timeout: 60_000, env }, (error, stdout) => error ? fail(error) : ok(stdout))),
  };
}
function directoryReader(directory: (revision: string) => Promise<string>): SourceReader {
  const inside = async (revision: string, path: string) => {
    if (path.startsWith('/') || path.split('/').some(part => ['', '.', '..'].includes(part))) throw new Error('无效源码路径');
    return resolve(await directory(revision), path);
  };
  return {
    async list(revision, template) {
      const base = await directory(revision), rows: string[] = [];
      async function visit(path: string, name: string) {
        for (const entry of (await readdir(path, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
          const child = name ? `${name}/${entry.name}` : entry.name;
          if (!name && entry.name === '.git') continue;
          if (entry.isDirectory()) await visit(resolve(path, entry.name), child);
          else if (entry.isFile()) rows.push(`100644 blob 0\t${child}`);
          else throw new Error('模板包含链接、子模块或不支持的文件名');
        }
      }
      try { await visit(template === '.' ? base : await inside(revision, template), template === '.' ? '' : template); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      return rows;
    },
    async bytes(revision, path, limit) {
      const file = await inside(revision, path), stat = await lstat(file);
      if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('源码必须是普通文件');
      if (stat.size > limit) throw new Error('源码文件过大');
      const bytes = await readFile(file);
      if (bytes.length > limit) throw new Error('源码文件过大');
      return bytes;
    },
  };
}
async function text(reader: SourceReader, revision: string, path: string) {
  const value = sourceText(await reader.bytes(revision, path, PUBLICATION_LIMITS.sourceFileBytes));
  if (value === undefined) throw new Error('源码含二进制或非 UTF-8 内容，需手动处理');
  return value;
}

/** Read a declared revision snapshot. Stale prebuilt artifacts are validated for safety and discarded so local build takes over. */
async function readRevision(reader: SourceReader, revision: string, template: string, options: { stagingRoot?: string; sourceOnly?: boolean } = {}): Promise<NoteRevision> {
  const prefix = template === '.' ? '' : `${template}/`, files: Record<string, string> = {}, assets: Record<string, Buffer> = {};
  const fullDefinition = parseNotePublication(JSON.parse(await text(reader, revision, `${prefix}worka-note.json`)));
  const prebuiltFiles = fullDefinition.files.filter(name => name.startsWith(PREBUILT));
  const authoredFiles = fullDefinition.files.filter(name => !name.startsWith(PREBUILT));
  const authoredDefinition: NotePublication = { ...fullDefinition, files: authoredFiles };
  const targetFiles = options.sourceOnly ? authoredFiles : fullDefinition.files;
  const remaining = new Set(['worka-note.json', ...targetFiles]);
  checkPublicationCount(1 + fullDefinition.files.length, 1 + authoredFiles.length);
  const staging = !options.sourceOnly && prebuiltFiles.length && options.stagingRoot
    ? resolve(options.stagingRoot, 'publication-' + revision) : undefined;
  if (staging) { await rm(staging, { recursive: true, force: true }); await mkdir(staging, { recursive: true }); }
  const listing = await reader.list(revision, template);
  const declared = new Map<string, string>();
  for (const line of listing) {
    const match = /^(?:100644|100755) blob ([a-f0-9]+)\t(.+)$/.exec(line);
    if (!match || !match[2]!.startsWith(prefix)) throw new Error('模板包含链接、子模块或不支持的文件名');
    const name = match[2]!.slice(prefix.length);
    if (!remaining.delete(name)) continue;
    if (isPublicationSourcePath(name)) throw new Error('发布文件不能包含本地来源记录');
    const generated = name.startsWith(PREBUILT);
    const allowed = publicationFile(name) && (generated || !name.split('/').includes('output')) || generated && publishedDependencyFile(name);
    if (!allowed) throw new Error('模板包含非源码路径');
    declared.set(name, match[1]!);
  }
  if (remaining.size) throw new Error('清单声明的源码缺失');
  await reader.prefetch?.(revision, template, new Set(declared.values()));
  let total = 0;
  for (const name of declared.keys()) {
    const dependency = publishedDependencyFile(name);
    const bytes = await reader.bytes(revision, prefix + name, publicationFileByteLimit(dependency));
    checkPublicationBytes(bytes.length, total += bytes.length, dependency);
    if (staging) { const path = resolve(staging, name); await mkdir(dirname(path), { recursive: true }); await writeFile(path, bytes); }
    if (name.startsWith(PREBUILT)) continue;
    const content = sourceText(bytes);
    if (content === undefined) assets[name] = bytes; else files[name] = content;
  }
  files['worka-note.json'] = JSON.stringify(authoredDefinition, null, 2);
  if (!Object.keys(files).length) throw new Error('目标模板为空');
  if (staging) {
    // Integrity/closure tampering still fails closed; source-only Git commits simply discard the stale prebuilt cache and compile locally.
    const artifact = await readPublishedArtifact(staging, undefined, { allowSourceChanges: true });
    if (artifact.sourceHash === await publicationHash(staging, fullDefinition)) {
      return { definition: authoredDefinition, text: files, assets, artifactDirectory: staging, prebuiltFiles };
    }
    await rm(staging, { recursive: true, force: true });
  }
  return { definition: authoredDefinition, text: files, assets };
}

async function withRevisionReader<T>(
  root: string,
  config: UpdateConfig,
  item: Pick<UpdateItem, 'source' | 'template'>,
  revisions: string[],
  environment: NodeJS.ProcessEnv | undefined,
  download: SourceDownload | undefined,
  signal: AbortSignal | undefined,
  run: (reader: SourceReader, template: string) => Promise<T>,
): Promise<T> {
  if (!item.source || !revisions.every(rev => /^[a-f0-9]{40,64}$/.test(rev))) throw new Error('缺少可靠的提交标识');
  const repository = allowedRepository(item.source.repository, publicationConfig(item as UpdateItem, config));
  const template = item.template ?? '.';
  if (!template || template.startsWith('/') || (template !== '.' && template.split('/').some(part => ['..', '.', ''].includes(part)))) throw new Error('无效模板路径');
  if (download && repository.startsWith('https://')) {
    const archives = resolve(root, 'archives');
    await mkdir(archives, { recursive: true });
    const temporary = await mkdtemp(resolve(archives, '.preparation-')), directories = new Map<string, Promise<string>>();
    const directory = (revision: string) => {
      let pending = directories.get(revision);
      if (!pending) {
        const target = resolve(temporary, revision);
        pending = download(repository, revision, target, signal).then(() => target);
        directories.set(revision, pending);
      }
      return pending;
    };
    try { return await run(directoryReader(directory), template); }
    finally { await rm(temporary, { recursive: true, force: true }); }
  }
  const git = (args: string[]) => command('git', args, undefined, signal, environment);
  return withRepositoryCache(root, repository, revisions, git, repo => run(gitReader(repo, environment), template));
}

export function revisionPublicationHash(revision: NoteRevision): Promise<string> {
  return publicationHashFromFiles(revision.definition, async path => revision.text[path] ?? revision.assets[path]!);
}

/** Compute the canonical authored publicationHash of remote commit(s) without fetching prebuilt artifacts. */
export async function readRemoteNoteSourceHashes(
  root: string,
  config: UpdateConfig,
  source: RepositorySource,
  template: string | undefined,
  revisions: string[],
  environment?: NodeJS.ProcessEnv,
  download?: SourceDownload,
  signal?: AbortSignal,
): Promise<Record<string, string>> {
  const unique = [...new Set(revisions)];
  return withRevisionReader(root, config, { source, template }, unique, environment, download, signal, async (reader, folder) => {
    const out: Record<string, string> = {};
    for (const revision of unique) {
      const snap = await readRevision(reader, revision, folder, { sourceOnly: true });
      out[revision] = await revisionPublicationHash(snap);
    }
    return out;
  });
}

/** Load the target revision for an update; never requires fetching the old baseline when replacing a clean subscriber. */
export async function loadTargetRevision(root: string, config: UpdateConfig, item: UpdateEntry, environment?: NodeJS.ProcessEnv, download?: SourceDownload, signal?: AbortSignal): Promise<NoteRevision> {
  if (!item.recoveryPath) throw new Error('缺少便笺更新恢复点');
  const stagingRoot = resolve(item.recoveryPath, 'prepared');
  await mkdir(stagingRoot, { recursive: true });
  if (item.official) {
    const origin = item.official;
    if (!item.target || !/^[a-f0-9]{64}$/.test(item.target)) throw new Error('缺少官方便笺更新目标或恢复点');
    if (await officialSourceHash(origin.directory) !== item.target) throw new Error('固定官方目标已改变');
    const incoming = await readRevision(directoryReader(async () => origin.directory), item.target, '.', { stagingRoot });
    if (await officialSourceHash(origin.directory) !== item.target) throw new Error('固定官方目标已改变');
    return incoming;
  }
  if (!item.source || !/^[a-f0-9]{40,64}$/.test(item.target ?? '')) throw new Error('缺少可靠的目标提交');
  return withRevisionReader(root, config, item, [item.target!], environment, download, signal,
    (reader, template) => readRevision(reader, item.target!, template, { stagingRoot }));
}

/** Load both the installed baseline revision and the target revision for three-way merging of customized subscribers. */
export async function loadBaseAndTargetRevisions(
  root: string,
  config: UpdateConfig,
  item: UpdateEntry,
  environment?: NodeJS.ProcessEnv,
  download?: SourceDownload,
  signal?: AbortSignal,
): Promise<{ base?: NoteRevision; incoming: NoteRevision }> {
  if (!item.recoveryPath) throw new Error('缺少便笺更新恢复点');
  if (item.official) {
    const incoming = await loadTargetRevision(root, config, item, environment, download, signal);
    const baseDir = item.official.baseDirectory;
    if (baseDir && item.current && /^[a-f0-9]{64}$/.test(item.current)
      && await officialSourceHash(baseDir).then(hash => hash === item.current, () => false)) {
      const base = await readRevision(directoryReader(async () => baseDir), item.current, '.', { sourceOnly: true });
      return { base, incoming };
    }
    return { base: undefined, incoming };
  }
  if (!item.source || !/^[a-f0-9]{40,64}$/.test(item.current ?? '') || !/^[a-f0-9]{40,64}$/.test(item.target ?? '')) {
    throw new Error('缺少可靠的合并基线或目标提交');
  }
  const stagingRoot = resolve(item.recoveryPath, 'prepared');
  await mkdir(stagingRoot, { recursive: true });
  return withRevisionReader(root, config, item, [item.current!, item.target!], environment, download, signal, async (reader, template) => {
    const [base, incoming] = await Promise.all([
      readRevision(reader, item.current!, template, { sourceOnly: true }),
      readRevision(reader, item.target!, template, { stagingRoot }),
    ]);
    return { base, incoming };
  });
}
