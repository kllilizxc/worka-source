import { DesktopArchiveInputs, DesktopExportArchives, extractDesktopArchive } from './desktop-archive';
import { NoteDocuments } from './core/note-documents';
import { DESKTOP_HANDOFF_FILE, buildDesktopHandoffMarkdown } from './desktop-handoff';
import {
  PORTABLE_DATA_DIR,
  PORTABLE_NOTE_REF_PREFIX,
  collectNoteExtensionBindings,
  desktopAuthorFiles,
  exportPortableDataFiles,
  extractPortableNoteConfig,
  preparePortableExtensionRecordWrites,
  readPortableArchiveSnapshot,
  resolvePortablePayload,
  restorePortableNoteFiles,
  tokenizePortablePayload,
} from './portable-data';
import { removeUnpinnedNoteBuilds } from '../scripts/app-backup.mjs';
import { validEventFilters, type SkillConnectionEventFilter } from './skill-connection-model';
import { defaultFollowUpId } from './default-work-follow-up';
import { normalizeConnectionRecordLinks } from '../sdk/runtime/src/connection';
import { valid as validVersion } from 'semver';
import { HttpError } from './http/status-error';
import { isCompatibilityError, preparePublishedNote, readPublishedArtifact } from './runtime/published-artifact';
import type { CompatibilityUpgradeRequest, IncompatibleNoteItem } from './compatibility-upgrade';
import { ARCHIVE_BYTES, desktopArchive, DesktopSourceProjects, localMemberPath, type DesktopArchiveOptions, type DesktopExportAugment, type DesktopExportExternalCapability, type DesktopExportResult } from './desktop-source-project';
import { copyDesktopExtension, readDesktopExtension, DESKTOP_EXTENSION, type DesktopExtensionPublication } from './desktop-extension-publication';
import type { DesktopExtensions, DesktopExtensionSource } from './desktop-extensions';
import { declaredHostRequirements } from './host-requirements';
import { ProviderDependencyError } from './provider-dependencies';
import { sourceReceiptCapabilities } from './published-note-source';
import { protectPublicationTransport } from './publication-transport';
import type { Zippable } from 'fflate';
import { sourceText } from './updates/source-tree';
import type {RepositoryCheckout, RepositoryAuthorization} from './github-repository';
import { checkoutPackage, contained, parseRepository } from './git-source';
import { DesktopMemberReleases, type MemberMode } from './desktop-member-releases';
import { mapDesktopMembers } from './desktop-member-queue';
const checkout: RepositoryCheckout = (url, dest, ref, signal, _notice, path) => checkoutPackage(url,dest,ref,signal,path);
export { parseRepository } from './git-source';
import { ownCapabilities } from './application/capabilities';
import { observableRecord } from './resources/signal';
import { readNotePublication, copyPublication, parseNotePublication, publicationFile, publicationFileAliases, parseForkOrigin, type ForkOrigin } from './note-publication';
import { noteSourceCapabilities, recordPublicationSource } from './updates/publication-source';
import { initializeNoteConfig, validateModelData } from './note-config';
import { activeExecutableContract } from './note-capabilities';
import { parseProviderSource, type ProviderRequirements } from './provider-requirements';
import { isSkillConnectionRecipeName } from './skill-connection-recipe-registry';
import type { DesktopRecord } from './core/types';
import { createHash, randomUUID } from "node:crypto";
import {
  mkdir,
  chmod,
  readFile,
  writeFile,
  readdir,
  rm,
  rmdir,
  lstat,
  realpath,
  cp,
  open,
} from "node:fs/promises";
import { resolve, relative, isAbsolute, dirname, posix } from "node:path";

import type { CanvasLayout, JsonValue } from "./core/types";

/** Explicit application ports; the composition root is never a dependency. */
export interface DesktopTemplateCapabilities {
  readonly checkout?: RepositoryCheckout;
  readonly withNoteMaintenance: <T>(noteId:string, operation:()=>Promise<T>)=>Promise<T>;
  readonly core: Pick<import('./core/store').CoreStore, 'checkRecords' | 'commitRecords' | 'createGroup' | 'deleteRecord' | 'dependencies' | 'getCanvas' | 'getNote' | 'getNoteState' | 'listNotes' | 'listRecords' | 'queryRecords' | 'readRecord' | 'scanRecords' | 'setLayout' | 'updateNote' | 'writeNoteState' | 'writeRecord'>;
  readonly createNote: (input: Record<string, unknown>, caller: import('./application/contracts').Caller) => ReturnType<typeof import('./note-create').createNote>;
  readonly dataRoot: string;
  readonly desktopSourcesRoot?: string;
  readonly desktopExtensions?: Pick<DesktopExtensions, 'install' | 'release' | 'export' | 'verify'>;
  readonly extensions?: Pick<import('./extensions').Extensions, 'has'> & Partial<Pick<import('./extensions').Extensions, 'hasContentExport' | 'exportContent' | 'importContent' | 'listPortableRecordScopes'>>;
  readonly providerDependencies?: Pick<import('./provider-dependencies').ProviderDependencies, 'release' | 'withCheckout'>;
  readonly desktops: import('./desktops').Desktops;
  readonly engine?: import('./application/contracts').CodeEngine | undefined;
  readonly notePorts: import('./note-ports').NotePorts;
  readonly noteFiles?: Pick<import('./note-files').NoteFileHost, 'put' | 'exportNoteFiles'>;
  readonly requireEngine: () => import('./application/contracts').CodeEngine;
  readonly skillConnections: import('./skill-connection-model').SkillConnectionRegistry;
  readonly skillLifecycle: import('./skill-connection-lifecycle').SkillConnectionLifecycle;
  readonly skillRecipes: import('./skill-connection-recipe-registry').SkillConnectionRecipeRegistry;
  readonly skillSources: import('./skill-connection-source').SkillConnectionSources;
  readonly offerCompatibilityUpgrade?: (request: CompatibilityUpgradeRequest) => Promise<{ sessionId?: string; sent: boolean }>;
}

const excluded = new Set([
  ".git",
  "node_modules",
  ".sdk",
  ".build",
  ".cache",
  "output",
  "bun.lockb",
  "bun.lock",
  ".dsh-tailwind.css",
  ".dsh-tailwind-input.css",
]);
/** Bind a reviewed desktop to its immutable bytes and its install/update policy. */
export function desktopReviewKey(source: NonNullable<DesktopRecord['source']>) {
  return createHash('sha256').update(JSON.stringify([source.repository, source.commit, source.path, source.ref, source.pinned, source.trackTags])).digest('hex');
}
export interface DesktopImportResult extends DesktopRecord {
  setupSessionIds?: string[];
  /** Import outcome only; warnings are not persisted as current desktop state. */
  warnings?: {connectionId?: string; noteId?: string; name: string; message: string}[];
  skipped?: {kind: 'note' | 'relation'; name: string; reason: string}[];
}
export interface DesktopImportFailure {
  id: string;
  kind: 'note' | 'relation';
  name: string;
  message: string;
  affectedRelations: string[];
}
export interface DesktopImportProgress {
  authorizations?: RepositoryAuthorization[];
  stage: string; completed: number; total: number; noteName?: string;
  failure?: DesktopImportFailure;
  selection?: DesktopImportSelection;
}
export interface DesktopImportSelection {
  id: string;
  name: string;
  notes: {key: string; name: string; version?: string; warning?: string; error?: string}[];
  relations: {key: string; name: string; nodeKeys: string[]}[];
}

export interface DesktopTemplate {
  schemaVersion: 6;
  forkedFrom?: ForkOrigin;
  /** Required for market publication; optional for existing local desktops. */
  version?: string;
  /** Additional author files retained verbatim by source-project imports and exports. */
  sourceFiles?: string[];
  /** Pinned native backend packages. */
  extensions?: DesktopExtensionSource[];
  /** Optional portable extension content keyed by extension name; stripped from author/publication records on import. */
  extensionContent?: Record<string, JsonValue>;
  name: string;
  camera?: { x: number; y: number; scale: number };
  notes: {
    key: string;
    name: string;
    source?: { path: string; repository?: string; ref?: string };
    initialState?: JsonValue;
    initialConfig?: Record<string, JsonValue>;
    initialDocuments?: Record<string, Record<string, JsonValue>>;
    initialFiles?: {
      id: string;
      requestId: string;
      name: string;
      mime: string;
      size: number;
      sha256: string;
      path: string;
    }[];
    layout: CanvasLayout;
  }[];
  groups?: {
    key: string;
    name: string;
    bounds: { x: number; y: number; width: number; height: number };
  }[];
  relations?: {
    key: string;
    name: string;
    goal: string;
    nodeKeys: string[];
    constraints?: string[];
    /** Events this relation listens to; public methods need no per-method configuration. */
    subscriptions?: { nodeKey: string; events: string[]; boundEvents?: string[]; filters?: SkillConnectionEventFilter[] }[];
    links?: { source: { nodeKey: string; recordId: string }; target: { nodeKey: string; recordId: string }; label?: string }[];
    enabled: boolean;
    /** A restriction retained through sharing; never import it as ordinary auto-run authority. */
    defaultFollowUp?: true;
    excludedSourceKeys?: string[];
    source?: { path: string; noteBindings?: Record<string, string> };
    recipe?: string;
  }[];
}

function selectedDefaultRelation(relation: NonNullable<DesktopTemplate['relations']>[number], selected: ReadonlySet<string>) {
  const nodeKeys = relation.nodeKeys.filter(key => selected.has(key));
  return {...relation, nodeKeys,
    ...(relation.excludedSourceKeys ? {excludedSourceKeys: relation.excludedSourceKeys.filter(key => selected.has(key))} : {}),
    ...(relation.subscriptions ? {subscriptions: relation.subscriptions.filter(sub => nodeKeys.includes(sub.nodeKey))} : {}),
    ...(relation.links ? {links: relation.links.filter(link => nodeKeys.includes(link.source.nodeKey) && nodeKeys.includes(link.target.nodeKey))} : {}),
    ...(relation.source?.noteBindings ? {source: {...relation.source, noteBindings: Object.fromEntries(Object.entries(relation.source.noteBindings).filter(([, key]) => nodeKeys.includes(key)))}} : {})};
}

function embeddedMemberRoots(template: DesktopTemplate) {
  return [...template.notes.flatMap(note => note.source && !note.source.repository ? [note.source.path] : []),
    ...(template.relations ?? []).flatMap(relation => relation.source ? [relation.source.path] : [])];
}

export { PORTABLE_NOTE_REF_PREFIX };
export const tokenizeSiblingNoteRefs = (value: JsonValue, idToKey: ReadonlyMap<string, string>) =>
  tokenizePortablePayload(value, idToKey);
export const resolvePortableNoteRefs = (value: JsonValue, keyToId: ReadonlyMap<string, string>) =>
  resolvePortablePayload(value, keyToId);
export const rewriteNoteFileRefs = (value: JsonValue, fileIdMap: ReadonlyMap<string, string>) =>
  resolvePortablePayload(value, new Map(), fileIdMap);

function publicationLayout(layout: CanvasLayout): CanvasLayout {
  return Object.fromEntries(['x', 'y', 'width', 'height', 'expandedWidth', 'expandedHeight', 'zIndex', 'groupId', 'pinned', 'collapsed'].filter(key => (layout as unknown as Record<string, unknown>)[key] !== undefined).map(key => [key, (layout as unknown as Record<string, unknown>)[key]])) as unknown as CanvasLayout;
}
/** Optional package projection; core never interprets a note's private initial-state schema. */
export async function resolveDesktopInitialState(initial: JsonValue, projections?: Pick<import('./domain-ports/initial-state').InitialStatePort, 'resolve'>): Promise<JsonValue> {
  const resolved = await projections?.resolve(initial);
  return resolved === undefined ? structuredClone(initial) : resolved;
}

