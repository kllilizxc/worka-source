import { valid as validVersion } from 'semver';
import { parseRepository } from './git-source';
import * as s from './rpc/schema';
import {parseSharedRecordProjections, parseSharedDocumentProjection, type SharedDocumentProjection, type SharedRecordProjection} from './remote-access/shared-record-state';
import {parseSharedPreviewLinks, type SharedPreviewLink} from './remote-access/shared-preview-links';
import {parseSharedStatePaths} from './remote-access/shared-state';
import { normalizeLocale } from '@dsh-workbench/runtime/internal';
import { createHash } from 'node:crypto';
import { privateRuntimeDependencyPath } from './runtime/prebuilt-dependencies';
import { readFile, mkdir, copyFile, lstat, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { canonical, type ResourceValue } from './resources/types';
import { parseProviderRequirements, type ProviderRequirements } from './provider-requirements';

/** Only provider observation resources may be required by a publication. */
export const prerequisiteProvider = (name:string) => /^extension\.([a-z][a-z0-9-]*)(?:\.[a-zA-Z][a-zA-Z0-9_-]*)*\.status$/.exec(name)?.[1];
export function parseNotePrerequisites(value:unknown):import('@dsh-workbench/runtime/internal').NotePrerequisiteRequest[]|undefined {
  if(value===undefined)return undefined;
  if(!Array.isArray(value))throw new Error('prerequisites 需要 provider 状态资源列表');
  const keys=new Set<string>();
  return value.map(request=>{
    if(!object(request)||Object.keys(request).some(key=>!['name','input','connection','optional'].includes(key))||typeof request.name!=='string'||!prerequisiteProvider(request.name)
      || request.optional!==undefined&&(request.optional!==true||!request.connection)
      || request.connection!==undefined&&(typeof request.connection!=='string'||!request.connection.trim()||request.connection!==request.connection.trim()||request.connection.length>200))
      throw new Error('prerequisites 只允许 {name,input?,connection?,optional?:true}，name 必须是 extension.<provider>[.<service>].status，connection 引用便笺配置中的连接');
    const key=canonical([request.name,(request.input===undefined?{}:request.input) as ResourceValue,request.connection??null]);
    if(keys.has(key))throw new Error('prerequisites 不能重复声明同一状态资源');
    keys.add(key);
    return{name:request.name,...(request.optional===true?{optional:true as const}:{}),...(request.connection===undefined?{}:{connection:request.connection as string}),...(request.input===undefined?{}:{input:JSON.parse(canonical(request.input as ResourceValue))})};
  });
}

/** Portable attribution. The installer owns the separate update receipt. */
export interface ForkOrigin {
  repository: string;
  commit: string;
  path?: string;
  version?: string;
  marketId?: string;
}
export function parseForkOrigin(value: unknown): ForkOrigin {
  if (!object(value) || typeof value.repository !== 'string' || typeof value.commit !== 'string' || !/^[a-f0-9]{40}$/i.test(value.commit)
    || value.path !== undefined && (typeof value.path !== 'string' || value.path !== '.' && !publicationPath(value.path))
    || value.version !== undefined && (typeof value.version !== 'string' || validVersion(value.version) !== value.version)
    || value.marketId !== undefined && (typeof value.marketId !== 'string' || !/^[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*$/.test(value.marketId)))
    throw new Error('Invalid forkedFrom publication origin');
  const {repository, tree} = parseRepository(value.repository);
  if (tree.length) throw new Error('forkedFrom requires a repository URL and a separate package path');
  return {repository, commit: value.commit.toLowerCase(), ...(value.path ? {path: value.path} : {}),
    ...(value.version ? {version: value.version} : {}), ...(value.marketId ? {marketId: value.marketId} : {})};
}

const compactSizeSchema = s.object({ width: s.positive, height: s.positive });

/** Authored distribution data, never derived from an installed note's state. */
export interface NotePublication {
  forkedFrom?: ForkOrigin;
  /** Initial compact dimensions in canvas pixels for a new standalone instance. */
  compactSize?: s.Infer<typeof compactSizeSchema>;
  /** Live visitor view. Independent of source/template export permission. */
  sharing?: { state: 'all' | string[]; writable?:boolean; previews?:boolean; statePaths?:string[]; stateResources?:string[]; previewLinks?:SharedPreviewLink[]; document?:SharedDocumentProjection; records?:SharedRecordProjection[] };
  onboarding?: import("@dsh-workbench/runtime/internal").NoteOnboarding;
  /** Mandatory first-use observations, not setup actions or an onboarding workflow. */
  prerequisites?: import('@dsh-workbench/runtime/internal').NotePrerequisiteRequest[];
  /** Version 2 requires readers to understand installable provider dependencies. */
  schemaVersion: 1 | 2;
  providers?: ProviderRequirements;
  name: string;
  /** Author-requested custom presentation; contrast and clipping checks still block. */
  style?: 'custom';
  /** Kept out of the library page; agents still find it through workbench.discover. */
  hidden?: true;
  /** Semver required for publishing to the market; local notes may omit it. */
  version?: string;
  /** Who this is for and when, in the author's own one or two sentences; how the desk agent matches it to a person. */
  scenarios?: string;
  /** Authored translations of the display name and library summary, by locale. Never translates stored user content. */
  locales?: Record<string, PublicationCopy>;
  icon?: { type: "svg"; path: string; monochrome?: boolean } | { type: "emoji"; value: string };
  /** Additional dynamic resources; publishing derives static code/type/resource dependencies. */
  files: string[];
}
export interface PublicationCopy { name: string; summary?: string }
/** Local importer provenance is not an authored publication asset. */
export const PUBLICATION_SOURCE_FILE = 'worka-publication.json';
/** Case-insensitive names, trailing dots/spaces and Windows streams alias the same host file. */
const publicationComponentName = (part: string) => part.split(':')[0]!.replace(/[. ]+$/, '').toLowerCase();
export const publicationFileAliases = (path: string, name: string) => !path.includes('/') && publicationComponentName(path) === name;
export const isPublicationSourcePath = (path: string) => path.split('/').some(part => publicationFileAliases(part, PUBLICATION_SOURCE_FILE));
const object = (v: unknown): v is Record<string, any> => !!v && typeof v === 'object' && !Array.isArray(v);
export function publicationPath(path: string): boolean {
  // Keep the established fixed root receipt aliases, but never accept a drive
  // path or an alternate stream on arbitrary authored files.
  return typeof path === 'string' && path.length > 0 && !/[\\\x00-\x1f]/.test(path) && !path.startsWith('/')
    && (!path.includes(':') || publicationFileAliases(path, 'worka-source.json')) && path.split('/').every(p => p !== '' && p !== '.' && p !== '..');
}
/** The existing private-file convention shared by publication and automatic source previews. */
export const isPrivateSourcePath = (path: string) => path.split('/').some(part => {
  const name = publicationComponentName(part);
  return name.startsWith('.env') || /^(credentials|secrets)\.(json|ya?ml)$|\.(pem|key)$/.test(name);
});
export function publicationFile(path: string): boolean {
  return publicationPath(path) && !isPublicationSourcePath(path) && !isPrivateSourcePath(path) && !path.split('/').some(part => ['.git', 'node_modules', '.sdk', '.build'].includes(publicationComponentName(part)));
}
/** Installed note publications, source releases and updates share these budgets. */
export const PUBLICATION_LIMITS = { files:8192, authoredFiles:512, bytes:64*1024*1024, sourceFileBytes:8*1024*1024, dependencyFileBytes:64*1024*1024 } as const;
export function checkPublicationCount(files:number, authoredFiles:number) {
  if (files > PUBLICATION_LIMITS.files) throw new Error('发布快照最多包含 8192 个文件（含已验证预构建产物）');
  if (authoredFiles > PUBLICATION_LIMITS.authoredFiles) throw new Error('发布源码最多包含 512 个文件（已验证预构建产物单独计数）');
}
export function publicationFileByteLimit(dependency:boolean) {
  return dependency ? PUBLICATION_LIMITS.dependencyFileBytes : PUBLICATION_LIMITS.sourceFileBytes;
}
export function checkPublicationBytes(size:number, total:number, dependency:boolean, maxBytes:number = PUBLICATION_LIMITS.bytes) {
  if (size > publicationFileByteLimit(dependency) || total > maxBytes)
    throw new Error(`发布文件过大（普通源文件最多 8 MB，已验证运行依赖单文件最多 64 MB，总计最多 ${maxBytes / 1024 / 1024} MB）`);
}
/** A lexical candidate only. A verified artifact must authorize every such file before copying or publishing. */
export function publishedDependencyFile(path: string): boolean {
  return publicationPath(path) && path.startsWith('worka-prebuilt/node_modules/') && !isPublicationSourcePath(path) && !isPrivateSourcePath(path) && !privateRuntimeDependencyPath(path)
    && path.split('/').every(part => !/[\\:\x00-\x1f]/.test(part) && !/[. ]$/.test(part)
      && !['.git', '.sdk', '.build'].includes(part.toLowerCase()));
}
export function parseNotePublication(value: unknown): NotePublication {
  if (object(value) && value.files === undefined) value = { ...value, files: [] };
  if (!object(value) || ![1, 2].includes(value.schemaVersion) || typeof value.name !== 'string' || !value.name.trim() || !Array.isArray(value.files) || !value.files.every((file: string) => publicationPath(file) && !isPublicationSourcePath(file))) throw new Error('worka-note.json 需要版本、通用名称和有效的附加文件清单');
  if (value.style !== undefined && value.style !== 'custom') throw new Error('便笺 style 只支持 custom');
  if (value.hidden !== undefined && value.hidden !== true) throw new Error('hidden 只能是 true');
  if (value.version !== undefined && (typeof value.version !== 'string' || validVersion(value.version) !== value.version)) throw new Error('便笺 version 必须为 semver');
  const compactSize = value.compactSize === undefined ? undefined : compactSizeSchema.parse(value.compactSize, 'worka-note.json.compactSize');
  const providers = parseProviderRequirements(value.providers);
  if (providers && value.schemaVersion !== 2) throw new Error('声明 providers 的 worka-note.json 必须使用 schemaVersion 2，请更新 Worka 后重试');
  if (new Set(value.files.filter((file: string) => publicationFileAliases(file, 'worka-source.json'))).size > 1) throw new Error('发布清单不能重复声明同一来源文件');
  const prerequisites=parseNotePrerequisites(value.prerequisites);
  const icon = value.icon;
  if (icon !== undefined && (!object(icon) || (icon.type === 'svg'
    ? typeof icon.path !== 'string' || !publicationPath(icon.path) || !icon.path.endsWith('.svg') || (icon.monochrome !== undefined && typeof icon.monochrome !== 'boolean')
    : icon.type !== 'emoji' || typeof icon.value !== 'string' || !icon.value.trim()))) throw new Error('便笺图标需要发布清单内的 SVG 文件或 emoji');
  const onboarding = value.onboarding;
  if (onboarding !== undefined && (!object(onboarding) || typeof onboarding.title !== 'string' || !onboarding.title.trim() || typeof onboarding.description !== 'string' || !onboarding.description.trim() || !Array.isArray(onboarding.steps) || !onboarding.steps.every((step: unknown) => typeof step === 'string' && !!step.trim()))) throw new Error('首次使用说明需要标题、说明和步骤列表');
  const onboardingLocales: Record<string, import('@dsh-workbench/runtime/internal').OnboardingCopy> = {};
  if (onboarding?.locales !== undefined) {
    if (!object(onboarding.locales)) throw new Error('Invalid onboarding locales');
    for (const [tag,copy] of Object.entries(onboarding.locales)) {
      const locale = normalizeLocale(tag);
      if (!locale || Object.hasOwn(onboardingLocales,locale) || !object(copy) || typeof copy.title !== 'string' || !copy.title.trim() || typeof copy.description !== 'string' || !copy.description.trim() || !Array.isArray(copy.steps) || !copy.steps.every(step => typeof step === 'string' && !!step.trim())) throw new Error('Invalid onboarding translation');
      onboardingLocales[locale] = {title:copy.title,description:copy.description,steps:[...copy.steps]};
    }
  }
  const locales: Record<string, PublicationCopy> = {};
  if (value.locales !== undefined) {
    if (!object(value.locales)) throw new Error('Invalid publication locales');
    for (const [tag,copy] of Object.entries(value.locales)) {
      const locale = normalizeLocale(tag);
      if (!locale || Object.hasOwn(locales,locale) || !object(copy) || typeof copy.name !== 'string' || !copy.name.trim() || copy.name.length > 80
        || copy.summary !== undefined && (typeof copy.summary !== 'string' || !copy.summary.trim() || copy.summary.length > 300)) throw new Error('Invalid publication translation');
      locales[locale] = copy.summary === undefined ? {name:copy.name} : {name:copy.name,summary:copy.summary};
    }
  }
  if (value.scenarios !== undefined && (typeof value.scenarios !== 'string' || !value.scenarios.trim())) throw new Error('scenarios 需要一两句话说明适合谁、什么场景');
  if (['initialState', 'config', 'update'].some(key => Object.hasOwn(value, key))) throw new Error('Move worka-note.json initialState/config/update into the executable defineNote model before activation');
  if (value.capabilities !== undefined) throw new Error('Move worka-note.json capabilities into executable defineNote action/query/event definitions before activation');
  const sharing = value.sharing;
  if (sharing !== undefined && (!object(sharing) || Object.keys(sharing).some(key => !['state','writable','previews','statePaths','stateResources','previewLinks','records','document'].includes(key))
    || sharing.previews!==undefined&&typeof sharing.previews!=='boolean'
    || sharing.writable!==undefined&&typeof sharing.writable!=='boolean'
    || sharing.state !== 'all' && (!Array.isArray(sharing.state) || sharing.state.length > 128
      || new Set(sharing.state).size !== sharing.state.length || !sharing.state.every((key: unknown) =>
        typeof key === 'string' && key.length > 0 && key.length <= 160 && !['__proto__','constructor','prototype'].includes(key)))))
    throw new Error('sharing.state 需要 all 或明确的顶层字段列表');
  const records=parseSharedRecordProjections(sharing?.records),document=parseSharedDocumentProjection(sharing?.document);
  if((document||records?.some(row=>row.collection))&&(sharing?.state==='all'||records?.some(row=>!row.collection||row.when||sharing.state.includes(row.into)||!sharing.statePaths?.some((path:string)=>path.startsWith(row.into+'.')))))throw Error('共享集合需要原有的明确字段白名单');
  if((document||records?.length)&&sharing?.writable)throw new Error('共享记录投影仅支持只读访问');
  const previewLinks=parseSharedPreviewLinks(sharing?.previewLinks);
  if(previewLinks?.length && sharing?.previews!==true)throw new Error('共享预览关联必须显式开启 previews');
  const stateResources=sharing?.stateResources;
  if(stateResources!==undefined&&(!Array.isArray(stateResources)||stateResources.length>32||new Set(stateResources).size!==stateResources.length||stateResources.some((name:unknown)=>typeof name!=='string'||name.length>80||!/^[a-zA-Z][a-zA-Z0-9._-]*$/.test(name)||['state','readiness','__proto__','constructor','prototype'].includes(name))))throw Error('sharing.stateResources 需要明确的只读状态资源名称列表');
  const statePaths=sharing===undefined?undefined:parseSharedStatePaths(sharing.statePaths,sharing.state);
  return { ...(compactSize === undefined ? {} : { compactSize }),
    ...(value.forkedFrom !== undefined ? {forkedFrom: parseForkOrigin(value.forkedFrom)} : {}), ...(value.version === undefined ? {} : { version: value.version }), ...(providers===undefined?{}:{providers}), ...(prerequisites===undefined?{}:{prerequisites}), ...(sharing === undefined ? {} : {sharing:{...(document===undefined?{}:{document}),...(records===undefined?{}:{records}),...(previewLinks===undefined?{}:{previewLinks}),...(stateResources===undefined?{}:{stateResources:[...stateResources]}),...(statePaths===undefined?{}:{statePaths}),state:sharing.state === 'all' ? 'all' as const : [...sharing.state],...(sharing.writable===undefined?{}:{writable:sharing.writable}),...(sharing.previews===undefined?{}:{previews:sharing.previews})}}), ...(onboarding === undefined ? {} : {onboarding: {title:onboarding.title,description:onboarding.description,steps:onboarding.steps,...(onboarding.locales === undefined ? {} : {locales:onboardingLocales})}}), schemaVersion: value.schemaVersion, name: value.name, ...(value.style === 'custom' ? { style: 'custom' as const } : {}), ...(value.hidden === true ? { hidden: true as const } : {}), ...(typeof value.scenarios === 'string' ? { scenarios: value.scenarios.trim().slice(0, 300) } : {}), ...(value.locales === undefined ? {} : { locales }), ...(icon === undefined ? {} : { icon }), files: [...new Set([...value.files, ...(icon?.type === 'svg' ? [icon.path] : [])])] as string[] };
}
export async function readNotePublication(directory: string): Promise<NotePublication> {
  try { return parseNotePublication(JSON.parse(await readFile(resolve(directory, 'worka-note.json'), 'utf8'))); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new Error('便笺尚未定义 worka-note.json；请先填写通用名称，再分享'); throw error; }
}
/** Exact files only. No recursive directory export, even for a declared directory. */
export async function copyPublication(directory: string, target: string, definition: NotePublication, options: {standaloneNote?: boolean; allowIncompatibleAbi?: boolean} = {}): Promise<string[]> {
  const preview = await (await import('./runtime/preview-fixture')).readPreviewFixture(directory);
  if (preview && !definition.files.includes(preview.source)) definition = { ...definition, files: [...definition.files, preview.source] };
  const files = [...new Set(['worka-note.json', ...definition.files])];
  for (const file of files) if (!publicationFile(file) && !publishedDependencyFile(file)) throw new Error(`发布文件不允许：${file}`);
  // This is deliberately obtained from the source's complete manifest/hash validation,
  // rather than trusting a caller-supplied path prefix or file list.
  const artifact = options.standaloneNote || files.some(publishedDependencyFile)
    ? await (await import('./runtime/published-artifact')).readPublishedArtifact(directory,undefined,options) : undefined;
  await mkdir(target, { recursive: true });
  if (!(await lstat(target)).isDirectory()) throw new Error('发布目标目录不能包含符号链接');
  for (const file of files) {
    const artifactHash = file.startsWith('worka-prebuilt/') ? artifact?.files[file.slice('worka-prebuilt/'.length)] : undefined;
    if (!publicationFile(file) && !artifactHash) throw new Error(`发布文件不允许：${file}`);
    const destination = resolve(target, file);
    let parent = target;
    const parts = file.split('/');
    for (const [index, part] of parts.entries()) {
      parent = resolve(parent, part);
      try {
        const stat = await lstat(parent);
        if (stat.isSymbolicLink() || (index < parts.length - 1 ? !stat.isDirectory() : !stat.isFile())) throw new Error(`发布目标不能包含符号链接或特殊文件：${file}`);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        if (index < parts.length - 1) await mkdir(parent);
      }
    }
    // The manifest is written from the parsed definition, never copied.
    if (file === 'worka-note.json') { await writeFile(destination, JSON.stringify(definition, null, 2)); continue; }
    let path = directory;
    for (const part of file.split('/')) { path = resolve(path, part); if ((await lstat(path)).isSymbolicLink()) throw new Error(`发布文件不能包含符号链接：${file}`); }
    if (!(await lstat(path)).isFile()) throw new Error(`发布清单必须列出具体文件：${file}`);
    if (artifactHash) {
      const bytes = await readFile(path);
      if (createHash('sha256').update(bytes).digest('hex') !== artifactHash) throw new Error(`预构建文件校验失败：${file}`);
      await writeFile(destination, bytes);
    } else await copyFile(path, destination);
  }
  return files;
}
