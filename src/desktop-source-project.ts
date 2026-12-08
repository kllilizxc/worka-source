import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, rmdir, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { isDeepStrictEqual } from 'node:util';
import { zipSync, type Zippable } from 'fflate';
import { DESKTOP_ARCHIVE_MAX_BYTES, DESKTOP_ARCHIVE_MAX_ENTRIES, DESKTOP_ARCHIVE_MAX_EXPANDED_BYTES } from './desktop-archive-contract';
import { HttpError } from './http/status-error';
import { contained } from './git-source';
import { PUBLICATION_LIMITS, copyPublication, publicationFile, publishedDependencyFile, readNotePublication } from './note-publication';
import { PREBUILT, packagePublishedArtifact, preparePublishedNote, readPublishedArtifact } from './runtime/published-artifact';
import { completePublicationSource } from './publication-source-files';
import { desktopAuthorFiles } from './portable-data';
import { publicationHash } from './published-note-source';
import { generatedBuildLock } from './note-portable-lock';
import { saveDraftFiles } from './runtime/draft-save';
import { SerialLanes } from './execution/serial-lanes';
import { readDesktopExtension } from './desktop-extension-publication';
import { snapshotSource, sourceFingerprint } from './updates/source-tree';
import type { CoreStore } from './core/store';
import type { JsonValue, RecordCommitWrite } from './core/types';
import type { DesktopTemplate } from './desktop-template';

/** A reference names a remote folder. Its editable local copy always has an independent owner path. */
export const localMemberPath = (note: DesktopTemplate['notes'][number]) =>
  note.source && !note.source.repository ? note.source.path : `notes/${note.key}`;

export interface DesktopSourceProject {
  schemaVersion: 1;
  managed?: boolean;
  desktopId: string;
  directory: string;
  noteIds: Record<string, string>;
  relationIds: Record<string, string>;
  relationPaths: Record<string, string>;
  relationAliases: Record<string, Record<string, string>>;
}
export interface DesktopSourceBinding {
  desktopId: string;
  directory: string;
  noteIds?: Record<string, string>;
  relationIds?: Record<string, string>;
  relationAliases?: Record<string, Record<string, string>>;
  expectedVersions?: Record<string, string>;
}
export interface DesktopExportExternalCapability {
  capability: string;
  notes: string[];
}
export type DesktopExportAugment = (input: {template: DesktopTemplate; files: Map<string, Buffer>; noteIds: Readonly<Record<string, string>>; relationIds: Readonly<Record<string, string>>})
  => Promise<{template: DesktopTemplate; modes: ReadonlyMap<string, number>; externalCapabilities?: DesktopExportExternalCapability[]; handoff?: string}>;
export interface DesktopArchiveOptions {
  omitBase64?: boolean;
  allowOmitOversizedBase64?: boolean;
}
export const ARCHIVE_BYTES = Symbol('worka.desktopArchiveBytes');
/** Safely below V8's 0x1fffffe8 UTF-16 string limit so base64 + JSON envelope never throws ERR_STRING_TOO_LONG. */
export const MAX_INLINE_ARCHIVE_BASE64_BYTES = 256 * 1024 * 1024;
type Core = Pick<CoreStore, 'getNote' | 'listNotes' | 'listRecords' | 'readRecord' | 'commitRecords' | 'dependencies'>;

function stripSeededExportData(template: DesktopTemplate): DesktopTemplate {
  const { extensionContent: _ext, ...base } = template;
  const hasNoteData = base.notes.some(n => n.initialDocuments !== undefined || n.initialFiles !== undefined);
  if (!hasNoteData && template.extensionContent === undefined) return template;
  return {
    ...base,
    notes: hasNoteData
      ? base.notes.map(({ initialDocuments: _docs, initialFiles: _files, ...note }) => note)
      : base.notes,
  };
}

function alreadyCompressedBinary(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 12) return false;
  // PNG, JPEG, GIF, ZIP, GZIP, PDF, WebM
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return true;
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return true;
  if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) return true;
  if (bytes[0] === 0x50 && bytes[1] === 0x4b && (bytes[2] === 0x03 || bytes[2] === 0x05)) return true;
  if (bytes[0] === 0x1f && bytes[1] === 0x8b) return true;
  if (bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46) return true;
  if (bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) return true;
  // RIFF....WEBP or ISO BMFF ....ftyp (MP4/MOV/AVIF/HEIC)
  if (bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
    && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return true;
  if (bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70) return true;
  return false;
}

export type DesktopExportResult = {
  name: string;
  base64: string;
  downloadId?: string;
  preview: {
    manifest: string;
    files: string[];
    externalCapabilities?: DesktopExportExternalCapability[];
    handoff?: string;
  };
  [ARCHIVE_BYTES]?: Uint8Array;
};

export function desktopArchive(
  template: DesktopTemplate,
  manifest: string,
  contents: Zippable,
  externalCapabilities?: DesktopExportExternalCapability[],
  handoff?: string,
  options?: DesktopArchiveOptions,
): DesktopExportResult {
  // Provider bindings belong to the installation. Keep the author's project and other defaults intact.
  let effectiveTemplate = template;
  if (template.notes.some(note => note.initialConfig && Object.hasOwn(note.initialConfig, 'connections'))) {
    const notes = template.notes.map(note => {
      if (!note.initialConfig || !Object.hasOwn(note.initialConfig, 'connections')) return note;
      const {connections, ...defaults} = note.initialConfig;
      return {...note, initialConfig:Object.keys(defaults).length ? defaults : undefined};
    });
    effectiveTemplate = {...template, notes};
    manifest = JSON.stringify(effectiveTemplate, null, 2);
    const bytes = Buffer.from(manifest), entry = contents['desktop.json'];
    contents['desktop.json'] = Array.isArray(entry) ? [bytes, entry[1]] : bytes;
  }
  // Git drops empty directories. A newly created connection still owns a source
  // path and portable aliases even before its author writes the first handler.
  const paths = Object.keys(contents);
  for (const relation of effectiveTemplate.relations ?? []) {
    const root = relation.source?.path;
    if (root && root !== '.' && !paths.some(path => path.startsWith(root + '/'))) {
      contents[root + '/.gitkeep'] = new Uint8Array();
    }
  }
  const files = Object.keys(contents);
  const sourceFilesCount = files.filter(path => !path.startsWith('note-files/') && !path.startsWith('portable-data/') && path !== 'HANDOFF.md').length;
  if (sourceFilesCount > PUBLICATION_LIMITS.files) throw Error('桌面源码超过发布大小或数量限制');
  if (files.length > DESKTOP_ARCHIVE_MAX_ENTRIES) throw new HttpError(413, '桌面导出文件数量超过 50000 上限');
  let expandedBytes = 0;
  for (const [path, entry] of Object.entries(contents)) {
    const raw = Array.isArray(entry) ? entry[0] : entry;
    if (!(raw instanceof Uint8Array)) continue;
    expandedBytes += raw.byteLength;
    if (expandedBytes > DESKTOP_ARCHIVE_MAX_EXPANDED_BYTES) {
      throw new HttpError(413, '桌面导出解压内容超过 512 MiB 上限');
    }
    if (path.startsWith('note-files/') && alreadyCompressedBinary(raw)) {
      contents[path] = Array.isArray(entry) ? [raw, { level: 0, ...entry[1] }] : [raw, { level: 0 }];
    }
  }
  const zipped = zipSync(contents);
  if (zipped.byteLength > DESKTOP_ARCHIVE_MAX_BYTES) {
    throw new HttpError(413, '桌面导出 ZIP 超过 512 MiB 上限');
  }
  const oversizedInline = zipped.byteLength > MAX_INLINE_ARCHIVE_BASE64_BYTES;
  if (!options?.omitBase64 && oversizedInline && !options?.allowOmitOversizedBase64) {
    throw new HttpError(413, '桌面导出 ZIP 体积过大，请使用二进制下载接口导出');
  }
  const omitBase64 = options?.omitBase64 === true || oversizedInline;
  const stripped = (options?.omitBase64 === true || (oversizedInline && manifest.length > 4 * 1024 * 1024))
    ? stripSeededExportData(effectiveTemplate)
    : effectiveTemplate;
  const previewManifest = stripped === effectiveTemplate ? manifest : JSON.stringify(stripped, null, 2);
  const result: DesktopExportResult = {
    name: 'worka-desktop.zip',
    base64: omitBase64 ? '' : Buffer.from(zipped.buffer, zipped.byteOffset, zipped.byteLength).toString('base64'),
    preview: {
      manifest: previewManifest,
      files,
      ...(externalCapabilities?.length ? { externalCapabilities } : {}),
      ...(handoff ? { handoff } : {}),
    },
  };
  Object.defineProperty(result, ARCHIVE_BYTES, { value: zipped, enumerable: false });
  return result;
}
export const DESKTOP_SOURCE_MAX_BYTES = 256 * 1024 * 1024;
const recordKey = (id: string) => `${id}:source-project`;
const hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const excluded = new Set(['.git', 'node_modules', '.sdk', '.build', '.cache', 'output', 'history', 'versions', 'memory']);