export function validateTemplate(value: unknown): DesktopTemplate {
  const t = value as DesktopTemplate;
  if (Number.isInteger(t?.schemaVersion) && t.schemaVersion !== 6)
    throw new HttpError(422, '这个桌面的发布格式或版本不受支持，请作者使用当前 Worka 重新导出桌面。', 'unsupported-desktop-format');
  if (
    !t ||
    t.schemaVersion !== 6 ||
    typeof t.name !== "string" ||
    !t.name.trim() ||
    !Array.isArray(t.notes)
  )
    throw new Error("desktop.json 格式或版本无效");
  if (t.version !== undefined && validVersion(t.version) !== t.version) throw new Error('桌面 version 必须为 semver');
  if (t.extensions !== undefined && (!Array.isArray(t.extensions)
    || new Set(t.extensions.map(item => item?.path)).size !== t.extensions.length
    || t.extensions.some(item => !item || typeof item.path !== 'string' || !item.path
      || isAbsolute(item.path) || /[\\:\x00-\x1f]/.test(item.path)
      || item.path.split('/').some(part => !part || part === '.' || part === '..'))))
    throw Error('桌面后台目录必须位于发布包内');
  for (const extension of t.extensions ?? []) {
    if (extension.providerDependency !== undefined && extension.providerDependency !== true) throw Error('无效桌面 Provider 依赖标记');
    if (extension.source !== undefined) {
      if (!extension.providerDependency) throw Error('只有便笺 Provider 依赖可以声明固定来源');
      parseProviderSource(extension.source);
    }
  }
  const ids = new Set<string>();
  if (t.sourceFiles !== undefined && (!Array.isArray(t.sourceFiles) || new Set(t.sourceFiles).size !== t.sourceFiles.length
    || t.sourceFiles.some(path => !publicationFile(path)))) throw new Error('桌面作者文件清单无效');
  if (t.extensionContent !== undefined) {
    if (!t.extensionContent || typeof t.extensionContent !== 'object' || Array.isArray(t.extensionContent))
      throw new Error('extensionContent 必须为按扩展名称分组的对象');
    for (const [extName, payload] of Object.entries(t.extensionContent)) {
      if (!/^[a-z][a-z0-9-]*$/.test(extName) || payload === undefined)
        throw new Error('extensionContent 扩展名称或内容无效');
    }
  }
  for (const n of t.notes) {
    if (
      !n ||
      typeof n.key !== "string" ||
      !/^[\w-]+$/.test(n.key) ||
      ids.has(n.key) ||
      typeof n.name !== "string" ||
      !n.name.trim()
    )
      throw new Error("便笺 key 或名称无效");
    if (n.initialConfig !== undefined && (!n.initialConfig || typeof n.initialConfig !== 'object' || Array.isArray(n.initialConfig))) throw new Error('initialConfig 必须为安全默认配置对象');
    if (n.initialDocuments !== undefined) {
      if (!n.initialDocuments || typeof n.initialDocuments !== 'object' || Array.isArray(n.initialDocuments))
        throw new Error('initialDocuments 必须为按集合分组的文档对象');
      for (const rows of Object.values(n.initialDocuments)) {
        if (!rows || typeof rows !== 'object' || Array.isArray(rows)) throw new Error('initialDocuments 集合内容无效');
        for (const doc of Object.values(rows)) {
          if (!doc || typeof doc !== 'object' || Array.isArray(doc)) throw new Error('initialDocuments 文档必须为对象');
        }
      }
    }
    if (n.initialFiles !== undefined) {
      if (!Array.isArray(n.initialFiles)) throw new Error('initialFiles 必须为附件元数据列表');
      for (const f of n.initialFiles) {
        if (
          !f
          || typeof f !== 'object'
          || Array.isArray(f)
          || typeof f.id !== 'string'
          || !/^note-file:[a-f0-9]{64}$/.test(f.id)
          || typeof f.requestId !== 'string'
          || !f.requestId.trim()
          || f.requestId.length > 256
          || /[\u0000-\u001f\u007f]/.test(f.requestId)
          || typeof f.name !== 'string'
          || !f.name.trim()
          || f.name.length > 255
          || /[\\/\u0000-\u001f\u007f]/.test(f.name)
          || f.name === '.'
          || f.name === '..'
          || typeof f.mime !== 'string'
          || !/^[a-zA-Z0-9][a-zA-Z0-9!#$&^_.+-]*\/[a-zA-Z0-9][a-zA-Z0-9!#$&^_.+-]*$/.test(f.mime)
          || typeof f.size !== 'number'
          || !Number.isSafeInteger(f.size)
          || f.size < 0
          || f.size > 20 * 1024 * 1024
          || typeof f.sha256 !== 'string'
          || !/^[a-f0-9]{64}$/.test(f.sha256)
          || f.path !== `note-files/${f.sha256}`
        ) {
          throw new Error('initialFiles 附件声明无效');
        }
      }
    }
    ids.add(n.key);
    if (!n.layout || ![n.layout.x, n.layout.y].every(Number.isFinite))
      throw new Error("便笺布局无效");
    if (
      n.source &&
      (typeof n.source.path !== "string" ||
        isAbsolute(n.source.path) ||
        n.source.path.split(/[\\/]/).includes(".."))
    )
      throw new Error("代码目录必须位于仓库内");
  }
  const groups = new Set<string>();
  for (const g of t.groups ?? []) {
    if (
      !g ||
      !/^[\w-]+$/.test(g.key) ||
      groups.has(g.key) ||
      typeof g.name !== "string" ||
      !g.bounds ||
      ![g.bounds.x, g.bounds.y, g.bounds.width, g.bounds.height].every(
        Number.isFinite,
      ) ||
      g.bounds.width <= 0 ||
      g.bounds.height <= 0
    )
      throw new Error("分组无效");
    groups.add(g.key);
  }
  for (const n of t.notes)
    if (n.layout.groupId && !groups.has(n.layout.groupId))
      throw new Error("布局引用了不存在的分组");
  const relationKeys = new Set<string>();
  let defaultFollowUps = 0;
  for (const relation of t.relations ?? []) {
    if (!relation || typeof relation.key !== 'string' || !/^[\w-]+$/.test(relation.key) || relationKeys.has(relation.key)
      || typeof relation.name !== 'string' || !relation.name.trim() || typeof relation.goal !== 'string' || !relation.goal.trim()
      || typeof relation.enabled !== 'boolean' || !Array.isArray(relation.nodeKeys) || relation.nodeKeys.length < (relation.defaultFollowUp === true ? 0 : 2)
      || new Set(relation.nodeKeys).size !== relation.nodeKeys.length || !relation.nodeKeys.every(key => ids.has(key))
      || relation.constraints !== undefined && (!Array.isArray(relation.constraints) || !relation.constraints.every(value => typeof value === 'string' && value.trim()))
      || relation.source !== undefined && (typeof relation.source.path !== 'string' || isAbsolute(relation.source.path) || relation.source.path.split(/[\\/]/).includes('..'))
      || relation.recipe !== undefined && !isSkillConnectionRecipeName(relation.recipe)
      || relation.recipe !== undefined && relation.source !== undefined)
      throw new Error('Skill 连线定义无效');
    if (relation.defaultFollowUp !== undefined && relation.defaultFollowUp !== true
      || relation.defaultFollowUp && ++defaultFollowUps > 1
      || relation.excludedSourceKeys !== undefined && (!relation.defaultFollowUp || !Array.isArray(relation.excludedSourceKeys)
        || new Set(relation.excludedSourceKeys).size !== relation.excludedSourceKeys.length
        || relation.excludedSourceKeys.some(key => !ids.has(key) || relation.nodeKeys.includes(key))))
      throw new Error('默认跟进标记或排除来源无效');
    if (relation.source?.noteBindings !== undefined && (
      !relation.source.noteBindings || typeof relation.source.noteBindings !== 'object' || Array.isArray(relation.source.noteBindings)
      || Object.entries(relation.source.noteBindings).some(([id, key]) => !id || !relation.nodeKeys.includes(key))))
      throw new Error('Skill 连线源码的便笺绑定无效');
    if (relation.links !== undefined) {
      if (!Array.isArray(relation.links)) throw new Error('Skill 连线记录关联无效');
      const links = normalizeConnectionRecordLinks(relation.links.map(link => ({ ...link,
        source: { noteId: link?.source?.nodeKey, recordId: link?.source?.recordId },
        target: { noteId: link?.target?.nodeKey, recordId: link?.target?.recordId },
      })));
      if (links.some(link => !relation.nodeKeys.includes(link.source.noteId) || !relation.nodeKeys.includes(link.target.noteId)))
        throw new Error('Skill 连线记录关联必须属于成员便笺');
    }
    if (relation.subscriptions !== undefined && (!Array.isArray(relation.subscriptions)
      || new Set(relation.subscriptions.map(item => item?.nodeKey)).size !== relation.subscriptions.length
      || relation.subscriptions.some(item => !item || Object.keys(item).some(key => !['nodeKey','events','boundEvents','filters'].includes(key)) || !relation.nodeKeys.includes(item.nodeKey)
        || !Array.isArray(item.events) || new Set(item.events).size !== item.events.length
        || item.events.some(name => typeof name !== 'string' || !name.trim() || name !== name.trim())
        || item.filters !== undefined && !validEventFilters(item.filters, item.events)
        || item.boundEvents !== undefined && (!Array.isArray(item.boundEvents)
          || new Set(item.boundEvents).size !== item.boundEvents.length || item.boundEvents.some(name => !item.events.includes(name))))))
      throw new Error('Skill 连线事件订阅定义无效');
    relationKeys.add(relation.key);
  }
  return t.forkedFrom === undefined ? t : {...t, forkedFrom: parseForkOrigin(t.forkedFrom)};
}
export async function copySource(source: string, target: string, noteBindings: ReadonlyMap<string, string> = new Map(), excludedRootNames: readonly string[] = []) {
  const root = await realpath(source);
  const copied: string[] = [];
  // Replace in one pass: an installed ID may itself occur as another source ID.
  const pattern = noteBindings.size ? new RegExp([...noteBindings.keys()].sort((a, b) => b.length - a.length)
    .map(id => id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'g') : undefined;
  async function copy(directory: string, dest: string) {
    await mkdir(dest, { recursive: true });
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (
        (directory === root && excludedRootNames.includes(entry.name)) || excluded.has(entry.name) ||
        entry.name.startsWith(".env") ||
        /^(credentials|secrets)\.(json|ya?ml)$|\.pem$|\.key$/i.test(entry.name)
      )
        continue;
      const from = resolve(directory, entry.name),
        to = resolve(dest, entry.name);
      if ((await lstat(from)).isSymbolicLink())
        throw new Error(`源码不支持符号链接：${entry.name}`);
      if (entry.isDirectory()) await copy(from, to);
      else if (entry.isFile()) {
        copied.push(relative(root, from).replaceAll('\\', '/'));
        let text: string | undefined;
        if (pattern) {
          const file = await open(from, 'r');
          try {
            // Skip obvious binary assets without loading them into memory. A
            // prefix never proves UTF-8 validity: the full text must be checked.
            const prefix = Buffer.alloc(64 * 1024);
            const { bytesRead } = await file.read(prefix, 0, prefix.length, 0);
            if (!prefix.subarray(0, bytesRead).includes(0)) text = sourceText(await file.readFile());
          } finally { await file.close(); }
        }
        // Copy first so rewritten scripts keep the source's executable mode.
        await cp(from, to);
        if (pattern && text !== undefined) {
          const rebound = text.replace(pattern, id => noteBindings.get(id)!);
          if (rebound !== text) await writeFile(to, rebound);
        }
      }
    }
  }
  await copy(root, target);
  return copied;
}

/** Diagnostic formatting must not replace a failure by coercing an opaque thrown value. */
function importErrorMessage(error: unknown, fallback = '非 Error 导入异常', includeName = false) {
  if (error instanceof Error) return includeName ? `${error.name}: ${error.message}` : error.message;
  return error !== null && (typeof error === 'object' || typeof error === 'function') ? fallback : String(error);
}

/** Drain every started operation before rollback; never leave a build writing after cleanup. */
/** Content identity of one published note: same file names, same bytes. */
async function publishedDigest(root: string, files: readonly string[]): Promise<string> {
  const hash = createHash('sha256');
  for (const file of [...files].sort()) {
    hash.update(file).update('\0');
    hash.update(await readFile(resolve(root, file))).update('\0');
  }
  return hash.digest('hex');
}

export async function installDesktopNotes<T>(notes: readonly T[], signal: AbortSignal, install: (note: T, signal: AbortSignal) => Promise<void>) {
  await mapDesktopMembers(notes,signal,install);
}

type TemplateNote = DesktopTemplate['notes'][number];
/** Background dependencies can use saved credentials or local Git. Only an explicitly opened package initiates login. */
function memberResolver(download: RepositoryCheckout, directory: string, signal: AbortSignal) {
  async function read(note: TemplateNote) {
    const source = note.source!;
    const repository = parseRepository(source.repository!).repository;
    try {
      const target = resolve(directory, 'references', note.key);
      await mkdir(dirname(target), {recursive:true});
      const result = await download(source.repository!, target, source.ref, signal, undefined, source.path);
      const definition = await readNotePublication(result.root);
      let incompatible: string | undefined;
      try { await readPublishedArtifact(result.root); }
      catch (error) {
        if (isCompatibilityError(error)) incompatible = importErrorMessage(error);
        else throw error;
      }
      return {...result, version:result.source.ref && validVersion(result.source.ref) ? result.source.ref : definition.version ?? result.source.ref, ...(incompatible ? {incompatible} : {})};
    } catch (error) {
      signal.throwIfAborted();
      // Git stderr can contain the local checkout directory, credential helpers and SSH rewrites.
      const command = (error as {cmd?:unknown} | null)?.cmd;
      const reason = typeof command === 'string' && /^git(?:\s|$)/.test(command) ? 'Git 无法读取该仓库或版本。请检查地址和标签；私有仓库可单独打开链接，连接有访问权限的账号后重试。'
        : (error as NodeJS.ErrnoException | null)?.code === 'ENOENT' ? '发布目录或声明的文件不存在'
        : importErrorMessage(error);
      throw new Error(`${repository}（${source.path}）：${reason}`, {cause:error});
    }
  }
  const cache = new Map<string, ReturnType<typeof read>>();
  return (note: TemplateNote) => {
    const key = JSON.stringify(note.source);
    let result = cache.get(key);
    if (!result) { result = read(note); cache.set(key,result); }
    return result;
  };
}
async function memberPreviews(
  template: DesktopTemplate,
  resolveMember: ReturnType<typeof memberResolver>,
  signal: AbortSignal,
  localContext?: { root: string; official: boolean; hostExtensions?: Pick<import('./extensions').Extensions, 'has'> },
): Promise<DesktopImportSelection['notes']> {
  const rows: DesktopImportSelection['notes'] = template.notes.map(({key,name}) => ({key,name}));
  const bundledCapabilities = new Set<string>();
  if (localContext && !localContext.official) {
    for (const extension of template.extensions ?? []) {
      try {
        const receipt = await readDesktopExtension(await contained(localContext.root, extension.path));
        for (const capability of receipt.capabilities) bundledCapabilities.add(capability);
      } catch { /* Surface extension validation errors during installation if selected. */ }
    }
  }
  await installDesktopNotes(template.notes.map((note,index) => ({note,index})), signal, async ({note,index}) => {
    if (note.source?.repository) {
      try {
        const resolved = await resolveMember(note);
        rows[index]!.version = resolved.version;
        if (resolved.incompatible) rows[index]!.warning = '版本不兼容，导入后保留源码与数据';
      } catch (error) { signal.throwIfAborted(); rows[index]!.error = importErrorMessage(error); }
      return;
    }
    if (!localContext || localContext.official || !note.source) return;
    try {
      const source = await contained(localContext.root, note.source.path);
      const definition = await readNotePublication(source);
      if (rows[index]!.name === '便笺' && definition.name && definition.name !== '便笺') {
        rows[index]!.name = definition.name;
      }
      if (definition.version) rows[index]!.version = definition.version;
      if (definition.files.some(file => file.startsWith('worka-prebuilt/'))) {
        let incompatible = false;
        try { await readPublishedArtifact(source); }
        catch (error) {
          if (isCompatibilityError(error)) incompatible = true;
          else { rows[index]!.error = importErrorMessage(error); return; }
        }
        if (incompatible) {
          rows[index]!.warning = '版本不兼容，导入后保留源码与数据';
          return;
        }
      }
      const required = declaredHostRequirements(await noteSourceCapabilities(source), definition.prerequisites?.map(item => item.name));
      if (required?.capabilities.length && !Object.keys(definition.providers ?? {}).length) {
        const missing = required.capabilities.filter(name => !bundledCapabilities.has(name) && !localContext.hostExtensions?.has(name));
        if (missing.length) rows[index]!.warning = `缺少后台能力：${missing.join('、')}`;
      }
    } catch {
      signal.throwIfAborted();
    }
  });
  return rows;
}
export function previewDesktopMembers(
  template: DesktopTemplate,
  download: RepositoryCheckout,
  directory: string,
  signal: AbortSignal,
  localContext?: { root: string; official: boolean; hostExtensions?: Pick<import('./extensions').Extensions, 'has'> },
) {
  return memberPreviews(template, memberResolver(download,directory,signal), signal, localContext);
}

export class DesktopTemplates {
  readonly sources: DesktopSourceProjects;
  readonly memberReleases: DesktopMemberReleases;
  publicationMembers(id: string, signal?: AbortSignal) { return this.memberReleases.members(id,signal); }
  private pending = new Map<string, { promise: Promise<DesktopImportResult>; authorizations: RepositoryAuthorization[]; controller: AbortController; address: string; path?: string; review?: string; interactive: boolean; chooseNotes: boolean; result: DesktopImportResult | undefined; stage: string; completed: number; total: number; activeNotes: {key: string; name: string; id?: string}[] }>();
  private decisions = new Map<string, {failure: DesktopImportFailure; resolve: (decision: 'retry' | 'skip') => void}[]>();
  private selections = new Map<string, {selection: DesktopImportSelection; resolve: (keys: string[]) => void}>();
  private closing = false;
  private readonly archives = new DesktopArchiveInputs();
  private readonly exportArchives = new DesktopExportArchives();
  readExportArchive(downloadId: string) {
    if (this.closing) throw new Error('工作台正在关闭');
    return this.exportArchives.read(downloadId);
  }
  private async finalizeExportArchive(result: DesktopExportResult, stageDownload: boolean): Promise<DesktopExportResult> {
    if (!stageDownload || !this.app.dataRoot || !result[ARCHIVE_BYTES]) return result;
    const staged = await this.exportArchives.stage(result[ARCHIVE_BYTES], result.name, resolve(this.app.dataRoot, 'exports/.staged'));
    return Object.defineProperty({ ...result, downloadId: staged.downloadId }, ARCHIVE_BYTES, { value: result[ARCHIVE_BYTES], enumerable: false });
  }
  withArchive<T>(bytes: Uint8Array, requestId: string, operation: (address: string) => Promise<T>) {
    if (this.closing) throw new Error('工作台正在关闭');
    return this.archives.with(bytes, requestId, operation);
  }
  async stageArchive(bytes: Uint8Array, requestId: string, signal?: AbortSignal) {
    if (this.closing) throw new Error('工作台正在关闭');
    const staged = await this.archives.stage(bytes, requestId, resolve(this.app.dataRoot, 'imports/.staged'), signal);
    const running = this.pending.get(requestId);
    if (running && running.address !== staged.address) {
      await this.archives.discard(requestId);
      throw new HttpError(409, '导入请求 ID 已用于其他来源');
    }
    const previous = (await this.app.desktops.list()).find(d => d.importRequestId === requestId);
    if (previous && previous.importAddress !== staged.address) {
      await this.archives.discard(requestId);
      throw new HttpError(409, '导入请求 ID 已用于其他来源');
    }
    return staged;
  }
  progress(requestId: string): DesktopImportProgress | null {
    const job = this.pending.get(requestId);
    if (!job) return null;
    const active = job.activeNotes[0];
    const build = active?.id ? this.app.engine?.buildProgress?.(active.id) : undefined;
    const failure = this.decisions.get(requestId)?.[0]?.failure;
    const selection = this.selections.get(requestId)?.selection;
    const result = job.result;
    const stage = result ? result.warnings?.length ? `桌面已导入，${result.warnings.length} 项需要处理` : '完成'
      : job.controller.signal.aborted ? '正在取消并清理' : build?.stage ?? job.stage;
    return { authorizations: job.authorizations, stage, completed: job.completed, total: job.total, ...(active ? { noteName: active.name } : {}), ...(failure ? {failure} : {}), ...(selection ? {selection} : {}) };
  }
  selectImport(requestId: string, selectionId: string, noteKeys: string[]) {
    const current = this.selections.get(requestId);
    if (!current || current.selection.id !== selectionId) throw new Error('这次便笺选择已结束，请刷新进度');
    const allowed = new Set(current.selection.notes.map(note => note.key));
    if (!noteKeys.length || new Set(noteKeys).size !== noteKeys.length || noteKeys.some(key => !allowed.has(key)))
      throw new Error('请选择桌面中至少一个便笺');
    current.resolve(noteKeys);
    return {accepted: true};
  }
  private async selectNotes(requestId: string, template: DesktopTemplate, previews: DesktopImportSelection['notes'], signal: AbortSignal): Promise<DesktopTemplate> {
    signal.throwIfAborted();
    const keys = await new Promise<string[]>((resolve, reject) => {
      const selection: DesktopImportSelection = {id: randomUUID(), name: template.name,
        notes:previews,
        relations: (template.relations ?? []).map(({key,name,nodeKeys}) => ({key,name,nodeKeys}))};
      const finish = () => {
        signal.removeEventListener('abort', cancel);
        this.selections.delete(requestId);
        this.app.core.dependencies.source(`import:${requestId}`);
      };
      const cancel = () => {finish(); reject(signal.reason);};
      this.selections.set(requestId, {selection, resolve: keys => {finish(); resolve(keys);}});
      signal.addEventListener('abort', cancel, {once:true});
      this.app.core.dependencies.source(`import:${requestId}`);
    });
    const selected = new Set(keys);
    // Selecting the whole desktop must also preserve its empty groups.
    if (selected.size === template.notes.length) return template;
    const notes = template.notes.filter(note => selected.has(note.key));
    const groups = new Set(notes.map(note => note.layout.groupId));
    return {...template, notes, groups: template.groups?.filter(group => groups.has(group.key)),
      relations: template.relations?.filter(relation => relation.defaultFollowUp || relation.nodeKeys.every(key => selected.has(key)))
        .map(relation => relation.defaultFollowUp ? selectedDefaultRelation(relation, selected) : relation)};
  }
  resolveImport(requestId: string, failureId: string, decision: 'retry' | 'skip') {
    const current = this.decisions.get(requestId)?.[0];
    if (!current || current.failure.id !== failureId) throw new Error('这个导入问题已处理，请刷新进度');
    current.resolve(decision);
    return {accepted: true};
  }
  private decide(requestId: string, item: Omit<DesktopImportFailure, 'id' | 'message'>, error: unknown, signal: AbortSignal) {
    signal.throwIfAborted();
    if (!this.pending.get(requestId)?.interactive) throw error;
    return new Promise<'retry' | 'skip'>((resolve, reject) => {
      const failure = {...item, id: randomUUID(), message: importErrorMessage(error)};
      const finish = () => {
        signal.removeEventListener('abort', cancel);
        const remaining = (this.decisions.get(requestId) ?? []).filter(entry => entry.failure.id !== failure.id);
        if (remaining.length) this.decisions.set(requestId, remaining); else this.decisions.delete(requestId);
        this.app.core.dependencies.source(`import:${requestId}`);
      };
      const cancel = () => { finish(); reject(signal.reason); };
      this.decisions.set(requestId, [...this.decisions.get(requestId) ?? [], {failure, resolve: decision => {finish(); resolve(decision);}}]);
      signal.addEventListener('abort', cancel, {once: true});
      this.app.core.dependencies.source(`import:${requestId}`);
    });
  }
  async cancel(requestId: string) {
    await this.archives.discard(requestId);
    const job = this.pending.get(requestId);
    if (!job || job.result) return { accepted: true, cancelled: false };
    job.controller.abort(new Error('桌面导入已取消'));
    this.app.core.dependencies.source(`import:${requestId}`);
    await job.promise.catch(() => {});
    return { accepted: true, cancelled: !job.result };
  }
  async close() {
    this.closing = true;
    // Keep each original promise: cancellation can finish immediately once its
    // desktop is committed, while background admission or temporary cleanup runs.
    await Promise.all([...this.pending].map(async ([id, job]) => {
      await this.cancel(id);
      await job.promise.catch(() => {});
    }));
    await this.archives.close();
    await this.exportArchives.close();
  }
  private readonly app: DesktopTemplateCapabilities;
  constructor(host: DesktopTemplateCapabilities) {
    this.app = ownCapabilities(host, ['checkout', 'withNoteMaintenance', 'core', 'createNote', 'dataRoot', 'desktopSourcesRoot', 'desktopExtensions', 'extensions', 'providerDependencies', 'desktops', 'engine', 'notePorts', 'noteFiles', 'requireEngine', 'skillConnections', 'skillLifecycle', 'skillRecipes', 'skillSources', 'offerCompatibilityUpgrade']);
    this.memberReleases = new DesktopMemberReleases(this.app, this.app.checkout ?? checkout);
    this.sources = new DesktopSourceProjects(this.app.core, validateTemplate, (id, directory, aliases) => this.app.skillSources.bind(id, directory, aliases), this.app.desktopSourcesRoot);
  }
  async cleanup(id: string) {
    const notes = await this.app.core.listNotes({
      desktopId: id,
      includeArchived: true,
    });
    const ids = new Set(notes.map((n) => n.key));
    const relations = await this.app.skillConnections.list(id);
    for (const relation of relations) {
      // Imports may activate a connection before the desktop is published. Retire
      // its owner projection before the generic desktop cleanup deletes the row.
      await this.app.skillConnections.archive(relation.id, relation.revision);
      await this.app.skillSources.remove(relation.id);
    }
    for (const table of ["connections", "schedules", "canvas_groups"]) {
      for (const row of await this.app.core.listRecords<Record<string, any>>(
        table,
      ))
        if (
          row.value.desktopId === id ||
          ids.has(row.value.ownerNoteId) ||
          ids.has(row.value.target?.noteId)
        )
          await this.app.core.deleteRecord(table, row.key);
    }
    for (const n of notes) await this.cleanupNote(n.key);
    await this.app.desktopExtensions?.release(id);
    await this.sources.forget(id);
    await rm(resolve(this.app.dataRoot, 'desktop-sources', id), { recursive: true, force: true });
    await this.app.core.deleteRecord("records", `${id}:publication`);
    await this.app.core.deleteRecord("desktops", id);
  }
  private async cleanupNote(noteId: string) {
    const n = await this.app.core.getNote(noteId);
    if (!n) { await this.app.providerDependencies?.release(noteId); return; }
    await this.app.engine?.stop(n.key, { preserveView: false });
    // Recovery finds unfinished cleanup through the note row. Delete it last.
    for await (const row of this.app.core.scanRecords('note_db', { prefix: `${noteId}/`, filters: [{ field: 'owner', value: noteId }], indexedOnly: true }))
      await this.app.core.deleteRecord('note_db', row.key);
    for await (const row of this.app.core.scanRecords('records', { prefix: 'note-mutation/', filters: [{ field: 'noteId', value: noteId }] }))
      await this.app.core.deleteRecord('records', row.key);
    // Discard receipts for unpublished owners. DSH owns the shared blobs.
    for await (const row of this.app.core.scanRecords('records', { prefix: 'note-file:', filters: [{ field: 'owner', value: noteId }], indexedOnly: true }))
      await this.app.core.deleteRecord('records', row.key);
    await this.app.core.deleteRecord("notifications", `code:${n.key}`);
    await this.app.providerDependencies?.release(n.key);
    for (const [table, key] of [
      ["states", n.value.stateRef],
      ["states", `${n.key}:config`],
      ["canvas_layouts", n.key],
    ])
      await this.app.core.deleteRecord(table, key);
    await rm(resolve(this.app.dataRoot, "notes", n.key), {
      recursive: true,
      force: true,
    });
    await removeUnpinnedNoteBuilds(this.app.dataRoot, n.key);
    await this.app.core.deleteRecord('notes', n.key);
  }
  private async importItem(requestId: string, item: Omit<DesktopImportFailure, 'id' | 'message'>, signal: AbortSignal,
    run: () => Promise<void>, rollback: () => Promise<void>, skipOnFailure = false): Promise<string | null> {
    for (;;) {
      signal.throwIfAborted();
      try { await run(); return null; }
      catch (error) {
        signal.throwIfAborted();
        try { await rollback(); }
        catch (cleanupError) {
          throw new AggregateError([error, cleanupError], error instanceof Error ? error.message : typeof error === 'string' ? error : undefined, {cause: error});
        }
        if (skipOnFailure) return importErrorMessage(error);
        const decision = await this.decide(requestId, item, error, signal);
        if (decision === 'skip') return importErrorMessage(error);
      }
    }
  }
  async recover() {
    // Staged uploads and downloads are owned by the previous process's in-memory registries.
    for (const staging of ['imports/.staged', 'exports/.staged']) {
      await rm(resolve(this.app.dataRoot, staging), { recursive: true, force: true });
    }
    for (const row of await this.app.core.listRecords<{ installing?: boolean }>(
      "desktops",
    ))
      if (row.value.installing) await this.cleanup(row.key);
  }
  install(address: string, requestId: string, official = false, signal?: AbortSignal, interactive = false, chooseNotes = false,
    caller?: import('./application/contracts').Caller, review?: string, path?: string) {
    signal?.throwIfAborted();
    if (this.closing) throw new Error('工作台正在关闭');
    if (!/^[\w-]{1,100}$/.test(requestId)) throw new Error("无效导入请求 ID");
    if (address.startsWith('zip:sha256:') && (official || caller?.kind !== 'user' || caller.dryRun || caller.replay || path !== undefined || review !== undefined))
      throw new HttpError(403, 'ZIP 导入需要用户操作');
    const running = this.pending.get(requestId);
    if (running) {
      if (running.address !== (official ? 'official' : address) || running.path !== path || running.review !== review) throw new Error('导入请求 ID 已用于其他来源');
      return this.follow(requestId, running.promise, signal);
    }
    const job = observableRecord(this.app.core.dependencies, `import:${requestId}`, { authorizations: [] as RepositoryAuthorization[], controller: new AbortController(), address: official ? 'official' : address, path, review, interactive, chooseNotes, result: undefined as DesktopImportResult | undefined, stage: '读取桌面模板', completed: 0, total: 0, activeNotes: [] as {key: string; name: string; id?: string}[], promise: undefined as unknown as Promise<DesktopImportResult> });
    this.pending.set(requestId, job);
    this.app.core.dependencies.source(`import:${requestId}`);
    job.promise = this.installOnce(address, requestId, official, caller).finally(() => { this.pending.delete(requestId); this.app.core.dependencies.source(`import:${requestId}`); });
    return this.follow(requestId, job.promise, signal);
  }
  private async follow(requestId: string, promise: Promise<DesktopImportResult>, signal?: AbortSignal) {
    const cancel = () => { void this.cancel(requestId); };
    signal?.addEventListener("abort", cancel, { once: true });
    try { return await promise; } finally { signal?.removeEventListener("abort", cancel); }
  }
  private async installOnce(address: string, requestId: string, official: boolean, caller?: import('./application/contracts').Caller) {
    const job = this.pending.get(requestId)!;
    const signal = job.controller.signal;
    signal.throwIfAborted();
    const previous = (await this.app.desktops.list()).find(
      (d) => d.importRequestId === requestId,
    );
    signal.throwIfAborted();
    if (previous) {
      if (previous.importAddress !== (official ? "official" : address) || previous.importPath !== job.path || previous.importReview !== job.review)
        throw new Error("导入请求 ID 已用于其他来源");
      await this.archives.discard(requestId);
      const result = await this.importResult(previous);
      job.result = result;
      return result;
    }
    const download: RepositoryCheckout = async (url, destination, ref, abort, _notice, path) => {
      let origin: string | undefined;
      return (this.app.checkout ?? checkout)(url, destination, ref, abort, job.interactive ? notice => {
        if (notice) origin = notice.origin;
        job.authorizations = [...job.authorizations.filter(item => item.origin !== origin), ...(notice ? [notice] : [])];
        this.app.core.dependencies.source(`import:${requestId}`);
      } : undefined, path);
    };
    const temp = resolve(this.app.dataRoot, "imports", requestId);
    await rm(temp, { recursive: true, force: true });
    await mkdir(temp, { recursive: true });
    let desktopId: string | undefined;
    let sourceRoot: string | undefined;
    let imported: DesktopImportResult | undefined;
    let releaseEmbedded: (() => void) | undefined;
    const failures: unknown[] = [];
    const members = memberResolver(this.app.checkout ?? checkout, temp, signal);
    try {
      const downloaded = official
        ? {
            root: resolve(import.meta.dirname, "../templates"),
            source: undefined,
          }
        : address.startsWith('zip:sha256:')
          ? {
              root: await this.archives.takeStaged(requestId, address, resolve(temp, 'desktop'))
                ?? await extractDesktopArchive(this.archives.read(requestId, address), resolve(temp, 'desktop'), signal),
              source: undefined,
            }
          : await download(address, resolve(temp, "desktop"), undefined, signal, undefined, job.path);
      if (job.review && (!downloaded.source || desktopReviewKey(downloaded.source) !== job.review))
        throw new Error('桌面发布版本已变化，请重新预览后再导入');
      let template = validateTemplate(
        JSON.parse(
          await readFile(
            resolve(
              downloaded.root,
              official ? "official-desktop/desktop.json" : "desktop.json",
            ),
            "utf8",
          ),
        ),
      );
      const declaredTemplate = template;
      signal.throwIfAborted();
      if (template.extensions?.length && caller?.kind !== 'user' && caller?.kind !== 'agent')
        throw Error('安装桌面后台需要用户或当前对话，便笺和计划不能装载宿主代码');
      if (template.extensions?.length && (caller?.dryRun || caller?.replay))
        throw Error('只读、演练或回放调用不能安装桌面后台');
      if (job.chooseNotes && template.notes.length) {
        job.stage = '选择要导入的便笺';
        const selected = await this.selectNotes(
          requestId,
          template,
          await memberPreviews(template, members, signal, { root: downloaded.root, official, hostExtensions: this.app.extensions }),
          signal,
        );
        // Only complete, verified local publications can prove a backend belongs
        // exclusively to omitted notes. Unreferenced capabilities remain desktop-wide.
        if (template.extensions?.some(extension => !extension.providerDependency) && selected.notes.length < template.notes.length && !selected.relations?.length) {
          const requirements = await Promise.all(template.notes.map(async note => {
            if (!note.source) return {key: note.key, capabilities: []};
            if (note.source.repository) return undefined;
            try {
              const source = official ? resolve(import.meta.dirname, '../dist/official', note.key, 'source')
                : await contained(downloaded.root, note.source.path);
              const artifact = await readPublishedArtifact(source);
              return artifact.schemaVersion >= 3 && artifact.hostRequirements
                ? {key: note.key, capabilities: artifact.hostRequirements.capabilities} : undefined;
            } catch { return undefined; } // Preserve existing validation/import behavior when dependency evidence is incomplete.
          }));
          signal.throwIfAborted();
          if (requirements.every(item => item !== undefined)) {
            const selectedKeys = new Set(selected.notes.map(note => note.key));
            const all = new Set(requirements.flatMap(item => item.capabilities));
            const needed = new Set(requirements.filter(item => selectedKeys.has(item.key)).flatMap(item => item.capabilities));
            const keep = await Promise.all(template.extensions.map(async extension => {
              // Explicit note dependencies are only candidates here; activation
              // already acquires them for the selected note with its own claim.
              if (extension.providerDependency) return true;
              const receipt = await readDesktopExtension(await contained(downloaded.root, extension.path));
              return receipt.capabilities.some(name => needed.has(name) || !all.has(name));
            }));
            selected.extensions = template.extensions.filter((_, index) => keep[index]);
          }
        }
        template = selected;
      }
      job.total = template.notes.length;
      const skipped: NonNullable<DesktopImportResult['skipped']> = [];
      const skippedRelations = new Set<string>();
      job.stage = '检查关联源码';
      for (const relation of template.relations ?? []) {
        signal.throwIfAborted();
        if (!relation.source) continue;
        const relationSource = relation.source;
        const stage = resolve(temp, 'validated-relations', relation.key);
        const reason = await this.importItem(requestId, {kind:'relation', name:relation.name, affectedRelations:[]}, signal, async () => {
          await copySource(await contained(downloaded.root, relationSource.path), stage);
        }, () => rm(stage, {recursive:true,force:true}));
        if (reason !== null) { skippedRelations.add(relation.key); skipped.push({kind:'relation',name:relation.name,reason}); }
      }
      const desktop = await this.app.desktops.create(template.name, true);
      desktopId = desktop.id;
      sourceRoot = await this.sources.allocate(desktopId);
      // Preserve normal authored paths. Shared/root paths need independent editable folders.
      const paths = template.notes.map(note => localMemberPath(note));
      const overlap = (a: string, b: string) => a === b || a.startsWith(b + '/') || b.startsWith(a + '/');
      const { extensionContent: _seededExtensionContent, ...baseTemplate } = structuredClone(template);
      const authorTemplate: DesktopTemplate = { ...baseTemplate, sourceFiles: desktopAuthorFiles(template.sourceFiles ?? []), notes: template.notes.map((note, index) => {
        const { initialDocuments: _seededDocs, initialFiles: _seededFiles, ...baseNote } = structuredClone(note);
        if (!baseNote.source || baseNote.source.repository) return baseNote;
        const path = baseNote.source.path;
        const safe = !baseNote.source.repository && !!path && path !== '.' && !/[\\:\x00-\x1f]/.test(path)
          && !path.split('/').some(part => !part || part === '.' || part === '..')
          && !overlap(path, 'note-files')
          && !overlap(path, PORTABLE_DATA_DIR)
          && !paths.some((other, otherIndex) => otherIndex !== index && other !== undefined && overlap(path, other))
          && !(template.relations ?? []).some(relation => relation.source && overlap(path, relation.source.path))
          && !(template.extensions ?? []).some(extension => overlap(path, extension.path));
        return { ...baseNote, source: { path: safe ? path : `notes/${baseNote.key}` } };
      }) };
      authorTemplate.relations = authorTemplate.relations?.map(({ source: _source, recipe: _recipe, ...relation }) => relation);
      if (template.sourceFiles !== undefined && authorTemplate.notes.some((note, index) => note.source?.path !== template.notes[index]?.source?.path))
        throw Error('作者项目的源码目录重叠，请先在项目内显式拆分相对路径');
      const objectPaths = ['note-files', PORTABLE_DATA_DIR, ...authorTemplate.notes.map(localMemberPath), ...(template.extensions ?? []).map(extension => extension.path)];
      if (objectPaths.some((path, index) => objectPaths.some((other, otherIndex) => index !== otherIndex && overlap(path, other))))
        throw Error('桌面源码目录互相重叠，请先选择独立的便笺、连线和后台目录');
      const portableSnapshot = await readPortableArchiveSnapshot(official ? undefined : downloaded.root, template);
      this.sources.beginImport(desktopId, sourceRoot, authorTemplate);
      if (template.extensions?.length) {
        if (!this.app.desktopExtensions) throw Error('当前宿主不支持桌面后台安装');
        job.stage = '校验并安装桌面后台';
        releaseEmbedded = await this.app.desktopExtensions.install(downloaded.root, template.extensions, desktopId, signal);
      }
      const relationIds = new Map<string, string>();
      const importedRelationAliases: Record<string, Record<string, string>> = {};
      const noteIds = new Map<string, string>(),
        groupIds = new Map<string, string>();
      const incompatibleNotes: IncompatibleNoteItem[] = [];
      const incompatibleNoteKeys = new Set<string>();
      const deferredNotes: { id: string; name: string; message: string }[] = [];
      for (const group of template.groups ?? []) {
        const row = await this.app.core.createGroup({
          desktopId,
          name: group.name,
          bounds: group.bounds,
        });
        groupIds.set(group.key, row.key);
      }
      await installDesktopNotes(template.notes, signal, async (n, signal) => {
        signal.throwIfAborted();
        job.stage = "准备便笺源码";
        job.activeNotes = [...job.activeNotes, {key: n.key, name: n.name}];
        try {
          const reason = await this.importItem(requestId, {kind:'note', name:n.name,
            affectedRelations:(template.relations ?? []).filter(r => !skippedRelations.has(r.key) && r.nodeKeys.includes(n.key)).map(r => r.name)}, signal, async () => {
          const note = await this.app.createNote(
            {
              desktopId,
              desktopSourceKey: n.key,
              name: n.name,
              ...(n.initialState === undefined ? {} : {state: await resolveDesktopInitialState(n.initialState, this.app.notePorts.initialState)}),
              followingPaused: !official,
            },
            { kind: "user" },
          );
          job.activeNotes = job.activeNotes.map(active => active.key === n.key ? {...active, id: note.id} : active);
          noteIds.set(n.key, note.id);
          const { initialDocuments: _inlineDocs, initialFiles: _inlineFiles, ...publicationNote } = n;
          await this.app.core.updateNote(note.id, {
            templateInitialState: n.initialState ?? null,
            publicationTemplate: publicationNote as unknown as JsonValue,
          });
          await this.app.core.setLayout(note.id, {
            ...n.layout,
            ...(n.layout.groupId
              ? { groupId: groupIds.get(n.layout.groupId) }
              : {}),
          });
          if (n.source) {
            const external = n.source.repository ? await members(n) : undefined;
            const source = official ? resolve(import.meta.dirname, '../dist/official', n.key, 'source')
              : external?.root ?? await contained(downloaded.root, n.source.path);
            const authorDirectory = (await this.app.core.getNote(note.id))!.value.codePath!;
            const sourceDefinition = await readNotePublication(source);
            // createNote owns this new directory and writes an authoring README.
            // A frozen publication may omit it; that scaffold is not release source.
            if (!sourceDefinition.files.includes('README.md')) await rm(resolve(authorDirectory, 'README.md'), {force:true});
            await copyPublication(source, authorDirectory, sourceDefinition, { allowIncompatibleAbi: !official });
            if (!official) await writeFile(resolve(authorDirectory, 'worka-note.json'), await readFile(resolve(source, 'worka-note.json')));
            let displayName = n.name;
            {
              const definition = await readNotePublication(source);
              const resolvedName = n.name === '便笺' && definition.name && definition.name !== '便笺' ? definition.name : n.name;
              displayName = resolvedName;
              await initializeNoteConfig(this.app.core, note.id, n.initialConfig === undefined ? undefined : await resolveDesktopInitialState(n.initialConfig, this.app.notePorts.initialState) as Record<string, JsonValue>);
              await this.app.core.updateNote(note.id, {
                ...(resolvedName !== n.name ? { name: resolvedName } : {}),
                publicationDefinition: definition as unknown as JsonValue,
              });
            }
            const origin = external?.source ?? downloaded.source;
            if (!official && origin) await recordPublicationSource(authorDirectory, {
              repository: origin.repository, commit: origin.commit, ref: origin.ref ?? 'main', pinned: origin.pinned ?? false,
              ...('trackTags' in origin && origin.trackTags ? {trackTags: true} : {}),
              template: external ? (origin.path ?? n.source.path) : posix.join(origin.path ?? '.', n.source.path),
            });
            if (origin)
              await this.app.core.updateNote(note.id, {
                templateSource: {
                  ...origin,
                  path: external ? (origin.path ?? n.source.path) : posix.join(origin.path ?? ".", n.source.path),
                },
              });
            signal.throwIfAborted();
            job.stage = '校验并加载便笺';
            const engine = this.app.requireEngine();
            const activate = () => official
              ? engine.activateOfficial(note.id, n.key, signal)
              : engine.activatePublished(note.id, signal, { allowMissingCapabilities: true });
            try {
              // Provider dependencies use this import's existing authorization notice and cancellation.
              const result = this.app.providerDependencies
                ? await this.app.providerDependencies.withCheckout(download, activate)
                : await activate();
              if ((result as { ok?: boolean }).ok === false)
                throw new Error(`便笺 ${displayName} 构建失败`);
              const missingCapabilities = (result as { missingCapabilities?: string[] }).missingCapabilities;
              if (missingCapabilities?.length) {
                deferredNotes.push({
                  id: note.id,
                  name: displayName,
                  message: `便笺「${displayName}」缺少后台能力 ${missingCapabilities.join('、')}，已保留便笺、数据与连线；安装对应插件后将自动启用。`,
                });
              }
            } catch (error) {
              signal.throwIfAborted();
              if (!official && isCompatibilityError(error)) {
                incompatibleNoteKeys.add(n.key);
                incompatibleNotes.push({
                  id: note.id,
                  name: displayName,
                  desktopId,
                  problem: importErrorMessage(error, '便笺协议版本不兼容'),
                });
              } else if (!official && error instanceof ProviderDependencyError) {
                incompatibleNoteKeys.add(n.key);
                deferredNotes.push({
                  id: note.id,
                  name: displayName,
                  message: `便笺「${displayName}」的后台依赖暂未就绪，已保留源码、数据与连线：${importErrorMessage(error, 'Provider 依赖未就绪')}`,
                });
              } else {
                throw error;
              }
            }
          }
          if (!n.source) await initializeNoteConfig(this.app.core, note.id, n.initialConfig === undefined ? undefined : await resolveDesktopInitialState(n.initialConfig, this.app.notePorts.initialState) as Record<string, JsonValue>);
          }, async () => {
            const failedId = noteIds.get(n.key);
            if (failedId) {
              const failed = await this.app.core.getNote(failedId);
              await this.cleanupNote(failedId);
              // Only this import's exclusively-created author folder is disposable.
              if (failed?.value.codePath) {
                const path = relative(sourceRoot!, failed.value.codePath);
                if (!path || path.startsWith('..') || isAbsolute(path) || await contained(sourceRoot!, path) !== failed.value.codePath)
                  throw Error('导入回退源码目录身份不匹配，保留文件');
                await rm(failed.value.codePath, { recursive: true, force: true });
              }
            }
            noteIds.delete(n.key);
          }, !!n.source?.repository);
          if (reason !== null) skipped.push({kind:'note',name:n.name,reason});
          job.completed++;
        } finally { job.activeNotes = job.activeNotes.filter(active => active.key !== n.key); }
      });
      signal.throwIfAborted();
      // Restore portable note-file binaries before resolving document/config/state references.
      let perNoteFileIdMaps = new Map<string, Map<string, string>>();
      let desktopFileIdMap = new Map<string, string>();
      const selectedFiles = new Map([...portableSnapshot.noteFiles].filter(([key]) => noteIds.has(key)));
      if (selectedFiles.size > 0) {
        if (!this.app.noteFiles) {
          const firstSelectedId = [...selectedFiles.keys()].map(k => noteIds.get(k)!)[0]!;
          deferredNotes.push({
            id: firstSelectedId,
            name: '便笺附件',
            message: '当前宿主未启用便笺附件存储，未导入随包二进制附件。',
          });
        } else {
          const restoredFiles = await restorePortableNoteFiles(downloaded.root, noteIds, selectedFiles, this.app.core, this.app.noteFiles, signal);
          perNoteFileIdMaps = restoredFiles.perNoteFileIdMaps;
          desktopFileIdMap = restoredFiles.desktopFileIdMap;
        }
      }
      const fileMapForNote = (noteId: string): ReadonlyMap<string, string> => {
        const local = perNoteFileIdMaps.get(noteId);
        if (!local?.size) return desktopFileIdMap;
        return new Map([...desktopFileIdMap, ...local]);
      };
      for (const [index, member] of authorTemplate.notes.entries()) {
        const importedNoteId = noteIds.get(member.key);
        if (!importedNoteId) continue;
        const fileMap = fileMapForNote(importedNoteId);
        // Future exports read these defaults from the author project or the note's publication metadata.
        // Keep sibling-note tokens portable, but point attachments at the receipts this import owns.
        if (fileMap.size) {
          const state = member.initialState === undefined ? undefined : rewriteNoteFileRefs(member.initialState, fileMap);
          const config = member.initialConfig && rewriteNoteFileRefs(member.initialConfig, fileMap);
          if (state?.changed || config?.changed) {
            if (state?.changed) member.initialState = state.value;
            if (config?.changed) member.initialConfig = config.value as Record<string, JsonValue>;
            const source = template.notes[index]!.source;
            await this.app.core.updateNote(importedNoteId, {
              templateInitialState: member.initialState ?? null,
              publicationTemplate: { ...member, ...(source ? { source } : {}) } as unknown as JsonValue,
            });
          }
        }
        const cfgSnap = await this.app.core.readRecord<Record<string, JsonValue>>('states', `${importedNoteId}:config`);
        if (cfgSnap?.value) {
          const rewrittenCfg = resolvePortablePayload(cfgSnap.value, noteIds, fileMap);
          if (rewrittenCfg.changed) {
            await this.app.core.writeRecord('states', `${importedNoteId}:config`, rewrittenCfg.value as Record<string, JsonValue>, { expectedRevision: cfgSnap.revision });
          }
        }
        if (member.initialState !== undefined && 'getNoteState' in this.app.core && 'writeNoteState' in this.app.core) {
          const stateSnap = await this.app.core.getNoteState<JsonValue>(importedNoteId);
          if (stateSnap?.value !== undefined) {
            const rewrittenState = resolvePortablePayload(stateSnap.value, noteIds, fileMap);
            if (rewrittenState.changed) {
              await this.app.core.writeNoteState(importedNoteId, rewrittenState.value, { expectedRevision: stateSnap.revision });
            }
          }
        }
      }
      for (const [noteKey, rawDocuments] of portableSnapshot.noteDocuments) {
        signal.throwIfAborted();
        const importedNoteId = noteIds.get(noteKey);
        if (!importedNoteId || incompatibleNoteKeys.has(noteKey)) continue;
        const activated = (await this.app.core.getNote(importedNoteId))?.value;
        const contract = activated ? activeExecutableContract(activated) : undefined;
        if (activated?.codeVersion && contract?.model?.collections && contract.update?.dataVersion) {
          const resolvedDocs = resolvePortablePayload(rawDocuments as unknown as JsonValue, noteIds, fileMapForNote(importedNoteId)).value as NonNullable<TemplateNote['initialDocuments']>;
          await new NoteDocuments(this.app.core).seedDocuments(
            importedNoteId,
            activated.codeVersion,
            contract.update.dataVersion,
            contract.model.collections,
            resolvedDocs,
            signal,
          );
          if (contract.update.hasAfterImport) {
            await this.app.engine?.afterImport?.(importedNoteId, signal);
          }
        }
      }
      if (portableSnapshot.extensionContent.size > 0) {
        const readArchiveFile = async (archivePath: string): Promise<Buffer | undefined> => {
          if (official) return undefined;
          const target = await contained(downloaded.root, archivePath).catch(() => undefined);
          if (!target) return undefined;
          return readFile(target).catch(() => undefined);
        };
        const bindings = await collectNoteExtensionBindings(
          this.app.core,
          template.notes,
          Object.fromEntries(noteIds),
          template.extensions,
          readArchiveFile,
        );
        const desktopNotesObj = Object.fromEntries(noteIds);
        for (const [capability, rawContent] of portableSnapshot.extensionContent) {
          signal.throwIfAborted();
          const declaredNoteKeys = bindings.templateKeysByCapability.get(capability);
          const boundNotes = bindings.liveNotesByCapability.get(capability) ?? {};
          if (declaredNoteKeys?.size && !Object.keys(boundNotes).length) continue;
          const resolvedContent = resolvePortablePayload(rawContent, noteIds).value;
          const importedContent = await this.app.extensions?.importContent?.(
            capability,
            { desktopId, notes: boundNotes, desktopNotes: desktopNotesObj, content: resolvedContent },
            signal,
          );
          if (!importedContent) {
            deferredNotes.push({
              id: Object.values(boundNotes)[0] ?? desktopId,
              name: capability,
              message: `扩展「${capability}」尚未安装或当前版本不支持内容导入，其随包数据未写入本地插件目录。`,
            });
          }
        }
      }
      job.stage = "保存桌面";
      for (const original of template.relations ?? []) {
        const item = original.defaultFollowUp ? selectedDefaultRelation(original, new Set(noteIds.keys())) : original;
        signal.throwIfAborted();
        if (skippedRelations.has(item.key)) continue;
        const missing = item.nodeKeys.filter(key => !noteIds.has(key));
        if (missing.length) {
          skippedRelations.add(item.key);
          skipped.push({kind:'relation', name:item.name, reason:`已跳过成员便笺：${missing.map(key => template.notes.find(n => n.key === key)!.name).join('、')}`});
          continue;
        }
        const hasIncompatibleNode = item.nodeKeys.some(key => incompatibleNoteKeys.has(key));
        let createdRelationId: string | undefined;
        let createdRelationRevision: string | undefined;
        const reason = await this.importItem(requestId, {kind:'relation',name:item.name,affectedRelations:[]}, signal, async () => {
        let relation = await this.app.skillLifecycle.create({ name: item.name, goal: item.goal,
          ...(item.defaultFollowUp ? {id: defaultFollowUpId(desktop.id)} : {}),
          nodeIds: item.nodeKeys.map(key => noteIds.get(key)!), constraints: item.constraints }, { allowUnactivated: hasIncompatibleNode,
            ...(item.defaultFollowUp ? {defaultFollowUp: true, desktopId: desktop.id, enabled: false,
              excludedSourceIds: item.excludedSourceKeys?.map(key => noteIds.get(key)!)} : {}) });
        createdRelationId = relation.id; createdRelationRevision = relation.revision;
        relationIds.set(item.key, relation.id);
        if (item.subscriptions || item.links) relation = await this.app.skillLifecycle.update(relation.id, relation.revision, {
          ...(item.subscriptions ? { subscriptions: item.subscriptions.map(({nodeKey, ...events}) => ({noteId: noteIds.get(nodeKey)!, ...events})) } : {}),
          ...(item.links ? { links: item.links.map(link => ({ ...link,
            source: { noteId: noteIds.get(link.source.nodeKey)!, recordId: link.source.recordId },
            target: { noteId: noteIds.get(link.target.nodeKey)!, recordId: link.target.recordId },
          })) } : {}),
        }, { allowUnactivated: hasIncompatibleNode });
        createdRelationRevision = relation.revision;
        const authoredRelation = authorTemplate.relations!.find(relation => relation.key === item.key)!;
        if (item.defaultFollowUp) {
          const { source: _source, recipe: _recipe, ...rest } = item;
          Object.assign(authoredRelation, rest);
        }
        const aliases = Object.fromEntries(Object.entries(item.source?.noteBindings ?? {}).map(([alias, key]) => [alias, noteIds.get(key)!]));
        if (Object.keys(aliases).length) importedRelationAliases[item.key] = aliases;
        this.app.skillSources.bind(relation.id, undefined, aliases);
        delete authoredRelation.source;
        delete authoredRelation.recipe;
        const workspace = await this.app.skillSources.ensureWorkspace(relation.id);
        let selection = Promise.resolve(relation);
        if (item.recipe) await this.app.skillRecipes.seed(item.recipe, relation, () => this.app.skillSources.createDraft(relation.id), subscriptions => {
          selection = selection.then(async current => {
            if (item.subscriptions !== undefined) {
              if (subscriptions.some(subscription => subscription.events.some(name => !current.subscriptions.some(item => item.noteId === subscription.noteId && item.events.includes(name)))))
                throw new Error('桌面模板的事件订阅不包含配方所需事件');
              return current;
            }
            const updated = await this.app.skillLifecycle.update(current.id, current.revision, {subscriptions}, { allowUnactivated: hasIncompatibleNode });
            createdRelationRevision = updated.revision;
            return updated;
          });
          return selection.then(updated => {relation = updated; return updated;});
        });
        else if (item.source) await copySource(await contained(downloaded.root, item.source.path), workspace);
        if (item.enabled && !hasIncompatibleNode) relation = await this.app.skillLifecycle.activate(relation.id, relation.revision);
        else if (hasIncompatibleNode) authoredRelation.enabled = false;
        createdRelationRevision = relation.revision;
        if (template.sourceFiles === undefined || item.recipe) {
          authoredRelation.subscriptions = relation.subscriptions.map(subscription => ({ nodeKey: [...noteIds].find(([, id]) => id === subscription.noteId)![0],
            events: subscription.events, ...(subscription.filters?.length ? { filters: subscription.filters } : {}), ...(subscription.boundEvents?.length ? { boundEvents: subscription.boundEvents } : {}) }));
        }
        }, async () => {
          if (!createdRelationId) return;
          const failedId = createdRelationId;
          await this.sources.unregisterRelation(failedId);
          try { await this.app.skillConnections.deleteUnpublished(failedId, createdRelationRevision); }
          catch (error) {
            try { await this.sources.registerRelation(failedId); }
            catch (restoreError) { throw new AggregateError([error, restoreError], '导入连线回退失败，保留恢复信息'); }
            throw error;
          }
          createdRelationId = undefined;
          createdRelationRevision = undefined;
          relationIds.delete(item.key);
          await this.app.skillSources.remove(failedId);
        });
        if (reason !== null) {skippedRelations.add(item.key);skipped.push({kind:'relation',name:item.name,reason});}
      }
      const installedMembers = (base: DesktopTemplate) => ({
        ...base,
        notes: base.notes.filter(note => noteIds.has(note.key)),
        relations: base.relations?.filter(relation => !skippedRelations.has(relation.key)),
      });
      const installedTemplate = installedMembers(authorTemplate);
      if (template.sourceFiles !== undefined) {
        const declaredRoots = embeddedMemberRoots(declaredTemplate);
        const retained = installedMembers(template);
        const roots = embeddedMemberRoots(retained);
        const retainedRoots = [...roots, ...(retained.extensions ?? []).map(extension => extension.path)];
        const under = (path: string, root: string) => path === root || path.startsWith(root + '/');
        const sourceFiles = installedTemplate.sourceFiles!.filter(path =>
          !declaredRoots.some(root => under(path, root)) || retainedRoots.some(root => under(path, root)));
        installedTemplate.sourceFiles = sourceFiles;
        const files = await this.sources.files(downloaded.root, {...retained, sourceFiles});
        for (const [path, bytes] of files) {
          if (path === 'desktop.json' || (roots.some(root => under(path, root)) && !sourceFiles.includes(path))) continue;
          const target = resolve(sourceRoot!, path);
          await mkdir(dirname(target), { recursive: true });
          await writeFile(target, bytes);
          await chmod(target, (await lstat(resolve(downloaded.root, path))).mode);
        }
      } else if (template.extensions?.length) {
        for (const extension of template.extensions) await copyDesktopExtension(await contained(downloaded.root, extension.path), resolve(sourceRoot!, extension.path));
      }
      // The source manifest retains import inputs. The bounded publication record only needs metadata.
      const { extensionContent: _publishedExtContent, ...publishedBase } = installedTemplate;
      const publishedTemplate = { ...publishedBase, notes: installedTemplate.notes.map(({ initialDocuments, initialFiles, ...note }) => note) };
      await this.app.core.writeRecord('records', `${desktopId}:publication`, {template:publishedTemplate,noteIds:Object.fromEntries(noteIds),groupIds:Object.fromEntries(groupIds),skipped});
      if (!official) {
        const handoffSource = resolve(downloaded.root, DESKTOP_HANDOFF_FILE);
        const hasHandoff = await lstat(handoffSource).then(info => info.isFile() && !info.isSymbolicLink(), () => false);
        if (hasHandoff) await writeFile(resolve(sourceRoot!, DESKTOP_HANDOFF_FILE), await readFile(handoffSource));
      }
      const unchanged = template.sourceFiles !== undefined && !skipped.length
        && JSON.stringify(declaredTemplate) === JSON.stringify(installedTemplate);
      await writeFile(resolve(sourceRoot!, 'desktop.json'), unchanged ? await readFile(resolve(downloaded.root, 'desktop.json')) : JSON.stringify(installedTemplate, null, 2) + '\n');
      await this.sources.bind({ desktopId, directory: sourceRoot!, noteIds: Object.fromEntries(noteIds), relationIds: Object.fromEntries(relationIds), relationAliases: importedRelationAliases });
      signal.throwIfAborted();
      const ready = {
        ...desktop,
        installing: false,
        importRequestId: requestId,
        importAddress: official ? "official" : address,
        ...(job.path ? {importPath:job.path} : {}),
        ...(template.camera ? { camera: template.camera } : {}),
        ...(job.review ? {importReview: job.review} : {}),
        ...(downloaded.source ? { source: downloaded.source } : {}),
      };
      const result: DesktopImportResult = {...ready, ...(skipped.length ? {skipped} : {})};
      if (portableSnapshot.extensionRecords.size) {
        // Extension records outlive individual desktops. Publish their remapped note IDs
        // and the ready desktop together so a rolled-back import cannot claim their keys.
        const writes = await preparePortableExtensionRecordWrites(portableSnapshot.extensionRecords,
          this.app.extensions?.listPortableRecordScopes?.() ?? [], noteIds, this.app.core, signal);
        const installing = await this.app.core.readRecord('desktops', desktopId);
        signal.throwIfAborted();
        await this.app.core.commitRecords([
          ...writes,
          { table: 'desktops', key: desktopId, expectedRevision: installing!.revision, value: ready },
        ]);
      } else {
        await this.app.core.writeRecord("desktops", desktopId, ready);
      }
      // The successful ready write is the commit boundary. Record this fact
      // before notifying progress or admitting backgrounds; cancellation and any
      // later failure cannot revoke this now-visible desktop.
      imported = result;
      job.result = result;
      for (const item of deferredNotes) {
        (result.warnings ??= []).push({ noteId: item.id, name: item.name, message: item.message });
      }
      if (incompatibleNotes.length) {
        for (const item of incompatibleNotes) {
          (result.warnings ??= []).push({
            noteId: item.id,
            name: item.name,
            message: `便笺「${item.name}」与当前 Worka 版本不兼容，已保留源码与数据，可由 AI 协助升级：${item.problem}`,
          });
        }
        if (this.app.offerCompatibilityUpgrade) {
          try {
            await this.app.offerCompatibilityUpgrade({
              desktopId,
              requestId: `desktop-compat:${requestId}`,
              trigger: 'import',
              notes: incompatibleNotes,
            });
          } catch (error) {
            (result.warnings ??= []).push({
              name: '兼容升级提醒',
              message: `桌面已导入，但未能启动 AI 兼容升级提醒：${importErrorMessage(error, '非 Error 兼容提醒异常')}`,
            });
          }
        }
      }
      // Activation happened while the desktop was gated as installing. Admit
      // official backgrounds only after all notes and connections are committed.
      // A failed background must not roll back the now-visible desktop.
      if (official) for (const [key, noteId] of noteIds) {
        try { await this.app.requireEngine().resume(noteId); }
        catch (error) {
          const name = template.notes.find(note => note.key === key)!.name;
          const detail = importErrorMessage(error, '非 Error 后台异常');
          (result.warnings ??= []).push({noteId, name, message: `便笺「${name}」后台启动失败：${detail}`});
        }
      }
      if (result.warnings?.length) this.app.core.dependencies.source(`import:${requestId}`);
      return result;
    } catch (error) {
      if (imported) {
        (imported.warnings ??= []).push({name: '桌面导入', message: `桌面已导入，但完成处理失败：${importErrorMessage(error, '非 Error 完成处理异常')}`});
        this.app.core.dependencies.source(`import:${requestId}`);
        return imported;
      }
      if (sourceRoot) {
        try { await rmdir(sourceRoot); sourceRoot = undefined; }
        catch (cleanup) {
          const code = (cleanup as NodeJS.ErrnoException).code;
          if (code === 'ENOENT') sourceRoot = undefined;
          else if (!['ENOTEMPTY', 'EEXIST'].includes(code ?? '')) failures.push(cleanup);
        }
        // Preserve the original cause/message and cancellation contract. Retained files
        // are recoverable diagnostics, not a replacement for the import failure.
        if (sourceRoot && error instanceof Error && Object.isExtensible(error))
          Object.defineProperty(error, 'sourceDirectory', { value: sourceRoot, enumerable: true, configurable: true });
      }
      failures.push(error);
      if (desktopId) {
        try { await this.cleanup(desktopId); }
        catch (cleanupError) { failures.push(cleanupError); }
      }
      if (failures.length > 1)
        throw new AggregateError(failures, error instanceof Error ? error.message : typeof error === 'string' ? error : undefined, {cause: error});
      throw error;
    } finally {
      releaseEmbedded?.();
      if (desktopId) this.sources.endImport(desktopId);
      try { await rm(temp, { recursive: true, force: true }); }
      catch (cleanupError) {
        if (imported) {
          const detail = importErrorMessage(cleanupError, '非 Error 清理异常', true);
          (imported.warnings ??= []).push({name: '桌面临时目录', message: `桌面已导入，但临时目录清理失败：${detail}`});
          this.app.core.dependencies.source(`import:${requestId}`);
        } else {
          if (!failures.length) throw cleanupError;
          const error = failures[0];
          throw new AggregateError([...failures, cleanupError], error instanceof Error ? error.message : typeof error === 'string' ? error : undefined, {cause: error});
        }
      }
    }
  }
  private async importResult(desktop: DesktopRecord): Promise<DesktopImportResult> {
    const publication = await this.app.core.readRecord<{skipped?: DesktopImportResult['skipped']}>('records', `${desktop.id}:publication`);
    const skipped = publication?.value.skipped;
    return {...desktop, ...(skipped?.length ? {skipped} : {})};
  }
  /** Project only portable geometry into the frozen snapshot, keeping the author's manifest intact. */
  private async canvasLayout(desktopId: string, template: DesktopTemplate, noteIds: Readonly<Record<string, string>>): Promise<DesktopTemplate> {
    const [canvas, desktop, receipt] = await Promise.all([
      this.app.core.getCanvas(desktopId, Object.values(noteIds)),
      this.app.desktops.get(desktopId),
      this.app.core.readRecord<{groupIds?: Record<string, string>}>('records', desktopId + ':publication'),
    ]);
    const keys = new Map(Object.entries(receipt?.value.groupIds ?? {}).map(([key, id]) => [id, key]));
    const layouts = new Map(canvas.layouts.map(row => [row.key, row.value]));
    const includedGroups = new Set(template.notes.map(note => layouts.get(noteIds[note.key]!)?.groupId));
    const groups = canvas.groups.filter(({key}) => includedGroups.has(key)).map(({key: id, value}) => {
      const key = keys.get(id) ?? 'group-' + createHash('sha256').update(id).digest('hex');
      keys.set(id, key);
      return {key, name: value.name, bounds: value.bounds};
    });
    const notes = template.notes.map(note => {
      const live = layouts.get(noteIds[note.key]!);
      const layout = {...publicationLayout(live ?? note.layout)};
      const group = live?.groupId ? keys.get(live.groupId) : undefined;
      if (group && groups.some(item => item.key === group)) layout.groupId = group;
      else delete layout.groupId;
      return {...note, layout};
    });
    return {...template, groups, camera: desktop.camera ?? template.camera, notes};
  }
  private collectExportCapabilities(
    notes: readonly DesktopTemplate['notes'][number][],
    readBytes: (path: string) => Buffer | undefined,
  ) {
    const byCapability = new Map<string, Set<string>>();
    for (const note of notes) {
      if (!note.source || note.source.repository) continue;
      const prefix = note.source.path === '.' ? '' : note.source.path + '/';
      const manifestBytes = readBytes(prefix + 'worka-note.json');
      if (!manifestBytes) continue;
      const definition = parseNotePublication(JSON.parse(manifestBytes.toString('utf8')));
      const receiptName = definition.files.find(path => publicationFileAliases(path, 'worka-source.json'));
      const receiptBytes = receiptName ? readBytes(prefix + receiptName) : undefined;
      const sourceCapabilities = receiptBytes ? sourceReceiptCapabilities(JSON.parse(receiptBytes.toString('utf8'))) : [];
      const required = declaredHostRequirements(sourceCapabilities, definition.prerequisites?.map(item => item.name));
      for (const capability of required?.capabilities ?? []) {
        let consumers = byCapability.get(capability);
        if (!consumers) byCapability.set(capability, consumers = new Set());
        consumers.add(note.name);
      }
    }
    return byCapability;
  }
  private externalExportCapabilities(
    byCapability: ReadonlyMap<string, ReadonlySet<string>>,
    covered: ReadonlySet<string>,
  ): DesktopExportExternalCapability[] {
    return [...byCapability.entries()]
      .filter(([capability]) => !covered.has(capability))
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([capability, notes]) => ({ capability, notes: [...notes] }));
  }
  private async attachExportNoteBindings(template: DesktopTemplate, noteIds: Readonly<Record<string, string>>, includeData = false): Promise<DesktopTemplate> {
    const idToKey = new Map<string, string>(Object.entries(noteIds).map(([key, id]) => [id, key]));
    if (!idToKey.size && !includeData) return template;
    const notes = await Promise.all(template.notes.map(async note => {
      const noteId = noteIds[note.key];
      if (!noteId) return note;
      const [row, cfgSnap] = await Promise.all([
        this.app.core.getNote(noteId),
        this.app.core.readRecord<Record<string, JsonValue>>('states', `${noteId}:config`),
      ]);
      const contract = row ? activeExecutableContract(row.value) : undefined;
      const nextConfig = extractPortableNoteConfig(cfgSnap?.value, note.initialConfig, contract, idToKey, includeData);
      return nextConfig === note.initialConfig ? note : { ...note, ...(nextConfig ? { initialConfig: nextConfig } : { initialConfig: undefined }) };
    }));
    return { ...template, notes };
  }
  /** Add current links and shared providers to a frozen export without editing the author project. */
  private projectExport(desktopId: string, exportOptions: { liveLayout: boolean; includeData?: boolean; includeHandoff?: boolean; projectDirectory?: string; signal?: AbortSignal }): DesktopExportAugment | undefined {
    const backends = this.app.desktopExtensions;
    return async ({template, files, noteIds, relationIds}) => {
      if (this.app.skillConnections?.declaredLinksForConnections && template.relations?.length) {
        const keys = new Map(Object.entries(noteIds).map(([key, id]) => [id, key]));
        const declarations = await this.app.skillConnections.declaredLinksForConnections(
          template.relations.flatMap(relation => relationIds[relation.key] ? [relationIds[relation.key]!] : []));
        template = { ...template, relations: template.relations.map(relation => {
          const id = relationIds[relation.key];
          if (!id) return relation;
          const links = declarations.get(id)!;
          if (!links.length && relation.links === undefined) return relation;
          return { ...relation, links: links.map(link => ({ ...link,
            source: { nodeKey: keys.get(link.source.noteId)!, recordId: link.source.recordId },
            target: { nodeKey: keys.get(link.target.noteId)!, recordId: link.target.recordId },
          })) };
        }) };
      }
      if (exportOptions.liveLayout) template = await this.canvasLayout(desktopId, template, noteIds);
      template = await this.attachExportNoteBindings(template, noteIds, exportOptions.includeData === true);
      const modes = new Map<string, number>();
      const writePortableFile = (archivePath: string, bytes: Buffer) => {
        files.set(archivePath, bytes);
        modes.set(archivePath, 0o644);
      };
      const byCapability = this.collectExportCapabilities(template.notes, path => files.get(path));
      const covered = new Set<string>();
      for (const extension of (template.extensions ?? []).filter(item => !item.providerDependency)) {
        const receiptBytes = files.get(`${extension.path}/${DESKTOP_EXTENSION}`);
        if (receiptBytes) {
          const receipt = JSON.parse(receiptBytes.toString('utf8')) as DesktopExtensionPublication;
          for (const capability of receipt.capabilities) covered.add(capability);
        }
      }
      const finalizeHandoff = async (nextTemplate: DesktopTemplate) => {
        const authored = files.get(DESKTOP_HANDOFF_FILE);
        if (authored || !exportOptions.includeHandoff) return authored?.toString('utf8');
        const generated = await buildDesktopHandoffMarkdown({
          desktopId,
          desktopName: nextTemplate.name,
          projectDirectory: exportOptions.projectDirectory,
          dataRoot: this.app.dataRoot,
          template: nextTemplate,
          noteIds,
          core: this.app.core,
          readArchiveBytes: p => files.get(p),
          includeData: exportOptions.includeData === true,
          hasExtensionContentExport: name => Boolean(this.app.extensions?.hasContentExport?.(name)),
        });
        files.set(DESKTOP_HANDOFF_FILE, Buffer.from(generated, 'utf8'));
        modes.set(DESKTOP_HANDOFF_FILE, 0o644);
        return generated;
      };
      if (!backends) {
        if (exportOptions.includeData) {
          await exportPortableDataFiles({
            desktopId,
            template,
            noteIds,
            core: this.app.core,
            noteFiles: this.app.noteFiles,
            extensions: this.app.extensions,
            readArchiveBytes: p => files.get(p),
            writeArchiveFile: writePortableFile,
            signal: exportOptions.signal,
          });
        }
        const handoff = await finalizeHandoff(template);
        const externalCapabilities = this.externalExportCapabilities(byCapability, covered);
        return {template, modes, ...(externalCapabilities.length ? {externalCapabilities} : {}), ...(handoff ? {handoff} : {})};
      }
      const temporary = resolve(this.app.dataRoot, 'exports', randomUUID());
      await mkdir(temporary, {recursive: true});
      try {
        const requirements = template.notes.flatMap(note => {
          if (!note.source || note.source.repository) return [];
          const path = (note.source.path === '.' ? '' : note.source.path + '/') + 'worka-note.json';
          const bytes = files.get(path);
          if (!bytes) throw Error(`导出便笺缺少发布声明：${note.name}`);
          return [parseNotePublication(JSON.parse(bytes.toString('utf8'))).providers ?? {}];
        });
        const exported = await backends.export(desktopId, temporary, template.notes.map(note => noteIds[note.key]!), requirements, [...byCapability.keys()]);
        for (const capability of exported.coveredCapabilities) covered.add(capability);
        const providers = exported.extensions.filter(extension => extension.providerDependency);
        const retired = (template.extensions ?? []).filter(extension => extension.providerDependency).map(extension => extension.path);
        const contains = (root: string, path: string) => path === root || path.startsWith(root + '/');
        for (const path of [...files.keys()]) if (retired.some(root => contains(root, path))) files.delete(path);
        const extensions = [...(template.extensions ?? []).filter(extension => !extension.providerDependency), ...providers];
        for (const extension of providers) {
          if ([...files.keys()].some(path => contains(extension.path, path) || contains(path, extension.path))) throw Error('Provider 导出目录与桌面作者文件重叠');
          for (const path of exported.files.filter(path => contains(extension.path, path))) {
            const file = resolve(temporary, path);
            files.set(path, await readFile(file)); modes.set(path, (await lstat(file)).mode);
          }
        }
        const next: DesktopTemplate = {...template, ...(extensions.length ? {extensions} : {extensions: undefined}),
          ...(template.sourceFiles ? {sourceFiles: template.sourceFiles.filter(path => !retired.some(root => contains(root, path)))} : {})};
        if (exportOptions.includeData) {
          await exportPortableDataFiles({
            desktopId,
            template: next,
            noteIds,
            core: this.app.core,
            noteFiles: this.app.noteFiles,
            extensions: this.app.extensions,
            readArchiveBytes: p => files.get(p),
            writeArchiveFile: writePortableFile,
            signal: exportOptions.signal,
          });
        }
        const handoff = await finalizeHandoff(next);
        const externalCapabilities = this.externalExportCapabilities(byCapability, covered);
        return {template: next, modes, ...(externalCapabilities.length ? {externalCapabilities} : {}), ...(handoff ? {handoff} : {})};
      } finally { await rm(temporary, {recursive: true, force: true}); }
    };
  }
  async export(id: string, draft?: unknown, writable = false, options?: { includeCanvasLayout?: boolean; includeData?: boolean; includeHandoff?: boolean; omitBase64?: boolean; stageDownload?: boolean; memberModes?:Record<string,MemberMode>; signal?:AbortSignal }) {
    await this.app.desktops.get(id);
    const authored = await this.sources.get(id);
    if (authored) {
      let definition: DesktopTemplate | undefined;
      try {
        definition = draft === undefined ? await this.sources.manifest(authored.directory) : validateTemplate(draft);
      } catch (error) {
        if (!(error instanceof HttpError && error.code === 'desktop-source-missing')) throw error;
        if (writable) await this.sources.forget(id);
      }
      if (definition) {
        if (definition.extensions?.length && !this.app.desktopExtensions) throw Error('当前宿主不能导出这个桌面的后台依赖');
        let allowUnmanaged = false;
        if (definition.extensions?.length) {
          const original = await this.app.core.readRecord<{ template: DesktopTemplate }>('records', `${id}:publication`);
          allowUnmanaged = !original?.value.template.extensions?.length
            && (await this.app.core.queryRecords('records', { prefix: `${id}:source-migration:`, filters: [{ field: 'importing', op: 'ne', value: true }], limit: 1 })).rows.length > 0;
        }
        try {
          await this.app.desktopExtensions?.verify(authored.directory, definition.extensions ?? [], id, { allowUnmanaged });
        } catch (error) {
          const code = (error as NodeJS.ErrnoException | null)?.code;
          if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error;
        }
        for (const note of definition.notes) {
          const row = await this.app.core.getNote(authored.noteIds[note.key]!);
          if (!row || row.value.archived || !row.value.codeVersion || row.value.canvasHidden) continue;
          const contract = activeExecutableContract(row.value);
          if (!contract) continue;
          try {
            const state = note.initialState === undefined ? {} : await resolveDesktopInitialState(note.initialState, this.app.notePorts.initialState);
            const config = note.initialConfig === undefined ? contract.model?.config?.defaults ?? {} : await resolveDesktopInitialState(note.initialConfig, this.app.notePorts.initialState);
            validateModelData(contract, state, config);
          } catch (cause) { throw new HttpError(409, `便笺「${note.name}」无法导出：${cause instanceof Error ? cause.message : String(cause)}`); }
        }
      }
    }
    const references = new Map<string, NonNullable<TemplateNote['source']>>();
    if (options?.memberModes) {
      const members = await this.memberReleases.members(id,options.signal,options.memberModes);
      for (const member of members) {
        const mode = options.memberModes[member.noteId];
        if (member.source && member.state === 'published') {
          if (mode === 'fixed' && !member.version) throw new HttpError(409, '此便笺没有可固定的发布标签');
          references.set(member.noteId, mode === undefined && member.defaultSource ? member.defaultSource : {repository:member.source.repository, path:member.source.path,
            ...(mode === 'fixed' || mode === undefined && member.fixed ? {ref:member.source.ref} : {})});
        } else if (mode === 'fixed' || mode === 'latest' || member.state === 'edited') {
          throw new HttpError(409, `便笺「${member.name}」的代码未匹配发布版本，请先发布，或选择嵌入副本`);
        }
      }
    }
    const stageDownload = options?.stageDownload !== false && Boolean(this.app.dataRoot);
    const archiveOptions: DesktopArchiveOptions = {
      omitBase64: options?.omitBase64 === true,
      allowOmitOversizedBase64: stageDownload,
    };
    const project = await this.sources.export(id, draft, writable, this.projectExport(id, {
      liveLayout: options?.includeCanvasLayout === true,
      includeData: options?.includeData === true,
      includeHandoff: options?.includeHandoff === true,
      projectDirectory: authored?.directory,
      signal: options?.signal,
    }), references, archiveOptions);
    if (project) return this.finalizeExportArchive(project, stageDownload);
    const temp = resolve(this.app.dataRoot, "exports", randomUUID());
    await mkdir(temp, { recursive: true });
    try {
      const saved = await this.app.core.readRecord<{ template: DesktopTemplate; noteIds: Record<string, string> }>('records', `${id}:publication`);
      if (saved?.value.template.extensions?.length && !this.app.desktopExtensions)
        throw Error('当前宿主不能导出这个桌面的后台依赖');
      const rows = (await this.app.core.listNotes({ desktopId: id })).filter(({ value: note }) => {
        if (note.canvasHidden) return false;
        if (note.codeVersion) return true;
        // Source-free template members and explicitly adopted data notes have no build to activate.
        if (note.activeDirectory) return false;
        const authored = note.publicationTemplate as TemplateNote | undefined;
        if (authored) return !authored.source;
        const adopted = note.publicationDefinition as { files?: string[] } | undefined;
        return note.publicationMode === 'local' && adopted?.files?.length === 0;
      });
      const publishedKeys = new Map(Object.entries(saved?.value.noteIds ?? {}).map(([key, noteId]) => [noteId, key]));
      const reservedKeys = new Set(publishedKeys.values());
      let sequence = 0;
      // Authored defaults reference the original keys. Numbered package folders must also
      // stay clear of other members' notes/<key> folders when import splits a shared package.
      const members = rows.map(row => {
        const originalKey = publishedKeys.get(row.key);
        let packageName: string;
        do {
          packageName = `note-${++sequence}`;
        } while (reservedKeys.has(packageName) && packageName !== originalKey);
        return { row, key: originalKey ?? packageName, packageName };
      });
      const ids = new Map(members.map(({ row, key }) => [row.key, key]));
      let template: DesktopTemplate = { schemaVersion: 6, ...(saved?.value.template.version ? {version: saved.value.template.version} : {}), name: saved?.value.template.name ?? '便笺桌面', notes: [] };
      let files: string[] = ['desktop.json'];
      const providerRequirements: ProviderRequirements[] = [];
      // Notes built from the same source ship it once; every instance points at
      // that one package and keeps its own config. Import still copies it per note.
      const packages = new Map<string, string>();
      for (const [index, { row, key, packageName }] of members.entries()) {
        try {
          const authored = row.value.publicationTemplate as unknown as DesktopTemplate['notes'][number] | undefined;
          const directory = typeof row.value.activeDirectory === 'string' ? row.value.activeDirectory : undefined;
          let source: DesktopTemplate['notes'][number]['source'];
          const dataOnly = !directory && row.value.publicationDefinition ? parseNotePublication(row.value.publicationDefinition) : undefined;
          const definition = directory ? await readNotePublication(directory)
            : dataOnly?.files.length === 0 ? dataOnly
            : authored && !authored.source ? parseNotePublication({schemaVersion:1,name:authored.name,files:[]}) : undefined;
          if (!definition) throw new Error(`便笺 ${row.value.name} 请先构建并激活再发布`);
          providerRequirements.push(definition.providers ?? {});
          if (references.has(row.key)) source = references.get(row.key);
          else if (directory) {
            source = { path: `notes/${packageName}` };
            const target = resolve(temp, source.path);
            const published = await preparePublishedNote(directory, target, definition);
            const digest = await publishedDigest(target, published);
            const shared = packages.get(digest);
            if (shared) { await rm(target, { recursive: true, force: true }); source = { path: shared }; }
            else { packages.set(digest, source.path); for (const file of published) files.push(`${source.path}/${file}`); }
          }
          const layout = authored ? {...publicationLayout(authored.layout)} : { x: 120 + (index % 3) * 340, y: 130 + Math.floor(index / 3) * 260, width: 320, height: 210 };
          if (layout.groupId && !saved?.value.template.groups?.some(g => g.key === layout.groupId)) delete layout.groupId;
          template.notes.push({ key, name: authored?.name ?? definition.name, source, layout, ...(authored?.initialState === undefined ? {} : {initialState: authored.initialState}), ...(authored?.initialConfig === undefined ? {} : {initialConfig: authored.initialConfig}) });
        } catch (cause) {
          throw new HttpError(409, `便笺「${row.value.name}」无法导出：${cause instanceof Error ? cause.message : String(cause)}`);
        }
      }
      if (saved) {
        template.groups = saved.value.template.groups?.map(g => ({key:g.key,name:g.name,bounds:{x:g.bounds.x,y:g.bounds.y,width:g.bounds.width,height:g.bounds.height}}));
        template.camera = saved.value.template.camera ? {x:saved.value.template.camera.x,y:saved.value.template.camera.y,scale:saved.value.template.camera.scale} : undefined;
      }
      const noteIdsByKey = Object.fromEntries([...ids].map(([noteId, key]) => [key, noteId]));
      if (options?.includeCanvasLayout) template = await this.canvasLayout(id, template, noteIdsByKey);
      template = await this.attachExportNoteBindings(template, noteIdsByKey, options?.includeData === true);
      const fileCache = new Map<string, Buffer>();
      for (const file of files) if (file !== 'desktop.json') fileCache.set(file, await readFile(resolve(temp, file)));
      let byCapability = this.collectExportCapabilities(template.notes, path => fileCache.get(path));
      const covered = new Set<string>();
      if (this.app.desktopExtensions) {
        const backend = await this.app.desktopExtensions.export(id, temp, rows.map(row => row.key), providerRequirements, [...byCapability.keys()]);
        if ((saved?.value.template.extensions?.filter(extension => !extension.providerDependency).length ?? 0) > backend.extensions.filter(extension => !extension.providerDependency).length)
          throw Error('桌面后台安装记录缺失，不能导出不完整的桌面；请先重新导入原始桌面包');
        for (const capability of backend.coveredCapabilities) covered.add(capability);
        if (backend.extensions.length) {
          template.schemaVersion = 6;
          template.extensions = backend.extensions;
          files.push(...backend.files);
          for (const file of backend.files) fileCache.set(file, await readFile(resolve(temp, file)));
        }
      }
      const relations = (await this.app.skillConnections?.list(id) ?? []).filter(relation => relation.defaultFollowUp || !relation.archived && relation.nodeIds.every(noteId => ids.has(noteId)));
      const declarations = relations.length && this.app.skillConnections?.declaredLinksForConnections
        ? await this.app.skillConnections.declaredLinksForConnections(relations.map(relation => relation.id))
        : undefined;
      template.relations = [];
      for (const [index, relation] of relations.entries()) {
        const key = `relation-${index + 1}`;
        const members = relation.nodeIds.filter(noteId => ids.has(noteId));
        const links = (declarations?.get(relation.id) ?? []).filter(link => members.includes(link.source.noteId) && members.includes(link.target.noteId));
        template.relations.push({
          key,
          name: relation.name,
          goal: relation.goal,
          nodeKeys: members.map(noteId => ids.get(noteId)!),
          ...(relation.defaultFollowUp ? {
            defaultFollowUp: true,
            excludedSourceKeys: (relation.excludedSourceIds ?? []).flatMap(noteId => ids.has(noteId) ? [ids.get(noteId)!] : []),
          } : {}),
          ...(links.length || relation.links !== undefined ? {
            links: links.map(link => ({
              ...link,
              source: { nodeKey: ids.get(link.source.noteId)!, recordId: link.source.recordId },
              target: { nodeKey: ids.get(link.target.noteId)!, recordId: link.target.recordId },
            })),
          } : {}),
          constraints: relation.constraints,
          subscriptions: relation.subscriptions.filter(sub => members.includes(sub.noteId)).map(({ noteId, events, boundEvents, filters }) => ({
            nodeKey: ids.get(noteId)!,
            events: [...events],
            ...(boundEvents?.length ? { boundEvents: [...boundEvents] } : {}),
            ...(filters?.length ? { filters: structuredClone(filters) } : {}),
          })),
          enabled: !relation.archived && relation.enabled,
        });
      }
      if (draft !== undefined) {
        const selected = validateTemplate(draft);
        if (JSON.stringify(selected.extensions ?? []) !== JSON.stringify(template.extensions ?? []))
          throw new HttpError(400, '分享草稿不能修改桌面后台；导出使用当前固定运行版本');
        if (selected.notes.length !== template.notes.length || selected.notes.some(n => !template.notes.some(original => original.key === n.key && JSON.stringify(original.source) === JSON.stringify(n.source)))) throw new HttpError(400, '分享草稿不能改变便笺集合和源码来源；请先在发布定义中修改');
        template.name = selected.name;
        template.camera = selected.camera ? {x:selected.camera.x,y:selected.camera.y,scale:selected.camera.scale} : undefined;
        template.groups = selected.groups?.map(g => ({key:g.key,name:g.name,bounds:{x:g.bounds.x,y:g.bounds.y,width:g.bounds.width,height:g.bounds.height}}));
        template.notes = template.notes.map(n => { const chosen = selected.notes.find(item => item.key === n.key)!; return {...n, name:chosen.name, layout:publicationLayout(chosen.layout), initialState:chosen.initialState, initialConfig:chosen.initialConfig}; });
        if (JSON.stringify(selected.relations) !== JSON.stringify(template.relations)) throw new HttpError(400, '分享草稿不能修改 Skill 连线或源码；请先在连线详情编辑');
        byCapability = this.collectExportCapabilities(template.notes, path => fileCache.get(path));
      }
      if (options?.includeData) {
        await exportPortableDataFiles({
          desktopId: id,
          template,
          noteIds: noteIdsByKey,
          core: this.app.core,
          noteFiles: this.app.noteFiles,
          extensions: this.app.extensions,
          readArchiveBytes: p => fileCache.get(p),
          writeArchiveFile: async (archivePath, bytes) => {
            const targetFile = resolve(temp, archivePath);
            await mkdir(dirname(targetFile), { recursive: true });
            await writeFile(targetFile, bytes);
            fileCache.set(archivePath, bytes);
            if (!files.includes(archivePath)) files.push(archivePath);
          },
          signal: options?.signal,
        });
      }
      validateTemplate(template);
      for (const row of rows) {
        const note = template.notes.find(note => note.key === ids.get(row.key))!;
        try {
          const contract = activeExecutableContract(row.value);
          if (!contract) continue;
          // Match import's defaults/projections without exporting local resolved values or live data.
          const state = note.initialState === undefined ? {}
            : await resolveDesktopInitialState(note.initialState, this.app.notePorts.initialState);
          const config = note.initialConfig === undefined ? contract.model?.config?.defaults ?? {}
            : await resolveDesktopInitialState(note.initialConfig, this.app.notePorts.initialState);
          validateModelData(contract, state, config);
        } catch (cause) {
          throw new HttpError(409, `便笺「${note.name}」无法导出：${cause instanceof Error ? cause.message : String(cause)}`);
        }
      }
      let handoff: string | undefined;
      if (options?.includeHandoff) {
        handoff = await buildDesktopHandoffMarkdown({
          desktopId: id,
          desktopName: template.name,
          dataRoot: this.app.dataRoot,
          template,
          noteIds: noteIdsByKey,
          core: this.app.core,
          readArchiveBytes: p => fileCache.get(p),
          includeData: options?.includeData === true,
          hasExtensionContentExport: name => Boolean(this.app.extensions?.hasContentExport?.(name)),
        });
        await writeFile(resolve(temp, DESKTOP_HANDOFF_FILE), handoff, 'utf8');
        if (!files.includes(DESKTOP_HANDOFF_FILE)) files.push(DESKTOP_HANDOFF_FILE);
      }
      const manifest = JSON.stringify(template, null, 2);
      await writeFile(resolve(temp, 'desktop.json'), manifest);
      files = await protectPublicationTransport(temp, files);
      // Package the exact reviewed file list without relying on a platform zip CLI.
      const contents: Zippable = {};
      for (const file of files) {
        const path = resolve(temp, file);
        contents[file] = [await readFile(path), {os: 3, attrs: ((await lstat(path)).mode << 16) >>> 0}];
      }
      return this.finalizeExportArchive(
        desktopArchive(template, manifest, contents, this.externalExportCapabilities(byCapability, covered), handoff, archiveOptions),
        stageDownload,
      );
    } finally { await rm(temp, { recursive: true, force: true }); }
  }
}