/** One author project for new desktops; existing activations and unbound legacy desktops stay intact. */
export class DesktopSourceProjects {
  private readonly exports = new SerialLanes();
  private readonly mutations = new SerialLanes();
  private readonly ownership = new SerialLanes();
  private readonly imports = new Map<string, { directory: string; template: DesktopTemplate }>();
  constructor(private readonly core: Core, private readonly validate: (value: unknown) => DesktopTemplate,
    private readonly bindRelation: (id: string, directory: string, aliases?: Record<string, string>) => void,
    private readonly sourceRoot = resolve(homedir(), 'Worka', 'desktops')) {}

  /** Stable identity owns the folder; display-name edits never rename it. */
  async allocate(desktopId: string) {
    if (!desktopId || desktopId === '.' || desktopId === '..' || /[\\/:\x00-\x1f]/.test(desktopId)) throw Error('无效桌面源码目录身份');
    await mkdir(this.sourceRoot, { recursive: true });
    const directory = resolve(await realpath(this.sourceRoot), desktopId);
    await mkdir(directory); // Never overwrite an existing unowned project.
    return directory;
  }

  async ensure(desktopId: string) {
    return this.mutations.run(desktopId, async () => {
      const existing = await this.get(desktopId);
      if (existing) return existing;
      const desktop = await this.core.readRecord<{ name: string }>('desktops', desktopId);
      if (!desktop) throw Error('找不到桌面');
      const directory = await this.allocate(desktopId);
      const content = JSON.stringify({ schemaVersion: 6, name: '便笺桌面', sourceFiles: [], notes: [] }, null, 2) + '\n';
      try {
        await writeFile(resolve(directory, 'desktop.json'), content, { flag: 'wx' });
        return await this.ownership.run('roots', () => this.bindProject({ desktopId, directory, noteIds: {}, relationIds: {} }, directory));
      } catch (error) {
        try {
          const manifest = await readFile(resolve(directory, 'desktop.json')).catch(cause => { if (cause.code !== 'ENOENT') throw cause; });
          if (manifest) await saveDraftFiles(directory, [{ path: 'desktop.json', expectedHash: hash(Buffer.from(content)) }], () => rmdir(directory));
          else await rmdir(directory);
        } catch (cleanup) { throw new AggregateError([error, cleanup], `桌面创建未完成，源码保留在 ${directory}`); }
        throw error;
      }
    });
  }

  beginImport(desktopId: string, directory: string, template: DesktopTemplate) { this.imports.set(desktopId, { directory, template }); }
  endImport(desktopId: string) { this.imports.delete(desktopId); }

  private async authorPath(directory: string, path: string) {
    if (!path || isAbsolute(path) || /[\\:\x00-\x1f]/.test(path) || path.split('/').some(part => !part || part === '.' || part === '..')) throw Error('源码路径必须位于桌面项目内');
    const root = await realpath(directory);
    let cursor = root;
    for (const part of path.split('/').slice(0, -1)) {
      cursor = resolve(cursor, part);
      await mkdir(cursor).catch(error => { if (error.code !== 'EEXIST') throw error; });
      const stat = await lstat(cursor);
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw Error('源码目录不能包含符号链接');
    }
    const target = resolve(root, path);
    const stat = await lstat(target).catch(error => { if (error.code !== 'ENOENT') throw error; });
    if (stat && (!stat.isDirectory() || stat.isSymbolicLink())) throw Error('源码目录不能包含符号链接');
    return target;
  }

  async noteDirectory(desktopId: string, noteId: string, sourceKey?: string) {
    const pending = this.imports.get(desktopId);
    if (pending) {
      const note = pending.template.notes.find(note => note.key === sourceKey);
      if (!note) throw Error('导入便笺缺少源码映射');
      return this.authorPath(pending.directory, localMemberPath(note));
    }
    const project = await this.get(desktopId);
    if (!project) return null;
    const key = Object.keys(project.noteIds).find(key => project.noteIds[key] === noteId);
    let template: DesktopTemplate;
    try {
      template = await this.manifest(project.directory);
    } catch (error) {
      if (error instanceof HttpError && error.code === 'desktop-source-missing') {
        await this.forget(desktopId);
        return null;
      }
      throw error;
    }
    const member = template.notes.find(note => note.key === key);
    const path = member ? localMemberPath(member) : `notes/${noteId}`;
    this.assertObjectPath(template, path, key);
    return this.authorPath(project.directory, path);
  }

  async noteAuthorDirectory(noteId: string) {
    const note = await this.core.getNote(noteId);
    if (!note?.value.desktopId || !note.value.codePath) return null;
    const project = await this.get(note.value.desktopId);
    if (!project) return null;
    let template: DesktopTemplate;
    try {
      template = await this.manifest(project.directory);
    } catch (error) {
      if (error instanceof HttpError && error.code === 'desktop-source-missing') return null;
      throw error;
    }
    const key = Object.keys(project.noteIds).find(key => project.noteIds[key] === noteId);
    const member = template.notes.find(note => note.key === key);
    const mapped = member && localMemberPath(member);
    if (mapped && resolve(project.directory, mapped) !== note.value.codePath) throw Error('便笺作者目录已离开桌面项目，请先合并源码');
    const path = relative(project.directory, note.value.codePath).split(sep).join('/');
    if (!path || path === '..' || path.startsWith('../') || isAbsolute(path)) return null;
    this.assertObjectPath(template, path, key);
    if (await this.authorPath(project.directory, path) !== note.value.codePath) throw Error('便笺源码目录身份不匹配');
    return note.value.codePath;
  }

  private assertObjectPath(template: DesktopTemplate, path: string, noteKey?: string, relationKey?: string) {
    const paths = ['note-files', 'portable-data', ...template.notes.filter(note => note.key !== noteKey).map(localMemberPath),
      ...(template.relations ?? []).filter(relation => relation.key !== relationKey).flatMap(relation => relation.source ? [relation.source.path] : []),
      ...(template.extensions ?? []).map(extension => extension.path)];
    if (paths.some(other => !other || other === '.' || path === other || path.startsWith(other + '/') || other.startsWith(path + '/')))
      throw Error('源码目录已由另一个对象占用，请先调整桌面项目中的相对路径');
  }

  private async changeProject(desktopId: string, edit: (project: DesktopSourceProject, template: DesktopTemplate, writes: RecordCommitWrite[], verify: (() => Promise<void>)[]) => Promise<void>) {
    if (this.imports.has(desktopId)) return;
    return this.mutations.run(desktopId, async () => {
      const row = await this.core.readRecord<DesktopSourceProject>('records', recordKey(desktopId));
      if (!row) return;
      const project = structuredClone(row.value);
      let before: Buffer;
      try {
        before = await this.readManifestBytes(project.directory);
      } catch (error) {
        if (error instanceof HttpError && error.code === 'desktop-source-missing') {
          const ownerKey = 'desktop-source-root:' + hash(Buffer.from(project.directory));
          const owner = await this.core.readRecord<{ desktopId: string }>('records', ownerKey);
          await this.core.commitRecords([
            { table: 'records', key: row.key, expectedRevision: row.revision, delete: true },
            ...(owner?.value.desktopId === desktopId ? [{ table: 'records', key: ownerKey, expectedRevision: owner.revision, delete: true as const }] : []),
          ]);
          return;
        }
        throw error;
      }
      const template = this.validate(JSON.parse(before.toString('utf8')));
      const original = JSON.stringify(template);
      const writes: RecordCommitWrite[] = [], verify: (() => Promise<void>)[] = [];
      await edit(project, template, writes, verify);
      this.validate(template);
      if (JSON.stringify(project) === JSON.stringify(row.value) && JSON.stringify(template) === original && !writes.length) return;
      await saveDraftFiles(project.directory, [{ path: 'desktop.json', content: JSON.stringify(template, null, 2) + '\n', expectedHash: hash(before) }], async () => {
        await this.core.commitRecords([{ table: 'records', key: row.key, expectedRevision: row.revision, value: project as unknown as JsonValue }, ...writes], { verify: async () => { for (const check of verify) await check(); } });
      });
    });
  }

  async registerNote(desktopId: string, noteId: string) {
    let adopted: { directory: string; fingerprint: string } | undefined;
    try {
      await this.changeProject(desktopId, async (project, template, writes, verify) => {
        const note = await this.core.getNote(noteId);
        if (!note || note.value.desktopId !== desktopId) throw Error('便笺不属于当前桌面');
        if (note.value.canvasHidden || note.value.archived || Object.values(project.noteIds).includes(noteId)) return;
        if (!note.value.codePath) throw Error('便笺缺少作者目录');
        let directory = note.value.codePath;
        let path = relative(project.directory, directory).split(sep).join('/');
        if (!path || path === '..' || path.startsWith('../') || isAbsolute(path)) {
          path = `notes/${noteId}`;
          this.assertObjectPath(template, path);
          directory = await this.authorPath(project.directory, path);
          const child = relative(note.value.codePath, directory);
          if (!child || (!child.startsWith('..' + sep) && child !== '..' && !isAbsolute(child))) throw Error('原作者目录包含目标项目，请显式绑定现有源码而不是复制到自身');
          const fingerprint = await sourceFingerprint(note.value.codePath);
          await mkdir(directory); // Exclusive ownership; never replace an existing folder.
          adopted = { directory, fingerprint };
          await snapshotSource(note.value.codePath, directory);
          const original = note.value.codePath;
          verify.push(async () => {
            if (await sourceFingerprint(original) !== fingerprint || await sourceFingerprint(directory) !== fingerprint)
              throw Error('接入桌面期间源码已变化，保留原目录');
          });
          writes.push({ table: 'notes', key: noteId, expectedRevision: note.revision, value: { ...note.value, codePath: directory } });
        }
        this.assertObjectPath(template, path);
        if (await this.authorPath(project.directory, path) !== directory) throw Error('便笺作者目录不在桌面项目中');
        const index = template.notes.length;
        const savedLayout = (await this.core.readRecord<{ x?: number; y?: number; width?: number; height?: number }>('canvas_layouts', noteId))?.value;
        const layout = savedLayout && Number.isFinite(savedLayout.x) && Number.isFinite(savedLayout.y)
          ? { x: savedLayout.x!, y: savedLayout.y!, ...(Number.isFinite(savedLayout.width) ? { width: savedLayout.width } : {}), ...(Number.isFinite(savedLayout.height) ? { height: savedLayout.height } : {}) }
          : { x: 120 + (index % 3) * 340, y: 130 + Math.floor(index / 3) * 260, width: 320, height: 210 };
        let publishedName = note.value.name?.trim() || '便笺';
        if (publishedName === '便笺') {
          try {
            const definition = await readNotePublication(directory);
            if (definition.name && definition.name !== '便笺') publishedName = definition.name;
          } catch {}
        }
        template.notes.push({ key: noteId, name: publishedName, source: { path }, layout });
        project.noteIds[noteId] = noteId;
      });
    } catch (error) {
      // Only an unchanged snapshot created by this attempt may be discarded.
      if (adopted && (await this.core.getNote(noteId))?.value.codePath !== adopted.directory
        && await sourceFingerprint(adopted.directory).catch(() => undefined) === adopted.fingerprint)
        await rm(adopted.directory, { recursive: true, force: true });
      throw error;
    }
  }

  /** Only Worka-allocated projects own source lifetime. Explicit bindings survive deletion. */
  async deleteManagedNoteSource(desktopId: string, noteId: string) {
    await this.changeProject(desktopId, async (project, template) => {
      if (!project.managed) return;
      const note = await this.core.getNote(noteId);
      if (!note?.value.codePath) return;
      const key = Object.keys(project.noteIds).find(key => project.noteIds[key] === noteId);
      const path = relative(project.directory, note.value.codePath).split(sep).join('/');
      if (!path || path === '..' || path.startsWith('../') || isAbsolute(path)) return;
      this.assertObjectPath(template, path, key);
      const directory = await this.authorPath(project.directory, path);
      await rm(directory, { recursive: true, force: true });
      if (key) {
        template.notes = template.notes.filter(item => item.key !== key);
        template.relations = template.relations?.filter(relation => relation.defaultFollowUp || !relation.nodeKeys.includes(key)).map(relation => relation.defaultFollowUp ? {
          ...relation, nodeKeys: relation.nodeKeys.filter(member => member !== key),
          ...(relation.excludedSourceKeys ? {excludedSourceKeys: relation.excludedSourceKeys.filter(member => member !== key)} : {}),
          ...(relation.subscriptions ? {subscriptions: relation.subscriptions.filter(sub => sub.nodeKey !== key)} : {}),
          ...(relation.links ? {links: relation.links.filter(link => link.source.nodeKey !== key && link.target.nodeKey !== key)} : {}),
          ...(relation.source?.noteBindings ? {source: {...relation.source, noteBindings: Object.fromEntries(Object.entries(relation.source.noteBindings).filter(([, member]) => member !== key))}} : {}),
        } : relation);
        delete project.noteIds[key];
      }
    });
  }

  async unregisterNote(desktopId: string, noteId: string) {
    await this.changeProject(desktopId, async (project, template) => {
      const key = Object.keys(project.noteIds).find(key => project.noteIds[key] === noteId);
      if (!key) return;
      if (template.relations?.some(relation => relation.nodeKeys.includes(key))) throw Error('便笺仍有连线引用，不能撤回源码登记');
      template.notes = template.notes.filter(note => note.key !== key);
      delete project.noteIds[key];
    });
  }

  async unregisterRelation(id: string) {
    const row = await this.core.readRecord<{ desktopId?: string }>('connections', id);
    if (!row?.value.desktopId) return;
    await this.changeProject(row.value.desktopId, async (project, template) => {
      const key = Object.keys(project.relationIds).find(key => project.relationIds[key] === id);
      if (!key) return;
      template.relations = template.relations?.filter(relation => relation.key !== key);
      delete project.relationIds[key]; delete project.relationPaths[key]; delete project.relationAliases[key];
    });
  }

  async registerRelation(id: string) {
    const row = await this.core.readRecord<import('./skill-connection-model').SkillConnectionRecord>('connections', id);
    if (!row?.value.desktopId) return;
    const relation = row.value;
    await this.changeProject(relation.desktopId!, async (project, template) => {
      if (Object.values(project.relationIds).includes(id)) return;
      const key = id;
      const nodeKeys = relation.nodeIds.map(id => Object.keys(project.noteIds).find(key => project.noteIds[key] === id));
      if (nodeKeys.some(key => !key)) throw Error('连线成员尚未登记到桌面源码');
      const links = relation.links?.flatMap(link => {
        const sourceKey = Object.keys(project.noteIds).find(k => project.noteIds[k] === link.source.noteId);
        const targetKey = Object.keys(project.noteIds).find(k => project.noteIds[k] === link.target.noteId);
        return sourceKey && targetKey ? [{ ...link, source: { nodeKey: sourceKey, recordId: link.source.recordId }, target: { nodeKey: targetKey, recordId: link.target.recordId } }] : [];
      });
      const item: NonNullable<DesktopTemplate['relations']>[number] = {
        key,
        name: relation.name,
        goal: relation.goal,
        nodeKeys: nodeKeys as string[],
        constraints: relation.constraints,
        enabled: relation.enabled,
        ...(relation.defaultFollowUp ? {
          defaultFollowUp: true,
          excludedSourceKeys: (relation.excludedSourceIds ?? []).flatMap(id => {
            const key = Object.keys(project.noteIds).find(key => project.noteIds[key] === id);
            return key ? [key] : [];
          }),
        } : {}),
        ...(links?.length ? { links } : {}),
        subscriptions: relation.subscriptions.map(item => ({
          nodeKey: nodeKeys[relation.nodeIds.indexOf(item.noteId)]!,
          events: item.events,
          ...(item.filters?.length ? { filters: item.filters } : {}),
          ...(item.boundEvents ? { boundEvents: item.boundEvents } : {}),
        })),
      };
      template.relations = [...(template.relations ?? []).filter(item => item.key !== key), item];
      project.relationIds[key] = id;
      delete project.relationPaths[key];
      project.relationAliases[key] ??= {};
    });
  }

  async get(desktopId: string): Promise<DesktopSourceProject | null> {
    return (await this.core.readRecord<DesktopSourceProject>('records', recordKey(desktopId)))?.value ?? null;
  }

  async forget(desktopId: string) {
    const project = await this.core.readRecord<DesktopSourceProject>('records', recordKey(desktopId));
    if (!project) return;
    const ownerKey = 'desktop-source-root:' + hash(Buffer.from(project.value.directory));
    const owner = await this.core.readRecord<{ desktopId: string }>('records', ownerKey);
    await this.core.commitRecords([
      { table: 'records', key: project.key, expectedRevision: project.revision, delete: true },
      ...(owner?.value.desktopId === desktopId ? [{ table: 'records', key: ownerKey, expectedRevision: owner.revision, delete: true as const }] : []),
    ]);
  }

  async restore() {
    // Called only for persisted projects; legacy desktops require no migration or file access.
    const desktops = new Set((await this.core.listNotes({ includeArchived: true })).map(row => row.value.desktopId).filter((id): id is string => !!id));
    for (const id of desktops) {
      const project = await this.get(id);
      if (!project) continue;
      for (const [key, aliases] of Object.entries(project.relationAliases)) {
        const relationId = project.relationIds[key];
        if (relationId && aliases && Object.keys(aliases).length) {
          this.bindRelation(relationId, '', aliases);
        }
      }
    }
  }

  private async readManifestBytes(directory: string): Promise<Buffer> {
    try {
      return await readFile(resolve(directory, 'desktop.json'));
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        throw new HttpError(409, '桌面源文件夹不存在或缺少 desktop.json，请恢复该目录或重新绑定桌面源码。', 'desktop-source-missing');
      }
      throw error;
    }
  }

  async manifest(directory: string) { return this.validate(JSON.parse((await this.readManifestBytes(directory)).toString('utf8'))); }

  private async file(directory: string, path: string, verifiedDependencies: ReadonlySet<string>) {
    if (!publicationFile(path) && !verifiedDependencies.has(path))
      throw Error(`桌面源码包含不可发布文件：${path}`);
    let cursor = directory;
    for (const part of path.split('/')) {
      cursor = resolve(cursor, part);
      if ((await lstat(cursor)).isSymbolicLink()) throw Error(`桌面源码不能包含符号链接：${path}`);
    }
    const full = await contained(directory, path);
    if (!(await lstat(full)).isFile()) throw Error(`桌面源码清单必须引用普通文件：${path}`);
    return readFile(full);
  }

  async files(directory: string, template: DesktopTemplate, artifacts = true) {
    const files = new Set(['desktop.json', ...(template.sourceFiles ?? [])]);
    const verifiedDependencies = new Set<string>();
    for (const note of template.notes) if (note.source) {
      if (note.source.repository) continue;
      const path = note.source.path, root = await contained(directory, path);
      const publication = await readNotePublication(root);
      const prefix = path === '.' ? '' : path + '/';
      if (artifacts || publication.files.some(publishedDependencyFile)) {
        // Source ownership can retain author edits, but dependency bytes still
        // need this member's complete, hashed runtime closure as their authority.
        const artifact = await readPublishedArtifact(root, undefined, {allowSourceChanges: !artifacts});
        for (const file of Object.keys(artifact.files)) if (publishedDependencyFile(PREBUILT + file))
          verifiedDependencies.add(prefix + PREBUILT + file);
      }
      for (const file of ['worka-note.json', ...publication.files]) files.add(prefix + file);
    }
    const visit = async (path: string) => {
      let root: string;
      try { root = await contained(directory, path); }
      catch (error) {
        const code = (error as NodeJS.ErrnoException | null)?.code;
        if (code === 'ENOENT' || code === 'ENOTDIR') return;
        throw error;
      }
      for (const entry of await readdir(root, { withFileTypes: true })) {
        if (excluded.has(entry.name)) continue;
        const file = `${path}/${entry.name}`;
        if (entry.isDirectory()) await visit(file);
        else if (entry.isFile()) files.add(file);
        else throw Error(`桌面源码不能包含链接或特殊文件：${file}`);
      }
    };
    for (const relation of template.relations ?? []) if (relation.source) await visit(relation.source.path);
    for (const extension of template.extensions ?? []) {
      const receipt = await readDesktopExtension(await contained(directory, extension.path));
      files.add(`${extension.path}/worka-extension.json`);
      for (const file of Object.keys(receipt.files)) {
        files.add(`${extension.path}/${file}`);
        if (publishedDependencyFile(PREBUILT + file)) verifiedDependencies.add(`${extension.path}/${file}`);
      }
    }
    const result = new Map<string, Buffer>(); let size = 0;
    for (const path of [...files].sort()) {
      const bytes = await this.file(directory, path, verifiedDependencies);
      if ((size += bytes.length) > DESKTOP_SOURCE_MAX_BYTES || result.size >= PUBLICATION_LIMITS.files) throw Error('桌面源码超过发布大小或数量限制');
      result.set(path, bytes);
    }
    return result;
  }

  bind(input: DesktopSourceBinding) {
    return this.mutations.run(input.desktopId, () => this.ownership.run('roots', () =>
      this.bindProject(input, this.imports.get(input.desktopId)?.directory)));
  }

  private async bindProject(input: DesktopSourceBinding, allocatedDirectory?: string) {
    const desktop = await this.core.readRecord('desktops', input.desktopId);
    if (!desktop) throw Error('找不到桌面');
    const directory = await realpath(input.directory).catch(error => {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        throw new HttpError(409, '桌面源文件夹不存在或缺少 desktop.json，请恢复该目录或重新绑定桌面源码。', 'desktop-source-missing');
      }
      throw error;
    });
    const template = await this.manifest(directory);
    const packageFiles = await this.files(directory, template, false);
    if (JSON.stringify(this.validate(JSON.parse(packageFiles.get('desktop.json')!.toString()))) !== JSON.stringify(template)) throw Error('绑定期间桌面清单已变化，请重试');
    const saved = await this.core.readRecord<{ noteIds: Record<string, string> }>('records', `${input.desktopId}:publication`);
    const noteIds = input.noteIds ?? saved?.value.noteIds ?? {};
    const relationIds = input.relationIds ?? {};
    if (new Set(Object.values(noteIds)).size !== template.notes.length || template.notes.some(note => !noteIds[note.key]))
      throw Error('绑定需要完整且不重复的便笺 key 与现有实例映射');
    const currentNotes = (await this.core.listNotes({ desktopId: input.desktopId, includeArchived: true })).filter(row => !row.value.canvasHidden && !row.value.archived);
    if (currentNotes.some(note => !Object.values(noteIds).includes(note.key))) throw Error('绑定清单遗漏现有便笺，请先保留它们的源码与身份');
    const currentRelations = (await this.core.listRecords<{ desktopId?: string; archived?: boolean }>('connections'))
      .filter(row => row.value.desktopId === input.desktopId && !row.value.archived);
    if (currentRelations.some(row => !Object.values(relationIds).includes(row.key))
      || new Set(Object.values(relationIds)).size !== (template.relations?.length ?? 0)) throw Error('绑定清单必须完整保留当前桌面的连线');
    const previous = await this.core.readRecord<DesktopSourceProject>('records', recordKey(input.desktopId));
    const rootChecks: { table: string; key: string; expectedRevision: string | null }[] = [];
    for (const desktop of await this.core.listRecords('desktops')) {
      if (desktop.key === input.desktopId) continue;
      const row = await this.core.readRecord<DesktopSourceProject>('records', recordKey(desktop.key));
      rootChecks.push({ table: 'records', key: recordKey(desktop.key), expectedRevision: row?.revision ?? null });
      if (!row || typeof row.value.directory !== 'string') continue;
      const within = (a: string, b: string) => { const path = relative(a, b); return path === '' || (!path.startsWith('..' + sep) && path !== '..' && !isAbsolute(path)); };
      if (within(directory, row.value.directory) || within(row.value.directory, directory)) throw Error('源码目录与另一个桌面项目重叠');
    }
    const ownerKey = 'desktop-source-root:' + hash(Buffer.from(directory));
    const owner = await this.core.readRecord<{ desktopId: string }>('records', ownerKey);
    if (owner && owner.value.desktopId !== input.desktopId) throw Error('源码目录已经属于另一个桌面');
    const writes: RecordCommitWrite[] = [];
    if (previous && previous.value.directory !== directory) {
      const previousOwnerKey = 'desktop-source-root:' + hash(Buffer.from(previous.value.directory));
      const previousOwner = await this.core.readRecord<{ desktopId: string }>('records', previousOwnerKey);
      if (previousOwner?.value.desktopId === input.desktopId) writes.push({ table: 'records', key: previousOwnerKey, expectedRevision: previousOwner.revision, delete: true });
    }
    const before: Record<string, { codePath?: string; version?: string }> = {};
    const versions = new Map<string, string | null>();
    for (const note of template.notes) {
      const row = await this.core.getNote(noteIds[note.key]!);
      if (!row || row.value.desktopId !== input.desktopId) throw Error(`便笺不属于当前桌面：${note.key}`);
      let current: string | null | undefined;
      if (row.value.codePath) {
        try {
          current = await sourceFingerprint(row.value.codePath);
        } catch (error) {
          const code = (error as NodeJS.ErrnoException | null)?.code;
          if (code === 'ENOENT' || code === 'ENOTDIR') current = null;
          else throw error;
        }
      }
      if (input.expectedVersions?.[row.key] !== undefined && input.expectedVersions[row.key] !== current) throw Error(`准备绑定后源码已变化：${note.key}`);
      if (row.value.codePath && current !== undefined) versions.set(row.value.codePath, current);
      before[row.key] = { ...(row.value.codePath ? { codePath: row.value.codePath } : {}), ...(row.value.codeVersion ? { version: row.value.codeVersion } : {}) };
      if (note.source) writes.push({ table: 'notes', key: row.key, expectedRevision: row.revision,
        value: { ...row.value, codePath: await contained(directory, localMemberPath(note)) } });
    }
    for (const relation of template.relations ?? []) {
      const id = relationIds[relation.key];
      const row = id && await this.core.readRecord<{ desktopId: string; nodeIds: string[]; defaultFollowUp?: true }>('connections', id);
      if (!row || row.value.desktopId !== input.desktopId) throw Error(`绑定需要当前桌面的连线映射：${relation.key}`);
      if (!!row.value.defaultFollowUp !== !!relation.defaultFollowUp) throw Error('绑定不能改变默认跟进的授权范围');
      const nodes = relation.nodeKeys.map(key => noteIds[key]!);
      if (row.value.nodeIds.length !== nodes.length || row.value.nodeIds.some(id => !nodes.includes(id)))
        throw Error(`连线成员与桌面源码不一致：${relation.name}`);
      writes.push({ table: 'connections', key: id, expectedRevision: row.revision, value: row.value as unknown as JsonValue });
    }
    const relationPaths = Object.fromEntries((template.relations ?? []).flatMap(relation => relation.source ? [[relation.key, relation.source.path]] : []));
    const relationAliases = Object.fromEntries((template.relations ?? []).map(relation => [relation.key, {
      ...(input.relationAliases?.[relation.key] ?? {}),
      ...Object.fromEntries(Object.entries(relation.source?.noteBindings ?? {}).map(([alias, key]) => [alias, noteIds[key]!])),
    }]));
    // A released path can later contain an independently owned author project.
    const managed = directory === allocatedDirectory || (previous?.value.directory === directory && previous.value.managed === true);
    const project: DesktopSourceProject = { schemaVersion: 1, managed, desktopId: input.desktopId, directory, noteIds, relationIds, relationPaths, relationAliases };
    writes.push({ table: 'records', key: recordKey(input.desktopId), expectedRevision: previous?.revision ?? null, value: project as unknown as JsonValue });
    writes.push({ table: 'records', key: ownerKey, expectedRevision: owner?.revision ?? null, value: { desktopId: input.desktopId } });
    const recoveryKey = `${input.desktopId}:source-migration:${Date.now()}`;
    writes.push({ table: 'records', key: recoveryKey, expectedRevision: null, value: {
      before, previous: previous?.value ?? null, importing: (desktop.value as { installing?: boolean }).installing === true,
    } as unknown as JsonValue });
    await this.core.commitRecords(writes, { checks: [{ table: 'desktops', key: input.desktopId, expectedRevision: desktop.revision }, ...rootChecks], verify: async () => {
      for (const [path, version] of versions) {
        const latest = await sourceFingerprint(path).catch(error => {
          const code = (error as NodeJS.ErrnoException | null)?.code;
          if (version === null && (code === 'ENOENT' || code === 'ENOTDIR')) return null;
          throw error;
        });
        if (latest !== version) throw Error('绑定期间原源码已变化，保留原目录');
      }
      const current = await this.files(directory, template, false);
      if (packageFiles.size !== current.size || [...packageFiles].some(([path, bytes]) => !bytes.equals(current.get(path) ?? Buffer.alloc(0))))
        throw Error('绑定期间桌面项目已变化，保留原目录');
    } });
    for (const relation of template.relations ?? []) {
      const aliases = relationAliases[relation.key];
      if (aliases && Object.keys(aliases).length) this.bindRelation(relationIds[relation.key]!, '', aliases);
    }
    for (const id of Object.values(noteIds)) this.core.dependencies.source(`code:${id}`);
    return { accepted: true, ...project, recoveryKey };
  }

  export(
    desktopId: string,
    draft?: unknown,
    writable = false,
    augment?: DesktopExportAugment,
    references?: ReadonlyMap<string, NonNullable<DesktopTemplate['notes'][number]['source']>>,
    archiveOptions?: DesktopArchiveOptions,
  ) {
    return this.exports.run(desktopId, () => this.exportProject(desktopId, draft, writable, augment, references, archiveOptions));
  }

  /** Refresh generated files in the author tree when it matches the active build; return false for unactivated drafts. */
  private async prepareArtifact(directory: string, active: string | undefined, writable: boolean) {
    try { await readPublishedArtifact(directory); return true; }
    catch (error) { if (!writable || !active) { if (active) return false; throw error; } }
    const definition = await completePublicationSource(directory, await readNotePublication(directory));
    const activated = await completePublicationSource(active, await readNotePublication(active));
    const before = await publicationHash(directory, definition);
    const [sourceLock, activeLock] = await Promise.all([generatedBuildLock(directory), generatedBuildLock(active)]);
    // A verified generated lock is transported with the source, but build snapshots
    // may exclude it from authored inputs. Keep historical publication hashes intact.
    const generated = sourceLock && activeLock && isDeepStrictEqual(sourceLock, activeLock);
    const comparable = (value: typeof definition) => generated ? { ...value, files: value.files.filter(path => path !== 'bun.lock') } : value;
    if (await publicationHash(directory, comparable(definition)) !== await publicationHash(active, comparable(activated)))
      return false;
    const originals = new Map<string, string | null>();
    for (const path of new Set(['worka-note.json', 'bun.lock', 'worka-source.json', '.gitattributes', ...definition.files.filter(path => path.split('/').at(-1) === '.gitattributes')])) {
      try { originals.set(path, hash(await readFile(resolve(directory, path)))); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; originals.set(path, null); }
    }
    const stage = await mkdtemp(resolve(dirname(directory), '.worka-desktop-publication-'));
    let moved = false, installed = false, preserve = false;
    try {
      const prepared = resolve(stage, 'prepared'), backup = resolve(stage, 'previous-prebuilt');
      await copyPublication(directory, prepared, definition);
      await packagePublishedArtifact(active, prepared);
      if (before !== await publicationHash(directory, definition)) throw Error('准备导出期间源码已变化，请重试');
      const publication = await readNotePublication(prepared);
      const generatedFiles = new Set(['worka-note.json', 'bun.lock', 'worka-source.json', ...publication.files.filter(path => !path.startsWith('worka-prebuilt/') && path.split('/').at(-1) === '.gitattributes')]);
      const changes = await Promise.all([...generatedFiles].map(async path => ({ path,
        content: await readFile(resolve(prepared, path)).catch(error => { if (error.code !== 'ENOENT') throw error; return undefined; }),
        expectedHash: originals.get(path) ?? null })));
      try {
        await saveDraftFiles(directory, changes, async () => {
          try { await rename(resolve(directory, 'worka-prebuilt'), backup); moved = true; }
          catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
          await rename(resolve(prepared, 'worka-prebuilt'), resolve(directory, 'worka-prebuilt')); installed = true;
        await readPublishedArtifact(directory);
        // This compares the prepared source as well as all output, catching concurrent source edits.
        if (await publicationHash(directory) !== await publicationHash(prepared)) throw Error('准备导出期间源码已变化，请重试');
      });
      return true;
    } catch (error) {
        try {
          if (installed) await rm(resolve(directory, 'worka-prebuilt'), { recursive: true, force: true });
          if (moved) { await rename(backup, resolve(directory, 'worka-prebuilt')); moved = false; }
        } catch (recovery) { preserve = true; throw new AggregateError([error, recovery], `导出准备未完成，旧产物保留在 ${stage}`); }
        throw error;
      }
    } finally { if (!preserve) await rm(stage, { recursive: true, force: true }); }
  }

  private async exportProject(
    desktopId: string,
    draft?: unknown,
    writable = false,
    augment?: DesktopExportAugment,
    references?: ReadonlyMap<string, NonNullable<DesktopTemplate['notes'][number]['source']>>,
    archiveOptions?: DesktopArchiveOptions,
  ) {
    let project = await this.get(desktopId);
    if (!project) return;
    let manifest: Buffer;
    try {
      manifest = await this.readManifestBytes(project.directory);
    } catch (error) {
      if (error instanceof HttpError && error.code === 'desktop-source-missing') {
        if (writable) await this.forget(desktopId);
        return;
      }
      throw error;
    }
    for (const row of await this.core.listNotes({ desktopId, includeArchived: true })) {
      if (row.value.canvasHidden || row.value.archived || Object.values(project.noteIds).includes(row.key)) continue;
      if (!writable) throw new HttpError(409, '桌面有尚未登记的便笺源码，请先通过当前对话接入作者项目');
      await this.registerNote(desktopId, row.key);
      project = (await this.get(desktopId))!;
    }
    manifest = await this.readManifestBytes(project.directory);
    let template = this.validate(JSON.parse(manifest.toString('utf8')));
    const sourceFiles = template.sourceFiles && desktopAuthorFiles(template.sourceFiles);
    if (draft !== undefined) {
      let next = stripSeededExportData(this.validate(draft));
      // A preview omits payload paths. Applying it must preserve the author's file list.
      if (template.sourceFiles && isDeepStrictEqual(next.sourceFiles, sourceFiles)) next = { ...next, sourceFiles: template.sourceFiles };
      if (JSON.stringify(next) !== JSON.stringify(stripSeededExportData(template))) {
        if (!writable) throw new HttpError(403, '修改桌面发布定义需要用户或当前对话');
        if (JSON.stringify(next.notes.map(note => [note.key, note.source])) !== JSON.stringify(template.notes.map(note => [note.key, note.source]))
          || JSON.stringify(next.relations) !== JSON.stringify(template.relations) || JSON.stringify(next.extensions) !== JSON.stringify(template.extensions)
          || JSON.stringify(next.sourceFiles) !== JSON.stringify(template.sourceFiles)) throw new HttpError(400, '分享草稿不能修改源码路径、文件清单、连线或便笺关联；请编辑桌面项目');
        // The preview omits legacy content. Keep the author's copy when saving draft edits.
        next = {
          ...next,
          extensionContent: template.extensionContent,
          notes: next.notes.map((note, index) => {
            const { initialDocuments, initialFiles } = template.notes[index]!;
            return { ...note, initialDocuments, initialFiles };
          }),
        };
        await saveDraftFiles(project.directory, [{ path: 'desktop.json', content: JSON.stringify(next, null, 2) + '\n', expectedHash: hash(manifest) }], async () => undefined);
        template = next;
      }
    }
    const authored = template;
    const visible = new Set<string>();
    for (const note of authored.notes) {
      const row = await this.core.getNote(project.noteIds[note.key]!);
      if (row?.value.desktopId === desktopId && !row.value.canvasHidden && !row.value.archived) visible.add(note.key);
    }
    const relations: NonNullable<DesktopTemplate['relations']> = [];
    for (const relation of authored.relations ?? []) {
      const row = await this.core.readRecord<import('./skill-connection-model').SkillConnectionRecord>('connections', project.relationIds[relation.key]!);
      if (!row || row.value.archived && !row.value.defaultFollowUp) continue;
      const current = row.value;
      const enabled = current.archived ? false : typeof current.enabled === 'boolean' ? current.enabled : relation.enabled;
      const excludedSourceKeys = (current.excludedSourceIds ?? []).flatMap(id => {
        const key = Object.keys(project.noteIds).find(key => project!.noteIds[key] === id); return key && visible.has(key) ? [key] : [];
      });
      const sameDefault = !!current.defaultFollowUp === !!relation.defaultFollowUp
        && isDeepStrictEqual(excludedSourceKeys, relation.excludedSourceKeys ?? []);
      const nodeKeys = current.nodeIds.map(id => Object.keys(project.noteIds).find(key => project!.noteIds[key] === id));
      if (!current.defaultFollowUp && nodeKeys.some(key => !key || !visible.has(key))) continue;
      const memberKeys = new Map(current.nodeIds.flatMap((id, index) => nodeKeys[index] && visible.has(nodeKeys[index]!) ? [[id, nodeKeys[index]!] as const] : []));
      const members = [...memberKeys.values()];
      const subscriptions = current.subscriptions.filter(item => memberKeys.has(item.noteId)).map(item => ({ nodeKey: memberKeys.get(item.noteId)!, events: item.events,
        ...(item.boundEvents?.length ? { boundEvents: item.boundEvents } : {}), ...(item.filters?.length ? { filters: item.filters } : {}) }));
      const normalized = (items: NonNullable<typeof relation.subscriptions>) => JSON.stringify(items.filter(item => item.events.length)
        .map(item => ({ nodeKey: item.nodeKey, events: [...item.events].sort(), boundEvents: [...(item.boundEvents ?? [])].sort(), filters: [...(item.filters ?? [])].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))) })).sort((a, b) => a.nodeKey.localeCompare(b.nodeKey)));
      const sameMembers = members.length === relation.nodeKeys.length && members.every(key => relation.nodeKeys.includes(key));
      const sameSubscriptions = normalized(subscriptions) === normalized(relation.subscriptions ?? []) && !(relation.subscriptions ?? []).some(item => !members.includes(item.nodeKey));
      const links = current.links?.filter(link => memberKeys.has(link.source.noteId) && memberKeys.has(link.target.noteId)).map(link => ({ ...link,
        source: { nodeKey: memberKeys.get(link.source.noteId)!, recordId: link.source.recordId },
        target: { nodeKey: memberKeys.get(link.target.noteId)!, recordId: link.target.recordId },
      }));
      const sameLinks = links === undefined || isDeepStrictEqual(links, relation.links);
      if (sameMembers && sameSubscriptions && sameLinks && sameDefault && enabled === relation.enabled) { relations.push(relation); continue; }
      const noteBindings = Object.fromEntries(Object.entries(relation.source?.noteBindings ?? {}).filter(([, key]) => members.includes(key)));
      for (const [id, key] of memberKeys) if (!relation.nodeKeys.includes(key)) noteBindings[id] = key;
      relations.push({ ...relation, nodeKeys: sameMembers ? relation.nodeKeys : members, enabled,
        ...(current.defaultFollowUp ? {defaultFollowUp: true, excludedSourceKeys} : {}),
        ...(sameLinks ? {} : { links }),
        ...(sameSubscriptions ? {} : { subscriptions }), ...(relation.source ? { source: { ...relation.source, ...(Object.keys(noteBindings).length ? { noteBindings } : { noteBindings: undefined }) } } : {}) });
    }
    const privateRoots = (await this.core.listNotes({ desktopId, includeArchived: true })).filter(row => row.value.canvasHidden || row.value.archived).flatMap(row => {
      if (!row.value.codePath) return [];
      const path = relative(project.directory, row.value.codePath).split(sep).join('/');
      return path && path !== '..' && !path.startsWith('../') && !isAbsolute(path) ? [path] : [];
    });
    const omittedRoots = [...privateRoots, ...authored.notes.filter(note => !visible.has(note.key)).map(localMemberPath),
      ...(authored.relations ?? []).filter(relation => !relations.some(included => included.key === relation.key)).flatMap(relation => relation.source ? [relation.source.path] : [])];
    const includedRoots = [...authored.notes.filter(note => visible.has(note.key)).map(localMemberPath),
      ...relations.flatMap(relation => relation.source ? [relation.source.path] : []), ...(authored.extensions ?? []).map(extension => extension.path)];
    const contains = (root: string, path: string) => !root || root === '.' || path === root || path.startsWith(root + '/');
    if (omittedRoots.some(root => includedRoots.some(path => contains(root, path) || contains(path, root))))
      throw new HttpError(409, '可分享对象与隐藏对象共用源码目录，请先明确拆分共享源码');
    // Older author manifests can still hold the original import's inline content.
    // Optional portable data is collected from live records after this projection.
    template = stripSeededExportData({
      ...authored,
      notes: authored.notes.filter(note => visible.has(note.key)),
      ...(authored.relations ? { relations } : {}),
      ...(sourceFiles ? { sourceFiles: sourceFiles.filter(path => !omittedRoots.some(root => contains(root, path))) } : {}),
    });
    if (references) {
      const replaced = template.notes.filter(note=>references.has(project.noteIds[note.key]!)).map(localMemberPath);
      template = {...template, notes:template.notes.map(note=>{
        const reference = references.get(project.noteIds[note.key]!);
        if (reference) return {...note,source:reference};
        return note.source?.repository ? {...note,source:{path:localMemberPath(note)}} : note;
      }), ...(template.sourceFiles ? {sourceFiles:template.sourceFiles.filter(path=>!replaced.some(root=>contains(root,path)))} : {})};
    }
    let exportDirectory = project.directory;
    let staged: string | undefined;
    let originalFiles: Map<string, Buffer> | undefined;
    try {
      const stageExport = async () => {
        if (staged) return staged;
        const currentFiles = await this.files(exportDirectory, template, false);
        originalFiles ??= currentFiles;
        staged = await mkdtemp(resolve(tmpdir(), 'worka-desktop-export-'));
        for (const relation of template.relations ?? []) if (relation.source) await mkdir(resolve(staged, relation.source.path), {recursive:true});
        for (const [path, bytes] of currentFiles) {
          const target = resolve(staged, path);
          await mkdir(dirname(target), { recursive: true });
          await writeFile(target, bytes, { mode: (await lstat(resolve(exportDirectory, path))).mode });
        }
        exportDirectory = staged;
        return staged;
      };
      // Read-only previews may generate distribution artifacts, but never edit the author project.
      if (!writable) {
        let missing = false;
        for (const note of template.notes) if (note.source && !note.source.repository) {
          try { await readPublishedArtifact(await contained(project.directory, note.source.path)); }
          catch { missing = true; }
        }
        if (missing) await stageExport();
      }
      for (const note of template.notes) if (note.source && !note.source.repository) {
        const current = await this.core.getNote(project.noteIds[note.key]!);
        const label = current?.value.name || note.name;
        if (!current || current.value.desktopId !== desktopId || current.value.codePath !== resolve(project.directory, note.source.path))
          throw new HttpError(409, `便笺作者目录已经变化，请先将改动合回桌面项目：${label}`);
        const active = typeof current.value.activeDirectory === 'string' ? current.value.activeDirectory : undefined;
        if (!await this.prepareArtifact(resolve(exportDirectory, note.source.path), active, writable || !!staged)) {
          if (!active) throw new HttpError(409, `便笺「${label}」请先构建并激活再导出`);
          const root = await stageExport();
          const target = await contained(root, note.source.path);
          await rm(target, { recursive: true, force: true });
          await preparePublishedNote(active, target);
        }
      }
      const files = await this.files(exportDirectory, template);
      if (JSON.stringify(this.validate(JSON.parse(files.get('desktop.json')!.toString()))) !== JSON.stringify(authored)) throw Error('导出期间桌面清单已变化，请重试');
      const again = await this.files(exportDirectory, template);
      if (files.size !== again.size || [...files].some(([path, bytes]) => !bytes.equals(again.get(path) ?? Buffer.alloc(0)))) throw Error('导出期间源码已变化，请重试');
      if (originalFiles) {
        const current = await this.files(project.directory, template, false);
        if (originalFiles.size !== current.size || [...originalFiles].some(([path, bytes]) => !bytes.equals(current.get(path) ?? Buffer.alloc(0))))
          throw Error('导出期间作者源码已变化，请重试');
      }
      if (JSON.stringify(await this.get(desktopId)) !== JSON.stringify(project)) throw Error('导出期间桌面源码绑定已变化，请重试');
      const augmented = await augment?.({template, files, noteIds: project.noteIds, relationIds: project.relationIds});
      if (augmented) template = this.validate(augmented.template);
      if (JSON.stringify(template) !== JSON.stringify(authored)) files.set('desktop.json', Buffer.from(JSON.stringify(template, null, 2) + '\n'));
      const contents: Zippable = {};
      for (const [path, bytes] of files) contents[path] = [bytes, { os: 3, attrs: ((augmented?.modes.get(path) ?? (await lstat(resolve(exportDirectory, path))).mode) << 16) >>> 0 }];
      return desktopArchive(template, files.get('desktop.json')!.toString('utf8'), contents, augmented?.externalCapabilities, augmented?.handoff, archiveOptions);
    } catch (error) {
      if (error instanceof HttpError && error.code === 'desktop-source-missing' && draft === undefined) return;
      if (error instanceof HttpError) throw error;
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        if (draft === undefined) return;
        throw new HttpError(409, '桌面源文件夹中的源码文件缺失，请恢复文件或重新绑定桌面源码。', 'desktop-source-missing');
      }
      throw error;
    } finally { if (staged) await rm(staged, { recursive: true, force: true }); }
  }
}
